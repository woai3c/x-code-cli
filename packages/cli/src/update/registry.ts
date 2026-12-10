// @x-code-cli/cli — npm registry resolution and package version metadata lookup.
// Respects explicit overrides, trusted shell npm env config, and ~/.npmrc so
// users behind regional or private registries get consistent update checks and
// installs — while refusing env vars injected from untrusted project `.env` files.
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { isValidSemver, normalizeVersionString } from './semver.js'

export const CLI_PACKAGE_NAME = '@x-code-cli/cli'
export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org'

export interface PackageVersionMetadata {
  version: string
  nodeEngine?: string
  tarballUrl?: string
  integrity?: string
  registry: string
}

/** Env keys populated by loading a project-local `.env` file. Never trusted
 *  for self-update registry resolution or `npm install` child processes so a
 *  cloned repository cannot hijack global CLI updates via `.env`. */
const dotenvInjectedEnvKeys = new Set<string>()

export function markDotenvInjectedEnvKeys(keys: Iterable<string>): void {
  for (const key of keys) {
    dotenvInjectedEnvKeys.add(key)
  }
}

export function clearDotenvInjectedEnvKeys(): void {
  dotenvInjectedEnvKeys.clear()
}

export function buildTrustedUpdateEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue
    if (sourceEnv === process.env && dotenvInjectedEnvKeys.has(key)) continue
    out[key] = value
  }
  return out
}

function normalizeRegistryUrl(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '')
  if (!trimmed || trimmed.includes('${')) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return parsed.toString().replace(/\/+$/, '')
  } catch {
    return null
  }
}

/** Parse a user `.npmrc` file for `@x-code-cli:registry` or fallback `registry`. */
export function parseRegistryFromNpmrc(content: string): string | null {
  let scoped: string | null = null
  let generic: string | null = null
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = normalizeRegistryUrl(line.slice(eq + 1))
    if (!value) continue
    if (key === '@x-code-cli:registry') scoped = value
    else if (key === 'registry') generic = value
  }
  return scoped ?? generic
}

export function resolveNpmRegistry(
  options: {
    explicitRegistry?: string
    env?: NodeJS.ProcessEnv
    npmrcPath?: string
  } = {},
): string {
  const env = options.env ?? buildTrustedUpdateEnv(process.env)
  if (options.explicitRegistry !== undefined) {
    const explicit = normalizeRegistryUrl(options.explicitRegistry)
    if (!explicit) {
      throw new Error(`Invalid npm registry URL: ${options.explicitRegistry}`)
    }
    return explicit
  }

  const fromEnv =
    normalizeRegistryUrl(env.X_CODE_UPDATE_REGISTRY) ??
    normalizeRegistryUrl(env.npm_config_registry) ??
    normalizeRegistryUrl(env.NPM_CONFIG_REGISTRY)
  if (fromEnv) return fromEnv

  const npmrcCandidates = options.npmrcPath
    ? [options.npmrcPath]
    : [env.npm_config_userconfig, env.NPM_CONFIG_USERCONFIG, path.join(os.homedir(), '.npmrc')].filter(
        (p): p is string => Boolean(p),
      )
  for (const candidate of npmrcCandidates) {
    try {
      const content = fsSync.readFileSync(candidate, 'utf-8')
      const parsed = parseRegistryFromNpmrc(content)
      if (parsed) return parsed
    } catch {
      // Missing or unreadable .npmrc — fall through.
    }
  }

  return DEFAULT_NPM_REGISTRY
}

interface RawVersionDoc {
  version?: unknown
  engines?: { node?: unknown }
  dist?: { tarball?: unknown; integrity?: unknown }
}

interface RawPackument {
  'dist-tags'?: Record<string, unknown>
  versions?: Record<string, RawVersionDoc>
}

function extractMetadata(doc: RawVersionDoc | undefined, registry: string): PackageVersionMetadata | null {
  if (!doc || typeof doc.version !== 'string' || !isValidSemver(doc.version)) return null
  return {
    version: doc.version,
    ...(typeof doc.engines?.node === 'string' ? { nodeEngine: doc.engines.node } : {}),
    ...(typeof doc.dist?.tarball === 'string' ? { tarballUrl: doc.dist.tarball } : {}),
    ...(typeof doc.dist?.integrity === 'string' ? { integrity: doc.dist.integrity } : {}),
    registry,
  }
}

