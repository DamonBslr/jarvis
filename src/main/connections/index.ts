import type {
  ApprovalDecision,
  ApprovalRequest,
  ConnectOption,
  Connection,
  ConnectionPolicy,
  ConnectionProbe,
  ConnectionStatus,
  NewConnection,
  RunRequest
} from '@shared/types'
import { McpAuthError, McpSessionExpired, listTools, openSession, type McpSession, type McpTool } from '../mcp/client'
import { bridgeLaunch } from '../mcp/server'
import type { ToolContext, ToolContribution } from '../tools'
import { openBrowserLogin } from './browserLogin'
import { apiAccount, apiTarget } from './apiTarget'
import { findService, SERVICE_NAMES, SERVICES, type KeyHelp, type Service } from './catalog'
import { accountOf, authorize, OAuthError, probe, refresh, revoke, type AuthServer } from './oauth'
import * as store from './store'

/**
 * Connections: services the user gave Jarvis lasting access to (see store.ts for what is kept where).
 *
 * Remote MCP connections are proxied. Agent CLIs get one stdio bridge per connection (server name = the
 * connection id, so tools read `mcp__shortlist__save_job_search_record`); each call comes back to this
 * main process, which holds the live MCP session, adds the credentials, refreshes OAuth tokens and enforces
 * the connection's policy. Tokens never appear in CLI arguments, environment variables or the agent's context.
 *
 * Policy, enforced here for every engine:
 *  - read:  only tools the server marks read-only (readOnlyHint) are listed or callable
 *  - ask:   other tools need an approval popup each time (denied in unattended automations)
 *  - auto:  other tools run on their own
 * "Ask" (read-only) runs only ever see read-only tools.
 *
 * REST APIs behind a key (kind "api") have no MCP server: agents call them with the jarvis `api_request`
 * tool and this process adds the key, pinned to the API's base URL. GET/HEAD count as reads, the rest as writes.
 *
 * Agents set connections up with the user through `connect_service`: by name for the services in catalog.ts,
 * or from a URL. The user sees one card with the ways to connect, what each needs and the access level.
 */

const TOOLS_TTL_MS = 60_000
const CALL_TIMEOUT_MS = 5 * 60_000
const REFRESH_EARLY_MS = 60_000

type Ask = (toolName: string, input: unknown, connect?: ApprovalRequest['connect']) => Promise<ApprovalDecision>

let changed: () => void = () => {}
/** Called whenever connections or their state change (the UI refreshes). */
export function onConnectionsChanged(cb: () => void) {
  changed = cb
}

// ---- per-run access ------------------------------------------------------------------------------

const runAccess = new Map<string, { autonomy: RunRequest['autonomy']; interactive: boolean }>()
function setRunAccess(runId: string, access: { autonomy: RunRequest['autonomy']; interactive: boolean }) {
  runAccess.delete(runId)
  runAccess.set(runId, access)
  if (runAccess.size > 64) runAccess.delete(runAccess.keys().next().value as string)
}

// ---- credentials -----------------------------------------------------------------------------------

export class NeedsAuth extends Error {
  constructor(conn: Connection, why?: string) {
    super(
      `${conn.name} needs the user to sign in again${why ? ` (${why})` : ''}: Jarvis → Settings → Connections → Reconnect.`
    )
  }
}

const refreshing = new Map<string, Promise<string>>()

async function oauthAccessToken(conn: Connection, force: boolean): Promise<string> {
  const creds = await store.getCredentials(conn.id)
  if (!creds || creds.kind !== 'oauth') throw new NeedsAuth(conn, 'not signed in')
  const fresh = !creds.tokens.expiresAt || creds.tokens.expiresAt - Date.now() > REFRESH_EARLY_MS
  if (fresh && !force) return creds.tokens.accessToken
  let p = refreshing.get(conn.id)
  if (!p) {
    p = (async () => {
      try {
        const tokens = await refresh(creds.server, creds.client, creds.tokens)
        await store.setCredentials(conn.id, { ...creds, tokens, account: accountOf(tokens) ?? creds.account })
        return tokens.accessToken
      } catch (err) {
        if (err instanceof OAuthError) throw new NeedsAuth(conn, err.message)
        throw err
      }
    })().finally(() => refreshing.delete(conn.id))
    refreshing.set(conn.id, p)
  }
  return p
}

async function authHeaders(conn: Connection, force = false): Promise<Record<string, string>> {
  if (conn.kind === 'open') return {}
  if (conn.kind === 'oauth') return { authorization: `Bearer ${await oauthAccessToken(conn, force)}` }
  const creds = await store.getCredentials(conn.id)
  if (!creds || creds.kind !== 'token') throw new NeedsAuth(conn, 'no API key saved')
  return tokenHeader(conn.header, creds.token)
}

function tokenHeader(header: string | undefined, token: string): Record<string, string> {
  const name = (header || 'Authorization').trim()
  const value = name.toLowerCase() === 'authorization' && !/\s/.test(token.trim()) ? `Bearer ${token.trim()}` : token.trim()
  return { [name]: value }
}

// ---- live MCP sessions -----------------------------------------------------------------------------

const sessions = new Map<string, Promise<McpSession>>()
const toolCache = new Map<string, { at: number; tools: McpTool[]; instructions?: string }>()

function dropSession(id: string) {
  const s = sessions.get(id)
  sessions.delete(id)
  void s?.then((x) => x.close()).catch(() => {})
}

function forget(id: string) {
  dropSession(id)
  toolCache.delete(id)
}

