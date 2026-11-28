/**
 * Services Jarvis knows how to connect by name, so nobody has to look up an endpoint or guess what is needed.
 *
 * Each entry lists the ways to connect it, preferred first. Jarvis turns them into the options of the connect
 * card: what you click or paste, where a key comes from, and what happens next. `mcp` methods are probed when
 * the card is built, so the card only offers what the server really accepts today (OAuth sign-in, or a key).
 *
 * Pure data, no Electron imports: scripts/onboarding-test.mts checks it, and `--live` probes every endpoint.
 */

export interface KeyHelp {
  /** What the thing is called at the service, e.g. "Personal access token". */
  label: string
  /** Page where the user creates it. */
  createUrl: string
  /** Shortest path to a key, one step per line. */
  steps: string[]
  placeholder?: string
}

export type ConnectMethod =
  /**
   * Remote MCP server. Probed: OAuth sign-in where Jarvis can register itself, otherwise a key (`key` says
   * where to get one). `auth: 'token'` skips the probe and always offers the key.
   */
  | { via: 'mcp'; url: string; auth?: 'token'; header?: string; key?: KeyHelp }
  /** Plain REST/HTTP API behind a key. Agents call it with api_request; Jarvis adds the key. */
  | { via: 'api'; baseUrl: string; header?: string; test?: string; docs: string; key: KeyHelp }
  /** Something Jarvis already has a first-class integration for. */
  | { via: 'builtin'; id: 'linear'; key: KeyHelp }
  /** Log in once in Jarvis's browser; agents use the site through the browser tool. */
  | { via: 'browser'; url: string }

export interface Service {
  id: string
  name: string
  aliases?: string[]
  /** What agents can do once it is connected (shown in the card). */
  what: string
  /** Where the user logs in on the web: the fallback when nothing else works. */
  site: string
  methods: ConnectMethod[]
  /** Already usable through a CLI on this Mac when that CLI is signed in. */
  cli?: 'gh'
}

const mcp = (url: string): ConnectMethod => ({ via: 'mcp', url })

