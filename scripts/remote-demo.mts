// Run a throwaway Jarvis Remote host for trying the iPhone app (simulator or device) without touching your real Jarvis:
//   pnpm build && node scripts/remote-demo.mts [port]
// Seeds a few chats, prints a pairing link and keeps serving until Ctrl-C. Runs use your real agent CLIs.
import { spawn, execFileSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { esbuildBin } from './lib/esbuild.mts'

if (!process.versions.electron) {
  const dir = mkdtempSync(join(tmpdir(), 'jarvis-remote-demo-'))
  const root = resolve(import.meta.dirname, '..')
  execFileSync(
    esbuildBin(root),
    [import.meta.filename, '--bundle', '--platform=node', '--format=cjs', '--external:electron', `--outfile=${join(dir, 'main.js')}`, `--alias:@shared=${join(root, 'src/shared')}`, '--log-level=warning'],
    { stdio: 'inherit' }
  )
  copyFileSync(join(root, 'out/main/bridge.js'), join(dir, 'bridge.js'))
  const electron = join(root, 'node_modules/.bin/electron')
  const child = spawn(electron, [join(dir, 'main.js')], { stdio: 'inherit', env: { ...process.env, JARVIS_E2E_DIR: dir, JARVIS_DEMO_PORT: process.argv[2] ?? '7718', JARVIS_ROOT: root } })
  child.on('exit', (code) => process.exit(code ?? 1))
} else {
  void electronMain()
}

async function electronMain() {
  const { app } = await import('electron')
  const dir = process.env.JARVIS_E2E_DIR!
  app.setName('jarvis-remote-demo')
  app.setPath('userData', join(dir, 'userData'))
  app.dock?.hide()
  await app.whenReady()

  const store = await import('../src/main/store')
  const { startBridge } = await import('../src/main/mcp/server')
  const runner = await import('../src/main/runner')
  const remote = await import('../src/main/remote')
  const devices = await import('../src/main/remote/devices')
  const { uid } = await import('../src/shared/chat')

  const root = process.env.JARVIS_ROOT!
  await store.saveSettings({ ...store.DEFAULT_SETTINGS, useMemory: false, learnEngine: 'off', browserTool: false, t3Tools: false, defaultCwd: root })
  const now = Date.now()
  const chat = (title: string, ago: number, messages: any[]) =>
    store.saveConversation({ id: uid(), title, provider: 'claude', modeId: 'general', cwd: root, autonomy: 'edit', sessions: {}, messages, updatedAt: now - ago })
  await chat('Why does the relay drop deliveries?', 3 * 60_000, [
    { id: uid(), role: 'user', parts: [{ type: 'text', text: 'Why does the relay drop deliveries after a restart?' }], createdAt: now - 4 * 60_000 },
    {
      id: uid(),
      role: 'assistant',
      provider: 'claude',
      createdAt: now - 3 * 60_000,
      parts: [
        { type: 'text', text: 'Let me look at how the queue is persisted.' },
        { type: 'tool', id: 't1', name: 'Grep', input: JSON.stringify({ pattern: 'persist\\(', path: 'relay/server.ts' }), output: 'relay/server.ts:88: function persist(which)', done: true },
        { type: 'tool', id: 't2', name: 'Read', input: JSON.stringify({ file_path: 'relay/server.ts' }), output: '…', done: true },
        {
          type: 'text',
          text: "It doesn't drop them. Deliveries are written to `queue.json` **before** the relay answers `202`, and replayed when Jarvis reconnects.\n\nWhat you saw:\n\n1. The relay restarted while the Mac slept\n2. Jarvis reconnected and got the queue\n3. Deliveries older than `maxDeliveryAgeMinutes` were skipped on purpose\n\n```ts\nif (Date.now() - d.receivedAt > maxAge) return skip('too old')\n```\n\nRaise the limit on the automation if you want late ones to run."
        }
      ]
    }
  ])
  await chat('Morning brief', 2 * 3600_000, [
    { id: uid(), role: 'user', parts: [{ type: 'text', text: 'What happened overnight?' }], createdAt: now - 2 * 3600_000, automation: { id: 'a1', name: 'Morning brief' } },
    { id: uid(), role: 'assistant', provider: 'claude', createdAt: now - 2 * 3600_000, parts: [{ type: 'text', text: '## Overnight\n\n- **2 PRs** merged in jarvis\n- ENG-142 moved to *In Review*\n- No failed automations' }] }
  ])
  await chat('Refactor settings panel', 26 * 3600_000, [
    { id: uid(), role: 'user', parts: [{ type: 'text', text: 'Split the settings panel into one file per tab.' }], createdAt: now - 26 * 3600_000 },
    { id: uid(), role: 'assistant', provider: 'codex', createdAt: now - 26 * 3600_000, parts: [{ type: 'text', text: 'Done: 7 files, no behavior change. Typecheck passes.' }] }
  ])

  await startBridge({ settings: () => store.getSettings(), requestApproval: runner.requestApproval, automationTool: async () => 'n/a' })
  const cfg = await devices.config()
  cfg.port = Number(process.env.JARVIS_DEMO_PORT)
  await remote.startRemote({ conversationsChanged: () => {}, runStart: () => {}, runEnd: () => {}, event: () => {}, status: () => {} })
  const p = await remote.pair()
  writeFileSync(join(dir, 'pairing.txt'), p.link)
  console.log(`\nPairing link (valid 10 min, also in ${join(dir, 'pairing.txt')}):\n${p.link}\n`)
  // Try the approval sheet: `touch <dir>/approve` while a run is working asks the phone to approve a fake command.
  const { existsSync, rmSync } = await import('node:fs')
  setInterval(async () => {
    const f = join(dir, 'approve')
    if (!existsSync(f)) return
    rmSync(f)
    for (const c of await store.loadConversations()) {
      const runId = runner.runIdForConv(c.id)
      if (runId && runner.runAttended(runId)) {
        runner.requestApproval({ requestId: uid(), runId, toolName: 'Bash', input: { command: 'git push origin feat/remote', description: 'Push the branch' } })
        return console.log('asked for approval in', c.title)
      }
    }
    console.log('no attended run to ask in')
  }, 1000)
}
