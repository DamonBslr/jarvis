// First-run setup, one screen: your name and what Jarvis may read. Everything else Jarvis asks itself, in a chat.
import { useEffect, useState } from 'react'
import type { ConnectorInfo, ProjectCandidate, Settings } from '@shared/types'
import { FolderList, SourceList, pickFocus } from './knowledgeUi'

const api = window.jarvis

/** Wait for a promise, but not forever: setup never hangs on a slow scan. */
const within = <T,>(p: Promise<T>, ms: number, fallback: T) =>
  Promise.race([p.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))])

export function Onboarding({
  settings,
  onDone
}: {
  settings: Settings
  /** intro is set when Jarvis should start the get-to-know-you chat (not when setup was skipped). */
  onDone(next: Settings, intro?: { candidates: ProjectCandidate[] }): void
}) {
  const [name, setName] = useState(settings.userName ?? '')
  const [sources, setSources] = useState<ConnectorInfo[]>([])
  const [busy, setBusy] = useState<'allow' | 'start' | null>(null)

  useEffect(() => {
    const load = () => void api.knowledge.connectors().then(setSources, () => {})
    load()
    const offs = [api.knowledge.onChanged(load), api.onSettingsChanged(load)]
    return () => offs.forEach((o) => o())
  }, [])

  const waiting = sources.filter((c) => c.available && !c.enabled)
  const allowed = sources.filter((c) => c.enabled).length

  const allowAll = async () => {
    setBusy('allow')
    try {
      for (const c of waiting) await api.knowledge.setSource(c.id, true)
    } finally {
      setBusy(null)
    }
  }

  const finish = async (skipped = false) => {
    const n = name.trim()
    // Read settings as late as possible: allowing sources and discovery both write to them.
    const save = async () => {
      const current = await api.getSettings()
      const next: Settings = { ...current, onboardedAt: Date.now(), userName: n || current.userName }
      await api.saveSettings(next)
      return next
    }
    if (skipped) return onDone(await save())

    setBusy('start')
    if (n) {
      const fact = `User's name is ${n}.`
      const known = await api.memory.list().catch(() => [])
      if (!known.some((m) => m.content === fact)) await api.memory.add({ type: 'profile', content: fact, pinned: true })
    }
    // Find the repos you are active in and go deep on the busiest ones; you can change the pick in Projects.
    // The first read and the project briefs carry on in the background while Jarvis gets to know you.
    const candidates = allowed ? await within(api.knowledge.discover(), 15_000, [] as ProjectCandidate[]) : []
    const focus = pickFocus(candidates)
    const next = await save()
    void (async () => {
      if (focus.length) await api.knowledge.setFocus(focus)
      if (allowed) await api.knowledge.sync()
    })().catch(() => {})
    void api.knowledge.markSeen()
    onDone(next, { candidates })
  }

  return (
    <div className="onboard">
      <div className="onboard-top drag">
        <div className="brand">
          <span className="brand-orb" /> Jarvis
        </div>
        <button className="link no-drag" onClick={() => void finish(true)}>
          Skip setup
        </button>
      </div>

      <div className="onboard-body">
        <section className="onboard-card intro">
          <div className="empty-orb" />
          <h1>Let’s make me yours.</h1>
          <p>
            Two things from you, then I take over: I’ll ask about you and your work in a short chat, and connect the tools you
            mention as we go.
          </p>

          <label className="field">
            What should I call you?
            <input
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Your name"
              onKeyDown={(e) => e.key === 'Enter' && !busy && void finish()}
            />
          </label>

          <div className="onboard-sources-head">
            <h3>What may I read on this Mac?</h3>
            {waiting.length > 0 && (
              <button className="ghost small" disabled={!!busy} onClick={() => void allowAll()}>
                {busy === 'allow' ? 'Allowing…' : `Allow all ${waiting.length}`}
              </button>
            )}
          </div>
          <p className="lede small">
            Read-only, and only what you allow: I never push, comment or change anything while learning. It stays in a local
            database, except the project summaries I send to your own Claude subscription to write briefs.
          </p>
          <SourceList compact />
          <details className="onboard-more">
            <summary>Add folders with notes or documents</summary>
            <FolderList />
          </details>

          <div className="onboard-actions">
            <button className="primary" disabled={busy === 'start'} onClick={() => void finish()}>
              {busy === 'start' ? 'Looking at your work…' : 'Continue'}
            </button>
          </div>
        </section>
      </div>
    </div>
  )
}
