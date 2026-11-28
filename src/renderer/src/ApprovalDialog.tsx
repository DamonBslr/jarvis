import { useEffect, useState } from 'react'
import type { ApprovalDecision, ApprovalRequest, ConnectionPolicy, ConnectOption } from '@shared/types'
import { CardShell, useCardKeys } from './cards'
import { QuestionDialog } from './QuestionDialog'
import { InputDialog, SecretUseDialog } from './InputDialog'

type Decide = (decision: ApprovalDecision, always?: boolean) => void

interface Props {
  request: ApprovalRequest
  queued: number
  chatTitle?: string
  onDecide: Decide
  /**
   * Shown in place of the composer of the chat that asked, instead of as a dialog over the window.
   * Question forms and connect cards belong to the conversation; tool approvals always interrupt.
   */
  docked?: boolean
}

function describe(toolName: string, input: any): { title: string; detail?: string } {
  const name = toolName.replace(/^mcp__jarvis__/, 'jarvis.').replace(/^mcp__/, '')
  if (typeof input?.command === 'string') return { title: `${name}: run a command`, detail: input.command }
  if (typeof input?.file_path === 'string') return { title: `${name}: ${input.file_path}` }
  if (typeof input?.url === 'string') return { title: `${name}: ${input.url}` }
  if (name.startsWith('jarvis.linear_')) return { title: `${name} ${input?.id ?? ''}`, detail: input?.state ?? input?.body }
  return { title: name }
}

const CONNECT_KIND: Record<ConnectOption['kind'], string> = {
  oauth: 'Sign-in',
  token: 'Key',
  api: 'Key',
  open: 'No sign-in',
  browser: 'Website'
}

const POLICIES: [ConnectionPolicy, string, string][] = [
  ['read', 'Only read', 'I can look things up, never change anything'],
  ['ask', 'Ask before changes', 'I read freely and ask you before every change'],
  ['auto', 'Act on its own', 'I read and change things without asking']
]

const hostOf = (url: string) => {
  try {
    return new URL(url).host.replace(/^www\./, '')
  } catch {
    return url
  }
}

/**
 * The agent asks to connect a service. One card says what is needed and nothing else: the ways to connect
 * (when there is more than one), the key field with where the key comes from, and what the agent may do.
 * Keys are typed here, never in the chat.
 */
function ConnectCard({ request, queued, chatTitle, onDecide, docked }: Props) {
  const c = request.connect!
  const reason = typeof (request.input as any)?.reason === 'string' ? (request.input as any).reason : null
  const [picked, setPicked] = useState(c.options[0]?.id)
  const [secret, setSecret] = useState('')
  const [policy, setPolicy] = useState<ConnectionPolicy>(c.policy ?? 'ask')
  const option = c.options.find((o) => o.id === picked) ?? c.options[0]
  const needsSecret = !!option?.secret
  const ready = !!option && (!needsSecret || secret.trim().length > 0)
  const showPolicy = !!c.policy && option?.kind !== 'browser'

  const connect = () => {
    if (!ready) return
    onDecide({
      behavior: 'allow',
      option: option.id,
      ...(needsSecret ? { secret: secret.trim() } : {}),
      ...(showPolicy ? { policy } : {})
    })
  }
  useCardKeys(
    () => onDecide({ behavior: 'deny' }),
    (e) => {
      const tag = (e.target as HTMLElement)?.tagName
      if (!(e.metaKey || e.ctrlKey) && tag !== 'INPUT') return false
      connect()
    }
  )

  return (
    <CardShell docked={docked} className="connect" labelledBy="approval-title">
      <div className="approval-kicker">
        Connect a service
        {queued > 0 && <span className="approval-queue">+{queued} waiting</span>}
      </div>
      <h2 id="approval-title">Connect {c.name}?</h2>
      {chatTitle && !docked && <div className="approval-chat">{chatTitle}</div>}
      {reason && <p className="approval-desc">{reason}</p>}
      {c.what && <p className={reason ? 'connect-what' : 'approval-desc'}>{c.what}</p>}
      {c.note && <p className="connect-note">{c.note}</p>}

      {c.options.length > 1 && (
        <div className="connect-options" role="radiogroup" aria-label="How to connect">
          {c.options.map((o) => (
            <button
              key={o.id}
              type="button"
              role="radio"
              aria-checked={o.id === option.id}
              className={`connect-option ${o.id === option.id ? 'on' : ''}`}
              onClick={() => {
                setPicked(o.id)
                setSecret('')
              }}
            >
              <span className="connect-radio" />
              <span className="connect-option-label">{o.label}</span>
              <span className="connect-option-kind">{CONNECT_KIND[o.kind]}</span>
            </button>
          ))}
        </div>
      )}

      {option && (
        <div className="connect-detail">
          <p className="connect-action">{option.action}</p>
          {option.secret && (
            <>
              {(option.secret.steps?.length || option.secret.createUrl) && (
                <div className="connect-steps">
                  {option.secret.steps && option.secret.steps.length > 0 && (
                    <ol>
                      {option.secret.steps.map((s, i) => (
                        <li key={i}>{s}</li>
                      ))}
                    </ol>
                  )}
                  {option.secret.createUrl && (
                    <button type="button" className="ghost small" onClick={() => void window.jarvis.openExternal(option.secret!.createUrl!)}>
                      Open {hostOf(option.secret.createUrl)} ↗
                    </button>
                  )}
                </div>
              )}
              <label className="approval-secret">
                {option.secret.label}
                <input
                  key={option.id}
                  type="password"
                  autoFocus
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  placeholder={option.secret.placeholder ?? 'Paste it here'}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
            </>
          )}
          <div className="approval-url" title="Where this connects to">
            {option.url}
          </div>
        </div>
      )}

      {showPolicy && (
        <label className="connect-policy">
          <span>What I may do</span>
          <select value={policy} onChange={(e) => setPolicy(e.target.value as ConnectionPolicy)} title={POLICIES.find((p) => p[0] === policy)?.[2]}>
            {POLICIES.map(([v, label]) => (
              <option key={v} value={v}>
                {label}
              </option>
            ))}
          </select>
        </label>
      )}

      <div className="panel-actions">
        <button className="link connect-never" onClick={() => onDecide({ behavior: 'deny', never: true })} title={`Jarvis won't offer to connect ${c.name} again`}>
          Don’t ask again
        </button>
        <button className="ghost" onClick={() => onDecide({ behavior: 'deny' })}>
          Not now <kbd>Esc</kbd>
        </button>
        <button className="primary" autoFocus={!needsSecret} disabled={!ready} onClick={connect}>
          {option?.kind === 'oauth' ? 'Sign in' : option?.kind === 'browser' ? 'Open browser' : 'Connect'} <kbd className="on-primary">⌘↵</kbd>
        </button>
      </div>
    </CardShell>
  )
}

