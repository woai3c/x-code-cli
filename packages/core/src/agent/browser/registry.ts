// @x-code-cli/core — Managed browser MCP bootstrap
//
// The one-shot root visual check and the interactive `browser` sub-agent share
// a real browser driven through @playwright/mcp. The server stays in a PRIVATE
// McpRegistry — never the global one the main loop holds — so the full browser
// tool set stays out of the main system prompt and every unrelated agent. The
// root can only reach it through its narrow browserVisualCheck orchestrator.
//
// By default (`mode: 'attach'`), X-Code connects to the user's already-open
// Chrome or Edge browser via remote debugging so existing signed-in sessions
// (SSO, cookies, 2FA) are reused without opening a blank browser. Disconnecting
// an attached CDP session closes only the WebSocket — never the user's browser.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { type BrowserConfig, loadUserConfig } from '../../config/index.js'
import { buildCallableName } from '../../mcp/name-mangling.js'
import { McpPermissionStore } from '../../mcp/permissions.js'
import { McpRegistry, connectOneServer } from '../../mcp/registry.js'
import type { McpServerConfig, McpToolEntry } from '../../mcp/types.js'
import { debugLog, errorMessage } from '../../utils/index.js'
import { browserChannelLabel, formatAttachSetupHint, probeRunningBrowser } from './detect.js'
import { sanitizeBrowserDiagnostic } from './diagnostics.js'
import { acquireBrowserProfileLease } from './profile-lease.js'

/** Browser tools we NEVER expose to the agent. `browser_run_code_unsafe` runs
 *  arbitrary Node code (fs access and all) inside the MCP server process — it
 *  bypasses the browser agent's sandbox (which deliberately denies shell /
 *  writeFile / edit) and, in testing, the model kept falling into it to brute-
 *  force tasks instead of using the snapshot/screenshot tools. The visual-check
 *  orchestrator uses one hard-coded invocation privately to close its stable
 *  Playwright Page handle; no model or page content can supply that code. */
const EXCLUDED_BROWSER_TOOLS = new Set(['browser_run_code_unsafe'])
/** When attached to the user's running browser (CDP or extension), also hide
 *  `browser_close` so the agent cannot disconnect the shared session or try to
 *  tear down the browser context. */
const ATTACHED_EXCLUDED_BROWSER_TOOLS = new Set(['browser_run_code_unsafe', 'browser_close'])
const PRIVATE_BROWSER_CODE_TOOL = 'browser_run_code_unsafe'
const TAB_CLEANUP_MARKER = '__X_CODE_VISUAL_TAB_CLEANUP__:'
const TAB_PREPARED_MARKER = '__X_CODE_VISUAL_TAB_PREPARED__:'
const TAB_OWNED_MARKER = '__X_CODE_VISUAL_TAB_OWNED__:'

/** Browser tools that stay available but are NOT pre-approved and require
 *  per-call confirmation on "yes". `browser_evaluate` runs arbitrary JS in the
 *  page (can read cookies/localStorage and issue authenticated requests);
 *  `browser_file_upload` can read local files and send them to a remote page. */
const SENSITIVE_BROWSER_TOOLS = new Set(['browser_evaluate', 'browser_file_upload'])
const REDACTED_URL_PARAMS =
  'access_token,api_key,auth,authorization,code,cookie,credential,jwt,key,password,passwd,secret,session,sessionid,signature,token'
export const PLAYWRIGHT_MCP_VERSION = '0.0.88'
export const PLAYWRIGHT_MCP_PACKAGE = `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`

const NPM_BOOTSTRAP_ENV_KEYS = [
  'npm_config_registry',
  'NPM_CONFIG_REGISTRY',
  'npm_config_cache',
  'NPM_CONFIG_CACHE',
  'TMPDIR',
] as const

export type BrowserLaunchMode = 'attached' | 'extension' | 'managed' | 'isolated' | 'custom'
export type BrowserUsePurpose = 'interactive' | 'visual-check'

export interface GetBrowserMcpOptions {
  purpose?: BrowserUsePurpose
  onProgress?: (message: string) => void
}

export interface BrowserMcpStatus {
  connected: boolean
  launchMode?: BrowserLaunchMode
  attachedChannel?: string
  cdpEndpoint?: string
  fallbackFromAttach?: boolean
  toolCount?: number
}

export interface BrowserServerConfigOverrides {
  launchMode?: BrowserLaunchMode
  cdpEndpoint?: string
  forceHeadless?: boolean
  /** Verified local cli.js path for the exact pinned @playwright/mcp release.
   *  When supplied, launches directly via Node with zero npx network calls. */
  cachedCliPath?: string
}

