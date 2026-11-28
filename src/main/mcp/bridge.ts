/**
 * Jarvis MCP bridge: a tiny stdio MCP server that agent CLIs (Claude Code, Codex) spawn.
 * It exposes Jarvis capabilities as tools and forwards every call to the running Jarvis app
 * over a loopback HTTP endpoint guarded by a per-launch token.
 *
 *  - approve:   permission prompt for Claude Code (--permission-prompt-tool) -> popup in Jarvis
 *  - ask_user:  questions for the user (options to click, a field to type in) -> a form in Jarvis, in the chat
 *               that asked (only when a window can answer)
 *  - request_input: one text/number/secret value from the user. Secrets stay in Jarvis; the agent gets a sec_… reference
 *  - use_secret: Jarvis runs a user-approved command with that secret in $JARVIS_SECRET / stdin and masks it in the output
 *  - memory_*:  read/write the user's long-term memory
 *  - knowledge: projects, briefs, open loops and activity search over everything Jarvis syncs
 *  - linear_*:  read/update Linear issues with the key stored in Jarvis
 *  - connections: list the services the user connected, set up a new one with the user (a card that asks for
 *               exactly what is needed), and call connected REST APIs (api_request; Jarvis adds the key)
 *  - automation_*: schedule prompts that run later in this chat, a dedicated chat or a new chat per run
 *  - proxy mode (JARVIS_PROXY=<connection id>): this instance stands in for one remote MCP server the user
 *               connected. tools/list and tools/call go to Jarvis, which adds the credentials (they never
 *               reach this process or the agent), refreshes tokens and enforces the connection's policy.
 *  - computer:  screenshots + mouse/keyboard on the user's Mac. Its tool list comes from Jarvis
 *               (POST /tools) so it can depend on the run's policy, and so this file imports nothing
 *               from the app: shared modules would become a rollup chunk inside app.asar, which this
 *               unpacked script could not load.
 *
 * Runs under Electron-as-Node (ELECTRON_RUN_AS_NODE=1). No dependencies.
 */
import { request } from 'node:http'
import { createInterface } from 'node:readline'

const URL_ = process.env.JARVIS_BRIDGE_URL!
const TOKEN = process.env.JARVIS_BRIDGE_TOKEN!
const RUN_ID = process.env.JARVIS_RUN_ID ?? ''
const GROUPS = new Set((process.env.JARVIS_TOOLS ?? 'memory,linear').split(','))
const PROXY = process.env.JARVIS_PROXY ?? ''

type Tool = { name: string; group: string; description: string; inputSchema: object; annotations?: object }

const str = (description: string) => ({ type: 'string', description })

