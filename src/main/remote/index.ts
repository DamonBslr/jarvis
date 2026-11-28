// Jarvis Remote, Mac side: answers the iPhone app's requests and streams every run to it.
//
// Phones see all chats and all runs (started on the phone, in a Jarvis window or by an automation), can
// start and stop runs, and answer approval prompts and questions — the same ones the Mac shows, so
// whichever device answers first wins. Runs started on the phone are run here in the main process, like
// automations, and stream into any open Jarvis window too.
import { app } from 'electron'
import { basename } from 'node:path'
import type { AgentEvent, ApprovalDecision, ApprovalRequest, ChatMessage, Conversation, LearnedEvent, MessagePart, ProviderId, RunRequest } from '@shared/types'
import {
  REMOTE_MAX_SKEW_MS,
  REMOTE_PROTOCOL,
  type ConversationSnapshot,
  type ConversationSummary,
  type HelloResult,
  type RemoteEvent,
  type RemoteOutbound,
  type RemotePairing,
  type RemoteRequest,
  type RemoteStatus,
  type RunOrigin,
  type SendParams,
  type SendResult
} from '@shared/remote'
import { applyEvent, finalText, historyFor, messageText, uid } from '@shared/chat'
import * as store from '../store'
import { MODES } from '../modes'
import { route as routeMode } from '../classify/router'
import { listProjects } from '../knowledge/store'
import { relayConfig } from '../webhooks'
import {
  REMOTE_OWNER,
  answerApproval,
  cancelRun,
  convBusy,
  onApprovals,
  pendingApprovals,
  providerStatuses,
  runIdForConv,
  runRequest,
  startRun
} from '../runner'
import * as devices from './devices'
import * as transport from './transport'
import { open, seal } from './crypto'

export interface RemoteHooks {
  /** Tell Jarvis windows that chats changed on disk. */
  conversationsChanged(): void
  /** A phone started a run: windows show it streaming (like an automation run). */
  runStart(ev: { runId: string; msgId: string; provider: ProviderId; conv: Conversation }): void
  runEnd(runId: string, convId: string): void
  /** Agent events of phone runs, for windows. */
  event(runId: string, ev: AgentEvent): void
  /** Settings → Phone should refresh. */
  status(s: RemoteStatus): void
}

let hooks: RemoteHooks | null = null

const REMOTE_HINT =
  'The user is writing from their phone (Jarvis Remote), away from this Mac. Keep answers compact and easy to read on a small screen, ' +
  "and don't rely on them seeing windows, dialogs or the screen of this Mac. Do the work here as usual."

