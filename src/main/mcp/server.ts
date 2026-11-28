import { createServer, type IncomingMessage } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { join, sep } from 'node:path'
import type { AddressInfo } from 'node:net'
import { shell } from 'electron'
import type { ApprovalDecision, ApprovalRequest, ConnectorId, InputPrompt, MemoryType, Settings } from '@shared/types'
import { askResult, askTitle, parseQuestions } from '@shared/ask'
import { agentConnect, agentListConnections, apiCall, proxyCall, proxyInit, proxyList } from '../connections'
import { loadShellEnv } from '../shellEnv'
import { runOnce } from '../providers/spawn'
import { embed } from '../memory/embed'
import { addMemory, listMemories, nearestMemory, searchMemories, updateMemory } from '../memory/memories'
import { searchChunks } from '../memory/knowledge'
import { knowledgeTool } from '../knowledge/tools'
import * as linear from '../integrations/linear'
import { getSecret, setSecret } from '../secrets'
import { computerTool } from '../tools/computer/defs'
import { computerToolList, runComputerTool, type McpContentResult } from '../tools/computer/exec'
import { defaultCwd, lookupSecret, runWithSecret, storeSecret } from './runSecrets'

export interface BridgeDeps {
  settings(): Promise<Settings>
  /** Show an approval popup in the window that owns this run. */
  requestApproval(req: ApprovalRequest): void
  /** automation_* tools, answered by the automations module for the run's chat. */
  automationTool(name: string, args: any, runId: string): Promise<string>
  /** Let Jarvis read a knowledge source the user just connected (and start its first sync). */
  enableSource(id: ConnectorId): Promise<void>
  /** The run's workspace folder, if it has one. */
  runCwd(runId: string): string | undefined
}

const token = randomBytes(24).toString('hex')
let baseUrl = ''
const pending = new Map<string, { resolve: (d: ApprovalDecision) => void; timer: NodeJS.Timeout }>()

export function respondApproval(requestId: string, decision: ApprovalDecision) {
  const p = pending.get(requestId)
  if (!p) return
  clearTimeout(p.timer)
  pending.delete(requestId)
  p.resolve(decision)
}

/** Deny everything still waiting for a run that ended or was cancelled. */

async function readBody(req: IncomingMessage): Promise<any> {
  let raw = ''
  for await (const chunk of req) {
    raw += chunk
    if (raw.length > 2_000_000) throw new Error('body too large')
  }
  return JSON.parse(raw || '{}')
}

async function linearKey(): Promise<string> {
  const key = await getSecret('linear')
  if (!key) throw new Error('Linear is not connected. Ask the user to add a Linear API key in Jarvis → Settings.')
  return key
}

/** Show an approval popup (or a connect card / question form) in the run's window and wait for the answer. */
function askUser(
  deps: BridgeDeps,
  runId: string,
  toolName: string,
  input: unknown,
  extra?: Pick<ApprovalRequest, 'connect' | 'questions' | 'questionsTitle' | 'prompt' | 'secretUse'>
): Promise<ApprovalDecision> {
  const requestId = randomUUID()
  return new Promise<ApprovalDecision>((resolve) => {
    // Unanswered prompts deny after 10 minutes so the CLI never hangs forever.
    const timer = setTimeout(() => respondApproval(requestId, { behavior: 'deny', message: 'No answer from user' }), 600_000)
    pending.set(requestId, { resolve, timer })
    deps.requestApproval({ requestId, runId, toolName, input, ...extra })
  })
}

/** Save a memory unless it is already known: near-duplicates are refreshed instead (same rule the learner uses). */
async function rememberFact(args: any, settings: Settings): Promise<string> {
  const content = String(args.content ?? '').trim()
  if (!content) throw new Error('nothing to remember')
  const pinned = args.pinned === true
  const vec = (await embed([content], settings))?.[0]
  const near = vec ? nearestMemory(vec, settings) : null
  const same = near && near.sim > 0.92 ? near.id : listMemories().find((m) => m.content.trim().toLowerCase() === content.toLowerCase())?.id
  if (same !== undefined) {
    updateMemory(same, { content, ...(pinned ? { pinned: true } : {}) }, settings)
    return `Already known: updated memory #${same}`
  }
  const m = addMemory({ type: args.type as MemoryType, content, pinned, source: 'agent' }, settings)
  return `Saved memory #${m.id}`
}

