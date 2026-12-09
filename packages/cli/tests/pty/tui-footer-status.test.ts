import { describe, expect, it } from 'vitest'

import path from 'node:path'

import { formatCwdForFooter } from '../../src/ui/chat-input/text-helpers.js'
import { exitTui, submitInput, withTui } from './test-context.js'

describe('TUI footer status bar (tok/s and trailing cwd)', () => {
  it('renders full cwd when terminal width allows, orders tok/s before cwd, and clears tok/s on /clear', async () => {
    await withTui(
      'footer-stat',
      [
        {
          type: 'completion',
          text: 'streamed-footer-reply',
          chunks: ['streamed-', 'footer-', 'reply'],
          chunkDelayMs: 100,
          usage: { promptTokens: 1200, completionTokens: 60 },
        },
      ],
      async ({ harness, workspace }) => {
        // On a wide terminal the footer displays the full normalized workspace
        // path instead of clamping at 24 columns.
        const fullCwd = formatCwdForFooter(workspace.cwd, 200)
        const leafDir = path.basename(workspace.cwd)
        expect(fullCwd.length).toBeGreaterThan(24)

        // On startup: model label + full trailing directory path are visible, no tok/s yet.
        await harness.waitForScreen(
          (screen) => screen.includes('custom:test-model') && screen.includes(fullCwd),
          'initial footer with full cwd',
        )
        expect(harness.text()).not.toContain('tok/s')

        await submitInput(harness, 'measure footer speed')
        await harness.waitForText('streamed-footer-reply')
        await harness.waitForScreen((screen) => screen.includes('tok/s'), 'finalized tok/s in footer')

        const footerLine = harness.screen().find((line) => line.includes('custom:test-model') && line.includes('tok/s'))
        expect(footerLine).toBeDefined()
        // Order check: modelLabel -> ctx -> tok/s -> cwd (directory at the very end)
        const modelIdx = footerLine!.indexOf('custom:test-model')
        const ctxIdx = footerLine!.indexOf('ctx ')
        const speedIdx = footerLine!.indexOf('tok/s')
        const cwdIdx = footerLine!.lastIndexOf(leafDir)
        expect(modelIdx).toBeGreaterThanOrEqual(0)
        expect(ctxIdx).toBeGreaterThan(modelIdx)
        expect(speedIdx).toBeGreaterThan(ctxIdx)
        expect(cwdIdx).toBeGreaterThan(speedIdx)

        // The reply and final tok/s render slightly before the spinner clears, and Enter on a slash command is
        // silently ignored while it is still up. Wait for an idle prompt before submitting /clear.
        await harness.waitForScreen(
          (screen) => !screen.includes('esc to interrupt'),
          'idle prompt after the turn',
          10_000,
        )

        // /clear resets session metrics (ctx + tok/s) while keeping model + full trailing cwd.
        await submitInput(harness, '/clear')
        await harness.waitForScreen(
          (screen) =>
            !screen.includes('streamed-footer-reply') &&
            !screen.includes('tok/s') &&
            screen.includes('custom:test-model') &&
            screen.includes(fullCwd),
          'footer reset after /clear',
        )

        await exitTui(harness)
      },
      { columns: 140 },
    )
  })
})
