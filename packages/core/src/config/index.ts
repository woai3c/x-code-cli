// @x-code-cli/core — Configuration resolution
//
// API keys always come from environment variables (provider-specific keys
// like ANTHROPIC_API_KEY / ALIBABA_API_KEY — never stored on disk).
//
// The default **model** can come from four sources, in precedence order:
//   1. `--model` CLI flag (explicit `input` arg)
//   2. `~/.x-code/config.json` `model` field — written by `/model` picker
//   3. `X_CODE_MODEL` environment variable
//   4. Smart default: first provider (by PROVIDER_DETECTION_ORDER) with a key
//
// The picker's choice beats the env var so that `/model` "sticks" across
// restarts — otherwise a user who had `X_CODE_MODEL` set in their shell /
// .env file would see their `/model` selection silently reverted next
// launch (reported bug).
import fsSync from 'node:fs'
import path from 'node:path'

import { getOpenAIAuthContext } from '../auth/openai-chatgpt/auth-resolver.js'
import { MODEL_ALIASES, PROVIDERS, PROVIDER_DETECTION_ORDER } from '../providers/catalog.js'
import { userXcodeDir } from '../utils/index.js'

/** Provider → environment variable mapping, derived from the catalog. */
const ENV_MAP: Record<string, string> = Object.fromEntries(PROVIDERS.map((p) => [p.name, p.envKey]))

/** Get API key for a provider — reads from environment variables only */
function getApiKey(provider: string): string | undefined {
  if (provider === 'openai') {
    const auth = getOpenAIAuthContext()
    return auth.mode === 'api-key' ? auth.apiKey : undefined
  }
  const envKey = ENV_MAP[provider]
  return envKey ? process.env[envKey] : undefined
}

/** Get the env var name for a provider */
export function getEnvVarName(provider: string): string | undefined {
  return ENV_MAP[provider]
}

/** Check which providers have API keys configured (env vars only) */
export function getAvailableProviders(): string[] {
  const openAIAuth = getOpenAIAuthContext()
  const providers = Object.keys(ENV_MAP).filter((provider) =>
    provider === 'openai' ? openAIAuth.mode !== 'none' : !!getApiKey(provider),
  )
  if (process.env.OPENAI_COMPATIBLE_API_KEY && process.env.OPENAI_COMPATIBLE_BASE_URL) {
    providers.push('custom')
  }
  return providers
}

/**
 * Resolve a model ID with four levels of precedence:
 *   1. Explicit `input` (e.g. --model CLI flag)
 *   2. `~/.x-code/config.json` `model` field (written by the /model picker)
 *   3. `X_CODE_MODEL` environment variable
 *   4. Smart default: first provider (by PROVIDER_DETECTION_ORDER) with an API key
 *
 * Aliases in MODEL_ALIASES (e.g. "sonnet" → "anthropic:claude-sonnet-4-5")
 * are expanded at all levels. Returns null if no provider is configured.
 */
export function resolveModelId(input?: string): string | null {
  const explicit = input ?? loadUserConfig().model ?? process.env.X_CODE_MODEL
  if (explicit) {
    return MODEL_ALIASES[explicit] ?? explicit
  }

  for (const { envKey, defaultModel } of PROVIDER_DETECTION_ORDER) {
    if (envKey === 'OPENAI_API_KEY' ? getOpenAIAuthContext().mode !== 'none' : !!process.env[envKey]) {
      return defaultModel
    }
  }

  return null
}

// ── User config file (~/.x-code/config.json) ────────────────────────────
//
// Persistent preferences:
//   model    — id the /model picker most recently committed
//   thinking — extended-thinking / reasoning toggle written by /thinking.
//              Applied uniformly across providers that expose a thinking
//              switch (see providers/thinking.ts). Default is undefined
//              (treated as off) so naive launches don't silently incur the
//              2-10× latency on providers whose default is off (Sonnet,
//              DeepSeek, Qwen) — same as the pre-feature baseline.
//
// API keys are deliberately NOT stored here (env-var only, see header
// comment).

export type BrowserConnectionMode = 'attach' | 'auto' | 'extension' | 'managed' | 'isolated'

export type BrowserChannel =
  | 'chrome'
  | 'chrome-beta'
  | 'chrome-dev'
  | 'chrome-canary'
  | 'chromium'
  | 'msedge'
  | 'msedge-beta'
  | 'msedge-dev'
  | 'msedge-canary'
  | 'firefox'
  | 'webkit'

