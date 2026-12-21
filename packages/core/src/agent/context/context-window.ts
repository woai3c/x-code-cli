// @x-code-cli/core — Context window lookup & estimation
import type { ModelMessage } from 'ai'

import { getOpenAIAuthContext } from '../../auth/openai-chatgpt/auth-resolver.js'
import { getOpenAIChatGPTRuntimeModel } from '../../providers/openai-chatgpt-models.js'

/**
 * Compress context when usage exceeds this fraction of the model's context
 * window. Two checks use this:
 *   1. After each turn — based on the **real** input-token count reported by
 *      the API, which is the most reliable signal.
 *   2. Before each API call — based on a **character-based estimate** as a
 *      safety net. Estimates drift (tool output, non-ASCII), so we use a
 *      conservative multiplier. The estimate catches cases where a single
 *      turn (e.g. reading a huge file) pushes context past the limit before
 *      the real count is available.
 */
export const COMPRESSION_TRIGGER_RATIO = 0.8

/**
 * Rough UTF-8-bytes-per-token ratio for pre-call estimation. Most English
 * text is ~4 bytes/token, while CJK characters occupy three UTF-8 bytes and
 * are often close to one token each. Using bytes instead of JavaScript string
 * length keeps the estimate conservative across both English and CJK.
 */
const BYTES_PER_TOKEN_ESTIMATE = 3.0

/** Default context window when both model- and provider-level lookups miss. */
const DEFAULT_CONTEXT_WINDOW = 128000

/** Smallest override that remains compatible with the compactor's 20k recent-message budget. */
export const MIN_CONTEXT_WINDOW_OVERRIDE = 32768

let contextWindowOverride: number | undefined

/** Return the user-defined context window applied uniformly to every model. */
export function getContextWindowOverride(): number | undefined {
  return contextWindowOverride
}

/** Replace or clear the process-wide user context window override. Invalid
 *  hand-edited config values are treated as unset. */
export function setContextWindowOverride(value: unknown): number | undefined {
  contextWindowOverride =
    typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_CONTEXT_WINDOW_OVERRIDE ? value : undefined
  return contextWindowOverride
}

/** Context window sizes per model (tokens). */
const MODEL_CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map([
  // Anthropic — the current Fable/Sonnet/Haiku tiers ship a 1M window; Opus
  // stays mapped for users who select it manually by id.
  ['anthropic:claude-fable-5-2', 1000000],
  ['anthropic:claude-opus-5-5', 1000000],
  ['anthropic:claude-sonnet-5-5', 1000000],
  ['anthropic:claude-haiku-5-5', 1000000],
  // OpenAI — GPT-6.3/6.2 Astra, GPT-6.2 Sol, GPT-6.1 Terra, and GPT-6 Luna share 1.05M context.
  ['openai:gpt-6.3-astra', 1050000],
  ['openai:gpt-6.2-astra', 1050000],
  ['openai:gpt-6.2-sol', 1050000],
  ['openai:gpt-6.1-terra', 1050000],
  ['openai:gpt-6-luna', 1050000],
  // Google — Gemini 4, Helium, and 3.5/3.8 Flash families use a 1M window.
  // gemini-4-argon, gemini-4-hydrogen, and gemini-3.8-flash stay mapped for session resume.
  ['google:gemini-4-carbon', 1048576],
  ['google:gemini-4-neon', 1048576],
  ['google:gemini-helium', 1048576],
  ['google:gemini-3.5-flash-lite', 1048576],
  ['google:gemini-4-argon', 1048576],
  ['google:gemini-4-hydrogen', 1048576],
  ['google:gemini-3.8-flash', 1048576],
  // DeepSeek
  ['deepseek:deepseek-flash', 1000000],
  ['deepseek:deepseek-v4-pro', 1000000],
  // Alibaba — Qwen4 Max, Qwen4-35B-A3B, and Qwen3.8 Max/Flash extend to 1M.
  // Values verified against https://help.aliyun.com/zh/model-studio/models.
  ['alibaba:qwen4-max', 1000000],
  ['alibaba:qwen4-35b-a3b', 1000000],
  ['alibaba:qwen3.8-max', 1000000],
  ['alibaba:qwen3.8-flash', 1000000],
  // xAI — the Grok 4.5–4.7 tiers keep the 500k window.
  ['xai:grok-4.7', 500000],
  ['xai:grok-4.6', 500000],
  ['xai:grok-4.5', 500000],
  // Zhipu
  ['zhipu:glm-5.4', 1000000],
  ['zhipu:glm-5.3', 1000000],
  ['zhipu:glm-5.3-flash', 1000000],
  ['zhipu:glm-4.7-flash', 200000],
  // Moonshot
  ['moonshotai:kimi-k3.1-pro', 1000000],
  ['moonshotai:kimi-k3', 1000000],
  ['moonshotai:kimi-k3.1-pro-highspeed', 1000000],
])

