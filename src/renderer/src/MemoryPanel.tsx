import { useCallback, useEffect, useState } from 'react'
import type { KnowledgeSource, Memory, MemoryStatus, MemoryType, ServiceId, ServiceState } from '@shared/types'
import { IconSearch, IconX } from './icons'
import { timeAgo } from './knowledgeUi'

const api = window.jarvis.memory
const TYPES: MemoryType[] = ['profile', 'preference', 'workflow', 'project', 'person', 'fact']
type Tab = 'memories' | 'knowledge' | 'status'


function MemoryRow({ m, onChange }: { m: Memory; onChange: () => void }) {
  const [editing, setEditing] = useState(false)
  const [text, setText] = useState(m.content)
  return (
    <div className={`mem-row ${m.pinned ? 'pinned' : ''}`}>
      {editing ? (
        <input
          className="mem-edit"
          autoFocus
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            setEditing(false)
            if (text.trim() && text !== m.content) void api.update(m.id, { content: text }).then(onChange)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
            if (e.key === 'Escape') {
              setText(m.content)
              setEditing(false)
            }
          }}
        />
      ) : (
        <div className="mem-content" onDoubleClick={() => setEditing(true)} title="Double-click to edit">
          {m.content}
          <span className="mem-meta">
            <select
              className="mem-type"
              value={m.type}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => api.update(m.id, { type: e.target.value as MemoryType }).then(onChange)}
            >
              {TYPES.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
            {' · '}
            {m.source.startsWith('learned') ? 'learned' : m.source}
            <span className="mem-usage">
              used {m.uses}× · {timeAgo(m.updatedAt)}
            </span>
          </span>
        </div>
      )}
      <button
        className={`icon ${m.pinned ? 'on' : ''}`}
        title={m.pinned ? 'Pinned: always included' : 'Pin: always include in context'}
        onClick={() => api.update(m.id, { pinned: !m.pinned }).then(onChange)}
      >
        ★
      </button>
      <button className="icon del" title="Forget" onClick={() => api.remove(m.id).then(onChange)}>
        <IconX size={13} />
      </button>
    </div>
  )
}