/** Settings shared by the default-enabled one-shot visual check and the
 *  interactive `browser` sub-agent. `enabled` controls only the sub-agent;
 *  connection mode, channel, headless, and viewport settings apply to their
 *  shared lazily connected @playwright/mcp browser session. */
export interface BrowserConfig {
  /** Enable the interactive browser sub-agent. One-shot local visual checks do
   *  not require this switch. */
  enabled?: boolean
  /** Enable automatic one-shot visual checks for local web UIs. Default true;
   *  independent from the interactive browser agent switch. */
  visualCheck?: boolean
  /** How X-Code connects to the browser. Default `'attach'`: attach to the
   *  user's already-running Chrome/Edge (via `remote-debugging://`) to reuse
   *  signed-in state; interactive Browser Use guides setup instead of opening
   *  a blank browser, while `browserVisualCheck` falls back to headless
   *  isolated when no running browser is available.
   *  - `'auto'`: attach if a running browser is ready, otherwise fall back to
   *    `'managed'`.
   *  - `'extension'`: connect via the Playwright Browser Extension.
   *  - `'managed'`: launch a dedicated persistent profile per workspace.
   *  - `'isolated'`: launch an ephemeral in-memory browser profile. */
  mode?: BrowserConnectionMode
  /** Explicit CDP endpoint (e.g. `http://127.0.0.1:9222`, `ws://...`, or
   *  `remote-debugging://chrome`). Takes precedence over auto-probing. */
  cdpEndpoint?: string
  /** Browser profile directory name when using `mode: 'extension'` (for
   *  example `'Default'` or `'Profile 1'`). */
  profileDirName?: string
  /** Run headless (no visible window) for managed/isolated launches. Default:
   *  visible, so the user can watch the agent drive the browser. */
  headless?: boolean
  /** Browser channel @playwright/mcp connects to or launches. Default 'chrome'. */
  browser?: BrowserChannel
  /** Browser viewport size as "width,height" (px). Default '1280,800' for
   *  managed/isolated launches. Caps screenshot resolution — vision token cost
   *  scales with image dimensions. */
  viewport?: string
  /** Additional coordinate-based browser controls. Unless explicitly false,
   *  the managed server launches with a stable visual-capability superset so a
   *  later model switch does not require restarting the browser and losing tabs.
   *  The browser agent only receives those controls when an active or borrowed
   *  vision model can actually interpret screenshots. */
  vision?: boolean
  /** Override the launch command entirely (advanced: offline, pinned version,
   *  custom server). When set, `args` is passed verbatim. */
  command?: string
  args?: string[]
}

const BROWSER_MODES = new Set<BrowserConnectionMode>(['attach', 'auto', 'extension', 'managed', 'isolated'])
const BROWSER_CHANNELS = new Set<BrowserChannel>([
  'chrome',
  'chrome-beta',
  'chrome-dev',
  'chrome-canary',
  'chromium',
  'msedge',
  'msedge-beta',
  'msedge-dev',
  'msedge-canary',
  'firefox',
  'webkit',
])
const BROWSER_VIEWPORT_RE = /^(\d{3,4})\s*[,x]\s*(\d{3,4})$/i
const BROWSER_CDP_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'remote-debugging:', 'extension:'])

function normalizeBrowserCdpEndpoint(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return undefined
  try {
    const parsed = new URL(trimmed)
    return BROWSER_CDP_SCHEMES.has(parsed.protocol) ? trimmed : undefined
  } catch {
    return undefined
  }
}

function normalizeBrowserProfileDirName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..' || /[/\\\u0000-\u001f\u007f]/.test(trimmed)) return undefined
  return trimmed
}

/** Sanitize hand-edited browser settings before constructing an MCP command.
 *  Invalid optional fields fall back to managed defaults; a command override
 *  is kept only when its argv is a plain string array. */
