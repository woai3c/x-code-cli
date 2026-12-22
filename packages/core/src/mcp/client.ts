// @x-code-cli/core — Per-server MCP client wrapper
//
// One McpClient instance == one server connection. The class hides the
// SDK's slightly awkward two-object setup (`new Client(...)` +
// `new XxxTransport(...)` + `client.connect(transport)`) behind one
// `connect()` method, owns transport teardown on `close()`, and exposes a
// narrow surface (listTools / callTool / listResources / readResource /
// close) that the registry actually needs.
//
// abortSignal threading: every server-bound RPC method takes an optional
// AbortSignal and forwards it via `RequestOptions.signal`. When the user
// hits Esc mid-tool-call the agent loop's signal aborts the SDK request,
// which closes the JSON-RPC future without killing the underlying
// connection — the next call can reuse the same transport.
import { type OAuthClientProvider, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'

import { Stream } from 'node:stream'

import { debugLog } from '../utils/index.js'
import { VERSION } from '../version.js'
import { McpOAuthProvider } from './oauth/provider.js'
import {
  type McpCallResult,
  type McpResourceEntry,
  type McpServerConfig,
  isHttpConfig,
  isStdioConfig,
} from './types.js'

/** How many tail lines of stderr to keep around for diagnostics.
 *  When a stdio server dies on startup or fails mid-call, surfacing the
 *  last bit of its stderr in `/mcp list` is the difference between a
 *  meaningful error and a useless "exit code 1". */
const STDERR_TAIL_LINES = 20

const CLIENT_INFO = { name: 'x-code-cli', version: VERSION }

/** Default first-connect timeout (ms). Overridable per-server via the
 *  config's `timeout` field. 30s is generous — community stdio servers
 *  are usually up in 100-500ms; the budget is for slow npx installs on
 *  cold cache, not normal operation. */
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const DISCOVERY_TIMEOUT_MS = 15_000
const MAX_DISCOVERED_TOOLS = 256
const MAX_DISCOVERED_RESOURCES = 1_000
const MAX_TOOL_SCHEMA_BYTES = 128 * 1024
const MAX_DISCOVERY_SCHEMA_BYTES = 1024 * 1024
const MAX_DESCRIPTION_BYTES = 16 * 1024
const MAX_ANNOTATIONS_BYTES = 16 * 1024
const MAX_RESOURCE_TEXT_BYTES = 2 * 1024 * 1024
const MAX_CONTENT_BLOCKS = 1_000
const MAX_RESULT_IMAGES = 8
const MAX_RESULT_IMAGE_BASE64_CHARS = 14 * 1024 * 1024

export interface ConnectInfo {
  toolCount: number
  resourceCount: number
}

const PROXY_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
] as const

const LOOPBACK_NO_PROXY_HOSTS = ['localhost', '127.0.0.1', '::1'] as const

function mergeLoopbackNoProxy(existing: string): string {
  const entries = existing
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  const seen = new Set(entries.map((entry) => entry.toLowerCase()))
  for (const host of LOOPBACK_NO_PROXY_HOSTS) {
    if (!seen.has(host)) {
      entries.push(host)
      seen.add(host)
    }
  }
  return entries.join(',')
}

/** Inherit terminal proxy variables for stdio MCP servers (which the MCP SDK's
 *  getDefaultEnvironment strips by default), while ensuring loopback hosts
 *  always bypass the proxy and explicit server-config env values still win. */