export function MemoryPanel({ onClose, onInterview }: { onClose: () => void; onInterview?: () => void }) {
  const [tab, setTab] = useState<Tab>('memories')
  const [query, setQuery] = useState('')
  const [memories, setMemories] = useState<Memory[]>([])
  const [sources, setSources] = useState<KnowledgeSource[]>([])
  const [status, setStatus] = useState<MemoryStatus | null>(null)
  const [services, setServices] = useState<Partial<Record<ServiceId, ServiceState>>>({})
  const [autoStart, setAutoStart] = useState<ServiceId[]>([])
  const [newText, setNewText] = useState('')
  const [newType, setNewType] = useState<MemoryType>('preference')
  const [adding, setAdding] = useState(false)

  const loadMemories = useCallback(() => api.list(query).then(setMemories), [query])
  const loadSources = useCallback(() => api.sources().then(setSources), [])

  useEffect(() => {
    void loadMemories()
  }, [loadMemories])
  useEffect(() => {
    void loadSources()
    void api.status().then(setStatus)
    return api.onSourcesChanged(() => void loadSources())
  }, [loadSources])
  useEffect(() => {
    void window.jarvis.getSettings().then((s) => setAutoStart(s.autoStartServices))
    return window.jarvis.onSettingsChanged((s) => setAutoStart(s.autoStartServices))
  }, [])
  useEffect(() => {
    void window.jarvis.services.states().then((list) => setServices(Object.fromEntries(list.map((s) => [s.id, s]))))
    return window.jarvis.services.onState((s) => {
      setServices((prev) => ({ ...prev, [s.id]: s }))
      // Re-check health once a helper comes up or goes away so the dots follow.
      if (s.state === 'running' || s.state === 'stopped' || s.state === 'error') void api.status().then(setStatus)
    })
  }, [])

  const add = async () => {
    if (!newText.trim()) return
    await api.add({ type: newType, content: newText })
    setNewText('')
    setAdding(false)
    void loadMemories()
  }

  const addFolder = async () => {
    const dir = await window.jarvis.pickFolder()
    if (dir) await api.addSource(dir)
  }

  return (
    <div className="overlay page">
      <div className="panel memory-panel" onClick={(e) => e.stopPropagation()}>
        <div className="panel-head">
          <h2>Memory</h2>
          {tab === 'memories' && !adding && onInterview && (
            <button className="ghost" onClick={onInterview} title="Jarvis asks you about yourself, your work and your tools, and remembers the answers">
              Interview me
            </button>
          )}
          {tab === 'memories' && !adding && (
            <button className="primary" onClick={() => setAdding(true)}>
              Add memory
            </button>
          )}
        </div>
        <div className="tabs panel-tabs">
          {(['memories', 'knowledge', 'status'] as Tab[]).map((t) => (
            <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </div>

        {tab === 'memories' && (
          <>
            <p className="panel-sub">
              What Jarvis knows about you. Learned automatically after conversations; pinned items are always in
              context.
            </p>
            {adding && (
              <div className="mem-add">
                <select value={newType} onChange={(e) => setNewType(e.target.value as MemoryType)}>
                  {TYPES.map((t) => (
                    <option key={t}>{t}</option>
                  ))}
                </select>
                <input
                  autoFocus
                  placeholder="Teach Jarvis something, e.g. “I prefer pnpm and conventional commits”"
                  value={newText}
                  onChange={(e) => setNewText(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void add()}
                />
                <button className="primary" onClick={() => void add()} disabled={!newText.trim()}>
                  Add
                </button>
                <button className="ghost" onClick={() => setAdding(false)}>
                  Cancel
                </button>
              </div>
            )}
            <label className="search-field">
              <IconSearch size={14} />
              <input className="mem-search" placeholder="Search memories…" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
            <div className="mem-list">
              {memories.length === 0 && (
                <div className="mem-empty">
                  {query ? 'No matches.' : 'Nothing yet. Click “Interview me” and Jarvis asks, or just work: it learns as you go.'}
                </div>
              )}
              {memories.map((m) => (
                <MemoryRow key={`${m.id}-${m.updatedAt}`} m={m} onChange={() => void loadMemories()} />
              ))}
            </div>
          </>
        )}

        {tab === 'knowledge' && (
          <>
            <p className="panel-sub">
              Folders Jarvis indexes for retrieval: notes, docs, project repos. Re-indexing only reads changed files.
            </p>
            <div className="src-list">
              {sources.length === 0 && <div className="mem-empty">No knowledge folders yet.</div>}
              {sources.map((s) => (
                <div key={s.id} className="src-row">
                  <span className={`src-state ${s.status}`} />
                  <div className="src-main">
                    <div className="src-path">{s.path}</div>
                    <div className="mem-meta">
                      {s.status === 'error'
                        ? s.error
                        : s.status === 'indexing'
                          ? 'indexing…'
                          : `${s.files} files · ${s.chunks} chunks · ${timeAgo(s.indexedAt)}`}
                    </div>
                  </div>
                  <button className="ghost" onClick={() => api.reindex(s.id)} disabled={s.status === 'indexing'}>
                    Re-index
                  </button>
                  <button className="icon del" title="Remove" onClick={() => api.removeSource(s.id)}>
                    <IconX size={13} />
                  </button>
                </div>
              ))}
            </div>
            <button className="primary" onClick={() => void addFolder()}>
              Add folder…
            </button>
          </>
        )}

        {tab === 'status' && (
          <div className="status-grid">
            {!status ? (
              <div className="mem-empty">Checking…</div>
            ) : (
              <>
                <StatusRow
                  ok={status.jev.online}
                  title="Jev classifier"
                  detail={
                    status.jev.online
                      ? `${status.jev.model ?? 'online'} at ${status.jev.url} — routes messages and decides what to remember`
                      : `offline at ${status.jev.url}. Keyword fallback in use. Runs: uvx --from "jev-style[mlx]" jev-style serve`
                  }
                  online={status.jev.online}
                  service={services.jev}
                  serviceId="jev"
                  autoStart={autoStart.includes('jev')}
                />
                <StatusRow
                  ok={status.embeddings.online}
                  title="Semantic search"
                  detail={
                    status.embeddings.online
                      ? `Ollama ${status.embeddings.model}`
                      : `keyword-only. For meaning-based recall Jarvis starts Ollama and pulls ${status.embeddings.model}`
                  }
                  online={status.embeddings.online}
                  service={services.ollama}
                  serviceId="ollama"
                  autoStart={autoStart.includes('ollama')}
                />
                <StatusRow
                  ok={status.learner.engine !== 'off'}
                  title="Learning"
                  detail={status.learner.detail ?? ''}
                />
                <StatusRow
                  ok
                  title="Store"
                  detail={`${status.memories} memories · ${status.chunks} knowledge chunks (local SQLite)`}
                />
              </>
            )}
          </div>
        )}

      </div>
    </div>
  )
}

function StatusRow({
  ok,
  title,
  detail,
  online,
  service,
  serviceId,
  autoStart
}: {
  ok: boolean
  title: string
  detail: string
  online?: boolean
  service?: ServiceState
  serviceId?: ServiceId
  autoStart?: boolean
}) {
  const busy = service?.state === 'starting' || service?.state === 'stopping'
  const failed = service?.state === 'error'
  const canStart = !!serviceId && !online && !busy
  const canStop = !!serviceId && !!service?.owned && (online || service.state === 'starting')
  const pct = service?.progress !== undefined ? Math.round(service.progress * 100) : null
  return (
    <div className="status-row">
      <span className={`health-dot ${ok ? 'ok' : busy ? 'warn' : 'off'}`} />
      <div className="status-main">
        <div>{title}</div>
        {busy ? (
          <div className="mem-meta">{service.detail ?? (service.state === 'stopping' ? 'Stopping…' : 'Starting…')}</div>
        ) : (
          <div className="mem-meta">{detail}</div>
        )}
        {busy && pct !== null && (
          <div className="progress">
            <div style={{ width: `${pct}%` }} />
          </div>
        )}
        {failed && !online && service.detail && <div className="mem-meta error-inline">{service.detail}</div>}
        {serviceId && (
          <label className="status-auto">
            <input
              type="checkbox"
              checked={!!autoStart}
              onChange={(e) => void window.jarvis.services.setAutoStart(serviceId, e.target.checked)}
            />
            Start with Jarvis
          </label>
        )}
      </div>
      {serviceId && (canStart || canStop || busy) && (
        <div className="status-actions">
          {canStop ? (
            <button className="ghost" onClick={() => void window.jarvis.services.stop(serviceId)}>
              {service?.state === 'starting' ? 'Cancel' : 'Stop'}
            </button>
          ) : (
            <button className="ghost" disabled={busy} onClick={() => void window.jarvis.services.start(serviceId)}>
              {busy ? (pct !== null ? `${pct}%` : 'Starting…') : failed ? 'Retry' : 'Start'}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