/** Long tool payloads are cut for the phone; the Mac keeps the full text. */
const CLIP = 4000
const MAX_MESSAGES = 150
const clip = (s: string | undefined, n = CLIP) => (s && s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters on the Mac)` : s)

// ---- live runs ---------------------------------------------------------------------------------

interface Live {
  runId: string
  convId: string
  msgId: string
  provider: ProviderId
  origin: RunOrigin
  seq: number
  msg: ChatMessage
}
const live = new Map<string, Live>()
/** Finished answers for a minute, in case the window that ran them hasn't saved yet when the phone asks. */
const recent = new Map<string, { convId: string; msg: ChatMessage; at: number }>()

export function runStarted(r: { runId: string; convId: string; msgId: string; provider: ProviderId; origin: RunOrigin }) {
  if (live.has(r.runId)) return
  live.set(r.runId, {
    ...r,
    seq: 0,
    msg: { id: r.msgId, role: 'assistant', parts: [], provider: r.provider, createdAt: Date.now() }
  })
  emit({ e: 'run.start', convId: r.convId, runId: r.runId, msgId: r.msgId, provider: r.provider, origin: r.origin })
}

export function runEvent(runId: string, ev: AgentEvent) {
  const l = live.get(runId)
  if (!l) return
  l.seq++
  l.msg = applyEvent(l.msg, ev)
  if (ev.kind === 'log') return // noise for the phone; still counted so seq stays in step
  emit({ e: 'run.event', convId: l.convId, runId, msgId: l.msgId, seq: l.seq, ev: clipEvent(ev) })
}

export function runEnded(runId: string) {
  const l = live.get(runId)
  if (!l) return
  live.delete(runId)
  recent.set(l.msgId, { convId: l.convId, msg: l.msg, at: Date.now() })
  for (const [k, v] of recent) if (Date.now() - v.at > 60_000) recent.delete(k)
  emit({ e: 'run.end', convId: l.convId, runId })
  emit({ e: 'convs.changed' })
}

function clipEvent(ev: AgentEvent): AgentEvent {
  if (ev.kind === 'tool_start') return { ...ev, input: clip(ev.input)! }
  if (ev.kind === 'tool_end') return { ...ev, output: clip(ev.output)! }
  return ev
}

function clipPart(p: MessagePart): MessagePart {
  if (p.type === 'tool') return { ...p, input: clip(p.input)!, output: clip(p.output) }
  if (p.type === 'thinking') return { ...p, text: clip(p.text)! }
  return p
}

const clipMessage = (m: ChatMessage): ChatMessage => ({ ...m, parts: m.parts.map(clipPart) })

// ---- outbound ----------------------------------------------------------------------------------

function out(deviceId: string, msg: RemoteOutbound) {
  const key = devices.cachedKey(deviceId)
  if (!key) return
  transport.deliver(deviceId, seal(key, deviceId, 'm2p', JSON.stringify(msg)))
}

function emit(ev: RemoteEvent) {
  const ts = Date.now()
  for (const id of transport.online()) out(id, { t: 'ev', ts, ...ev })
}

// ---- inbound -----------------------------------------------------------------------------------

/** Request ids already handled, per device (a retried POST must not start a run twice). */
const seen = new Map<string, number>()

async function receive(deviceId: string, envelope: string) {
  const key = await devices.keyFor(deviceId)
  if (!key) return
  let req: RemoteRequest
  try {
    req = JSON.parse(open(key, deviceId, 'p2m', envelope)) as RemoteRequest
  } catch {
    return // not sealed for this device: ignore silently
  }
  if (req?.t !== 'req' || typeof req.id !== 'string' || typeof req.method !== 'string') return
  const now = Date.now()
  if (!Number.isFinite(req.ts) || Math.abs(now - req.ts) > REMOTE_MAX_SKEW_MS) {
    return out(deviceId, { t: 'res', id: req.id, ts: now, ok: false, error: "The phone's clock is off from the Mac's; set both to automatic time." })
  }
  const tag = `${deviceId}:${req.id}`
  if (seen.has(tag)) return
  seen.set(tag, now)
  for (const [k, t] of seen) if (now - t > REMOTE_MAX_SKEW_MS * 2) seen.delete(k)

  const first = await devices.markSeen(deviceId, req.method === 'hello' ? String(req.params?.deviceName ?? '') || undefined : undefined)
  if (first) void pushStatus()
  try {
    const result = await dispatch(deviceId, req)
    out(deviceId, { t: 'res', id: req.id, ts: Date.now(), ok: true, result: result ?? null })
  } catch (err) {
    out(deviceId, { t: 'res', id: req.id, ts: Date.now(), ok: false, error: err instanceof Error ? err.message : String(err) })
  }
}

async function dispatch(deviceId: string, req: RemoteRequest): Promise<unknown> {
  const p = req.params ?? {}
  switch (req.method) {
    case 'hello':
      return hello()
    case 'conversations.list':
      return listChats()
    case 'conversations.get':
      return snapshot(String(p.id ?? ''))
    case 'conversations.update':
      return updateChat(String(p.id ?? ''), p)
    case 'conversations.delete':
      return deleteChat(String(p.id ?? ''))
    case 'send':
      return send(p as SendParams)
    case 'cancel': {
      const runId = runIdForConv(String(p.convId ?? ''))
      if (runId) cancelRun(runId)
      return { cancelled: !!runId }
    }
    case 'approvals.pending':
      return pendingApprovals().map(approvalEvent)
    case 'approval.respond':
      return respond(String(p.requestId ?? ''), p.decision)
    default:
      throw new Error(`Unknown method ${String(req.method)} (update Jarvis on the Mac?)`)
  }
}

const macName = () => transport.macNames().computer

async function hello(): Promise<HelloResult> {
  const [statuses, settings, convs, cfg] = await Promise.all([providerStatuses(), store.getSettings(), store.loadConversations(), devices.config()])
  const places: { name: string; path: string }[] = []
  const add = (path?: string, name?: string) => {
    if (!path || places.some((x) => x.path === path) || places.length >= 24) return
    places.push({ name: name || basename(path) || path, path })
  }
  try {
    for (const pr of listProjects()) if (pr.focus) add(pr.path, pr.name)
  } catch {
    /* knowledge DB not ready */
  }
  for (const c of convs.slice(0, 60)) add(c.cwd)
  add(settings.defaultCwd, 'Home')
  return {
    protocol: REMOTE_PROTOCOL,
    name: macName(),
    version: app.getVersion(),
    addresses: transport.addresses(cfg.port),
    providers: statuses.map((s) => ({ id: s.id, available: s.available, version: s.version, models: s.models })),
    modes: MODES.map((m) => ({ id: m.id, name: m.name, description: m.description })),
    defaultCwd: settings.defaultCwd,
    places
  }
}

/** Markdown to one line of plain text for list previews. */
const plain = (md: string) =>
  md
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+[.)]|>)\s+/gm, '')
    .replace(/[*_`~]+/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()