/** Locate an already-cached exact-version `@playwright/mcp` CLI entrypoint in
 *  the local npm `_npx` cache. Running it directly via `node` avoids `npx`'s
 *  per-invocation registry revalidation request (which hangs behind proxies or
 *  when offline) and cuts startup from seconds to ~200 ms. */
export function resolveCachedPlaywrightMcpCli(
  options: {
    cacheDir?: string
    homedir?: string
    env?: NodeJS.ProcessEnv
    platform?: NodeJS.Platform
  } = {},
): string | undefined {
  const platform = options.platform ?? process.platform
  const home = options.homedir ?? os.homedir()
  const env = options.env ?? process.env
  const candidates: string[] = []
  if (options.cacheDir) candidates.push(options.cacheDir)
  if (env.npm_config_cache) candidates.push(env.npm_config_cache)
  if (env.NPM_CONFIG_CACHE) candidates.push(env.NPM_CONFIG_CACHE)
  if (platform === 'win32') {
    candidates.push(path.join(env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'npm-cache'))
  } else {
    candidates.push(path.join(home, '.npm'))
  }

  const seen = new Set<string>()
  for (const cacheRoot of candidates) {
    if (!cacheRoot || seen.has(cacheRoot)) continue
    seen.add(cacheRoot)
    const npxDir = path.join(cacheRoot, '_npx')
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(npxDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const pkgDir = path.join(npxDir, entry.name, 'node_modules', '@playwright', 'mcp')
      const pkgJsonPath = path.join(pkgDir, 'package.json')
      const cliPath = path.join(pkgDir, 'cli.js')
      const corePkgPath = path.join(npxDir, entry.name, 'node_modules', 'playwright-core', 'package.json')
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as { name?: unknown; version?: unknown }
        if (pkg.name !== '@playwright/mcp' || pkg.version !== PLAYWRIGHT_MCP_VERSION) continue
        if (fs.statSync(cliPath).isFile() && fs.statSync(corePkgPath).isFile()) {
          return cliPath
        }
      } catch {
        // Ignore incomplete or unreadable cache entries.
      }
    }
  }
  return undefined
}

function npmBootstrapEnv(sourceEnv: NodeJS.ProcessEnv = process.env): Record<string, string> | undefined {
  const env: Record<string, string> = {}
  for (const key of NPM_BOOTSTRAP_ENV_KEYS) {
    const val = sourceEnv[key]?.trim()
    if (val && !val.startsWith('()')) env[key] = val
  }
  return Object.keys(env).length > 0 ? env : undefined
}

let managedOutputDirectory: string | undefined

function browserOutputDirectory(): string {
  if (!managedOutputDirectory) {
    // A random per-process directory avoids cross-workspace filename collisions
    // and predictable /tmp paths. The OS temp directory owns eventual cleanup.
    managedOutputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'x-code-browser-'))
  } else {
    // A cache cleaner may remove the directory while a long-lived CLI is idle.
    fs.mkdirSync(managedOutputDirectory, { recursive: true, mode: 0o700 })
  }
  if (process.platform !== 'win32') fs.chmodSync(managedOutputDirectory, 0o700)
  return managedOutputDirectory
}

function inferServerLaunchMode(cfg: BrowserConfig, overrides?: BrowserServerConfigOverrides): BrowserLaunchMode {
  if (cfg.command) return 'custom'
  if (overrides?.launchMode) return overrides.launchMode
  if (overrides?.cdpEndpoint || cfg.cdpEndpoint) return 'attached'
  if (cfg.mode === 'extension') return 'extension'
  if (cfg.mode === 'managed') return 'managed'
  if (cfg.mode === 'isolated') return 'isolated'
  return 'attached'
}

/** Build the stdio config that launches the browser MCP. A `command` override
 *  wins (advanced: offline / pinned version / custom server). Otherwise default
 *  to a tested, pinned @playwright/mcp release so an automatic visual check
 *  cannot silently execute a different package version between sessions.
 *  On Windows, npx must run through cmd.exe — spawning the bare `npx` shim
 *  fails (it resolves to `npx.cmd`).
 *
 *  Unless cfg.vision is false, `--caps vision` adds coordinate-mouse tools on
 *  top of the accessibility tree (browser_take_screenshot itself is core). A
 *  command override owns its complete argv and therefore ignores this setting. */
