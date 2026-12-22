import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  defaultBrowserUserDataDir,
  formatAttachSetupHint,
  parseDevToolsActivePort,
  probeRunningBrowser,
} from '../src/agent/browser/detect.js'
import { sanitizeBrowserDiagnostic } from '../src/agent/browser/diagnostics.js'
import { withBrowserOperation } from '../src/agent/browser/operation-lock.js'
import {
  PLAYWRIGHT_MCP_PACKAGE,
  PLAYWRIGHT_MCP_VERSION,
  buildBrowserServerConfig,
  resolveCachedPlaywrightMcpCli,
} from '../src/agent/browser/registry.js'
import { browserAgent } from '../src/agent/sub-agents/built-in.js'
import { createBuiltInRegistry, createSubAgentRegistry } from '../src/agent/sub-agents/registry.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('buildBrowserServerConfig', () => {
  it('defaults to attaching to the open chrome browser via remote-debugging:// with WebMCP disabled', () => {
    const c = buildBrowserServerConfig({}) as { command: string; args: string[] }
    const joined = [c.command, ...c.args].join(' ')
    expect(joined).toContain(PLAYWRIGHT_MCP_PACKAGE)
    expect(joined).not.toContain('@latest')
    expect(joined).toContain('--cdp-endpoint remote-debugging://chrome')
    expect(joined).toContain('--no-webmcp')
    expect(joined).toContain('--redact-url-params')
    expect(joined).toContain('--file-paths absolute')
    expect(joined).toContain('--caps vision')
    expect(joined).not.toContain('--headless')
    expect(joined).not.toContain('--viewport-size')
    expect(joined).not.toContain('--extension')
  })

  it('builds managed, isolated, extension, and explicit CDP configs cleanly', () => {
    const managed = buildBrowserServerConfig({ mode: 'managed', headless: true, browser: 'msedge' }) as {
      command: string
      args: string[]
    }
    const managedJoined = [managed.command, ...managed.args].join(' ')
    expect(managedJoined).toContain('--browser msedge')
    expect(managedJoined).toContain('--headless')
    expect(managedJoined).toContain('--viewport-size 1280,800')
    expect(managedJoined).not.toContain('--cdp-endpoint')

    const isolated = buildBrowserServerConfig({ mode: 'isolated', browser: 'chromium' }) as {
      command: string
      args: string[]
    }
    const isolatedJoined = [isolated.command, ...isolated.args].join(' ')
    expect(isolatedJoined).toContain('--browser chromium')
    expect(isolatedJoined).toContain('--isolated')

    const extension = buildBrowserServerConfig({
      mode: 'extension',
      browser: 'msedge',
      profileDirName: 'Profile 1',
    }) as { command: string; args: string[] }
    const extJoined = [extension.command, ...extension.args].join(' ')
    expect(extJoined).toContain('--extension')
    expect(extJoined).toContain('--browser msedge')
    expect(extJoined).toContain('--profile-dir-name Profile 1')
    expect(extJoined).not.toContain('--viewport-size')

    const explicitCdp = buildBrowserServerConfig({ cdpEndpoint: 'http://127.0.0.1:9222' }) as {
      command: string
      args: string[]
    }
    expect([explicitCdp.command, ...explicitCdp.args].join(' ')).toContain('--cdp-endpoint http://127.0.0.1:9222')
  })

  it('a command override bypasses the npx default', () => {
    const c = buildBrowserServerConfig({ command: 'my-server', args: ['--port', '7'] })
    expect(c).toMatchObject({ command: 'my-server', args: ['--port', '7'] })
  })

  it('redirects saved output off the repo via --output-dir (npx path only)', async () => {
    const def = buildBrowserServerConfig({}) as { command: string; args: string[] }
    expect(def.args).toContain('--output-dir')
    const outputDirectory = def.args[def.args.indexOf('--output-dir') + 1]!
    expect(path.dirname(outputDirectory)).toBe(os.tmpdir())
    expect(path.basename(outputDirectory)).toMatch(/^x-code-browser-/)
    if (process.platform !== 'win32') {
      expect((await fs.stat(outputDirectory)).mode & 0o777).toBe(0o700)
    }

    const override = buildBrowserServerConfig({ command: 'my-server', args: ['--port', '7'] })
    if (!('command' in override)) throw new Error('Expected a stdio browser server config')
    expect(override.args).not.toContain('--output-dir')
  })

  it('keeps vision capabilities stable by default and supports an explicit tree-only override', () => {
    const off = buildBrowserServerConfig({ vision: false }) as { command: string; args: string[] }
    expect([off.command, ...off.args].join(' ')).not.toContain('--caps vision')

    const on = buildBrowserServerConfig({}) as { command: string; args: string[] }
    expect([on.command, ...on.args].join(' ')).toContain('--caps vision')
  })

  it('launches verified cached @playwright/mcp directly via Node without npx', async () => {
    const fakeCache = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-pw-cache-'))
    try {
      const wrongDir = path.join(fakeCache, '_npx', 'aaa', 'node_modules', '@playwright', 'mcp')
      await fs.mkdir(wrongDir, { recursive: true })
      await fs.writeFile(
        path.join(wrongDir, 'package.json'),
        JSON.stringify({ name: '@playwright/mcp', version: '0.0.1' }),
      )
      await fs.writeFile(path.join(wrongDir, 'cli.js'), '')

      const rightRoot = path.join(fakeCache, '_npx', 'bbb', 'node_modules')
      const rightMcp = path.join(rightRoot, '@playwright', 'mcp')
      const rightCore = path.join(rightRoot, 'playwright-core')
      await fs.mkdir(rightMcp, { recursive: true })
      await fs.mkdir(rightCore, { recursive: true })
      await fs.writeFile(
        path.join(rightMcp, 'package.json'),
        JSON.stringify({ name: '@playwright/mcp', version: PLAYWRIGHT_MCP_VERSION }),
      )
      await fs.writeFile(path.join(rightMcp, 'cli.js'), '')
      await fs.writeFile(path.join(rightCore, 'package.json'), JSON.stringify({ name: 'playwright-core' }))

      const cliPath = resolveCachedPlaywrightMcpCli({ cacheDir: fakeCache, homedir: fakeCache, env: {} })
      expect(cliPath).toBe(path.join(rightMcp, 'cli.js'))

      const cfg = buildBrowserServerConfig({}, { cachedCliPath: cliPath }) as { command: string; args: string[] }
      expect(cfg.command).toBe(process.execPath)
      expect(cfg.args[0]).toBe(cliPath)
      expect(cfg.args).toContain('--cdp-endpoint')
      expect(cfg.args).not.toContain('-y')
    } finally {
      await fs.rm(fakeCache, { recursive: true, force: true })
    }
  })
})