function summary(c: Conversation): ConversationSummary {
  const last = [...c.messages].reverse().find((m) => messageText(m).trim() || m.error)
  return {
    id: c.id,
    title: c.title,
    provider: c.provider,
    model: c.model,
    modeId: c.modeId,
    cwd: c.cwd,
    autonomy: c.autonomy,
    updatedAt: c.updatedAt,
    busy: convBusy(c.id),
    preview: plain(last ? finalText(last) || messageText(last) || last.error || '' : '').slice(0, 160),
    messages: c.messages.length,
    automation: !!c.automationId
  }
}

async function listChats(): Promise<ConversationSummary[]> {
  return (await store.loadConversations()).filter((c) => c.messages.length).slice(0, 300).map(summary)
}

async function snapshot(id: string): Promise<ConversationSnapshot> {
  const conv = await store.loadConversation(id)
  if (!conv) throw new Error('This chat no longer exists')
  // From here on synchronous, so the stream continues exactly after `seq`.
  const run = [...live.values()].find((l) => l.convId === id)
  let messages = conv.messages
  const overlay = (msg: ChatMessage) => {
    const i = messages.findIndex((m) => m.id === msg.id)
    if (i < 0) messages = [...messages, msg]
    else if (messageText(messages[i]).length <= messageText(msg).length) messages = messages.map((m, j) => (j === i ? { ...msg, learned: m.learned } : m))
  }
  for (const r of recent.values()) if (r.convId === id) overlay(r.msg)
  if (run) overlay(run.msg)
  const truncated = Math.max(0, messages.length - MAX_MESSAGES)
  return {
    conv: { ...conv, messages: messages.slice(truncated).map(clipMessage) },
    live: run ? { runId: run.runId, msgId: run.msgId, seq: run.seq, origin: run.origin } : undefined,
    truncated
  }
}

async function updateChat(id: string, p: any) {
  const conv = await store.loadConversation(id)
  if (!conv) throw new Error('This chat no longer exists')
  const next: Conversation = { ...conv }
  if (typeof p.title === 'string' && p.title.trim()) next.title = p.title.trim().slice(0, 120)
  if (['ask', 'edit', 'full'].includes(p.autonomy)) next.autonomy = p.autonomy
  if (['claude', 'codex', 'ollama'].includes(p.provider)) {
    if (convBusy(id)) throw new Error('Wait for the current run to finish')
    next.provider = p.provider
    next.model = typeof p.model === 'string' && p.model ? p.model : undefined
  }
  await store.saveConversation(next)
  changed()
  return summary(next)
}

async function deleteChat(id: string) {
  if (convBusy(id)) throw new Error('Stop the run in this chat first')
  await store.deleteConversation(id)
  changed()
  return { deleted: true }
}

function changed() {
  hooks?.conversationsChanged()
  emit({ e: 'convs.changed' })
}

/** Chats a phone is starting a run in right now (before the runner knows about it). */
const starting = new Set<string>()