export function buildBrowserServerConfig(
  cfg: BrowserConfig,
  overrides?: BrowserServerConfigOverrides,
): McpServerConfig {
  // Generous first-connect timeout: a cold npx may download @playwright/mcp and
  // then launch or attach to a browser (including a Chrome allow prompt).
  const timeout = 120_000
  if (cfg.command) {
    return { command: cfg.command, args: cfg.args ?? [], timeout }
  }
  const launchMode = inferServerLaunchMode(cfg, overrides)
  const mcpArgs: string[] = []

  if (launchMode === 'attached') {
    const endpoint = overrides?.cdpEndpoint ?? cfg.cdpEndpoint ?? `remote-debugging://${cfg.browser ?? 'chrome'}`
    mcpArgs.push('--cdp-endpoint', endpoint)
  } else if (launchMode === 'extension') {
    mcpArgs.push(
      '--extension',
      '--browser',
      cfg.browser ?? 'chrome',
      '--session-name',
      'X-Code',
      '--session-color',
      'blue',
    )
    if (cfg.profileDirName) mcpArgs.push('--profile-dir-name', cfg.profileDirName)
  } else {
    mcpArgs.push('--browser', cfg.browser ?? 'chrome')
    if (launchMode === 'isolated') mcpArgs.push('--isolated')
    if (overrides?.forceHeadless || cfg.headless) mcpArgs.push('--headless')
    // Bound the viewport so a (non-fullPage) screenshot has a capped resolution.
    // Vision-model token cost scales with image DIMENSIONS, not bytes, so a small
    // viewport is the cheapest lever against runaway screenshot tokens.
    mcpArgs.push('--viewport-size', cfg.viewport ?? '1280,800')
  }

  // Prevent untrusted pages from registering WebMCP tools into our session,
  // redact common secret query/fragment parameters before responses leave MCP,
  // and render saved snapshot/log paths as absolute paths (works across drives
  // on Windows and avoids awkward `../../../../` traversal links).
  mcpArgs.push('--no-webmcp', '--redact-url-params', REDACTED_URL_PARAMS, '--file-paths', 'absolute')

  // Keep the server capability stable across active-model changes. Coordinate
  // tools stay private and are filtered out of a browser agent that has no way
  // to interpret screenshots; launching the superset avoids restarting Chrome
  // (and losing tabs) after a later switch to a vision-capable model.
  if (cfg.vision !== false) mcpArgs.push('--caps', 'vision')

  // Saved screenshots / traces go to a temp dir, not the default `.playwright-mcp/`
  // under the CLI's cwd (which litters the user's repo).
  mcpArgs.push('--output-dir', browserOutputDirectory())

  if (overrides?.cachedCliPath) {
    return { command: process.execPath, args: [overrides.cachedCliPath, ...mcpArgs], timeout }
  }

  const npxArgs = ['--prefer-offline', '-y', PLAYWRIGHT_MCP_PACKAGE, ...mcpArgs]
  const env = npmBootstrapEnv()
  if (process.platform === 'win32') {
    return { command: 'cmd', args: ['/c', 'npx', ...npxArgs], ...(env ? { env } : {}), timeout }
  }
  return { command: 'npx', args: npxArgs, ...(env ? { env } : {}), timeout }
}

export interface BrowserMcp {
  ok: boolean
  registry: McpRegistry
  permissions: McpPermissionStore
  toolCount: number
  /** True when the connected server actually exposed coordinate vision tools. */
  vision: boolean
  /** Resolved connection mode for this live session. */
  launchMode: BrowserLaunchMode
  /** Channel name when attached via `remote-debugging://<channel>`. */
  attachedChannel?: string
  /** Resolved CDP endpoint when attached via CDP. */
  cdpEndpoint?: string
  /** True when attach was requested/defaulted and this connection fell back to
   *  an isolated/managed browser (e.g. headless visual-check fallback). */
  fallbackFromAttach?: boolean
  /** Synchronous lifecycle probe used at the cache boundary to close the
   *  remaining event-loop gap between connection setup and promise adoption. */
  isLive(): boolean
  /** Pin the MCP's current Page as the restoration target. */
  prepareVisualCheck(ownerId: string, abortSignal?: AbortSignal): Promise<boolean>
  /** Pin the MCP's current Page as this check's temporary Page, navigate it to
   *  the already-normalized URL, and verify that the final URL stays local. */
  markVisualCheckTab(ownerId: string, url: string, abortSignal?: AbortSignal): Promise<boolean>
  /** Close the pinned temporary Page and report the original Page's current
   *  MCP tab index. The caller must select that index through browser_tabs so
   *  the server's internal current-tab state is restored too. */
  finishVisualCheck(ownerId: string, abortSignal?: AbortSignal): Promise<BrowserVisualCleanup>
  error?: string
}

