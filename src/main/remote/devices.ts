// Paired phones. Metadata in remote.json; each device's key in the keychain-backed secrets file.
import { app } from 'electron'
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { REMOTE_PORT } from '@shared/remote'
import { getSecret, setSecret } from '../secrets'
import { deviceToken, newKey, tokenHash } from './crypto'

export interface Device {
  id: string
  name: string
  createdAt: number
  lastSeenAt?: number
  paired: boolean
  /** Unpaired devices (a QR code nobody scanned) go away after this. */
  pairExpiresAt?: number
}

interface Config {
  enabled: boolean
  port: number
  devices: Device[]
}

const PAIR_TTL_MS = 10 * 60_000
const file = () => join(app.getPath('userData'), 'remote.json')
const keyName = (id: string) => `remote-key:${id}`

let cfg: Config | null = null
const keys = new Map<string, Buffer>()

export async function config(): Promise<Config> {
  if (cfg) return cfg
  try {
    const raw = JSON.parse(await readFile(file(), 'utf8')) as Partial<Config>
    cfg = { enabled: !!raw.enabled, port: Number(raw.port) || REMOTE_PORT, devices: Array.isArray(raw.devices) ? raw.devices : [] }
  } catch {
    cfg = { enabled: false, port: REMOTE_PORT, devices: [] }
  }
  return cfg
}

let writes: Promise<void> = Promise.resolve()
function save(): Promise<void> {
  const data = JSON.stringify(cfg)
  writes = writes
    .then(async () => {
      await mkdir(app.getPath('userData'), { recursive: true })
      const tmp = `${file()}.${process.pid}.tmp`
      await writeFile(tmp, data, { mode: 0o600 })
      await rename(tmp, file())
    })
    .catch((err) => console.error('[remote] saving devices failed', err))
  return writes
}

export async function setEnabled(on: boolean) {
  ;(await config()).enabled = on
  await save()
}

/** Devices that can connect: paired ones, and pairings that haven't expired. */
export async function devices(): Promise<Device[]> {
  const c = await config()
  const now = Date.now()
  const gone = c.devices.filter((d) => !d.paired && (d.pairExpiresAt ?? 0) < now)
  if (gone.length) {
    c.devices = c.devices.filter((d) => !gone.includes(d))
    for (const d of gone) {
      keys.delete(d.id)
      await setSecret(keyName(d.id), null)
    }
    await save()
  }
  return c.devices
}

export async function device(id: string): Promise<Device | undefined> {
  return (await devices()).find((d) => d.id === id)
}

/** Key of a device that has already been looked up (connected or registered with the relay). */
export const cachedKey = (id: string) => keys.get(id)

export async function keyFor(id: string): Promise<Buffer | null> {
  const k = keys.get(id)
  if (k) return k
  if (!(await device(id))) return null
  const s = await getSecret(keyName(id))
  if (!s) return null
  const buf = Buffer.from(s, 'base64')
  keys.set(id, buf)
  return buf
}

/** A new device slot + key, waiting for the phone to scan the code. Replaces any earlier unscanned one. */
export async function createPairing(): Promise<{ device: Device; key: Buffer }> {
  const c = await config()
  for (const d of c.devices.filter((x) => !x.paired)) await revoke(d.id)
  const key = newKey()
  const d: Device = {
    id: randomBytes(12).toString('base64url'),
    name: 'iPhone',
    createdAt: Date.now(),
    paired: false,
    pairExpiresAt: Date.now() + PAIR_TTL_MS
  }
  await setSecret(keyName(d.id), key.toString('base64'))
  keys.set(d.id, key)
  c.devices.push(d)
  await save()
  return { device: d, key }
}

export async function revoke(id: string) {
  const c = await config()
  c.devices = c.devices.filter((d) => d.id !== id)
  keys.delete(id)
  await setSecret(keyName(id), null)
  await save()
}

let seenSaveAt = 0
/** First contact completes the pairing; afterwards just remember when we last heard from it. */
export async function markSeen(id: string, name?: string) {
  const d = (await config()).devices.find((x) => x.id === id)
  if (!d) return false
  const firstTime = !d.paired
  d.paired = true
  delete d.pairExpiresAt
  if (name) d.name = name.slice(0, 60)
  d.lastSeenAt = Date.now()
  // lastSeenAt changes on every message; write it at most once a minute.
  if (firstTime || name || Date.now() - seenSaveAt > 60_000) {
    seenSaveAt = Date.now()
    await save()
  }
  return firstTime
}

/** {id, tokenSha256} for every device, for the relay's allow-list. */
export async function relayEntries(): Promise<{ id: string; tokenSha256: string }[]> {
  const out: { id: string; tokenSha256: string }[] = []
  for (const d of await devices()) {
    const k = await keyFor(d.id)
    if (k) out.push({ id: d.id, tokenSha256: tokenHash(deviceToken(k)) })
  }
  return out
}
