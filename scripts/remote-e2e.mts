// End-to-end test of Jarvis Remote inside real Electron, with a local relay and real Claude Code (haiku, tiny prompts):
//   pnpm build && node scripts/remote-e2e.mts
// Throwaway userData. Plays the iPhone app in Node: pairs with the QR link, talks over the direct server and
// over the relay, sends a message, follows the stream, answers an approval, and gets locked out after revoke.
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { copyFileSync, mkdtempSync } from 'node:fs'
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { esbuildBin } from './lib/esbuild.mts'

if (!process.versions.electron) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-remote-e2e-'))
  const root = resolve(import.meta.dirname, '..')
  execFileSync(
    esbuildBin(root),
    [import.meta.filename, '--bundle', '--platform=node', '--format=cjs', '--external:electron', `--outfile=${join(dir, 'main.js')}`, `--alias:@shared=${join(root, 'src/shared')}`, '--log-level=warning'],
    { stdio: 'inherit' }
  )
  copyFileSync(join(root, 'out/main/bridge.js'), join(dir, 'bridge.js'))
  const electron = join(root, 'node_modules/.bin/electron')
  const child = spawn(electron, [join(dir, 'main.js')], { stdio: 'inherit', env: { ...process.env, JARVIS_E2E_DIR: dir, JARVIS_ROOT: root } })
  child.on('exit', (code) => process.exit(code ?? 1))
} else {
  void electronMain()
}

// ---- the phone, in Node -----------------------------------------------------------------------

interface Pairing {
  deviceId: string
  key: Buffer
  addresses: string[]
  relay?: string
}

function parseLink(link: string): Pairing {
  const u = new URL(link)
  const q = u.searchParams
  return { deviceId: q.get('d')!, key: Buffer.from(q.get('k')!, 'base64url'), addresses: (q.get('a') ?? '').split(',').filter(Boolean), relay: q.get('r') ?? undefined }
}

const token = (p: Pairing) => createHmac('sha256', p.key).update('jarvis-remote-token').digest('base64url')

function seal(p: Pairing, obj: unknown) {
  const nonce = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', p.key, nonce)
  c.setAAD(Buffer.from(`${p.deviceId}:p2m`))
  const body = Buffer.concat([c.update(JSON.stringify(obj)), c.final()])
  return Buffer.concat([nonce, body, c.getAuthTag()]).toString('base64')
}

function unseal(p: Pairing, env: string) {
  const raw = Buffer.from(env, 'base64')
  const d = createDecipheriv('aes-256-gcm', p.key, raw.subarray(0, 12))
  d.setAAD(Buffer.from(`${p.deviceId}:m2p`))
  d.setAuthTag(raw.subarray(raw.length - 16))
  return JSON.parse(Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString('utf8'))
}

class Phone {
  events: any[] = []
  private waiters = new Map<string, (m: any) => void>()
  private abort = new AbortController()
  p: Pairing
  base: string
  constructor(p: Pairing, base: string) {
    this.p = p
    this.base = base
  }

