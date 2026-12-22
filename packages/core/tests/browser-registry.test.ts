import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  PLAYWRIGHT_MCP_VERSION,
  getBrowserMcp,
  getBrowserMcpStatus,
  shutdownBrowserMcp,
} from '../src/agent/browser/registry.js'

const { acquireBrowserProfileLeaseMock, connectOneServerMock, loadUserConfigMock, probeRunningBrowserMock } =
  vi.hoisted(() => ({
    acquireBrowserProfileLeaseMock: vi.fn(),
    connectOneServerMock: vi.fn(),
    loadUserConfigMock: vi.fn(),
    probeRunningBrowserMock: vi.fn(),
  }))

vi.mock('../src/config/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config/index.js')>()
  return { ...actual, loadUserConfig: loadUserConfigMock }
})

vi.mock('../src/mcp/registry.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mcp/registry.js')>()
  return { ...actual, connectOneServer: connectOneServerMock }
})

vi.mock('../src/agent/browser/profile-lease.js', () => ({
  acquireBrowserProfileLease: acquireBrowserProfileLeaseMock,
}))

vi.mock('../src/agent/browser/detect.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/agent/browser/detect.js')>()
  return { ...actual, probeRunningBrowser: probeRunningBrowserMock }
})

function detectedChrome() {
  return {
    detected: {
      channel: 'chrome' as const,
      cdpEndpoint: 'remote-debugging://chrome',
      userDataDir: '/mock/chrome',
      port: 9222,
      wsPath: '/devtools/browser/test',
    },
    staleChannels: [],
  }
}