/** The user said no for good: keep that where the agent looks before offering again (and where the user can undo it). */
function rememberDeclined(name: string, settings: Settings) {
  const content = `User does not want ${name} connected to Jarvis. Do not offer to connect it unless they ask.`
  if (listMemories().some((m) => m.content === content)) return
  addMemory({ type: 'preference', content, source: 'connect' }, settings)
}

const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

async function askQuestions(deps: BridgeDeps, runId: string, args: any): Promise<string> {
  const questions = parseQuestions(args?.questions ?? (typeof args?.question === 'string' ? [args] : undefined))
  const questionsTitle = askTitle(args)
  const decision = await askUser(deps, runId, 'ask_user', { questions }, { questions, ...(questionsTitle ? { questionsTitle } : {}) })
  if (decision.behavior !== 'allow') {
    const why = decision.message === 'No answer from user' ? 'did not answer in time' : 'dismissed the questions without answering'
    return `The user ${why}. Don't ask again right away: go with sensible defaults and say which you picked, or ask in your reply.`
  }
  return askResult(questions, decision.answers)
}

const finite = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** request_input: one value from the user. A secret comes back as a reference, never as the value. */
async function requestInput(deps: BridgeDeps, runId: string, args: any): Promise<string> {
  const kind = args?.kind === 'number' || args?.kind === 'secret' ? args.kind : 'text'
  const label = clip(args?.label, 200)
  if (!label) throw new Error('label is empty')
  const prompt: InputPrompt = {
    kind,
    label,
    ...(clip(args?.reason, 500) ? { reason: clip(args.reason, 500) } : {}),
    ...(clip(args?.placeholder, 120) ? { placeholder: clip(args.placeholder, 120) } : {}),
    ...(kind === 'text' && args?.multiline === true ? { multiline: true } : {}),
    ...(kind === 'number'
      ? { min: finite(args?.min), max: finite(args?.max), integer: args?.integer === true }
      : {})
  }
  const decision = await askUser(deps, runId, 'request_input', { kind, label, reason: prompt.reason }, { prompt })
  if (decision.behavior !== 'allow' || typeof decision.value !== 'string' || !decision.value) {
    const why = decision.behavior === 'deny' && decision.message === 'No answer from user' ? 'did not answer in time' : 'declined to enter it'
    return `The user ${why}. Don't ask again right away; carry on without it or explain in your reply what you need it for.`
  }
  if (kind === 'secret') {
    const ref = storeSecret(runId, label, decision.value)
    return [
      `The user entered the secret "${label}". You can't see it; its reference is ${ref}.`,
      'Use it with use_secret: put $JARVIS_SECRET in the command, or pass stdin:true for tools that read it from stdin.',
      'It works until this turn ends. Never try to print, encode or save it anywhere you could read it.'
    ].join('\n')
  }
  if (kind === 'number') {
    const n = Number(decision.value.trim())
    const bad =
      !Number.isFinite(n) ||
      (prompt.integer && !Number.isInteger(n)) ||
      (prompt.min !== undefined && n < prompt.min) ||
      (prompt.max !== undefined && n > prompt.max)
    if (bad) throw new Error(`The user's entry "${decision.value.slice(0, 40)}" is not a valid number for this field`)
    return String(n)
  }
  return decision.value.slice(0, 20_000)
}