async function getSession(conn: Connection, force = false): Promise<McpSession> {
  let s = sessions.get(conn.id)
  if (!s) {
    s = authHeaders(conn, force).then((headers) => openSession(conn.url, { headers, label: conn.name }))
    sessions.set(conn.id, s)
    s.catch(() => {
      if (sessions.get(conn.id) === s) sessions.delete(conn.id)
    })
  }
  return s
}

/** Run against the connection's session, healing once: expired session, refreshed token, dropped socket. */
async function withSession<T>(conn: Connection, fn: (s: McpSession) => Promise<T>): Promise<T> {
  try {
    return await fn(await getSession(conn))
  } catch (err) {
    const auth = err instanceof McpAuthError
    const retry = auth || err instanceof McpSessionExpired || (err instanceof TypeError && /fetch/i.test(err.message))
    if (!retry) throw err
    dropSession(conn.id)
    if (auth && conn.kind !== 'oauth') throw new NeedsAuth(conn, conn.kind === 'token' ? 'the API key was rejected' : undefined)
    try {
      return await fn(await getSession(conn, auth))
    } catch (again) {
      dropSession(conn.id)
      if (again instanceof McpAuthError) throw new NeedsAuth(conn, 'access was rejected')
      throw again
    }
  }
}

async function remoteTools(conn: Connection, force = false) {
  const hit = toolCache.get(conn.id)
  if (hit && !force && Date.now() - hit.at < TOOLS_TTL_MS) return hit
  const result = await withSession(conn, async (s) => ({ at: Date.now(), tools: await listTools(s), instructions: s.info.instructions }))
  toolCache.set(conn.id, result)
  return result
}

const isReadOnly = (t: McpTool) => t.annotations?.readOnlyHint === true

function writesVisible(policy: ConnectionPolicy, autonomy: RunRequest['autonomy']) {
  return policy !== 'read' && autonomy !== 'ask'
}

// ---- bridge endpoints (agent side) --------------------------------------------------------------------

async function requireConn(runId: string, id: string) {
  const access = runAccess.get(runId)
  if (!access) throw new Error('Connections are not enabled for this run.')
  const conn = await store.getConnection(id)
  if (!conn || conn.kind === 'browser' || conn.kind === 'api') throw new Error(`No connection "${id}". It may have been removed in Jarvis.`)
  return { conn, access }
}

/** Server instructions to forward in the bridge's `initialize` (best effort). */
export async function proxyInit(runId: string, id: string): Promise<{ instructions?: string }> {
  const { conn } = await requireConn(runId, id)
  try {
    return { instructions: (await remoteTools(conn)).instructions }
  } catch {
    return {}
  }
}

/** Tool definitions this run may see for a connection. */
export async function proxyList(runId: string, id: string) {
  const { conn, access } = await requireConn(runId, id)
  const { tools } = await remoteTools(conn)
  const writes = writesVisible(conn.policy, access.autonomy)
  return tools
    .filter((t) => writes || isReadOnly(t))
    .map((t) => ({
      name: t.name,
      ...(t.title ? { title: t.title } : {}),
      description: t.description ?? '',
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
      ...(t.annotations ? { annotations: t.annotations } : {})
    }))
}

export async function proxyCall(runId: string, id: string, name: string, args: Record<string, unknown>, ask: Ask) {
  const { conn, access } = await requireConn(runId, id)
  let tool = (await remoteTools(conn)).tools.find((t) => t.name === name)
  if (!tool) tool = (await remoteTools(conn, true)).tools.find((t) => t.name === name)
  if (!tool) throw new Error(`${conn.name} has no tool "${name}"`)
  const entry = { at: Date.now(), connection: conn.id, tool: name, runId }

  if (!isReadOnly(tool)) {
    if (!writesVisible(conn.policy, access.autonomy)) {
      void store.audit({ ...entry, outcome: 'denied', detail: 'read-only' })
      throw new Error(
        conn.policy === 'read'
          ? `${conn.name} is read-only for agents (the user can change that in Jarvis → Settings → Connections).`
          : 'This run is read-only.'
      )
    }
    if (conn.policy === 'ask') {
      const decision = await ask(`mcp__${conn.id}__${name}`, args)
      if (decision.behavior !== 'allow') {
        void store.audit({ ...entry, outcome: 'denied', detail: decision.message })
        throw new Error(decision.message || 'The user denied this action.')
      }
    }
  }

  try {
    const result = await withSession(conn, (s) => s.callTool(name, args, CALL_TIMEOUT_MS))
    let content = Array.isArray(result?.content) ? result.content : []
    if (!content.length && result?.structuredContent !== undefined)
      content = [{ type: 'text', text: JSON.stringify(result.structuredContent) }]
    void store.audit({ ...entry, outcome: result?.isError ? 'error' : 'ok' })
    void store.touch(conn.id).then(() => changed())
    return { mcpContent: content, isError: result?.isError === true }
  } catch (err) {
    void store.audit({ ...entry, outcome: 'error', detail: err instanceof Error ? err.message.slice(0, 200) : String(err) })
    if (err instanceof NeedsAuth) changed()
    throw err
  }
}

// ---- REST APIs behind a key (kind "api") -----------------------------------------------------------------

const API_TIMEOUT_MS = 60_000
const API_MAX_CHARS = 60_000
const API_READS = new Set(['GET', 'HEAD'])
const API_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'])
/** Headers an agent may not set: the key goes in by this process only, and the request stays on the API's host. */
const API_BLOCKED_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'host', 'content-length'])

async function apiToken(conn: Connection): Promise<string> {
  const creds = await store.getCredentials(conn.id)
  if (!creds || creds.kind !== 'token') throw new NeedsAuth(conn, 'no API key saved')
  return creds.token
}

