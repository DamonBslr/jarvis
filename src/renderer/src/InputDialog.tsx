import { useEffect, useRef, useState } from 'react'
import type { ApprovalDecision, ApprovalRequest, InputPrompt } from '@shared/types'

function numberError(p: InputPrompt, raw: string): string | null {
  if (!raw.trim()) return null
  const n = Number(raw.trim())
  if (!Number.isFinite(n)) return 'Enter a number'
  if (p.integer && !Number.isInteger(n)) return 'Enter a whole number'
  if (p.min !== undefined && n < p.min) return `At least ${p.min}`
  if (p.max !== undefined && n > p.max) return `At most ${p.max}`
  return null
}

const KICKER: Record<InputPrompt['kind'], string> = {
  text: 'Jarvis needs some input',
  number: 'Jarvis needs a number',
  secret: 'Jarvis needs a secret'
}

/** The agent asks for one value (request_input). A secret goes to Jarvis only; the agent gets a reference. */
export function InputDialog({
  request,
  queued,
  chatTitle,
  onDecide
}: {
  request: ApprovalRequest
  queued: number
  chatTitle?: string
  onDecide: (decision: ApprovalDecision) => void
}) {
  const p = request.prompt!
  const [value, setValue] = useState('')
  const [reveal, setReveal] = useState(false)
  const error = p.kind === 'number' ? numberError(p, value) : null
  const ready = value.trim().length > 0 && !error
  const submit = () => onDecide({ behavior: 'allow', value: p.kind === 'number' ? value.trim() : value })
  const submitRef = useRef(submit)
  submitRef.current = ready ? submit : () => {}

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation() // don't also cancel the run
        onDecide({ behavior: 'deny', message: 'The user declined' })
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || (e.target as HTMLElement)?.tagName === 'INPUT')) {
        e.preventDefault()
        submitRef.current()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onDecide])

  const field =
    p.kind === 'text' && p.multiline ? (
      <textarea
        id="input-field"
        autoFocus
        rows={5}
        value={value}
        maxLength={20_000}
        placeholder={p.placeholder}
        onChange={(e) => setValue(e.target.value)}
      />
    ) : (
      <input
        id="input-field"
        autoFocus
        type={p.kind === 'secret' && !reveal ? 'password' : 'text'}
        inputMode={p.kind === 'number' ? (p.integer ? 'numeric' : 'decimal') : undefined}
        autoComplete="off"
        spellCheck={false}
        value={value}
        maxLength={p.kind === 'secret' ? 8000 : 2000}
        placeholder={p.placeholder ?? (p.kind === 'secret' ? 'Paste it here' : undefined)}
        aria-invalid={!!error}
        onChange={(e) => setValue(e.target.value)}
      />
    )

  return (
    <div className="overlay approval-overlay">
      <div className={`panel approval input-ask ${p.kind}`} role="dialog" aria-labelledby="input-title">
        <div className="approval-kicker">
          {KICKER[p.kind]}
          {queued > 0 && <span className="approval-queue">+{queued} waiting</span>}
        </div>
        <h2 id="input-title">
          <label htmlFor="input-field">{p.label}</label>
        </h2>
        {chatTitle && <div className="approval-chat">{chatTitle}</div>}
        {p.reason && <p className="approval-desc">{p.reason}</p>}
        <div className="input-ask-field">
          {field}
          {p.kind === 'secret' && (
            <button type="button" className="ghost small input-reveal" onClick={() => setReveal((r) => !r)}>
              {reveal ? 'Hide' : 'Show'}
            </button>
          )}
        </div>
        {error && <div className="input-ask-error">{error}</div>}
        {p.kind === 'secret' && (
          <p className="input-ask-note">
            The agent never sees this value. It only gets a reference, and you approve every command that uses it. Jarvis
            forgets it when this reply ends.
          </p>
        )}
        <div className="panel-actions">
          <button className="ghost" onClick={() => onDecide({ behavior: 'deny', message: 'The user declined' })}>
            Cancel <kbd>Esc</kbd>
          </button>
          <button className="primary" disabled={!ready} onClick={submit}>
            {p.kind === 'secret' ? 'Hand over' : 'Send'} <kbd className="on-primary">⌘↵</kbd>
          </button>
        </div>
      </div>
    </div>
  )
}

/** The agent wants to run a command with a secret (use_secret). Asked every time; there is no "always allow". */
export function SecretUseDialog({
  request,
  queued,
  chatTitle,
  onDecide
}: {
  request: ApprovalRequest
  queued: number
  chatTitle?: string
  onDecide: (decision: ApprovalDecision) => void
}) {
  const u = request.secretUse!

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation()
        onDecide({ behavior: 'deny' })
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        onDecide({ behavior: 'allow' })
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onDecide])

  return (
    <div className="overlay approval-overlay">
      <div className="panel approval" role="alertdialog" aria-labelledby="secret-use-title">
        <div className="approval-kicker">
          Use a secret
          {queued > 0 && <span className="approval-queue">+{queued} waiting</span>}
        </div>
        <h2 id="secret-use-title">Run this command with “{u.label}”?</h2>
        {chatTitle && <div className="approval-chat">{chatTitle}</div>}
        <pre className="approval-cmd">{u.command}</pre>
        <p className="approval-desc">
          {u.stdin ? 'The secret goes in as $JARVIS_SECRET and on stdin.' : 'The secret goes in as $JARVIS_SECRET.'} Runs in{' '}
          <code>{u.cwd}</code>, outside the agent’s sandbox.
        </p>
        <p className="input-ask-note warn">
          Only allow it if the command sends the secret where it belongs. Jarvis masks it in the output, but a command that
          writes it to a file or sends it elsewhere would get it out.
        </p>
        <div className="panel-actions">
          {/* Focus starts on Deny: running needs a click or ⌘↵, never a stray Enter. */}
          <button className="ghost" autoFocus onClick={() => onDecide({ behavior: 'deny' })}>
            Deny <kbd>Esc</kbd>
          </button>
          <button className="primary" onClick={() => onDecide({ behavior: 'allow' })}>
            Run it <kbd className="on-primary">⌘↵</kbd>
          </button>
        </div>
      </div>
    </div>
  )
}
