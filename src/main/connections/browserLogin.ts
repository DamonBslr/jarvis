import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { browserExecutable, browserProfileDir } from '../tools/browser'

/**
 * "Log in together": opens a site in Jarvis's own browser profile (the one agents' `browser` tool uses),
 * as a normal Chrome window, so the user signs in once and every later agent run is logged in.
 *
 * Shares the profile lease with the browser launcher (src/main/tools/browser/launcher.ts): the lease file
 * holds this Chrome's pid while it is open, so a run that starts browsing meanwhile gets a throwaway copy of the
 * profile instead of fighting over Chrome's profile lock. When the window closes the lease goes away.
 *
 * Runs only hold the lease while their Chrome is open (from their first browser call until browser_close or the
 * end of the run). When one does, the login waits and the window opens as soon as the profile is free.
 */

let open: ChildProcess | null = null
let queued: { urls: string[]; env: NodeJS.ProcessEnv; since: number; timer: NodeJS.Timeout } | null = null

const POLL_MS = 1500
const GIVE_UP_MS = 30 * 60 * 1000

const alive = (pid: number) => {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readPid(file: string): number {
  try {
    return parseInt(readFileSync(file, 'utf8'), 10) || 0
  } catch {
    return 0
  }
}

/** Pid of the Chrome holding the profile, from its SingletonLock symlink ("<host>-<pid>"), or 0. */
function chromePid(profile: string): number {
  try {
    const target = readlinkSync(join(profile, 'SingletonLock'))
    const pid = parseInt(target.slice(target.lastIndexOf('-') + 1), 10)
    return alive(pid) ? pid : 0
  } catch {
    return 0
  }
}

const ourPid = () => (open && !open.killed && open.exitCode === null ? open.pid : undefined)

/** Something other than our own login window has the profile: an agent run's Chrome (or its lease). */
function busy(profile: string): boolean {
  const ours = ourPid()
  const holder = readPid(profile + '.lease')
  if (holder && holder !== ours && alive(holder)) return true
  const chrome = chromePid(profile)
  return !!chrome && chrome !== ours
}

/**
 * Opens `url` in the Jarvis browser, or, while an agent run is using it, queues it and opens it as soon as the
 * run lets go. Returns which of the two happened.
 */
export function openBrowserLogin(url: string, env: NodeJS.ProcessEnv): 'opened' | 'queued' {
  const u = new URL(url)
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Only http(s) sites can be opened')
  const exe = browserExecutable(env)
  if (!exe) throw new Error("Jarvis's browser needs Google Chrome (or Edge) installed")

  if (queued || busy(browserProfileDir())) {
    queue(u.toString(), env)
    return 'queued'
  }
  launch(exe, u.toString())
  return 'opened'
}

function queue(url: string, env: NodeJS.ProcessEnv) {
  if (queued) {
    if (!queued.urls.includes(url)) queued.urls.push(url)
    queued.env = env
    return
  }
  const timer = setInterval(() => {
    const q = queued
    if (!q) return
    if (Date.now() - q.since > GIVE_UP_MS) {
      clearInterval(q.timer)
      queued = null
      return
    }
    if (busy(browserProfileDir())) return
    clearInterval(q.timer)
    queued = null
    const exe = browserExecutable(q.env)
    if (!exe) return
    try {
      for (const u of q.urls) launch(exe, u)
    } catch (e) {
      console.error('[browser-login]', e)
    }
  }, POLL_MS)
  timer.unref()
  queued = { urls: [url], env, since: Date.now(), timer }
}

function launch(exe: string, url: string) {
  const profile = browserProfileDir()
  const leaseFile = profile + '.lease'
  const ours = ourPid()

  mkdirSync(dirname(leaseFile), { recursive: true })
  if (!ours) {
    // Take the lease before Chrome starts so a run calling its first browser tool right now backs off to a copy.
    // A lease left by a dead holder is cleared the same way the launcher does it.
    try {
      writeFileSync(leaseFile, String(process.pid), { flag: 'wx' })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      if (alive(readPid(leaseFile))) throw new Error('An agent run started using the Jarvis browser just now. Try again in a moment.')
      const tmp = `${leaseFile}.stale-${process.pid}`
      try {
        renameSync(leaseFile, tmp)
        rmSync(tmp, { force: true })
      } catch {
        /* someone else cleared it */
      }
      writeFileSync(leaseFile, String(process.pid), { flag: 'wx' })
    }
  }

  // With our window already open, Chrome hands the URL to it and the new process exits right away.
  const child = spawn(exe, [`--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', url], {
    detached: true,
    stdio: 'ignore'
  })
  child.unref()
  if (ours) return
  if (!child.pid) {
    rmSync(leaseFile, { force: true })
    throw new Error('Could not start the browser')
  }
  open = child
  writeFileSync(leaseFile, String(child.pid))
  child.once('exit', () => {
    if (readPid(leaseFile) === child.pid) rmSync(leaseFile, { force: true })
    if (open === child) open = null
  })
}