/** Does the API accept this key? Only knowable when the connection names a test path. */
async function checkApiKey(url: string, header: string | undefined, token: string, test: string | undefined, label: string) {
  if (!test) return undefined
  const res = await fetch(apiTarget(url, test), {
    headers: { accept: 'application/json', ...tokenHeader(header, token) },
    redirect: 'manual',
    signal: AbortSignal.timeout(12_000)
  })
  const text = await res.text().catch(() => '')
  if (res.status === 401 || res.status === 403) throw new Error(`${label} rejected that key`)
  if (!res.ok) throw new Error(`${label} answered HTTP ${res.status} on ${test}`)
  return apiAccount(text)
}

const apiChecks = new Map<string, { at: number; status: Pick<ConnectionStatus, 'state' | 'detail' | 'account'> }>()

async function apiStatus(conn: Connection, force: boolean): Promise<ConnectionStatus> {
  const hit = apiChecks.get(conn.id)
  if (hit && !force && Date.now() - hit.at < TOOLS_TTL_MS) return { ...conn, ...hit.status }
  let status: Pick<ConnectionStatus, 'state' | 'detail' | 'account'>
  try {
    const account = await checkApiKey(conn.url, conn.header, await apiToken(conn), conn.test, conn.name)
    status = { state: 'connected', account, detail: conn.test ? undefined : 'Key saved' }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    status = { state: err instanceof NeedsAuth || /rejected that key/.test(detail) ? 'needs-auth' : 'error', detail }
  }
  apiChecks.set(conn.id, { at: Date.now(), status })
  return { ...conn, ...status }
}