describe('open-browser detection (cross-platform DevToolsActivePort)', () => {
  it('resolves Chrome and Edge user data directories across macOS, Windows, and Linux', () => {
    expect(defaultBrowserUserDataDir('chrome', { platform: 'darwin', homedir: '/Users/alice', env: {} })).toBe(
      '/Users/alice/Library/Application Support/Google/Chrome',
    )
    expect(
      defaultBrowserUserDataDir('msedge', {
        platform: 'win32',
        homedir: 'C:\\Users\\alice',
        env: { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      }),
    ).toBe('C:\\Users\\alice\\AppData\\Local\\Microsoft\\Edge\\User Data')
    expect(
      defaultBrowserUserDataDir('chrome', {
        platform: 'linux',
        homedir: '/home/alice',
        env: { XDG_CONFIG_HOME: '/home/alice/.xdg' },
      }),
    ).toBe('/home/alice/.xdg/google-chrome')
  })

  it('parses valid DevToolsActivePort contents and rejects malformed files', () => {
    expect(parseDevToolsActivePort('9222\n/devtools/browser/abc-123\n')).toEqual({
      port: 9222,
      wsPath: '/devtools/browser/abc-123',
    })
    expect(parseDevToolsActivePort('9333')).toEqual({ port: 9333, wsPath: '/devtools/browser' })
    expect(parseDevToolsActivePort('not-a-port\n/devtools/browser')).toBeNull()
    expect(parseDevToolsActivePort('70000\n/devtools/browser')).toBeNull()
    expect(parseDevToolsActivePort('9222\nrelative-path')).toBeNull()
  })

  it('skips stale DevToolsActivePort files and detects the first listening browser channel', async () => {
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-detect-home-'))
    try {
      const chromeDir = defaultBrowserUserDataDir('chrome', {
        platform: process.platform,
        homedir: fakeHome,
        env: { LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(fakeHome, '.config') },
      })!
      const edgeDir = defaultBrowserUserDataDir('msedge', {
        platform: process.platform,
        homedir: fakeHome,
        env: { LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(fakeHome, '.config') },
      })!
      await fs.mkdir(chromeDir, { recursive: true })
      await fs.mkdir(edgeDir, { recursive: true })
      await fs.writeFile(path.join(chromeDir, 'DevToolsActivePort'), '41111\n/devtools/browser/stale\n')
      await fs.writeFile(path.join(edgeDir, 'DevToolsActivePort'), '42222\n/devtools/browser/live\n')

      const probe = await probeRunningBrowser({
        homedir: fakeHome,
        env: { LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'), XDG_CONFIG_HOME: path.join(fakeHome, '.config') },
        checkPort: async (port) => port === 42222,
      })

      expect(probe.staleChannels).toEqual(['chrome'])
      expect(probe.detected).toMatchObject({
        channel: 'msedge',
        cdpEndpoint: 'remote-debugging://msedge',
        port: 42222,
        wsPath: '/devtools/browser/live',
      })
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true })
    }
  })

  it('reports unsupported attach channels cleanly and formats actionable setup hints', async () => {
    const probe = await probeRunningBrowser({ preferredChannel: 'firefox' })
    expect(probe).toEqual({ detected: null, staleChannels: [], unsupportedChannel: 'firefox' })
    expect(formatAttachSetupHint({ unsupportedChannel: 'firefox' })).toContain('/browser mode managed')
    expect(formatAttachSetupHint({ channel: 'msedge', staleChannels: ['msedge'] })).toContain(
      'edge://inspect/#remote-debugging',
    )
    expect(formatAttachSetupHint({ channel: 'chrome' })).toContain('chrome://inspect/#remote-debugging')
  })
})