/** use_secret: Jarvis runs the command itself after the user approves exactly that command. */
async function useSecret(deps: BridgeDeps, runId: string, args: any): Promise<string> {
  const ref = clip(args?.secretRef, 100)
  const secret = lookupSecret(runId, ref)
  if (!secret) throw new Error(`Unknown or expired secretRef "${ref}". Ask for it again with request_input (kind "secret").`)
  const command = typeof args?.command === 'string' ? args.command.trim() : ''
  if (!command) throw new Error('command is empty')
  if (command.length > 4000) throw new Error('command is too long')
  const stdin = args?.stdin === true
  if (!stdin && !command.includes('JARVIS_SECRET')) throw new Error('The command must use $JARVIS_SECRET, or pass stdin:true')
  const cwd = defaultCwd(clip(args?.cwd, 1000) || deps.runCwd(runId))
  const decision = await askUser(deps, runId, 'use_secret', { command, cwd }, { secretUse: { label: secret.label, command, cwd, stdin } })
  if (decision.behavior !== 'allow') return 'The user did not allow this command. Don\'t retry it unchanged.'
  return runWithSecret({ runId, value: secret.value, command, cwd, stdin })
}

const isMcpContent = (v: unknown): v is McpContentResult & { isError?: boolean } =>
  typeof v === 'object' && v !== null && Array.isArray((v as McpContentResult).mcpContent)