const TOOLS: Tool[] = [
  {
    name: 'approve',
    group: 'approve',
    description: 'Ask the Jarvis user to approve a tool call.',
    inputSchema: {
      type: 'object',
      properties: { tool_name: { type: 'string' }, input: { type: 'object' }, tool_use_id: { type: 'string' } },
      required: ['tool_name', 'input']
    }
  },
  {
    name: 'ask_user',
    group: 'ask',
    description:
      "Ask the user 1-4 questions in a form in Jarvis and wait for the answers. Use it instead of asking in prose when you need something only the user can tell you: a decision you are blocked on (which option, which scope, which of several readings they meant), a preference, or a fact about them and their work. Don't use it for things you can look up or for \"should I proceed?\". Give 2-8 options wherever you can guess the likely answers; the user can always type their own answer instead, so don't add an \"Other\" option. Leave options out for an open question. When you recommend an option, put it first and end its label with \"(Recommended)\". Group related questions in one call. Never ask for passwords, keys or tokens here: use request_input (kind \"secret\"), or connect_service for lasting access to a service. Returns one answer per question, or a note that the user dismissed the form.",
    inputSchema: {
      type: 'object',
      properties: {
        title: str('Optional short heading for the form, e.g. "Your work"'),
        questions: {
          type: 'array',
          minItems: 1,
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              question: str('The full question, ending with a question mark. It must make sense on its own.'),
              header: str('Very short label shown as a chip, max 12 characters, e.g. "Auth method"'),
              options: {
                type: 'array',
                maxItems: 8,
                description: 'Choices to click: 2-8, or omit for an open question the user answers in their own words.',
                items: {
                  type: 'object',
                  properties: {
                    label: str('The choice, 1-5 words'),
                    description: str('Optional: what this choice means or implies')
                  },
                  required: ['label']
                }
              },
              multiSelect: { type: 'boolean', description: 'Let the user pick several options (default false)' },
              placeholder: str('Optional hint inside the text field, e.g. an example answer')
            },
            required: ['question']
          }
        }
      },
      required: ['questions']
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'request_input',
    group: 'ask',
    description:
      "Ask the user for one value in a Jarvis dialog: free text, a number, or a secret (password, API key, token, PIN). Use it when you need a value only the user has. For kind \"secret\" you never receive the value: you get a secretRef to pass to use_secret, which runs a command with it. Never ask for secrets in chat; always use kind \"secret\". For a choice between options use ask_user instead.",
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['text', 'number', 'secret'] },
        label: str('What to enter, e.g. "GitHub personal access token" or "Port"'),
        reason: str('One sentence on why you need it and what you will do with it'),
        placeholder: str('Optional example value shown in the empty field (never a real secret)'),
        multiline: { type: 'boolean', description: 'text only: allow several lines' },
        min: { type: 'number', description: 'number only: smallest allowed value' },
        max: { type: 'number', description: 'number only: largest allowed value' },
        integer: { type: 'boolean', description: 'number only: whole numbers only' }
      },
      required: ['kind', 'label', 'reason']
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'use_secret',
    group: 'ask',
    description:
      "Run one shell command on the user's Mac with a secret from request_input, without ever seeing it. The value is in the environment variable $JARVIS_SECRET (quote it: \"$JARVIS_SECRET\"), or on stdin with stdin:true (e.g. `gh auth login --with-token`, `docker login -u me --password-stdin`). The user approves the exact command first, then Jarvis runs it in the user's shell (outside your sandbox, 2 minute limit) and returns the output with the secret masked. Use it to log in or authorize something. Never echo, encode, transform or write the secret anywhere you could read it later; the user will see the command and deny it.",
    inputSchema: {
      type: 'object',
      properties: {
        secretRef: str('The sec_… reference request_input returned'),
        command: str('Shell command that uses "$JARVIS_SECRET" (or reads stdin when stdin is true)'),
        stdin: { type: 'boolean', description: 'Also pass the secret on stdin, followed by a newline' },
        cwd: str('Optional working folder; defaults to the chat workspace')
      },
      required: ['secretRef', 'command']
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
  },
  {
    name: 'memory_search',
    group: 'memory',
    description:
      "Search the user's long-term memory (preferences, projects, people, workflows) and indexed knowledge folders. Use when you need context about the user or their projects.",
    inputSchema: { type: 'object', properties: { query: str('What to look up') }, required: ['query'] }
  },
  {
    name: 'remember',
    group: 'memory',
    description:
      'Save a durable fact about the user to long-term memory (only lasting preferences, rules, project facts — not task details). One fact per call; a fact that is already known is updated instead of duplicated.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['profile', 'preference', 'workflow', 'project', 'person', 'fact'] },
        content: str('One standalone sentence, third person, e.g. "User prefers squash merges."'),
        pinned: {
          type: 'boolean',
          description: 'true only for the few facts that matter in every conversation (name, role, company, how they want to be addressed). Pinned facts go into every run.'
        }
      },
      required: ['type', 'content']
    }
  },
  {
    name: 'projects_overview',
    group: 'knowledge',
    description:
      "The user's focus projects (the few they actively work on) with each one's current state and open loops (reviews waiting, failing checks, stalled tickets, unfinished agent threads, uncommitted work). Start here for 'what's going on', 'what did I miss', planning the day.",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'project_brief',
    group: 'knowledge',
    description:
      "Everything Jarvis knows about one project: its living brief (what it is, current state, recent work, conventions), open loops and latest activity across git, GitHub, Linear, T3 threads and Claude Code/Codex sessions.",
    inputSchema: { type: 'object', properties: { project: str('Project name, repo name or id') }, required: ['project'] },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'knowledge_search',
    group: 'knowledge',
    description:
      "Search the user's activity history: commits, pull requests, Linear issues, T3 threads, Claude Code and Codex sessions, Jarvis chats and project docs. Ranked by relevance, focus projects and recency. Use to find past work, decisions, 'when did I…', 'where did we leave…'.",
    inputSchema: {
      type: 'object',
      properties: {
        query: str('What to look for'),
        project: str('Optional: limit to one project'),
        source: { type: 'string', enum: ['git', 'github', 'linear', 't3', 'claude', 'codex', 'jarvis', 'docs'], description: 'Optional: one source' },
        days: { type: 'number', description: 'Optional: only the last N days' }
      },
      required: ['query']
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'recent_activity',
    group: 'knowledge',
    description: 'Chronological activity (newest first) for one project or all focus projects: commits, PRs, issues, agent sessions and threads.',
    inputSchema: {
      type: 'object',
      properties: { project: str('Optional project; omit for all focus projects'), days: { type: 'number', description: 'Default 7' } }
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'open_loops',
    group: 'knowledge',
    description: 'Things waiting on the user: review requests, PRs with failing checks or requested changes, quiet in-progress tickets, replies on their issues, T3 threads done/failed/waiting but not settled, agent sessions that ended on a question, uncommitted or unpushed work.',
    inputSchema: { type: 'object', properties: { project: str('Optional: one project') } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'linear_my_issues',
    group: 'linear',
    description: 'List open Linear issues assigned to the user.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'linear_get_issue',
    group: 'linear',
    description: 'Get a Linear issue with description, state, branch name, comments.',
    inputSchema: { type: 'object', properties: { id: str('Identifier like ENG-123') }, required: ['id'] }
  },
  {
    name: 'linear_set_state',
    group: 'linear',
    description: 'Move a Linear issue to a workflow state by name (e.g. "In Progress", "In Review", "Done").',
    inputSchema: {
      type: 'object',
      properties: { id: str('Identifier like ENG-123'), state: str('Target state name') },
      required: ['id', 'state']
    }
  },
  {
    name: 'connections_list',
    group: 'connections',
    description: 'List the services the user connected to Jarvis (MCP servers and browser logins), their status and policy.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'connect_service',
    group: 'connections',
    description:
      'Set up lasting access to a service together with the user. A card in Jarvis shows the ways to connect it and asks the user for exactly what is needed: a sign-in in their browser (OAuth), or a key with the steps and a link to create one, plus the access level. Credentials go into the macOS keychain vault; you never see them. ' +
      'Well-known services (Figma, Notion, Linear, GitHub, Slack, Jira, Sentry, Vercel, Stripe, Supabase and more): pass only `service`. ' +
      'Any other service: pass `url` with its remote MCP endpoint (Jarvis detects sign-in vs key). If it only has a REST API with keys: kind "api", `url` = the API base URL, and say where the key comes from (key_url, key_steps). A website without an API: kind "browser" and the site URL (it opens in Jarvis\'s browser so the user logs in once; if you used the `browser` tool in this run, call browser_close first so the login window can open right away). ' +
      "New MCP tools are available from the user's next message; an API is usable at once through api_request.",
    inputSchema: {
      type: 'object',
      properties: {
        service: str('Name of the service, e.g. "Figma". Enough on its own for well-known services.'),
        url: str('MCP endpoint URL (e.g. https://jobs.example.com/mcp); the API base URL for kind "api"; the site URL for kind "browser"'),
        name: str('Short display name when the service is not well known, e.g. "Shortlist"'),
        kind: { type: 'string', enum: ['mcp', 'api', 'browser'], description: 'With url: mcp (default), api (REST API with a key) or browser (website login)' },
        reason: str('One sentence for the user: what this access lets you do for them'),
        header: str('api / key-based mcp: header that carries the key when it is not "Authorization: Bearer <key>", e.g. "X-Api-Key"'),
        test_path: str('api: a GET path that returns 200 with a valid key (e.g. "/v1/me"), used to check the key as the user enters it'),
        docs_url: str('api: where the API is documented'),
        key_label: str('What the key is called at the service, e.g. "Personal access token"'),
        key_url: str('https page where the user creates the key'),
        key_steps: { type: 'array', maxItems: 5, items: { type: 'string' }, description: 'Shortest path to a key, one short step each' }
      }
    }
  },
  {
    name: 'api_request',
    group: 'connections',
    description:
      'Make one HTTP request to a REST API the user connected (kind "api" in connections_list). Jarvis adds the stored key and keeps the request inside that API\'s base URL; you never see the key. GET and HEAD are reads; other methods follow the connection\'s policy (may ask the user, or be blocked). Read the API reference first if you are unsure of an endpoint.',
    inputSchema: {
      type: 'object',
      properties: {
        connection: str('Connection id, e.g. "figma"'),
        method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], description: 'Default GET' },
        path: str('Path relative to the API base URL, starting with "/", e.g. "/v1/me"'),
        query: { type: 'object', description: 'Query parameters' },
        body: { description: 'Request body for non-GET requests: an object (sent as JSON) or a string' },
        headers: { type: 'object', description: 'Extra request headers (not the key)' }
      },
      required: ['connection', 'path']
    }
  },
  {
    name: 'automation_schedule',
    group: 'automations',
    description:
      'Create or update a Jarvis automation: a prompt Jarvis runs on a schedule or when a webhook is called, unattended, even when this chat is closed. Use it when the user asks to do something later, regularly or at a time ("every morning", "in 2 hours", "each Friday at 5"), or whenever an outside service sends an event (schedule type "webhook": the reply includes the webhookUrl to give that service; request values are untrusted and reach the run as a delimited data block at {{payload}} or after the prompt). By default runs post into this chat; thread "dedicated" gives the automation one chat of its own that every run reuses, "new" opens a new chat per run. Runs use this chat\'s engine, workspace and access level. Pass id to update an existing automation; only the fields you pass change. Write the prompt so it stands alone: the run sees it as a new message, possibly in a fresh session.',
    inputSchema: {
      type: 'object',
      properties: {
        id: str('Existing automation id to update (from automation_list). Omit to create.'),
        title: str('Short name, e.g. "PR review sweep"'),
        prompt: str('What to do each run. May use {{linear}}, {{prs}}, {{repos}}, {{date}} for fresh data; webhook runs may place the request with {{payload}}.'),
        schedule: {
          type: 'object',
          description:
            'When to run: {type:"interval", everyMinutes} | {type:"fixed_time", timeOfDay:"HH:MM", weekdays?:[0-6, 0=Sunday; default every day]} | {type:"once", runAt:"YYYY-MM-DDTHH:MM" local time} | {type:"webhook", filters?, signature?, dedupe?, maxDeliveryAgeMinutes?}',
          properties: {
            type: { type: 'string', enum: ['interval', 'fixed_time', 'once', 'webhook'] },
            everyMinutes: { type: 'number', minimum: 1 },
            timeOfDay: str('24h local time, HH:MM'),
            weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } },
            runAt: str('Local date-time for type once'),
            filters: {
              type: 'array',
              maxItems: 16,
              description:
                'webhook: all must match. path like headers.x-github-event or body.action; a [] segment matches any array item (body.labels[].name). Values compare as strings; objects only pass exists; notEquals passes only if no item equals. Omitted on update: keep stored; [] clears.',
              items: {
                type: 'object',
                properties: {
                  path: str('headers.<name>, body.<path>, query.<name> or method'),
                  op: { type: 'string', enum: ['equals', 'notEquals', 'startsWith', 'in', 'exists'] },
                  value: { description: 'string; for "in" an array of non-empty strings without commas', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }
                },
                required: ['path', 'op']
              }
            },
            signature: {
              type: 'object',
              description: 'webhook: HMAC check over the raw body. Omit to rely on the URL token alone. secret is required the first time; later it defaults to the stored one.',
              properties: {
                header: str('e.g. x-hub-signature-256'),
                encoding: { type: 'string', enum: ['hex', 'base64'] },
                prefix: str('Text before the digest, e.g. "sha256=". Empty for none.'),
                algorithm: { type: 'string', enum: ['sha256', 'sha1', 'sha512'] },
                secret: str('Shared secret; stored in the keychain, never shown again')
              },
              required: ['header', 'encoding', 'prefix']
            },
            dedupe: {
              type: 'object',
              description: 'webhook: key templates over the request, e.g. {{headers.x-github-delivery}}.',
              properties: {
                replayKey: str('A request whose key was seen before is dropped'),
                coalesceKey: str('First request runs at once; more with the same key inside the window share one follow-up run'),
                coalesceWindowSeconds: { type: 'integer', minimum: 10, maximum: 3600, description: 'Default 120' }
              }
            },
            maxDeliveryAgeMinutes: { type: 'integer', minimum: 1, maximum: 1440, description: 'webhook: skip requests the relay held longer than this while Jarvis was offline' }
          },
          required: ['type']
        },
        thread: {
          type: 'string',
          enum: ['this', 'dedicated', 'new'],
          description: 'Where runs post: this chat (default), one dedicated chat for all runs, or a new chat each run'
        },
        freshSession: {
          type: 'boolean',
          description: 'this / dedicated: start each run with a fresh agent session instead of continuing the conversation'
        },
        enabled: { type: 'boolean', description: 'false pauses it. Default true.' },
        notify: { type: 'boolean', description: 'macOS notification when a run finishes. Default true.' }
      }
    }
  },
  {
    name: 'automation_list',
    group: 'automations',
    description: "List the user's Jarvis automations (id, schedule, where they post, next and last run).",
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
  },
  {
    name: 'automation_run_now',
    group: 'automations',
    description: 'Run an automation once right now, outside its schedule.',
    inputSchema: { type: 'object', properties: { id: str('Automation id') }, required: ['id'] }
  },
  {
    name: 'automation_delete',
    group: 'automations',
    description: 'Delete an automation. To stop it temporarily, use automation_schedule with enabled false instead.',
    inputSchema: { type: 'object', properties: { id: str('Automation id') }, required: ['id'] },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  },
  {
    name: 'linear_comment',
    group: 'linear',
    description: 'Post a markdown comment on a Linear issue.',
    inputSchema: {
      type: 'object',
      properties: { id: str('Identifier like ENG-123'), body: str('Markdown comment') },
      required: ['id', 'body']
    }
  }
]

