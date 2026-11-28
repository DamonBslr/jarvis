import { useCallback, useEffect, useState } from 'react'
import { ConnectionsTab } from './ConnectionsTab'
import { PhoneTab } from './PhoneTab'
import type { AppLanguage, ProviderStatus, Settings, UpdateState, VoiceProgress, VoiceStatus, WebhookRelayStatus, WebhookRelayTest } from '@shared/types'
import { GERMAN_VOICES, LANGUAGES } from '@shared/language'
import { IconBrain, IconInfo, IconKeyboard, IconMic, IconPhone, IconPlug, IconSettings, IconWrench, IconX } from './icons'

const api = window.jarvis

type Tab = 'general' | 'memory' | 'voice' | 'tools' | 'connections' | 'phone' | 'shortcuts' | 'app'
const TAB_ICON = {
  general: IconSettings,
  memory: IconBrain,
  voice: IconMic,
  tools: IconWrench,
  connections: IconPlug,
  phone: IconPhone,
  shortcuts: IconKeyboard,
  app: IconInfo
} as const

const MODELS: { id: string; label: string }[] = [
  { id: 'tiny.en', label: 'tiny.en · 75 MB · fastest, English' },
  { id: 'base', label: 'base · 142 MB · multilingual (default)' },
  { id: 'base.en', label: 'base.en · 142 MB · English' },
  { id: 'small', label: 'small · 466 MB · better accuracy' },
  { id: 'small.en', label: 'small.en · 466 MB · English' },
  { id: 'large-v3-turbo-q5_0', label: 'large-v3-turbo · 547 MB · best' }
]

/** Switching language: English-only speech models can't hear German, so move to the multilingual twin. */
function withLanguage(s: Settings, language: AppLanguage): Settings {
  const voiceModel = language !== 'en' && s.voiceModel.endsWith('.en') ? (s.voiceModel === 'small.en' ? 'small' : 'base') : s.voiceModel
  return { ...s, language, voiceModel }
}

// Kokoro v1.0 voices worth hearing (the rest of the set is noticeably weaker).
const NEURAL_VOICES: [string, string][] = [
  ['bm_george', 'George — British, calm (Jarvis)'],
  ['bm_fable', 'Fable — British, warm'],
  ['bm_daniel', 'Daniel — British, crisp'],
  ['bm_lewis', 'Lewis — British, deep'],
  ['bf_emma', 'Emma — British'],
  ['bf_isabella', 'Isabella — British'],
  ['am_michael', 'Michael — American'],
  ['am_fenrir', 'Fenrir — American, deep'],
  ['af_heart', 'Heart — American'],
  ['af_bella', 'Bella — American'],
  ['af_nicole', 'Nicole — American, soft']
]

