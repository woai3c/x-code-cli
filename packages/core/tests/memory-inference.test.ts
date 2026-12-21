import { NoOutputGeneratedError } from 'ai'

import {
  outputBudgetSteps,
  reasoningControls,
  resetMemoryInferenceState,
  runMemoryInference,
} from '../src/knowledge/memory/inference.js'
import { isolateOpenAIAuth } from './provider-env.js'

let restoreOpenAIAuth: () => void

describe('memory inference policy', () => {
  beforeEach(() => {
    restoreOpenAIAuth = isolateOpenAIAuth()
    resetMemoryInferenceState()
  })
  afterEach(() => restoreOpenAIAuth())

  it('starts ordinary models with thinking off and deterministic sampling', async () => {
    const generate = vi.fn().mockResolvedValue({ output: {} })

    await runMemoryInference({
      modelId: 'deepseek:deepseek-v4-pro',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate,
    })

    expect(generate).toHaveBeenCalledWith({ maxOutputTokens: 1500, reasoning: 'none', temperature: 0 })
  })

  it('starts models that require thinking at low effort without temperature', async () => {
    const generate = vi.fn().mockResolvedValue({ output: {} })

    await runMemoryInference({
      modelId: 'google:gemini-3.5-flash',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate,
    })

    expect(generate).toHaveBeenCalledWith({ maxOutputTokens: 1500, reasoning: 'low' })
  })

  it('keeps current always-thinking families at their minimum effort', async () => {
    const generate = vi.fn().mockResolvedValue({ output: {} })

    await runMemoryInference({
      modelId: 'anthropic:claude-fable-5-1',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate,
    })

    expect(generate).toHaveBeenCalledWith({ maxOutputTokens: 1500, reasoning: 'low' })
  })

  it('uses the minimum GLM-5.3/5.4 effort for memory inference', async () => {
    for (const modelId of ['zhipu:glm-5.4', 'zhipu:glm-5.3', 'zhipu:glm-5.3-flash']) {
      const generate = vi.fn().mockResolvedValue({ output: {} })

      await runMemoryInference({
        modelId,
        maxOutputTokens: 1500,
        maxTotalOutputTokens: 8192,
        generate,
      })

      expect(generate).toHaveBeenCalledWith({
        maxOutputTokens: 1500,
        providerOptions: {
          zhipu: { thinking: { type: 'enabled' }, reasoningEffort: 'low' },
        },
      })
    }
  })

  it('uses minimal thinking for Gemini Helium and low thinking for Gemini 4 Neon', async () => {
    const heliumGenerate = vi.fn().mockResolvedValue({ output: {} })
    await runMemoryInference({
      modelId: 'google:gemini-helium',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate: heliumGenerate,
    })
    expect(heliumGenerate).toHaveBeenCalledWith({ maxOutputTokens: 1500, reasoning: 'minimal' })

    const neonGenerate = vi.fn().mockResolvedValue({ output: {} })
    await runMemoryInference({
      modelId: 'google:gemini-4-neon',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate: neonGenerate,
    })
    expect(neonGenerate).toHaveBeenCalledWith({ maxOutputTokens: 1500, reasoning: 'low' })
  })

  it('omits unsupported reasoning controls for fixed-reasoning Grok 4.20', async () => {
    const generate = vi.fn().mockResolvedValue({ output: {} })

    await runMemoryInference({
      modelId: 'xai:grok-4.20',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate,
    })

    expect(generate).toHaveBeenCalledWith({ maxOutputTokens: 1500 })
  })

  it('starts OpenAI models without an off tier at low effort without temperature', async () => {
    const generate = vi.fn().mockResolvedValue({ output: {} })

    await runMemoryInference({
      modelId: 'openai:gpt-5.6-sol',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate,
    })

    expect(generate).toHaveBeenCalledWith({ maxOutputTokens: 1500, reasoning: 'low' })
  })

  it('falls back from unsupported reasoning controls and remembers the result', async () => {
    const wrapped = Object.assign(new Error('Failed after 1 attempt'), {
      lastError: new Error('reasoning_effort none is not supported by this model'),
    })
    const first = vi.fn().mockRejectedValueOnce(wrapped).mockResolvedValueOnce({ output: {} })

    await runMemoryInference({
      modelId: 'openai:gpt-4.1',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate: first,
    })

    expect(first).toHaveBeenNthCalledWith(1, { maxOutputTokens: 1500, reasoning: 'none', temperature: 0 })
    expect(first).toHaveBeenNthCalledWith(2, { maxOutputTokens: 1500, reasoning: 'low' })
    expect(reasoningControls('openai:gpt-4.1', 'auto')).toEqual(['low', 'provider-default'])
  })

  it('learns when a provider silently keeps reasoning enabled', async () => {
    await runMemoryInference({
      modelId: 'deepseek:deepseek-v4-pro',
      maxOutputTokens: 1500,
      generate: async () => ({ usage: { outputTokenDetails: { reasoningTokens: 300 } } }),
    })

    expect(reasoningControls('deepseek:deepseek-v4-pro', 'auto')).toEqual(['low', 'provider-default'])
  })

  it('retries the same reasoning control without an unsupported temperature', async () => {
    const generate = vi
      .fn()
      .mockRejectedValueOnce(new Error('temperature must be omitted for this model'))
      .mockResolvedValueOnce({ output: {} })

    await runMemoryInference({
      modelId: 'deepseek:deepseek-v4-pro',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate,
    })

    expect(generate).toHaveBeenNthCalledWith(1, { maxOutputTokens: 1500, reasoning: 'none', temperature: 0 })
    expect(generate).toHaveBeenNthCalledWith(2, { maxOutputTokens: 1500, reasoning: 'none' })
  })

  it('raises only the output budget after empty structured output', async () => {
    const generate = vi.fn().mockRejectedValueOnce(new NoOutputGeneratedError()).mockResolvedValueOnce({ output: {} })

    await runMemoryInference({
      modelId: 'deepseek:deepseek-v4-pro',
      maxOutputTokens: 1500,
      maxTotalOutputTokens: 8192,
      generate,
    })

    expect(generate).toHaveBeenNthCalledWith(1, { maxOutputTokens: 1500, reasoning: 'none', temperature: 0 })
    expect(generate).toHaveBeenNthCalledWith(2, { maxOutputTokens: 4096, reasoning: 'none', temperature: 0 })
    expect(outputBudgetSteps(1500, 8192)).toEqual([1500, 4096, 8192])
  })

  it('does not retry structured selector failures when escalation is disabled', async () => {
    const generate = vi.fn().mockRejectedValue(new NoOutputGeneratedError())

    await expect(
      runMemoryInference({
        modelId: 'google:gemini-3.5-flash',
        maxOutputTokens: 1024,
        retryStructuredOutput: false,
        generate,
      }),
    ).rejects.toThrow('No output generated')
    expect(generate).toHaveBeenCalledTimes(1)
  })
})