export const SERVICES: Service[] = [
  {
    id: 'figma',
    name: 'Figma',
    aliases: ['figjam', 'figma design'],
    what: 'Read your design files, frames, components and variables, and turn designs into code.',
    site: 'https://www.figma.com',
    methods: [
      mcp('https://mcp.figma.com/mcp'),
      {
        via: 'api',
        baseUrl: 'https://api.figma.com',
        header: 'X-Figma-Token',
        test: '/v1/me',
        docs: 'https://developers.figma.com/docs/rest-api/',
        key: {
          label: 'Personal access token',
          createUrl: 'https://help.figma.com/hc/en-us/articles/8085703771159-Manage-personal-access-tokens',
          steps: [
            'In Figma, open Settings → Security.',
            'Under "Personal access tokens", choose "Generate new token".',
            'Give it read access to file content (and anything else you want me to see), then copy it.'
          ],
          placeholder: 'figd_…'
        }
      }
    ]
  },
  {
    id: 'notion',
    name: 'Notion',
    what: 'Search, read, create and update your pages and databases.',
    site: 'https://www.notion.so',
    methods: [mcp('https://mcp.notion.com/mcp')]
  },
  {
    id: 'linear',
    name: 'Linear',
    what: 'Your issues in the workbench, ticket sync, and agents that read, move and comment on issues.',
    site: 'https://linear.app',
    methods: [
      {
        via: 'builtin',
        id: 'linear',
        key: {
          label: 'Personal API key',
          createUrl: 'https://linear.app/settings/account/security',
          steps: ['In Linear, open Settings → Security & access.', 'Under "Personal API keys", create a key and copy it.'],
          placeholder: 'lin_api_…'
        }
      },
      mcp('https://mcp.linear.app/mcp')
    ]
  },
  {
    id: 'github',
    name: 'GitHub',
    what: 'Repos, pull requests, issues, reviews and Actions.',
    site: 'https://github.com',
    cli: 'gh',
    methods: [
      {
        via: 'mcp',
        url: 'https://api.githubcopilot.com/mcp/',
        auth: 'token',
        key: {
          label: 'Personal access token',
          createUrl: 'https://github.com/settings/personal-access-tokens/new',
          steps: [
            'Create a fine-grained token on GitHub.',
            'Pick the repositories I may see and the permissions you want me to have (read-only is fine to start).',
            'Generate it and copy the token.'
          ],
          placeholder: 'github_pat_…'
        }
      }
    ]
  },
  {
    id: 'slack',
    name: 'Slack',
    what: 'Read and write in your workspace through the browser (Slack only gives API access to registered apps).',
    site: 'https://app.slack.com',
    methods: [{ via: 'browser', url: 'https://app.slack.com' }]
  },
  {
    id: 'atlassian',
    name: 'Jira & Confluence',
    aliases: ['jira', 'confluence', 'atlassian'],
    what: 'Search, read, create and update Jira issues and Confluence pages.',
    site: 'https://www.atlassian.com',
    methods: [mcp('https://mcp.atlassian.com/v1/mcp')]
  },
  {
    id: 'sentry',
    name: 'Sentry',
    what: 'Look up errors, issues, traces and releases in your projects.',
    site: 'https://sentry.io',
    methods: [mcp('https://mcp.sentry.dev/mcp')]
  },
  {
    id: 'vercel',
    name: 'Vercel',
    what: 'Projects, deployments, build and runtime logs, domains.',
    site: 'https://vercel.com',
    methods: [
      mcp('https://mcp.vercel.com'),
      {
        via: 'api',
        baseUrl: 'https://api.vercel.com',
        test: '/v2/user',
        docs: 'https://vercel.com/docs/rest-api',
        key: {
          label: 'Access token',
          createUrl: 'https://vercel.com/account/settings/tokens',
          steps: ['Open Account Settings → Tokens on Vercel.', 'Create a token (pick the team scope you want me to see) and copy it.']
        }
      }
    ]
  },
  {
    id: 'stripe',
    name: 'Stripe',
    what: 'Customers, payments, subscriptions, invoices and the Stripe docs.',
    site: 'https://dashboard.stripe.com',
    methods: [
      mcp('https://mcp.stripe.com'),
      {
        via: 'mcp',
        url: 'https://mcp.stripe.com',
        auth: 'token',
        key: {
          label: 'Restricted API key',
          createUrl: 'https://dashboard.stripe.com/apikeys',
          steps: [
            'Open Developers → API keys in the Stripe dashboard.',
            'Create a restricted key with only the permissions you want me to have (read-only is a good start).',
            'Copy the key.'
          ],
          placeholder: 'rk_live_…'
        }
      }
    ]
  },
  {
    id: 'supabase',
    name: 'Supabase',
    what: 'Projects, tables, SQL, logs and edge functions.',
    site: 'https://supabase.com/dashboard',
    methods: [mcp('https://mcp.supabase.com/mcp')]
  },
  {
    id: 'cloudflare',
    name: 'Cloudflare',
    what: 'Workers, DNS, R2, D1 and the rest of your account through the Cloudflare API.',
    site: 'https://dash.cloudflare.com',
    methods: [mcp('https://mcp.cloudflare.com/mcp')]
  },
  {
    id: 'asana',
    name: 'Asana',
    what: 'Tasks, projects and comments.',
    site: 'https://app.asana.com',
    methods: [
      mcp('https://mcp.asana.com/v2/mcp'),
      {
        via: 'api',
        baseUrl: 'https://app.asana.com/api/1.0',
        test: '/users/me',
        docs: 'https://developers.asana.com/reference/rest-api-reference',
        key: {
          label: 'Personal access token',
          createUrl: 'https://app.asana.com/0/my-apps',
          steps: ['Open the Asana developer console.', 'Under "Personal access tokens", create a token and copy it.']
        }
      }
    ]
  },
  { id: 'clickup', name: 'ClickUp', what: 'Tasks, lists, docs and comments.', site: 'https://app.clickup.com', methods: [mcp('https://mcp.clickup.com/mcp')] },
  { id: 'monday', name: 'monday.com', aliases: ['monday'], what: 'Boards, items and updates.', site: 'https://monday.com', methods: [mcp('https://mcp.monday.com/mcp')] },
  { id: 'todoist', name: 'Todoist', what: 'Tasks, projects and due dates.', site: 'https://app.todoist.com', methods: [mcp('https://ai.todoist.net/mcp')] },
  { id: 'airtable', name: 'Airtable', what: 'Bases, tables and records.', site: 'https://airtable.com', methods: [mcp('https://mcp.airtable.com/mcp')] },
  { id: 'canva', name: 'Canva', what: 'Find, read and create designs.', site: 'https://www.canva.com', methods: [mcp('https://mcp.canva.com/mcp')] },
  { id: 'miro', name: 'Miro', what: 'Read and edit boards.', site: 'https://miro.com', methods: [mcp('https://mcp.miro.com')] },
  { id: 'webflow', name: 'Webflow', what: 'Sites, CMS collections and pages.', site: 'https://webflow.com', methods: [mcp('https://mcp.webflow.com/mcp')] },
  { id: 'posthog', name: 'PostHog', what: 'Insights, events, feature flags and experiments.', site: 'https://app.posthog.com', methods: [mcp('https://mcp.posthog.com/mcp')] },
  { id: 'neon', name: 'Neon', what: 'Postgres projects, branches and SQL.', site: 'https://console.neon.tech', methods: [mcp('https://mcp.neon.tech/mcp')] },
  { id: 'intercom', name: 'Intercom', what: 'Conversations, contacts and help-center content.', site: 'https://app.intercom.com', methods: [mcp('https://mcp.intercom.com/mcp')] },
  { id: 'attio', name: 'Attio', what: 'CRM records, lists and notes.', site: 'https://app.attio.com', methods: [mcp('https://mcp.attio.com/mcp')] },
  { id: 'close', name: 'Close', aliases: ['close crm'], what: 'Leads, contacts, opportunities and activities.', site: 'https://app.close.com', methods: [mcp('https://mcp.close.com/mcp')] },
  { id: 'hubspot', name: 'HubSpot', what: 'Contacts, companies and deals through the browser.', site: 'https://app.hubspot.com', methods: [{ via: 'browser', url: 'https://app.hubspot.com' }] },
  { id: 'calendly', name: 'Calendly', what: 'Event types, availability and scheduled meetings.', site: 'https://calendly.com', methods: [mcp('https://mcp.calendly.com')] },
  { id: 'granola', name: 'Granola', what: 'Your meeting notes and transcripts.', site: 'https://www.granola.ai', methods: [mcp('https://mcp.granola.ai/mcp')] },
  { id: 'dropbox', name: 'Dropbox', what: 'Search and read files and folders.', site: 'https://www.dropbox.com', methods: [mcp('https://mcp.dropbox.com/mcp')] },
  { id: 'box', name: 'Box', what: 'Files and folders through the browser.', site: 'https://app.box.com', methods: [{ via: 'browser', url: 'https://app.box.com' }] },
  { id: 'zapier', name: 'Zapier', what: 'Run the actions you enabled in Zapier across thousands of apps.', site: 'https://zapier.com', methods: [mcp('https://mcp.zapier.com/api/mcp/mcp')] },
  { id: 'paypal', name: 'PayPal', what: 'Invoices, orders, transactions and disputes.', site: 'https://www.paypal.com', methods: [mcp('https://mcp.paypal.com/mcp')] },
  { id: 'huggingface', name: 'Hugging Face', aliases: ['hf'], what: 'Search models, datasets, Spaces and papers.', site: 'https://huggingface.co', methods: [mcp('https://huggingface.co/mcp')] },
  { id: 'context7', name: 'Context7', what: 'Up-to-date documentation for libraries and frameworks.', site: 'https://context7.com', methods: [mcp('https://mcp.context7.com/mcp')] }
]

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\.(com|app|io|so|dev|ai)\b/g, '')
    .replace(/[^a-z0-9]+/g, '')

/** Find a service by what the user (or the agent) called it: "Figma", "figma.com", "Jira". */
export function findService(name: string): Service | undefined {
  const n = norm(name)
  if (!n) return undefined
  return SERVICES.find((s) => s.id === n || norm(s.name) === n || s.aliases?.some((a) => norm(a) === n))
}

/** Names agents may pass to connect_service, for the system prompt. */
export const SERVICE_NAMES = SERVICES.map((s) => s.name)
