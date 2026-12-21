import { createDeepSeek } from '@ai-sdk/deepseek'
import { generateText } from 'ai'

import { PROVIDER_MODELS } from '../src/providers/catalog.js'
import {
  getReasoningEffort,
  getReasoningLevel,
  getReasoningTierOptions,
  getThinkingProviderOptions,
  supportsReasoningTier,
} from '../src/providers/thinking.js'
import { isolateOpenAIAuth } from './provider-env.js'

let restoreOpenAIAuth: () => void

beforeEach(() => {
  restoreOpenAIAuth = isolateOpenAIAuth()
})

afterEach(() => restoreOpenAIAuth())

describe('reasoning tier eligibility and profiles', () => {
  it('gates granular reasoning tiers to matching model families rather than whole providers', () => {
    expect(supportsReasoningTier('openai:gpt-6.3-astra')).toBe(true)
    expect(supportsReasoningTier('openai:gpt-6.2-sol')).toBe(true)
    expect(supportsReasoningTier('google:gemini-4-carbon')).toBe(true)
    expect(supportsReasoningTier('google:gemini-4-neon')).toBe(true)
    expect(supportsReasoningTier('google:gemini-helium')).toBe(true)
    expect(supportsReasoningTier('google:gemini-3.5-flash-lite')).toBe(true)
    expect(supportsReasoningTier('deepseek:deepseek-flash')).toBe(true)
    expect(supportsReasoningTier('zhipu:glm-5.4')).toBe(true)
    expect(supportsReasoningTier('zhipu:glm-5.3')).toBe(true)

    expect(supportsReasoningTier('google:gemini-2.5-pro')).toBe(false)
    expect(supportsReasoningTier('deepseek:deepseek-chat')).toBe(false)
    expect(supportsReasoningTier('zhipu:glm-4.7')).toBe(false)
    expect(supportsReasoningTier('xai:grok-4.20')).toBe(false)
    expect(supportsReasoningTier('alibaba:qwen4-max')).toBe(false)

    expect(getReasoningTierOptions('google:gemini-4-carbon')?.map((t) => t.value)).toEqual(['low', 'medium', 'high'])
    expect(getReasoningTierOptions('google:gemini-4-neon')?.map((t) => t.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(getReasoningTierOptions('google:gemini-helium')?.map((t) => t.value)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
    ])
    expect(getReasoningTierOptions('google:gemini-3.5-flash-lite')?.map((t) => t.value)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
    ])
    expect(getReasoningTierOptions('deepseek:deepseek-flash')?.map((t) => t.value)).toEqual([
      'none',
      'low',
      'high',
      'max',
    ])
    expect(PROVIDER_MODELS.google?.map((m) => m.id)).not.toContain('google:gemini-4-argon')
    expect(getReasoningTierOptions('openai:gpt-6.3-astra')?.map((t) => t.value)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
  })

  it('floors disabled reasoning to low or minimal for models that reject off, including uncatalogued Gemini 3.8/4 ids', () => {
    for (const id of [
      'anthropic:claude-fable-5-2',
      'openai:gpt-6.3-astra',
      'openai:gpt-6.2-astra',
      'google:gemini-4-carbon',
      'google:gemini-4-neon',
      'google:gemini-4-future-model',
      'google:gemini-3.8-flash-001',
      'zhipu:glm-5.4',
      'zhipu:glm-5.3',
    ]) {
      expect(getReasoningEffort(id, false) ?? getReasoningLevel(id, false), id).toBe('low')
    }
    for (const id of ['google:gemini-helium', 'google:gemini-3.5-flash-lite']) {
      expect(getReasoningEffort(id, false), id).toBe('minimal')
      expect(getReasoningLevel(id, false), id).toBe('minimal')
    }
    expect(getReasoningLevel('google:gemini-3.5-flash', false)).toBe('none')
    expect(getReasoningLevel('google:gemini-2.5-pro', false)).toBe('none')
  })
})

describe('getReasoningLevel and getThinkingProviderOptions', () => {
  it('resolves portable tri-state reasoning (explicit tier, on -> high, off -> none, unset -> undefined)', () => {
    expect(getReasoningLevel('openai:gpt-6.2-sol', false, 'medium')).toBe('medium')
    expect(getReasoningLevel('openai:gpt-6.2-sol', true)).toBe('high')
    expect(getReasoningLevel('openai:gpt-6.2-sol', false)).toBe('none')
    expect(getReasoningLevel('openai:gpt-6.2-sol', undefined)).toBeUndefined()
    expect(getReasoningLevel('deepseek:deepseek-chat', false, 'high')).toBe('none')
    expect(getReasoningLevel('xai:grok-4.20', true, 'low')).toBeUndefined()
    expect(getReasoningLevel('alibaba:qwen4-max', true)).toBeUndefined()
  })

  it('routes provider-specific thinking options for Alibaba, Zhipu, DeepSeek, Anthropic, and OpenAI max', () => {
    expect(getThinkingProviderOptions('alibaba:qwen4-max', true)).toEqual({ alibaba: { enableThinking: true } })
    expect(getThinkingProviderOptions('alibaba:qwen4-max', false)).toEqual({ alibaba: { enableThinking: false } })
    expect(getThinkingProviderOptions('zhipu:glm-4.7', false)).toEqual({ zhipu: { thinking: { type: 'disabled' } } })
    expect(getThinkingProviderOptions('zhipu:glm-5.4', false)).toEqual({
      zhipu: { thinking: { type: 'enabled' }, reasoningEffort: 'low' },
    })
    expect(getThinkingProviderOptions('zhipu:glm-5.3-flash', false)).toEqual({
      zhipu: { thinking: { type: 'enabled' }, reasoningEffort: 'low' },
    })
    expect(getThinkingProviderOptions('zhipu:glm-5.3-flash', false, 'high')).toEqual({
      zhipu: { thinking: { type: 'enabled' }, reasoningEffort: 'high' },
    })

    expect(getReasoningLevel('google:gemini-4-neon', false, 'xhigh')).toBeUndefined()
    expect(getReasoningLevel('google:gemini-helium', false, 'xhigh')).toBeUndefined()
    expect(getReasoningLevel('google:gemini-4-neon', false, 'high')).toBe('high')
    expect(getReasoningLevel('moonshotai:kimi-k3.1-pro', false, 'max')).toBe('xhigh')
    expect(getReasoningLevel('deepseek:deepseek-flash', false, 'max')).toBeUndefined()
    expect(getReasoningLevel('deepseek:deepseek-flash', true, 'none')).toBe('none')
    expect(getThinkingProviderOptions('deepseek:deepseek-flash', true, 'none')).toEqual({})
    expect(getThinkingProviderOptions('deepseek:deepseek-flash', true, 'max')).toEqual({
      deepseek: { reasoningEffort: 'max' },
    })
    expect(getThinkingProviderOptions('anthropic:claude-opus-5-5', true, 'max')).toEqual({
      anthropic: { thinking: { type: 'adaptive' }, effort: 'max' },
    })
    expect(getThinkingProviderOptions('openai:gpt-6.3-astra', true, 'max')).toEqual({
      openai: { reasoningEffort: 'max' },
    })
    expect(getThinkingProviderOptions('openai:gpt-6.2-astra', true, 'max')).toEqual({
      openai: { reasoningEffort: 'max' },
    })
    expect(getThinkingProviderOptions('openai:gpt-99', true, 'max')).toEqual({})
  })

  it('sends DeepSeek max natively on the wire without an xhigh compatibility warning', async () => {
    let requestBody: { reasoning_effort?: string } = {}
    const provider = createDeepSeek({
      baseURL: 'https://example.test',
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            id: 'response-1',
            object: 'chat.completion',
            created: 0,
            model: 'deepseek-flash',
            choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    const modelId = 'deepseek:deepseek-flash'
    const reasoning = getReasoningLevel(modelId, true, 'max')
    const providerOptions = getThinkingProviderOptions(modelId, true, 'max')

    const result = await generateText({
      model: provider('deepseek-flash'),
      messages: [{ role: 'user', content: 'hello' }],
      ...(reasoning ? { reasoning } : {}),
      providerOptions: providerOptions as Parameters<typeof generateText>[0]['providerOptions'],
    })

    expect(requestBody.reasoning_effort).toBe('max')
    expect(result.warnings ?? []).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ feature: 'reasoning' })]),
    )
  })

  it('sends DeepSeek off tier as thinking disabled without reasoning_effort', async () => {
    let requestBody: { thinking?: { type?: string }; reasoning_effort?: string } = {}
    const provider = createDeepSeek({
      baseURL: 'https://example.test',
      apiKey: 'test-key',
      fetch: async (_input, init) => {
        requestBody = JSON.parse(String(init?.body))
        return new Response(
          JSON.stringify({
            id: 'response-2',
            object: 'chat.completion',
            created: 0,
            model: 'deepseek-flash',
            choices: [{ index: 0, message: { role: 'assistant', content: 'done' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      },
    })
    const modelId = 'deepseek:deepseek-flash'
    const reasoning = getReasoningLevel(modelId, true, 'none')
    const providerOptions = getThinkingProviderOptions(modelId, true, 'none')

    await generateText({
      model: provider('deepseek-flash'),
      messages: [{ role: 'user', content: 'hello' }],
      ...(reasoning ? { reasoning } : {}),
      providerOptions: providerOptions as Parameters<typeof generateText>[0]['providerOptions'],
    })

    expect(requestBody.thinking).toEqual({ type: 'disabled' })
    expect(requestBody.reasoning_effort).toBeUndefined()
  })
})