export function resolveBrowserConfig(value: unknown): BrowserConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const raw = value as Record<string, unknown>
  const mode =
    typeof raw.mode === 'string' && BROWSER_MODES.has(raw.mode as BrowserConnectionMode)
      ? (raw.mode as BrowserConnectionMode)
      : undefined
  const cdpEndpoint = normalizeBrowserCdpEndpoint(raw.cdpEndpoint)
  const profileDirName = normalizeBrowserProfileDirName(raw.profileDirName)
  const browser =
    typeof raw.browser === 'string' && BROWSER_CHANNELS.has(raw.browser as BrowserChannel)
      ? (raw.browser as BrowserChannel)
      : undefined
  let viewport: string | undefined
  if (typeof raw.viewport === 'string') {
    const match = BROWSER_VIEWPORT_RE.exec(raw.viewport.trim())
    const width = Number(match?.[1])
    const height = Number(match?.[2])
    if (match && width >= 320 && width <= 1_920 && height >= 320 && height <= 1_200) {
      viewport = `${width},${height}`
    }
  }
  const argsAreValid =
    raw.args === undefined || (Array.isArray(raw.args) && raw.args.every((arg) => typeof arg === 'string'))
  const command = typeof raw.command === 'string' && raw.command.trim() && argsAreValid ? raw.command.trim() : undefined
  const args = command && Array.isArray(raw.args) ? (raw.args as string[]) : undefined
  return {
    ...(typeof raw.enabled === 'boolean' ? { enabled: raw.enabled } : {}),
    ...(typeof raw.visualCheck === 'boolean' ? { visualCheck: raw.visualCheck } : {}),
    ...(mode ? { mode } : {}),
    ...(cdpEndpoint ? { cdpEndpoint } : {}),
    ...(profileDirName ? { profileDirName } : {}),
    ...(typeof raw.headless === 'boolean' ? { headless: raw.headless } : {}),
    ...(browser ? { browser } : {}),
    ...(viewport ? { viewport } : {}),
    ...(typeof raw.vision === 'boolean' ? { vision: raw.vision } : {}),
    ...(command ? { command } : {}),
    ...(command && args ? { args } : {}),
  }
}

export interface MemoryRecallConfig {
  maxTopicsPerTurn: number
  maxTokensPerTopic: number
  maxTokensPerTurn: number
  maxTokensPerCompactionWindow: number
  semanticSelector: 'auto' | 'off'
  selectorModel: string
  lateBoundRecall: boolean
}

export type MemoryReasoningMode = 'auto' | 'off' | 'low' | 'provider-default'

export interface MemoryConfig {
  model: string
  reasoning: MemoryReasoningMode
  maxInputTokens: number
  maxOutputTokens: number
  maxTotalOutputTokens: number
  maxOperationsPerTurn: number
  drainTimeoutMs: number
  retryMaxAttempts: number
  recall: MemoryRecallConfig
}

export interface StreamConfig {
  /** Number of application-level reconnect attempts after the provider stream
   *  drops. Separate from the AI SDK's request-establishment retries. */
  maxRetries: number
  /** Maximum silence between stream chunks. A value of 0 disables the
   *  watchdog; the default also covers sockets made stale by system sleep. */
  idleTimeoutMs: number
}

export const DEFAULT_STREAM_CONFIG: Readonly<StreamConfig> = {
  maxRetries: 5,
  idleTimeoutMs: 300_000,
}

export interface PeerMessagingConfig {
  inbound: 'auto' | 'accept' | 'hold' | 'refuse'
  dialogExpiryMs: number
}

export const DEFAULT_PEER_MESSAGING_CONFIG: Readonly<PeerMessagingConfig> = {
  inbound: 'auto',
  dialogExpiryMs: 300_000,
}

export function resolvePeerMessagingConfig(value: unknown): PeerMessagingConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_PEER_MESSAGING_CONFIG }
  const raw = value as Record<string, unknown>
  const inbound =
    raw.inbound === 'auto' || raw.inbound === 'accept' || raw.inbound === 'hold' || raw.inbound === 'refuse'
      ? raw.inbound
      : DEFAULT_PEER_MESSAGING_CONFIG.inbound
  return {
    inbound,
    dialogExpiryMs:
      typeof raw.dialogExpiryMs === 'number' &&
      Number.isSafeInteger(raw.dialogExpiryMs) &&
      raw.dialogExpiryMs >= 10_000 &&
      raw.dialogExpiryMs <= 1_800_000
        ? raw.dialogExpiryMs
        : DEFAULT_PEER_MESSAGING_CONFIG.dialogExpiryMs,
  }
}