describe('browser sub-agent registration gating and permissions', () => {
  let home: string
  let prevHome: string | undefined
  beforeAll(async () => {
    prevHome = process.env.X_CODE_HOME
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-browser-'))
    process.env.X_CODE_HOME = home
  })
  afterAll(async () => {
    if (prevHome === undefined) delete process.env.X_CODE_HOME
    else process.env.X_CODE_HOME = prevHome
    await fs.rm(home, { recursive: true, force: true })
  })

  it('registers the browser agent only when includeBrowser is true and omits it by default', async () => {
    const on = await createSubAgentRegistry({ includeBrowser: true })
    expect(on.names()).toContain('browser')

    const off = await createSubAgentRegistry({ includeBrowser: false })
    expect(off.names()).not.toContain('browser')

    const def = await createSubAgentRegistry()
    expect(def.names()).not.toContain('browser')
  })

  it('allows askUser for in-place human handoff while still denying local-mutating tools', () => {
    expect(browserAgent.disallowedTools).not.toContain('askUser')
    expect(browserAgent.disallowedTools).toEqual(
      expect.arrayContaining(['writeFile', 'edit', 'shell', 'shellOutput', 'killShell', 'exitPlanMode']),
    )
  })

  it('setBrowserEnabled toggles the browser agent in place (the /browser on|off mechanism)', () => {
    const reg = createBuiltInRegistry()
    expect(reg.names()).not.toContain('browser')
    reg.setBrowserEnabled(true)
    expect(reg.names()).toContain('browser')
    reg.setBrowserEnabled(false)
    expect(reg.names()).not.toContain('browser')
  })
})

describe('browser diagnostic sanitization and operation lock', () => {
  it('redacts environment-style, labeled, and JSON secrets while retaining ordinary diagnostic fields', () => {
    const diagnostic = [
      'OPENAI_API_KEY=sk-short-but-sensitive',
      'CUSTOM_TOKEN="custom-secret"',
      "password: 'hunter2'",
      '{"password":"json-password","accessToken":"json-access","safe":"visible"}',
    ].join('\n')

    const result = sanitizeBrowserDiagnostic(diagnostic)
    for (const secret of ['sk-short-but-sensitive', 'custom-secret', 'hunter2', 'json-password', 'json-access']) {
      expect(result).not.toContain(secret)
    }
    expect(result).toContain('"safe":"visible"')
    expect(sanitizeBrowserDiagnostic('monkey=visible tokenCount=3 keyboard=ready')).toBe(
      'monkey=visible tokenCount=3 keyboard=ready',
    )
  })

  it('serializes complete browser transactions in FIFO order and removes aborted waiters cleanly', async () => {
    const firstCanFinish = deferred()
    const events: string[] = []

    const first = withBrowserOperation(undefined, async () => {
      events.push('first:start')
      await firstCanFinish.promise
      events.push('first:end')
    })
    const second = withBrowserOperation(undefined, async () => {
      events.push('second:start')
      events.push('second:end')
    })

    await Promise.resolve()
    expect(events).toEqual(['first:start'])
    firstCanFinish.resolve()
    await Promise.all([first, second])
    expect(events).toEqual(['first:start', 'first:end', 'second:start', 'second:end'])

    const blocker = deferred()
    const controller = new AbortController()
    const hold = withBrowserOperation(undefined, () => blocker.promise)
    const aborted = withBrowserOperation(controller.signal, async () => undefined)
    const third = withBrowserOperation(undefined, async () => 'third')

    controller.abort(new DOMException('cancelled', 'AbortError'))
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    blocker.resolve()
    await hold
    await expect(third).resolves.toBe('third')
  })
})