export interface BrowserVisualCleanup {
  closed: boolean
  originalTabIndex?: number
}

let cached: BrowserMcp | null = null
function currentCachedBrowser(): BrowserMcp | null {
  return cached
}
let generation = 0
const profileReleases = new WeakMap<BrowserMcp, () => Promise<void>>()
const pendingProfileReleases = new Set<Promise<void>>()

interface BrowserConnectAttempt {
  controller: AbortController
  promise: Promise<BrowserMcp>
  waiters: number
}

let connecting: BrowserConnectAttempt | null = null

interface ResolvedLaunchPlan {
  launchMode: BrowserLaunchMode
  serverConfig: McpServerConfig
  fallbackServerConfig?: McpServerConfig
  needsProfileLease: boolean
  attachedChannel?: string
  cdpEndpoint?: string
  fallbackFromAttach?: boolean
}

function browserFailure(error: string, launchMode: BrowserLaunchMode = 'attached'): BrowserMcp {
  return {
    ok: false,
    registry: new McpRegistry({ servers: [], tools: [], resources: [] }),
    permissions: new McpPermissionStore(),
    toolCount: 0,
    vision: false,
    launchMode,
    isLive: () => false,
    prepareVisualCheck: async () => false,
    markVisualCheckTab: async () => false,
    finishVisualCheck: async () => ({ closed: false }),
    error: sanitizeBrowserDiagnostic(error, 1_200, 'Browser unavailable'),
  }
}

function resultContainsExactString(text: string, expected: string): boolean {
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('"') || !line.endsWith('"')) continue
    try {
      if (JSON.parse(line) === expected) return true
    } catch {
      // Ignore non-result quoted lines from an MCP response.
    }
  }
  return false
}

function abortReason(signal: AbortSignal, fallback = 'Browser startup aborted'): Error {
  return signal.reason instanceof Error ? signal.reason : new DOMException(fallback, 'AbortError')
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortReason(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(abortReason(signal))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (err) => {
        cleanup()
        reject(err)
      },
    )
  })
}

function releaseBrowserProfile(browser: BrowserMcp): Promise<void> {
  const release = profileReleases.get(browser)
  if (!release) return Promise.resolve()
  const pending = release().catch((err) => {
    debugLog('browser.profile-release-failed', String(err))
  })
  pendingProfileReleases.add(pending)
  pending.then(() => {
    pendingProfileReleases.delete(pending)
  })
  return pending
}

async function closeBrowser(browser: BrowserMcp): Promise<void> {
  if (browser.ok) await browser.registry.shutdown().catch(() => undefined)
  await releaseBrowserProfile(browser)
}

function buildManagedServerConfigs(
  cfg: BrowserConfig,
  overrides: Omit<BrowserServerConfigOverrides, 'cachedCliPath'>,
): { serverConfig: McpServerConfig; fallbackServerConfig?: McpServerConfig } {
  const cachedCliPath = resolveCachedPlaywrightMcpCli()
  if (cachedCliPath) {
    return {
      serverConfig: buildBrowserServerConfig(cfg, { ...overrides, cachedCliPath }),
      fallbackServerConfig: buildBrowserServerConfig(cfg, overrides),
    }
  }
  return { serverConfig: buildBrowserServerConfig(cfg, overrides) }
}