export const DEFAULT_MEMORY_CONFIG: Readonly<MemoryConfig> = {
  model: 'inherit',
  reasoning: 'auto',
  maxInputTokens: 12_000,
  maxOutputTokens: 1500,
  maxTotalOutputTokens: 8192,
  maxOperationsPerTurn: 8,
  drainTimeoutMs: 5000,
  retryMaxAttempts: 8,
  recall: {
    maxTopicsPerTurn: 5,
    maxTokensPerTopic: 1500,
    maxTokensPerTurn: 4000,
    maxTokensPerCompactionWindow: 15_000,
    semanticSelector: 'auto',
    selectorModel: 'inherit',
    lateBoundRecall: true,
  },
}

export function resolveMemoryConfig(config: UserConfig = loadUserConfig()): MemoryConfig {
  const memory =
    config.memory && typeof config.memory === 'object' && !Array.isArray(config.memory)
      ? (config.memory as Record<string, unknown>)
      : {}
  const recallValue = memory.recall
  const recall =
    recallValue && typeof recallValue === 'object' && !Array.isArray(recallValue)
      ? (recallValue as Record<string, unknown>)
      : {}
  const integer = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
  const text = (value: unknown, fallback: string) =>
    typeof value === 'string' && value.trim() ? value.trim() : fallback
  const maxTokensPerTopic = integer(
    recall.maxTokensPerTopic,
    DEFAULT_MEMORY_CONFIG.recall.maxTokensPerTopic,
    100,
    10_000,
  )
  const maxTokensPerTurn = Math.max(
    maxTokensPerTopic,
    integer(recall.maxTokensPerTurn, DEFAULT_MEMORY_CONFIG.recall.maxTokensPerTurn, 100, 20_000),
  )
  const maxOutputTokens = integer(memory.maxOutputTokens, DEFAULT_MEMORY_CONFIG.maxOutputTokens, 128, 8192)
  return {
    model: text(memory.model, DEFAULT_MEMORY_CONFIG.model),
    reasoning:
      memory.reasoning === 'auto' ||
      memory.reasoning === 'off' ||
      memory.reasoning === 'low' ||
      memory.reasoning === 'provider-default'
        ? memory.reasoning
        : DEFAULT_MEMORY_CONFIG.reasoning,
    maxInputTokens: integer(memory.maxInputTokens, DEFAULT_MEMORY_CONFIG.maxInputTokens, 1000, 100_000),
    maxOutputTokens,
    maxTotalOutputTokens: Math.max(
      maxOutputTokens,
      integer(memory.maxTotalOutputTokens, DEFAULT_MEMORY_CONFIG.maxTotalOutputTokens, 128, 65_536),
    ),
    maxOperationsPerTurn: integer(memory.maxOperationsPerTurn, DEFAULT_MEMORY_CONFIG.maxOperationsPerTurn, 1, 8),
    drainTimeoutMs: integer(memory.drainTimeoutMs, DEFAULT_MEMORY_CONFIG.drainTimeoutMs, 0, 30_000),
    retryMaxAttempts: integer(memory.retryMaxAttempts, DEFAULT_MEMORY_CONFIG.retryMaxAttempts, 1, 8),
    recall: {
      maxTopicsPerTurn: integer(recall.maxTopicsPerTurn, DEFAULT_MEMORY_CONFIG.recall.maxTopicsPerTurn, 1, 5),
      maxTokensPerTopic,
      maxTokensPerTurn,
      maxTokensPerCompactionWindow: Math.max(
        maxTokensPerTurn,
        integer(
          recall.maxTokensPerCompactionWindow,
          DEFAULT_MEMORY_CONFIG.recall.maxTokensPerCompactionWindow,
          100,
          100_000,
        ),
      ),
      semanticSelector:
        recall.semanticSelector === 'auto' || recall.semanticSelector === 'off'
          ? recall.semanticSelector
          : DEFAULT_MEMORY_CONFIG.recall.semanticSelector,
      selectorModel: text(recall.selectorModel, DEFAULT_MEMORY_CONFIG.recall.selectorModel),
      lateBoundRecall:
        typeof recall.lateBoundRecall === 'boolean'
          ? recall.lateBoundRecall
          : DEFAULT_MEMORY_CONFIG.recall.lateBoundRecall,
    },
  }
}