/** Provider-level fallback context windows. */
const PROVIDER_CONTEXT_WINDOWS: ReadonlyMap<string, number> = new Map([
  ['anthropic', 1000000],
  ['openai', 128000],
  ['google', 1000000],
  ['deepseek', 1000000],
  ['alibaba', 128000],
  ['xai', 128000],
  ['zhipu', 128000],
  ['moonshotai', 128000],
])

/** Resolve the raw/configured context ceiling for a model id like `provider:model`.
 *  Safety headroom is applied exactly once by getCompressionThreshold(). */
export function getContextWindow(modelId: string): number {
  if (contextWindowOverride !== undefined) return contextWindowOverride
  const runtimeModel = getOpenAIChatGPTRuntimeModel(modelId)
  if (runtimeModel) return runtimeModel.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  if (getOpenAIAuthContext().mode === 'chatgpt' && modelId.startsWith('openai:')) return DEFAULT_CONTEXT_WINDOW
  const exact = MODEL_CONTEXT_WINDOWS.get(modelId)
  if (exact !== undefined) return exact
  const provider = modelId.split(':')[0]
  return PROVIDER_CONTEXT_WINDOWS.get(provider) ?? DEFAULT_CONTEXT_WINDOW
}

/** Token threshold above which we trigger compression for a given model. */
export function getCompressionThreshold(modelId: string): number {
  return Math.floor(getContextWindow(modelId) * COMPRESSION_TRIGGER_RATIO)
}

/**
 * Per-model cap on max_tokens (reply size). Some providers reject requests
 * that exceed their ceiling rather than clamping silently.
 * For models without an explicit entry, we fall back to a high default that
 * the AI SDK will clamp for known providers.
 */
const DEFAULT_MAX_OUTPUT_TOKENS = 16384
const MODEL_MAX_OUTPUT_TOKENS: ReadonlyMap<string, number> = new Map([
  // Anthropic — every current tier documents a 128K output ceiling.
  ['anthropic:claude-fable-5-2', 128000],
  ['anthropic:claude-opus-5-5', 128000],
  ['anthropic:claude-sonnet-5-5', 128000],
  ['anthropic:claude-haiku-5-5', 128000],
  // OpenAI — GPT-6 tiers share a 128K output cap.
  ['openai:gpt-6.3-astra', 128000],
  ['openai:gpt-6.2-astra', 128000],
  ['openai:gpt-6.2-sol', 128000],
  ['openai:gpt-6.1-terra', 128000],
  ['openai:gpt-6-luna', 128000],
  ['google:gemini-4-carbon', 65536],
  ['google:gemini-4-neon', 65536],
  ['google:gemini-helium', 65536],
  ['google:gemini-3.5-flash-lite', 65536],
  ['google:gemini-4-argon', 65536],
  ['google:gemini-4-hydrogen', 65536],
  ['google:gemini-3.8-flash', 65536],
  // DeepSeek V4/V4.1: flash and pro advertise up to 384K output tokens.
  // We cap at a generous but conservative 131072 to avoid edge-case 400s.
  ['deepseek:deepseek-flash', 131072],
  ['deepseek:deepseek-v4-pro', 131072],
  // Alibaba — Qwen4 Max advertises 262K-384K output; Qwen4-35B-A3B caps at
  // 128K in non-thinking mode (256K in thinking mode), so stay within 128K.
  ['alibaba:qwen4-max', 262144],
  ['alibaba:qwen4-35b-a3b', 131072],
  ['alibaba:qwen3.8-max', 65536],
  ['alibaba:qwen3.8-flash', 65536],
  // Zhipu — GLM-5.4, GLM-5.3, and GLM-4.7-Flash document a 128K output ceiling.
  ['zhipu:glm-5.4', 131072],
  ['zhipu:glm-5.3', 131072],
  ['zhipu:glm-5.3-flash', 131072],
  ['zhipu:glm-4.7-flash', 131072],
  // xAI — Grok 4.5–4.7 support 64K+ output; prevents starving deep reasoning.
  ['xai:grok-4.7', 65536],
  ['xai:grok-4.6', 65536],
  ['xai:grok-4.5', 65536],
  // Moonshot — Kimi K3 tiers share output budget with reasoning tokens.
  ['moonshotai:kimi-k3.1-pro', 65536],
  ['moonshotai:kimi-k3', 65536],
  ['moonshotai:kimi-k3.1-pro-highspeed', 65536],
])

