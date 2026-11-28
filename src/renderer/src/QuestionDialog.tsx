import { useEffect, useRef, useState } from 'react'
import type { ApprovalDecision, ApprovalRequest, AskQuestion } from '@shared/types'

type Answer = { picked: string[]; other: string }

/** What goes back to the agent for one question: the picked labels, with the user's own text as the answer or an addition. */
function answerText(q: AskQuestion, a: Answer): string {
  const other = a.other.trim()
  if (!q.multiSelect) return other || a.picked[0] || ''
  return [...a.picked, ...(other ? [other] : [])].join(', ')
}

/** The agent asks the user to choose (ask_user). Every question also takes a typed answer. */
export function QuestionDialog({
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
  const questions = request.questions!
  const [answers, setAnswers] = useState<Answer[]>(() => questions.map(() => ({ picked: [], other: '' })))
  const ready = questions.every((q, i) => answerText(q, answers[i]).length > 0)
  const submit = () => onDecide({ behavior: 'allow', answers: questions.map((q, i) => answerText(q, answers[i])) })
  const submitRef = useRef(submit)
  submitRef.current = ready ? submit : () => {}

  const update = (i: number, next: (a: Answer) => Answer) => setAnswers((all) => all.map((a, j) => (j === i ? next(a) : a)))
  const pick = (i: number, label: string) =>
    update(i, (a) =>
      questions[i].multiSelect
        ? { ...a, picked: a.picked.includes(label) ? a.picked.filter((l) => l !== label) : [...a.picked, label] }
        : { picked: [label], other: '' }
    )
  const pickRef = useRef(pick)
  pickRef.current = pick

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.tagName === 'INPUT' && (e.target as HTMLInputElement).type === 'text'
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopImmediatePropagation() // don't also cancel the run
        onDecide({ behavior: 'deny', message: 'The user dismissed the questions' })
      } else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || typing)) {
        e.preventDefault()
        submitRef.current()
      } else if (!typing && questions.length === 1 && /^[1-4]$/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
        // One question: number keys pick its options.
        const opt = questions[0].options[Number(e.key) - 1]
        if (opt) {
          e.preventDefault()
          pickRef.current(0, opt.label)
        }
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onDecide, questions])

  return (
    <div className="overlay approval-overlay">
      <div className="panel approval question" role="dialog" aria-labelledby="question-title-0">
        <div className="approval-kicker">
          {questions.length === 1 ? 'Jarvis has a question' : `Jarvis has ${questions.length} questions`}
          {queued > 0 && <span className="approval-queue">+{queued} waiting</span>}
        </div>
        {chatTitle && <div className="approval-chat">{chatTitle}</div>}
        <div className="question-list">
          {questions.map((q, i) => {
            const a = answers[i]
            const single = questions.length === 1
            return (
              <fieldset key={i} className="question-item" aria-labelledby={`question-title-${i}`}>
                {q.header && <span className="question-chip">{q.header}</span>}
                <h2 id={`question-title-${i}`}>{q.question}</h2>
                {q.multiSelect && <div className="question-hint">Pick any that apply</div>}
                <div className="question-options" role={q.multiSelect ? 'group' : 'radiogroup'}>
                  {q.options.map((o, k) => {
                    const on = a.picked.includes(o.label) && (q.multiSelect || !a.other.trim())
                    return (
                      <button
                        key={o.label}
                        type="button"
                        className={`question-option${on ? ' on' : ''}`}
                        role={q.multiSelect ? 'checkbox' : 'radio'}
                        aria-checked={on}
                        autoFocus={i === 0 && k === 0}
                        onClick={() => pick(i, o.label)}
                      >
                        <span className={`question-mark${q.multiSelect ? ' square' : ''}`} aria-hidden />
                        <span className="question-text">
                          <span className="question-label">{o.label}</span>
                          {o.description && <span className="question-desc">{o.description}</span>}
                        </span>
                        {single && <kbd>{k + 1}</kbd>}
                      </button>
                    )
                  })}
                </div>
                <input
                  type="text"
                  className="question-other"
                  placeholder={q.multiSelect ? 'Add something else…' : 'Or type your own answer…'}
                  value={a.other}
                  maxLength={2000}
                  onChange={(e) => {
                    const other = e.target.value
                    update(i, (prev) => (q.multiSelect || !other.trim() ? { ...prev, other } : { picked: [], other }))
                  }}
                />
              </fieldset>
            )
          })}
        </div>
        <div className="panel-actions">
          <button className="ghost" onClick={() => onDecide({ behavior: 'deny', message: 'The user dismissed the questions' })}>
            Skip <kbd>Esc</kbd>
          </button>
          <button className="primary" disabled={!ready} onClick={submit}>
            Answer <kbd className="on-primary">⌘↵</kbd>
          </button>
        </div>
      </div>
    </div>
  )
}