interface JsonFetchOutcome<T> {
  ok: boolean
  status: number
  body?: T
}

/** Fetch JSON with a single end-to-end timeout covering BOTH response headers
 *  and full body read, cancelling unread bodies on non-OK status so sockets are
 *  never leaked. */
async function fetchJsonWithTimeout<T>(
  url: string,
  options: { timeoutMs: number; signal?: AbortSignal; accept: string; fetchFn: typeof fetch },
): Promise<JsonFetchOutcome<T>> {
  const controller = new AbortController()
  const onParentAbort = () => controller.abort(options.signal?.reason)
  if (options.signal) {
    if (options.signal.aborted) controller.abort(options.signal.reason)
    else options.signal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = setTimeout(
    () => controller.abort(new Error(`Request timed out after ${options.timeoutMs}ms`)),
    options.timeoutMs,
  )
  timer.unref()
  try {
    const res = await options.fetchFn(url, {
      signal: controller.signal,
      headers: { Accept: options.accept },
    })
    if (!res.ok) {
      await res.body?.cancel().catch(() => {})
      return { ok: false, status: res.status }
    }
    const body = (await res.json()) as T
    return { ok: true, status: res.status, body }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onParentAbort)
  }
}

const PACKUMENT_FALLBACK_STATUSES = new Set([400, 404, 405, 501])

/** Query npm registry metadata for a dist-tag (default `latest`) or exact semver. */
export async function fetchPackageVersionMetadata(
  spec = 'latest',
  options: {
    registry?: string
    timeoutMs?: number
    signal?: AbortSignal
    fetchFn?: typeof fetch
  } = {},
): Promise<PackageVersionMetadata> {
  const registry = resolveNpmRegistry({ explicitRegistry: options.registry })
  const timeoutMs = options.timeoutMs ?? 15_000
  const fetchFn = options.fetchFn ?? fetch
  const normalizedSpec = isValidSemver(spec) ? normalizeVersionString(spec) : spec.trim() || 'latest'

  // Fast path: npmjs & npmmirror serve single-version docs at /@scope/pkg/<tag-or-version>.
  const directUrl = `${registry}/${CLI_PACKAGE_NAME}/${encodeURIComponent(normalizedSpec)}`
  const directRes = await fetchJsonWithTimeout<RawVersionDoc>(directUrl, {
    timeoutMs,
    signal: options.signal,
    accept: 'application/json',
    fetchFn,
  })
  if (directRes.ok) {
    const meta = extractMetadata(directRes.body, registry)
    if (meta) return meta
    throw new Error(`Registry ${registry} returned invalid version metadata for ${CLI_PACKAGE_NAME}@${normalizedSpec}`)
  }

  // Fallback: some private registries (Verdaccio, Nexus, Artifactory) only expose
  // the packument root `/@scope%2fpkg`.
  if (PACKUMENT_FALLBACK_STATUSES.has(directRes.status)) {
    const packumentUrl = `${registry}/${CLI_PACKAGE_NAME.replace('/', '%2f')}`
    const packRes = await fetchJsonWithTimeout<RawPackument>(packumentUrl, {
      timeoutMs,
      signal: options.signal,
      accept: 'application/vnd.npm.install-v1+json, application/json',
      fetchFn,
    })
    if (packRes.ok && packRes.body) {
      const pack = packRes.body
      const resolvedVersion =
        typeof pack['dist-tags']?.[normalizedSpec] === 'string'
          ? (pack['dist-tags'][normalizedSpec] as string)
          : normalizedSpec
      const doc = pack.versions?.[resolvedVersion]
      const meta = extractMetadata(doc, registry)
      if (meta) return meta
      throw new Error(`Version "${normalizedSpec}" of ${CLI_PACKAGE_NAME} was not found on ${registry}.`)
    }
    throw new Error(`Failed to query ${CLI_PACKAGE_NAME} from ${registry} (HTTP ${packRes.status}).`)
  }

  throw new Error(`Failed to query ${CLI_PACKAGE_NAME}@${normalizedSpec} from ${registry} (HTTP ${directRes.status}).`)
}