async function send(p: SendParams): Promise<SendResult> {
  const text = String(p.text ?? '').trim()
  if (!text) throw new Error('Nothing to send')
  if (text.length > 100_000) throw new Error('Message too long')
  const [settings, statuses] = await Promise.all([store.getSettings(), providerStatuses()])

  let conv: Conversation
  if (p.convId) {
    const c = await store.loadConversation(String(p.convId))
    if (!c) throw new Error('This chat no longer exists')
    conv = c
  } else {
    const want = p.create?.provider
    const provider: ProviderId =
      want && statuses.find((s) => s.id === want)?.available ? want : (statuses.find((s) => s.available)?.id ?? 'claude')
    const modeId = p.create?.modeId && MODES.some((m) => m.id === p.create!.modeId) ? p.create.modeId : 'auto'
    conv = {
      id: uid(),
      title: 'New chat',
      provider,
      model: p.create?.model || undefined,
      // A chosen engine is meant: don't let Auto switch it.
      modeId: want && modeId === 'auto' ? 'general' : modeId,
      cwd: p.create?.cwd || settings.defaultCwd,
      autonomy: ['ask', 'edit', 'full'].includes(p.create?.autonomy as string) ? p.create!.autonomy! : 'edit',
      sessions: {},
      messages: [],
      updatedAt: Date.now()
    }
  }
  if (convBusy(conv.id) || starting.has(conv.id)) throw new Error('Jarvis is still working in this chat')
  starting.add(conv.id)
  try {
    const now = Date.now()
    const userMsg: ChatMessage = { id: uid(), role: 'user', parts: [{ type: 'text', text }], createdAt: now }
    let provider = conv.provider
    let model = conv.model
    let modeId = conv.modeId
    let decision: Awaited<ReturnType<typeof routeMode>> | undefined
    if (modeId === 'auto') {
      decision = await routeMode(text, MODES.filter((m) => m.id !== 'auto' && !m.manual), statuses, provider, settings).catch(() => undefined)
      modeId = decision?.modeId ?? 'general'
      if (decision && decision.provider !== provider) {
        provider = decision.provider
        model = undefined
      }
    }
    const asst: ChatMessage = { id: uid(), role: 'assistant', parts: [], provider, createdAt: now, route: decision }
    const before = conv
    conv = {
      ...conv,
      title: conv.messages.length === 0 ? text.slice(0, 60) : conv.title,
      provider,
      model,
      modeId,
      messages: [...conv.messages, userMsg, asst],
      updatedAt: now
    }
    await store.saveConversation(conv)

    const runId = uid()
    const convId = conv.id
    runStarted({ runId, convId, msgId: asst.id, provider, origin: 'phone' })
    hooks?.runStart({ runId, msgId: asst.id, provider, conv })
    hooks?.conversationsChanged()

    const status = statuses.find((s) => s.id === provider)
    const req: RunRequest = {
      runId,
      convId,
      msgId: asst.id,
      provider,
      prompt: text,
      cwd: conv.cwd,
      sessionId: conv.sessions[provider],
      model: model ?? (provider === 'ollama' ? status?.models?.[0] : undefined),
      systemPrompt: [MODES.find((m) => m.id === modeId)?.systemPrompt, REMOTE_HINT].filter(Boolean).join('\n\n'),
      history: provider === 'ollama' ? historyFor(before) : undefined,
      autonomy: conv.autonomy
    }
    let sessionId: string | undefined
    void startRun(
      req,
      {
        emit(ev) {
          if (ev.kind === 'session') sessionId = ev.sessionId
          runEvent(runId, ev)
          hooks?.event(runId, ev)
        },
        learned: (ev) => void saveLearned(ev),
        finished: () => void finishPhoneRun(runId, convId, provider, sessionId)
      },
      REMOTE_OWNER
    )
    return { convId, runId, msgId: asst.id, userMsg }
  } finally {
    starting.delete(conv.id)
  }
}

async function finishPhoneRun(runId: string, convId: string, provider: ProviderId, sessionId: string | undefined) {
  const l = live.get(runId)
  try {
    // Merge into the chat as it is now (renamed, settings changed…). Deleted meanwhile: leave it deleted.
    const latest = await store.loadConversation(convId)
    if (latest && l) {
      const has = latest.messages.some((m) => m.id === l.msgId)
      await store.saveConversation({
        ...latest,
        sessions: sessionId ? { ...latest.sessions, [provider]: sessionId } : latest.sessions,
        messages: has ? latest.messages.map((m) => (m.id === l.msgId ? l.msg : m)) : [...latest.messages, l.msg],
        updatedAt: Date.now()
      })
    }
  } finally {
    runEnded(runId)
    hooks?.runEnd(runId, convId)
    hooks?.conversationsChanged()
  }
}

async function saveLearned(ev: LearnedEvent) {
  const c = await store.loadConversation(ev.convId)
  if (!c) return
  await store.saveConversation({ ...c, messages: c.messages.map((m) => (m.id === ev.msgId ? { ...m, learned: ev.added } : m)), updatedAt: Date.now() })
  changed()
}

// ---- approvals ---------------------------------------------------------------------------------

function approvalEvent(req: ApprovalRequest): Extract<RemoteEvent, { e: 'approval' }> {
  return { e: 'approval', req, convId: runRequest(req.runId)?.convId, origin: live.get(req.runId)?.origin ?? 'mac' }
}