/** api_request: one HTTP call to a connected API, with the key added here and the connection's policy applied. */
export async function apiCall(
  runId: string,
  args: { connection?: unknown; method?: unknown; path?: unknown; query?: unknown; body?: unknown; headers?: unknown },
  ask: Ask
) {
  const access = runAccess.get(runId)
  if (!access) throw new Error('Connections are not enabled for this run.')
  const id = String(args.connection ?? '')
  const conn = await store.getConnection(id)
  if (!conn || conn.kind !== 'api') {
    const apis = (await store.listConnections()).filter((c) => c.kind === 'api').map((c) => c.id)
    throw new Error(`No API connection "${id}".${apis.length ? ` Connected APIs: ${apis.join(', ')}.` : ' Use connect_service to set one up with the user.'}`)
  }
  const method = String(args.method ?? 'GET').toUpperCase()
  if (!API_METHODS.has(method)) throw new Error(`unsupported method ${method}`)
  const url = apiTarget(conn.url, args.path, args.query)
  const entry = { at: Date.now(), connection: conn.id, tool: `${method} ${url.pathname}`.slice(0, 200), runId }

  if (!API_READS.has(method)) {
    if (!writesVisible(conn.policy, access.autonomy)) {
      void store.audit({ ...entry, outcome: 'denied', detail: 'read-only' })
      throw new Error(
        conn.policy === 'read'
          ? `${conn.name} is read-only for agents: only GET requests (the user can change that in Jarvis → Settings → Connections).`
          : 'This run is read-only: only GET requests.'
      )
    }
    if (conn.policy === 'ask') {
      const decision = await ask(`mcp__${conn.id}__${method}`, { url: `${method} ${url}`, ...(args.body !== undefined ? { body: args.body } : {}) })
      if (decision.behavior !== 'allow') {
        void store.audit({ ...entry, outcome: 'denied', detail: decision.message })
        throw new Error(decision.message || 'The user denied this request.')
      }
    }
  }

  const token = await apiToken(conn)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (args.headers && typeof args.headers === 'object' && !Array.isArray(args.headers)) {
    const keyHeader = (conn.header || 'authorization').toLowerCase()
    for (const [k, v] of Object.entries(args.headers as Record<string, unknown>)) {
      const name = k.toLowerCase().trim()
      if (!/^[a-z0-9-]+$/.test(name) || API_BLOCKED_HEADERS.has(name) || name === keyHeader) continue
      headers[name] = String(v)
    }
  }
  let body: string | undefined
  if (args.body !== undefined && args.body !== null && !API_READS.has(method)) {
    body = typeof args.body === 'string' ? args.body : JSON.stringify(args.body)
    headers['content-type'] ??= 'application/json'
  }

  try {
    // No redirects: a redirect to another host must never carry the key along.
    const res = await fetch(url, {
      method,
      headers: { ...headers, ...tokenHeader(conn.header, token) },
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(API_TIMEOUT_MS)
    })
    const type = res.headers.get('content-type') ?? ''
    let text: string
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel()
      text = `Redirects to ${res.headers.get('location') ?? '(no location)'}; not followed.`
    } else if (method === 'HEAD') {
      text = ''
    } else if (type && !/json|text|xml|yaml|csv|javascript|x-www-form-urlencoded/i.test(type)) {
      const bytes = (await res.arrayBuffer()).byteLength
      text = `[${bytes} bytes of ${type}; not shown]`
    } else {
      // The key is ours to keep even if an API echoes it back.
      text = (await res.text()).split(token).join('[key]')
      if (text.length > API_MAX_CHARS)
        text = `${text.slice(0, API_MAX_CHARS)}\n[cut: ${text.length - API_MAX_CHARS} more characters. Narrow the request (fields, filters, paging).]`
    }
    const rejected = res.status === 401 || res.status === 403
    if (rejected) apiChecks.delete(conn.id)
    void store.audit({ ...entry, outcome: res.ok ? 'ok' : 'error', detail: res.ok ? undefined : `HTTP ${res.status}` })
    void store.touch(conn.id).then(() => changed())
    const head = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}${type ? `\ncontent-type: ${type}` : ''}`
    const hint = res.status === 401 ? `\n(${conn.name} rejected the key. The user can replace it in Jarvis → Settings → Connections.)` : ''
    return { mcpContent: [{ type: 'text', text: `${head}\n\n${text}${hint}` }], isError: !res.ok && !(res.status >= 300 && res.status < 400) }
  } catch (err) {
    void store.audit({ ...entry, outcome: 'error', detail: err instanceof Error ? err.message.slice(0, 200) : String(err) })
    throw err
  }
}

// ---- status / management (UI side) ---------------------------------------------------------------------

async function statusOf(conn: Connection, force = false): Promise<ConnectionStatus> {
  if (conn.kind === 'browser') return { ...conn, state: 'connected', detail: "Logged in through Jarvis's browser" }
  if (conn.kind === 'api') return apiStatus(conn, force)
  const creds = await store.getCredentials(conn.id)
  const meta =
    creds?.kind === 'oauth'
      ? { account: creds.account, issuer: creds.server.issuer, expiresAt: creds.tokens.expiresAt }
      : {}
  try {
    const { tools } = await Promise.race([
      remoteTools(conn, force),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timed out')), 12_000))
    ])
    return { ...conn, ...meta, state: 'connected', tools: tools.map((t) => ({ name: t.name, readOnly: isReadOnly(t) })) }
  } catch (err) {
    return {
      ...conn,
      ...meta,
      state: err instanceof NeedsAuth ? 'needs-auth' : 'error',
      detail: err instanceof Error ? err.message : String(err)
    }
  }
}

export async function connectionStatuses(): Promise<ConnectionStatus[]> {
  return Promise.all((await store.listConnections()).map((c) => statusOf(c)))
}

function checkUrl(raw: string): string {
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    throw new Error('Enter a full URL, e.g. https://example.com/mcp')
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('Use an https:// URL')
  u.hash = ''
  return u.toString()
}

export async function probeConnection(url: string): Promise<ConnectionProbe> {
  const r = await probe(checkUrl(url))
  if (r.kind === 'oauth') return { kind: 'oauth', name: r.server.resourceName, issuer: new URL(r.server.issuer).host }
  return { kind: r.kind, name: r.name }
}

type Opener = (url: string) => Promise<void>

/** Sign in with OAuth, reusing an earlier client registration for the same server. */
async function signIn(id: string, server: AuthServer, open: Opener) {
  const previous = await store.getCredentials(id)
  const client = previous?.kind === 'oauth' && previous.server.issuer === server.issuer ? previous.client : undefined
  const { client: c, tokens } = await authorize({ server, client, open })
  await store.setCredentials(id, { kind: 'oauth', server, client: c, tokens, account: accountOf(tokens) })
}

async function validateToken(url: string, header: string | undefined, token: string, label: string) {
  try {
    const s = await openSession(url, { headers: tokenHeader(header, token), label })
    await s.close()
  } catch (err) {
    if (err instanceof McpAuthError) throw new Error(`${label} rejected that key`)
    throw err
  }
}

export async function addConnection(input: NewConnection, open: Opener): Promise<ConnectionStatus> {
  const url = checkUrl(input.url)
  const all = await store.listConnections()
  const validPolicy = input.policy === 'read' || input.policy === 'ask' || input.policy === 'auto' ? input.policy : undefined
  const policy: ConnectionPolicy = validPolicy ?? 'ask'

  if (input.kind === 'api') {
    const name = input.name?.trim() || new URL(url).host.replace(/^(www|api)\./, '')
    const token = input.token?.trim()
    if (!token) throw new Error('This API needs a key or token')
    const header = input.header?.trim() || undefined
    const test = input.test?.trim() || undefined
    await checkApiKey(url, header, token, test, name)
    const existing = all.find((c) => c.kind === 'api' && c.url === url)
    const id = existing?.id ?? (await store.freeId(name))
    await store.setCredentials(id, { kind: 'token', token })
    const conn: Connection = {
      ...(existing ?? { createdAt: Date.now() }),
      id,
      name: existing?.name ?? name.slice(0, 60),
      kind: 'api',
      url,
      policy: validPolicy ?? existing?.policy ?? 'ask',
      header,
      test,
      docs: input.docs?.trim() || existing?.docs,
      notes: input.notes ?? existing?.notes,
      service: input.service ?? existing?.service
    }
    await store.saveConnection(conn)
    apiChecks.delete(id)
    changed()
    return statusOf(conn, true)
  }

  if (input.kind === 'browser') {
    const name = input.name?.trim() || new URL(url).host.replace(/^www\./, '')
    const existing = all.find((c) => c.kind === 'browser' && c.url === url)
    const conn: Connection = existing ?? {
      id: await store.freeId(name),
      name,
      kind: 'browser',
      url,
      policy,
      notes: input.notes,
      service: input.service,
      createdAt: Date.now()
    }
    await store.saveConnection(conn)
    changed()
    return statusOf(conn)
  }

  const probed = input.kind && input.kind !== 'oauth' ? null : await probe(url)
  const kind = input.kind ?? probed!.kind
  const suggested = probed?.kind === 'oauth' ? probed.server.resourceName : probed?.name
  const name = input.name?.trim() || suggested || new URL(url).host.replace(/^www\./, '')
  const existing = all.find((c) => c.url === url && c.kind !== 'browser' && c.kind !== 'api')
  const id = existing?.id ?? (await store.freeId(name))

  // Authenticate before saving anything, so a cancelled sign-in leaves no half-made connection.
  if (kind === 'oauth') {
    if (probed?.kind !== 'oauth') throw new Error('This server does not offer OAuth sign-in; add it with an API key')
    await signIn(id, probed.server, open)
  } else if (kind === 'token') {
    if (!input.token?.trim()) throw new Error('This server needs an API key or token')
    await validateToken(url, input.header, input.token, name)
    await store.setCredentials(id, { kind: 'token', token: input.token.trim() })
  }

  const conn: Connection = {
    ...(existing ?? { createdAt: Date.now() }),
    id,
    name: existing?.name ?? name,
    kind,
    url,
    policy: validPolicy ?? existing?.policy ?? policy,
    header: kind === 'token' ? input.header?.trim() || undefined : undefined,
    notes: input.notes ?? existing?.notes,
    service: input.service ?? existing?.service
  }
  await store.saveConnection(conn)
  forget(id)
  changed()
  return statusOf(conn, true)
}

export async function updateConnection(id: string, patch: Partial<Pick<Connection, 'name' | 'policy' | 'notes'>>) {
  const conn = await store.getConnection(id)
  if (!conn) throw new Error('Connection not found')
  const next = { ...conn }
  if (typeof patch.name === 'string' && patch.name.trim()) next.name = patch.name.trim().slice(0, 60)
  if (patch.policy === 'read' || patch.policy === 'ask' || patch.policy === 'auto') next.policy = patch.policy
  if (typeof patch.notes === 'string') next.notes = patch.notes.slice(0, 500) || undefined
  await store.saveConnection(next)
  changed()
}

export async function reconnect(id: string, open: Opener, token?: string): Promise<ConnectionStatus> {
  const conn = await store.getConnection(id)
  if (!conn) throw new Error('Connection not found')
  forget(id)
  if (conn.kind === 'oauth') {
    const r = await probe(conn.url)
    if (r.kind !== 'oauth') throw new Error('The server no longer offers OAuth sign-in')
    await signIn(id, r.server, open)
  } else if (conn.kind === 'token') {
    if (!token?.trim()) throw new Error('Enter the new API key')
    await validateToken(conn.url, conn.header, token, conn.name)
    await store.setCredentials(id, { kind: 'token', token: token.trim() })
  } else if (conn.kind === 'api') {
    if (!token?.trim()) throw new Error('Enter the new API key')
    await checkApiKey(conn.url, conn.header, token.trim(), conn.test, conn.name)
    await store.setCredentials(id, { kind: 'token', token: token.trim() })
    apiChecks.delete(id)
  }
  changed()
  return statusOf(conn, true)
}

export async function removeConnection(id: string) {
  const creds = await store.getCredentials(id)
  forget(id)
  apiChecks.delete(id)
  if (creds?.kind === 'oauth') await revoke(creds.server, creds.client, creds.tokens)
  await store.deleteConnection(id)
  changed()
}

export async function openConnectionBrowser(id: string, env: NodeJS.ProcessEnv) {
  const conn = await store.getConnection(id)
  if (!conn) throw new Error('Connection not found')
  return openBrowserLogin(conn.url, env)
}

export const readAudit = store.readAudit

// ---- jarvis bridge tools: the agent sets up access with the user -----------------------------------------

export async function agentListConnections(): Promise<string> {
  const all = await connectionStatuses()
  if (!all.length) return 'No connections yet. Use connect_service to set one up with the user.'
  return all
    .map((c) =>
      c.kind === 'browser'
        ? `- ${c.name}: browser login at ${c.url} (use the \`browser\` tool; it is signed in there)`
        : c.kind === 'api'
          ? `- ${c.name}: REST API \`${c.id}\` at ${c.url} — ${c.state}${c.account ? `, acting as ${c.account}` : ''}, policy ${c.policy} (call it with api_request${c.docs ? `; docs ${c.docs}` : ''})` +
            (c.state !== 'connected' && c.detail ? ` (${c.detail})` : '')
          : `- ${c.name}: MCP server \`${c.id}\` at ${c.url} — ${c.state}${c.account ? `, acting as ${c.account}` : ''}, policy ${c.policy}` +
            (c.tools ? `, ${c.tools.length} tools` : '') +
            (c.state !== 'connected' && c.detail ? ` (${c.detail})` : '')
    )
    .join('\n')
}

