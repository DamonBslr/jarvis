// ask_user: the agent's arguments as a form, and the user's answers as the text the agent reads back.
import type { ApprovalRequest, AskAnswer, AskQuestion } from './types'

const short = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

/** ask_user arguments as the form the window renders. Throws on a call with nothing to ask. */
export function askForm(args: any): NonNullable<ApprovalRequest['ask']> {
  const raw: unknown[] = Array.isArray(args?.questions) ? args.questions : typeof args?.question === 'string' ? [args] : []
  const questions: AskQuestion[] = raw.slice(0, 4).flatMap((q: any) => {
    const question = short(q?.question, 300)
    if (!question) return []
    const options = (Array.isArray(q.options) ? q.options : [])
      .map((o: any) => (typeof o === 'string' ? { label: o } : o))
      .flatMap((o: any) => {
        const label = short(o?.label, 80)
        const description = short(o?.description, 160)
        return label ? [{ label, ...(description ? { description } : {}) }] : []
      })
      .slice(0, 8)
    const placeholder = short(q.placeholder, 80)
    return [{ question, ...(options.length ? { options } : {}), ...(q.multi === true && options.length ? { multi: true } : {}), ...(placeholder ? { placeholder } : {}) }]
  })
  if (!questions.length) throw new Error('ask_user needs at least one question')
  const title = short(args?.title, 60)
  return { ...(title ? { title } : {}), questions }
}

/** The user's answers as the text the agent reads (and the chat shows): numbered question, then "→ answer". */
export function askResult(questions: AskQuestion[], answers: AskAnswer[] | undefined): string {
  return questions
    .map((q, i) => {
      const a = answers?.[i]
      const parts = [...(a?.picked ?? []), ...(a?.text?.trim() ? [a.text.trim()] : [])].map((p) => p.replace(/\s+/g, ' '))
      return `${i + 1}. ${q.question}\n→ ${parts.length ? parts.join('; ') : '(no answer)'}`
    })
    .join('\n')
}
