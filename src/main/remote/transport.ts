// How phones reach this Mac. Two paths, one protocol (see @shared/remote):
//   direct — a small HTTP server on this Mac (same Wi-Fi, or Tailscale / VPN from anywhere)
//   relay  — the webhook relay (relay/server.ts) forwards envelopes when the phone can't reach the Mac
// Every message is sealed end to end; this layer only checks the device token, moves envelopes and
// knows which device is online where.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { execFileSync } from 'node:child_process'
import { hostname, networkInterfaces } from 'node:os'
import { powerMonitor } from 'electron'
import { REMOTE_PROTOCOL } from '@shared/remote'
import { readEvents, relayConfig } from '../webhooks'
import { keyFor, relayEntries } from './devices'
import { tokenMatches } from './crypto'

const PING_MS = 20_000
const WATCHDOG_MS = 65_000
const MAX_BACKOFF_MS = 60_000
const MAX_BODY = 4 * 1024 * 1024
const DEVICE_ID = /^[A-Za-z0-9_-]{8,64}$/

export interface TransportHooks {
  /** An envelope from a device (not yet opened). */
  message(deviceId: string, envelope: string, via: 'direct' | 'relay'): void
  /** A device's event stream opened or closed on either path. */
  presence(): void
  status(): void
}

let hooks: TransportHooks | null = null

// ---- direct: the local server ----------------------------------------------------------------

interface Stream {
  res: ServerResponse
  ping: NodeJS.Timeout
}
const direct = new Map<string, Stream>()
let server: Server | null = null
let listening = false
let serverError: string | undefined

const scutil = (key: string) => {
  if (process.platform !== 'darwin') return ''
  try {
    return execFileSync('scutil', ['--get', key], { encoding: 'utf8', timeout: 2000 }).trim()
  } catch {
    return ''
  }
}
let names: { computer: string; bonjour: string } | null = null
/** "Damon's MacBook Pro" and its Bonjour name ("Damons-MacBook-Pro", reachable as <name>.local). */
export function macNames() {
  names ??= { computer: scutil('ComputerName') || hostname().replace(/\..*$/, ''), bonjour: scutil('LocalHostName') }
  return names
}

export function addresses(port: number): string[] {
  const out: string[] = []
  const bonjour = macNames().bonjour || (hostname().endsWith('.local') ? hostname().replace(/\.local$/, '') : '')
  if (bonjour) out.push(`http://${bonjour}.local:${port}`)
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal || a.family !== 'IPv4' || a.address.startsWith('169.254.')) continue
      out.push(`http://${a.address}:${port}`)
    }
  }
  return [...new Set(out)]
}

function json(res: ServerResponse, status: number, body: unknown) {
  if (res.headersSent) return
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        reject(new Error('too large'))
        req.destroy()
      } else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

async function authorized(req: IncomingMessage, deviceId: string): Promise<boolean> {
  const m = /^Bearer (.+)$/.exec(String(req.headers.authorization ?? ''))
  if (!m || !DEVICE_ID.test(deviceId)) return false
  const key = await keyFor(deviceId)
  return !!key && tokenMatches(m[1], key)
}

/** Envelopes from a POST body: {"data": "…"} or {"items": ["…", …]}. */
export function envelopes(body: any): string[] {
  const list = Array.isArray(body?.items) ? body.items : typeof body?.data === 'string' ? [body.data] : []
  return list.filter((x: unknown): x is string => typeof x === 'string' && x.length < MAX_BODY).slice(0, 200)
}