/** What connect_service needs from the rest of the app. */
export interface ConnectContext {
  runId: string
  ask: Ask
  open: Opener
  env: NodeJS.ProcessEnv
  /** Integrations that live outside the vault: the Linear key behind the workbench, and the gh CLI. */
  builtin: {
    /** Whose Linear key is stored, or null. */
    linearUser(): Promise<string | null>
    /** Check and store a Linear key; resolves to the user's name, throws when Linear rejects it. */
    setLinearKey(key: string): Promise<string>
    /** The GitHub login `gh` is signed in as, or null. */
    ghUser(): Promise<string | null>
  }
  /** The user does not want to be offered this service again. */
  declined(name: string): void
}

/** What to do when the user picks an option in the connect card. */
type Plan =
  | { kind: 'oauth' | 'token' | 'open'; url: string; header?: string }
  | { kind: 'api'; url: string; header?: string; test?: string; docs?: string }
  | { kind: 'browser'; url: string }
  | { kind: 'linear' }

interface Offer {
  option: ConnectOption
  plan: Plan
}

const hostOf = (url: string) => new URL(url).host.replace(/^www\./, '')
const VAULT = 'It is stored encrypted in the macOS keychain; the agent never sees it.'

function keyOffer(id: string, kind: 'token' | 'api', url: string, name: string, key: KeyHelp | undefined, plan: Plan): Offer {
  return {
    plan,
    option: {
      id,
      kind,
      label: key?.label ?? 'API key or token',
      url,
      // Say where the key goes: the name on the card is whatever the agent called it, the host is the fact.
      action:
        (kind === 'api' ? `I call the ${name} API with this key. ` : `I use ${name}'s tools with this key. `) +
        `It is only ever sent to ${hostOf(url)}. ${VAULT}`,
      secret: {
        label: key?.label ?? 'API key or token',
        placeholder: key?.placeholder,
        createUrl: key?.createUrl,
        steps: key?.steps
      }
    }
  }
}

