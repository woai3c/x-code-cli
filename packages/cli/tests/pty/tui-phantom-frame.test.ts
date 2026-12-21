import { describe, expect, it } from 'vitest'

import type { CapturedProviderRequest } from '../fixtures/fake-provider-server.js'
import type { TuiHarness } from './harness.js'
import { occurrences } from './screen.js'
import { submitInput, typeInput, withTui } from './test-context.js'

// submitInput waits for the single-line prompt to echo the full text, which
// never happens for a soft-wrapped long entry — write + wait for the tail.
async function submitLong(harness: TuiHarness, text: string): Promise<void> {
  harness.write(text)
  await harness.waitForScreen((screen) => screen.includes('d:\\res\\codex'), 'long input tail')
  harness.key('enter')
}

// Repro for the user report: after submitting a long (terminal-wrapping)
// message, plain typing / arrow-key history navigation sometimes leaves an
// extra input box rendered in the scrollback area.
const LONG_CJK =
  '我通过 /ps 命令来查看后台 shell 的时候，发现执行的时候只是打印了一下当前后台 shell 的执行情况，codex cli 也是这样的吗 还是说一直实时显示状态的 先确认我们产品和 codex cli 的实现是 /ps 只打印当前状态还是实时显示状态的  d:\\res\\codex'

function countSeparatorRows(screen: string[]): number {
  // The input box's top/bottom rules: `╭───…╮` / `╰───…╯`.
  return screen.filter((line) => /^[╭╰]─{18,}[╮╯]$/.test(line)).length
}

function extractShellId(request: CapturedProviderRequest): string {
  for (let i = request.messages.length - 1; i >= 0; i--) {
    const msg = request.messages[i]
    if (!msg || typeof msg !== 'object' || (msg as Record<string, unknown>).role !== 'tool') continue
    const raw = (msg as Record<string, unknown>).content
    const content = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '')
    const match = content.match(/shell ID\s+([a-zA-Z0-9_-]+)/i) ?? content.match(/"shellId"\s*:\s*"([^"]+)"/)
    if (match?.[1]) return match[1]
  }
  throw new Error('Expected shell tool result to contain a background shell ID')
}