/** Only plain tool-call approvals can be "always allowed"; connects, questions, inputs and secret uses are asked every time. */
export const canAlwaysAllow = (r: ApprovalRequest) => !r.connect && !r.questions && !r.prompt && !r.secretUse

export function ApprovalDialog(props: Props) {
  const { docked, ...dialog } = props
  if (props.request.questions) return <QuestionDialog {...props} />
  if (props.request.prompt) return <InputDialog {...dialog} />
  if (props.request.secretUse) return <SecretUseDialog {...dialog} />
  if (props.request.connect) return <ConnectCard {...props} />
  return <ToolApproval {...props} />
}

/** Whether a request can sit in the chat (a question form or a connect card) rather than interrupt it. */
export const dockable = (r: ApprovalRequest) => !!(r.questions || r.connect)

function ToolApproval({ request, queued, chatTitle, onDecide }: Props) {
  const { title, detail } = describe(request.toolName, request.input)
  const input = request.input as any
  const description = typeof input?.description === 'string' ? input.description : null
  const short = request.toolName.replace(/^mcp__jarvis__/, '').replace(/^mcp__/, '')
  const [always, setAlways] = useState(false)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation() // don't also cancel the run
        onDecide({ behavior: 'deny' })
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        onDecide({ behavior: 'allow' }, always)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onDecide, always])

  return (
    <div className="overlay approval-overlay">
      <div className="panel approval" role="alertdialog" aria-labelledby="approval-title">
        <div className="approval-kicker">
          Approval needed
          {queued > 0 && <span className="approval-queue">+{queued} waiting</span>}
        </div>
        <h2 id="approval-title">{title}</h2>
        {chatTitle && <div className="approval-chat">{chatTitle}</div>}
        {description && <p className="approval-desc">{description}</p>}
        {detail && <pre className="approval-cmd">{detail}</pre>}
        <details className="approval-raw">
          <summary>Full input</summary>
          <pre>{JSON.stringify(request.input, null, 2)}</pre>
        </details>
        <div className="panel-actions">
          <label className="approval-always">
            <input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} />
            Always allow {short} in this chat
          </label>
          <button className="ghost" onClick={() => onDecide({ behavior: 'deny' })}>
            Deny <kbd>Esc</kbd>
          </button>
          <button className="primary" autoFocus onClick={() => onDecide({ behavior: 'allow' }, always)}>
            Allow <kbd className="on-primary">⌘↵</kbd>
          </button>
        </div>
      </div>
    </div>
  )
}
