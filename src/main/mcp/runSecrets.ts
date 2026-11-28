/**
 * Secrets the user typed into a request_input dialog. The agent only ever holds a reference (sec_…):
 * the value lives here in the main process, is used by use_secret (a command Jarvis runs itself, with
 * the value in $JARVIS_SECRET or on stdin), and every output is masked before it goes back to the agent.
 * Values are forgotten when the run ends, or after 30 minutes at the latest. They are never logged or saved.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { loadShellEnv } from '../shellEnv'

type Stored = { runId: string; label: string; value: string; timer: NodeJS.Timeout }

const secrets = new Map<string, Stored>()
const children = new Map<string, Set<ChildProcess>>()
const TTL_MS = 30 * 60_000
const TIMEOUT_MS = 120_000
const MAX_OUTPUT = 20_000

export function storeSecret(runId: string, label: string, value: string): string {
  const ref = `sec_${randomBytes(12).toString('hex')}`
  const timer = setTimeout(() => secrets.delete(ref), TTL_MS)
  timer.unref?.()
  secrets.set(ref, { runId, label, value, timer })
  return ref
}

/** The secret behind a reference, only for the run that asked for it. */
export function lookupSecret(runId: string, ref: string): { label: string; value: string } | null {
  const s = secrets.get(ref)
  return s && s.runId === runId ? { label: s.label, value: s.value } : null
}

/** Run ended or was cancelled: drop its secrets and stop commands still using them. */
export function forgetRunSecrets(runId: string) {
  for (const [ref, s] of secrets) {
    if (s.runId !== runId) continue
    clearTimeout(s.timer)
    secrets.delete(ref)
  }
  for (const child of children.get(runId) ?? []) killTree(child)
  children.delete(runId)
}

/** Every form of the value a command could plausibly print: raw, base64 (with/without a trailing newline), hex, URL- and JSON-escaped. */
function forms(value: string): string[] {
  const out = new Set<string>()
  for (const v of new Set([value, value.trim()])) {
    if (!v) continue
    out.add(v)
    for (const raw of [v, `${v}\n`]) {
      const b64 = Buffer.from(raw).toString('base64')
      out.add(b64)
      out.add(b64.replace(/=+$/, ''))
      out.add(Buffer.from(raw).toString('base64url'))
    }
    const hex = Buffer.from(v).toString('hex')
    out.add(hex)
    out.add(hex.toUpperCase())
    out.add(encodeURIComponent(v))
    out.add(JSON.stringify(v).slice(1, -1))
  }
  // Longest first so a longer form is not left half-masked by a shorter one inside it.
  return [...out].filter((f) => f.length >= 3 || f === value).sort((a, b) => b.length - a.length)
}

export function maskSecret(text: string, value: string): string {
  let out = text
  for (const f of forms(value)) out = out.split(f).join('[secret]')
  return out
}

function killTree(child: ChildProcess) {
  if (child.pid === undefined || child.exitCode !== null) return
  try {
    process.kill(-child.pid, 'SIGKILL') // own process group (detached), so its children go too
  } catch {
    child.kill('SIGKILL')
  }
}

/** Run one shell command with the secret, return its masked output. The caller has the user's approval. */
export async function runWithSecret(opts: { runId: string; value: string; command: string; cwd: string; stdin: boolean }): Promise<string> {
  const env = await loadShellEnv()
  const shell = env.SHELL || '/bin/zsh'
  const child = spawn(shell, ['-c', opts.command], {
    cwd: opts.cwd,
    env: { ...env, JARVIS_SECRET: opts.value },
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const set = children.get(opts.runId) ?? new Set()
  set.add(child)
  children.set(opts.runId, set)

  let output = ''
  const collect = (chunk: Buffer) => {
    if (output.length < 1_000_000) output += chunk.toString('utf8')
  }
  child.stdout!.on('data', collect)
  child.stderr!.on('data', collect)
  child.stdin!.on('error', () => {}) // command exited before reading stdin
  child.stdin!.end(opts.stdin ? `${opts.value}\n` : undefined)

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    killTree(child)
  }, TIMEOUT_MS)

  const code = await new Promise<number | string>((resolve) => {
    child.on('error', (err) => resolve(err.message))
    child.on('close', (c, signal) => resolve(c ?? signal ?? 'killed'))
  })
  clearTimeout(timer)
  set.delete(child)

  let text = maskSecret(output, opts.value).trim()
  if (text.length > MAX_OUTPUT) text = `${text.slice(0, MAX_OUTPUT)}\n… (output cut at ${MAX_OUTPUT} characters)`
  const status = timedOut ? `stopped after ${TIMEOUT_MS / 1000}s` : typeof code === 'number' ? `exit code ${code}` : `failed: ${maskSecret(code, opts.value)}`
  return `${status}\n${text || '(no output)'}`
}

export const defaultCwd = (cwd?: string) => cwd || homedir()