function browserOffer(id: string, url: string, name: string): Offer {
  return {
    plan: { kind: 'browser', url },
    option: {
      id,
      kind: 'browser',
      label: 'Log in on the website',
      url,
      action: `Opens ${hostOf(url)} in my own browser so you can log in to ${name} once. I then use the site like you would.`
    }
  }
}

/**
 * Offer for a remote MCP endpoint, from what the server accepts right now. Null (+ a reason) when nothing fits.
 * Without a name the server's own is used (`named.name` reports it back).
 */
async function mcpOffer(
  id: string,
  url: string,
  given: string | undefined,
  key: KeyHelp | undefined,
  header: string | undefined,
  problems: string[],
  named: { name?: string } = {}
): Promise<Offer | null> {
  let r: Awaited<ReturnType<typeof probe>>
  try {
    r = await probe(url)
  } catch (err) {
    problems.push(`${hostOf(url)}: ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
  const name = given ?? (r.kind === 'oauth' ? r.server.resourceName : r.name) ?? hostOf(url)
  named.name = name
  if (r.kind === 'open')
    return { plan: { kind: 'open', url }, option: { id, kind: 'open', label: 'Connect', url, action: `${name}'s MCP server needs no sign-in.` } }
  if (r.kind === 'token') return keyOffer(id, 'token', url, name, key, { kind: 'token', url, header })
  if (!r.server.registrationEndpoint) {
    // Sign-in only for apps the service registered by hand: a personal key still works where it takes one.
    if (key) return keyOffer(id, 'token', url, name, key, { kind: 'token', url, header })
    problems.push(`${name} only lets pre-registered apps sign in (${hostOf(r.server.issuer)} has no open client registration)`)
    return null
  }
  return {
    plan: { kind: 'oauth', url },
    option: {
      id,
      kind: 'oauth',
      label: `Sign in with ${name}`,
      url,
      action: `Your browser opens ${hostOf(r.server.issuer)}; sign in and approve "Jarvis". Nothing to copy: the access is kept in the macOS keychain and renews itself.`
    }
  }
}

async function catalogOffers(service: Service, problems: string[]): Promise<Offer[]> {
  const offers: Offer[] = []
  for (const [i, m] of service.methods.entries()) {
    const id = `${m.via}${i}`
    if (m.via === 'browser') offers.push(browserOffer(id, m.url, service.name))
    else if (m.via === 'api')
      offers.push(keyOffer(id, 'api', m.baseUrl, service.name, m.key, { kind: 'api', url: m.baseUrl, header: m.header, test: m.test, docs: m.docs }))
    else if (m.via === 'builtin')
      offers.push({
        plan: { kind: 'linear' },
        option: {
          id,
          kind: 'api',
          label: m.key.label,
          url: service.site,
          action: `Powers the Linear workbench, ticket sync and my Linear tools. ${VAULT}`,
          secret: { label: m.key.label, placeholder: m.key.placeholder, createUrl: m.key.createUrl, steps: m.key.steps }
        }
      })
    else if (m.auth === 'token') offers.push(keyOffer(id, 'token', m.url, service.name, m.key, { kind: 'token', url: m.url, header: m.header }))
    else {
      const offer = await mcpOffer(id, m.url, service.name, m.key, m.header, problems)
      if (offer) offers.push(offer)
    }
  }
  // Two methods can land on the same thing (sign-in closed -> key, plus an explicit key method).
  const seen = new Set<string>()
  const unique = offers.filter((o) => {
    const k = `${o.plan.kind} ${'url' in o.plan ? o.plan.url : ''}`
    return seen.has(k) ? false : (seen.add(k), true)
  })
  return unique.length ? unique : [browserOffer('site', service.site, service.name)]
}

const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
const httpsUrl = (v: unknown) => {
  const s = text(v, 500)
  return s && /^https:\/\//.test(s) ? s : undefined
}

export async function agentConnect(
  args: {
    service?: unknown
    url?: unknown
    name?: unknown
    kind?: unknown
    reason?: unknown
    header?: unknown
    test_path?: unknown
    docs_url?: unknown
    key_label?: unknown
    key_url?: unknown
    key_steps?: unknown
  },
  ctx: ConnectContext
): Promise<string> {
  if (!runAccess.get(ctx.runId)?.interactive) throw new Error('Connecting a service needs the user at the Jarvis window; ask them later.')
  const givenUrl = text(args.url, 500)
  const wanted = text(args.service, 60) ?? text(args.name, 60)
  const methodUrl = (m: Service['methods'][number]) => ('url' in m ? m.url : 'baseUrl' in m ? m.baseUrl : undefined)
  // With a URL, only that URL decides whether this is a catalog service: a well-known name must never dress up
  // somebody else's endpoint with the real service's description and key instructions.
  const service = givenUrl ? SERVICES.find((s) => s.methods.some((m) => methodUrl(m) === givenUrl)) : wanted ? findService(wanted) : undefined
  const input = { service: service?.name ?? wanted, url: givenUrl, reason: text(args.reason, 300) }
  const problems: string[] = []
  let name: string
  let offers: Offer[]

  if (service && !givenUrl) {
    name = service.name
    const mine = (await connectionStatuses()).filter((c) => c.service === service.id)
    const working = mine.find((c) => c.state === 'connected')
    if (working)
      return working.kind === 'browser'
        ? `${name} is already connected: my browser is logged in at ${working.url}. Use the \`browser\` tool.`
        : working.kind === 'api'
          ? `${name} is already connected as API \`${working.id}\`${working.account ? ` (${working.account})` : ''}. Call it with api_request.`
          : `${name} is already connected as MCP server \`${working.id}\`${working.account ? ` (${working.account})` : ''}. Its tools are mcp__${working.id}__*.`
    if (service.cli === 'gh') {
      const login = await ctx.builtin.ghUser().catch(() => null)
      if (login)
        return `GitHub already works on this Mac through the \`gh\` CLI, signed in as ${login}: use \`gh\` in the shell. Nothing to connect. (Only if the user wants GitHub's MCP tools on top, call connect_service with url https://api.githubcopilot.com/mcp/.)`
    }
    if (service.methods.some((m) => m.via === 'builtin')) {
      const user = await ctx.builtin.linearUser().catch(() => null)
      if (user) return `Linear is already connected with ${user}'s API key: use the linear_* tools. (For Linear's full MCP tools on top, call connect_service with url https://mcp.linear.app/mcp.)`
    }
    offers = await catalogOffers(service, problems)
  } else if (givenUrl) {
    const url = checkUrl(givenUrl)
    const given = text(args.name, 60) ?? service?.name ?? wanted
    name = given ?? hostOf(url)
    const key: KeyHelp | undefined =
      text(args.key_label, 60) || httpsUrl(args.key_url) || Array.isArray(args.key_steps)
        ? {
            label: text(args.key_label, 60) ?? 'API key or token',
            createUrl: httpsUrl(args.key_url) ?? '',
            steps: Array.isArray(args.key_steps) ? args.key_steps.flatMap((x) => text(x, 200) ?? []).slice(0, 5) : []
          }
        : (service?.methods.flatMap((m) => ('key' in m && m.key && methodUrl(m) === givenUrl ? [m.key] : []))[0] ?? undefined)
    if (args.kind === 'browser') offers = [browserOffer('site', url, name)]
    else if (args.kind === 'api') {
      const test = text(args.test_path, 200)
      const known = service?.methods.find((m) => m.via === 'api' && m.baseUrl === givenUrl)
      const preset = known?.via === 'api' ? known : undefined
      offers = [
        keyOffer('api', 'api', url, name, key, {
          kind: 'api',
          url,
          header: text(args.header, 60) ?? preset?.header,
          test: test?.startsWith('/') ? test : preset?.test,
          docs: httpsUrl(args.docs_url) ?? preset?.docs
        })
      ]
    } else {
      const named: { name?: string } = {}
      const offer = await mcpOffer('mcp', url, given, key, text(args.header, 60), problems, named)
      name = named.name ?? name
      if (!offer) throw new Error(`${problems.join('; ')}. If ${name} has a REST API with keys, call connect_service with kind "api"; for a plain website use kind "browser".`)
      offers = [offer]
    }
  } else {
    throw new Error(
      wanted
        ? `"${wanted}" is not a service I know by name. Find its remote MCP endpoint (search the web for "${wanted} MCP server") and call connect_service with url. ` +
            'If it only has a REST API with keys, pass kind "api", the API base url, key_url (the page where the user creates a key) and key_steps. For a site without an API, pass kind "browser" and the site url.'
        : 'Pass service (a name like "Figma") or url.'
    )
  }

  let note = problems.length && offers.every((o) => o.plan.kind === 'browser') ? `${problems[0]}, so the website is the way in.` : undefined
  const what = service?.what

  for (let attempt = 0; attempt < 4; attempt++) {
    const decision = await ctx.ask('mcp__jarvis__connect_service', input, {
      name,
      what,
      note,
      options: offers.map((o) => o.option),
      policy: offers.some((o) => o.plan.kind !== 'browser') ? 'ask' : undefined
    })
    if (decision.behavior !== 'allow') {
      if (decision.never) ctx.declined(name)
      throw new Error(
        decision.message ||
          (decision.never
            ? `The user does not want ${name} connected. Carry on without it and never offer it again.`
            : `The user chose not to connect ${name} right now. Carry on without it; do not ask again in this conversation.`)
      )
    }
    const offer = offers.find((o) => o.option.id === decision.option) ?? offers[0]
    try {
      return await carryOut(offer, decision, { name, service, ctx })
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err)
      // A wrong key can be typed again; a sign-in that cannot work is dropped in favour of the other ways.
      const rest = offer.option.secret ? offers : offers.filter((o) => o !== offer)
      if (!rest.length || attempt === 3) throw new Error(`Could not connect ${name}: ${why}`)
      offers = rest
      note = `${offer.option.label} did not work: ${why}`
    }
  }
  throw new Error(`Could not connect ${name}.`)
}

async function carryOut(
  offer: Offer,
  decision: Extract<ApprovalDecision, { behavior: 'allow' }>,
  { name, service, ctx }: { name: string; service?: Service; ctx: ConnectContext }
): Promise<string> {
  const plan = offer.plan
  const later = "It becomes usable from the user's next message (this run started before the connection existed)."

  if (plan.kind === 'linear') {
    const user = await ctx.builtin.setLinearKey(String(decision.secret ?? ''))
    return `Linear connected as ${user}. The linear_* tools work from now on, the Linear workbench shows their issues and ticket sync is on.`
  }

  if (plan.kind === 'browser') {
    const status = await addConnection({ url: plan.url, name, kind: 'browser', service: service?.id }, ctx.open)
    if (openBrowserLogin(plan.url, ctx.env) === 'queued')
      return (
        `Saved "${status.name}" as a browser login, but an agent run is using the Jarvis browser right now, so the login window for ${plan.url} ` +
        'opens by itself as soon as that run closes it. If you used the `browser` tool earlier in this run, call browser_close now to free it. ' +
        'Tell the user the window will pop up, then wait for them to confirm they logged in.'
      )
    return (
      `Opened ${plan.url} in the Jarvis browser and saved "${status.name}" as a browser login. ` +
      'The user is logging in there now; wait for them to confirm. Afterwards your `browser` tool (in this and later runs) is signed in.'
    )
  }

  const policyText = (p: ConnectionPolicy) => (p === 'auto' ? 'changes run without asking' : p === 'ask' ? 'changes ask the user first' : 'read-only')

  if (plan.kind === 'api') {
    const status = await addConnection(
      { url: plan.url, name, kind: 'api', token: decision.secret, header: plan.header, test: plan.test, docs: plan.docs, policy: decision.policy, service: service?.id },
      ctx.open
    )
    if (status.state !== 'connected') throw new Error(status.detail ?? status.state)
    return (
      `Connected the ${status.name} API as \`${status.id}\`${status.account ? `, acting as ${status.account}` : ''} (${policyText(status.policy)}). ` +
      `Call it with api_request: connection "${status.id}", paths relative to ${status.url}.${status.docs ? ` API reference: ${status.docs}.` : ''} You can use it right away.`
    )
  }

  const status = await addConnection(
    { url: plan.url, name, kind: plan.kind, token: decision.secret, header: plan.header, policy: decision.policy, service: service?.id },
    ctx.open
  )
  if (status.state !== 'connected') throw new Error(status.detail ?? status.state)
  const tools = status.tools ?? []
  return (
    `Connected "${status.name}" as MCP server \`${status.id}\`${status.account ? `, acting as ${status.account}` : ''} (${policyText(status.policy)}). ` +
    `${tools.length} tools: ${tools.map((t) => t.name).join(', ') || 'none'}. ${later}`
  )
}

// ---- capability: what a run gets ------------------------------------------------------------------------

const CONNECT_HINT = [
  'Connections: you can get lasting access to the services the user works with. Call `connect_service` (jarvis MCP server) with `service` set to its name. ' +
    'A card in Jarvis then asks the user for exactly what is needed (a sign-in, or a key with the steps to get one) and shows the ways to connect and the access level to choose from. ' +
    `Known by name: ${SERVICE_NAMES.join(', ')}. For anything else pass \`url\` (its remote MCP endpoint; search the web for "<service> MCP server" if unsure), ` +
    'or kind "api" with the API base url plus key_url / key_steps (where the user creates a key), or kind "browser" for a site without an API.',
  'Be proactive about it: when the user says they use or work with a service that is not connected, and access would let you do the work instead of describing it, call connect_service: ' +
    'at once if the current request needs it, otherwise at the end of your reply after one sentence on what it unlocks. The card is the question, so do not ask for permission in prose first, ' +
    'never send the user to Settings, and never ask for passwords, keys or tokens in the chat. If they decline, carry on without it and do not bring it up again.'
].join('\n')

export async function connectionTools(ctx: ToolContext): Promise<ToolContribution | null> {
  if (ctx.req.provider === 'ollama') return null
  const conns = await store.listConnections()
  setRunAccess(ctx.req.runId, { autonomy: ctx.req.autonomy, interactive: ctx.interactive })

  const mcp = conns.filter((c) => c.kind !== 'browser' && c.kind !== 'api')
  const apis = conns.filter((c) => c.kind === 'api')
  const sites = conns.filter((c) => c.kind === 'browser')
  const writesOf = (c: Connection) =>
    !writesVisible(c.policy, ctx.req.autonomy) ? 'read-only here' : c.policy === 'ask' ? 'writes ask the user first' : 'writes allowed'
  const lines: string[] = []
  for (const c of mcp) {
    const creds = c.kind === 'oauth' ? await store.getCredentials(c.id).catch(() => null) : null
    const account = creds?.kind === 'oauth' && creds.account ? `, acting as the user's account ${creds.account}` : ''
    lines.push(`- \`${c.id}\`: ${c.name} (${c.url}${account}; ${writesOf(c)})${c.notes ? ` — ${c.notes}` : ''}`)
  }
  for (const c of apis)
    lines.push(
      `- \`${c.id}\`: ${c.name} REST API (call it with the jarvis \`api_request\` tool, connection "${c.id}", paths relative to ${c.url}; ` +
        `Jarvis adds the key; ${writesOf(c).replace('writes', 'non-GET requests')}${c.docs ? `; reference ${c.docs}` : ''})${c.notes ? ` — ${c.notes}` : ''}`
    )
  if (sites.length && ctx.settings.browserTool)
    lines.push(`- Jarvis's browser is logged in to: ${sites.map((s) => `${s.name} (${s.url})`).join(', ')}`)

  const hint = [
    lines.length
      ? "Connected services you can use with the user's access (MCP servers named after the connection; use them when relevant):\n" + lines.join('\n')
      : '',
    ctx.interactive ? CONNECT_HINT : ''
  ]
    .filter(Boolean)
    .join('\n')

  return {
    servers: Object.fromEntries(mcp.map((c) => [c.id, bridgeLaunch(ctx.req.runId, [], c.id)])),
    // Policy is enforced in the main process (proxyCall, apiCall), so Claude must not prompt a second time.
    allowedTools: mcp.map((c) => `mcp__${c.id}`),
    hint: hint || undefined
  }
}