function openDirect(deviceId: string, req: IncomingMessage, res: ServerResponse) {
  const prev = direct.get(deviceId)
  if (prev) {
    clearInterval(prev.ping)
    prev.res.end()
  }
  req.socket.setTimeout(0)
  req.socket.setNoDelay(true)
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
  res.write(': hello\n\n')
  const s: Stream = { res, ping: setInterval(() => res.write(': ping\n\n'), PING_MS) }
  direct.set(deviceId, s)
  hooks?.presence()
  const close = () => {
    clearInterval(s.ping)
    if (direct.get(deviceId) === s) {
      direct.delete(deviceId)
      hooks?.presence()
    }
  }
  req.on('close', close)
  res.on('close', close)
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const path = new URL(req.url ?? '/', 'http://jarvis').pathname
  if (path === '/remote/ping') return json(res, 200, { jarvis: true, protocol: REMOTE_PROTOCOL })
  const m = /^\/remote\/([^/]+)\/(events|send)$/.exec(path)
  if (!m) return json(res, 404, { error: 'not found' })
  const [, deviceId, what] = m
  if (!(await authorized(req, deviceId))) {
    req.resume()
    return json(res, 401, { error: 'unauthorized' })
  }
  if (what === 'events' && req.method === 'GET') return openDirect(deviceId, req, res)
  if (what === 'send' && req.method === 'POST') {
    let body: any
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return json(res, 400, { error: 'bad body' })
    }
    for (const env of envelopes(body)) hooks?.message(deviceId, env, 'direct')
    return json(res, 202, { ok: true })
  }
  json(res, 405, { error: 'method not allowed' })
}

function stopServer() {
  for (const s of direct.values()) {
    clearInterval(s.ping)
    s.res.end()
  }
  direct.clear()
  server?.close()
  server = null
  listening = false
}

function startServer(port: number) {
  stopServer()
  serverError = undefined
  const srv = createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.warn('[remote] request failed', err)
      json(res, 500, { error: 'internal error' })
    })
  })
  srv.headersTimeout = 15_000
  srv.requestTimeout = 0 // event streams stay open
  srv.on('error', (err: NodeJS.ErrnoException) => {
    listening = false
    serverError = err.code === 'EADDRINUSE' ? `Port ${port} is in use by another app` : err.message
    hooks?.status()
  })
  srv.listen(port, '0.0.0.0', () => {
    listening = true
    hooks?.status()
  })
  server = srv
}

// ---- relay ---------------------------------------------------------------------------------------

let relayState: 'off' | 'connecting' | 'connected' | 'error' = 'off'
let relayError: string | undefined
let relayUrl = ''
let generation = 0
let relayAbort: AbortController | null = null
let wake: (() => void) | null = null
/** Devices with an event stream open on the relay. */
const onRelay = new Set<string>()

