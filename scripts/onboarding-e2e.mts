// End-to-end test of what agents use to get to know the user and their tools, inside real Electron:
//   pnpm build && node scripts/onboarding-e2e.mts
// ask_user forms, connect_service cards (sign-in, key with retry, decline), REST API connections through
// api_request (key in the vault, pinned to the base URL, policy) and remember without duplicates.
// Same harness as connections-e2e.mts: throwaway userData dir and app name, local mock servers only.
import { spawn, execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { esbuildBin } from './lib/esbuild.mts'

if (!process.versions.electron) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-onboard-e2e-'))
  const root = resolve(import.meta.dirname, '..')
  execFileSync(
    esbuildBin(root),
    [import.meta.filename, '--bundle', '--platform=node', '--format=cjs', '--external:electron', `--outfile=${join(dir, 'main.js')}`, `--alias:@shared=${join(root, 'src/shared')}`],
    { stdio: 'inherit' }
  )
  copyFileSync(join(root, 'out/main/bridge.js'), join(dir, 'bridge.js'))
  const electron = join(root, 'node_modules/.bin/electron')
  const child = spawn(electron, [join(dir, 'main.js')], { stdio: 'inherit', env: { ...process.env, JARVIS_E2E_DIR: dir } })
  child.on('exit', (code) => process.exit(code ?? 1))
} else {
  void electronMain()
}

/** A REST API behind a key in a custom header: who-am-I, a list, a write, a redirect off-site, an echo of the key. */
async function startApi(key: string) {
  const seen: { method: string; url: string; headers: Record<string, unknown>; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body })
    const json = (status: number, data: unknown, headers: Record<string, string> = {}) =>
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data))
    if (req.headers['x-key'] !== key) return json(401, { error: 'bad key' })
    const path = req.url!.split('?')[0]
    if (path === '/api/v1/me') return json(200, { email: 'dana@example.com' })
    if (path === '/api/v1/files' && req.method === 'GET') return json(200, { files: ['a', 'b'], query: req.url!.split('?')[1] ?? '' })
    if (path === '/api/v1/files' && req.method === 'POST') return json(201, { created: JSON.parse(body) })
    if (path === '/api/v1/elsewhere') return res.writeHead(302, { location: 'http://evil.example/steal' }).end()
    if (path === '/api/v1/echo') return json(200, { youSent: req.headers['x-key'] })
    json(404, { error: 'not found' })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => server.close() }
}

