// @x-code-cli/core — Cross-platform detection of running Chromium browsers
// with Chrome/Edge remote debugging enabled (DevToolsActivePort).
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

export const ATTACHABLE_BROWSER_CHANNELS = [
  'chrome',
  'chrome-beta',
  'chrome-dev',
  'chrome-canary',
  'msedge',
  'msedge-beta',
  'msedge-dev',
  'msedge-canary',
] as const

export type AttachableBrowserChannel = (typeof ATTACHABLE_BROWSER_CHANNELS)[number]

const ATTACHABLE_SET = new Set<string>(ATTACHABLE_BROWSER_CHANNELS)
const DEFAULT_PROBE_ORDER: readonly AttachableBrowserChannel[] = [
  'chrome',
  'chrome-beta',
  'chrome-canary',
  'chrome-dev',
  'msedge',
  'msedge-beta',
  'msedge-dev',
  'msedge-canary',
]

export interface DetectedBrowser {
  channel: AttachableBrowserChannel
  cdpEndpoint: string
  userDataDir: string
  port: number
  wsPath: string
}

export interface BrowserProbeResult {
  detected: DetectedBrowser | null
  staleChannels: AttachableBrowserChannel[]
  unsupportedChannel?: string
}

export interface BrowserProbeOptions {
  preferredChannel?: string
  platform?: NodeJS.Platform
  homedir?: string
  env?: NodeJS.ProcessEnv
  abortSignal?: AbortSignal
  portTimeoutMs?: number
  checkPort?: (port: number, signal?: AbortSignal) => Promise<boolean>
}

export function isAttachableBrowserChannel(channel: string | undefined): channel is AttachableBrowserChannel {
  return typeof channel === 'string' && ATTACHABLE_SET.has(channel)
}

export function inspectRemoteDebuggingUrl(channel?: string): string {
  return channel?.startsWith('msedge') ? 'edge://inspect/#remote-debugging' : 'chrome://inspect/#remote-debugging'
}

export function browserChannelLabel(channel: string | undefined): string {
  switch (channel) {
    case 'chrome':
      return 'Google Chrome'
    case 'chrome-beta':
      return 'Google Chrome Beta'
    case 'chrome-dev':
      return 'Google Chrome Dev'
    case 'chrome-canary':
      return 'Google Chrome Canary'
    case 'msedge':
      return 'Microsoft Edge'
    case 'msedge-beta':
      return 'Microsoft Edge Beta'
    case 'msedge-dev':
      return 'Microsoft Edge Dev'
    case 'msedge-canary':
      return 'Microsoft Edge Canary'
    default:
      return channel ?? 'Google Chrome'
  }
}

/** Mirror Playwright's default Chromium user-data-dir mapping across platforms
 *  so local attach probes inspect the exact DevToolsActivePort path that
 *  `--cdp-endpoint remote-debugging://<channel>` resolves. */
export function defaultBrowserUserDataDir(
  channel: AttachableBrowserChannel,
  options: { platform?: NodeJS.Platform; homedir?: string; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
  const platform = options.platform ?? process.platform
  const home = options.homedir ?? os.homedir()
  const env = options.env ?? process.env
  const pathApi = platform === 'win32' ? path.win32 : path.posix

  const linuxConfigHome = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || pathApi.join(home, '.config')
  const linuxDir = (product: string) => env.CHROME_USER_DATA_DIR || pathApi.join(linuxConfigHome, product)
  const localAppData = env.LOCALAPPDATA || pathApi.join(home, 'AppData', 'Local')

  switch (channel) {
    case 'chrome':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Google', 'Chrome')
      if (platform === 'win32') return pathApi.join(localAppData, 'Google', 'Chrome', 'User Data')
      if (platform === 'linux') return linuxDir('google-chrome')
      return undefined
    case 'chrome-beta':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Google', 'Chrome Beta')
      if (platform === 'win32') return pathApi.join(localAppData, 'Google', 'Chrome Beta', 'User Data')
      if (platform === 'linux') return linuxDir('google-chrome-beta')
      return undefined
    case 'chrome-dev':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Google', 'Chrome Dev')
      if (platform === 'win32') return pathApi.join(localAppData, 'Google', 'Chrome Dev', 'User Data')
      if (platform === 'linux') return linuxDir('google-chrome-unstable')
      return undefined
    case 'chrome-canary':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Google', 'Chrome Canary')
      if (platform === 'win32') return pathApi.join(localAppData, 'Google', 'Chrome SxS', 'User Data')
      if (platform === 'linux') return linuxDir('google-chrome-canary')
      return undefined
    case 'msedge':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Microsoft Edge')
      if (platform === 'win32') return pathApi.join(localAppData, 'Microsoft', 'Edge', 'User Data')
      if (platform === 'linux') return linuxDir('microsoft-edge')
      return undefined
    case 'msedge-beta':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Microsoft Edge Beta')
      if (platform === 'win32') return pathApi.join(localAppData, 'Microsoft', 'Edge Beta', 'User Data')
      if (platform === 'linux') return linuxDir('microsoft-edge-beta')
      return undefined
    case 'msedge-dev':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Microsoft Edge Dev')
      if (platform === 'win32') return pathApi.join(localAppData, 'Microsoft', 'Edge Dev', 'User Data')
      if (platform === 'linux') return linuxDir('microsoft-edge-dev')
      return undefined
    case 'msedge-canary':
      if (platform === 'darwin') return pathApi.join(home, 'Library', 'Application Support', 'Microsoft Edge Canary')
      if (platform === 'win32') return pathApi.join(localAppData, 'Microsoft', 'Edge SxS', 'User Data')
      if (platform === 'linux') return linuxDir('microsoft-edge-canary')
      return undefined
  }
}

export function parseDevToolsActivePort(raw: string): { port: number; wsPath: string } | null {
  const [portLine, wsPathLine] = raw.trim().split(/\r?\n/)
  if (!portLine || !/^\d+$/.test(portLine.trim())) return null
  const port = Number(portLine.trim())
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) return null
  const wsPath = wsPathLine?.trim() || '/devtools/browser'
  if (!wsPath.startsWith('/')) return null
  return { port, wsPath }
}

