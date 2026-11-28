// Pure helpers for REST API connections (no Electron imports, so scripts can test them).

/**
 * Where an api_request goes: always inside the connection's base URL (same origin, under its base path), so a
 * key can never be sent anywhere else, whatever path the agent passes.
 */
export function apiTarget(base: string, path: unknown, query?: unknown): URL {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//'))
    throw new Error('path must start with "/" and is relative to the API\'s base URL')
  const b = new URL(base)
  const basePath = b.pathname.replace(/\/+$/, '')
  const u = new URL(b.origin + basePath + path)
  if (u.origin !== b.origin || !(u.pathname === basePath || u.pathname.startsWith(`${basePath}/`)))
    throw new Error(`path must stay inside ${base}`)
  if (query && typeof query === 'object' && !Array.isArray(query)) {
    for (const [k, v] of Object.entries(query as Record<string, unknown>)) {
      for (const item of Array.isArray(v) ? v : [v]) {
        if (item !== undefined && item !== null) u.searchParams.append(k, String(item))
      }
    }
  }
  u.hash = ''
  return u
}

/** Who a key belongs to, from a "who am I" answer ({email}, {user:{…}}, {data:{…}}). Display only. */
export function apiAccount(body: string): string | undefined {
  try {
    const json = JSON.parse(body)
    for (const o of [json, json?.user, json?.data, json?.viewer]) {
      const who = o?.email ?? o?.username ?? o?.handle ?? o?.login ?? o?.name
      if (typeof who === 'string' && who) return who.slice(0, 80)
    }
  } catch {
    /* not JSON */
  }
  return undefined
}
