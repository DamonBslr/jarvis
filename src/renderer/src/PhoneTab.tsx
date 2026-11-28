// Settings → Phone: pair the Jarvis Remote iPhone app and see which phones can reach this Mac.
import { useEffect, useMemo, useState } from 'react'
import { renderSVG } from 'uqr'
import type { RemotePairing, RemoteStatus } from '@shared/remote'

const api = window.jarvis

const ago = (t?: number) => {
  if (!t) return 'never'
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return new Date(t).toLocaleDateString()
}

export function PhoneTab() {
  const [st, setSt] = useState<RemoteStatus | null>(null)
  const [pairing, setPairing] = useState<RemotePairing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    void api.remote.status().then(setSt)
    return api.remote.onStatus(setSt)
  }, [])

  // The code disappears once the phone connects with it (or it expires).
  const pendingId = pairing?.deviceId
  const pairedNow = !!pendingId && !!st?.devices.find((d) => d.id === pendingId && d.paired)
  const expired = !!pairing && !pairedNow && !st?.devices.some((d) => d.id === pendingId)
  useEffect(() => {
    if (!pairing) return
    const t = setTimeout(() => setPairing(null), Math.max(0, pairing.expiresAt - Date.now()))
    return () => clearTimeout(t)
  }, [pairing])

  const qr = useMemo(() => (pairing ? renderSVG(pairing.link, { ecc: 'M', border: 2, pixelSize: 6 }) : ''), [pairing])

  const run = async (fn: () => Promise<unknown>) => {
    setError(null)
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err))
    } finally {
      setBusy(false)
    }
  }

  if (!st) return null
  const paired = st.devices.filter((d) => d.paired)
  const relayText =
    st.relay.state === 'connected'
      ? `Relay connected (${st.relay.url.replace(/^https?:\/\//, '')}): phones reach this Mac from anywhere`
      : st.relay.state === 'off'
        ? 'No relay: set one up in Settings → Tools → Webhook relay to reach this Mac away from home (or use Tailscale)'
        : st.relay.state === 'connecting'
          ? 'Relay connecting…'
          : `Relay: ${st.relay.error ?? 'not connected'}`

  return (
    <>
      <h3 className="settings-section">Jarvis Remote</h3>
      <div className="form-group">
        <small className="row-help">
          Continue your chats from the iPhone app: read along while agents work, send new messages, stop runs and answer
          approvals and questions. Everything between the phone and this Mac is end-to-end encrypted; the relay only
          passes sealed messages along.
        </small>
        <label className="row check">
          <input
            type="checkbox"
            checked={st.enabled}
            disabled={busy}
            onChange={(e) => {
              const on = e.target.checked
              if (!on) setPairing(null)
              void run(() => api.remote.setEnabled(on))
            }}
          />
          <div>
            <div>Allow paired phones to connect</div>
            <small>
              Listens on port {st.port} on your network{st.relay.url ? ' and connects to your relay' : ''}. Only phones you
              pair below get in.
            </small>
          </div>
        </label>
        {st.enabled && (
          <div className="phone-status">
            <div className="relay-status">
              <span className={`auto-dot ${st.listening ? 'ok' : st.error ? 'err' : 'running'}`} />
              <span>{st.listening ? `Listening on ${st.addresses.length ? st.addresses.join(', ') : `port ${st.port}`}` : (st.error ?? 'Starting…')}</span>
            </div>
            <div className="relay-status">
              <span className={`auto-dot ${st.relay.state === 'connected' ? 'ok' : st.relay.state === 'error' ? 'err' : st.relay.state === 'connecting' ? 'running' : 'idle'}`} />
              <span>{relayText}</span>
            </div>
          </div>
        )}
      </div>

      <h3 className="settings-section">Phones</h3>
      <div className="form-group">
        {paired.length === 0 && !pairing && <small className="phone-empty">No phone paired yet.</small>}
        {paired.map((d) => (
          <div key={d.id} className="phone-row">
            <span className={`auto-dot ${d.online ? 'ok' : 'idle'}`} />
            <div className="phone-row-text">
              <div>{d.name}</div>
              <small>
                {d.online ? `Connected · ${d.online === 'direct' ? 'direct' : 'via relay'}` : `Last seen ${ago(d.lastSeenAt)}`}
              </small>
            </div>
            <button className="ghost small danger-hover" disabled={busy} onClick={() => void run(() => api.remote.revoke(d.id))}>
              Remove
            </button>
          </div>
        ))}

        {pairing && !pairedNow && !expired && (
          <div className="phone-pair">
            <div className="phone-qr" dangerouslySetInnerHTML={{ __html: qr }} />
            <div className="phone-pair-text">
              <div className="phone-pair-title">Scan with your iPhone</div>
              <ol>
                <li>Open the Jarvis Remote app (or the Camera app) on your iPhone.</li>
                <li>Scan this code. It works once and expires in 10 minutes.</li>
                <li>Keep the phone on the same Wi-Fi for the first connection, unless your relay is connected.</li>
              </ol>
              <span>
                <button className="link" onClick={() => void navigator.clipboard.writeText(pairing.link)}>
                  Copy pairing link
                </button>{' '}
                · <span className="wb-dim">for the simulator, or AirDrop it to yourself</span> ·{' '}
                <button className="link" onClick={() => void run(() => api.remote.revoke(pairing.deviceId)).then(() => setPairing(null))}>
                  Cancel
                </button>
              </span>
            </div>
          </div>
        )}
        {pairedNow && (
          <div className="relay-reveal">
            <span>Paired. Your phone is connected to this Mac.</span>
            <span>
              <button className="link" onClick={() => setPairing(null)}>
                Done
              </button>
            </span>
          </div>
        )}
        {(!pairing || expired || pairedNow) && (
          <div className="phone-actions">
            <button className="ghost" disabled={busy} onClick={() => void run(async () => setPairing(await api.remote.pair()))}>
              {paired.length ? 'Pair another phone' : 'Pair iPhone'}
            </button>
          </div>
        )}
        {error && <small className="error-inline">{error}</small>}
      </div>
    </>
  )
}