function tryConnectLoopback(host: string, port: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    const socket = net.createConnection({ host, port })
    const finish = (open: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      socket.destroy()
      resolve(open)
    }
    const onAbort = () => finish(false)
    const timer = setTimeout(() => finish(false), timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export async function isLocalTcpPortOpen(
  port: number,
  options: { timeoutMs?: number; abortSignal?: AbortSignal } = {},
): Promise<boolean> {
  const timeoutMs = options.timeoutMs ?? 250
  if (await tryConnectLoopback('127.0.0.1', port, timeoutMs, options.abortSignal)) return true
  if (options.abortSignal?.aborted) return false
  return tryConnectLoopback('::1', port, timeoutMs, options.abortSignal)
}

export async function probeRunningBrowser(options: BrowserProbeOptions = {}): Promise<BrowserProbeResult> {
  let channels: readonly AttachableBrowserChannel[]
  if (options.preferredChannel) {
    if (!isAttachableBrowserChannel(options.preferredChannel)) {
      return { detected: null, staleChannels: [], unsupportedChannel: options.preferredChannel }
    }
    channels = [options.preferredChannel]
  } else {
    channels = DEFAULT_PROBE_ORDER
  }
  const checkPort =
    options.checkPort ??
    ((port: number, signal?: AbortSignal) =>
      isLocalTcpPortOpen(port, { timeoutMs: options.portTimeoutMs, abortSignal: signal }))
  const staleChannels: AttachableBrowserChannel[] = []

  for (const channel of channels) {
    if (options.abortSignal?.aborted) break
    const userDataDir = defaultBrowserUserDataDir(channel, options)
    if (!userDataDir) continue
    const portFilePath = path.join(userDataDir, 'DevToolsActivePort')
    let raw: string
    try {
      raw = await fs.readFile(portFilePath, 'utf-8')
    } catch {
      continue
    }
    const parsed = parseDevToolsActivePort(raw)
    if (!parsed) {
      staleChannels.push(channel)
      continue
    }
    if (await checkPort(parsed.port, options.abortSignal)) {
      return {
        detected: {
          channel,
          cdpEndpoint: `remote-debugging://${channel}`,
          userDataDir,
          port: parsed.port,
          wsPath: parsed.wsPath,
        },
        staleChannels,
      }
    }
    staleChannels.push(channel)
  }

  return { detected: null, staleChannels }
}

export function formatAttachSetupHint(
  options: {
    channel?: string
    staleChannels?: readonly AttachableBrowserChannel[]
    unsupportedChannel?: string
  } = {},
): string {
  if (options.unsupportedChannel) {
    return (
      `Cannot attach to an existing "${options.unsupportedChannel}" browser because remote-debugging attach only supports Chrome and Edge. ` +
      'Switch to `/browser mode managed` (or `/browser mode isolated`), or set `"browser": "chrome"` in ~/.x-code/config.json.'
    )
  }
  const targetChannel = options.channel ?? options.staleChannels?.[0] ?? 'chrome'
  const label = browserChannelLabel(targetChannel)
  const inspectUrl = inspectRemoteDebuggingUrl(targetChannel)
  const staleNote =
    options.staleChannels && options.staleChannels.length > 0
      ? ` Found an inactive DevToolsActivePort file for ${options.staleChannels.join(', ')} (browser may be closed or remote debugging was turned off).`
      : ''
  return (
    `No running ${label} with remote debugging enabled was found.${staleNote} ` +
    `To reuse your signed-in browser tabs: open ${inspectUrl} in ${label}, check "Allow remote debugging for this browser instance", and retry. ` +
    'Alternatives: run `/browser attach http://127.0.0.1:9222` for a manual CDP port, `/browser mode extension` for the Playwright Extension, ' +
    'or `/browser mode managed` to launch a separate managed browser.'
  )
}
