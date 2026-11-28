// npx tsx scripts/onboarding-test.mts           (service catalog, API request targets, question forms: all local)
// npx tsx scripts/onboarding-test.mts --live    (+ probes every catalog MCP endpoint: still there, still offers what we expect)
import { findService, SERVICES } from '../src/main/connections/catalog'
import { apiAccount, apiTarget } from '../src/main/connections/apiTarget'
import { probe } from '../src/main/connections/oauth'
import { answersIn, askResult, askTitle, parseQuestions } from '../src/shared/ask'

let failed = 0
const ok = (c: unknown, m: string) => {
  if (!c) failed++
  console.log(c ? 'PASS' : 'FAIL', m)
}
const throws = (fn: () => unknown) => {
  try {
    fn()
    return false
  } catch {
    return true
  }
}

// ---- catalog ---------------------------------------------------------------------------------------------
const ids = SERVICES.map((s) => s.id)
ok(new Set(ids).size === ids.length, `${ids.length} services, ids unique`)
ok(SERVICES.every((s) => /^[a-z][a-z0-9]*$/.test(s.id) && s.name && s.what && s.methods.length > 0), 'every service has an id, a name, a description and a way to connect')
const urls = SERVICES.flatMap((s) => [s.site, ...s.methods.flatMap((m) => ('url' in m ? [m.url] : 'baseUrl' in m ? [m.baseUrl, m.docs] : [])), ...s.methods.flatMap((m) => ('key' in m && m.key ? [m.key.createUrl] : []))])
ok(urls.every((u) => u.startsWith('https://') && URL.canParse(u)), 'every URL in the catalog is https')
ok(SERVICES.every((s) => s.methods.every((m) => !('key' in m) || !m.key || (m.key.label && m.key.steps.length > 0))), 'every key comes with steps to get it')
ok(SERVICES.every((s) => s.methods.every((m) => m.via !== 'mcp' || m.auth !== 'token' || !!m.key)), 'key-only MCP methods say where the key comes from')
ok(SERVICES.every((s) => s.methods.every((m) => m.via !== 'api' || !m.test || !throws(() => apiTarget(m.baseUrl, m.test)))), 'API test paths stay inside their base URL')

ok(findService('Figma')?.id === 'figma', 'find by name')
ok(findService('figma.com')?.id === 'figma' && findService(' FIGMA ')?.id === 'figma', 'find by domain / any case')
ok(findService('Jira')?.id === 'atlassian' && findService('confluence')?.id === 'atlassian', 'find by alias')
ok(findService('monday.com')?.id === 'monday' && findService('Monday')?.id === 'monday', 'names with dots')
ok(findService('Hugging Face')?.id === 'huggingface', 'names with spaces')
ok(findService('') === undefined && findService('my own crm') === undefined, 'unknown names are not guessed')
ok(findService('figma')!.methods.some((m) => m.via === 'api' && m.header === 'X-Figma-Token'), 'Figma falls back to a personal access token')

// ---- api_request targets: the key can only ever go to the connected API ---------------------------------------
const base = 'https://api.example.com/api/1.0'
ok(apiTarget(base, '/users/me').toString() === 'https://api.example.com/api/1.0/users/me', 'path joins under the base path')
ok(apiTarget('https://api.example.com/', '/v1/me').toString() === 'https://api.example.com/v1/me', 'base with trailing slash')
ok(apiTarget(base, '/tasks', { limit: 5, tag: ['a', 'b'], skip: undefined }).search === '?limit=5&tag=a&tag=b', 'query values, arrays repeated, undefined dropped')
ok(apiTarget(base, '/tasks?done=1', { limit: 5 }).search === '?done=1&limit=5', 'query in the path is kept')
ok(throws(() => apiTarget(base, 'https://evil.example/x')), 'absolute URL refused')
ok(throws(() => apiTarget(base, '//evil.example/x')), 'protocol-relative URL refused')
ok(throws(() => apiTarget(base, '/../../admin')), 'path traversal out of the base path refused')
ok(throws(() => apiTarget(base, '/%2e%2e/%2e%2e/admin')), 'encoded traversal refused')
ok(throws(() => apiTarget(base, 'users/me')) && throws(() => apiTarget(base, undefined)), 'path must start with /')
ok(apiTarget(base, '/x@evil.example/y').host === 'api.example.com', '@ in a path does not change the host')
ok(apiTarget(base, '/\\evil.example/y').host === 'api.example.com', 'backslash does not change the host')
ok(apiTarget(base, '/a#frag').hash === '', 'fragment dropped')
ok(apiAccount('{"email":"a@b.c"}') === 'a@b.c' && apiAccount('{"user":{"username":"dana"}}') === 'dana' && apiAccount('{"data":{"name":"Dana"}}') === 'Dana', 'account read from who-am-I answers')
ok(apiAccount('<html>') === undefined && apiAccount('{"id":1}') === undefined, 'no account when there is none')

