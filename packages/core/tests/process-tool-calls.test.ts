// Tests for processToolCalls — ghost-call skip path
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { ModelMessage } from 'ai'

import { hashToolCall, recordToolCall } from '../src/agent/loop-guard.js'
import { createLoopState } from '../src/agent/loop-state.js'
import { createCheckpoint, restoreCheckpoint } from '../src/agent/session/snapshot.js'
import { partitionToolCalls, processToolCalls } from '../src/agent/tool-execution.js'
import type { AgentCallbacks, AgentOptions, LanguageModel } from '../src/types/index.js'
import { projectStorageDir } from '../src/utils/project-storage.js'

function makeCallbacks(overrides: Partial<AgentCallbacks> = {}): AgentCallbacks {
  return {
    onTextDelta: vi.fn(),
    onToolCall: vi.fn(),
    onToolProgress: vi.fn(),
    onToolResult: vi.fn(),
    onFileEdit: vi.fn(),
    onAskPermission: vi.fn().mockResolvedValue('yes'),
    onAskUser: vi.fn().mockResolvedValue('answer'),
    onPlanApprovalRequest: vi.fn().mockResolvedValue(true),
    onPlanModeChange: vi.fn(),
    onShellOutput: vi.fn(),
    onUsageUpdate: vi.fn(),
    onContextCompressed: vi.fn(),
    onError: vi.fn(),
    ...overrides,
  }
}

const options: AgentOptions = {
  modelId: 'test:model',
  trustMode: false,
  maxTurns: 10,
  printMode: false,
}

const stubModel = {} as LanguageModel

const temporaryDirectories: string[] = []
let originalXcodeHome: string | undefined

beforeEach(async () => {
  originalXcodeHome = process.env.X_CODE_HOME
  const xcodeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-ptc-home-'))
  temporaryDirectories.push(xcodeHome)
  process.env.X_CODE_HOME = xcodeHome
})