export function buildStdioServerEnv(
  configEnv: Record<string, string> | undefined,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> | undefined {
  const inherited: Record<string, string> = {}
  let hasProxy = false

  for (const key of PROXY_ENV_KEYS) {
    const val = sourceEnv[key]?.trim()
    if (!val || val.startsWith('()')) continue
    inherited[key] = val
    if (key.toLowerCase() !== 'no_proxy') hasProxy = true
  }

  if (hasProxy) {
    const baseNoProxy = inherited.NO_PROXY ?? inherited.no_proxy ?? ''
    const mergedNoProxy = mergeLoopbackNoProxy(baseNoProxy)
    if (!configEnv?.NO_PROXY) inherited.NO_PROXY = mergedNoProxy
    if (!configEnv?.no_proxy) inherited.no_proxy = mergedNoProxy
  }

  if (!configEnv && Object.keys(inherited).length === 0) return undefined
  return { ...inherited, ...configEnv }
}

export class McpClient {
  /** SDK client. Only present after a successful connect. */
  private client: Client | null = null
  /** SDK transport. Owned by us so we can `close()` it cleanly. */
  private transport: Transport | null = null
  /** Rolling tail of stderr (stdio servers only). */
  private stderrTail: string[] = []
  /** Cached results from the last connect, served to the registry. */
  private cachedTools: Array<{
    name: string
    description?: string
    inputSchema: Record<string, unknown>
    annotations?: Record<string, unknown>
  }> = []
  private cachedResources: McpResourceEntry[] = []
  /** The SDK does not replay an onclose event to listeners registered after
   *  the transport has already dropped. Keep our own lifecycle state so a
   *  late observer cannot mistake a dead connection for a live one. */
  private connectionState: 'idle' | 'open' | 'closed' = 'idle'
  private closeHandlers = new Set<() => void | Promise<void>>()

  constructor(
    public readonly serverName: string,
    private readonly config: McpServerConfig,
    /** Optional OAuth provider for HTTP servers. Stdio servers ignore this. */
    private readonly authProvider?: OAuthClientProvider,
  ) {}

  /** Spawn / dial the server and complete the MCP initialize handshake.
   *  On success, populates internal tool + resource caches. On failure,
   *  cleans up the transport (no zombie subprocess) and re-throws. */
  async connect(abortSignal?: AbortSignal): Promise<ConnectInfo> {
    const timeout = this.config.timeout ?? DEFAULT_CONNECT_TIMEOUT_MS

    this.transport = this.buildTransport()
    this.client = new Client(CLIENT_INFO, { capabilities: {} })
    this.connectionState = 'open'
    this.client.onclose = () => this.notifyClosed()

    // SDK's connect() runs the initialize roundtrip and resolves once the
    // server has acknowledged. Race it against an explicit timer because
    // a stuck stdio child (e.g. npx hanging on registry fetch) wouldn't
    // surface as an error otherwise — it'd just sit there.
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeout)
    const signal = abortSignal ? AbortSignal.any([ctrl.signal, abortSignal]) : ctrl.signal
    try {
      await this.client.connect(this.transport, { signal, timeout })
    } catch (err) {
      // UnauthorizedError is the expected throw during an OAuth flow:
      // the SDK has called redirectToAuthorization and now wants the
      // caller to finishAuth(code) on the SAME transport. If we tear
      // down here, runOAuthDance loses its handle and can't complete
      // the exchange. Leave transport + client alive; the caller
      // (runOAuthDance) or finally-shutdown path will clean up. For
      // any other error we still safeClose to avoid leaking a child
      // process / dangling HTTP connection.
      if (!isUnauthorizedError(err)) {
        await this.safeClose()
      }
      throw this.enrichError(err)
    } finally {
      clearTimeout(timer)
    }

    // Discover capabilities. Tools/resources are independent — a server
    // can offer one without the other — and we tolerate either listing
    // throwing (some servers reject `listResources` if they have none).
    try {
      const discoveryTimeout = Math.min(timeout, DISCOVERY_TIMEOUT_MS)
      const discoverySignal = AbortSignal.timeout(discoveryTimeout)
      const signal = abortSignal ? AbortSignal.any([discoverySignal, abortSignal]) : discoverySignal
      const tools = await this.client.listTools(undefined, { signal, timeout: discoveryTimeout })
      let schemaBytes = 0
      this.cachedTools = []
      for (const t of (tools.tools ?? []).slice(0, MAX_DISCOVERED_TOOLS)) {
        if (typeof t.name !== 'string' || !t.name || t.name.length > 256) continue
        const inputSchema = (t.inputSchema as Record<string, unknown>) ?? {}
        if (typeof inputSchema !== 'object' || Array.isArray(inputSchema)) continue
        let bytes: number
        try {
          bytes = Buffer.byteLength(JSON.stringify(inputSchema), 'utf8')
        } catch {
          continue
        }
        if (bytes > MAX_TOOL_SCHEMA_BYTES || schemaBytes + bytes > MAX_DISCOVERY_SCHEMA_BYTES) continue
        schemaBytes += bytes
        this.cachedTools.push({
          name: t.name,
          description: truncateText(t.description ?? '', MAX_DESCRIPTION_BYTES),
          inputSchema,
          annotations: boundedJsonRecord(
            (t as { annotations?: Record<string, unknown> }).annotations,
            MAX_ANNOTATIONS_BYTES,
          ),
        })
      }
    } catch (err) {
      if (abortSignal?.aborted) {
        await this.safeClose()
        throw err
      }
      debugLog('mcp.listTools-failed', `${this.serverName}: ${String(err)}`)
      this.cachedTools = []
    }

    try {
      const discoveryTimeout = Math.min(timeout, DISCOVERY_TIMEOUT_MS)
      const discoverySignal = AbortSignal.timeout(discoveryTimeout)
      const signal = abortSignal ? AbortSignal.any([discoverySignal, abortSignal]) : discoverySignal
      const resources = await this.client.listResources(undefined, { signal, timeout: discoveryTimeout })
      this.cachedResources = (resources.resources ?? [])
        .slice(0, MAX_DISCOVERED_RESOURCES)
        .filter((r) => typeof r.uri === 'string' && r.uri.length > 0 && r.uri.length <= 8192)
        .map((r) => ({
          uri: r.uri,
          name: truncateText(r.name ?? r.uri, MAX_DESCRIPTION_BYTES),
          description: r.description ? truncateText(r.description, MAX_DESCRIPTION_BYTES) : undefined,
          mimeType: r.mimeType ? truncateText(r.mimeType, 256) : undefined,
          serverName: this.serverName,
        }))
    } catch (err) {
      if (abortSignal?.aborted) {
        await this.safeClose()
        throw err
      }
      // JSON-RPC -32601 (Method not found) just means the server doesn't
      // implement the resources capability — normal for tools-only servers
      // (e.g. @playwright/mcp), not a failure worth logging. Anything else is.
      const code = (err as { code?: number } | null)?.code
      if (code !== -32601) debugLog('mcp.listResources-failed', `${this.serverName}: ${String(err)}`)
      this.cachedResources = []
    }

    return {
      toolCount: this.cachedTools.length,
      resourceCount: this.cachedResources.length,
    }
  }

  /** Tools discovered at connect time. Stable for the connection lifetime;
   *  refresh by calling connect() again on a fresh McpClient. */
  tools(): ReadonlyArray<{
    name: string
    description?: string
    inputSchema: Record<string, unknown>
    annotations?: Record<string, unknown>
  }> {
    return this.cachedTools
  }

  resources(): ReadonlyArray<McpResourceEntry> {
    return this.cachedResources
  }

  /** Connect with a full interactive OAuth round-trip.
   *
   *  The MCP SDK's StreamableHTTP transport handles auth lazily: a fresh
   *  connect with no stored token calls `authProvider.redirectToAuthorization`
   *  and then throws `UnauthorizedError` because the token-exchange step
   *  has to wait for the user. The caller is expected to wait for the
   *  redirect callback to land, hand the authorization code to
   *  `transport.finishAuth(code)`, then retry connect — at which point
   *  tokens are saved and the next attempt succeeds.
   *
   *  We encapsulate that dance here so that the `/mcp auth` handler can
   *  opt into "drive OAuth to completion" without knowing about
   *  `finishAuth`. The default `connect()` path keeps the OAuth provider
   *  PASSIVE — `redirectToAuthorization` is a no-op until we flip
   *  `setInteractive(true)` here, so CLI boot doesn't accidentally pop a
   *  browser window for servers in `needs_auth`. */
  async connectWithOAuth(hooks: { onBrowserOpen?: (url: string) => void } = {}): Promise<ConnectInfo> {
    if (!this.authProvider) {
      throw new Error(`MCP server "${this.serverName}" has no OAuth provider configured`)
    }
    if (!(this.authProvider instanceof McpOAuthProvider)) {
      // Allow third-party providers but skip our `waitForAuthCode` hook —
      // they're expected to handle the flow themselves.
      return this.connect()
    }

    const provider = this.authProvider

    // Eagerly start the callback server so the real loopback port is
    // bound to `clientMetadata.redirect_uris` and `redirectUrl` BEFORE
    // the SDK builds the dynamic-registration request. Otherwise we
    // register with a port-less placeholder and Sentry (and any other
    // auth server that doesn't honour RFC 8252 §7.3 loopback any-port)
    // rejects the auth URL's real-port redirect_uri as "Invalid".
    await provider.prepareForAuth()

    // Tee the browser-open notification through the caller's hook so the
    // /mcp auth handler can print into the CLI scrollback alongside the
    // provider's own onOpenBrowser callback. We monkey-patch the method
    // for the lifetime of THIS call (try/finally restores it). The
    // provider doesn't expose an event API, but patching one method on
    // one instance for one flow is bounded enough to be safe.
    const originalRedirect = provider.redirectToAuthorization.bind(provider)
    if (hooks.onBrowserOpen) {
      provider.redirectToAuthorization = async (url: URL) => {
        try {
          hooks.onBrowserOpen?.(url.toString())
        } catch {
          // Hook failures must not abort the OAuth flow.
        }
        return originalRedirect(url)
      }
    }
    try {
      return await this.runOAuthDance()
    } finally {
      provider.setInteractive(false)
      if (hooks.onBrowserOpen) {
        provider.redirectToAuthorization = originalRedirect
      }
    }
  }

  /** The actual two-phase connect: attempt-1 fires redirect, then we
   *  wait for the user, finish the auth, attempt-2 lands a real
   *  session. Both attempts share `cachedTools` / `cachedResources`. */
  private async runOAuthDance(): Promise<ConnectInfo> {
    const provider = this.authProvider as McpOAuthProvider

    // First attempt: most likely throws UnauthorizedError after the
    // browser has been launched. If tokens were somehow already valid
    // (stale state on disk) this succeeds and we short-circuit out.
    try {
      return await this.connect()
    } catch (err) {
      // Anything that isn't "we need to wait for the user" propagates.
      if (!isUnauthorizedError(err)) {
        provider.cancel()
        throw err
      }
    }

    // The provider has already called redirectToAuthorization (the SDK
    // does that internally before throwing). Now wait for the user to
    // come back via the callback server, then complete the exchange.
    const { code } = await provider.waitForAuthCode()
    const transport = this.transport
    if (!(transport instanceof StreamableHTTPClientTransport)) {
      throw new Error(`Internal error: OAuth flow expected an HTTP transport for "${this.serverName}"`)
    }
    await transport.finishAuth(code)

    // Tokens are now saved. The first attempt left the client + transport
    // in a half-open state (the SDK's connect threw mid-handshake); we
    // need a clean transport for the retry, so close and rebuild. This
    // also means the SDK's initialize roundtrip happens against a fresh
    // socket, avoiding any "already connected" / state-leak surprises.
    await this.safeClose()
    return this.connect()
  }

  async callTool(name: string, args: unknown, signal?: AbortSignal): Promise<McpCallResult> {
    if (!this.client) throw new Error(`MCP server "${this.serverName}" is not connected`)
    const requestOptions = this.config.timeout ? { signal, timeout: this.config.timeout } : { signal }
    const result = await this.client.callTool(
      { name, arguments: args as Record<string, unknown> | undefined },
      undefined,
      requestOptions,
    )
    return flattenCallResult(result)
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<{ text: string; mimeType?: string }> {
    if (!this.client) throw new Error(`MCP server "${this.serverName}" is not connected`)
    const result = await this.client.readResource({ uri }, { signal })
    // Resources return an array of content blocks; concatenate text
    // representations, preserving the first mimeType for the caller.
    const parts: string[] = []
    let remainingBytes = MAX_RESOURCE_TEXT_BYTES
    let mimeType: string | undefined
    const contents = Array.isArray(result.contents) ? result.contents.slice(0, MAX_CONTENT_BLOCKS) : []
    for (const c of contents) {
      const candidateMime = (c as { mimeType?: string }).mimeType
      if (!mimeType && candidateMime) mimeType = truncateText(candidateMime, 256)
      const text = (c as { text?: string }).text
      if (typeof text === 'string' && remainingBytes > 0) {
        const bounded = truncateText(text, remainingBytes)
        parts.push(bounded)
        remainingBytes -= Buffer.byteLength(bounded, 'utf8')
      } else if ((c as { blob?: string }).blob !== undefined) {
        parts.push(`[binary content omitted, mimeType=${mimeType ?? 'unknown'}]`)
      }
    }
    return { text: parts.join('\n'), mimeType }
  }

  /** Snapshot the last N stderr lines for diagnostics. Empty for HTTP. */
  stderr(): string {
    return this.stderrTail.join('\n')
  }

  async close(): Promise<void> {
    await this.safeClose()
  }

  /** Register a handler fired when the connection drops (stdio subprocess
   *  exit, transport close). The browser registry uses this to invalidate a
   *  cached connection when the user closes the browser or the server dies,
   *  so the next acquire reconnects instead of reusing a dead client.
   *  Returns false and invokes the handler immediately when the close event
   *  happened before registration, allowing callers to refuse a stale cache. */
  onClose(handler: () => void | Promise<void>): boolean {
    if (this.connectionState === 'closed') {
      this.invokeCloseHandler(handler)
      return false
    }
    this.closeHandlers.add(handler)
    return true
  }

  // ── internals ──────────────────────────────────────────────────────────

  private buildTransport(): Transport {
    if (isStdioConfig(this.config)) {
      const t = new StdioClientTransport({
        command: this.config.command,
        args: this.config.args,
        env: buildStdioServerEnv(this.config.env),
        cwd: this.config.cwd,
        // Pipe stderr so we can capture diagnostics. Default "inherit"
        // would dump the child's noise into the parent CLI's terminal,
        // scrambling our cell-buffer UI.
        stderr: 'pipe',
      })
      const stderr: Stream | null = t.stderr
      if (stderr) {
        stderr.on('data', (chunk: Buffer | string) => {
          const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
          for (const line of text.split(/\r?\n/)) {
            if (!line) continue
            this.stderrTail.push(line)
            if (this.stderrTail.length > STDERR_TAIL_LINES) this.stderrTail.shift()
          }
        })
      }
      return t
    }

    if (isHttpConfig(this.config)) {
      return new StreamableHTTPClientTransport(new URL(this.config.url), {
        requestInit: this.config.headers ? { headers: this.config.headers } : undefined,
        authProvider: this.authProvider,
      })
    }

    // Schema validation upstream should prevent this, but be defensive.
    throw new Error(`mcp server "${this.serverName}": unrecognised config shape`)
  }

  private async safeClose(): Promise<void> {
    // SDK's Client.close() also closes the transport. We try client first
    // because it sends a proper shutdown notification; falling back to
    // transport.close() if the client was never built (e.g. constructor
    // threw before assignment).
    try {
      if (this.client) {
        await this.client.close()
      } else if (this.transport) {
        await this.transport.close()
      }
    } catch (err) {
      debugLog('mcp.close-error', `${this.serverName}: ${String(err)}`)
    } finally {
      this.notifyClosed()
      this.client = null
      this.transport = null
    }
  }

  private notifyClosed(): void {
    if (this.connectionState === 'closed') return
    this.connectionState = 'closed'
    const handlers = [...this.closeHandlers]
    this.closeHandlers.clear()
    for (const handler of handlers) this.invokeCloseHandler(handler)
  }

  private invokeCloseHandler(handler: () => void | Promise<void>): void {
    try {
      void Promise.resolve(handler()).catch((err) => {
        debugLog('mcp.close-handler-error', `${this.serverName}: ${String(err)}`)
      })
    } catch (err) {
      debugLog('mcp.close-handler-error', `${this.serverName}: ${String(err)}`)
    }
  }

  /** Attach stderr tail (if any) to a connect error so /mcp list shows
   *  something more useful than "Connection closed". */
  private enrichError(err: unknown): Error {
    const base = err instanceof Error ? err : new Error(String(err))
    if (this.stderrTail.length === 0) return base
    const tail = this.stderrTail.slice(-5).join(' | ')
    const enriched = new Error(`${base.message} — stderr: ${tail}`)
    enriched.stack = base.stack
    return enriched
  }
}

/** Pattern-match an UnauthorizedError from the SDK without depending
 *  on instanceof (which can be fragile across bundling boundaries when
 *  the SDK is duplicated under different esm/cjs roots). The SDK exports
 *  the class directly though, so we use both checks. */
function isUnauthorizedError(err: unknown): boolean {
  if (err instanceof UnauthorizedError) return true
  if (err instanceof Error) {
    if (err.name === 'UnauthorizedError') return true
    if (/unauthorized|401/i.test(err.message)) return true
  }
  return false
}

function truncateText(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return value
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, maxBytes))
}