// ---- ask_user ---------------------------------------------------------------------------------------------
const questions = parseQuestions([
  { question: ' What do you do? ', header: 'Role', options: [{ label: 'Design', description: 'UI, brand' }, 'Engineering', { label: '' }, { nope: 1 }], multiSelect: true },
  { question: 'Company?', placeholder: 'e.g. Northwind', multiSelect: true },
  { question: 'Which tools?', options: ['Figma', 'Linear', 'Notion', 'Slack', 'Vercel', 'Stripe', 'Sentry', 'Jira'] }
])
ok(questions[0].question === 'What do you do?' && questions[0].header === 'Role' && questions[0].options.length === 2 && questions[0].options[1].label === 'Engineering' && questions[0].multiSelect, 'options: objects or plain strings, blanks dropped')
ok(questions[1].options.length === 0 && questions[1].multiSelect === false && questions[1].placeholder === 'e.g. Northwind', 'open question: no options, multiSelect ignored, placeholder kept')
ok(questions[2].options.length === 8, 'up to eight options')
ok(throws(() => parseQuestions([])) && throws(() => parseQuestions(undefined)) && throws(() => parseQuestions([{ question: '  ' }])), 'nothing to ask is an error')
ok(throws(() => parseQuestions([1, 2, 3, 4, 5].map((n) => ({ question: `Q${n}?` })))), 'more than four questions is an error')
ok(throws(() => parseQuestions([{ question: 'One?', options: ['only'] }])), 'a single option is an error (two or more, or none)')
ok(throws(() => parseQuestions([{ question: 'Nine?', options: 'abcdefghi'.split('') }])), 'more than eight options is an error')
ok(throws(() => parseQuestions([{ question: 'Dup?', options: ['a', 'a'] }])), 'duplicate options are an error')
ok(askTitle({ title: ' Your work ' }) === 'Your work' && askTitle({}) === undefined, 'title trimmed, optional')
const result = askResult(questions, ['Design, Engineering, and a bit\nof sales', ' Northwind '])
ok(result === 'Q: What do you do?\nA: Design, Engineering, and a bit of sales\n\nQ: Company?\nA: Northwind\n\nQ: Which tools?\nA: (no answer)', 'answers: one line each, unanswered marked')
ok(answersIn(result).join('|') === 'Design, Engineering, and a bit of sales|Northwind|(no answer)', 'the transcript reads the answers back out of the result')

// ---- live: is every endpoint in the catalog still what we think it is? ------------------------------------------
if (process.argv.includes('--live')) {
  const targets = SERVICES.flatMap((s) => s.methods.flatMap((m) => (m.via === 'mcp' && m.auth !== 'token' ? [{ s, url: m.url, key: !!m.key }] : [])))
  await Promise.all(
    targets.map(async ({ s, url, key }) => {
      try {
        const r = await probe(url)
        const way = r.kind === 'oauth' ? (r.server.registrationEndpoint ? 'sign-in' : 'sign-in for registered apps only') : r.kind
        // Usable when Jarvis can sign in, the server is open, or the catalog knows another way.
        const usable = r.kind !== 'oauth' || !!r.server.registrationEndpoint || key || s.methods.length > 1
        ok(usable, `live: ${s.name} ${url} -> ${way}`)
      } catch (err) {
        ok(false, `live: ${s.name} ${url} -> ${(err as Error).message}`)
      }
    })
  )
}

console.log(failed ? `\n${failed} failed` : '\nall passed')
process.exit(failed ? 1 : 0)