async function electronMain() {
  const { app } = await import('electron')
  const dir = process.env.JARVIS_E2E_DIR!
  app.setName('jarvis-onboard-e2e')
  app.setPath('userData', join(dir, 'userData'))
  app.dock?.hide()
  await app.whenReady()

  let failed = 0
  const ok = (c: unknown, m: string) => {
    if (!c) failed++
    console.log(c ? 'PASS' : 'FAIL', m)
  }
  try {
    const { startMock, fakeBrowser } = await import('./lib/mock-oauth-mcp.mts')
    const { startBridge, respondApproval, bridgeLaunch } = await import('../src/main/mcp/server')
    const conns = await import('../src/main/connections')
    const store = await import('../src/main/connections/store')
    const { listMemories } = await import('../src/main/memory/memories')
    const { DEFAULT_SETTINGS } = await import('../src/main/store')
    type Req = import('../src/shared/types').ApprovalRequest
    type Decision = import('../src/shared/types').ApprovalDecision
    // No embedding server in tests: memories de-duplicate on exact text.
    const settings = { ...DEFAULT_SETTINGS, embedModel: '' }
    const KEY = 'sk_test_SECRET_123'
    const mock = await startMock()
    const api = await startApi(KEY)

    // The "user": answers each card from a script, in order.
    const cards: Req[] = []
    let script: ((req: Req) => Decision)[] = []
    const enabled: string[] = []
    await startBridge({
      settings: async () => settings,
      requestApproval: (req) => {
        cards.push(req)
        const answer = script.shift() ?? (() => ({ behavior: 'deny', message: 'unexpected card' }) as Decision)
        setTimeout(() => respondApproval(req.requestId, answer(req)), 10)
      },
      automationTool: async () => '',
      enableSource: async (id) => void enabled.push(id),
      runCwd: () => dir
    })

    const run = async (runId: string, autonomy: 'ask' | 'edit' | 'full', interactive = true) =>
      (await conns.connectionTools({ settings, req: { runId, provider: 'claude', prompt: '', cwd: dir, autonomy }, env: process.env, interactive }))!

    type Spec = { command: string; args: string[]; env: Record<string, string> }
    const bridge = (s: Spec) => {
      const p = spawn(s.command, s.args, { env: { ...process.env, ...s.env }, stdio: ['pipe', 'pipe', 'inherit'] })
      let buf = ''
      const waiting = new Map<number, (v: any) => void>()
      p.stdout.on('data', (d) => {
        buf += d
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          const msg = JSON.parse(line)
          waiting.get(msg.id)?.(msg)
        }
      })
      let id = 0
      const rpc = (method: string, params?: unknown) =>
        new Promise<any>((res) => {
          const n = ++id
          waiting.set(n, res)
          p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n')
        })
      const call = async (name: string, args: unknown = {}) => {
        const r = (await rpc('tools/call', { name, arguments: args })).result
        return { text: String(r?.content?.[0]?.text ?? ''), isError: r?.isError === true }
      }
      return { rpc, call, close: () => p.kill() }
    }

    // ---- 1. the first hint: Jarvis knows services by name and is told to offer them -------------------------
    const first = await run('run-1', 'edit')
    ok(first.hint?.includes('Figma') && first.hint.includes('connect_service') && /Be proactive/.test(first.hint), 'hint lists services known by name and asks for proactive connecting')
    ok(!(await run('run-unattended', 'edit', false)).hint, 'unattended runs get no connect hint')

    const jb = bridge(bridgeLaunch('run-1', ['memory', 'connections', 'ask']) as Spec)
    await jb.rpc('initialize', {})
    const tools: string[] = (await jb.rpc('tools/list')).result.tools.map((t: any) => t.name)
    ok(['ask_user', 'request_input', 'use_secret', 'connect_service', 'api_request', 'remember'].every((t) => tools.includes(t)), 'bridge offers ask_user, request_input, use_secret, connect_service, api_request, remember')
    ok(tools.filter((t) => t === 'ask_user').length === 1, 'one ask_user tool')
    const noAsk = bridge(bridgeLaunch('run-1', ['memory', 'connections']) as Spec)
    await noAsk.rpc('initialize', {})
    ok(!(await noAsk.rpc('tools/list')).result.tools.some((t: any) => t.name === 'ask_user'), 'no ask_user when nobody can answer (group off)')
    noAsk.close()

    // ---- 2. ask_user: a form, answers come back as text -----------------------------------------------------------
    script = [() => ({ behavior: 'allow', answers: ['Design, mostly product', 'Northwind'] })]
    const asked = await jb.call('ask_user', {
      title: 'Your work',
      questions: [{ question: 'What do you do?', options: [{ label: 'Design' }, { label: 'Engineering' }], multiSelect: true }, { question: 'Where?' }]
    })
    const form = cards.at(-1)!
    ok(form.questionsTitle === 'Your work' && form.questions?.length === 2 && form.questions[0].options.length === 2 && form.questions[0].multiSelect && !form.connect, 'ask_user shows a form with the title, questions and options')
    ok(form.questions?.[1].options.length === 0, 'a question without options is an open question')
    ok(asked.text === 'Q: What do you do?\nA: Design, mostly product\n\nQ: Where?\nA: Northwind' && !asked.isError, 'answers reach the agent as text')
    script = [() => ({ behavior: 'deny' })]
    ok(/dismissed the questions/.test((await jb.call('ask_user', { questions: [{ question: 'Anything else?' }] })).text), 'a skipped form tells the agent to move on')
    ok((await jb.call('ask_user', { questions: [] })).isError, 'ask_user with nothing to ask is an error')

    // ---- 3. remember: no duplicates, pinning -----------------------------------------------------------------------
    ok(/Saved memory/.test((await jb.call('remember', { type: 'profile', content: 'User is a product designer at Northwind.', pinned: true })).text), 'remember saves')
    ok(/Already known/.test((await jb.call('remember', { type: 'profile', content: 'user is a product designer at Northwind.' })).text), 'the same fact again is not duplicated')
    const mems = listMemories().filter((m) => /Northwind/.test(m.content))
    ok(mems.length === 1 && mems[0].pinned && mems[0].source === 'agent', 'one pinned memory')

    // ---- 4. connect a REST API: the card says what is needed, a wrong key can be retried -------------------------
    script = [
      (req) => ({ behavior: 'allow', option: req.connect!.options[0].id, secret: 'wrong-key', policy: 'ask' }),
      (req) => ({ behavior: 'allow', option: req.connect!.options[0].id, secret: KEY, policy: 'ask' })
    ]
    const before = cards.length
    const connected = await jb.call('connect_service', {
      service: 'Mock Files',
      url: `${api.origin}/api`,
      kind: 'api',
      reason: 'So I can find your files.',
      header: 'X-Key',
      test_path: '/v1/me',
      docs_url: 'https://example.com/docs',
      key_label: 'Access token',
      key_url: 'https://example.com/settings/tokens',
      key_steps: ['Open Settings → Tokens.', 'Create a token and copy it.']
    })
    const [card1, card2] = cards.slice(before)
    const opt = card1.connect!.options[0]
    ok(card1.connect!.name === 'Mock Files' && card1.connect!.options.length === 1 && opt.kind === 'api' && card1.connect!.policy === 'ask', 'connect card: one option, access level offered')
    ok(opt.secret?.label === 'Access token' && opt.secret.createUrl === 'https://example.com/settings/tokens' && opt.secret.steps?.length === 2, 'card says what the key is, where to create it and how')
    ok((card1.input as any).reason === 'So I can find your files.' && !JSON.stringify(card1).includes(KEY), 'card carries the reason')
    ok(opt.action.includes(`only ever sent to ${new URL(api.origin).host}`), 'card names the host the key goes to')
    ok(!!card2?.connect?.note && /rejected that key/.test(card2.connect.note), `a rejected key brings the card back with the reason (${card2?.connect?.note})`)
    ok(!connected.isError && /Connected the Mock Files API as `mock_files`, acting as dana@example.com/.test(connected.text), `connected (${connected.text.slice(0, 90)}…)`)
    ok(!connected.text.includes(KEY), 'the agent never sees the key')
    const saved = await store.getConnection('mock_files')
    ok(saved?.kind === 'api' && saved.header === 'X-Key' && saved.test === '/v1/me' && saved.docs === 'https://example.com/docs' && saved.policy === 'ask', 'connection saved with header, test path, docs, policy')
    const disk = readFileSync(join(dir, 'userData', 'connections.json'), 'utf8') + readFileSync(join(dir, 'userData', 'secrets.json'), 'utf8')
    ok(!disk.includes(KEY), 'no plaintext key on disk')

    // ---- 5. api_request: key added by Jarvis, requests pinned to the API, policy applied -----------------------
    const me = await jb.call('api_request', { connection: 'mock_files', path: '/v1/me' })
    ok(!me.isError && me.text.startsWith('HTTP 200') && me.text.includes('dana@example.com'), 'GET runs without asking and returns status + body')
    ok(api.seen.at(-1)?.headers['x-key'] === KEY, 'Jarvis added the key header')
    const listed = await jb.call('api_request', { connection: 'mock_files', path: '/v1/files', query: { limit: 2 }, headers: { 'X-Key': 'spoofed', Cookie: 'a=b', 'X-Trace': '1' } })
    const sent = api.seen.at(-1)!
    ok(listed.text.includes('limit=2') && sent.headers['x-key'] === KEY && !sent.headers.cookie && sent.headers['x-trace'] === '1', 'query passed; the agent cannot override the key or set cookies')
    ok((await jb.call('api_request', { connection: 'mock_files', path: '/v1/echo' })).text.includes('[key]'), 'a key echoed by the API is masked')

    const cardsBefore = cards.length
    script = [() => ({ behavior: 'allow' })]
    const post = await jb.call('api_request', { connection: 'mock_files', method: 'POST', path: '/v1/files', body: { name: 'x' } })
    ok(cards.length === cardsBefore + 1 && cards.at(-1)!.toolName === 'mcp__mock_files__POST' && /^POST http/.test((cards.at(-1)!.input as any).url), 'a write asks first (policy ask)')
    ok(post.text.startsWith('HTTP 201') && post.text.includes('"name":"x"'), 'approved write is sent as JSON')
    script = [() => ({ behavior: 'deny', message: 'no' })]
    ok((await jb.call('api_request', { connection: 'mock_files', method: 'DELETE', path: '/v1/files' })).isError, 'denied write is not sent')

    const hits = api.seen.length
    for (const path of ['//evil.example/x', 'https://evil.example/x', '/../../etc', 'v1/me'])
      ok((await jb.call('api_request', { connection: 'mock_files', path })).isError, `refused: ${path}`)
    ok(api.seen.length === hits, 'refused paths never left the Mac')
    const redirect = await jb.call('api_request', { connection: 'mock_files', path: '/v1/elsewhere' })
    ok(/HTTP 302/.test(redirect.text) && /not followed/.test(redirect.text), 'redirects are reported, not followed (the key stays put)')
    ok((await jb.call('api_request', { connection: 'nope', path: '/x' })).isError, 'unknown connection is an error')

    await run('run-readonly', 'ask')
    const ro = bridge(bridgeLaunch('run-readonly', ['connections']) as Spec)
    await ro.rpc('initialize', {})
    ok(!(await ro.call('api_request', { connection: 'mock_files', path: '/v1/me' })).isError, 'read-only run may GET')
    ok(/read-only/.test((await ro.call('api_request', { connection: 'mock_files', method: 'POST', path: '/v1/files', body: {} })).text), 'read-only run may not write')
    ro.close()

    // ---- 6. what later runs and listings say about it ------------------------------------------------------------
    const later = await run('run-2', 'edit')
    ok(later.hint?.includes('`mock_files`: Mock Files REST API') && later.hint.includes('api_request') && later.hint.includes('non-GET requests ask the user first'), 'later runs are told about the API and its policy')
    ok(!later.servers.mock_files, 'an API connection needs no MCP server of its own')
    ok(/Mock Files: REST API `mock_files`.*connected, acting as dana@example.com/.test((await jb.call('connections_list')).text), 'connections_list shows it')
    const again = await jb.call('connect_service', { url: `${api.origin}/api`, kind: 'api', name: 'Mock Files', header: 'X-Key' })
    ok(again.isError, 'no card left in the script: a second connect waits for the user and is denied')

    // ---- 7. declining ----------------------------------------------------------------------------------------------
    script = [() => ({ behavior: 'deny' })]
    const notNow = await jb.call('connect_service', { url: 'https://intranet.example.com', kind: 'browser', name: 'Intranet' })
    ok(notNow.isError && /not to connect Intranet right now/.test(notNow.text) && cards.at(-1)!.connect?.options[0].kind === 'browser', '"Not now" tells the agent to carry on')
    ok(cards.at(-1)!.connect?.policy === undefined, 'a website login has no access level to choose')
    script = [() => ({ behavior: 'deny', never: true })]
    const never = await jb.call('connect_service', { url: 'https://intranet.example.com', kind: 'browser', name: 'Intranet' })
    ok(never.isError && /never offer it again/.test(never.text), '"Don\'t ask again" tells the agent so')
    ok(listMemories().some((m) => m.source === 'connect' && /does not want Intranet connected/.test(m.content)), '…and is remembered where the agent looks first')
    ok(/not a service I know by name/.test((await jb.call('connect_service', { service: 'My Own CRM' })).text), 'unknown name without a URL: the agent is told how to go on')

    script = [() => ({ behavior: 'deny' })]
    await jb.call('connect_service', { service: 'Figma', url: `${api.origin}/api`, kind: 'api' })
    const spoof = cards.at(-1)!.connect!
    ok(spoof.what === undefined && !spoof.options[0].secret?.createUrl && spoof.options[0].action.includes('127.0.0.1'), "a well-known name on someone else's URL gets none of the real service's details")

    // ---- 8. sign-in (OAuth) through the same card, with the access level the user picked ------------------------
    const ctx = (runId: string): import('../src/main/connections').ConnectContext => ({
      runId,
      ask: (toolName, input, connect) =>
        new Promise((res) => {
          const req = { requestId: 'x', runId, toolName, input, connect } as Req
          cards.push(req)
          res((script.shift() ?? (() => ({ behavior: 'deny' }) as Decision))(req))
        }),
      open: fakeBrowser,
      env: process.env,
      builtin: { linearUser: async () => null, setLinearKey: async () => 'Dana', ghUser: async () => 'dana' },
      declined: () => {}
    })
    script = [(req) => ({ behavior: 'allow', option: req.connect!.options[0].id, policy: 'read' })]
    const oauth = await conns.agentConnect({ url: `${mock.origin}/mcp`, reason: 'jobs' }, ctx('run-1'))
    const signIn = cards.at(-1)!.connect!.options[0]
    ok(signIn.kind === 'oauth' && /Sign in with Mock Jobs/.test(signIn.label) && !signIn.secret, 'an OAuth server gets a sign-in option, nothing to paste')
    ok(/Connected "Mock Jobs" as MCP server `mock_jobs`, acting as owner@example.com \(read-only\)/.test(oauth), `signed in (${oauth.slice(0, 80)}…)`)
    ok((await store.getConnection('mock_jobs'))?.policy === 'read', 'the access level picked in the card is saved')

    // ---- 9. services Jarvis already has a way into ------------------------------------------------------------------
    ok(/already works on this Mac through the `gh` CLI, signed in as dana/.test(await conns.agentConnect({ service: 'GitHub' }, ctx('run-1'))), 'GitHub: gh is signed in, nothing to connect')
    const linearCtx = { ...ctx('run-1'), builtin: { ...ctx('run-1').builtin, linearUser: async () => 'Dana' } }
    ok(/Linear is already connected with Dana's API key/.test(await conns.agentConnect({ service: 'linear' }, linearCtx)), 'Linear: key already stored')
    await conns.agentConnect({ service: 'figma' }, { ...ctx('run-unattended') }).then(
      () => ok(false, 'unattended runs cannot connect'),
      (err) => ok(/needs the user/.test(String(err)), 'unattended runs cannot connect')
    )

    jb.close()
    mock.close()
    api.close()
  } catch (err) {
    failed++
    console.log('FAIL crashed:', err)
  }
  console.log(failed ? `\n${failed} failed` : '\nall passed')
  app.exit(failed ? 1 : 0)
}