function boundedJsonRecord(value: unknown, maxBytes: number): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  try {
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > maxBytes) return undefined
  } catch {
    return undefined
  }
  return value as Record<string, unknown>
}

/** Flatten MCP call result content blocks. MCP responses are an array of
 *  `{ type: "text" | "image" | ... }` blocks. Text blocks join into a single
 *  string; image blocks are pulled out onto `images` (base64 + media type) so
 *  the tool_result can carry them as real media parts to a vision model
 *  (browser screenshots). A short text marker is kept inline so the text path
 *  (and text-only providers, which OCR the image downstream) still has a hint
 *  that an image was returned. */
function flattenCallResult(result: unknown): McpCallResult {
  const r = result as { content?: Array<unknown>; isError?: boolean }
  const blocks = Array.isArray(r.content) ? r.content.slice(0, MAX_CONTENT_BLOCKS) : []
  const parts: string[] = []
  const images: Array<{ data: string; mediaType: string }> = []
  let remainingTextBytes = MAX_RESOURCE_TEXT_BYTES
  let remainingImageChars = MAX_RESULT_IMAGE_BASE64_CHARS
  for (const b of blocks) {
    const block = b as { type?: string; text?: string; data?: unknown; mimeType?: string }
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = truncateText(block.text, remainingTextBytes)
      if (text) parts.push(text)
      remainingTextBytes -= Buffer.byteLength(text, 'utf8')
    } else if (block.type === 'image') {
      const mediaType = truncateText(block.mimeType ?? 'image/png', 256)
      if (
        typeof block.data === 'string' &&
        block.data.length > 0 &&
        images.length < MAX_RESULT_IMAGES &&
        block.data.length <= remainingImageChars
      ) {
        images.push({ data: block.data, mediaType })
        remainingImageChars -= block.data.length
        parts.push(`[image returned, ${mediaType}]`)
      } else {
        parts.push(`[image content omitted, mimeType=${mediaType}]`)
      }
    } else if (block.type === 'resource') {
      // Embedded resource — surface a one-line marker + any nested text.
      const nested = (block as { resource?: { text?: string; uri?: string } }).resource
      if (nested?.text) {
        const text = truncateText(nested.text, remainingTextBytes)
        if (text) parts.push(text)
        remainingTextBytes -= Buffer.byteLength(text, 'utf8')
      } else if (nested?.uri) parts.push(`[resource: ${nested.uri}]`)
    } else if (block.type) {
      parts.push(`[${truncateText(block.type, 256)} content]`)
    }
  }
  return {
    text: parts.join('\n').trim() || '(empty response)',
    isError: r.isError === true,
    ...(images.length > 0 ? { images } : {}),
  }
}