export function resolveStreamConfig(config: UserConfig = loadUserConfig()): StreamConfig {
  const stream =
    config.stream && typeof config.stream === 'object' && !Array.isArray(config.stream)
      ? (config.stream as Record<string, unknown>)
      : {}
  const maxRetries =
    typeof stream.maxRetries === 'number' &&
    Number.isSafeInteger(stream.maxRetries) &&
    stream.maxRetries >= 0 &&
    stream.maxRetries <= 100
      ? stream.maxRetries
      : DEFAULT_STREAM_CONFIG.maxRetries
  const idleTimeoutMs =
    stream.idleTimeoutMs === 0 ||
    (typeof stream.idleTimeoutMs === 'number' &&
      Number.isSafeInteger(stream.idleTimeoutMs) &&
      stream.idleTimeoutMs >= 100 &&
      stream.idleTimeoutMs <= 3_600_000)
      ? stream.idleTimeoutMs
      : DEFAULT_STREAM_CONFIG.idleTimeoutMs
  return { maxRetries, idleTimeoutMs }
}

export type SubAgentModelSource = 'override' | 'frontmatter' | 'default' | 'inherit'

export interface SubAgentModelSelection {
  modelId: string | undefined
  source: SubAgentModelSource
  configuredModelId?: string
}

/** Normalize a sub-agent model spec ("inherit" / blank -> undefined; aliases expanded). */
export function normalizeSubAgentModelSpec(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.toLowerCase() === 'inherit') return undefined
  return MODEL_ALIASES[trimmed] ?? trimmed
}

function isSafeSubAgentKey(name: string): boolean {
  return Boolean(name) && name !== '__proto__' && name !== 'constructor' && name !== 'prototype'
}