async function resolveBrowserLaunchPlan(
  cfg: BrowserConfig,
  purpose: BrowserUsePurpose,
  abortSignal: AbortSignal,
  onProgress?: (message: string) => void,
): Promise<{ ok: true; plan: ResolvedLaunchPlan } | { ok: false; error: string }> {
  if (cfg.command) {
    return {
      ok: true,
      plan: {
        launchMode: 'custom',
        serverConfig: buildBrowserServerConfig(cfg),
        needsProfileLease: false,
      },
    }
  }

  if (cfg.cdpEndpoint) {
    return {
      ok: true,
      plan: {
        launchMode: 'attached',
        cdpEndpoint: cfg.cdpEndpoint,
        ...buildManagedServerConfigs(cfg, { launchMode: 'attached', cdpEndpoint: cfg.cdpEndpoint }),
        needsProfileLease: false,
      },
    }
  }

  const mode = cfg.mode ?? 'attach'
  if (mode === 'managed') {
    return {
      ok: true,
      plan: {
        launchMode: 'managed',
        ...buildManagedServerConfigs(cfg, { launchMode: 'managed' }),
        needsProfileLease: true,
      },
    }
  }

  if (mode === 'isolated') {
    return {
      ok: true,
      plan: {
        launchMode: 'isolated',
        ...buildManagedServerConfigs(cfg, { launchMode: 'isolated' }),
        needsProfileLease: false,
      },
    }
  }

  if (mode === 'extension') {
    return {
      ok: true,
      plan: {
        launchMode: 'extension',
        ...buildManagedServerConfigs(cfg, { launchMode: 'extension' }),
        needsProfileLease: false,
      },
    }
  }

  // `attach` (default) or `auto`: probe for an already-open Chrome/Edge with
  // remote debugging enabled so we reuse the user's real signed-in sessions.
  onProgress?.('Checking for an open browser with remote debugging...')
  const probe = await probeRunningBrowser({
    preferredChannel: cfg.browser,
    abortSignal,
  })
  if (abortSignal.aborted) throw abortReason(abortSignal)

  if (probe.detected) {
    return {
      ok: true,
      plan: {
        launchMode: 'attached',
        attachedChannel: probe.detected.channel,
        cdpEndpoint: probe.detected.cdpEndpoint,
        ...buildManagedServerConfigs(cfg, {
          launchMode: 'attached',
          cdpEndpoint: probe.detected.cdpEndpoint,
        }),
        needsProfileLease: false,
      },
    }
  }

  if (mode === 'attach') {
    if (purpose === 'visual-check') {
      return {
        ok: true,
        plan: {
          launchMode: 'isolated',
          fallbackFromAttach: true,
          ...buildManagedServerConfigs(cfg, { launchMode: 'isolated', forceHeadless: true }),
          needsProfileLease: false,
        },
      }
    }
    return {
      ok: false,
      error: formatAttachSetupHint({
        channel: cfg.browser,
        staleChannels: probe.staleChannels,
        unsupportedChannel: probe.unsupportedChannel,
      }),
    }
  }

  // `auto`: fall back to managed (or isolated headless for visual-check if managed is busy).
  return {
    ok: true,
    plan: {
      launchMode: 'managed',
      fallbackFromAttach: true,
      ...buildManagedServerConfigs(cfg, { launchMode: 'managed' }),
      needsProfileLease: true,
    },
  }
}

/** Snapshot of the current cached managed/attached browser connection. */
export function getBrowserMcpStatus(): BrowserMcpStatus {
  if (!cached || !cached.ok || !cached.isLive()) return { connected: false }
  return {
    connected: true,
    launchMode: cached.launchMode,
    ...(cached.attachedChannel ? { attachedChannel: cached.attachedChannel } : {}),
    ...(cached.cdpEndpoint ? { cdpEndpoint: cached.cdpEndpoint } : {}),
    ...(cached.fallbackFromAttach ? { fallbackFromAttach: true } : {}),
    toolCount: cached.toolCount,
  }
}

/** Connect to the browser MCP and return its private registry + permission
 *  store for the visual check or browser sub-agent. Caches a live connection
 *  for the session, de-dups concurrent first-acquires, and self-heals when the
 *  browser/server connection drops. A failed connect is NOT cached. */