/** Resolve the max_tokens ceiling we send to the provider. */
export function getMaxOutputTokens(modelId: string): number {
  const runtimeModel = getOpenAIChatGPTRuntimeModel(modelId)
  if (runtimeModel) return runtimeModel.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS
  if (getOpenAIAuthContext().mode === 'chatgpt' && modelId.startsWith('openai:')) return DEFAULT_MAX_OUTPUT_TOKENS
  return MODEL_MAX_OUTPUT_TOKENS.get(modelId) ?? DEFAULT_MAX_OUTPUT_TOKENS
}

type ContentPartLike = {
  type?: string
  text?: string
  input?: unknown
  output?: unknown
}

function textBytes(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/** Estimate one text blob's token contribution (UTF-8 bytes / per-token
 *  ratio). Shared by message estimation, pre-call compression checks, and
 *  the context-composition breakdown. */
export function estimateTextTokenCount(text: string): number {
  return Math.ceil(textBytes(text) / BYTES_PER_TOKEN_ESTIMATE)
}

function jsonBytes(value: unknown): number {
  try {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 0 : textBytes(serialized)
  } catch {
    return textBytes(String(value))
  }
}

/** Estimate the textual bytes carried by an AI SDK tool-result output.
 *  Binary media payloads are intentionally skipped: their provider-side token
 *  cost is not proportional to base64 length, while any adjacent text remains
 *  countable. */
function toolOutputBytes(output: unknown): number {
  if (typeof output === 'string') return textBytes(output)
  if (!output || typeof output !== 'object') return 0

  const typed = output as { type?: string; value?: unknown }
  if (typed.type === 'content' && Array.isArray(typed.value)) {
    let bytes = 0
    for (const entry of typed.value as Array<{ type?: string; text?: string }>) {
      if (typeof entry?.text === 'string') {
        bytes += textBytes(entry.text)
      } else if (
        entry?.type !== 'media' &&
        entry?.type !== 'image' &&
        entry?.type !== 'image-data' &&
        entry?.type !== 'file'
      ) {
        bytes += jsonBytes(entry)
      }
    }
    return bytes
  }

  if (typeof typed.value === 'string') return textBytes(typed.value)
  if (typed.value !== undefined) return jsonBytes(typed.value)
  return jsonBytes(output)
}

function messageTextBytes(message: ModelMessage): number {
  if (typeof message.content === 'string') return textBytes(message.content)
  if (!Array.isArray(message.content)) return 0

  let bytes = 0
  for (const part of message.content as ContentPartLike[]) {
    if (typeof part?.text === 'string') bytes += textBytes(part.text)
    if (part?.type === 'tool-call' && part.input !== undefined) bytes += jsonBytes(part.input)
    if (part?.type === 'tool-result') bytes += toolOutputBytes(part.output)
  }
  return bytes
}

/** Estimate one message's token contribution. Shared by the total context
 *  estimator and the recent-tail selector so tool calls/results and CJK text
 *  cannot make the two compression decisions disagree. */
export function estimateMessageTokenCount(message: ModelMessage): number {
  return Math.ceil(messageTextBytes(message) / BYTES_PER_TOKEN_ESTIMATE)
}

/** Estimate total token count from message text and structured tool payloads. */
export function estimateTokenCount(messages: ModelMessage[]): number {
  let bytes = 0
  for (const message of messages) bytes += messageTextBytes(message)
  return Math.ceil(bytes / BYTES_PER_TOKEN_ESTIMATE)
}