export function resolveSubAgentModelsConfig(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [rawName, rawModel] of Object.entries(value as Record<string, unknown>)) {
    const name = rawName.trim()
    const model = normalizeSubAgentModelSpec(rawModel)
    if (isSafeSubAgentKey(name) && model) {
      Object.defineProperty(out, name, {
        value: model,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Resolve the configured model for a sub-agent before runtime provider lookup.
 *  Precedence: per-agent config override > frontmatter model > global subAgentModel > inherit parent.
 *  Internal runtime verifiers (e.g. goal-verifier) ignore the global subAgentModel fallback
 *  so auditing stays on the main model unless explicitly targeted by name. */
export function resolveSubAgentModelSelection(
  agent: { name: string; model?: string; internal?: boolean },
  parentModelId?: string,
  config: UserConfig = loadUserConfig(),
): SubAgentModelSelection {
  const rawOverride =
    isSafeSubAgentKey(agent.name) && config.subAgentModels && Object.hasOwn(config.subAgentModels, agent.name)
      ? config.subAgentModels[agent.name]
      : undefined
  const override = normalizeSubAgentModelSpec(rawOverride)
  if (override) {
    return { modelId: override, source: 'override', configuredModelId: override }
  }
  const frontmatter = normalizeSubAgentModelSpec(agent.model)
  if (frontmatter) {
    return { modelId: frontmatter, source: 'frontmatter', configuredModelId: frontmatter }
  }
  if (!agent.internal) {
    const globalDefault = normalizeSubAgentModelSpec(config.subAgentModel)
    if (globalDefault) {
      return { modelId: globalDefault, source: 'default', configuredModelId: globalDefault }
    }
  }
  return { modelId: parentModelId, source: 'inherit' }
}

export interface UserConfig {
  model?: string
  /** Default model for sub-agents when neither per-agent override nor frontmatter model is set. */
  subAgentModel?: string
  /** Per-sub-agent model overrides keyed by sub-agent name (e.g. { worker: "openai:gpt-6.2-sol" }). */
  subAgentModels?: Record<string, string>
  thinking?: boolean
  /** User-forced context window in tokens. Overrides model/provider metadata
   *  uniformly until cleared with `/context reset`. */
  contextWindow?: number
  /** Explicit opt-in for the smaller standard tool surface. */
  experimentalToolProfile?: 'full' | 'standard'
  /** Persisted UI theme name. Drives both diff bg colors and the
   *  associated syntax-highlight palette. Validated at load time by
   *  `parseThemeName` in the CLI; the type stays loose `string` here
   *  because core doesn't depend on the CLI's theme list. Unknown
   *  values fall back to the default ('dark') silently. */
  theme?: string
  /** MCP server declarations. Loose-typed here because the schema is
   *  validated in `mcp/config-schema.ts` — we don't want to drag a Zod
   *  type into the config module's surface. Loader uses
   *  `parseServersBlock` to validate before constructing clients. */
  mcpServers?: Record<string, unknown>
  /** Managed-browser settings. `enabled === true` registers interactive
   *  Browser Use; visual checks remain default-on unless explicitly false. */
  browser?: BrowserConfig
  /** Per-model reasoning effort levels chosen via the /model tier picker.
   *  Key = full model id (e.g. "openai:gpt-6.2-sol"), value = effort label
   *  (e.g. "medium"). When present, it overrides the /thinking toggle for
   *  that model — tier knows what the user actually wants; /thinking is a
   *  coarse fallback for models without an explicit tier. */
  modelReasoningEffort?: Record<string, string>
  /** Base URLs for multi-endpoint providers, chosen via the /model base-URL
   *  picker. Key = provider key (e.g. "moonshotai"), value = full base URL
   *  (e.g. "https://api.moonshot.cn/v1"). */
  baseUrls?: Record<string, string>
  /** Provider-stream recovery. Defaults to five reconnect attempts and a
   *  five-minute inactivity watchdog. */
  stream?: Partial<StreamConfig>
  memory?: Partial<Omit<MemoryConfig, 'recall'>> & { recall?: Partial<MemoryRecallConfig> }
  peerMessaging?: Partial<PeerMessagingConfig>
}

/** Path to the user config file. Exposed so other modules that want to
 *  read the same JSON (e.g. the MCP loader for the `mcpServers` field)
 *  honour the X_CODE_HOME override automatically. */
export function getUserConfigPath(): string {
  return path.join(userXcodeDir(), 'config.json')
}

/** Read the user config. Returns empty object on any failure (missing file,
 *  parse error, wrong shape) so callers don't have to null-check. */
export function loadUserConfig(): UserConfig {
  try {
    const raw = fsSync.readFileSync(getUserConfigPath(), 'utf-8')
    const parsed = JSON.parse(raw) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const config = parsed as UserConfig
      if ('thinking' in config && typeof config.thinking !== 'boolean') delete config.thinking
      if ('subAgentModel' in config) {
        const normalized = normalizeSubAgentModelSpec(config.subAgentModel)
        if (normalized) config.subAgentModel = normalized
        else delete config.subAgentModel
      }
      if ('subAgentModels' in config) {
        const normalized = resolveSubAgentModelsConfig(config.subAgentModels)
        if (normalized) config.subAgentModels = normalized
        else delete config.subAgentModels
      }
      if ('browser' in config) config.browser = resolveBrowserConfig(config.browser)
      if ('peerMessaging' in config) config.peerMessaging = resolvePeerMessagingConfig(config.peerMessaging)
      return config
    }
  } catch {
    // File may not exist yet, or is malformed — either way fall through to {}
  }
  return {}
}

/** Write a partial update into the user config, preserving other keys. Returns
 *  whether the new config reached disk so interactive commands can report failures. */
export function saveUserConfig(update: Partial<UserConfig>): boolean {
  const merged: UserConfig = { ...loadUserConfig(), ...update }
  try {
    // mkdir the SAME root getUserConfigPath() points at — otherwise an
    // X_CODE_HOME override creates `~/.x-code/` but writes to the override
    // and the write silently fails on a missing parent.
    fsSync.mkdirSync(userXcodeDir(), { recursive: true })
    fsSync.writeFileSync(getUserConfigPath(), JSON.stringify(merged, null, 2) + '\n', 'utf-8')
    return true
  } catch {
    // Best-effort: don't crash the UI if the config dir is read-only.
    return false
  }
}

/** Build provider options with API keys from env vars */
export function getProviderOptions() {
  return {
    anthropic: getApiKey('anthropic'),
    openai: getApiKey('openai'),
    google: getApiKey('google'),
    xai: getApiKey('xai'),
    deepseek: getApiKey('deepseek'),
    alibaba: getApiKey('alibaba'),
    zhipu: getApiKey('zhipu'),
    moonshotai: getApiKey('moonshotai'),
    custom: {
      apiKey: process.env.OPENAI_COMPATIBLE_API_KEY,
      baseURL: process.env.OPENAI_COMPATIBLE_BASE_URL,
    },
  }
}