const openInBrowser = async (url: string) => {
  if (!/^https?:\/\//.test(url)) throw new Error('refusing to open a non-http URL')
  await shell.openExternal(url)
}

async function handleTool(name: string, args: any, runId: string, deps: BridgeDeps): Promise<unknown> {
  const settings = await deps.settings()
  // Computer use runs here in the main process; policy/permission checks live in runComputerTool.
  if (computerTool(name))
    return runComputerTool(runId, name, args, {
      enabled: settings.computerUse,
      ask: async (toolName, input) => (await askUser(deps, runId, toolName, input)).behavior === 'allow'
    })
  if (name.startsWith('automation_')) return deps.automationTool(name, args, runId)
  switch (name) {
    case 'approve': {
      const decision = await askUser(deps, runId, String(args.tool_name), args.input)
      // Claude Code's permission-prompt contract.
      return decision.behavior === 'allow'
        ? { behavior: 'allow', updatedInput: args.input }
        : { behavior: 'deny', message: decision.message || 'The user denied this action.' }
    }
    case 'ask_user':
      return askQuestions(deps, runId, args)
    case 'request_input':
      return requestInput(deps, runId, args)
    case 'use_secret':
      return useSecret(deps, runId, args)
    case 'memory_search': {
      const q = String(args.query ?? '')
      const vec = (await embed([q], settings))?.[0] ?? null
      const mems = searchMemories(q, vec, settings, 10).map((r) => `[${r.item.type}] ${r.item.content}`)
      const docs = searchChunks(q, vec, settings, 4).map((c) => `--- ${c.source}/${c.path}\n${c.text.slice(0, 1500)}`)
      const activity = await knowledgeTool('knowledge_search', { query: q, limit: 6 }, settings, vec)
      return [mems.length ? 'Memories:\n' + mems.join('\n') : 'No matching memories.', docs.join('\n\n'), activity.startsWith('No ') ? '' : activity]
        .filter(Boolean)
        .join('\n\n')
    }
    case 'projects_overview':
    case 'project_brief':
    case 'knowledge_search':
    case 'recent_activity':
    case 'open_loops':
      return knowledgeTool(name, args, settings)
    case 'remember':
      return rememberFact(args, settings)
    case 'linear_my_issues': {
      const issues = await linear.myIssues(await linearKey())
      return issues.map((i) => `${i.identifier} [${i.state.name}] ${i.priorityLabel} — ${i.title}`).join('\n') || 'No open issues.'
    }
    case 'linear_get_issue':
      return linear.getIssue(await linearKey(), String(args.id))
    case 'linear_set_state': {
      const s = await linear.setState(await linearKey(), String(args.id), { name: String(args.state) })
      return `Moved ${args.id} to ${s.name}`
    }
    case 'linear_comment':
      return linear.comment(await linearKey(), String(args.id), String(args.body))
    case 'connections_list':
      return agentListConnections()
    case 'connect_service': {
      const env = await loadShellEnv()
      return agentConnect(args, {
        runId,
        ask: (toolName, input, connect) => askUser(deps, runId, toolName, input, connect ? { connect } : undefined),
        open: openInBrowser,
        env,
        builtin: {
          linearUser: async () => {
            const key = await getSecret('linear')
            return key ? (await linear.viewer(key)).name : null
          },
          setLinearKey: async (key) => {
            const trimmed = key.trim()
            if (!trimmed) throw new Error('Linear needs a personal API key')
            const viewer = await linear.viewer(trimmed).catch(() => {
              throw new Error('Linear rejected that key')
            })
            await setSecret('linear', trimmed)
            await deps.enableSource('linear').catch(() => {})
            return viewer.name
          },
          ghUser: async () => (await runOnce('gh', ['api', 'user', '--jq', '.login'], { env, timeoutMs: 10_000 }).catch(() => '')).trim() || null
        },
        declined: (name) => rememberDeclined(name, settings)
      })
    }
    case 'api_request':
      return apiCall(runId, args, (toolName, input) => askUser(deps, runId, toolName, input))
    default:
      throw new Error(`unknown tool ${name}`)
  }
}

export async function startBridge(deps: BridgeDeps) {
  const server = createServer(async (req, res) => {
    try {
      // Loopback + token: other local processes/websites can't drive Jarvis tools.
      if (req.headers['x-jarvis-token'] !== token || req.method !== 'POST' || !['/tool', '/tools', '/proxy'].includes(req.url ?? '')) {
        res.writeHead(403).end('forbidden')
        return
      }
      if (req.url === '/proxy') {
        // A connected remote MCP server, proxied with the credentials only this process holds.
        const { runId, connection, op, name, args } = await readBody(req)
        const run = String(runId ?? '')
        const conn = String(connection ?? '')
        if (op === 'init' || op === 'list') {
          const body = op === 'init' ? await proxyInit(run, conn) : await proxyList(run, conn)
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body))
          return
        }
        if (op !== 'call') throw new Error(`unknown proxy op ${op}`)
        const args_ = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
        const result = await proxyCall(run, conn, String(name), args_, (toolName, input) => askUser(deps, run, toolName, input))
        res
          .writeHead(200, {
            'content-type': 'application/json',
            'x-jarvis-content': 'mcp',
            ...(result.isError ? { 'x-jarvis-error': '1' } : {})
          })
          .end(JSON.stringify(result.mcpContent))
        return
      }
      if (req.url === '/tools') {
        // Tool definitions the bridge does not carry itself (they depend on the run's policy).
        const { runId, groups } = await readBody(req)
        const list = Array.isArray(groups) && groups.includes('computer') ? computerToolList(String(runId ?? '')) : []
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(list))
        return
      }
      const { runId, name, args } = await readBody(req)
      const result = await handleTool(String(name), args ?? {}, String(runId ?? ''), deps)
      if (isMcpContent(result)) {
        // Rich result (e.g. a screenshot): the bridge passes these MCP content blocks through as-is.
        res
          .writeHead(200, { 'content-type': 'application/json', 'x-jarvis-content': 'mcp', ...(result.isError ? { 'x-jarvis-error': '1' } : {}) })
          .end(JSON.stringify(result.mcpContent))
        return
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end(typeof result === 'string' ? result : JSON.stringify(result, null, 2))
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain' }).end(err instanceof Error ? err.message : String(err))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return server
}

/** How a CLI should launch the bridge for a given run. */
export function bridgeLaunch(runId: string, groups: string[], proxy?: string) {
  return {
    command: process.execPath,
    // Packaged builds unpack bridge.js next to the asar (see electron-builder.yml asarUnpack).
    args: [join(__dirname, 'bridge.js').replace(`app.asar${sep}`, `app.asar.unpacked${sep}`)],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      JARVIS_BRIDGE_URL: baseUrl,
      JARVIS_BRIDGE_TOKEN: token,
      JARVIS_RUN_ID: runId,
      JARVIS_TOOLS: groups.join(','),
      ...(proxy ? { JARVIS_PROXY: proxy } : {})
    }
  }
}
