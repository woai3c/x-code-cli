import { describe, expect, it } from 'vitest'

import type { ModelMessage } from 'ai'

import {
  collapseConsumedToolResults,
  collapseStaleBrowserSnapshots,
  collapseStaleToolResults,
} from '../src/agent/context/tool-result-pruning.js'

function toolMsg(toolName: string, output: { type: string; value: unknown }, toolCallId = 't'): ModelMessage {
  return { role: 'tool', content: [{ type: 'tool-result', toolCallId, toolName, output }] } as ModelMessage
}
function assistantCall(toolCallId: string, toolName: string, input: Record<string, unknown>): ModelMessage {
  return {
    role: 'assistant',
    content: [{ type: 'tool-call', toolCallId, toolName, input }],
  } as ModelMessage
}
function largeYamlTree(label: string): string {
  const rows = Array.from({ length: 60 }, (_, i) => `- listitem "${label} item ${i}" [ref=e${i + 1}]`)
  return rows.join('\n')
}
function textOut(s: string) {
  return { type: 'text', value: s }
}
function out(msg: ModelMessage) {
  return (msg.content as Array<{ output: { type: string; value: unknown } }>)[0].output
}

describe('collapseStaleToolResults', () => {
  it('keeps the latest snapshot and collapses earlier ones (suffix-matches mangled names)', () => {
    const messages = [
      toolMsg('browser__browser_snapshot', textOut('OLD TREE 1')),
      { role: 'assistant', content: 'thinking' } as ModelMessage,
      toolMsg('browser__browser_snapshot', textOut('OLD TREE 2')),
      toolMsg('browser__browser_snapshot', textOut('LATEST TREE')),
    ]
    collapseStaleToolResults(messages, ['browser_snapshot'])

    expect((out(messages[0]).value as string).startsWith('[Older browser_snapshot')).toBe(true)
    expect((out(messages[2]).value as string).startsWith('[Older browser_snapshot')).toBe(true)
    expect(out(messages[3]).value).toBe('LATEST TREE') // newest untouched
  })

  it('collapses an older screenshot (content+media) to a text placeholder', () => {
    const messages = [
      toolMsg('browser__browser_take_screenshot', {
        type: 'content',
        value: [
          { type: 'text', text: '[image returned]' },
          { type: 'media', data: 'AAAA', mediaType: 'image/png' },
        ],
      }),
      toolMsg('browser__browser_take_screenshot', {
        type: 'content',
        value: [{ type: 'media', data: 'BBBB', mediaType: 'image/png' }],
      }),
    ]
    collapseStaleToolResults(messages, ['browser_take_screenshot'])

    // old image is gone, replaced by text; latest still carries its media
    expect(out(messages[0]).type).toBe('text')
    expect(out(messages[1]).type).toBe('content')
  })

  it('is idempotent — a second pass changes nothing', () => {
    const messages = [
      toolMsg('browser__browser_snapshot', textOut('OLD')),
      toolMsg('browser__browser_snapshot', textOut('NEW')),
    ]
    collapseStaleToolResults(messages, ['browser_snapshot'])
    const afterFirst = out(messages[0]).value
    collapseStaleToolResults(messages, ['browser_snapshot'])
    expect(out(messages[0]).value).toBe(afterFirst)
    expect(out(messages[1]).value).toBe('NEW')
  })

  it('leaves unrelated tool results and other suffixes alone', () => {
    const messages = [
      toolMsg('browser__browser_snapshot', textOut('TREE A')),
      toolMsg('readFile_1', textOut('file contents')),
      toolMsg('browser__browser_snapshot', textOut('TREE B')),
    ]
    collapseStaleToolResults(messages, ['browser_snapshot'])
    expect(out(messages[1]).value).toBe('file contents') // untouched
  })

  it('no-ops on an empty suffix list', () => {
    const messages = [
      toolMsg('browser__browser_snapshot', textOut('A')),
      toolMsg('browser__browser_snapshot', textOut('B')),
    ]
    collapseStaleToolResults(messages, [])
    expect(out(messages[0]).value).toBe('A')
  })
})