  async open(): Promise<number> {
    const res = await fetch(`${this.base}/remote/${this.p.deviceId}/events`, {
      headers: { authorization: `Bearer ${token(this.p)}`, accept: 'text/event-stream' },
      signal: this.abort.signal
    })
    if (res.status !== 200) return res.status
    void (async () => {
      const dec = new TextDecoder()
      let buf = ''
      try {
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          buf += dec.decode(chunk, { stream: true })
          let i: number
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i)
            buf = buf.slice(i + 1)
            if (!line.startsWith('data: ')) continue
            const msg = unseal(this.p, line.slice(6))
            if (msg.t === 'res') this.waiters.get(msg.id)?.(msg)
            else this.events.push(msg)
          }
        }
      } catch {
        /* closed */
      }
    })()
    return 200
  }

  close() {
    this.abort.abort()
  }

  async call(method: string, params?: unknown, ts = Date.now()): Promise<any> {
    const id = randomBytes(8).toString('hex')
    const got = new Promise<any>((resolve, reject) => {
      this.waiters.set(id, resolve)
      setTimeout(() => reject(new Error(`${method} timed out`)), 30_000)
    })
    const res = await fetch(`${this.base}/remote/${this.p.deviceId}/send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token(this.p)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ data: seal(this.p, { t: 'req', id, ts, method, params }) })
    })
    if (!res.ok) throw new Error(`send ${method}: HTTP ${res.status}`)
    const msg = await got
    if (!msg.ok) throw new Error(msg.error)
    return msg.result
  }

  async waitFor(pred: (e: any) => boolean, ms = 90_000): Promise<any> {
    const until = Date.now() + ms
    while (Date.now() < until) {
      const e = this.events.find(pred)
      if (e) return e
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error('event never came')
  }
}

// ---- inside Electron ------------------------------------------------------------------------------

async function electronMain() {
  const { app } = await import('electron')
  const dir = process.env.JARVIS_E2E_DIR!
  app.setName('jarvis-remote-e2e')
  app.setPath('userData', join(dir, 'userData'))
  app.dock?.hide()
  await app.whenReady()

  let failed = 0
  const ok = (c: unknown, m: string) => {
    if (!c) failed++
    console.log(c ? 'PASS' : 'FAIL', m)
  }
  let relayProc: ChildProcess | null = null
  try {
    // A local relay (same code as the deployed one).
    const relayPort = 18000 + Math.floor(Math.random() * 1000)
    const relaySecret = randomBytes(32).toString('base64url')
    relayProc = spawn('node', ['--disable-warning=ExperimentalWarning', join(process.env.JARVIS_ROOT!, 'relay/server.ts')], {
      env: { ...process.env, PORT: String(relayPort), HOST: '127.0.0.1', RELAY_SECRET: relaySecret, DATA_DIR: join(dir, 'relay'), ELECTRON_RUN_AS_NODE: '' },
      stdio: ['ignore', 'pipe', 'inherit']
    })
    await new Promise<void>((r) => relayProc!.stdout!.on('data', (d) => String(d).includes('listening') && r()))
    const relayUrl = `http://localhost:${relayPort}`

    const store = await import('../src/main/store')
    const secrets = await import('../src/main/secrets')
    const { startBridge } = await import('../src/main/mcp/server')
    const runner = await import('../src/main/runner')
    const remote = await import('../src/main/remote')
    const devices = await import('../src/main/remote/devices')

    await store.saveSettings({ ...store.DEFAULT_SETTINGS, useMemory: false, learnEngine: 'off', browserTool: false, t3Tools: false, webhookRelayUrl: relayUrl, defaultCwd: dir })
    await secrets.setSecret('webhook-relay', relaySecret)
    await startBridge({
      settings: () => store.getSettings(),
      requestApproval: runner.requestApproval,
      automationTool: async () => 'n/a'
    })
    // A different port than a running Jarvis would use.
    const cfg = await devices.config()
    cfg.port = 17000 + Math.floor(Math.random() * 1000)
    const windowStarts: string[] = []
    await remote.startRemote({
      conversationsChanged: () => {},
      runStart: (ev) => windowStarts.push(ev.runId),
      runEnd: () => {},
      event: () => {},
      status: () => {}
    })

    const pairing = await remote.pair()
    ok(pairing.link.startsWith('jarvis://pair?'), 'pairing link made')
    const p = parseLink(pairing.link)
    ok(p.key.length === 32 && p.relay === relayUrl, 'link carries key and relay')
    await new Promise((r) => setTimeout(r, 800))
    let st = await remote.remoteStatus()
    ok(st.enabled && st.listening, `local server listening (${st.error ?? 'ok'})`)
    ok(st.relay.state === 'connected', `relay connected (${st.relay.error ?? st.relay.state})`)
    ok(st.devices.length === 1 && !st.devices[0].paired, 'device waiting for pairing')

    const local = `http://127.0.0.1:${cfg.port}`
    const ping = await (await fetch(`${local}/remote/ping`)).json()
    ok(ping.jarvis === true, 'ping answers')

    // Wrong token: rejected before anything is read.
    const bad = await fetch(`${local}/remote/${p.deviceId}/events`, { headers: { authorization: 'Bearer nope' } })
    ok(bad.status === 401, 'wrong token is 401')

    // ---- direct ----
    const phone = new Phone(p, local)
    ok((await phone.open()) === 200, 'direct stream opens')
    const hello = await phone.call('hello', { deviceName: 'Test iPhone' })
    ok(hello.protocol === 1 && Array.isArray(hello.providers) && hello.places.length > 0, 'hello')
    st = await remote.remoteStatus()
    ok(st.devices[0].paired && st.devices[0].name === 'Test iPhone' && st.devices[0].online === 'direct', 'paired and online (direct)')

    // Replay of the same request id is ignored; a stale timestamp is refused.
    await phone.call('conversations.list', undefined, Date.now() - 10 * 60_000).then(
      () => ok(false, 'stale request refused'),
      (e) => ok(/clock/.test(String(e)), 'stale request refused')
    )

    const claude = hello.providers.find((x: any) => x.id === 'claude')
    if (!claude?.available) {
      console.log('SKIP run tests: Claude Code not available')
    } else {
      const sent = await phone.call('send', { text: 'Reply with exactly: pong', create: { cwd: dir, provider: 'claude', autonomy: 'ask', model: 'haiku' } })
      ok(sent.convId && sent.runId && sent.userMsg.parts[0].text.includes('pong'), 'send starts a run')
      ok(windowStarts.includes(sent.runId), 'Jarvis windows are told about the phone run')
      const start = await phone.waitFor((e) => e.e === 'run.start' && e.runId === sent.runId)
      ok(start.origin === 'phone', 'run.start from phone')
      // While it runs: someone asks for approval, phone answers it.
      const snap = await phone.call('conversations.get', { id: sent.convId })
      ok(snap.conv.messages.length === 2, 'snapshot has the new turn')
      const opened = new Promise<string>((r) => runner.onApprovals({ opened: () => {}, closed: r }))
      await new Promise((r) => setTimeout(r, 1500))
      if (runner.runAttended(sent.runId)) {
        runner.requestApproval({ requestId: 'req-e2e', runId: sent.runId, toolName: 'Bash', input: { command: 'echo hi' } })
        const ap = await phone.waitFor((e) => e.e === 'approval' && e.req.requestId === 'req-e2e', 5000)
        ok(ap.convId === sent.convId && ap.origin === 'phone', 'approval reaches the phone')
        const pend = await phone.call('approvals.pending')
        ok(pend.some((a: any) => a.req.requestId === 'req-e2e'), 'approvals.pending lists it')
        await phone.call('approval.respond', { requestId: 'req-e2e', decision: { behavior: 'allow' } })
        ok((await opened) === 'req-e2e', 'answer closes it')
        await phone.waitFor((e) => e.e === 'approval.closed' && e.requestId === 'req-e2e', 5000)
        ok(true, 'approval.closed reaches the phone')
        await phone.call('approval.respond', { requestId: 'req-e2e', decision: { behavior: 'allow' } }).then(
          () => ok(false, 'second answer refused'),
          () => ok(true, 'second answer refused')
        )
      } else ok(false, 'run attended by the phone')

      await phone.waitFor((e) => e.e === 'run.end' && e.runId === sent.runId)
      const evs = phone.events.filter((e) => e.e === 'run.event' && e.runId === sent.runId)
      ok(evs.length > 0 && evs.every((e, i) => i === 0 || e.seq > evs[i - 1].seq), `stream in order (${evs.length} events)`)
      const text = evs.filter((e) => e.ev.kind === 'text').map((e) => e.ev.delta).join('')
      ok(/pong/i.test(text), `answer streamed: ${JSON.stringify(text.slice(0, 40))}`)
      const after = await phone.call('conversations.get', { id: sent.convId })
      const asst = after.conv.messages.find((m: any) => m.id === sent.msgId)
      ok(!after.live && asst?.parts.some((x: any) => x.type === 'text' && /pong/i.test(x.text)), 'saved answer in snapshot')
      const list = await phone.call('conversations.list')
      ok(list.some((c: any) => c.id === sent.convId && !c.busy), 'chat listed, not busy')
      await phone.call('send', { convId: sent.convId, text: 'x' }).then(
        async (r) => {
          await phone.waitFor((e) => e.e === 'run.end' && e.runId === r.runId)
          ok(true, 'second turn in same chat')
        },
        (e) => ok(false, `second turn: ${e}`)
      )
      await phone.call('conversations.update', { id: sent.convId, title: 'Renamed', autonomy: 'edit' })
      ok((await store.loadConversation(sent.convId))?.title === 'Renamed', 'rename from phone')
      await phone.call('conversations.delete', { id: sent.convId })
      ok(!(await store.loadConversation(sent.convId)), 'delete from phone')
    }

    // ---- relay ----
    phone.close()
    await new Promise((r) => setTimeout(r, 300))
    const viaRelay = new Phone(p, relayUrl)
    ok((await viaRelay.open()) === 200, 'relay stream opens')
    await new Promise((r) => setTimeout(r, 500))
    st = await remote.remoteStatus()
    ok(st.devices[0].online === 'relay', 'online via relay')
    const h2 = await viaRelay.call('hello', {})
    ok(h2.protocol === 1, 'hello via relay')
    const many = await Promise.all(Array.from({ length: 10 }, () => viaRelay.call('conversations.list')))
    ok(many.every(Array.isArray), '10 parallel requests via relay')
    const relayBad = await fetch(`${relayUrl}/remote/${p.deviceId}/events`, { headers: { authorization: 'Bearer nope' } })
    ok(relayBad.status === 401, 'relay rejects a wrong token')

    // ---- revoke ----
    await remote.revokeDevice(p.deviceId)
    await new Promise((r) => setTimeout(r, 300))
    const gone = await fetch(`${local}/remote/${p.deviceId}/events`, { headers: { authorization: `Bearer ${token(p)}` } })
    ok(gone.status === 401, 'revoked phone locked out (direct)')
    const goneRelay = await fetch(`${relayUrl}/remote/${p.deviceId}/send`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token(p)}`, 'content-type': 'application/json' },
      body: '{}'
    })
    ok(goneRelay.status === 401, 'revoked phone locked out (relay)')
    viaRelay.close()
  } catch (err) {
    failed++
    console.log('FAIL', err)
  } finally {
    relayProc?.kill()
    console.log(failed ? `${failed} failed` : 'all passed')
    app.exit(failed ? 1 : 0)
  }
}