async function relayFetch(cfg: { url: string; secret: string }, path: string, init: RequestInit = {}) {
  const res = await fetch(cfg.url + path, {
    ...init,
    headers: { authorization: `Bearer ${cfg.secret}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: init.signal ?? AbortSignal.timeout(15_000)
  })
  if (res.status === 404) throw new Error('The relay is out of date: redeploy relay/ for Jarvis Remote')
  if (res.status === 401) throw new Error('The relay rejected the secret')
  if (!res.ok) throw new Error(`Relay answered ${res.status}`)
  return res
}

export async function registerDevices() {
  const cfg = await relayConfig()
  if (!cfg || relayState !== 'connected') return
  await relayFetch(cfg, '/client/remote/devices', { method: 'PUT', body: JSON.stringify({ devices: await relayEntries() }) }).catch((err) =>
    console.warn('[remote] registering devices failed', err)
  )
}

function setRelay(state: typeof relayState, error?: string) {
  relayState = state
  relayError = error
  if (state !== 'connected' && onRelay.size) {
    onRelay.clear()
    hooks?.presence()
  }
  hooks?.status()
}

const sleep = (ms: number, gen: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(done, ms)
    function done() {
      clearTimeout(t)
      if (wake === done) wake = null
      resolve()
    }
    if (gen === generation) wake = done
  })

async function relayLoop(gen: number) {
  let backoff = 1000
  while (gen === generation) {
    const cfg = await relayConfig()
    relayUrl = cfg?.url ?? ''
    if (!cfg) return setRelay('off')
    const ctrl = new AbortController()
    relayAbort = ctrl
    let watchdog: NodeJS.Timeout | undefined
    const alive = () => {
      clearTimeout(watchdog)
      watchdog = setTimeout(() => ctrl.abort(new Error('Relay went quiet')), WATCHDOG_MS)
    }
    try {
      setRelay('connecting')
      alive()
      const res = await relayFetch(cfg, '/client/remote/events', { headers: { accept: 'text/event-stream' }, signal: ctrl.signal })
      if (!res.body) throw new Error('Relay sent no stream')
      setRelay('connected')
      backoff = 1000
      await registerDevices()
      await readEvents(res.body, alive, (event, data) => {
        const msg = JSON.parse(data) as { from?: string; id?: string; online?: boolean; items?: string[] }
        if (event === 'msg' && msg.from) for (const env of envelopes(msg)) hooks?.message(msg.from, env, 'relay')
        if (event === 'presence' && msg.id) {
          if (msg.online) onRelay.add(msg.id)
          else onRelay.delete(msg.id)
          hooks?.presence()
        }
        if (event === 'hello' && Array.isArray((msg as { online?: unknown }).online)) {
          onRelay.clear()
          for (const id of (msg as unknown as { online: string[] }).online) onRelay.add(id)
          hooks?.presence()
        }
      })
      if (gen === generation) setRelay('connecting')
    } catch (err) {
      if (gen !== generation) return
      setRelay('error', err instanceof Error ? err.message : String(err))
    } finally {
      clearTimeout(watchdog)
      if (relayAbort === ctrl) relayAbort = null
    }
    if (gen !== generation) return
    await sleep(backoff * (0.8 + Math.random() * 0.4), gen)
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
  }
}

function restartRelay(on: boolean) {
  generation++
  relayAbort?.abort()
  wake?.()
  if (on) void relayLoop(generation)
  else setRelay('off')
}

// Mac → phone over the relay: batched so a fast token stream doesn't become one HTTP request per word,
// and sent one batch at a time so the phone sees messages in order.
const outbox = new Map<string, string[]>()
const flushing = new Set<string>()

async function flush(deviceId: string) {
  if (flushing.has(deviceId)) return
  flushing.add(deviceId)
  try {
    for (;;) {
      const items = outbox.get(deviceId)
      if (!items?.length) break
      outbox.set(deviceId, [])
      const cfg = await relayConfig()
      if (!cfg) break
      await relayFetch(cfg, '/client/remote/send', { method: 'POST', body: JSON.stringify({ to: deviceId, items }) }).catch((err) =>
        console.warn('[remote] relay send failed', err instanceof Error ? err.message : err)
      )
    }
  } finally {
    flushing.delete(deviceId)
  }
}

// ---- public ---------------------------------------------------------------------------------------

/** Where a device is reachable right now (direct wins). */
export function route(deviceId: string): 'direct' | 'relay' | undefined {
  if (direct.has(deviceId)) return 'direct'
  if (onRelay.has(deviceId)) return 'relay'
}

/** Send one sealed envelope; dropped when the device is offline (it resyncs when it reconnects). */
export function deliver(deviceId: string, envelope: string) {
  const d = direct.get(deviceId)
  if (d) return void d.res.write(`data: ${envelope}\n\n`)
  if (!onRelay.has(deviceId)) return
  const box = outbox.get(deviceId) ?? []
  box.push(envelope)
  outbox.set(deviceId, box)
  void flush(deviceId)
}

export const online = () => [...new Set([...direct.keys(), ...onRelay])]

/** Close a revoked device's streams. */
export function drop(deviceId: string) {
  const d = direct.get(deviceId)
  if (d) {
    clearInterval(d.ping)
    d.res.end()
    direct.delete(deviceId)
  }
  onRelay.delete(deviceId)
  outbox.delete(deviceId)
}

export function transportStatus() {
  return { listening, error: serverError, relay: { url: relayUrl, state: relayState, error: relayError } }
}

let started = false
export function startTransport(h: TransportHooks) {
  hooks = h
  if (started) return
  started = true
  powerMonitor.on('resume', () => setTimeout(() => relayState !== 'off' && restartRelay(true), 2000))
}

/** Turn both paths on or off (Settings → Phone, relay settings changed). */
export function applyTransport(enabled: boolean, port: number) {
  if (enabled && (!server || !listening || (server.address() as { port?: number } | null)?.port !== port)) startServer(port)
  if (!enabled) stopServer()
  restartRelay(enabled)
  hooks?.status()
}