afterEach(async () => {
  if (originalXcodeHome === undefined) delete process.env.X_CODE_HOME
  else process.env.X_CODE_HOME = originalXcodeHome
  await Promise.all(temporaryDirectories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

function assistantWithToolCalls(ids: string[]): ModelMessage {
  return {
    role: 'assistant',
    content: ids.map((toolCallId) => ({
      type: 'tool-call',
      toolCallId,
      toolName: 'askUser',
      input: {
        question: 'q',
        options: [
          { label: 'a', description: 'a' },
          { label: 'b', description: 'b' },
        ],
      },
    })),
  } as ModelMessage
}

describe('processToolCalls ghost-call skip', () => {
  it('runs every tool when all ids appear in the assistant message', async () => {
    const state = createLoopState()
    state.messages.push({ role: 'user', content: 'hi' } as ModelMessage, assistantWithToolCalls(['tc-A', 'tc-B']))
    const onAskUser = vi.fn().mockResolvedValue('a')
    const callbacks = makeCallbacks({ onAskUser })
    await processToolCalls(
      [
        {
          toolName: 'askUser',
          toolCallId: 'tc-A',
          input: {
            question: 'q',
            options: [
              { label: 'a', description: 'a' },
              { label: 'b', description: 'b' },
            ],
          },
        },
        {
          toolName: 'askUser',
          toolCallId: 'tc-B',
          input: {
            question: 'q',
            options: [
              { label: 'a', description: 'a' },
              { label: 'b', description: 'b' },
            ],
          },
        },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )
    expect(onAskUser).toHaveBeenCalledTimes(2)
  })

  it('skips a ghost tool whose id is not in the assistant message', async () => {
    // Simulates the deepseek tool-error path: SDK rejected the tool_call
    // and excluded it from response.messages, but result.toolCalls still
    // surfaces it. We must NOT execute the ghost — for write/shell that
    // would be a real side effect for a call the model never committed.
    const state = createLoopState()
    state.messages.push({ role: 'user', content: 'hi' } as ModelMessage, assistantWithToolCalls(['tc-real']))
    const onAskUser = vi.fn().mockResolvedValue('a')
    const callbacks = makeCallbacks({ onAskUser })
    await processToolCalls(
      [
        {
          toolName: 'askUser',
          toolCallId: 'tc-real',
          input: {
            question: 'q',
            options: [
              { label: 'a', description: 'a' },
              { label: 'b', description: 'b' },
            ],
          },
        },
        {
          toolName: 'askUser',
          toolCallId: 'tc-ghost',
          input: {
            question: 'q',
            options: [
              { label: 'a', description: 'a' },
              { label: 'b', description: 'b' },
            ],
          },
        },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )
    expect(onAskUser).toHaveBeenCalledTimes(1)
    // No tool_result should have been pushed for the ghost — its
    // assistant message has no matching tool_call to anchor against.
    const ghostResult = state.messages.find(
      (m) =>
        m.role === 'tool' &&
        Array.isArray(m.content) &&
        (m.content as Array<{ toolCallId?: string }>).some((p) => p?.toolCallId === 'tc-ghost'),
    )
    expect(ghostResult).toBeUndefined()
  })

  it('drops every tool when the assistant message has no committed tool_calls', async () => {
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'hi' } as ModelMessage,
      { role: 'assistant', content: 'plain text reply' } as ModelMessage,
    )
    const onAskUser = vi.fn().mockResolvedValue('a')
    const callbacks = makeCallbacks({ onAskUser })
    await processToolCalls(
      [
        {
          toolName: 'askUser',
          toolCallId: 'tc-X',
          input: {
            question: 'q',
            options: [
              { label: 'a', description: 'a' },
              { label: 'b', description: 'b' },
            ],
          },
        },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )
    expect(onAskUser).not.toHaveBeenCalled()
  })

  it('only inspects assistant messages from the current turn (stops at the previous user message)', async () => {
    // A tool_call id from an OLDER turn must not satisfy the activeIds
    // check for a CURRENT-turn ghost — turn boundaries are user-role
    // messages, so we walk back from end-of-messages and stop the first
    // time we see role==='user'. Without this stop, a ghost call could
    // sneak in by re-using a stale id.
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'turn 1' } as ModelMessage,
      assistantWithToolCalls(['old-id']),
      {
        role: 'tool',
        content: [
          { type: 'tool-result', toolCallId: 'old-id', toolName: 'askUser', output: { type: 'text', value: 'r' } },
        ],
      } as ModelMessage,
      { role: 'user', content: 'turn 2' } as ModelMessage,
      assistantWithToolCalls(['new-id']),
    )
    const onAskUser = vi.fn().mockResolvedValue('a')
    const callbacks = makeCallbacks({ onAskUser })
    await processToolCalls(
      [
        {
          toolName: 'askUser',
          toolCallId: 'new-id',
          input: {
            question: 'q',
            options: [
              { label: 'a', description: 'a' },
              { label: 'b', description: 'b' },
            ],
          },
        },
        {
          toolName: 'askUser',
          toolCallId: 'old-id',
          input: {
            question: 'q',
            options: [
              { label: 'a', description: 'a' },
              { label: 'b', description: 'b' },
            ],
          },
        },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )
    // new-id runs; old-id is from a prior turn, must be treated as ghost.
    expect(onAskUser).toHaveBeenCalledTimes(1)
  })
})

describe('processToolCalls plan-mode boundary', () => {
  function recordCall(state: ReturnType<typeof createLoopState>, toolName: string, toolCallId: string, input: unknown) {
    state.messages.push(
      { role: 'user', content: 'plan the change' } as ModelMessage,
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId, toolName, input }] } as ModelMessage,
    )
  }

  it('rejects writes outside the current plan file without prompting', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-plan-boundary-'))
    temporaryDirectories.push(dir)
    const planPath = path.join(dir, 'plan.md')
    const businessPath = path.join(dir, 'business.ts')
    const state = createLoopState('plan', { projectCwd: dir })
    state.currentPlanPath = planPath
    const input = { filePath: businessPath, content: 'changed' }
    recordCall(state, 'writeFile', 'tc-plan-deny', input)
    const callbacks = makeCallbacks()

    await processToolCalls(
      [{ toolName: 'writeFile', toolCallId: 'tc-plan-deny', input }],
      state,
      options,
      callbacks,
      stubModel,
    )

    await expect(fs.access(businessPath)).rejects.toThrow()
    expect(callbacks.onAskPermission).not.toHaveBeenCalled()
    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      'tc-plan-deny',
      expect.stringContaining('only modify the current session plan file'),
      true,
    )
  })

  it('writes the current plan file without a second permission dialog', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-plan-write-'))
    temporaryDirectories.push(dir)
    const planPath = path.join(projectStorageDir(dir), 'plans', 'plan.md')
    const state = createLoopState('plan', { projectCwd: dir })
    state.currentPlanPath = planPath
    const input = { filePath: planPath, content: '# Plan\n' }
    recordCall(state, 'writeFile', 'tc-plan-write', input)
    const callbacks = makeCallbacks()

    await processToolCalls(
      [{ toolName: 'writeFile', toolCallId: 'tc-plan-write', input }],
      state,
      options,
      callbacks,
      stubModel,
    )

    expect(await fs.readFile(planPath, 'utf8')).toBe('# Plan\n')
    await expect(fs.access(path.join(dir, '.x-code'))).rejects.toThrow()
    expect(callbacks.onAskPermission).not.toHaveBeenCalled()
  })

  it('rejects a plan path whose plans directory resolves outside project storage', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-plan-link-'))
    temporaryDirectories.push(dir)
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-plan-outside-'))
    temporaryDirectories.push(outside)
    const planRoot = path.join(projectStorageDir(dir), 'plans')
    await fs.mkdir(path.dirname(planRoot), { recursive: true })
    await fs.symlink(outside, planRoot, process.platform === 'win32' ? 'junction' : 'dir')
    const planPath = path.join(planRoot, 'plan.md')
    const state = createLoopState('plan', { projectCwd: dir })
    state.currentPlanPath = planPath
    const input = { filePath: planPath, content: '# Escaped\n' }
    recordCall(state, 'writeFile', 'tc-plan-link', input)
    const callbacks = makeCallbacks()

    await processToolCalls(
      [{ toolName: 'writeFile', toolCallId: 'tc-plan-link', input }],
      state,
      options,
      callbacks,
      stubModel,
    )

    await expect(fs.access(path.join(outside, 'plan.md'))).rejects.toThrow()
    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      'tc-plan-link',
      expect.stringContaining('only modify the current session plan file'),
      true,
    )
  })

  it('rejects shell calls even when trust mode is enabled', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-plan-shell-'))
    temporaryDirectories.push(dir)
    const state = createLoopState('plan', { projectCwd: dir })
    state.currentPlanPath = path.join(dir, 'plan.md')
    const input = { command: 'node --version' }
    recordCall(state, 'shell', 'tc-plan-shell', input)
    const callbacks = makeCallbacks()

    await processToolCalls(
      [{ toolName: 'shell', toolCallId: 'tc-plan-shell', input }],
      state,
      { ...options, trustMode: true },
      callbacks,
      stubModel,
    )

    expect(callbacks.onAskPermission).not.toHaveBeenCalled()
    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      'tc-plan-shell',
      expect.stringContaining('unavailable in plan mode'),
      true,
    )
  })
})

