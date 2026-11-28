// Jarvis Remote: the iPhone app talks to this Mac over an end-to-end encrypted channel.
//
// Transport (same paths on the Mac's own server and on the relay, so the phone needs one client):
//   GET  <base>/remote/<deviceId>/events   server-sent events, one encrypted envelope per `data:` line
//   POST <base>/remote/<deviceId>/send     body {"data": <envelope>}, or {"items": [<envelope>, …]}
//   GET  <base>/remote/ping                unauthenticated "is a Jarvis here" probe (direct only)
// Both authenticated with `Authorization: Bearer <device token>` (HMAC of the device key, see crypto).
//
// Envelope = base64(nonce(12) | AES-256-GCM ciphertext | tag(16)), AAD = "<deviceId>:<direction>".
// The relay only ever sees envelopes; it can't read or forge messages.
import type { AgentEvent, ApprovalDecision, ApprovalRequest, ChatMessage, Conversation, ProviderId, RunRequest } from './types'

export const REMOTE_PORT = 7717
export const REMOTE_PROTOCOL = 1
/** Messages older than this (or from the future by as much) are dropped: replay protection. */
export const REMOTE_MAX_SKEW_MS = 5 * 60_000

export type Direction = 'p2m' | 'm2p'

/** Phone → Mac. */
export interface RemoteRequest {
  t: 'req'
  id: string
  /** Sender clock, epoch ms. */
  ts: number
  method: RemoteMethod
  params?: any
}

/** Mac → phone. */
export type RemoteOutbound =
  | { t: 'res'; id: string; ts: number; ok: true; result: unknown }
  | { t: 'res'; id: string; ts: number; ok: false; error: string }
  | ({ t: 'ev'; ts: number } & RemoteEvent)

export type RemoteMethod =
  | 'hello'
  | 'conversations.list'
  | 'conversations.get'
  | 'conversations.update'
  | 'conversations.delete'
  | 'send'
  | 'cancel'
  | 'approvals.pending'
  | 'approval.respond'

export type RemoteEvent =
  /** A run started in a chat (from the phone, the Mac, or an automation). */
  | { e: 'run.start'; convId: string; runId: string; msgId: string; provider: ProviderId; origin: RunOrigin }
  /** One agent event; `seq` counts per run from 1 so a snapshot (`live.seq`) and the stream line up. */
  | { e: 'run.event'; convId: string; runId: string; msgId: string; seq: number; ev: AgentEvent }
  | { e: 'run.end'; convId: string; runId: string }
  | { e: 'convs.changed' }
  | { e: 'approval'; req: ApprovalRequest; convId?: string; origin: RunOrigin }
  | { e: 'approval.closed'; requestId: string }

export type RunOrigin = 'phone' | 'mac' | 'automation'

export interface ConversationSummary {
  id: string
  title: string
  provider: ProviderId
  model?: string
  modeId: string
  cwd: string
  autonomy: RunRequest['autonomy']
  updatedAt: number
  busy: boolean
  /** Start of the last message's text. */
  preview: string
  messages: number
  automation?: boolean
}

export interface HelloResult {
  protocol: number
  name: string
  version: string
  /** Direct URLs the phone can try next time (LAN, Tailscale…). */
  addresses: string[]
  providers: { id: ProviderId; available: boolean; version?: string; models?: string[] }[]
  modes: { id: string; name: string; description: string }[]
  defaultCwd: string
  /** Folders worth starting a chat in: focus projects, then recent chat folders. */
  places: { name: string; path: string }[]
}

export interface ConversationSnapshot {
  conv: Conversation
  /** Set while a run is working in this chat: the stream continues after `seq`. */
  live?: { runId: string; msgId: string; seq: number; origin: RunOrigin }
  /** Older messages left out (the phone shows the most recent ones). */
  truncated: number
}

export interface SendParams {
  convId?: string
  /** New chat: where and how. */
  create?: { cwd?: string; provider?: ProviderId; modeId?: string; autonomy?: RunRequest['autonomy']; model?: string }
  text: string
}

export interface SendResult {
  convId: string
  runId: string
  msgId: string
  userMsg: ChatMessage
}

export interface ApprovalRespondParams {
  requestId: string
  decision: ApprovalDecision
}

// ---- pairing + status (Settings → Phone) -----------------------------------------------------

export interface RemoteDeviceView {
  id: string
  name: string
  createdAt: number
  lastSeenAt?: number
  /** Paired = the phone has connected at least once. */
  paired: boolean
  /** Connected right now, and how. */
  online?: 'direct' | 'relay'
}

export interface RemoteStatus {
  enabled: boolean
  port: number
  /** The local server is listening. */
  listening: boolean
  error?: string
  addresses: string[]
  /** Webhook relay configured (URL + secret), so phones can reach this Mac from anywhere. */
  relay: { url: string; state: 'off' | 'connecting' | 'connected' | 'error'; error?: string }
  devices: RemoteDeviceView[]
}

export interface RemotePairing {
  deviceId: string
  /** jarvis://pair?… (what the QR code holds). */
  link: string
  expiresAt: number
}