export async function getBrowserMcp(
  abortSignal?: AbortSignal,
  options: GetBrowserMcpOptions = {},
): Promise<BrowserMcp> {
  if (abortSignal?.aborted) throw abortReason(abortSignal)
  const purpose = options.purpose ?? 'interactive'

  if (cached && !cached.isLive()) {
    const stale = cached
    cached = null
    await closeBrowser(stale)
  }

  if (cached) {
    if (!cached.fallbackFromAttach) return cached
    // A visual-check fallback (headless isolated) must never be handed to an
    // interactive `attach` session; also allow upgrading to an attached browser
    // once the user turns on remote debugging mid-session.
    const browserConfig = loadUserConfig().browser ?? {}
    const mode = browserConfig.mode ?? 'attach'
    if (!browserConfig.command && !browserConfig.cdpEndpoint && (mode === 'attach' || mode === 'auto')) {
      const probe = await probeRunningBrowser({ preferredChannel: browserConfig.browser, abortSignal })
      if (abortSignal?.aborted) throw abortReason(abortSignal)
      if (probe.detected) {
        const previous = cached
        cached = null
        await closeBrowser(previous)
      } else if (purpose === 'interactive' && mode === 'attach') {
        return browserFailure(
          formatAttachSetupHint({
            channel: browserConfig.browser,
            staleChannels: probe.staleChannels,
            unsupportedChannel: probe.unsupportedChannel,
          }),
          'attached',
        )
      } else {
        return cached
      }
    } else {
      return cached
    }
  }

  // A dropped stdio connection releases its profile asynchronously from the
  // SDK's onClose callback. Do not let an immediate self-heal race that unlink.
  if (pendingProfileReleases.size > 0) {
    await waitWithSignal(
      Promise.allSettled([...pendingProfileReleases]).then(() => undefined),
      abortSignal,
    )
  }

  // A previous caller may have cancelled the only in-flight cold start. Wait
  // for that subprocess to finish closing before launching its replacement;
  // attaching a fresh caller to an already-aborted attempt would return a
  // misleading failure and racing two Chrome profiles can hit a lock.
  if (connecting?.controller.signal.aborted) {
    const stale = connecting
    await stale.promise
    if (connecting === stale) connecting = null
    if (abortSignal?.aborted) throw abortReason(abortSignal)
    const refreshed = currentCachedBrowser()
    if (refreshed && !refreshed.fallbackFromAttach) return refreshed
  }

  let attempt = connecting
  if (!attempt) {
    const controller = new AbortController()
    const attemptGeneration = generation
    const created = {} as BrowserConnectAttempt
    created.controller = controller
    created.waiters = 0
    created.promise = connectBrowser(controller.signal, purpose, options.onProgress)
      .then(async (value) => {
        if (attemptGeneration !== generation || controller.signal.aborted) {
          await closeBrowser(value)
          return browserFailure('Browser startup was cancelled')
        }
        if (value.ok && !value.isLive()) {
          await closeBrowser(value)
          return browserFailure('Browser connection closed during startup; retry to reconnect')
        }
        if (value.ok) cached = value
        return value
      })
      .catch((err) => browserFailure(errorMessage(err)))
      .finally(() => {
        if (connecting === created) connecting = null
      })
    connecting = created
    attempt = created
  }

  attempt.waiters++
  let callerAborted = false
  try {
    return await waitWithSignal(attempt.promise, abortSignal)
  } catch (err) {
    callerAborted = abortSignal?.aborted === true
    throw err
  } finally {
    attempt.waiters--
    if (
      callerAborted &&
      abortSignal &&
      attempt.waiters === 0 &&
      connecting === attempt &&
      !attempt.controller.signal.aborted
    ) {
      attempt.controller.abort(abortReason(abortSignal))
    }
  }
}

function progressMessageForPlan(plan: ResolvedLaunchPlan): string {
  if (plan.launchMode === 'attached') {
    const target = plan.attachedChannel ? browserChannelLabel(plan.attachedChannel) : (plan.cdpEndpoint ?? 'browser')
    return `Connecting to open ${target} (check browser for Allow prompt if shown)...`
  }
  if (plan.launchMode === 'extension') {
    return 'Connecting via Playwright Browser Extension (approve tab group in browser)...'
  }
  if (plan.launchMode === 'isolated' && plan.fallbackFromAttach) {
    return 'Starting temporary headless browser for local visual check...'
  }
  return 'Starting Playwright MCP browser (first run may take ~20s)...'
}