function connectionResult(options: { closedBeforeListener?: boolean; failed?: boolean; vision?: boolean } = {}) {
  const close = vi.fn(async () => undefined)
  let closeHandler: (() => void | Promise<void>) | undefined
  const onClose = vi.fn((handler: () => void | Promise<void>) => {
    if (options.closedBeforeListener) {
      void handler()
      return false
    }
    closeHandler = handler
    return true
  })
  const callTool = vi.fn(async (_name: string, args: { code?: string }) => {
    const marker = /__X_CODE_VISUAL_TAB_(?:PREPARED|OWNED)__:owner-1/.exec(args.code ?? '')?.[0]
    if (marker) return { text: `### Result\n${JSON.stringify(marker)}`, isError: false }
    const cleanup = '__X_CODE_VISUAL_TAB_CLEANUP__:owner-1:' + JSON.stringify({ closed: true, originalIndex: 1 })
    return { text: `### Result\n${JSON.stringify(cleanup)}`, isError: false }
  })
  const tools = [
    { name: 'browser_tabs', description: '', inputSchema: {} },
    { name: 'browser_close', description: '', inputSchema: {} },
    { name: 'browser_evaluate', description: '', inputSchema: {} },
    { name: 'browser_file_upload', description: '', inputSchema: {} },
    { name: 'browser_take_screenshot', description: '', inputSchema: {} },
    { name: 'browser_run_code_unsafe', description: '', inputSchema: {} },
    ...(options.vision === false ? [] : [{ name: 'browser_mouse_click_xy', description: '', inputSchema: {} }]),
  ]
  return {
    close,
    disconnect: async () => closeHandler?.(),
    result: {
      server: {
        name: 'browser',
        client: { callTool, close, onClose },
        stderrTail: undefined as string | undefined,
        status: options.failed
          ? { kind: 'failed' as const, error: 'startup aborted' }
          : { kind: 'connected' as const, toolCount: tools.length, resourceCount: 0 },
      },
      tools: options.failed ? [] : tools,
      resources: [],
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('browser connection lifecycle', () => {
  let releaseProfile: ReturnType<typeof vi.fn>

  beforeEach(async () => {
    await shutdownBrowserMcp()
    connectOneServerMock.mockReset()
    loadUserConfigMock.mockReset()
    acquireBrowserProfileLeaseMock.mockReset()
    probeRunningBrowserMock.mockReset()
    loadUserConfigMock.mockReturnValue({})
    probeRunningBrowserMock.mockResolvedValue(detectedChrome())
    releaseProfile = vi.fn(async () => undefined)
    acquireBrowserProfileLeaseMock.mockResolvedValue({ release: releaseProfile })
  })

  afterEach(async () => {
    await shutdownBrowserMcp()
  })

  it('defaults to attaching to an open browser, hides browser_close, skips profile lease, and marks sensitive tools per-call-only', async () => {
    connectOneServerMock.mockResolvedValue(connectionResult().result)
    const progress: string[] = []

    const browser = await getBrowserMcp(undefined, {
      purpose: 'interactive',
      onProgress: (msg) => progress.push(msg),
    })

    expect(browser.ok).toBe(true)
    expect(browser.launchMode).toBe('attached')
    expect(browser.attachedChannel).toBe('chrome')
    expect(browser.cdpEndpoint).toBe('remote-debugging://chrome')
    expect(acquireBrowserProfileLeaseMock).not.toHaveBeenCalled()
    expect(browser.registry.list().some((tool) => tool.rawName === 'browser_close')).toBe(false)
    expect(browser.registry.list().some((tool) => tool.rawName === 'browser_run_code_unsafe')).toBe(false)
    expect(browser.permissions.isPerCallOnly('browser__browser_evaluate')).toBe(true)
    expect(browser.permissions.isPerCallOnly('browser__browser_file_upload')).toBe(true)
    expect(await browser.permissions.isApproved('browser__browser_evaluate')).toBe(false)
    expect(await browser.permissions.isApproved('browser__browser_tabs')).toBe(true)
    expect(progress.some((msg) => /Google Chrome/.test(msg))).toBe(true)
    expect(getBrowserMcpStatus()).toMatchObject({
      connected: true,
      launchMode: 'attached',
      attachedChannel: 'chrome',
    })
  })

  it('never silently opens a blank browser for interactive Browser Use when attach mode detects no open browser', async () => {
    probeRunningBrowserMock.mockResolvedValue({ detected: null, staleChannels: ['chrome'] })

    const browser = await getBrowserMcp(undefined, { purpose: 'interactive' })

    expect(browser.ok).toBe(false)
    expect(browser.error).toContain('chrome://inspect/#remote-debugging')
    expect(browser.error).toContain('/browser mode managed')
    expect(connectOneServerMock).not.toHaveBeenCalled()
    expect(acquireBrowserProfileLeaseMock).not.toHaveBeenCalled()
  })

  it('falls back to headless isolated for visual-check when attach detects no open browser, and upgrades once Chrome becomes attachable', async () => {
    probeRunningBrowserMock.mockResolvedValueOnce({ detected: null, staleChannels: [] })
    const fallbackConn = connectionResult()
    connectOneServerMock.mockResolvedValueOnce(fallbackConn.result)

    const fallback = await getBrowserMcp(undefined, { purpose: 'visual-check' })
    expect(fallback.ok).toBe(true)
    expect(fallback.launchMode).toBe('isolated')
    expect(fallback.fallbackFromAttach).toBe(true)
    expect(acquireBrowserProfileLeaseMock).not.toHaveBeenCalled()
    expect(connectOneServerMock.mock.calls[0]?.[1]).toMatchObject({
      args: expect.arrayContaining(['--isolated', '--headless']),
    })

    // Interactive caller must NOT receive the isolated fallback while Chrome is still unavailable.
    probeRunningBrowserMock.mockResolvedValueOnce({ detected: null, staleChannels: [] })
    const interactiveBlocked = await getBrowserMcp(undefined, { purpose: 'interactive' })
    expect(interactiveBlocked.ok).toBe(false)
    expect(interactiveBlocked.error).toContain('chrome://inspect/#remote-debugging')

    // Once remote debugging is enabled, the fallback is closed and replaced by the attached Chrome session.
    probeRunningBrowserMock.mockResolvedValue(detectedChrome())
    const attachedConn = connectionResult()
    connectOneServerMock.mockResolvedValueOnce(attachedConn.result)

    const upgraded = await getBrowserMcp(undefined, { purpose: 'interactive' })
    expect(upgraded.ok).toBe(true)
    expect(upgraded.launchMode).toBe('attached')
    expect(fallbackConn.close).toHaveBeenCalledTimes(1)
  })

  it('reuses one stable vision-capable managed connection across callers and holds its profile lease until shutdown', async () => {
    loadUserConfigMock.mockReturnValue({ browser: { mode: 'managed' } })
    connectOneServerMock.mockResolvedValue(connectionResult().result)

    const first = await getBrowserMcp()
    const second = await getBrowserMcp()

    expect(first).toBe(second)
    expect(first.vision).toBe(true)
    expect(first.launchMode).toBe('managed')
    expect(first.registry.list().some((tool) => tool.rawName === 'browser_close')).toBe(true)
    expect(connectOneServerMock).toHaveBeenCalledTimes(1)
    expect(acquireBrowserProfileLeaseMock).toHaveBeenCalledTimes(1)
    expect(releaseProfile).not.toHaveBeenCalled()

    await shutdownBrowserMcp()
    expect(releaseProfile).toHaveBeenCalledTimes(1)
    expect(getBrowserMcpStatus()).toEqual({ connected: false })
  })

  it('keeps raw Playwright code private while exposing fixed Page lifecycle helpers', async () => {
    const connection = connectionResult()
    connectOneServerMock.mockResolvedValue(connection.result)

    const browser = await getBrowserMcp()
    expect(browser.registry.list().some((tool) => tool.rawName === 'browser_run_code_unsafe')).toBe(false)
    await expect(browser.prepareVisualCheck('owner-1')).resolves.toBe(true)
    await expect(browser.markVisualCheckTab('owner-1', 'http://localhost:5173/')).resolves.toBe(true)
    await expect(browser.finishVisualCheck('owner-1')).resolves.toEqual({ closed: true, originalTabIndex: 1 })
    expect(connection.result.server.client.callTool).toHaveBeenNthCalledWith(
      1,
      'browser_run_code_unsafe',
      { code: expect.stringMatching(/context\[originalKey\] = page/) },
      undefined,
    )
    expect(connection.result.server.client.callTool).toHaveBeenNthCalledWith(
      2,
      'browser_run_code_unsafe',
      {
        code: expect.stringMatching(
          /page === original[\s\S]*context\[Symbol\.for[\s\S]*page\[Symbol\.for[\s\S]*page\.goto\("http:\/\/localhost:5173\/"[\s\S]*loopback\.test\(page\.url\(\)\)/,
        ),
      },
      undefined,
    )
    expect(connection.result.server.client.callTool).toHaveBeenNthCalledWith(
      3,
      'browser_run_code_unsafe',
      { code: expect.stringMatching(/temporary\.close\(\)/) },
      undefined,
    )
    expect(connection.result.server.client.callTool).toHaveBeenNthCalledWith(
      3,
      'browser_run_code_unsafe',
      { code: expect.stringMatching(/pages\.indexOf\(original\)/) },
      undefined,
    )
  })

  it('sanitizes startup stderr before returning it to the model', async () => {
    const connection = connectionResult({ failed: true })
    connection.result.server.status = {
      kind: 'failed',
      error: '\u001b[31mstartup failed\u001b[0m Authorization: Bearer secret-token',
    }
    connection.result.server.stderrTail = 'https://localhost/fail?access_token=private-value'
    connectOneServerMock.mockResolvedValue(connection.result)

    const browser = await getBrowserMcp()

    expect(browser.ok).toBe(false)
    expect(browser.error).not.toContain('\u001b')
    expect(browser.error).not.toContain('secret-token')
    expect(browser.error).not.toContain('private-value')
    expect(browser.error).toContain('[REDACTED]')
  })

  it('sanitizes an exception thrown before the browser server returns', async () => {
    connectOneServerMock.mockRejectedValueOnce(
      new Error('\u001b[31mspawn failed\u001b[0m https://localhost/?api_key=private-value'),
    )

    const browser = await getBrowserMcp()

    expect(browser.ok).toBe(false)
    expect(browser.error).not.toContain('\u001b')
    expect(browser.error).not.toContain('private-value')
    expect(browser.error).toContain('[REDACTED]')
  })

  it('invalidates the cache and reconnects when the live browser connection drops', async () => {
    loadUserConfigMock.mockReturnValue({ browser: { mode: 'managed' } })
    const firstConnection = connectionResult()
    const secondConnection = connectionResult()
    connectOneServerMock.mockResolvedValueOnce(firstConnection.result).mockResolvedValueOnce(secondConnection.result)

    const first = await getBrowserMcp()
    await firstConnection.disconnect()
    const second = await getBrowserMcp()

    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(second).not.toBe(first)
    expect(connectOneServerMock).toHaveBeenCalledTimes(2)
    expect(releaseProfile).toHaveBeenCalledTimes(1)
  })

  it('does not cache a connection that closed before the lifecycle listener attached', async () => {
    loadUserConfigMock.mockReturnValue({ browser: { mode: 'managed' } })
    const staleConnection = connectionResult({ closedBeforeListener: true })
    const freshConnection = connectionResult()
    connectOneServerMock.mockResolvedValueOnce(staleConnection.result).mockResolvedValueOnce(freshConnection.result)

    await expect(getBrowserMcp()).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/closed during startup/),
    })
    await expect(getBrowserMcp()).resolves.toMatchObject({ ok: true })

    expect(staleConnection.close).toHaveBeenCalledTimes(1)
    expect(connectOneServerMock).toHaveBeenCalledTimes(2)
    expect(acquireBrowserProfileLeaseMock).toHaveBeenCalledTimes(2)
  })

  it('fails before spawning when another xc process owns the persistent profile in managed mode', async () => {
    loadUserConfigMock.mockReturnValue({ browser: { mode: 'managed' } })
    acquireBrowserProfileLeaseMock.mockRejectedValueOnce(new Error('managed browser profile is already in use'))

    await expect(getBrowserMcp()).resolves.toMatchObject({
      ok: false,
      error: expect.stringMatching(/already in use/),
    })
    expect(connectOneServerMock).not.toHaveBeenCalled()
  })

  it('does not impose the default profile lease on a custom browser server command', async () => {
    loadUserConfigMock.mockReturnValue({ browser: { command: 'custom-browser-mcp', args: ['--stdio'] } })
    connectOneServerMock.mockResolvedValue(connectionResult().result)

    await expect(getBrowserMcp()).resolves.toMatchObject({ ok: true, launchMode: 'custom' })
    expect(acquireBrowserProfileLeaseMock).not.toHaveBeenCalled()
    expect(connectOneServerMock.mock.calls[0]?.[1]).toMatchObject({
      command: 'custom-browser-mcp',
      args: ['--stdio'],
    })
  })

  it('aborts a cold start when its last caller is cancelled and permits a clean retry', async () => {
    loadUserConfigMock.mockReturnValue({ browser: { mode: 'managed' } })
    let startupSignal: AbortSignal | undefined
    const enteredConnect = deferred<void>()
    connectOneServerMock.mockImplementationOnce(
      (_name, _config, _oauth, _hooks, signal: AbortSignal | undefined) =>
        new Promise((resolve) => {
          startupSignal = signal
          enteredConnect.resolve()
          signal?.addEventListener('abort', () => resolve(connectionResult({ failed: true }).result), { once: true })
        }),
    )
    const caller = new AbortController()
    const pending = getBrowserMcp(caller.signal)
    await enteredConnect.promise

    caller.abort(new DOMException('cancelled by test', 'AbortError'))
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(startupSignal?.aborted).toBe(true)

    connectOneServerMock.mockResolvedValueOnce(connectionResult().result)
    await expect(getBrowserMcp()).resolves.toMatchObject({ ok: true })
    expect(connectOneServerMock).toHaveBeenCalledTimes(2)
  })

  it('closes a connection that finishes after shutdown instead of caching it', async () => {
    loadUserConfigMock.mockReturnValue({ browser: { mode: 'managed' } })
    const late = deferred<ReturnType<typeof connectionResult>['result']>()
    const enteredConnect = deferred<void>()
    const firstConnection = connectionResult()
    connectOneServerMock.mockImplementationOnce(() => {
      enteredConnect.resolve()
      return late.promise
    })

    const pending = getBrowserMcp()
    await enteredConnect.promise
    const closing = shutdownBrowserMcp()
    late.resolve(firstConnection.result)

    await expect(pending).resolves.toMatchObject({ ok: false })
    await closing
    expect(firstConnection.close).toHaveBeenCalledTimes(1)

    connectOneServerMock.mockResolvedValueOnce(connectionResult().result)
    await expect(getBrowserMcp()).resolves.toMatchObject({ ok: true })
  })

  it('retries via npx when a cached @playwright/mcp CLI launch fails', async () => {
    const fakeCache = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-pw-fallback-'))
    const prevCache = process.env.npm_config_cache
    process.env.npm_config_cache = fakeCache
    try {
      const npxRoot = path.join(fakeCache, '_npx', 'cached', 'node_modules')
      await fs.mkdir(path.join(npxRoot, '@playwright', 'mcp'), { recursive: true })
      await fs.mkdir(path.join(npxRoot, 'playwright-core'), { recursive: true })
      await fs.writeFile(
        path.join(npxRoot, '@playwright', 'mcp', 'package.json'),
        JSON.stringify({ name: '@playwright/mcp', version: PLAYWRIGHT_MCP_VERSION }),
      )
      await fs.writeFile(path.join(npxRoot, '@playwright', 'mcp', 'cli.js'), '')
      await fs.writeFile(
        path.join(npxRoot, 'playwright-core', 'package.json'),
        JSON.stringify({ name: 'playwright-core' }),
      )

      const failedCached = connectionResult({ failed: true })
      const npxSuccess = connectionResult()
      connectOneServerMock.mockResolvedValueOnce(failedCached.result).mockResolvedValueOnce(npxSuccess.result)

      const browser = await getBrowserMcp()

      expect(browser.ok).toBe(true)
      expect(failedCached.close).toHaveBeenCalledTimes(1)
      expect(connectOneServerMock).toHaveBeenCalledTimes(2)
      expect(connectOneServerMock.mock.calls[0]?.[1]).toMatchObject({ command: process.execPath })
      expect(connectOneServerMock.mock.calls[1]?.[1]).toMatchObject({
        args: expect.arrayContaining(['--prefer-offline', '-y', `@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}`]),
      })
    } finally {
      if (prevCache === undefined) delete process.env.npm_config_cache
      else process.env.npm_config_cache = prevCache
      await fs.rm(fakeCache, { recursive: true, force: true })
    }
  })
})