function VoiceTab({ s, setS }: { s: Settings; setS: (s: Settings) => void }) {
  const [status, setStatus] = useState<VoiceStatus | null>(null)
  const [progress, setProgress] = useState<Partial<Record<VoiceProgress['task'], VoiceProgress>>>({})

  const refresh = useCallback(() => void api.voice.status(s.voiceModel).then(setStatus), [s.voiceModel])
  useEffect(refresh, [refresh])
  useEffect(
    () =>
      api.voice.onProgress((p) => {
        setProgress((prev) => ({ ...prev, [p.task]: p }))
        if (p.done) refresh()
      }),
    [refresh]
  )

  if (!status) return <div className="wb-dim">Checking voice setup…</div>
  const whisperP = progress.whisper
  const modelP = progress.model
  const installing = whisperP && !whisperP.done && !whisperP.error
  const downloading = modelP && !modelP.done && !modelP.error
  const neuralP = progress.neural
  const neuralBusy = neuralP && !neuralP.done && !neuralP.error
  const neuralReady = status.neural.uv && status.neural.downloaded
  const germanP = progress.german
  const germanBusy = germanP && !germanP.done && !germanP.error
  const germanReady = status.neural.uv && status.german.downloaded.includes(s.germanVoice)
  const germanMb = GERMAN_VOICES.find((v) => v.id === s.germanVoice)?.mb

  return (
    <>
      <div className="setup-list">
        <div className="setup-row">
          <span className={`health-dot ${status.whisper.found ? 'ok' : 'off'}`} />
          <div className="setup-main">
            <div>Speech recognition (whisper.cpp)</div>
            <small>
              {status.whisper.found
                ? status.whisper.path
                : installing
                  ? `Building… ${whisperP?.step ?? ''}`
                  : 'Not installed. Builds locally from source (needs Xcode tools; cmake via uv or Homebrew).'}
              {whisperP?.error && <span className="error-inline"> {whisperP.error}</span>}
            </small>
          </div>
          {!status.whisper.found && (
            <button className="ghost" disabled={!!installing} onClick={() => void api.voice.installWhisper().catch(() => {})}>
              {installing ? 'Building…' : 'Install'}
            </button>
          )}
        </div>

        <div className="setup-row">
          <span className={`health-dot ${status.model.downloaded ? 'ok' : 'off'}`} />
          <div className="setup-main">
            <div>Model</div>
            <select value={s.voiceModel} onChange={(e) => setS({ ...s, voiceModel: e.target.value })}>
              {MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
            {downloading && (
              <div className="progress">
                <div style={{ width: `${Math.round((modelP?.progress ?? 0) * 100)}%` }} />
              </div>
            )}
            {modelP?.error && <small className="error-inline">{modelP.error}</small>}
            {s.language !== 'en' && s.voiceModel.endsWith('.en') && (
              <small className="error-inline">English-only model: pick a multilingual one to speak {LANGUAGES[s.language].label}.</small>
            )}
          </div>
          {!status.model.downloaded && (
            <button className="ghost" disabled={!!downloading} onClick={() => void api.voice.downloadModel(s.voiceModel).catch(() => {})}>
              {downloading ? `${Math.round((modelP?.progress ?? 0) * 100)}%` : `Download ${status.model.sizeMb ?? ''} MB`}
            </button>
          )}
        </div>

        <div className="setup-row">
          <span className={`health-dot ${status.micAccess === 'granted' ? 'ok' : 'off'}`} />
          <div className="setup-main">
            <div>Microphone</div>
            <small>
              {status.micAccess === 'granted'
                ? 'Allowed'
                : status.micAccess === 'denied'
                  ? 'Blocked — enable Jarvis in System Settings → Privacy & Security → Microphone'
                  : 'Not asked yet'}
            </small>
          </div>
          {status.micAccess !== 'granted' && status.micAccess !== 'denied' && (
            <button className="ghost" onClick={() => void api.voice.requestMic().then(refresh)}>
              Allow
            </button>
          )}
        </div>

        <div className="setup-row">
          <span className={`health-dot ${neuralReady ? 'ok' : 'off'}`} />
          <div className="setup-main">
            <div>Natural English voice (Kokoro, on this Mac)</div>
            <small>
              {!status.neural.uv
                ? 'Needs uv to run: brew install uv'
                : neuralReady
                  ? 'Installed'
                  : neuralBusy
                    ? (neuralP?.step ?? 'Downloading…')
                    : 'Not downloaded. Replies use the macOS voice until then.'}
              {neuralP?.error && <span className="error-inline"> {neuralP.error}</span>}
            </small>
            {neuralBusy && (
              <div className="progress">
                <div style={{ width: `${Math.round((neuralP?.progress ?? 0) * 100)}%` }} />
              </div>
            )}
          </div>
          {status.neural.uv && !neuralReady && (
            <button className="ghost" disabled={!!neuralBusy} onClick={() => void api.voice.downloadNeural().catch(() => {})}>
              {neuralBusy ? `${Math.round((neuralP?.progress ?? 0) * 100)}%` : `Download ${status.neural.sizeMb} MB`}
            </button>
          )}
        </div>

        {s.language === 'de' && (
          <div className="setup-row">
            <span className={`health-dot ${germanReady ? 'ok' : 'off'}`} />
            <div className="setup-main">
              <div>Natural German voice (Piper, on this Mac)</div>
              <small>
                {!status.neural.uv
                  ? 'Needs uv to run: brew install uv'
                  : germanReady
                    ? 'Installed'
                    : germanBusy
                      ? (germanP?.step ?? 'Downloading…')
                      : 'Not downloaded. German replies use a macOS German voice until then.'}
                {germanP?.error && <span className="error-inline"> {germanP.error}</span>}
              </small>
              {germanBusy && (
                <div className="progress">
                  <div style={{ width: `${Math.round((germanP?.progress ?? 0) * 100)}%` }} />
                </div>
              )}
            </div>
            {status.neural.uv && !germanReady && (
              <button
                className="ghost"
                disabled={!!germanBusy}
                onClick={() => void api.voice.downloadGermanVoice(s.germanVoice).catch(() => {})}
              >
                {germanBusy ? `${Math.round((germanP?.progress ?? 0) * 100)}%` : `Download ${germanMb ?? ''} MB`}
              </button>
            )}
          </div>
        )}
      </div>

      <div className="row-pair">
        <label className="row">
          <span>Language</span>
          <select value={s.language} onChange={(e) => setS(withLanguage(s, e.target.value as AppLanguage))}>
            {Object.entries(LANGUAGES).map(([id, l]) => (
              <option key={id} value={id}>
                {l.label}
              </option>
            ))}
          </select>
        </label>
        <label className="row">
          <span>Reply voice</span>
          <select
            value={s.ttsEngine === 'neural' ? `n:${s.language === 'de' ? s.germanVoice : s.neuralVoice}` : 'system'}
            onChange={(e) => {
              const v = e.target.value
              if (v === 'system') return setS({ ...s, ttsEngine: 'system' })
              const id = v.slice(2)
              setS(s.language === 'de' ? { ...s, ttsEngine: 'neural', germanVoice: id } : { ...s, ttsEngine: 'neural', neuralVoice: id })
            }}
          >
            {s.language === 'de' ? (
              <optgroup label="Natural (Piper)">
                {GERMAN_VOICES.map((v) => (
                  <option key={v.id} value={`n:${v.id}`}>
                    {v.label}
                  </option>
                ))}
              </optgroup>
            ) : (
              <optgroup label="Natural (Kokoro)">
                {NEURAL_VOICES.map(([id, label]) => (
                  <option key={id} value={`n:${id}`}>
                    {label}
                  </option>
                ))}
              </optgroup>
            )}
            <option value="system">macOS voice</option>
          </select>
        </label>
      </div>

      <div className="row-pair">
        {s.ttsEngine === 'neural' ? (
          <label className="row">
            <span>Speed · {s.ttsSpeed.toFixed(2)}×</span>
            <input
              type="range"
              min={0.8}
              max={1.4}
              step={0.05}
              value={s.ttsSpeed}
              onChange={(e) => setS({ ...s, ttsSpeed: Number(e.target.value) })}
            />
          </label>
        ) : (
          <span />
        )}
        <label className="row">
          <span>{s.ttsEngine === 'neural' ? 'Fallback voice (macOS)' : 'macOS voice'}</span>
          <select value={s.ttsVoice} onChange={(e) => setS({ ...s, ttsVoice: e.target.value })}>
            <option value="">System default</option>
            {status.voices.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
      </div>

      <label className="row check">
        <input type="checkbox" checked={s.speakReplies} onChange={(e) => setS({ ...s, speakReplies: e.target.checked })} />
        <div>
          <div>Answer out loud when I speak</div>
          <small>
            {s.ttsEngine === 'neural' && (s.language === 'de' ? germanReady : neuralReady)
              ? 'Natural voice, generated on this Mac.'
              : 'Uses macOS speech.'}{' '}
            Code blocks are skipped. Save, then{' '}
            <button
              className="link"
              onClick={() =>
                void api.voice.speak(
                  s.language === 'de' ? 'Guten Tag. Ich bin Jarvis und höre zu.' : "Good afternoon. I'm Jarvis, and I'm listening."
                )
              }
            >
              Test voice
            </button>
          </small>
        </div>
      </label>

      <label className="row check">
        <input type="checkbox" checked={s.wakeWord} onChange={(e) => setS({ ...s, wakeWord: e.target.checked })} />
        <div>
          <div>Listen for “Jarvis”</div>
          <small>
            Keeps the microphone open so you can say “Jarvis, …” anytime. Speech is cut into short clips and
            transcribed on this Mac only; nothing is recorded or sent anywhere. macOS shows the mic indicator while
            it's on. Say “Jarvis, live mode” to start a live conversation.
          </small>
        </div>
      </label>

      <label className="row">
        <span>Live mode: answer when</span>
        <div>
          <select
            value={s.liveAddressing}
            onChange={(e) => setS({ ...s, liveAddressing: e.target.value as Settings['liveAddressing'] })}
          >
            <option value="smart">I'm talking to Jarvis (ignore side conversations)</option>
            <option value="name">I say “Jarvis”</option>
            <option value="all">I say anything</option>
          </select>
          <small>
            Smart uses a local model (Jev, else your smallest Ollama model) to tell requests from talk with people
            around you; without one it behaves like “I say Jarvis”. Right after Jarvis speaks, you can reply without its
            name.
          </small>
        </div>
      </label>

      <label className="row check">
        <input type="checkbox" checked={s.liveBargeIn} onChange={(e) => setS({ ...s, liveBargeIn: e.target.checked })} />
        <div>
          <div>Live mode: interrupt by talking</div>
          <small>
            Talk over Jarvis to cut in. Its own voice is filtered out of the mic, so speakers work; headphones are
            still the most reliable. Say “stop” or “wait” to just stop it, or “Jarvis, …” to ask something new.
            When off, press Esc or Interrupt instead; the mic is ignored while Jarvis speaks.
          </small>
        </div>
      </label>
    </>
  )
}

/** 32 random bytes, URL-safe: what RELAY_SECRET on the relay must equal. */
function randomSecret() {
  const b = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function WebhookRelay({ s, setS }: { s: Settings; setS: (s: Settings) => void }) {
  const [st, setSt] = useState<WebhookRelayStatus | null>(null)
  const [secret, setSecret] = useState('')
  const [revealed, setRevealed] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [test, setTest] = useState<WebhookRelayTest | null>(null)
  const [testing, setTesting] = useState(false)
  const runTest = async () => {
    setTesting(true)
    setTest(null)
    try {
      setTest(await api.webhooks.test())
    } finally {
      setTesting(false)
    }
  }
  useEffect(() => {
    void api.webhooks.status().then(setSt)
    return api.webhooks.onStatus(setSt)
  }, [])
  const saveSecret = async (v: string | null) => {
    setError(null)
    try {
      await api.webhooks.setRelaySecret(v)
      setSecret('')
      setSt(await api.webhooks.status())
    } catch (err) {
      setError(err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err))
      throw err
    }
  }
  const unsaved = (st?.url ?? '') !== s.webhookRelayUrl
  const dot = st?.state === 'connected' ? 'ok' : st?.state === 'error' ? 'err' : st?.state === 'connecting' ? 'running' : 'idle'
  const text = unsaved
    ? 'Save to connect to this URL'
    : !s.webhookRelayUrl
      ? 'Off: automations can’t use webhooks'
      : !st?.hasSecret
        ? 'Needs the relay secret'
        : st.state === 'connected'
          ? `Connected · ${st.hooks} webhook${st.hooks === 1 ? '' : 's'} registered${st.lastDeliveryAt ? ` · last request ${new Date(st.lastDeliveryAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}` : ''}`
          : st.state === 'connecting'
            ? 'Connecting…'
            : (st.error ?? 'Not connected')
  return (
    <>
      <h3 className="settings-section">Webhook relay</h3>
      <div className="form-group">
        <small className="row-help">
          Webhook automations need a public URL. Jarvis keeps an outbound connection to a small relay you deploy (the <code>relay/</code> folder,
          see the README), so nothing on this Mac is exposed.
        </small>
        <label className="row">
          <span>Relay URL</span>
          <input
            value={s.webhookRelayUrl}
            placeholder="https://relay.example.com"
            spellCheck={false}
            onChange={(e) => setS({ ...s, webhookRelayUrl: e.target.value })}
          />
        </label>
        <div className="row">
          <span>Secret</span>
          <div className="relay-secret">
            <input
              type="password"
              value={secret}
              autoComplete="off"
              placeholder={st?.hasSecret ? 'Stored · type to replace' : 'Same as RELAY_SECRET on the relay'}
              onChange={(e) => setSecret(e.target.value)}
            />
            <button className="ghost" disabled={!secret.trim()} onClick={() => void saveSecret(secret).catch(() => {})}>
              Save
            </button>
            <button
              className="ghost"
              title="Make a strong secret and store it; copy it into RELAY_SECRET on the relay"
              onClick={() => {
                const v = randomSecret()
                void saveSecret(v).then(() => setRevealed(v), () => {})
              }}
            >
              Generate
            </button>
            {st?.hasSecret && (
              <button className="ghost danger-hover" title="Remove the stored secret" onClick={() => void saveSecret(null).catch(() => {})}>
                Remove
              </button>
            )}
          </div>
        </div>
        {revealed && (
          <div className="relay-reveal">
            <span>Stored. Set this as RELAY_SECRET on the relay; it is shown only now.</span>
            <code>{revealed}</code>
            <span>
              <button className="link" onClick={() => void navigator.clipboard.writeText(revealed)}>
                Copy
              </button>{' '}
              ·{' '}
              <button className="link" onClick={() => setRevealed(null)}>
                Done
              </button>
            </span>
          </div>
        )}
        {error && <small className="error-inline">{error}</small>}
        <div className="relay-status">
          <span className={`auto-dot ${unsaved ? 'idle' : dot}`} />
          <span>{text}</span>
          {!unsaved && s.webhookRelayUrl && st?.hasSecret && st.state !== 'connected' && (
            <button className="link" onClick={() => void api.webhooks.reconnect()}>
              Retry
            </button>
          )}
          <span style={{ flex: 1 }} />
          <button
            className="ghost small"
            disabled={testing || unsaved || !s.webhookRelayUrl || !st?.hasSecret}
            title={unsaved ? 'Save the relay URL first' : 'Send a request through the relay and back, without running an automation'}
            onClick={() => void runTest()}
          >
            {testing ? 'Testing…' : 'Test relay'}
          </button>
        </div>
        {test && (
          <div className={`relay-test ${test.ok ? 'ok' : 'fail'}`}>
            <div className="relay-test-head">
              {test.ok ? 'Relay works: webhooks reach Jarvis.' : 'Relay test failed.'}
              <button className="link" onClick={() => setTest(null)}>
                Hide
              </button>
            </div>
            <ul>
              {test.steps.map((x) => (
                <li key={x.label} className={x.ok ? 'ok' : 'fail'}>
                  <span className="relay-test-mark">{x.ok ? '✓' : '✕'}</span>
                  <span className="relay-test-label">{x.label}</span>
                  {x.detail && <span className="relay-test-detail">{x.detail}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </>
  )
}

function ToolsTab({ s, setS }: { s: Settings; setS: (s: Settings) => void }) {
  return (
    <>
      <label className="row check">
        <input type="checkbox" checked={s.browserTool} onChange={(e) => setS({ ...s, browserTool: e.target.checked })} />
        <div>
          <div>Browser</div>
          <small>
            Agents get Jarvis's own Chrome profile, separate from your everyday browser. Logins you make there stick.
            Clicking and typing ask first in "Edit files" mode.
          </small>
        </div>
      </label>
      {s.browserTool && (
        <label className="row check">
          <input
            type="checkbox"
            checked={s.browserVisible}
            onChange={(e) => setS({ ...s, browserVisible: e.target.checked })}
          />
          <div>
            <div>Show the browser window</div>
            <small>Watch the agent browse (and sign in for it). Off runs headless. Routines always run headless.</small>
          </div>
        </label>
      )}
      <label className="row check">
        <input type="checkbox" checked={s.computerUse} onChange={(e) => setS({ ...s, computerUse: e.target.checked })} />
        <div>
          <div>Computer use</div>
          <small>
            Agents can take screenshots and control mouse and keyboard. Every action asks first unless autonomy is
            "Full access". Needs Screen Recording and Accessibility for Jarvis (System Settings → Privacy &amp; Security).
          </small>
        </div>
      </label>
      <label className="row check">
        <input type="checkbox" checked={s.t3Tools} onChange={(e) => setS({ ...s, t3Tools: e.target.checked })} />
        <div>
          <div>T3 Code</div>
          <small>
            Agents can list, read and start threads in your local T3 Code. Jarvis signs in via the t3 CLI as "Jarvis"
            (revocable in T3); turning this off revokes it.
          </small>
        </div>
      </label>
      <WebhookRelay s={s} setS={setS} />
    </>
  )
}

function AppTab({ s, setS }: { s: Settings; setS: (s: Settings) => void }) {
  const [u, setU] = useState<UpdateState | null>(null)
  useEffect(() => {
    void api.updates.state().then(setU)
    return api.updates.onState(setU)
  }, [])
  const statusText: Record<UpdateState['status'], string> = {
    idle: 'Up to date check pending',
    disabled: 'Updates run in the packaged app only (pnpm dist)',
    checking: 'Checking…',
    available: `Version ${u?.next} is available`,
    downloading: `Downloading ${u?.next ?? ''} · ${Math.round((u?.progress ?? 0) * 100)}%`,
    ready: `Version ${u?.next} is ready — restart to install`,
    none: 'You have the latest version',
    error: `Update check failed: ${u?.error ?? ''}`
  }
  return (
    <>
      <div className="row">
        <div>Knowledge</div>
        <label className="row check">
          <input type="checkbox" checked={s.projectBriefs} onChange={(e) => setS({ ...s, projectBriefs: e.target.checked })} />
          <div>
            <div>Write project briefs</div>
            <small>A living summary per focus project, written by the learning engine (Settings → Memory) after each sync that changed something.</small>
          </div>
        </label>
        <label className="row inline-num">
          Sync sources every
          <input
            type="number"
            min={0}
            max={240}
            value={s.syncIntervalMin}
            onChange={(e) => setS({ ...s, syncIntervalMin: Math.max(0, Math.min(240, Number(e.target.value) || 0)) })}
          />
          minutes (0 = only when you press Sync)
        </label>
        <button className="ghost" onClick={() => window.dispatchEvent(new CustomEvent('jarvis:onboarding'))}>
          Run setup again…
        </button>
      </div>
      <label className="row check">
        <input type="checkbox" checked={s.menuBarOnly} onChange={(e) => setS({ ...s, menuBarOnly: e.target.checked })} />
        <div>
          <div>Menu bar only</div>
          <small>Hide the Dock icon. Jarvis stays in the menu bar; the hotkeys and the menu open everything.</small>
        </div>
      </label>
      <label className="row check">
        <input type="checkbox" checked={s.autoUpdate} onChange={(e) => setS({ ...s, autoUpdate: e.target.checked })} />
        <div>
          <div>Install updates automatically</div>
          <small>Downloads new releases in the background and installs them when you quit.</small>
        </div>
      </label>
      {u && (
        <div className="setup-row">
          <span className={`health-dot ${u.status === 'error' ? 'off' : 'ok'}`} />
          <div className="setup-main">
            <div>Jarvis {u.version}</div>
            <small>{statusText[u.status]}</small>
          </div>
          {u.packaged &&
            (u.status === 'ready' || u.status === 'available' ? (
              <button className="primary" onClick={() => void api.updates.install()}>
                {u.status === 'ready' ? 'Restart' : 'Download'}
              </button>
            ) : (
              <button className="ghost" disabled={u.status === 'checking'} onClick={() => void api.updates.check()}>
                Check now
              </button>
            ))}
        </div>
      )}
    </>
  )
}

export function SettingsPanel({
  settings,
  providers,
  onSave,
  onClose
}: {
  settings: Settings
  providers: ProviderStatus[]
  onSave: (s: Settings) => Promise<Record<string, string>>
  onClose: () => void
}) {
  const [s, setS] = useState(settings)
  const [tab, setTab] = useState<Tab>('general')
  const [hotkeyErrors, setHotkeyErrors] = useState<Record<string, string>>({})
  const claude = providers.find((p) => p.id === 'claude')

  useEffect(() => {
    void api.hotkeyErrors().then(setHotkeyErrors)
  }, [])

  const save = async () => {
    const errors = await onSave(s)
    setHotkeyErrors(errors)
    if (Object.keys(errors).length) setTab('shortcuts')
  }

  return (
    <div className="overlay" onClick={onClose}>
      <div className="panel settings" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>Settings</h2>
          <button className="icon panel-close" onClick={onClose} title="Close (Esc)" aria-label="Close">
            <IconX size={14} />
          </button>
        </div>
        <div className="tabs panel-tabs">
          {(['general', 'memory', 'voice', 'tools', 'connections', 'phone', 'shortcuts', 'app'] as Tab[]).map((t) => {
            const Icon = TAB_ICON[t]
            return (
              <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
                <Icon size={15} />
                {t}
              </button>
            )
          })}
        </div>

        <div className="settings-body">
          {tab === 'general' && (
            <>
              <h3 className="settings-section">Language</h3>
              <div className="form-group">
                <label className="row">
                  <span>Jarvis speaks</span>
                  <select value={s.language} onChange={(e) => setS(withLanguage(s, e.target.value as AppLanguage))}>
                    {Object.entries(LANGUAGES).map(([id, l]) => (
                      <option key={id} value={id}>
                        {l.label}
                      </option>
                    ))}
                  </select>
                </label>
                <small className="wb-dim">
                  Replies, voice input and the reply voice all use this language. Jarvis won't switch on its own.
                </small>
              </div>

              <h3 className="settings-section">Agents</h3>
              <div className="form-group">
                <label className="row check">
                  <input
                    type="checkbox"
                    checked={s.preferSubscription}
                    onChange={(e) => setS({ ...s, preferSubscription: e.target.checked })}
                  />
                  <div>
                    <div>Use my Claude subscription</div>
                    <small>
                      Hides <code>ANTHROPIC_API_KEY</code> from Claude Code so it uses your Pro/Max login instead of
                      per‑token API billing.
                      {claude?.detail && <strong> {claude.detail}.</strong>}
                    </small>
                  </div>
                </label>

                <label className="row">
                  <span>Ollama URL</span>
                  <input value={s.ollamaUrl} onChange={(e) => setS({ ...s, ollamaUrl: e.target.value })} />
                </label>
              </div>

              <h3 className="settings-section">Workspace</h3>
              <div className="form-group">
                <label className="row">
                  <span>Default folder</span>
                  <input value={s.defaultCwd} onChange={(e) => setS({ ...s, defaultCwd: e.target.value })} />
                </label>
              </div>

              <h3 className="settings-section">Linear</h3>
              <div className="form-group">
                <label className="row check">
                  <input
                    type="checkbox"
                    checked={s.linearAutoMove}
                    onChange={(e) => setS({ ...s, linearAutoMove: e.target.checked })}
                  />
                  <div>
                    <div>Move Linear tickets automatically</div>
                    <small>In Progress when you start work on a ticket, In Review when you link its PR.</small>
                  </div>
                </label>

                {Object.entries(s.linearRepoMap).map(([team, path]) => (
                  <div key={team} className="row">
                    <span>
                      Repository for {team}
                    </span>
                    <div className="repo-map">
                      <input
                        value={path}
                        onChange={(e) => setS({ ...s, linearRepoMap: { ...s.linearRepoMap, [team]: e.target.value } })}
                      />
                      <button
                        className="icon del"
                        title={`Forget the ${team} repository`}
                        onClick={() => {
                          const next = { ...s.linearRepoMap }
                          delete next[team]
                          setS({ ...s, linearRepoMap: next })
                        }}
                      >
                        <IconX size={13} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {tab === 'memory' && (
            <>
              <label className="row check">
                <input type="checkbox" checked={s.useMemory} onChange={(e) => setS({ ...s, useMemory: e.target.checked })} />
                <div>
                  <div>Use memory</div>
                  <small>Inject what Jarvis knows about you and relevant knowledge-folder excerpts into every run.</small>
                </div>
              </label>

              <div className="row-pair">
                <label className="row">
                  <span>Learn with</span>
                  <select
                    value={s.learnEngine}
                    onChange={(e) => setS({ ...s, learnEngine: e.target.value as Settings['learnEngine'] })}
                  >
                    <option value="claude">Claude Haiku (subscription)</option>
                    <option value="ollama">Ollama (fully local)</option>
                    <option value="off">Off</option>
                  </select>
                </label>
                {s.learnEngine === 'ollama' && (
                  <label className="row">
                    <span>Learner model</span>
                    <input value={s.learnOllamaModel} onChange={(e) => setS({ ...s, learnOllamaModel: e.target.value })} />
                  </label>
                )}
              </div>

              <div className="row-pair">
                <label className="row">
                  <span>Jev classifier URL</span>
                  <input value={s.jevUrl} onChange={(e) => setS({ ...s, jevUrl: e.target.value })} />
                </label>
                <label className="row">
                  <span>Embedding model (Ollama)</span>
                  <input value={s.embedModel} onChange={(e) => setS({ ...s, embedModel: e.target.value })} />
                </label>
              </div>
            </>
          )}

          {tab === 'voice' && <VoiceTab s={s} setS={setS} />}

          {tab === 'tools' && <ToolsTab s={s} setS={setS} />}

          {tab === 'connections' && <ConnectionsTab />}

          {tab === 'phone' && <PhoneTab />}

          {tab === 'shortcuts' && (
            <>
              <p className="panel-sub">
                Electron accelerator syntax, e.g. <code>Alt+Space</code>, <code>CommandOrControl+Shift+J</code>.
              </p>
              {(
                [
                  ['quick', 'quickHotkey', 'Quick bar'],
                  ['voice', 'voiceHotkey', 'Talk (quick bar + listen)'],
                  ['live', 'liveHotkey', 'Live conversation (start / end)'],
                  ['main', 'hotkey', 'Main window']
                ] as const
              ).map(([name, key, label]) => (
                <label key={key} className="row">
                  <span>{label}</span>
                  <input value={s[key]} onChange={(e) => setS({ ...s, [key]: e.target.value })} />
                  {hotkeyErrors[name] && <small className="error-inline">{hotkeyErrors[name]}</small>}
                </label>
              ))}
            </>
          )}

          {tab === 'app' && <AppTab s={s} setS={setS} />}
        </div>

        <div className="panel-actions">
          {tab === 'general' && (
            <div className="provider-detail">
              {providers.map((p) => (
                <span key={p.id} title={p.detail}>
                  {p.id} <span className="ver">{p.available ? (p.version ?? 'online') : 'offline'}</span>
                </span>
              ))}
            </div>
          )}
          <button className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="primary" onClick={() => void save()}>
            Save
          </button>
        </div>
      </div>
    </div>
  )
}
