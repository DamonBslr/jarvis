import { spawn, type ChildProcess } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import type { ServiceId, ServiceState, Settings } from '@shared/types'
import { loadShellEnv } from './shellEnv'
import { jevHealth } from './classify/jev'
import { probeEmbeddings } from './memory/embed'

/**
 * Start the optional local helpers (Jev classifier, Ollama embeddings) from the app instead of a
 * terminal. Servers Jarvis starts are its children: they stop when Jarvis quits or on Stop.
 * Servers that were already running (started elsewhere) are left alone.
 */

type Notify = (s: ServiceState) => void

const states = new Map<ServiceId, ServiceState>()
const children = new Map<ServiceId, ChildProcess>()
const busy = new Set<ServiceId>()
/** Stop echoing server logs into the status once it answers (later steps show their own progress). */
const quiet = new Set<ServiceId>()
let notify: Notify = () => {}

export function initServices(n: Notify) {
  notify = n
}

export function serviceStates(): ServiceState[] {
  return [...states.values()]
}

function set(id: ServiceId, patch: Omit<ServiceState, 'id' | 'owned'>) {
  const s: ServiceState = { id, owned: children.has(id), ...patch }
  states.set(id, s)
  notify(s)
}

const isLocal = (url: string) => {
  try {
    return ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(new URL(url).hostname)
  } catch {
    return false
  }
}

async function findBin(name: string): Promise<string | null> {
  const env = await loadShellEnv()
  const dirs = [...(env.PATH ?? '').split(':'), '/opt/homebrew/bin', '/usr/local/bin', join(app.getPath('home'), '.local', 'bin')]
  for (const dir of dirs) {
    if (!dir) continue
    const p = join(dir, name)
    if (await access(p, constants.X_OK).then(() => true, () => false)) return p
  }
  return null
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Spawn a long-running server in its own process group so Stop also kills what it spawned (uvx -> python). */
function launch(id: ServiceId, cmd: string, args: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(cmd, args, { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
  children.set(id, child)
  quiet.delete(id)
  let tail = ''
  const onData = (d: Buffer) => {
    tail = (tail + d.toString('utf8')).slice(-4000)
    // Show the latest log line while it boots (uv resolving, model download…).
    const st = states.get(id)
    if (st?.state === 'starting' && !quiet.has(id)) {
      const line = lastLine(tail)
      if (line && line !== st.detail) set(id, { state: 'starting', detail: line })
    }
  }
  child.stdout!.on('data', onData)
  child.stderr!.on('data', onData)
  const gone = (code: number | null) => {
    if (children.get(id) !== child) return
    children.delete(id)
    const st = states.get(id)
    if (st?.state === 'error') return // already explained (timeout); keep that message
    if (st?.state === 'stopping' || st?.state === 'stopped') set(id, { state: 'stopped' })
    else set(id, { state: 'error', detail: `exited (${code ?? 'signal'}): ${lastLine(tail) || 'no output'}` })
  }
  child.on('exit', gone)
  child.on('error', (err) => {
    tail += `\n${err.message}`
    gone(-1)
  })
  return child
}

function lastLine(text: string) {
  const lines = text
    // Progress bars redraw with \r: keep the latest frame.
    .split(/[\r\n]+/)
    // eslint-disable-next-line no-control-regex
    .map((l) => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim())
    .filter(Boolean)
  return (lines.at(-1) ?? '').slice(0, 200)
}

function kill(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return
  try {
    process.kill(-child.pid, 'SIGTERM')
  } catch {
    child.kill('SIGTERM')
  }
}

async function waitFor(id: ServiceId, check: () => Promise<boolean>, timeoutMs: number) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await check()) return true
    const st = states.get(id)?.state
    if (st === 'error' || st === 'stopped' || st === 'stopping') return false
    await sleep(1000)
  }
  return false
}

// --- Jev classifier ---------------------------------------------------------------------------

