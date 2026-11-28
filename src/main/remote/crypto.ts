// End-to-end encryption between this Mac and a paired phone. One random 32-byte key per device, made at
// pairing and shown once in the QR code. AES-256-GCM; the AAD binds every message to its device and
// direction, so a message can't be replayed to another device or reflected back.
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Direction } from '@shared/remote'

export const newKey = () => randomBytes(32)

/** What the phone sends as `Authorization: Bearer …` (the relay and the local server check it before anything else). */
export function deviceToken(key: Buffer): string {
  return createHmac('sha256', key).update('jarvis-remote-token').digest('base64url')
}

export const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

export function tokenMatches(token: string, key: Buffer): boolean {
  const want = Buffer.from(deviceToken(key))
  const got = Buffer.from(token)
  return got.length === want.length && timingSafeEqual(got, want)
}

const aad = (deviceId: string, dir: Direction) => Buffer.from(`${deviceId}:${dir}`)

/** base64(nonce | ciphertext | tag) — the same layout as CryptoKit's AES.GCM.SealedBox.combined. */
export function seal(key: Buffer, deviceId: string, dir: Direction, plaintext: string): string {
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, nonce)
  c.setAAD(aad(deviceId, dir))
  const body = Buffer.concat([c.update(plaintext, 'utf8'), c.final()])
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString('base64')
}

/** Throws on anything that wasn't sealed with this key for this device and direction. */
export function open(key: Buffer, deviceId: string, dir: Direction, envelope: string): string {
  const raw = Buffer.from(envelope, 'base64')
  if (raw.length < 12 + 16) throw new Error('envelope too short')
  const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
  d.setAAD(aad(deviceId, dir))
  d.setAuthTag(raw.subarray(raw.length - 16))
  return Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8')
}
