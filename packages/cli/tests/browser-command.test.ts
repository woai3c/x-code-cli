import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { AgentOptions } from '@x-code-cli/core'

import { createBrowserCommandHandler } from '../src/ui/app/commands/browser.js'

const browserMocks = vi.hoisted(() => ({
  config: { browser: { enabled: false, visualCheck: true, headless: true } } as Record<string, any>,
  loadUserConfig: vi.fn(),
  saveUserConfig: vi.fn(),
  shutdownBrowserMcp: vi.fn(async () => undefined),
  getBrowserMcpStatus: vi.fn(),
  probeRunningBrowser: vi.fn(),
}))

vi.mock('@x-code-cli/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@x-code-cli/core')>()
  return {
    ...actual,
    loadUserConfig: browserMocks.loadUserConfig,
    saveUserConfig: browserMocks.saveUserConfig,
    shutdownBrowserMcp: browserMocks.shutdownBrowserMcp,
    getBrowserMcpStatus: browserMocks.getBrowserMcpStatus,
    probeRunningBrowser: browserMocks.probeRunningBrowser,
  }
})

function setup(interactive: boolean, visualCheck: boolean) {
  let interactiveEnabled = interactive
  const options = {
    browserVisualCheckEnabled: visualCheck,
    subAgentRegistry: {
      names: () => (interactiveEnabled ? ['browser'] : []),
      setBrowserEnabled: (enabled: boolean) => {
        interactiveEnabled = enabled
      },
    },
  } as unknown as AgentOptions
  const addCommandMessage = vi.fn()
  const addCommandResult = vi.fn()
  const invalidateSystemPromptCache = vi.fn()
  const { handleBrowser } = createBrowserCommandHandler({
    options,
    addCommandMessage,
    addCommandResult,
    invalidateSystemPromptCache,
  })
  return { options, handleBrowser, addCommandMessage, addCommandResult, invalidateSystemPromptCache }
}

describe('/browser command', () => {
  beforeEach(() => {
    browserMocks.config = { browser: { enabled: false, visualCheck: true, headless: true } }
    browserMocks.loadUserConfig.mockReset()
    browserMocks.loadUserConfig.mockImplementation(() => browserMocks.config)
    browserMocks.saveUserConfig.mockReset()
    browserMocks.shutdownBrowserMcp.mockClear()
    browserMocks.getBrowserMcpStatus.mockReset()
    browserMocks.getBrowserMcpStatus.mockReturnValue({ connected: false })
    browserMocks.probeRunningBrowser.mockReset()
    browserMocks.probeRunningBrowser.mockResolvedValue({
      detected: {
        channel: 'chrome',
        cdpEndpoint: 'remote-debugging://chrome',
        userDataDir: '/mock/chrome',
        port: 9222,
        wsPath: '/devtools/browser/test',
      },
      staleChannels: [],
    })
  })

  it('toggles automatic visual checks independently and preserves other browser settings', async () => {
    const command = setup(false, true)

    await command.handleBrowser('/browser check-off', 'check-off')

    expect(command.options.browserVisualCheckEnabled).toBe(false)
    expect(browserMocks.saveUserConfig).toHaveBeenCalledWith({
      browser: { enabled: false, visualCheck: false, headless: true },
    })
    expect(browserMocks.shutdownBrowserMcp).toHaveBeenCalledOnce()
    expect(command.invalidateSystemPromptCache).toHaveBeenCalledOnce()
  })

  it('keeps the shared browser alive when Browser Use turns off but visual checks remain on', async () => {
    const command = setup(true, true)

    await command.handleBrowser('/browser off', 'off')

    expect(browserMocks.shutdownBrowserMcp).not.toHaveBeenCalled()
    expect(command.addCommandResult.mock.calls[0]?.[0]).toContain('stays available')
  })

  it('reports both independent states alongside attach readiness', async () => {
    const command = setup(false, true)

    await command.handleBrowser('/browser', '')

    expect(command.addCommandMessage).toHaveBeenCalledWith(
      '/browser',
      'Interactive Browser Use is OFF; automatic local visual checks are ON.',
    )
    expect(command.addCommandResult.mock.calls[0]?.[0]).toContain('Mode: attach')
    expect(command.addCommandResult.mock.calls[0]?.[0]).toContain('Ready to attach to open Google Chrome')
  })

  it('guides setup immediately on /browser on when no open debuggable browser is detected', async () => {
    browserMocks.probeRunningBrowser.mockResolvedValue({ detected: null, staleChannels: [] })
    const command = setup(false, true)

    await command.handleBrowser('/browser on', 'on')

    expect(command.addCommandMessage).toHaveBeenCalledWith('/browser on', 'Interactive browser agent ON — saved.')
    expect(command.addCommandResult.mock.calls[0]?.[0]).toContain('chrome://inspect/#remote-debugging')
    expect(command.addCommandResult.mock.calls[0]?.[0]).toContain('will not silently open a blank browser')
  })

  it('switches modes cleanly and clears stale cdpEndpoint overrides when switching to managed', async () => {
    browserMocks.config = {
      browser: { enabled: true, mode: 'attach', cdpEndpoint: 'http://127.0.0.1:9222', browser: 'chrome' },
    }
    const command = setup(true, true)

    await command.handleBrowser('/browser mode managed', 'mode managed')

    expect(browserMocks.saveUserConfig).toHaveBeenCalledWith({
      browser: { enabled: true, mode: 'managed', browser: 'chrome' },
    })
    expect(browserMocks.shutdownBrowserMcp).toHaveBeenCalledOnce()
    expect(command.addCommandResult.mock.calls[0]?.[0]).toContain('Cleared explicit cdpEndpoint override')
  })

  it('configures explicit CDP endpoints, attach channels, headless mode, and /browser close', async () => {
    const command = setup(true, true)

    await command.handleBrowser('/browser attach http://127.0.0.1:9222', 'attach http://127.0.0.1:9222')
    expect(browserMocks.saveUserConfig).toHaveBeenLastCalledWith({
      browser: {
        enabled: false,
        visualCheck: true,
        headless: true,
        mode: 'attach',
        cdpEndpoint: 'http://127.0.0.1:9222',
      },
    })

    await command.handleBrowser('/browser attach msedge', 'attach msedge')
    expect(browserMocks.saveUserConfig).toHaveBeenLastCalledWith({
      browser: {
        enabled: false,
        visualCheck: true,
        headless: true,
        mode: 'attach',
        browser: 'msedge',
      },
    })

    await command.handleBrowser('/browser headless off', 'headless off')
    expect(browserMocks.saveUserConfig).toHaveBeenLastCalledWith({
      browser: {
        enabled: false,
        visualCheck: true,
        headless: false,
      },
    })

    browserMocks.getBrowserMcpStatus.mockReturnValue({
      connected: true,
      launchMode: 'attached',
      attachedChannel: 'chrome',
      toolCount: 24,
    })
    await command.handleBrowser('/browser close', 'close')
    expect(command.addCommandMessage).toHaveBeenLastCalledWith(
      '/browser close',
      'Disconnected from the attached browser (your open browser tabs were left untouched).',
    )
  })
})