async function startJev(settings: Settings) {
  const url = settings.jevUrl
  if ((await jevHealth(url, true)).online) return set('jev', { state: 'running', detail: 'Already running' })
  if (!isLocal(url)) throw new Error(`${url} is not on this Mac; start it there`)
  const uvx = await findBin('uvx')
  if (!uvx) throw new Error('uv is not installed (brew install uv)')
  const u = new URL(url)
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  set('jev', { state: 'starting', detail: 'Launching (first start downloads the model, can take a few minutes)…' })
  launch('jev', uvx, ['--from', 'jev-style[mlx]', 'jev-style', 'serve', '--host', '127.0.0.1', '--port', port], await loadShellEnv())
  const ok = await waitFor('jev', async () => (await jevHealth(url, true)).online, 15 * 60_000)
  if (ok) set('jev', { state: 'running' })
  else if (states.get('jev')?.state === 'starting') abort('jev', 'Timed out waiting for the server to answer')
}

// --- Ollama + embedding model ----------------------------------------------------------------

async function ollamaUp(url: string) {
  try {
    return (await fetch(`${url}/api/version`, { signal: AbortSignal.timeout(1500) })).ok
  } catch {
    return false
  }
}

async function hasModel(url: string, model: string) {
  const res = await fetch(`${url}/api/show`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model })
  })
  return res.ok
}

async function pull(url: string, model: string) {
  const res = await fetch(`${url}/api/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true })
  })
  if (!res.ok || !res.body) throw new Error(`pull failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += value
    let nl: number
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string }
      if (msg.error) throw new Error(msg.error)
      const progress = msg.total ? Math.floor(((msg.completed ?? 0) / msg.total) * 100) / 100 : undefined
      const detail = `Downloading ${model}: ${msg.status ?? ''}`
      const st = states.get('ollama')
      // Ollama streams a line per chunk; only forward visible changes (1% steps, new step).
      if (st?.detail !== detail || st?.progress !== progress) set('ollama', { state: 'starting', detail, progress })
    }
  }
}

async function startOllama(settings: Settings) {
  const url = settings.ollamaUrl.replace(/\/+$/, '')
  if (!(await ollamaUp(url))) {
    if (!isLocal(url)) throw new Error(`${url} is not on this Mac; start Ollama there`)
    const bin = await findBin('ollama')
    if (!bin) throw new Error('Ollama is not installed (brew install ollama, or ollama.com/download)')
    set('ollama', { state: 'starting', detail: 'Starting Ollama…' })
    const host = new URL(url).host
    launch('ollama', bin, ['serve'], { ...(await loadShellEnv()), OLLAMA_HOST: host })
    const up = await waitFor('ollama', () => ollamaUp(url), 60_000)
    quiet.add('ollama')
    if (!up) {
      if (states.get('ollama')?.state === 'starting') abort('ollama', 'Ollama did not come up within a minute')
      return
    }
  }
  const model = settings.embedModel
  if (model && !(await hasModel(url, model))) {
    set('ollama', { state: 'starting', detail: `Downloading ${model}…`, progress: 0 })
    await pull(url, model)
  }
  const probe = await probeEmbeddings(settings)
  if (!probe.online) throw new Error(probe.detail ?? 'embeddings still unavailable')
  set('ollama', { state: 'running', detail: children.has('ollama') ? undefined : 'Already running' })
}

// --- public API -------------------------------------------------------------------------------

export async function startService(id: ServiceId, settings: Settings): Promise<void> {
  if (busy.has(id)) return
  busy.add(id)
  try {
    await (id === 'jev' ? startJev(settings) : startOllama(settings))
  } catch (err) {
    // Cancelled by the user: the kill broke the request; "stopped" is the truth, not an error.
    const st = states.get(id)?.state
    if (st !== 'stopping' && st !== 'stopped') set(id, { state: 'error', detail: err instanceof Error ? err.message : String(err) })
  } finally {
    busy.delete(id)
  }
}

function abort(id: ServiceId, message: string) {
  set(id, { state: 'error', detail: message })
  const child = children.get(id)
  if (child) kill(child)
}

export function stopService(id: ServiceId) {
  const child = children.get(id)
  if (!child) return
  set(id, { state: 'stopping' })
  kill(child)
}

/** On quit: stop only the servers Jarvis started. */
export function stopAllServices() {
  for (const child of children.values()) kill(child)
  children.clear()
}
