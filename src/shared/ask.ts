// ask_user: the agent's arguments as the questions the window shows, and the user's answers as the text the
// agent reads back. Pure, so scripts can test it and the chat can read the same format.
import type { AskQuestion } from './types'

const clip = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

export const MAX_QUESTIONS = 4
export const MAX_OPTIONS = 8

/**
 * Check ask_user input from the agent; errors go back to it so it can fix the call.
 * A question has options to choose from (the user can still type their own answer), or none: an open question.
 */
export function parseQuestions(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('questions must be a non-empty array')
  if (raw.length > MAX_QUESTIONS) throw new Error(`ask at most ${MAX_QUESTIONS} questions at once`)
  return raw.map((q: any, i) => {
    const question = clip(q?.question, 500)
    if (!question) throw new Error(`questions[${i}].question is empty`)
    const options = (Array.isArray(q?.options) ? q.options : [])
      .map((o: any) => ({ label: clip(typeof o === 'string' ? o : o?.label, 120), description: clip(o?.description, 300) }))
      .filter((o: { label: string }) => o.label)
    if (options.length === 1) throw new Error(`questions[${i}] has one option: give at least 2, or none for an open question`)
    if (options.length > MAX_OPTIONS) throw new Error(`questions[${i}] has more than ${MAX_OPTIONS} options`)
    if (new Set(options.map((o: { label: string }) => o.label)).size !== options.length) throw new Error(`questions[${i}] has duplicate option labels`)
    return {
      question,
      ...(clip(q?.header, 24) ? { header: clip(q.header, 24) } : {}),
      options: options.map((o: { label: string; description: string }) => (o.description ? o : { label: o.label })),
      multiSelect: options.length > 0 && q?.multiSelect === true,
      ...(clip(q?.placeholder, 80) ? { placeholder: clip(q.placeholder, 80) } : {})
    }
  })
}

/** Optional heading of the form ("Your work"). */
export const askTitle = (args: any): string | undefined => clip(args?.title, 60) || undefined

/** The answers as the agent reads them: "Q: …" then "A: …" per question, each on one line. */
export function askResult(questions: AskQuestion[], answers: string[] | undefined): string {
  return questions
    .map((q, i) => {
      const a = typeof answers?.[i] === 'string' ? answers[i].replace(/\s+/g, ' ').trim() : ''
      return `Q: ${q.question}\nA: ${a || '(no answer)'}`
    })
    .join('\n\n')
}

/** The "A: …" lines of an ask_user result, in order: what the transcript shows next to each question. */
export const answersIn = (result: string): string[] =>
  result
    .split('\n')
    .filter((l) => l.startsWith('A: '))
    .map((l) => l.slice(3))