describe('TUI phantom input frame', () => {
  it('keeps exactly one input box after long-echo commit + typing + history arrows', async () => {
    await withTui(
      'input-phantom-frame',
      [
        { type: 'completion', text: 'answer-1' },
        { type: 'completion', text: 'answer-2' },
      ],
      async ({ harness }) => {
        await submitLong(harness, LONG_CJK)
        await harness.waitForText('answer-1')
        await submitInput(harness, 'second question')
        await harness.waitForText('answer-2')

        await typeInput(harness, 'DRAFT')
        // Recall the long entry (frame grows via soft-wrap), then back down.
        harness.key('up')
        await harness.settle()
        harness.key('up')
        await harness.settle()
        harness.key('down')
        await harness.settle()
        harness.key('down')
        await harness.settle()

        expect(countSeparatorRows(harness.screen())).toBe(2)
      },
      { columns: 100, rows: 32 },
    )
  })

  it('keeps exactly one input box when typing while the answer streams', async () => {
    const streamedLines = Array.from({ length: 40 }, (_, i) => `streamed line ${i} 内容`).join('\n')
    await withTui(
      'input-phantom-frame-stream',
      [{ type: 'completion', text: streamedLines, chunks: streamedLines.split('\n'), chunkDelayMs: 40 }],
      async ({ harness }) => {
        await submitLong(harness, LONG_CJK)
        // Type and navigate while streaming commits land.
        harness.write('DRAFT')
        await harness.waitForScreen((screen) => screen.includes('DRAFT'), 'draft echo during stream')
        harness.key('up')
        harness.key('down')
        await harness.settle()
        harness.write('-TAIL')
        await harness.waitForText('streamed line 39 内容', 15000)
        await harness.settle()

        expect(occurrences(harness.text(), 'DRAFT-TAIL')).toBe(1)
        expect(countSeparatorRows(harness.screen())).toBe(2)
      },
      { columns: 100, rows: 32 },
    )
  })

  it('never leaks Waiting for background terminal into scrollback for long multiline commands', async () => {
    const prefill = Array.from({ length: 30 }, (_, i) => `prefill line ${i}`).join('\n')
    const longPad = '中文参数校验-long-argument-padding-'.repeat(4)
    const command = `node -e "\n/* ${longPad} */\nsetTimeout(()=>process.exit(0),6500)"`
    let shellId = ''
    const resolveShellId = (request: CapturedProviderRequest) => {
      if (!shellId) shellId = extractShellId(request)
      return { shellId }
    }

    await withTui(
      'background-wait-long-multiline-no-leak',
      [
        { type: 'completion', text: prefill },
        { type: 'tool-call', id: 'call_bg_start', name: 'shell', input: { command, yieldTimeMs: 0 } },
        {
          type: 'tool-call',
          id: 'call_bg_wait_1',
          name: 'shellOutput',
          text: 'Checking background command (attempt 1)...\n',
          input: resolveShellId,
        },
        {
          type: 'tool-call',
          id: 'call_bg_wait_2',
          name: 'shellOutput',
          text: 'Checking background command (attempt 2)...\n',
          input: resolveShellId,
        },
        { type: 'completion', text: 'BG_LONG_WAIT_DONE' },
      ],
      async ({ harness }) => {
        await submitInput(harness, 'fill screen')
        await harness.waitForText('prefill line 29', 10_000)
        await harness.settle()

        await submitInput(harness, 'run long background shell')
        await harness.waitForText('Would you like to run the following command?', 10_000)
        harness.write('y')

        await harness.waitForScreen(
          (screen) => screen.includes('Waiting for background terminal'),
          'live background wait indicator',
          10_000,
        )
        expect(occurrences(harness.buffer().join('\n'), 'Waiting for background terminal')).toBe(1)

        // Narrowing mid-wait with a wide CJK command preview must measure visual
        // column width (not cell-array index) when erasing the reflowed frame.
        harness.resize(64, 24)
        await harness.settle()
        expect(occurrences(harness.buffer().join('\n'), 'Waiting for background terminal')).toBeLessThanOrEqual(1)

        await harness.waitForText('BG_LONG_WAIT_DONE', 20_000)
        await harness.settle()

        expect(occurrences(harness.buffer().join('\n'), 'Waiting for background terminal')).toBe(0)
        expect(countSeparatorRows(harness.screen())).toBe(2)
      },
      { columns: 100, rows: 24 },
    )
  }, 30_000)

  it('never leaks Waiting for background terminal into scrollback on narrow terminals', async () => {
    const prefill = Array.from({ length: 30 }, (_, i) => `narrow prefill ${i}`).join('\n')
    const command = 'node -e "setTimeout(()=>process.exit(0),6500)"'
    let shellId = ''
    const resolveShellId = (request: CapturedProviderRequest) => {
      if (!shellId) shellId = extractShellId(request)
      return { shellId }
    }

    await withTui(
      'background-wait-narrow-no-leak',
      [
        { type: 'completion', text: prefill },
        { type: 'tool-call', id: 'call_narrow_start', name: 'shell', input: { command, yieldTimeMs: 0 } },
        {
          type: 'tool-call',
          id: 'call_narrow_wait_1',
          name: 'shellOutput',
          text: 'Checking narrow background command (attempt 1)...\n',
          input: resolveShellId,
        },
        {
          type: 'tool-call',
          id: 'call_narrow_wait_2',
          name: 'shellOutput',
          text: 'Checking narrow background command (attempt 2)...\n',
          input: resolveShellId,
        },
        { type: 'completion', text: 'BG_NARROW_WAIT_DONE' },
      ],
      async ({ harness }) => {
        await submitInput(harness, 'fill narrow')
        await harness.waitForText('narrow prefill 29', 10_000)
        await harness.settle()

        await submitInput(harness, 'run narrow bg')
        await harness.waitForText('Would you like to run the following command?', 10_000)
        harness.write('y')

        await harness.waitForScreen(
          (screen) => screen.includes('Waiting for background terminal'),
          'live narrow background wait indicator',
          10_000,
        )
        expect(occurrences(harness.buffer().join('\n'), 'Waiting for background terminal')).toBe(1)

        await harness.waitForText('BG_NARROW_WAIT_DONE', 20_000)
        await harness.settle()

        expect(occurrences(harness.buffer().join('\n'), 'Waiting for background terminal')).toBe(0)
        expect(countSeparatorRows(harness.screen())).toBe(2)
      },
      { columns: 55, rows: 24 },
    )
  }, 30_000)
})