function respond(requestId: string, raw: any) {
  if (!pendingApprovals().some((r) => r.requestId === requestId)) throw new Error('Already answered')
  answerApproval(requestId, decisionFrom(raw))
  return { ok: true }
}

const str = (v: unknown, max = 20_000) => (typeof v === 'string' ? v.slice(0, max) : undefined)

/** Only the fields a decision can have, with the right types. */
function decisionFrom(raw: any): ApprovalDecision {
  if (raw?.behavior !== 'allow') return { behavior: 'deny', message: str(raw?.message, 2000) ?? 'Denied from the phone', never: raw?.never === true || undefined }
  const d: ApprovalDecision = { behavior: 'allow' }
  if (str(raw.option)) d.option = str(raw.option)
  if (['read', 'ask', 'auto'].includes(raw.policy)) d.policy = raw.policy
  if (Array.isArray(raw.answers)) d.answers = raw.answers.slice(0, 8).map((a: unknown) => str(a, 4000) ?? '')
  if (typeof raw.value === 'string') d.value = str(raw.value)
  if (typeof raw.secret === 'string' && raw.secret.trim()) d.secret = str(raw.secret.trim())
  return d
}

// ---- Settings → Phone ----------------------------------------------------------------------------

export async function remoteStatus(): Promise<RemoteStatus> {
  const cfg = await devices.config()
  const t = transport.transportStatus()
  const list = await devices.devices()
  return {
    enabled: cfg.enabled,
    port: cfg.port,
    listening: t.listening,
    error: t.error,
    addresses: cfg.enabled ? transport.addresses(cfg.port) : [],
    relay: t.relay,
    devices: list.map((d) => ({
      id: d.id,
      name: d.name,
      createdAt: d.createdAt,
      lastSeenAt: d.lastSeenAt,
      paired: d.paired,
      online: transport.route(d.id)
    }))
  }
}

let statusTimer: NodeJS.Timeout | undefined
function pushStatus() {
  clearTimeout(statusTimer)
  statusTimer = setTimeout(() => void remoteStatus().then((s) => hooks?.status(s)), 50)
}

export async function setRemoteEnabled(on: boolean) {
  await devices.setEnabled(on)
  const cfg = await devices.config()
  transport.applyTransport(on, cfg.port)
  pushStatus()
}

const b64url = (b: Buffer) => b.toString('base64url')

/** Make a pairing code for a new phone (turns Remote on). */
export async function pair(): Promise<RemotePairing> {
  const cfg = await devices.config()
  if (!cfg.enabled) await setRemoteEnabled(true)
  const { device, key } = await devices.createPairing()
  await transport.registerDevices()
  const relay = await relayConfig()
  // encodeURIComponent, not URLSearchParams: its "+" for spaces isn't decoded by iOS URLComponents.
  const q: [string, string][] = [
    ['v', String(REMOTE_PROTOCOL)],
    ['d', device.id],
    ['k', b64url(key)],
    ['n', macName()],
    ['a', transport.addresses(cfg.port).join(',')]
  ]
  if (relay?.url) q.push(['r', relay.url])
  pushStatus()
  const query = q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')
  return { deviceId: device.id, link: `jarvis://pair?${query}`, expiresAt: device.pairExpiresAt! }
}

export async function revokeDevice(id: string) {
  await devices.revoke(id)
  transport.drop(id)
  await transport.registerDevices()
  pushStatus()
}

/** The webhook relay URL or secret changed. */
export async function relayChanged() {
  const cfg = await devices.config()
  if (cfg.enabled) transport.applyTransport(true, cfg.port)
}

export async function startRemote(h: RemoteHooks) {
  hooks = h
  transport.startTransport({
    message: (deviceId, envelope) => void receive(deviceId, envelope).catch((err) => console.warn('[remote] message failed', err)),
    presence: pushStatus,
    status: pushStatus
  })
  onApprovals({
    opened: (req) => emit(approvalEvent(req)),
    closed: (requestId) => emit({ e: 'approval.closed', requestId })
  })
  const cfg = await devices.config()
  if (cfg.enabled) transport.applyTransport(true, cfg.port)
}

let changedTimer: NodeJS.Timeout | undefined
/** A Jarvis window saved or deleted a chat: phones refresh their list. */
export function chatsChanged() {
  clearTimeout(changedTimer)
  changedTimer = setTimeout(() => emit({ e: 'convs.changed' }), 300)
}