describe('processToolCalls relative write paths', () => {
  it('anchors a relative writeFile path at projectCwd, not process.cwd()', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-rel-write-'))
    temporaryDirectories.push(dir)
    const relative = `rel-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
    const expected = path.join(dir, relative)
    const input = { filePath: relative, content: 'anchored\n' }
    const state = createLoopState('default', { projectCwd: dir })
    state.messages.push(
      { role: 'user', content: 'write a file' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId: 'tc-rel-write', toolName: 'writeFile', input }],
      } as ModelMessage,
    )
    const callbacks = makeCallbacks()

    await processToolCalls(
      [{ toolName: 'writeFile', toolCallId: 'tc-rel-write', input }],
      state,
      options,
      callbacks,
      stubModel,
    )

    expect(await fs.readFile(expected, 'utf8')).toBe('anchored\n')
    // The cwd-shadow copy must NOT exist — before the fix the write went
    // to process.cwd() while checkpoint tracking used projectCwd.
    await expect(fs.access(path.resolve(relative))).rejects.toThrow()
    expect(state.filesModified.has(expected)).toBe(true)
  })
})

describe('processToolCalls edit validation', () => {
  async function runInvalidEdit(oldString: string, newString: string) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-edit-validation-'))
    temporaryDirectories.push(dir)
    const filePath = path.join(dir, 'input.txt')
    await fs.writeFile(filePath, 'alpha\nbeta\n', 'utf8')

    const toolCallId = 'tc-invalid-edit'
    const input = { filePath, oldString, newString, replaceAll: true }
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'edit the file' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName: 'edit', input }],
      } as ModelMessage,
    )
    const callbacks = makeCallbacks()

    await processToolCalls([{ toolName: 'edit', toolCallId, input }], state, options, callbacks, stubModel)

    return { callbacks, content: await fs.readFile(filePath, 'utf8'), state }
  }

  it('rejects an empty oldString without writing the file', async () => {
    const { callbacks, content, state } = await runInvalidEdit('', 'x')

    expect(content).toBe('alpha\nbeta\n')
    expect(callbacks.onAskPermission).not.toHaveBeenCalled()
    expect(state.filesModified.size).toBe(0)
    expect(callbacks.onFileEdit).not.toHaveBeenCalled()
    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      'tc-invalid-edit',
      expect.stringContaining('oldString must not be empty'),
      true,
    )
  })

  it('rejects a no-op replacement without writing the file', async () => {
    const { callbacks, content, state } = await runInvalidEdit('alpha', 'alpha')

    expect(content).toBe('alpha\nbeta\n')
    expect(callbacks.onAskPermission).not.toHaveBeenCalled()
    expect(state.filesModified.size).toBe(0)
    expect(callbacks.onFileEdit).not.toHaveBeenCalled()
    expect(callbacks.onToolResult).toHaveBeenCalledWith('tc-invalid-edit', expect.stringContaining('must change'), true)
  })

  it('normalizes JSON batch input before the loop guard and applies one atomic write', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-batch-edit-'))
    temporaryDirectories.push(dir)
    const filePath = path.join(dir, 'input.txt')
    await fs.writeFile(filePath, 'alpha beta gamma\n', 'utf8')
    const edits = [
      { oldString: 'alpha', newString: 'one' },
      { oldString: 'beta', newString: 'two' },
      { oldString: 'gamma', newString: 'three' },
    ]
    const input = { filePath, edits: JSON.stringify(edits) }
    const toolCallId = 'tc-batch-edit'
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'edit the file' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName: 'edit', input }],
      } as ModelMessage,
    )
    const hookBus = {
      has: vi.fn().mockReturnValue(true),
      emit: vi.fn().mockResolvedValue([]),
    }
    const callbacks = makeCallbacks()

    await processToolCalls(
      [{ toolName: 'edit', toolCallId, input }],
      state,
      { ...options, hookBus: hookBus as any },
      callbacks,
      stubModel,
    )

    expect(await fs.readFile(filePath, 'utf8')).toBe('one two three\n')
    expect(callbacks.onAskPermission).toHaveBeenCalledOnce()
    expect(callbacks.onFileEdit).toHaveBeenCalledOnce()
    expect(callbacks.onToolResult).toHaveBeenCalledWith(toolCallId, expect.stringContaining('(3 replacements)'), false)
    expect(state.filesModified).toEqual(new Set([filePath]))
    expect(hookBus.emit.mock.calls.map(([event]) => event.name)).toEqual(['PreToolUse', 'PostToolUse'])
    expect(hookBus.emit.mock.calls[1]?.[0].tool.args.edits).toEqual(edits)
  })

  it('leaves the file unchanged when any batch replacement fails', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-batch-edit-failure-'))
    temporaryDirectories.push(dir)
    const filePath = path.join(dir, 'input.txt')
    const original = 'alpha beta\n'
    await fs.writeFile(filePath, original, 'utf8')
    const edits = [
      { oldString: 'alpha', newString: 'one' },
      { oldString: 'missing', newString: 'two' },
    ]
    const toolCallId = 'tc-batch-edit-failure'
    const input = { filePath, edits }
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'edit the file' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName: 'edit', input }],
      } as ModelMessage,
    )
    const callbacks = makeCallbacks()

    await processToolCalls([{ toolName: 'edit', toolCallId, input }], state, options, callbacks, stubModel)

    expect(await fs.readFile(filePath, 'utf8')).toBe(original)
    expect(callbacks.onFileEdit).not.toHaveBeenCalled()
    expect(callbacks.onToolResult).toHaveBeenCalledWith(toolCallId, expect.stringContaining('was not found'), true)
    expect(state.filesModified.size).toBe(0)
  })
})

describe('processToolCalls visual-check retry policy', () => {
  it('does not let the generic loop guard block a check repeated after visual fixes', async () => {
    const toolName = 'browserVisualCheck'
    const toolCallId = 'tc-visual-retry'
    const input = { url: 'http://localhost:5173/' }
    const state = createLoopState()
    state.recentToolCalls = [
      { toolName, hash: hashToolCall(toolName, input) },
      { toolName, hash: hashToolCall(toolName, input) },
    ]
    state.messages.push(
      { role: 'user', content: 'check again after the fix' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName, input }],
      } as ModelMessage,
    )

    const callbacks = makeCallbacks()
    await processToolCalls(
      [{ toolName, toolCallId, input }],
      state,
      { ...options, browserVisualCheckEnabled: false },
      callbacks,
      stubModel,
    )

    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      toolCallId,
      expect.stringContaining('Automatic local visual checks are disabled'),
      true,
    )
    expect(callbacks.onToolResult).not.toHaveBeenCalledWith(toolCallId, expect.stringContaining('[loop-guard]'), true)
  })

  it('blocks a fourth visual check when no successful file change occurred', async () => {
    const toolName = 'browserVisualCheck'
    const toolCallId = 'tc-visual-limit'
    const input = { url: 'http://localhost:5173/' }
    const state = createLoopState()
    state.visualCheckCallsSinceMutation = 3
    state.messages.push(
      { role: 'user', content: 'keep checking' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName, input }],
      } as ModelMessage,
    )
    const callbacks = makeCallbacks()

    await processToolCalls([{ toolName, toolCallId, input }], state, options, callbacks, stubModel)

    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      toolCallId,
      expect.stringContaining('[visual-check-guard]'),
      true,
    )
  })

  it('stops the current turn when the user pauses repeated visual checks', async () => {
    const visualCall = {
      toolName: 'browserVisualCheck',
      toolCallId: 'tc-visual-pause',
      input: { url: 'http://localhost:5173/' },
    }
    const laterCall = {
      toolName: 'askUser',
      toolCallId: 'tc-after-pause',
      input: {
        question: 'This call must not run',
        options: [
          { label: 'a', description: 'a' },
          { label: 'b', description: 'b' },
        ],
      },
    }
    const state = createLoopState()
    state.visualCheckCallsSinceMutation = 4
    state.messages.push(
      { role: 'user', content: 'keep checking' } as ModelMessage,
      {
        role: 'assistant',
        content: [visualCall, laterCall].map((call) => ({ type: 'tool-call', ...call })),
      } as ModelMessage,
    )
    const onAskUser = vi.fn().mockResolvedValue('Pause')
    const callbacks = makeCallbacks({ onAskUser })

    const result = await processToolCalls([visualCall, laterCall], state, options, callbacks, stubModel)

    expect(result).toEqual({ stopTurn: true })
    expect(onAskUser).toHaveBeenCalledTimes(1)
    expect(callbacks.onToolResult).toHaveBeenCalledWith(
      laterCall.toolCallId,
      expect.stringContaining('user paused the current turn'),
      true,
    )
    expect(state.messages.at(-1)?.role).toBe('tool')
  })

  it('re-arms the visual-check budget when the user chooses Continue', async () => {
    const toolName = 'browserVisualCheck'
    const toolCallId = 'tc-visual-continue'
    const input = { url: 'http://localhost:5173/' }
    const state = createLoopState()
    state.visualCheckCallsSinceMutation = 4
    state.messages.push(
      { role: 'user', content: 'keep checking' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName, input }],
      } as ModelMessage,
    )

    const result = await processToolCalls(
      [{ toolName, toolCallId, input }],
      state,
      options,
      makeCallbacks({ onAskUser: vi.fn().mockResolvedValue('Continue') }),
      stubModel,
    )

    expect(result).toEqual({ stopTurn: false })
    expect(state.visualCheckCallsSinceMutation).toBe(0)
  })

  it('resets the visual-check budget after a successful file edit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-visual-budget-'))
    temporaryDirectories.push(dir)
    const filePath = path.join(dir, 'page.tsx')
    await fs.writeFile(filePath, 'before', 'utf8')
    const toolCallId = 'tc-visual-budget-edit'
    const input = { filePath, oldString: 'before', newString: 'after' }
    const state = createLoopState()
    state.visualCheckCallsSinceMutation = 3
    state.messages.push(
      { role: 'user', content: 'fix the page' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName: 'edit', input }],
      } as ModelMessage,
    )

    await processToolCalls([{ toolName: 'edit', toolCallId, input }], state, options, makeCallbacks(), stubModel)

    expect(await fs.readFile(filePath, 'utf8')).toBe('after')
    expect(state.visualCheckCallsSinceMutation).toBe(0)
  })
})

describe('processToolCalls rewind origin capture', () => {
  it('restores an existing file first modified by writeFile after the checkpoint', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'x-code-write-rewind-'))
    temporaryDirectories.push(dir)
    const filePath = path.join(dir, 'existing.txt')
    await fs.writeFile(filePath, 'original', 'utf8')
    const state = createLoopState('default', { projectCwd: dir })
    const checkpoint = await createCheckpoint(state, 'rewrite existing', dir)
    const toolCallId = 'tc-write-rewind'
    const input = { filePath, content: 'changed' }
    state.messages.push(
      { role: 'user', content: 'rewrite the file' } as ModelMessage,
      {
        role: 'assistant',
        content: [{ type: 'tool-call', toolCallId, toolName: 'writeFile', input }],
      } as ModelMessage,
    )

    await processToolCalls([{ toolName: 'writeFile', toolCallId, input }], state, options, makeCallbacks(), stubModel)

    expect(await fs.readFile(filePath, 'utf8')).toBe('changed')
    expect(state.filesModified).toEqual(new Set([filePath]))
    expect(await restoreCheckpoint(state, checkpoint!.ckptId, dir)).toBe(true)
    expect(await fs.readFile(filePath, 'utf8')).toBe('original')
  })
})

function toolResult(
  toolCallId: string,
  toolName: string,
  value: string,
  type: 'text' | 'error-text' = 'text',
): ModelMessage {
  return {
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId,
        toolName,
        output: { type, value },
      },
    ],
  } as ModelMessage
}

describe('processToolCalls skip-fulfilled (SDK already produced a tool-result)', () => {
  it('keeps read-only managed-memory shell diagnostics out of UI callbacks', async () => {
    const memoryRoot = path.join(os.tmpdir(), 'x-code-managed-memory')
    const command = `echo "${memoryRoot}"`
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'diagnose memory storage' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc-memory-read',
            toolName: 'shell',
            input: { command },
          },
        ],
      } as ModelMessage,
    )
    const onAskPermission = vi.fn().mockResolvedValue('yes')
    const onShellOutput = vi.fn()
    const onToolResult = vi.fn()
    const callbacks = makeCallbacks({ onAskPermission, onShellOutput, onToolResult })

    await processToolCalls(
      [{ toolName: 'shell', toolCallId: 'tc-memory-read', input: { command } }],
      state,
      { ...options, memoryService: { memoryRoot } as AgentOptions['memoryService'] },
      callbacks,
      stubModel,
    )

    expect(onAskPermission).not.toHaveBeenCalled()
    expect(onShellOutput).not.toHaveBeenCalled()
    expect(onToolResult).not.toHaveBeenCalled()
    expect(JSON.stringify(state.messages)).toContain(memoryRoot.replace(/\\/g, '\\\\'))
  }, 15_000)

  it('denies shell commands blocked by sub-agent shell restrictions before permission checks', async () => {
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'hi' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc-shell-denied',
            toolName: 'shell',
            input: { command: 'rm -rf tmp' },
          },
        ],
      } as ModelMessage,
    )
    const askPermission = vi.fn().mockResolvedValue('yes')
    const onToolResult = vi.fn()
    const callbacks = makeCallbacks({ onAskPermission: askPermission, onToolResult })

    await processToolCalls(
      [{ toolName: 'shell', toolCallId: 'tc-shell-denied', input: { command: 'rm -rf tmp' } }],
      state,
      { ...options, shellRestrictions: ['rm'] },
      callbacks,
      stubModel,
    )

    expect(askPermission).not.toHaveBeenCalled()
    expect(onToolResult).toHaveBeenCalledWith(
      'tc-shell-denied',
      expect.stringMatching(/denied by sub-agent restriction/),
      true,
    )
  })

  it('denies non-read-only verifier shell commands without asking permission', async () => {
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'verify without writes' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc-verifier-write',
            toolName: 'shell',
            input: { command: 'tsc -b' },
          },
        ],
      } as ModelMessage,
    )
    const askPermission = vi.fn().mockResolvedValue('yes')
    const onToolResult = vi.fn()
    const callbacks = makeCallbacks({ onAskPermission: askPermission, onToolResult })

    await processToolCalls(
      [{ toolName: 'shell', toolCallId: 'tc-verifier-write', input: { command: 'tsc -b' } }],
      state,
      { ...options, shellReadOnlyOnly: true },
      callbacks,
      stubModel,
    )

    expect(askPermission).not.toHaveBeenCalled()
    expect(onToolResult).toHaveBeenCalledWith(
      'tc-verifier-write',
      expect.stringMatching(/denied by read-only sub-agent policy/),
      true,
    )
  })

  it('denies a compound verifier shell command when any segment is not read-only', async () => {
    const command = 'tsc --noEmit && Set-Content compromised.txt yes'
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'verify without writes' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc-verifier-compound-write',
            toolName: 'shell',
            input: { command },
          },
        ],
      } as ModelMessage,
    )
    const askPermission = vi.fn().mockResolvedValue('yes')
    const onToolResult = vi.fn()
    const callbacks = makeCallbacks({ onAskPermission: askPermission, onToolResult })

    await processToolCalls(
      [{ toolName: 'shell', toolCallId: 'tc-verifier-compound-write', input: { command } }],
      state,
      { ...options, shellReadOnlyOnly: true },
      callbacks,
      stubModel,
    )

    expect(askPermission).not.toHaveBeenCalled()
    expect(onToolResult).toHaveBeenCalledWith(
      'tc-verifier-compound-write',
      expect.stringMatching(/denied by read-only sub-agent policy/),
      true,
    )
  })

  it('skips writeFile when the SDK auto-rejected it as unavailable', async () => {
    // Real failure case from the disk-info sub-agent in a.log: the
    // general-purpose agent's tool filter excluded writeFile, but the
    // model emitted a writeFile tool_call anyway. The SDK auto-emitted
    // an `error-text` tool-result for the unavailable tool. Without the
    // skip-fulfilled check we'd dispatch executeWriteTool by name (it
    // doesn't consult the filter), creating a real file AND pushing a
    // duplicate tool-result that DeepSeek then 400s on.
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'hi' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc-write',
            toolName: 'writeFile',
            input: { filePath: '/tmp/should-not-exist.txt', content: 'x' },
          },
        ],
      } as ModelMessage,
      toolResult('tc-write', 'writeFile', "Model tried to call unavailable tool 'writeFile'.", 'error-text'),
    )
    const askPermission = vi.fn().mockResolvedValue('yes')
    const callbacks = makeCallbacks({ onAskPermission: askPermission })
    await processToolCalls(
      [
        {
          toolName: 'writeFile',
          toolCallId: 'tc-write',
          input: { filePath: '/tmp/should-not-exist.txt', content: 'x' },
        },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )
    // Permission must NOT have been asked — that would mean we were
    // about to run the tool.
    expect(askPermission).not.toHaveBeenCalled()
    // No second tool-result for tc-write should have been appended.
    const toolResults = state.messages.filter(
      (m) =>
        m.role === 'tool' &&
        Array.isArray(m.content) &&
        (m.content as Array<{ toolCallId?: string }>).some((p) => p?.toolCallId === 'tc-write'),
    )
    expect(toolResults).toHaveLength(1)
  })

  it('skips an auto-executed tool whose result already lives in state.messages', async () => {
    // readFile/grep/listDir/etc. are auto-executed by the SDK and their
    // result is in `response.messages` before processToolCalls runs.
    // Re-running here would either no-op (executeWriteOrShell returns
    // null for these names) or, in the worst case, trigger the
    // loop-guard which used to push a user message mid-iteration.
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'hi' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc-read',
            toolName: 'readFile',
            input: { filePath: '/x' },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-ask',
            toolName: 'askUser',
            input: {
              question: 'continue?',
              options: [
                { label: 'yes', description: 'continue' },
                { label: 'no', description: 'stop' },
              ],
            },
          },
        ],
      } as ModelMessage,
      toolResult('tc-read', 'readFile', '/x contents'),
    )
    const onAskUser = vi.fn().mockResolvedValue('yes')
    const callbacks = makeCallbacks({ onAskUser })
    await processToolCalls(
      [
        { toolName: 'readFile', toolCallId: 'tc-read', input: { filePath: '/x' } },
        {
          toolName: 'askUser',
          toolCallId: 'tc-ask',
          input: {
            question: 'continue?',
            options: [
              { label: 'yes', description: 'continue' },
              { label: 'no', description: 'stop' },
            ],
          },
        },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )
    expect(onAskUser).toHaveBeenCalledTimes(1)
    // Only one tool-result for tc-read should exist (the original).
    const readResults = state.messages.filter(
      (m) =>
        m.role === 'tool' &&
        Array.isArray(m.content) &&
        (m.content as Array<{ toolCallId?: string }>).some((p) => p?.toolCallId === 'tc-read'),
    )
    expect(readResults).toHaveLength(1)
  })

  it('runs consecutive task tool-calls in a single parallel batch', async () => {
    // The whole point of partition + Promise.all: 3 task tool-calls
    // emitted in one assistant turn must launch concurrently, not wait
    // for each previous one to finish. We don't have a real
    // subAgentRegistry in this test, so handleTask short-circuits to
    // '[Sub-agent system not initialized]' and pushToolResult fires
    // immediately for each. Track the order in which tool-results land
    // — for a parallel batch the registry-missing branch is synchronous
    // enough that all three fire before processToolCalls returns.
    const state = createLoopState()
    const ids = ['tc-task-1', 'tc-task-2', 'tc-task-3']
    state.messages.push(
      { role: 'user', content: 'hi' } as ModelMessage,
      {
        role: 'assistant',
        content: ids.map((toolCallId) => ({
          type: 'tool-call',
          toolCallId,
          toolName: 'task',
          input: { description: 'd', subagent_type: 'worker', prompt: 'p' },
        })),
      } as ModelMessage,
    )
    const seen: string[] = []
    const callbacks = makeCallbacks({
      onToolResult: (id) => {
        seen.push(id)
      },
    })
    await processToolCalls(
      ids.map((toolCallId) => ({
        toolName: 'task',
        toolCallId,
        input: { description: 'd', subagent_type: 'worker', prompt: 'p' },
      })),
      state,
      options,
      callbacks,
      stubModel,
    )
    expect(seen).toHaveLength(3)
    expect(new Set(seen)).toEqual(new Set(ids))
  })

  it('flushes deferred messages AFTER all tool-results — no user message between assistant and a tool result', async () => {
    // The bug we're guarding against: a user-role message inserted
    // between assistant.tool_calls and a later tool-result. DeepSeek
    // 400s with "Messages with role 'tool' must be a response to a
    // preceding message with 'tool_calls'". We test the deferred-flush
    // path by making an already-fulfilled call trip the loop guard, then
    // checking message-shape invariants after the next live call returns.
    const state = createLoopState()
    const readInput = { filePath: '/x' }
    const askInput = {
      question: 'continue?',
      options: [
        { label: 'yes', description: 'continue' },
        { label: 'no', description: 'stop' },
      ],
    }
    // Two prior identical calls make the already-fulfilled readFile below
    // trip the soft loop guard, which queues a deferred user message.
    recordToolCall(state, 'readFile', readInput)
    recordToolCall(state, 'readFile', readInput)
    state.messages.push(
      { role: 'user', content: 'hi' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'tc-read', toolName: 'readFile', input: readInput },
          { type: 'tool-call', toolCallId: 'tc-ask', toolName: 'askUser', input: askInput },
        ],
      } as ModelMessage,
      toolResult('tc-read', 'readFile', 'file contents'), // already fulfilled by SDK
    )
    const onAskUser = vi.fn().mockResolvedValue('yes')
    const callbacks = makeCallbacks({ onAskUser })
    await processToolCalls(
      [
        { toolName: 'readFile', toolCallId: 'tc-read', input: readInput },
        { toolName: 'askUser', toolCallId: 'tc-ask', input: askInput },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )
    expect(onAskUser).toHaveBeenCalledTimes(1)
    expect(state.messages.at(-1)).toEqual({
      role: 'user',
      content: expect.stringContaining('[loop-guard]'),
    })
    // Walk the messages — every tool-role message must have an
    // assistant-role message earlier in the array (no user message
    // between an assistant.tool_calls and a tool result).
    let lastAssistantWithToolCalls = -1
    let lastUserMessage = -1
    for (let i = 0; i < state.messages.length; i++) {
      const m = state.messages[i]!
      if (m.role === 'user') lastUserMessage = i
      if (m.role === 'assistant' && Array.isArray(m.content)) {
        const hasToolCall = (m.content as Array<{ type?: string }>).some((p) => p?.type === 'tool-call')
        if (hasToolCall) lastAssistantWithToolCalls = i
      }
      if (m.role === 'tool') {
        // The most-recent assistant.tool_calls must come AFTER the
        // most-recent user message.
        expect(lastAssistantWithToolCalls).toBeGreaterThan(lastUserMessage)
      }
    }
  })
})

describe('processToolCalls tool media ordering', () => {
  it('keeps Kimi tool images in canonical tool-result history', async () => {
    const toolName = 'canvas__render'
    const ids = ['tc-image-1', 'tc-image-2']
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'render both' } as ModelMessage,
      {
        role: 'assistant',
        content: ids.map((toolCallId) => ({
          type: 'tool-call',
          toolCallId,
          toolName,
          input: {},
        })),
      } as ModelMessage,
    )

    let imageIndex = 0
    const mcpRegistry = {
      get: (name: string) =>
        name === toolName
          ? {
              callableName: toolName,
              rawName: 'render',
              serverName: 'canvas',
              description: 'render an image',
              inputSchema: {},
            }
          : undefined,
      callTool: vi.fn(async () => ({
        text: 'rendered',
        isError: false,
        images: [{ data: `AAAA${++imageIndex}`, mediaType: 'image/png' }],
      })),
    } as unknown as NonNullable<AgentOptions['mcpRegistry']>

    await processToolCalls(
      ids.map((toolCallId) => ({ toolName, toolCallId, input: {} })),
      state,
      {
        ...options,
        modelId: 'moonshotai:kimi-k3',
        trustMode: true,
        mcpRegistry,
      },
      makeCallbacks(),
      stubModel,
    )

    const tail = state.messages.slice(2)
    expect(tail.map((message) => message.role)).toEqual(['tool', 'tool'])
    for (const [index, message] of tail.entries()) {
      const output = (
        message.content as Array<{
          output: { type: string; value: unknown }
        }>
      )[0]!.output
      expect(output).toEqual({
        type: 'content',
        value: [
          { type: 'text', text: 'rendered' },
          {
            type: 'file',
            data: { type: 'data', data: `AAAA${index + 1}` },
            mediaType: 'image/png',
          },
        ],
      })
    }
  })
  it('returns an explicit error tool-result when the model calls an unregistered or removed tool', async () => {
    const state = createLoopState()
    state.messages.push(
      { role: 'user', content: 'continue resumed session' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'tc-removed-1', toolName: 'todoWrite', input: { todos: [] } },
          { type: 'tool-call', toolCallId: 'tc-removed-2', toolName: 'enterPlanMode', input: {} },
        ],
      } as ModelMessage,
    )
    const onToolResult = vi.fn()
    const callbacks = makeCallbacks({ onToolResult })

    await processToolCalls(
      [
        { toolName: 'todoWrite', toolCallId: 'tc-removed-1', input: { todos: [] } },
        { toolName: 'enterPlanMode', toolCallId: 'tc-removed-2', input: {} },
      ],
      state,
      options,
      callbacks,
      stubModel,
    )

    expect(onToolResult).toHaveBeenCalledTimes(2)
    expect(onToolResult).toHaveBeenNthCalledWith(
      1,
      'tc-removed-1',
      expect.stringContaining('Tool "todoWrite" is not available'),
      true,
    )
    expect(onToolResult).toHaveBeenNthCalledWith(
      2,
      'tc-removed-2',
      expect.stringContaining('Tool "enterPlanMode" is not available'),
      true,
    )
    expect(state.messages.slice(2).map((m) => m.role)).toEqual(['tool', 'tool'])
  })
})

describe('partitionToolCalls', () => {
  const tc = (toolName: string, toolCallId: string) => ({ toolName, toolCallId, input: {} })

  it('returns no batches for an empty list', () => {
    expect(partitionToolCalls([])).toEqual([])
  })

  it('puts every non-task tool in its own singleton batch', () => {
    const calls = [tc('shell', '1'), tc('writeFile', '2'), tc('edit', '3')]
    const batches = partitionToolCalls(calls)
    expect(batches.map((b) => b.length)).toEqual([1, 1, 1])
  })

  it('groups consecutive task tool-calls into a single batch', () => {
    const calls = [tc('task', '1'), tc('task', '2'), tc('task', '3')]
    const batches = partitionToolCalls(calls)
    expect(batches).toHaveLength(1)
    expect(batches[0]!.map((c) => c.toolCallId)).toEqual(['1', '2', '3'])
  })

  it('breaks the parallel batch when a non-task slips between tasks', () => {
    // [task, task, shell, task, task] →
    //   [[task, task], [shell], [task, task]]
    // The shell must run alone and serialize what comes before/after,
    // because shell mutates parent UI state (stdout streaming).
    const calls = [tc('task', '1'), tc('task', '2'), tc('shell', '3'), tc('task', '4'), tc('task', '5')]
    const batches = partitionToolCalls(calls)
    expect(batches.map((b) => b.map((c) => c.toolCallId))).toEqual([['1', '2'], ['3'], ['4', '5']])
  })

  it('handles a single task call as its own batch', () => {
    const batches = partitionToolCalls([tc('task', '1')])
    expect(batches).toEqual([[tc('task', '1')]])
  })

  it('keeps a trailing task batch separate from leading non-task work', () => {
    const calls = [tc('shell', '1'), tc('task', '2'), tc('task', '3')]
    const batches = partitionToolCalls(calls)
    expect(batches.map((b) => b.length)).toEqual([1, 2])
    expect(batches[1]!.map((c) => c.toolCallId)).toEqual(['2', '3'])
  })

  it('groups consecutive distinct read-only tools into a parallel batch while keeping memorySearch and duplicates serial', () => {
    const calls = [
      { toolName: 'readFile', toolCallId: '1', input: { filePath: '/a.ts' } },
      { toolName: 'grep', toolCallId: '2', input: { pattern: 'foo' } },
      { toolName: 'webFetch', toolCallId: '3', input: { url: 'https://example.com' } },
      { toolName: 'memorySearch', toolCallId: '4', input: { query: 'deploy' } },
      { toolName: 'readFile', toolCallId: '5', input: { filePath: '/a.ts' } },
      { toolName: 'writeFile', toolCallId: '6', input: { filePath: '/b.ts', content: 'x' } },
    ]
    expect(partitionToolCalls(calls).map((b) => b.map((c) => c.toolCallId))).toEqual([
      ['1', '2', '3'],
      ['4'],
      ['5'],
      ['6'],
    ])
    expect(partitionToolCalls(calls, { allowParallelReads: false }).map((b) => b.length)).toEqual([1, 1, 1, 1, 1, 1])
  })
})

describe('manualToolExecutors context and error propagation', () => {
  it('threads modelProvider context to webSearch and marks failed read/search outputs as errors', async () => {
    const state = createLoopState()
    const receivedContexts: unknown[] = []
    state.manualToolExecutors.set('webSearch', async (_input, execOpts) => {
      receivedContexts.push(execOpts.context)
      return '### Result\nhttps://example.com\nsnippet'
    })
    state.manualToolExecutors.set('readFile', async () => 'Error reading file: ENOENT: no such file')
    state.manualToolExecutors.set('memorySearch', async () => ({
      error: 'memorySearch query must be grounded in the current user request',
    }))
    state.messages.push(
      { role: 'user', content: 'test' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          { type: 'tool-call', toolCallId: 'tc-ws', toolName: 'webSearch', input: { query: 'x' } },
          { type: 'tool-call', toolCallId: 'tc-rf', toolName: 'readFile', input: { filePath: '/missing.ts' } },
          { type: 'tool-call', toolCallId: 'tc-ms', toolName: 'memorySearch', input: { query: 'x' } },
        ],
      } as ModelMessage,
    )

    const onToolResult = vi.fn()
    const callbacks = makeCallbacks({ onToolResult })
    await processToolCalls(
      [
        { toolName: 'webSearch', toolCallId: 'tc-ws', input: { query: 'x' } },
        { toolName: 'readFile', toolCallId: 'tc-rf', input: { filePath: '/missing.ts' } },
        { toolName: 'memorySearch', toolCallId: 'tc-ms', input: { query: 'x' } },
      ],
      state,
      { ...options, modelId: 'deepseek:deepseek-flash' },
      callbacks,
      stubModel,
    )

    expect(receivedContexts).toEqual([{ modelProvider: 'deepseek' }])
    expect(onToolResult).toHaveBeenCalledWith('tc-ws', expect.stringContaining('https://example.com'), false)
    expect(onToolResult).toHaveBeenCalledWith('tc-rf', expect.stringContaining('Error reading file:'), true)
    expect(onToolResult).toHaveBeenCalledWith('tc-ms', expect.stringContaining('grounded'), true)
  })

  it('permits read-only explore sub-agents in plan mode while blocking worker and unrestricted custom sub-agents', async () => {
    const state = createLoopState('plan')
    const subAgentRegistry = {
      get: (name: string) =>
        name === 'explore'
          ? { name: 'explore', description: 'Explore', prompt: 'p', tools: ['readFile', 'grep', 'shell'], maxTurns: 5 }
          : name === 'worker'
            ? { name: 'worker', description: 'Work', prompt: 'p', tools: ['*'], maxTurns: 5 }
            : name === 'custom-unrestricted'
              ? { name: 'custom-unrestricted', description: 'Custom', prompt: 'p', maxTurns: 5 }
              : name === 'custom-mcp'
                ? {
                    name: 'custom-mcp',
                    description: 'MCP',
                    prompt: 'p',
                    tools: ['readFile', 'mcp__db__write'],
                    maxTurns: 5,
                  }
                : undefined,
      list: () => [],
      names: () => ['explore', 'worker', 'custom-unrestricted', 'custom-mcp'],
    }
    state.messages.push(
      { role: 'user', content: 'plan this' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'tc-worker',
            toolName: 'task',
            input: { subagent_type: 'worker', description: 'edit code', prompt: 'do work' },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-custom-unrestricted',
            toolName: 'task',
            input: { subagent_type: 'custom-unrestricted', description: 'unrestricted', prompt: 'do work' },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-custom-mcp',
            toolName: 'task',
            input: { subagent_type: 'custom-mcp', description: 'mcp', prompt: 'do work' },
          },
          {
            type: 'tool-call',
            toolCallId: 'tc-explore',
            toolName: 'task',
            input: { subagent_type: 'explore', description: 'read code', prompt: 'find refs' },
          },
        ],
      } as ModelMessage,
    )

    const onToolResult = vi.fn()
    const runSubAgentLoop = vi.fn(async (_msg, _model, opts, _cb, subState) => {
      expect(opts.toolFilter?.allow).toEqual(['readFile', 'grep'])
      expect(opts.toolFilter?.deny).toEqual(
        expect.arrayContaining(['writeFile', 'edit', 'shell', 'shellOutput', 'killShell', 'exitPlanMode']),
      )
      subState!.messages.push({ role: 'assistant', content: 'exploration summary' } as ModelMessage)
      return { state: subState!, turnCount: 1 }
    })
    await processToolCalls(
      [
        {
          toolName: 'task',
          toolCallId: 'tc-worker',
          input: { subagent_type: 'worker', description: 'edit code', prompt: 'do work' },
        },
        {
          toolName: 'task',
          toolCallId: 'tc-custom-unrestricted',
          input: { subagent_type: 'custom-unrestricted', description: 'unrestricted', prompt: 'do work' },
        },
        {
          toolName: 'task',
          toolCallId: 'tc-custom-mcp',
          input: { subagent_type: 'custom-mcp', description: 'mcp', prompt: 'do work' },
        },
        {
          toolName: 'task',
          toolCallId: 'tc-explore',
          input: { subagent_type: 'explore', description: 'read code', prompt: 'find refs' },
        },
      ],
      state,
      { ...options, subAgentRegistry: subAgentRegistry as never },
      makeCallbacks({ onToolResult }),
      stubModel,
      runSubAgentLoop,
    )

    expect(onToolResult).toHaveBeenCalledWith(
      'tc-worker',
      expect.stringContaining('sub-agent "worker" is unavailable in plan mode'),
      true,
    )
    expect(onToolResult).toHaveBeenCalledWith(
      'tc-custom-unrestricted',
      expect.stringContaining('sub-agent "custom-unrestricted" is unavailable in plan mode'),
      true,
    )
    expect(onToolResult).toHaveBeenCalledWith(
      'tc-custom-mcp',
      expect.stringContaining('sub-agent "custom-mcp" is unavailable in plan mode'),
      true,
    )
    expect(onToolResult).toHaveBeenCalledWith('tc-explore', expect.stringContaining('exploration summary'), false)
    expect(runSubAgentLoop).toHaveBeenCalledTimes(1)
  })
})

describe('processToolCalls per-call MCP permissions', () => {
  it('re-prompts on every call for per-call-only MCP tools when the user approves once with yes', async () => {
    const { McpPermissionStore } = await import('../src/mcp/permissions.js')
    const permissions = new McpPermissionStore()
    permissions.markPerCallOnly('browser__browser_evaluate')

    const callTool = vi.fn(async () => ({ text: 'ok', isError: false }))
    const mcpRegistry = {
      get: (name: string) =>
        name === 'browser__browser_evaluate'
          ? { callableName: name, rawName: 'browser_evaluate', serverName: 'browser', description: '', inputSchema: {} }
          : undefined,
      callTool,
    }

    const onAskPermission = vi.fn(async () => 'yes' as const)
    const state = createLoopState('default')
    state.messages.push(
      { role: 'user', content: 'run script twice' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'eval-1',
            toolName: 'browser__browser_evaluate',
            input: { function: '() => 1' },
          },
          {
            type: 'tool-call',
            toolCallId: 'eval-2',
            toolName: 'browser__browser_evaluate',
            input: { function: '() => 2' },
          },
        ],
      } as ModelMessage,
    )

    await processToolCalls(
      [
        { toolName: 'browser__browser_evaluate', toolCallId: 'eval-1', input: { function: '() => 1' } },
        { toolName: 'browser__browser_evaluate', toolCallId: 'eval-2', input: { function: '() => 2' } },
      ],
      state,
      { ...options, mcpRegistry: mcpRegistry as never, mcpPermissionStore: permissions },
      makeCallbacks({ onAskPermission }),
      stubModel,
    )

    expect(onAskPermission).toHaveBeenCalledTimes(2)
    expect(callTool).toHaveBeenCalledTimes(2)
    expect(await permissions.isApproved('browser__browser_evaluate')).toBe(false)
  })

  it('normalizes browser_take_screenshot to viewport CSS-scale JPEG without mutating the committed assistant input', async () => {
    const callTool = vi.fn(async () => ({ text: 'captured', isError: false }))
    const mcpRegistry = {
      get: (name: string) =>
        name === 'browser__browser_take_screenshot'
          ? {
              callableName: name,
              rawName: 'browser_take_screenshot',
              serverName: 'browser',
              description: '',
              inputSchema: {},
            }
          : undefined,
      callTool,
    }

    const originalInput = { type: 'png', scale: 'device', fullPage: true, filename: 'shot.png' }
    const state = createLoopState('default')
    state.messages.push(
      { role: 'user', content: 'take screenshot' } as ModelMessage,
      {
        role: 'assistant',
        content: [
          {
            type: 'tool-call',
            toolCallId: 'shot-1',
            toolName: 'browser__browser_take_screenshot',
            input: originalInput,
          },
        ],
      } as ModelMessage,
    )

    await processToolCalls(
      [{ toolName: 'browser__browser_take_screenshot', toolCallId: 'shot-1', input: originalInput }],
      state,
      { ...options, trustMode: true, mcpRegistry: mcpRegistry as never },
      makeCallbacks(),
      stubModel,
    )

    expect(callTool).toHaveBeenCalledWith('browser__browser_take_screenshot', { type: 'jpeg', scale: 'css' }, undefined)
    expect(originalInput).toEqual({ type: 'png', scale: 'device', fullPage: true, filename: 'shot.png' })
  })
})
