// Tests for config module
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resetOpenAIAuthContextForTesting } from '../src/auth/openai-chatgpt/auth-resolver.js'
import { writeOpenAIChatGPTCredentials } from '../src/auth/openai-chatgpt/credential-store.js'
import {
  DEFAULT_MEMORY_CONFIG,
  DEFAULT_PEER_MESSAGING_CONFIG,
  DEFAULT_STREAM_CONFIG,
  getAvailableProviders,
  getProviderOptions,
  getUserConfigPath,
  loadUserConfig,
  resolveBrowserConfig,
  resolveMemoryConfig,
  resolveModelId,
  resolvePeerMessagingConfig,
  resolveStreamConfig,
  saveUserConfig,
} from '../src/config/index.js'
import { PROVIDER_ENV_VARS } from './provider-env.js'

describe('context window config', () => {
  let home: string

  beforeEach(() => {
    isolateUserConfig()
    home = process.env.X_CODE_HOME!
  })

  afterEach(() => {
    delete process.env.X_CODE_HOME
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('persists and removes the override without clobbering other preferences', () => {
    expect(saveUserConfig({ model: 'openai:gpt-5.6-sol', contextWindow: 128000 })).toBe(true)
    expect(loadUserConfig()).toMatchObject({ model: 'openai:gpt-5.6-sol', contextWindow: 128000 })

    expect(saveUserConfig({ contextWindow: undefined })).toBe(true)
    expect(loadUserConfig()).toEqual({ model: 'openai:gpt-5.6-sol' })
    expect(JSON.parse(fs.readFileSync(getUserConfigPath(), 'utf8'))).not.toHaveProperty('contextWindow')
  })
})

describe('resolvePeerMessagingConfig', () => {
  it('falls back safely for malformed policy values', () => {
    expect(resolvePeerMessagingConfig(undefined)).toEqual(DEFAULT_PEER_MESSAGING_CONFIG)
    expect(resolvePeerMessagingConfig({ enabled: 'yes', inbound: 'open', dialogExpiryMs: -1 })).toEqual(
      DEFAULT_PEER_MESSAGING_CONFIG,
    )
  })

  it('accepts inbound policy and bounded dialog expiry only', () => {
    expect(resolvePeerMessagingConfig({ enabled: true, inbound: 'hold', dialogExpiryMs: 10_000 })).toEqual({
      inbound: 'hold',
      dialogExpiryMs: 10_000,
    })
    expect(resolvePeerMessagingConfig({ enabled: true, inbound: 'accept', dialogExpiryMs: 1_800_001 })).toEqual({
      inbound: 'accept',
      dialogExpiryMs: DEFAULT_PEER_MESSAGING_CONFIG.dialogExpiryMs,
    })
  })
})

// Scrub the developer's real shell keys so they can't leak into the
// "no providers configured" assertions.
function clearProviderEnvVars(): void {
  for (const key of PROVIDER_ENV_VARS) delete process.env[key]
  resetOpenAIAuthContextForTesting()
}

/** Redirect config.json reads to an empty tmpdir so the real user's
 *  ~/.x-code/config.json (possibly written by a recent /model switch)
 *  can't contaminate these assertions. */
function isolateUserConfig(): void {
  const tmp = path.join(os.tmpdir(), 'x-code-config-test-' + Math.random().toString(36).slice(2))
  process.env.X_CODE_HOME = tmp
}

describe('resolveModelId', () => {
  beforeEach(() => {
    isolateUserConfig()
    delete process.env.X_CODE_MODEL
    clearProviderEnvVars()
  })

  afterEach(() => {
    delete process.env.X_CODE_HOME
    delete process.env.X_CODE_MODEL
    clearProviderEnvVars()
  })

  it('resolves from CLI argument', () => {
    expect(resolveModelId('anthropic:claude-sonnet-5-5')).toBe('anthropic:claude-sonnet-5-5')
  })

  it('resolves alias from CLI argument', () => {
    expect(resolveModelId('sonnet')).toBe('anthropic:claude-sonnet-5-5')
    expect(resolveModelId('fable')).toBe('anthropic:claude-fable-5-2')
    expect(resolveModelId('opus')).toBe('anthropic:claude-opus-5-5')
    expect(resolveModelId('astra')).toBe('openai:gpt-6.3-astra')
    expect(resolveModelId('gpt6')).toBe('openai:gpt-6.3-astra')
    expect(resolveModelId('sol')).toBe('openai:gpt-6.2-sol')
    expect(resolveModelId('terra')).toBe('openai:gpt-6.1-terra')
    expect(resolveModelId('gemini')).toBe('google:gemini-helium')
    expect(resolveModelId('carbon')).toBe('google:gemini-4-carbon')
    expect(resolveModelId('neon')).toBe('google:gemini-4-neon')
    expect(resolveModelId('helium')).toBe('google:gemini-helium')
    expect(resolveModelId('qwen')).toBe('alibaba:qwen4-max')
    expect(resolveModelId('grok')).toBe('xai:grok-4.7')
    expect(resolveModelId('glm')).toBe('zhipu:glm-5.4')
    expect(resolveModelId('deepseek')).toBe('deepseek:deepseek-flash')
  })

  it('falls back to env var X_CODE_MODEL', () => {
    process.env.X_CODE_MODEL = 'openai:gpt-6.2-sol'
    expect(resolveModelId()).toBe('openai:gpt-6.2-sol')
  })

  it('resolves alias from X_CODE_MODEL env var', () => {
    process.env.X_CODE_MODEL = 'sonnet'
    expect(resolveModelId()).toBe('anthropic:claude-sonnet-5-5')
  })

  it('CLI argument takes precedence over X_CODE_MODEL', () => {
    process.env.X_CODE_MODEL = 'openai:gpt-6.2-sol'
    expect(resolveModelId('sonnet')).toBe('anthropic:claude-sonnet-5-5')
  })

  it('falls back to smart default from env API key', () => {
    process.env.ANTHROPIC_API_KEY = 'test-key'
    expect(resolveModelId()).toBe('anthropic:claude-sonnet-5-5')
  })

  it('follows provider detection order', () => {
    process.env.OPENAI_API_KEY = 'test-key'
    expect(resolveModelId()).toBe('openai:gpt-6.2-sol')
  })

  it('uses the updated provider smart defaults', () => {
    const cases: Array<[string, string]> = [
      ['GOOGLE_GENERATIVE_AI_API_KEY', 'google:gemini-helium'],
      ['ALIBABA_API_KEY', 'alibaba:qwen4-max'],
      ['XAI_API_KEY', 'xai:grok-4.7'],
      ['ZHIPU_API_KEY', 'zhipu:glm-5.4'],
    ]
    for (const [envKey, expected] of cases) {
      process.env[envKey] = 'test-key'
      expect(resolveModelId()).toBe(expected)
      delete process.env[envKey]
    }
  })

  it('returns null when no providers configured', () => {
    expect(resolveModelId()).toBeNull()
  })

  it('returns model even if provider key missing when explicitly requested', () => {
    expect(resolveModelId('deepseek')).toBe('deepseek:deepseek-flash')
  })

  it('uses ChatGPT authentication as the OpenAI smart default without an API key', async () => {
    await writeOpenAIChatGPTCredentials({
      version: 1,
      accessToken: 'oauth-access',
      refreshToken: 'oauth-refresh',
      expiresAt: Date.now() + 60_000,
    })
    resetOpenAIAuthContextForTesting()
    expect(resolveModelId()).toBe('openai:gpt-6.2-sol')
  })
})

describe('getAvailableProviders', () => {
  beforeEach(() => {
    isolateUserConfig()
    clearProviderEnvVars()
  })

  afterEach(() => {
    delete process.env.X_CODE_HOME
    clearProviderEnvVars()
  })

  it('returns empty array when no env vars set', () => {
    expect(getAvailableProviders()).toEqual([])
  })

  it('detects providers from env vars', () => {
    process.env.ANTHROPIC_API_KEY = 'test'
    process.env.OPENAI_API_KEY = 'test'
    const providers = getAvailableProviders()
    expect(providers).toContain('anthropic')
    expect(providers).toContain('openai')
  })

  it('keeps OpenAI available through ChatGPT auth while the API key stays inactive', async () => {
    process.env.OPENAI_API_KEY = 'platform-key'
    await writeOpenAIChatGPTCredentials({
      version: 1,
      accessToken: 'oauth-access',
      refreshToken: 'oauth-refresh',
      expiresAt: Date.now() + 60_000,
    })
    resetOpenAIAuthContextForTesting()
    expect(getAvailableProviders()).toContain('openai')
    expect(getProviderOptions().openai).toBeUndefined()
  })
})

describe('memory config', () => {
  it('keeps memory always active and merges nested recall overrides', () => {
    expect(resolveMemoryConfig({})).toEqual(DEFAULT_MEMORY_CONFIG)
    expect(resolveMemoryConfig({ memory: { recall: { semanticSelector: 'off' } } }).recall).toEqual({
      ...DEFAULT_MEMORY_CONFIG.recall,
      semanticSelector: 'off',
    })
    expect(
      resolveMemoryConfig({ memory: { enabled: false } } as unknown as Parameters<typeof resolveMemoryConfig>[0]),
    ).toEqual(DEFAULT_MEMORY_CONFIG)
  })

  it('rejects malformed and unsafe memory limits from hand-edited config', () => {
    const malformed = {
      memory: {
        maxInputTokens: -1,
        maxOperationsPerTurn: 99,
        recall: { maxTopicsPerTurn: 500, semanticSelector: 'sometimes' },
      },
    } as unknown as Parameters<typeof resolveMemoryConfig>[0]
    expect(resolveMemoryConfig(malformed)).toEqual(DEFAULT_MEMORY_CONFIG)
  })

  it('resolves memory reasoning and total generation budget safely', () => {
    expect(
      resolveMemoryConfig({
        memory: { reasoning: 'low', maxOutputTokens: 2000, maxTotalOutputTokens: 6000 },
      }).reasoning,
    ).toBe('low')
    expect(
      resolveMemoryConfig({
        memory: { reasoning: 'low', maxOutputTokens: 2000, maxTotalOutputTokens: 6000 },
      }).maxTotalOutputTokens,
    ).toBe(6000)
    expect(
      resolveMemoryConfig({ memory: { maxOutputTokens: 4000, maxTotalOutputTokens: 1000 } }).maxTotalOutputTokens,
    ).toBe(4000)
  })
})

describe('stream config', () => {
  it('uses reconnect and idle-timeout defaults', () => {
    expect(resolveStreamConfig({})).toEqual(DEFAULT_STREAM_CONFIG)
  })

  it('accepts bounded overrides and allows disabling the watchdog', () => {
    expect(resolveStreamConfig({ stream: { maxRetries: 2, idleTimeoutMs: 1500 } })).toEqual({
      maxRetries: 2,
      idleTimeoutMs: 1500,
    })
    expect(resolveStreamConfig({ stream: { maxRetries: 0, idleTimeoutMs: 0 } })).toEqual({
      maxRetries: 0,
      idleTimeoutMs: 0,
    })
  })

  it('rejects malformed or unsafe overrides', () => {
    expect(
      resolveStreamConfig({
        stream: { maxRetries: 101, idleTimeoutMs: 50 },
      }),
    ).toEqual(DEFAULT_STREAM_CONFIG)
  })
})

describe('browser config', () => {
  it('normalizes supported modes, CDP endpoints, channels, profile names, and bounded viewport dimensions', () => {
    expect(
      resolveBrowserConfig({
        mode: 'attach',
        cdpEndpoint: ' http://127.0.0.1:9222 ',
        profileDirName: 'Profile 1',
        browser: 'chrome-canary',
        viewport: '1440x900',
        headless: true,
      }),
    ).toEqual({
      mode: 'attach',
      cdpEndpoint: 'http://127.0.0.1:9222',
      profileDirName: 'Profile 1',
      browser: 'chrome-canary',
      viewport: '1440,900',
      headless: true,
    })
  })

  it('drops malformed browser settings, unsafe CDP schemes, traversal profile names, and invalid custom argv', () => {
    expect(
      resolveBrowserConfig({
        mode: 'remote-magic',
        cdpEndpoint: 'javascript:alert(1)',
        profileDirName: '../Escape',
        browser: 'safari',
        viewport: '99999,1',
        command: ' custom-browser ',
        args: ['--stdio', 42],
        enabled: 'yes',
      }),
    ).toEqual({})
  })
})
