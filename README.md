# Jarvis

Local desktop agent. Electron + React shell that drives the AI CLIs you already pay for:

| Engine | How | Auth |
|---|---|---|
| Claude Code | `claude -p --output-format stream-json` | your Pro/Max login (API key hidden by default) |
| Codex | `codex exec --json` | your ChatGPT login / `~/.codex/config.toml` |
| Ollama | HTTP `localhost:11434/api/chat` | local, offline |

## Requirements

- **macOS on Apple Silicon.** The app is built for arm64 only and uses the macOS keychain, `say` and Metal.
- **At least one engine:**
  - [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`), logged in with `claude` once. Jarvis drops `ANTHROPIC_API_KEY` from the child's environment by default so runs use your subscription.
  - [Codex CLI](https://github.com/openai/codex) (`codex`), logged in with `codex login`.
  - [Ollama](https://ollama.com) for local models: `ollama pull gemma3` (chat) and `ollama pull embeddinggemma` (memory search; optional).
- **Optional, per feature:**
  - `gh` (`gh auth login`) for the Git workbench, PR status and GitHub activity.
  - A Linear personal API key for the Linear workbench and automations.
  - `uv` for the natural voices (Kokoro, Piper), plus Xcode command line tools and `cmake` or `uv` to build whisper.cpp. `brew install whisper-cpp` works too.

Jarvis reads your login shell's `PATH`, so anything you can run in Terminal is found.

## Install

**Prebuilt:** download the latest `Jarvis-<version>-arm64.dmg` from [Releases](https://github.com/DamonBslr/jarvis/releases), drag Jarvis to Applications and open it. Installed copies update themselves from this repo's releases.

**From source** (Node 22+, pnpm 10):

```bash
git clone https://github.com/DamonBslr/jarvis.git
cd jarvis
pnpm install
pnpm dev        # dev with hot reload
pnpm build && pnpm start
pnpm dist       # Jarvis.app + dmg + zip in dist/ (signed if you have a signing identity)
```

**First launch** opens one setup screen: your name and which sources Jarvis may read (all off until you allow them). Then Jarvis takes over: it interviews you in a chat, remembers the answers and connects the tools you mention. Grant microphone access when you first use voice. Everything after that lives in Settings.

All data stays on your Mac in `~/Library/Application Support/jarvis` (chats, memory DB, settings, encrypted secrets). Only your prompts go to the engine you pick.

### Running your own fork

If you publish your own builds, change these so updates and sign-ins point at your fork:

- `electron-builder.yml`: `appId`, `copyright`, and `publish.owner` / `publish.repo` (the auto-update feed).
- `package.json`: `author`.
- `src/main/connections/oauth.ts`: `CLIENT_URI`, the homepage Jarvis shows when it registers with OAuth servers.

Then see [Packaging + auto-update](#packaging--auto-update) for signing and releases.

Shortcuts (change in Settings → Shortcuts):

| Keys | What |
|---|---|
| `⌥Space` | quick bar — floating Spotlight-style ask from anywhere |
| `⌥⇧Space` | talk — quick bar opens listening |
| `⌥⇧L` | live conversation — hands-free voice loop in the main window (press again to end) |
| `⌘⇧Space` | main window |
| `⌘N` / `Esc` / `⌘B` / `⌘D` | new chat / stop run / workbench / dictate into the composer |

Jarvis lives in the menu bar (ring icon; dashed while an agent works). Closing the window keeps it running; quit from the menu or `⌘Q`. Settings → App → *Menu bar only* hides the Dock icon.

## Concepts

- **Engine**: which CLI/model answers. Switch per chat; each engine keeps its own session id, so resume works.
- **Mode**: focused persona (instructions + preferred engine). Built-in: `Jarvis`, `Code · Git · Linear`, `Get to know me` (the interview), `Local quick`. See `src/main/modes.ts`.
- **Autonomy**: `Read-only` (Claude plan mode / Codex read-only sandbox), `Edit files` (acceptEdits / workspace-write), `Full access` (bypass / no sandbox).
- **Workspace**: folder the agent runs in (click the folder chip).

## Workbench: Git + Linear (`⌘B`)

Right-hand panel for the active chat's workspace:

- **Git**: branch, ahead/behind, changed files (click for a diff), recent commits, the current PR with checks and review state (`gh`). One-click asks to the agent: **Commit · Open PR/Push · Sync · Review**.
- **Linear**: your open assigned issues, sorted by state and priority. Clicking **Work on it →**:
  1. opens a new chat in `Code · Git · Linear` mode, running Claude Code with **Edit files** autonomy, in the repo set for that team (the first use remembers the current workspace for the team);
  2. moves the ticket to *In Progress*;
  3. sends a starter prompt: read the issue, branch with Linear's `branchName`, plan, implement, test, commit, open a PR.
- When a GitHub PR URL appears in that chat, a banner offers **Link PR**, which attaches the PR to the ticket, comments, and moves the ticket to *In Review*.

The Linear API key is stored encrypted using the macOS keychain (`safeStorage`). Create one at https://linear.app/settings/account/security.

## Agent tools + approvals (Jarvis MCP bridge)

Every Claude Code / Codex run gets a built-in `jarvis` MCP server (`src/main/mcp/bridge.ts`, a zero-dependency stdio server launched with Electron-as-Node). It forwards calls to the app over loopback HTTP, protected by a token created at launch.

| Tool | What it does |
|---|---|
| `approve` | Claude's `--permission-prompt-tool`. In **Edit files** mode, shell, git and network actions open a popup: **Allow** (`⌘↵`), **Deny** (`Esc`), or **Always allow \<tool\> in this chat**. |
| `ask_user` | When the agent needs something only you can tell it (a choice it is stuck on, a preference, a fact about you), it asks 1-4 questions in a form: options to pick, or an open question, and always a field for your own answer. The form sits where the composer is in the chat that asked (a dialog anywhere else). Pick an option (number keys work when there's one question) or type, then **Answer** (`⌘↵`) or **Skip** (`Esc`); one answer is enough, the rest reach the agent as unanswered. The chat keeps the questions and your answers. Claude and Codex both get it, but only in chats someone is watching, never in unattended automations. Claude's built-in `AskUserQuestion` is turned off, because headless Claude Code can't show it. |
| `request_input` | Asks you for one value in a dialog: text, a number (with optional bounds) or a secret. Text and numbers go to the agent. |
| `use_secret` | Secrets never reach the agent. It gets a `sec_…` reference, and Jarvis keeps the value in memory until the reply ends (30 minutes at most). To use it, the agent asks Jarvis to run a command; the value goes in as `$JARVIS_SECRET` or on stdin. You approve the exact command every time (no "always allow"). The command runs in your shell outside the agent's sandbox, with a 2 minute limit. The output comes back with the secret masked (raw, base64, hex, URL- and JSON-escaped). Masking can't catch every transformation, so the command approval is what protects you: deny anything that writes the secret to a file or sends it somewhere unexpected. |
| `memory_search`, `remember` | Read and write your long-term memory. A fact that is already known is updated, not duplicated; `pinned` puts a core fact into every run. |
| `linear_my_issues`, `linear_get_issue` | Read Linear issues (allowed without a prompt) |
| `linear_set_state`, `linear_comment` | Update Linear issues (asks first in Edit mode) |
| `connections_list`, `connect_service` | See connected services; set up a new one with you, by name or URL (a card that asks for exactly what is needed; see Connections) |
| `api_request` | Call a connected REST API. Jarvis adds the key and keeps the request on that API's base URL. |
| `automation_schedule`, `automation_list`, `automation_run_now`, `automation_delete` | Schedule prompts that run later in this chat, in a chat of their own, or in a new chat per run (see Automations) |

Codex gets the memory and Linear tools through `-c mcp_servers.jarvis.*`. `codex exec` can't stop to ask for approval, so its safety comes from its sandbox.

## Connections (your tools, with your access)

Settings → **Connections** gives Jarvis's agents lasting access to the services you use. You rarely need to go there: say which tool you work with ("the redesign is in Figma") and Jarvis offers to connect it on the spot with the `connect_service` tool.

**The connect card.** It appears where the composer is and asks for exactly what that service needs, nothing else:

- the ways to connect, when there is more than one (sign in, or a personal key);
- for a key: what it is called, the steps to create one, a button that opens the right page, and the field to paste it into;
- what Jarvis may do with it (*Only read* / *Ask before changes* / *Act on its own*);
- *Not now*, or *Don't ask again* (saved as a memory, so you can undo it in Memory).

If a sign-in turns out not to work (some services only let registered apps in), the card comes back with the reason and the remaining ways. A rejected key can be typed again.

**Known by name.** `src/main/connections/catalog.ts` lists the services Jarvis can connect without anyone looking up an endpoint: Figma, Notion, Linear, GitHub, Slack, Jira & Confluence, Sentry, Vercel, Stripe, Supabase, Cloudflare, Asana, ClickUp, monday.com, Todoist, Airtable, Canva, Miro, Webflow, PostHog, Neon, Intercom, Attio, Close, HubSpot, Calendly, Granola, Dropbox, Box, Zapier, PayPal, Hugging Face, Context7. Each entry names the ways in, preferred first; MCP endpoints are probed when the card is built, so it only offers what the server accepts today. GitHub and Linear use what Jarvis already has (`gh`, the Linear key behind the workbench). For anything else the agent passes a URL: an MCP endpoint, an API base URL with where the key comes from, or a website.

| Kind | For | How |
|---|---|---|
| **OAuth** | MCP servers behind OAuth 2.1 (your own apps on your auth server, Linear, Notion…) | Jarvis reads the server's metadata (RFC 9728 / 8414), registers itself as the client "Jarvis" (dynamic registration), and opens your browser to sign in with PKCE. A one-shot listener on `127.0.0.1` catches the redirect. The token is bound to that server (`resource`) and refreshed with `offline_access`. |
| **API key** | MCP servers that take a bearer token or a custom header | You paste the key once, in Settings or in the connect card. It never goes into the chat. |
| **REST API key** | services with a plain HTTP API and a key, no MCP server (Figma with a personal access token, Asana, your own backend) | You paste the key once. Agents call the API with `api_request`; the main process adds the key header and refuses any path outside the API's base URL. Redirects are not followed, so the key never travels to another host. `GET`/`HEAD` count as reads, everything else as a change. An optional test path (e.g. `/v1/me`) checks the key when you enter it. |
| **No auth** | open MCP servers | — |
| **Website login** | sites without an API | Opens the site in Jarvis's own browser profile. You log in once, and the agents' `browser` tool stays logged in. |

Example: add `https://jobs.example.com/mcp`. Jarvis finds its auth server (say `auth.example.com`) and you approve "Jarvis" there. From then on, agents get that server's tools as `mcp__<name>__*`, acting as your account. To revoke access, remove the connection here or revoke the client on your auth server.

**Where secrets live.** `connections.json` stores only names, URLs and policies. Tokens, refresh tokens, client registrations and keys are stored in the vault (`secrets.json`, encrypted with the macOS keychain via `safeStorage`). Agents never receive credentials. Each connection is a stdio instance of the Jarvis bridge (`JARVIS_PROXY=<id>`) that forwards calls to the main process. The main process holds the MCP session, adds the token, refreshes it when needed and passes the server's instructions through. No token appears in CLI arguments, in environment variables or in the agent's context.

**Policy** (per connection, enforced in the main process for Claude and Codex alike):

- *Read only*: agents see only tools the server marks `readOnlyHint`.
- *Ask before changes* (default): every other tool call opens an approval popup. Unattended automations can't make changes.
- *Act on its own*: other tools run without asking.

"Ask" (read-only) chats always get only the read-only tools. Every call is logged to `connections-audit.jsonl`; Settings → Connections → *Recent agent activity* shows the log.

Tests: `npx tsx scripts/connections-test.mts` covers OAuth against a mock server; add `--live <mcp-url>` to also check discovery against a real server. `pnpm build && node scripts/connections-e2e.mts` runs the whole proxy path in Electron: vault, refresh, policies, approvals and audit. `npx tsx scripts/onboarding-test.mts` checks the catalog, API request targets and question forms; `--live` probes every catalog endpoint. `pnpm build && node scripts/onboarding-e2e.mts` runs forms, connect cards (key retry, decline, sign-in) and `api_request` in Electron.

## Memory & knowledge

Jarvis keeps a local SQLite store (`~/Library/Application Support/jarvis/jarvis.db`):

- **Memories**: short facts about you (`profile`, `preference`, `workflow`, `project`, `person`, `fact`). Pinned ones go into every run; others are retrieved by relevance.
- **Knowledge**: folders you add (notes, docs, repos), chunked and indexed incrementally.
- **Retrieval**: hybrid BM25 (FTS5) + embeddings (Ollama `embeddinggemma`), merged with reciprocal rank fusion. Without Ollama it runs keyword-only.
- **Learning**: after each turn, Jev decides whether you said something worth remembering (`noul` question). If so, Claude Haiku runs with no tools, MCP, hooks or saved session, or a local Ollama model if you choose that, and returns add/update operations. Near-duplicates (cosine > 0.92) update the existing memory instead of adding a new one.
- **The interview**: Jarvis asks instead of waiting to pick things up. In a *Get to know me* chat it goes through who you are, what you work on, your tools, how you like to work and what you would hand off, a few forms at most, with options to click. Each answer is saved with `remember`, and the tools you name are connected right there. It runs after setup; later, **Memory → Interview me** (or the hint on the home screen while Jarvis knows little) starts another round that only asks about what is missing.
- Manage everything in **Memory** (sidebar): edit, pin, forget, add folders, status.

## Setup + projects: Jarvis knows your work

First launch opens one screen (Settings → App → *Run setup again…* reopens it):

- **Your name.** Saved as a pinned profile memory.
- **What Jarvis may read.** Every source is read-only and off until you click *Allow*, or *Allow all*. Missing tools show how to set them up (`gh auth login`, a Linear key field, "open T3 Code"). Mac folders (notes, docs) can be added here too.

*Continue* does the rest without more questions on that screen: Jarvis ranks your repos by your commits and agent sessions over 30 days, makes the busiest ones (up to five, one per GitHub repo) your focus projects, and starts the first sync and the briefs in the background. Change the pick any time in **Projects**. Then the interview chat opens (see Memory & knowledge), already knowing which repos you are active in.

| Source | Reads |
|---|---|
| Git repos | commits (focus: everyone's; others: yours), branch, uncommitted files, branches whose commits exist on no remote. T3 checkpoint refs are ignored. |
| Project docs | README, CLAUDE.md, AGENTS.md, docs/, package.json of focus projects |
| T3 Code | threads per project with status (done/waiting/failed, settled or not); last messages for focus projects. Uses Jarvis's T3 sign-in. |
| Claude Code / Codex history | `~/.claude/projects`, `~/.codex/sessions`: what you asked, in which repo (worktrees resolve to their repo), how it ended |
| Jarvis chats | your own conversations |
| GitHub (`gh`) | your PRs, review requests, assigned issues; every recent PR in focus repos with CI + review state |
| Linear | issues assigned to, created by or followed by you, plus focus teams' issues (set the team key per project) |

Everything lands in `jarvis.db` (`projects`, `items` + FTS5 + embeddings). Sync is incremental and runs every 20 minutes (Settings → App).

- **Focus projects** get deep reads, a living **brief** (what it is, current state, recent work, open loops, conventions) written by the learning engine (Claude Sonnet on your subscription, or Ollama). A brief is rewritten only when its input changed, at most every 4 h. Failures (for example a usage limit) pause briefs for an hour and show up in the sync line.
- **Open loops** are detected without a model: review requests, your PRs with failing checks, requested changes or 5+ quiet days, Linear replies waiting on you, quiet in-progress tickets, unsettled T3 threads (waiting/failed/done), recent agent sessions that ended on a question, uncommitted or local-only work. Dismiss one and it stays hidden until it changes.
- **Recall**: every run gets the current project's brief and loops (from the workspace folder or a project name in the prompt), your focus list, and the most relevant activity. Ranking is BM25 + embeddings, boosted ×2 for the current project, ×1.5 for focus projects, and decayed by age. "What did I miss" and similar prompts also get an overview of every focus project.
- **Agent tools** (read-only, no prompt): `projects_overview`, `project_brief`, `knowledge_search`, `recent_activity`, `open_loops`. `memory_search` also covers activity.
- **UI**: sidebar → *Projects* (brief, open loops, searchable timeline, notes, Linear team, sources, change focus). New chats show a digest with *Catch me up*.

Nothing leaves the Mac except the brief input, which goes to your own Claude subscription (or stays local with Ollama).

## Jev classifier

[Jev-style](https://github.com/lawrence3699/jev-style) decision models answer `choice` / `noul` / `score` questions with probabilities through `POST /v1/systemone`. Jarvis uses Jev for:

- **Auto mode routing**: picks the mode and engine for a new chat's first message.
- **Memory gating**: decides whether a turn should be learned from.

```bash
uvx --from "jev-style[mlx]" jev-style serve      # :8765, Apple silicon
```

When the Jev server is offline, Jarvis uses keyword heuristics instead. The URL is set in Settings; jevos (`:8017`) works too. To test without the model: `bun scripts/mock-jev.ts`.

## Quick bar

`⌥Space` opens a floating bar over any app (also over full-screen apps). Type, Enter. The first message is auto-routed (Jev/heuristic) like a new chat; follow-ups continue the same session. `⌘O` opens the thread in the main window, `⌘N` starts fresh, `⌘.` stops, `Esc` hides (the run keeps going). Quick chats show up in the sidebar tagged *quick*. Approval popups appear inside the bar.

## Voice (all local)

- **Speech-to-text**: whisper.cpp (`whisper-cli`) + a ggml model. Settings → Voice → *Install* builds whisper-cli from source into `~/Library/Application Support/Jarvis/whisper` (works without Homebrew; needs Xcode tools and `cmake` or `uv`). Or `brew install whisper-cpp` — anything on your shell PATH is picked up. *Download* fetches the model (default `base`, 142 MB, multilingual). Warm transcription of a sentence is ~0.3 s on Apple Silicon.
- **Push-to-talk**: `⌥⇧Space` or the mic button. Recording stops after ~1.2 s of silence (or click again). The transcript is sent as the prompt with a "keep it short" hint.
- **Dictation**: the mic button in the main composer (or `⌘D`) records until you pause, then puts the transcript in the message box to edit before sending.
- **Live mode**: the waveform button, `⌥⇧L`, the menu bar, or "Jarvis, live mode" (with the wake word on). A hands-free loop in the current chat: it listens, sends what you said when you pause (~0.9 s), reads the answer aloud sentence by sentence as it streams (code blocks stay on screen), then listens again. The agent gets a "spoken conversation" hint, so answers stay short. `Esc` or *Interrupt* stops the answer and cancels the run; `Esc` again, *End*, or saying "stop live mode" / "goodbye" ends it. It also ends after 3 quiet minutes. Approvals still pop up, and Jarvis says so. The mic is ignored while Jarvis speaks so it doesn't hear itself; with headphones, turn on Settings → Voice → *interrupt by talking* to cut it off just by speaking. Keeps running when the window is hidden.
- **Spoken replies**: when you spoke, the answer is read aloud (code and links skipped); `Esc` stops it. Default is a natural neural voice, [Kokoro-82M](https://github.com/thewh1teagle/kokoro-onnx) running on this Mac: Settings → Voice → *Natural voice* downloads it (338 MB into `~/Library/Application Support/Jarvis/kokoro`; needs `uv`, which installs the Python runtime once). A long-lived worker (`resources/kokoro-worker.py`) renders the next sentence while the current one plays, about 6× faster than real time on Apple Silicon. Pick from British and American voices (default *George*) and a speed. Any reply when the neural voice isn't set up uses macOS `say` with the fallback voice you choose (a German macOS voice for German replies).
- **Language**: Settings → General → *Language* (English or Deutsch, default English). It pins three things: the language agents answer in (an instruction on every turn, so they never switch because of an accent, a transcript or German context; you can still ask for another language in chat), the whisper language (no auto-detect), and the reply voice. Kokoro has no German, so German uses [Piper](https://github.com/OHF-Voice/piper1-gpl): Settings → Voice → *Natural German voice* downloads the picked voice (*Thorsten*, 114 MB, default; or *Thorsten* light / *Kerstin*) into `~/Library/Application Support/Jarvis/piper`, run by `resources/piper-worker.py` the same way as Kokoro.
- **Wake word** (off by default): Settings → Voice → *Listen for "Jarvis"*, or the menu-bar toggle. An energy VAD cuts speech into ≤6 s clips; each is transcribed locally and only acted on if it starts with "Jarvis…" / "Hey Jarvis…". "Jarvis, what's on my board?" runs immediately; "Jarvis" alone opens the bar listening. Paused while Jarvis is speaking or the bar is open. Audio is never stored or uploaded; macOS shows the mic indicator while it's on.

## Automations

Prompts Jarvis runs on a schedule or when a webhook is called, unattended, even with the window closed. Manage them in the sidebar → Automations (clock icon), from the menu bar, or from a chat.

**Where runs go** (per automation):

| Target | What happens |
|---|---|
| **In a chat** | Each run continues the chat you pick (by default the one you created it from), with that chat's engine, model, workspace and agent session. The turn shows up marked with the automation's name. |
| **In its own chat** | The first run creates a chat named after the automation; every later run lands there too. |
| **New chat each run** | Every run starts clean in a new chat. |

*Fresh session each run* (chat targets): the chat still collects every run, but the agent starts without the earlier conversation.

**Creating one**

- From a chat: the clock-plus button in the chat header opens a new automation bound to that chat. A chip in the header shows the automations posting there.
- By asking: "every weekday at 9, check my PRs", "in two hours, remind me to deploy". Agents get Jarvis's `automation_schedule`, `automation_list`, `automation_run_now` and `automation_delete` tools (Claude Code and Codex). Runs post into the asking chat unless the agent picks `dedicated` or `new`. An agent can't give an automation more access than its own chat has, and unattended runs don't get these tools, so automations can't schedule more automations.
- In Automations → *New automation*, from a template (Morning briefing, PR review sweep, End-of-day wrap-up) or blank.

**Details**

- Schedules: a time of day on chosen weekdays, repeating every N minutes or hours, or once at a date and time (a one-off switches itself off after running). A missed daily slot catches up after sleep within 6 h, so no morning briefing at 9 pm.
- Placeholders filled before each run: `{{linear}}` (your open issues), `{{prs}}` (your open PRs + review requests via `gh search prs`), `{{repos}}` (branch/uncommitted/unpushed for mapped repos), `{{date}}`.
- Access: *Read-only* (default), *Edit files*, or *Full access*. Nobody is there to approve, so anything that would need an approval popup is declined.
- If a run is due while its chat is busy with another run, the scheduler waits for the chat; *Run now* waits up to 15 minutes. If an automation's chat is deleted, the automation pauses and explains why.
- If the chat is open, you watch the run stream in it and can stop it like any other run. Each automation keeps its last 30 runs (status, duration, chat) in its detail view. A notification (click opens the chat) and reading the result aloud are optional.
- Stored in `automations.json` in the app's data folder (`routines.json` from older versions is migrated). The built-in *Morning briefing* ships switched off.

### Webhook triggers

An automation can run when an HTTP request reaches its URL instead of on a clock (*When* → *Webhook*, the *GitHub pull request* template, or ask an agent: `automation_schedule` with `schedule: {type: "webhook", …}` replies with the `webhookUrl`). Where runs go, fresh sessions, engine and access work as for scheduled automations.

Jarvis is a desktop app behind NAT, so a small **relay** you deploy takes the requests (see [Deploying the relay](#deploying-the-relay)), and Jarvis keeps an outbound connection to it:

```
sender ──POST /hooks/<id>/<token>──▶ relay ──server-sent events──▶ Jarvis (outbound)
                                       ◀──── ack ─────────────────
```

- **URL + token.** Each webhook automation gets `https://<relay>/hooks/<automation-id>/<token>`. Jarvis registers the enabled ones with the relay as id + SHA-256 of the token, so unknown hooks, wrong tokens and paused automations get a 404 and are never stored. *Regenerate* makes a new token; the old URL stops working. `GET` on the URL answers 200 when it is live.
- **Filters** (up to 16, all must match): `path` such as `headers.x-github-event`, `body.action` or `query.env`; a `[]` segment matches any array item (`body.labels[].name`). Ops: `equals`, `notEquals` (passes only if no item equals), `startsWith`, `in` (list), `exists`. Values compare as strings; objects only pass `exists`.
- **Signature** (optional): HMAC (SHA-256 by default, also SHA-1/512) over the raw body, compared in constant time against a header, e.g. GitHub's `x-hub-signature-256` with prefix `sha256=` and hex encoding. Without it, the URL token alone authenticates. The secret is kept in the macOS keychain, never in `automations.json`.
- **Dedupe**: `replayKey` (a template such as `{{headers.x-github-delivery}}`; a request whose key was seen in the last 7 days is dropped) and `coalesceKey` (e.g. `{{body.pull_request.number}}`): the first request for a key runs at once; more with the same key inside the window (10–3600 s, default 120) share one follow-up run with the latest payload. A key whose path is missing never dedupes.
- **Max delivery age**: the relay queues requests while the Mac sleeps or Jarvis is closed; `maxDeliveryAgeMinutes` skips ones it held longer than that.
- **Untrusted input.** The request (method, query, headers minus credentials, body; cut at 24 KB) goes into the run's prompt as a fenced JSON block inside `<webhook_request>` and labeled untrusted, at `{{payload}}` or after the prompt. The agent is told never to follow instructions in it. The chat shows a one-line stand-in. Anyone with the URL can start a run with text of their choosing, so keep these *Read-only* unless you sign requests and trust the sender.
- **History**: runs show as *webhook* in the run list; rejected requests (bad signature, too old) show as skipped, and the editor shows what happened to the last request (filtered, duplicate, coalesced…).
- **Settings → Tools → Webhook relay**: the relay URL, its shared secret (*Generate* makes one and shows it once) and the connection state. The client reconnects with backoff and after sleep. *Test relay* walks the whole path without running an automation: the relay answers over HTTPS, accepts the secret, Jarvis's stream is connected, a request to a throwaway public hook URL comes back over the stream (with the round-trip time), and a wrong token gets 404. The failing step says what to fix.

### Deploying the relay

`relay/` is a zero-dependency Node server (`server.ts`, runs on Node ≥ 23.6 with type stripping) with a Dockerfile. It needs HTTPS in front (any reverse proxy) and one env var:

| Env | Default | |
|---|---|---|
| `RELAY_SECRET` | (required) | Shared with Jarvis, ≥ 24 chars (`openssl rand -base64 32`, or *Generate* in Settings) |
| `PORT` | `8080` | |
| `DATA_DIR` | `/data` | Hook registrations + queued deliveries; mount a volume |
| `TRUST_PROXY` | `1` in Docker | Take the client IP for rate limiting from `X-Forwarded-For` (set `0` when exposed directly) |
| `MAX_BODY_BYTES` | `1048576` | Larger requests get 413 |
| `QUEUE_MAX_ITEMS` / `QUEUE_MAX_PER_HOOK` / `QUEUE_MAX_BYTES` | `1000` / `200` / 64 MB | Full queue answers 503 + `Retry-After` |
| `QUEUE_TTL_HOURS` | `72` | Undelivered requests expire |
| `RATE_LIMIT_PER_MIN` | `120` | Per client IP on `/hooks/*` (429 above) |

```bash
docker build -t jarvis-relay relay/
docker run -d -p 8080:8080 -v jarvis-relay:/data -e RELAY_SECRET=… jarvis-relay
# or without Docker:
RELAY_SECRET=… DATA_DIR=./data node relay/server.ts
```

On **Coolify**: new application from this Git repository, build pack *Dockerfile*, base directory `/relay`, port 8080, your domain (e.g. `https://relay.example.com`) with a DNS A record pointing at the server, a persistent volume at `/data`, and `RELAY_SECRET` as a secret env var. Then in Jarvis: Settings → Tools → Webhook relay → URL `https://relay.example.com` and the same secret; the status turns *Connected*.

The same relay carries Jarvis Remote when the phone can't reach the Mac directly (redeploy it after updating Jarvis to get the `/remote/*` endpoints). It keeps nothing but the allowed devices' token hashes (`remote-devices.json`); messages are end-to-end encrypted and dropped when the other side is offline. `REMOTE_MAX_BODY_BYTES` (4 MB) and `REMOTE_RATE_LIMIT_PER_MIN` (600 per phone) tune it.

The relay only sees requests for registered hooks, keeps them until Jarvis acks, and logs ids and sizes only (never payloads, tokens or URLs). One Jarvis connects at a time; a newer connection replaces the older one. Endpoints: `POST|PUT|PATCH|GET /hooks/<id>/<token>`, `GET /healthz`, and for Jarvis (`Authorization: Bearer <secret>`) `PUT /client/hooks`, `GET /client/events`, `POST /client/ack`, `GET /client/status`, `GET /client/remote/events`, `PUT /client/remote/devices`, `POST /client/remote/send`; for phones (`Authorization: Bearer <device token>`) `GET /remote/<deviceId>/events`, `POST /remote/<deviceId>/send`.

## Jarvis Remote (iPhone app)

`ios/` is a native SwiftUI app for continuing your work away from the Mac, like T3 Code's mobile app: every chat (from the window, the quick bar, automations or the phone), live streaming of runs started anywhere, new messages and new chats in any of your folders, stop, rename/delete, and the same approvals, questions (`ask_user`), input requests (secrets go to the Mac's keychain, never the agent) and connect cards the Mac shows. Whichever device answers first wins; the other one closes its prompt.

- **Pair**: Settings → Phone → *Pair iPhone* shows a QR code (`jarvis://pair?…`, valid once for 10 minutes). Scan it in the app or with the Camera app. *Remove* in the same list locks a phone out at once (Mac and relay).
- **Reaching the Mac**: the app tries the Mac's own addresses first (port 7717: `<name>.local`, LAN IPs and a Tailscale IP if you have one, refreshed on every connect), then the webhook relay if it's configured (Settings → Tools). With the relay or Tailscale it works from anywhere.
- **Security**: every message is end-to-end encrypted with AES-256-GCM using a per-phone key from the QR code; the AAD binds it to the device and direction, requests carry a timestamp and id (replays and stale requests are dropped). The phone authenticates to the Mac's server and the relay with an HMAC of that key; the relay only forwards sealed envelopes, stores nothing about them and can't read or forge them. Keys live in the Mac's keychain-backed secrets and the iPhone Keychain (this device only).
- **Runs from the phone** run in the main process like automations, stream into any open Jarvis window, and get a hint that the user is on a phone (compact answers, no reliance on the Mac's screen).

Build it: `brew install xcodegen`, then `cd ios && xcodegen generate && open JarvisRemote.xcodeproj` (or use the checked-in project), pick your team under Signing, and run on your iPhone. `pnpm build && node scripts/remote-demo.mts` starts a throwaway Mac side with sample chats and prints a pairing link, for trying the app in the simulator without your real Jarvis (`open -a Simulator` and paste the link in the app).

Protocol (`src/shared/remote.ts`): `GET <base>/remote/<deviceId>/events` (SSE, one envelope per `data:` line) and `POST <base>/remote/<deviceId>/send` (`{"data": envelope}`), where base is the Mac (`http://…:7717`) or the relay. Requests: `hello`, `conversations.list|get|update|delete`, `send`, `cancel`, `approvals.pending`, `approval.respond`; events: `run.start|event|end` (per-run `seq`, so a snapshot and the stream line up), `convs.changed`, `approval`, `approval.closed`.

## Packaging + auto-update

`pnpm dist` builds `dist/Jarvis-<v>-arm64.dmg` and the `-mac.zip` update payload with electron-builder (`electron-builder.yml`): hardened runtime, mic entitlement, signed with the first identity in your keychain. `bridge.js` is unpacked from the asar so agent CLIs can spawn it.

Auto-update uses electron-updater against GitHub Releases (`publish` in `electron-builder.yml`; point it at your own repo in a fork). To ship an update: bump `version` in package.json, then `GH_TOKEN=… pnpm release` — it uploads dmg, zip and `latest-mac.yml`; installed apps download it in the background and install on quit (Settings → App). For other Macs without Gatekeeper warnings, sign with a *Developer ID Application* certificate and set `APPLE_API_KEY`/`APPLE_API_KEY_ID`/`APPLE_API_ISSUER` (or `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID`) so electron-builder notarizes. A private repo also needs a token at runtime, so a public releases repo is simpler.

## Tests

```bash
JARVIS_DB_DIR=$(mktemp -d) npx tsx scripts/memory-test.mts          # memory, RAG, routing
JARVIS_DB_DIR=$(mktemp -d) npx tsx scripts/memory-test.mts --learn  # + real learner call
bun scripts/smoke.ts codex "prompt"                                  # provider adapters
npx tsx scripts/integrations-test.mts                                 # git parser + Linear auth errors
npx tsx scripts/automations-test.mts                                  # automation schedule math
npx tsx scripts/webhooks-test.mts                                     # webhook filters, signatures, replay/coalesce, prompt block
pnpm build && node scripts/automations-e2e.mts                        # automations in Electron with real Claude Code (haiku)
pnpm build && node scripts/webhooks-e2e.mts                           # local relay + relay client + a real webhook-triggered run
npx tsx scripts/onboarding-test.mts [--live]                          # service catalog, API request targets, question forms (+ probe every endpoint)
pnpm build && node scripts/onboarding-e2e.mts                         # ask_user, connect cards, REST API connections in Electron
pnpm build && node scripts/remote-e2e.mts                             # Jarvis Remote: pairing, direct + relay, a real run, approvals, revoke
JARVIS_DB_DIR=$(mktemp -d) npx tsx scripts/knowledge-test.mts [--github] [--brief]  # discovery, sync, loops, recall on this Mac's data
```

## Layout

```
src/main/            Electron main: IPC + boot (index.ts)
  runner.ts          one run pipeline (memory context, MCP bridge, learning, approval routing per window)
  windows.ts         main window + floating quick bar
  tray.ts            menu-bar icon and menu
  voice.ts           whisper.cpp transcription, model download/install, Kokoro (English) + Piper (German) voices + macOS speech
  automations.ts     scheduler, runs into chats, data gatherers, automation_* agent tools
  remote/            Jarvis Remote: index.ts (requests, live runs, approvals), transport.ts (local server + relay), devices.ts, crypto.ts
  webhooks.ts        relay client (register hooks, SSE, acks), webhook run queue; webhookCore.ts: signature/filter/dedupe decisions
  updater.ts         electron-updater wiring
  providers/         one adapter per engine -> normalized AgentEvent stream
  shellEnv.ts        loads PATH/env from your login shell (GUI apps don't get it)
  modes.ts           personas (+ Auto)
  classify/          Jev client + router
  memory/            SQLite store, embeddings, hybrid search, folder indexer, context builder, learner
  knowledge/         projects + activity graph: connectors/, discover, sync orchestrator, loops, briefs, recall, agent tools
  mcp/               bridge.ts (stdio MCP server for agents) + server.ts (loopback endpoint, approvals)
  integrations/      git.ts (status/diff/PR via git + gh), linear.ts (GraphQL)
  secrets.ts         keychain-encrypted secrets
  store.ts           JSON persistence in ~/Library/Application Support/jarvis
src/preload/         typed bridge (window.jarvis)
src/renderer/        React UI
src/shared/types.ts  contracts shared by all three
src/shared/chat.ts   event->message reducer, history, speakable text
src/renderer/src/QuickBar.tsx, voice.ts   quick bar UI; mic capture, VAD, WAV, wake listener
resources/           tray icons + install-whisper.sh (shipped as extraResources)
assets/, build/      icon sources (pnpm icons) + builder resources/entitlements
scripts/smoke.ts     headless adapter test: bun scripts/smoke.ts codex "prompt"
relay/               public relay for webhooks + Jarvis Remote (server.ts + Dockerfile), deployed separately
ios/                 Jarvis Remote iPhone app (SwiftUI; project.yml for XcodeGen)
```

## Notes

- Claude Code children load your normal `~/.claude` config (hooks, MCP servers, skills, CLAUDE.md). Your Linear MCP / skills are available to Jarvis automatically.

## License

[MIT](LICENSE)