describe('collapseConsumedToolResults', () => {
  it('keeps a screenshot intact until a following assistant message has consumed it', () => {
    const pending = [
      { role: 'assistant', content: 'calling visual check' } as ModelMessage,
      toolMsg('browserVisualCheck', {
        type: 'content',
        value: [{ type: 'media', data: 'AAAA', mediaType: 'image/jpeg' }],
      }),
    ]
    collapseConsumedToolResults(pending, ['browserVisualCheck'])
    expect(out(pending[1]).type).toBe('content')

    pending.push({ role: 'assistant', content: 'The layout looks correct.' } as ModelMessage)
    collapseConsumedToolResults(pending, ['browserVisualCheck'])
    expect(out(pending[1]).type).toBe('text')
    expect(out(pending[1]).value).toContain('Consumed browserVisualCheck')
  })

  it('does not collapse unrelated image tools', () => {
    const messages = [
      toolMsg('readFile', textOut('file contents')),
      { role: 'assistant', content: 'done' } as ModelMessage,
    ]
    collapseConsumedToolResults(messages, ['browserVisualCheck'])
    expect(out(messages[0]).value).toBe('file contents')
  })
})

describe('collapseStaleBrowserSnapshots', () => {
  it('strips large superseded snapshot sections across action tools while preserving page metadata, results, and the latest snapshot', () => {
    const navResult = [
      '### Page',
      '- Page URL: https://example.test/login',
      '- Page Title: Sign In',
      '### Snapshot r1',
      '```yaml',
      '- button "Sign in" [ref=e1]',
      largeYamlTree('login'),
      '```',
      '### Events',
      '- Navigated',
    ].join('\n')
    const clickResult = [
      '### Page',
      '- Page URL: https://example.test/dashboard',
      '### Snapshot r2',
      '```yaml',
      '- heading "Welcome" [ref=e2]',
      largeYamlTree('dashboard'),
      '```',
      '### Snapshot changes since r1',
      '```diff',
      '+ - heading "Welcome" [ref=e2]',
      '```',
    ].join('\n')
    const latestResult = [
      '### Page',
      '- Page URL: https://example.test/settings',
      '### Snapshot r3',
      '```yaml',
      '- textbox "Display Name" [ref=e3]',
      largeYamlTree('settings'),
      '```',
    ].join('\n')

    const messages = [
      toolMsg('browser__browser_navigate', textOut(navResult)),
      { role: 'assistant', content: 'clicking sign in' } as ModelMessage,
      toolMsg('browser__browser_click', textOut(clickResult)),
      { role: 'assistant', content: 'opening settings' } as ModelMessage,
      toolMsg('browser__browser_click', textOut(latestResult)),
    ]

    expect(collapseStaleBrowserSnapshots(messages)).toBe(true)

    const first = out(messages[0]).value as string
    expect(first).toContain('- Page URL: https://example.test/login')
    expect(first).toContain('### Events\n- Navigated')
    expect(first).toContain('[Older page snapshot omitted to save context.]')
    expect(first).not.toContain('button "Sign in"')

    const second = out(messages[2]).value as string
    expect(second).toContain('- Page URL: https://example.test/dashboard')
    expect(second).toContain('[Older page snapshot omitted to save context.]')
    expect(second).not.toContain('heading "Welcome"')
    expect(second).not.toContain('Snapshot changes since')

    // Latest snapshot stays completely intact.
    expect(out(messages[4]).value).toBe(latestResult)

    // Idempotent on second pass.
    expect(collapseStaleBrowserSnapshots(messages)).toBe(false)
  })

  it('drops an earlier large explicit browser_snapshot once a later action tool supplies a fresher snapshot', () => {
    const messages = [
      toolMsg('browser__browser_snapshot', textOut(`LEGACY RAW TREE\n${largeYamlTree('legacy')}`)),
      toolMsg(
        'browser__browser_click',
        textOut('### Page\n- Page URL: http://localhost:3000\n### Snapshot\n```yaml\n- button "OK" [ref=e9]\n```'),
      ),
    ]

    expect(collapseStaleBrowserSnapshots(messages)).toBe(true)
    expect(out(messages[0]).value).toBe('[Older browser_snapshot result dropped to save context.]')
    expect(out(messages[1]).value).toContain('button "OK"')
    expect(collapseStaleBrowserSnapshots(messages)).toBe(false)
  })

  it('never rewrites 1-line snapshot file links or small snapshots below the cache-bust threshold', () => {
    const link1 = [
      '### Page',
      '- Page URL: https://example.test/a',
      '### Snapshot r1',
      '- [Snapshot](/tmp/x-code-browser-abc/page-1.yml)',
    ].join('\n')
    const link2 = [
      '### Page',
      '- Page URL: https://example.test/b',
      '### Snapshot r2',
      '- [Snapshot](/tmp/x-code-browser-abc/page-2.yml)',
    ].join('\n')
    const smallInline = '### Page\n- Page URL: https://example.test/c\n### Snapshot r3\n```yaml\n- button "OK"\n```'

    const messages = [
      toolMsg('browser__browser_navigate', textOut(link1)),
      toolMsg('browser__browser_click', textOut(link2)),
      toolMsg('browser__browser_click', textOut(smallInline)),
    ]

    expect(collapseStaleBrowserSnapshots(messages)).toBe(false)
    expect(out(messages[0]).value).toBe(link1)
    expect(out(messages[1]).value).toBe(link2)
    expect(out(messages[2]).value).toBe(smallInline)
  })

  it('collapses older readFile reads of spilled browser snapshot files while keeping all chunks of the newest snapshot file and unrelated reads', () => {
    const page1 = 'C:\\Users\\alice\\AppData\\Local\\Temp\\x-code-browser-123\\page-1.yml'
    const page2 = '/tmp/x-code-browser-123/page-2.yml'
    const page1Chunk = largeYamlTree('page-one')
    const page2ChunkA = largeYamlTree('page-two-a')
    const page2ChunkB = largeYamlTree('page-two-b')
    const normalFile = largeYamlTree('source-code')

    const messages: ModelMessage[] = [
      assistantCall('rf-normal', 'readFile', { filePath: '/repo/src/app.ts' }),
      toolMsg('readFile', textOut(normalFile), 'rf-normal'),
      assistantCall('rf-p1', 'readFile', { filePath: page1 }),
      toolMsg('readFile', textOut(page1Chunk), 'rf-p1'),
      assistantCall('rf-p2-a', 'readFile', { filePath: page2, offset: 1, limit: 100 }),
      toolMsg('readFile', textOut(page2ChunkA), 'rf-p2-a'),
      assistantCall('rf-p2-b', 'readFile', { filePath: page2, offset: 101, limit: 100 }),
      toolMsg('readFile', textOut(page2ChunkB), 'rf-p2-b'),
    ]

    expect(collapseStaleBrowserSnapshots(messages)).toBe(true)
    // Unrelated readFile stays untouched.
    expect(out(messages[1]).value).toBe(normalFile)
    // Superseded page-1.yml read is collapsed.
    expect(out(messages[3]).value).toBe('[Older browser snapshot file read omitted to save context.]')
    // Both chunks of the newest page-2.yml snapshot stay intact.
    expect(out(messages[5]).value).toBe(page2ChunkA)
    expect(out(messages[7]).value).toBe(page2ChunkB)
    // Idempotent on second pass.
    expect(collapseStaleBrowserSnapshots(messages)).toBe(false)

    // Once a subsequent navigation produces a newer snapshot, both chunks of page-2.yml collapse too.
    messages.push(
      toolMsg(
        'browser__browser_navigate',
        textOut(
          '### Page\n- Page URL: https://example.test/next\n### Snapshot r3\n- [Snapshot](/tmp/x-code-browser-123/page-3.yml)',
        ),
        'nav-3',
      ),
    )
    expect(collapseStaleBrowserSnapshots(messages)).toBe(true)
    expect(out(messages[5]).value).toBe('[Older browser snapshot file read omitted to save context.]')
    expect(out(messages[7]).value).toBe('[Older browser snapshot file read omitted to save context.]')
    expect(collapseStaleBrowserSnapshots(messages)).toBe(false)
  })
})