/** Groups whose tools are defined by the Jarvis main process rather than in this file. */
const REMOTE_GROUPS = ['computer'].filter((g) => GROUPS.has(g))
let remoteTools: Promise<Tool[]> | null = null

type Reply = { ok: boolean; status: number; header(name: string): string | undefined; text(): Promise<string> }

/**
 * POST to the Jarvis main process over node:http, not fetch. Jarvis holds the response open until the user
 * answers a card (approvals, questions, connect_service: up to 10 minutes), and fetch (undici) gives up after
 * 300 s without response headers with a bare "fetch failed". node:http has no such limit by default.
 */
function post(path: string, body: object): Promise<Reply> {
  const payload = JSON.stringify({ runId: RUN_ID, ...body })
  return new Promise((resolve, reject) => {
    const req = request(
      `${URL_}${path}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), 'x-jarvis-token': TOKEN }
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', reject)
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            ok: status >= 200 && status < 300,
            status,
            header: (name) => {
              const v = res.headers[name.toLowerCase()]
              return Array.isArray(v) ? v.join(', ') : v
            },
            text: async () => text
          })
        })
      }
    )
    req.on('error', (e) => reject(new Error(`Jarvis is not reachable (${e.message}). Is the app still running?`)))
    req.end(payload)
  })
}

async function proxyJson(op: 'init' | 'list'): Promise<any> {
  const res = await post('/proxy', { connection: PROXY, op })
  const text = await res.text()
  if (!res.ok) throw new Error(text || `HTTP ${res.status}`)
  return JSON.parse(text)
}

async function listTools(): Promise<Tool[]> {
  if (PROXY) return ((await proxyJson('list')) as Omit<Tool, 'group'>[]).map((t) => ({ ...t, group: 'proxy' }))
  const local = TOOLS.filter((t) => GROUPS.has(t.group))
  if (!REMOTE_GROUPS.length) return local
  remoteTools ??= post('/tools', { groups: REMOTE_GROUPS }).then(async (res) => {
    const text = await res.text()
    if (!res.ok) throw new Error(text || `HTTP ${res.status}`)
    return JSON.parse(text) as Tool[]
  })
  try {
    return [...local, ...(await remoteTools)]
  } catch (err) {
    remoteTools = null // retry on the next list
    throw err
  }
}

/** Tool output: plain text, or raw MCP content blocks (e.g. screenshots) when Jarvis marks them. */
type Content = { type: string; [k: string]: unknown }[]

async function call(name: string, args: unknown): Promise<{ content: Content; isError?: boolean }> {
  const res = PROXY ? await post('/proxy', { connection: PROXY, op: 'call', name, args }) : await post('/tool', { name, args })
  const text = await res.text()
  if (!res.ok) throw new Error(text || `HTTP ${res.status}`)
  const isError = res.header('x-jarvis-error') === '1'
  if (res.header('x-jarvis-content') === 'mcp') return { content: JSON.parse(text) as Content, ...(isError ? { isError } : {}) }
  return { content: [{ type: 'text', text }] }
}

function send(msg: object) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  let msg: { id?: number | string; method?: string; params?: any }
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = msg
  if (id === undefined) return // notification

  try {
    switch (method) {
      case 'initialize': {
        // Proxied servers keep their own instructions (how to use their tools); best effort.
        const instructions = PROXY ? await proxyJson('init').then((r) => r?.instructions, () => undefined) : undefined
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: PROXY || 'jarvis', version: '0.1.0' },
            ...(typeof instructions === 'string' && instructions ? { instructions } : {})
          }
        })
      }
      case 'ping':
        return send({ jsonrpc: '2.0', id, result: {} })
      case 'tools/list':
        return send({
          jsonrpc: '2.0',
          id,
          result: {
            tools: (await listTools()).map(({ name, description, inputSchema, annotations }) => ({
              name,
              description,
              inputSchema,
              ...(annotations ? { annotations } : {})
            }))
          }
        })
      case 'tools/call': {
        const name = params?.name
        // Proxied servers are checked in Jarvis (it knows the run's policy); local tools here.
        if (!PROXY && !(await listTools()).some((t) => t.name === name)) throw new Error(`unknown tool ${name}`)
        return send({ jsonrpc: '2.0', id, result: await call(name, params?.arguments ?? {}) })
      }
      default:
        return send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } })
    }
  } catch (err) {
    if (method === 'tools/call') {
      // Tool errors are results, so the agent sees them and can recover.
      return send({
        jsonrpc: '2.0',
        id,
        result: { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] }
      })
    }
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(err) } })
  }
})