async function connectBrowser(
  abortSignal: AbortSignal,
  purpose: BrowserUsePurpose,
  onProgress?: (message: string) => void,
): Promise<BrowserMcp> {
  const browserConfig = loadUserConfig().browser ?? {}
  const resolved = await resolveBrowserLaunchPlan(browserConfig, purpose, abortSignal, onProgress)
  if (!resolved.ok) return browserFailure(resolved.error, 'attached')

  let { plan } = resolved
  let profileLease: { release: () => Promise<void> } | undefined
  if (plan.needsProfileLease) {
    try {
      profileLease = await acquireBrowserProfileLease(browserConfig)
    } catch (err) {
      // In `auto` visual-check mode, fall back cleanly to headless isolated
      // instead of failing when another xc session holds the managed profile.
      if (purpose === 'visual-check' && plan.fallbackFromAttach) {
        plan = {
          launchMode: 'isolated',
          fallbackFromAttach: true,
          ...buildManagedServerConfigs(browserConfig, { launchMode: 'isolated', forceHeadless: true }),
          needsProfileLease: false,
        }
      } else {
        throw err
      }
    }
  }
  let releasePromise: Promise<void> | undefined
  const releaseProfile = () => (releasePromise ??= profileLease?.release() ?? Promise.resolve())

  try {
    onProgress?.(progressMessageForPlan(plan))
    let activeConfig = plan.serverConfig
    let result = await connectOneServer('browser', activeConfig, undefined, undefined, abortSignal)
    if (
      (result.server.status.kind === 'failed' || result.tools.length === 0) &&
      plan.fallbackServerConfig &&
      !abortSignal.aborted
    ) {
      debugLog('browser.cached-cli-fallback', 'cached Playwright MCP launch failed; retrying via npx')
      await result.server.client.close().catch(() => undefined)
      activeConfig = plan.fallbackServerConfig
      result = await connectOneServer('browser', activeConfig, undefined, undefined, abortSignal)
    }

    // Name-mangle the server's tools the same way the loader does on boot.
    // Dangerous tools are dropped here, by raw name, so they never enter the
    // registry regardless of how the callable name is mangled.
    const excludedTools =
      plan.launchMode === 'attached' || plan.launchMode === 'extension'
        ? ATTACHED_EXCLUDED_BROWSER_TOOLS
        : EXCLUDED_BROWSER_TOOLS
    const tools: McpToolEntry[] = []
    const taken = new Set<string>()
    for (const t of result.tools) {
      if (excludedTools.has(t.name)) continue
      const callable = buildCallableName('browser', t.name, taken)
      taken.add(callable)
      tools.push({
        callableName: callable,
        rawName: t.name,
        serverName: 'browser',
        description: t.description ?? '',
        inputSchema: t.inputSchema,
      })
    }

    const status = result.server.status
    if (status.kind === 'failed' || tools.length === 0) {
      const reason = sanitizeBrowserDiagnostic(
        status.kind === 'failed' ? status.error : 'the browser MCP server exposed no tools',
        600,
      )
      const tail = result.server.stderrTail
        ? ` — ${sanitizeBrowserDiagnostic(result.server.stderrTail, 300, 'no browser diagnostics reported')}`
        : ''
      debugLog('browser.connect-failed', `${reason}${tail}`)
      await result.server.client.close().catch(() => undefined)
      await releaseProfile()
      return browserFailure(`${reason}${tail}`, plan.launchMode)
    }

    const registry = new McpRegistry({
      servers: [result.server],
      tools,
      resources: [...result.resources],
      configs: new Map([['browser', activeConfig]]),
    })
    // Enabling the interactive browser agent is consent for routine navigation.
    // Sensitive tools stay unapproved and marked per-call-only so "Yes" covers
    // only one invocation instead of unlocking the rest of the session.
    const permissions = new McpPermissionStore()
    for (const t of tools) {
      if (SENSITIVE_BROWSER_TOOLS.has(t.rawName)) {
        permissions.markPerCallOnly(t.callableName)
        continue
      }
      permissions.approveForSession(t.callableName)
    }

    let connectionLive = true
    const value: BrowserMcp = {
      ok: true,
      registry,
      permissions,
      toolCount: tools.length,
      vision: tools.some((tool) => tool.rawName.startsWith('browser_mouse_')),
      launchMode: plan.launchMode,
      ...(plan.attachedChannel ? { attachedChannel: plan.attachedChannel } : {}),
      ...(plan.cdpEndpoint ? { cdpEndpoint: plan.cdpEndpoint } : {}),
      ...(plan.fallbackFromAttach ? { fallbackFromAttach: true } : {}),
      isLive: () => connectionLive,
      prepareVisualCheck: async (ownerId, signal) => {
        if (!result.tools.some((tool) => tool.name === PRIVATE_BROWSER_CODE_TOOL)) return false
        const originalKey = `x-code-visual-original:${ownerId}`
        const preparedMarker = `${TAB_PREPARED_MARKER}${ownerId}`
        const code =
          `async (page) => { const context = page.context(); ` +
          `const originalKey = Symbol.for(${JSON.stringify(originalKey)}); ` +
          `context[originalKey] = page; ` +
          `return ${JSON.stringify(preparedMarker)} }`
        try {
          const prepared = await result.server.client.callTool(PRIVATE_BROWSER_CODE_TOOL, { code }, signal)
          return !prepared.isError && resultContainsExactString(prepared.text, preparedMarker)
        } catch {
          return false
        }
      },
      markVisualCheckTab: async (ownerId, url, signal) => {
        if (!result.tools.some((tool) => tool.name === PRIVATE_BROWSER_CODE_TOOL)) return false
        const originalKey = `x-code-visual-original:${ownerId}`
        const temporaryKey = `x-code-visual-temporary:${ownerId}`
        const ownedMarker = `${TAB_OWNED_MARKER}${ownerId}`
        const code =
          `async (page) => { const context = page.context(); ` +
          `const original = context[Symbol.for(${JSON.stringify(originalKey)})]; ` +
          `if (!original || page === original) return ''; ` +
          `context[Symbol.for(${JSON.stringify(temporaryKey)})] = page; ` +
          `page[Symbol.for(${JSON.stringify(temporaryKey)})] = true; ` +
          `const loopback = /^https?:\\/\\/(?:(?:[^/?#:@]+\\.)*localhost\\.?|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\])(?::\\d+)?(?:[/?#]|$)/i; ` +
          `try { await page.goto(${JSON.stringify(url)}, { waitUntil: 'domcontentloaded' }); } catch {} ` +
          `return loopback.test(page.url()) ? ${JSON.stringify(ownedMarker)} : '' }`
        try {
          const marked = await result.server.client.callTool(PRIVATE_BROWSER_CODE_TOOL, { code }, signal)
          return !marked.isError && resultContainsExactString(marked.text, ownedMarker)
        } catch {
          return false
        }
      },
      finishVisualCheck: async (ownerId, signal) => {
        if (!result.tools.some((tool) => tool.name === PRIVATE_BROWSER_CODE_TOOL)) return { closed: false }
        const originalKey = `x-code-visual-original:${ownerId}`
        const temporaryKey = `x-code-visual-temporary:${ownerId}`
        const cleanupMarker = `${TAB_CLEANUP_MARKER}${ownerId}:`
        const code =
          `async (page) => { const context = page.context(); ` +
          `const originalKey = Symbol.for(${JSON.stringify(originalKey)}); ` +
          `const temporaryKey = Symbol.for(${JSON.stringify(temporaryKey)}); ` +
          `const original = context[originalKey]; ` +
          `const temporary = context[temporaryKey] ?? context.pages().find(candidate => candidate[temporaryKey] === true); ` +
          `delete context[originalKey]; ` +
          `delete context[temporaryKey]; ` +
          `if (temporary && !temporary.isClosed()) await temporary.close(); ` +
          `const pages = context.pages(); ` +
          `const originalIndex = original && !original.isClosed() ? pages.indexOf(original) : -1; ` +
          `return ${JSON.stringify(cleanupMarker)} + JSON.stringify({ closed: Boolean(temporary?.isClosed()), originalIndex }) }`
        try {
          const cleaned = await result.server.client.callTool(PRIVATE_BROWSER_CODE_TOOL, { code }, signal)
          if (cleaned.isError) return { closed: false }
          for (const rawLine of cleaned.text.split(/\r?\n/)) {
            const line = rawLine.trim()
            if (!line.startsWith('"') || !line.endsWith('"') || !line.includes(cleanupMarker)) continue
            try {
              const value = JSON.parse(line) as unknown
              if (typeof value !== 'string' || !value.startsWith(cleanupMarker)) continue
              const payload = JSON.parse(value.slice(cleanupMarker.length)) as {
                closed?: unknown
                originalIndex?: unknown
              }
              return {
                closed: payload.closed === true,
                ...(Number.isInteger(payload.originalIndex) && Number(payload.originalIndex) >= 0
                  ? { originalTabIndex: Number(payload.originalIndex) }
                  : {}),
              }
            } catch {
              // Keep scanning for the exact structured result line.
            }
          }
          return { closed: false }
        } catch {
          return { closed: false }
        }
      },
    }
    profileReleases.set(value, releaseProfile)
    // Self-heal: when the server/browser connection drops (Chrome closed, crash),
    // drop the cache and profile lease so the next acquire can reconnect.
    const observingLiveConnection = result.server.client.onClose(async () => {
      connectionLive = false
      if (cached === value) cached = null
      await releaseBrowserProfile(value)
    })
    if (!observingLiveConnection) {
      await result.server.client.close().catch(() => undefined)
      await releaseBrowserProfile(value)
      return browserFailure('Browser connection closed during startup; retry to reconnect', plan.launchMode)
    }
    return value
  } catch (err) {
    await releaseProfile().catch(() => undefined)
    throw err
  }
}

/** Close the browser MCP subprocess (disconnects CDP when attached — never
 *  terminates the user's running browser — or closes the managed browser).
 *  Wired into the CLI's gracefulShutdown; idempotent. */
export async function shutdownBrowserMcp(): Promise<void> {
  generation++
  const attempt = connecting
  const current = cached
  cached = null
  if (attempt && !attempt.controller.signal.aborted) {
    attempt.controller.abort(new DOMException('Browser shutdown requested', 'AbortError'))
  }
  await Promise.all([
    current ? closeBrowser(current) : Promise.resolve(),
    attempt?.promise.then(
      () => undefined,
      () => undefined,
    ) ?? Promise.resolve(),
  ])
}
