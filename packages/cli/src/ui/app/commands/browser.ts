// @x-code-cli/cli — /browser slash command: configure Browser Use, connection
// mode (defaulting to attaching to the user's open browser), and automatic
// local visual checks.
import {
  browserChannelLabel,
  formatAttachSetupHint,
  getBrowserMcpStatus,
  inspectRemoteDebuggingUrl,
  loadUserConfig,
  probeRunningBrowser,
  saveUserConfig,
  shutdownBrowserMcp,
} from '@x-code-cli/core'
import type { AgentOptions, BrowserChannel, BrowserConfig, BrowserConnectionMode } from '@x-code-cli/core'

import { parseBooleanArg } from '../../utils.js'

const VALID_MODES = new Set<BrowserConnectionMode>(['attach', 'auto', 'extension', 'managed', 'isolated'])
const ATTACHABLE_CHANNELS = new Set<BrowserChannel>([
  'chrome',
  'chrome-beta',
  'chrome-dev',
  'chrome-canary',
  'msedge',
  'msedge-beta',
  'msedge-dev',
  'msedge-canary',
])
const ALLOWED_CDP_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'remote-debugging:', 'extension:'])

export interface BrowserCommandDeps {
  options: AgentOptions
  addCommandMessage: (text: string, content: string) => void
  addCommandResult: (content: string) => void
  invalidateSystemPromptCache: () => void
}

function isValidCdpUrl(raw: string): boolean {
  if (!raw || /[\s\u0000-\u001f\u007f]/.test(raw)) return false
  try {
    return ALLOWED_CDP_SCHEMES.has(new URL(raw).protocol)
  } catch {
    return false
  }
}

function formatLiveStatus(): string {
  const status = getBrowserMcpStatus()
  if (!status.connected) return 'not connected (starts lazily on first browser task)'
  if (status.launchMode === 'attached') {
    const target = status.attachedChannel
      ? browserChannelLabel(status.attachedChannel)
      : (status.cdpEndpoint ?? 'CDP endpoint')
    return `connected (attached to ${target}, ${status.toolCount ?? 0} tools)`
  }
  if (status.launchMode === 'extension') return `connected (Playwright Extension, ${status.toolCount ?? 0} tools)`
  if (status.launchMode === 'isolated') {
    return `connected (${status.fallbackFromAttach ? 'temporary headless fallback' : 'isolated'}, ${status.toolCount ?? 0} tools)`
  }
  return `connected (${status.launchMode ?? 'managed'}, ${status.toolCount ?? 0} tools)`
}

function withoutKeys(cfg: BrowserConfig, keys: readonly (keyof BrowserConfig)[]): BrowserConfig {
  const next = { ...cfg } as Record<string, unknown>
  for (const key of keys) delete next[key]
  return next as BrowserConfig
}

export function createBrowserCommandHandler(deps: BrowserCommandDeps) {
  const { options, addCommandMessage, addCommandResult, invalidateSystemPromptCache } = deps

  const isOn = (): boolean => options.subAgentRegistry?.names().includes('browser') ?? false
  const isVisualCheckOn = (): boolean => options.browserVisualCheckEnabled !== false

  async function describeAttachReadiness(cfg: BrowserConfig): Promise<string> {
    if (cfg.command) return `Custom browser MCP command configured (${cfg.command}).`
    if (cfg.cdpEndpoint) return `Configured CDP endpoint: ${cfg.cdpEndpoint}.`
    const mode = cfg.mode ?? 'attach'
    if (mode === 'extension') {
      return `Extension mode (${browserChannelLabel(cfg.browser)}${cfg.profileDirName ? `, profile "${cfg.profileDirName}"` : ''}). Ensure the Playwright Extension is installed.`
    }
    if (mode === 'managed') {
      return `Managed mode (${browserChannelLabel(cfg.browser)}, ${cfg.headless ? 'headless' : 'visible'}). Uses a separate per-workspace profile.`
    }
    if (mode === 'isolated') {
      return `Isolated mode (${browserChannelLabel(cfg.browser)}, ${cfg.headless ? 'headless' : 'visible'}). Ephemeral profile per session.`
    }
    const probe = await probeRunningBrowser({ preferredChannel: cfg.browser })
    if (probe.detected) {
      return `Ready to attach to open ${browserChannelLabel(probe.detected.channel)} (port ${probe.detected.port}) — existing logins & tabs will be reused.`
    }
    return formatAttachSetupHint({
      channel: cfg.browser,
      staleChannels: probe.staleChannels,
      unsupportedChannel: probe.unsupportedChannel,
    })
  }

  async function handleBrowser(text: string, arg: string): Promise<void> {
    const trimmed = arg.trim()
    const [rawSub = '', ...rest] = trimmed ? trimmed.split(/\s+/) : ['']
    const sub = rawSub.toLowerCase()
    const subArg = rest.join(' ').trim()

    if (sub === '' || sub === 'status') {
      const cfg = loadUserConfig().browser ?? {}
      const mode = cfg.command ? 'custom' : cfg.cdpEndpoint ? 'attach (explicit CDP)' : (cfg.mode ?? 'attach')
      addCommandMessage(
        text,
        `Interactive Browser Use is ${isOn() ? 'ON' : 'OFF'}; automatic local visual checks are ${isVisualCheckOn() ? 'ON' : 'OFF'}.`,
      )
      const readiness = await describeAttachReadiness(cfg)
      const lines = [
        `Mode: ${mode} · Channel: ${cfg.browser ?? 'chrome'} · Viewport: ${cfg.viewport ?? '1280,800'} · Session: ${formatLiveStatus()}`,
        readiness,
      ]
      addCommandResult(lines.join('\n'))
      return
    }

    if (sub === 'close' || sub === 'disconnect') {
      const prev = getBrowserMcpStatus()
      await shutdownBrowserMcp().catch(() => undefined)
      if (!prev.connected) {
        addCommandMessage(text, 'No active browser connection to close.')
        return
      }
      addCommandMessage(
        text,
        prev.launchMode === 'attached' || prev.launchMode === 'extension'
          ? 'Disconnected from the attached browser (your open browser tabs were left untouched).'
          : 'Closed the managed browser process.',
      )
      return
    }

    if (sub === 'mode') {
      const nextMode = subArg.toLowerCase() as BrowserConnectionMode
      if (!VALID_MODES.has(nextMode)) {
        addCommandMessage(text, 'Usage: /browser mode <attach|auto|extension|managed|isolated>')
        return
      }
      const existing = loadUserConfig().browser ?? {}
      const clearedCdp =
        Boolean(existing.cdpEndpoint) && (nextMode === 'managed' || nextMode === 'isolated' || nextMode === 'extension')
      const nextBrowser: BrowserConfig = {
        ...(clearedCdp ? withoutKeys(existing, ['cdpEndpoint']) : existing),
        mode: nextMode,
      }
      saveUserConfig({ browser: nextBrowser })
      await shutdownBrowserMcp().catch(() => undefined)
      addCommandMessage(text, `Browser connection mode set to ${nextMode} — saved.`)
      const readiness = await describeAttachReadiness(nextBrowser)
      addCommandResult(`${clearedCdp ? 'Cleared explicit cdpEndpoint override. ' : ''}${readiness}`)
      return
    }

    if (sub === 'attach') {
      const existing = loadUserConfig().browser ?? {}
      const target = subArg
      const lower = target.toLowerCase()
      let nextBrowser: BrowserConfig
      let summary: string
      if (!target || lower === 'auto') {
        nextBrowser = { ...withoutKeys(existing, ['cdpEndpoint']), mode: 'attach' }
        summary = 'Browser attach set to auto-detect open Chrome/Edge — saved.'
      } else if (ATTACHABLE_CHANNELS.has(lower as BrowserChannel)) {
        nextBrowser = {
          ...withoutKeys(existing, ['cdpEndpoint']),
          mode: 'attach',
          browser: lower as BrowserChannel,
        }
        summary = `Browser attach set to open ${browserChannelLabel(lower)} — saved.`
      } else if (isValidCdpUrl(target)) {
        nextBrowser = { ...existing, mode: 'attach', cdpEndpoint: target }
        summary = `Browser attach set to CDP endpoint ${target} — saved.`
      } else {
        addCommandMessage(
          text,
          'Usage: /browser attach [auto|chrome|msedge|chrome-beta|chrome-canary|http://127.0.0.1:9222]',
        )
        return
      }
      saveUserConfig({ browser: nextBrowser })
      await shutdownBrowserMcp().catch(() => undefined)
      addCommandMessage(text, summary)
      addCommandResult(await describeAttachReadiness(nextBrowser))
      return
    }

    if (sub === 'headless') {
      const parsed = parseBooleanArg(subArg)
      if (parsed === null) {
        addCommandMessage(text, 'Usage: /browser headless <on|off>')
        return
      }
      const existing = loadUserConfig().browser ?? {}
      saveUserConfig({ browser: { ...existing, headless: parsed } })
      await shutdownBrowserMcp().catch(() => undefined)
      addCommandMessage(text, `Browser headless mode ${parsed ? 'ON' : 'OFF'} — saved.`)
      addCommandResult(
        'Applies to managed and isolated browser launches (attached browsers always keep their open window).',
      )
      return
    }

    if (sub === 'check-on' || sub === 'check-off') {
      const enable = sub === 'check-on'
      if (enable === isVisualCheckOn()) {
        addCommandMessage(text, `Automatic local visual checks are already ${enable ? 'ON' : 'OFF'}.`)
        return
      }

      saveUserConfig({ browser: { ...loadUserConfig().browser, visualCheck: enable } })
      options.browserVisualCheckEnabled = enable
      invalidateSystemPromptCache()

      if (!enable && !isOn()) await shutdownBrowserMcp().catch(() => undefined)
      addCommandMessage(text, `Automatic local visual checks ${enable ? 'ON' : 'OFF'} — saved.`)
      addCommandResult(
        enable
          ? 'The root agent can now capture one temporary-tab screenshot plus layout, console, and network checks of localhost after significant visual changes. Browser Use remains independently controlled by /browser on.'
          : `The root visual-check tool is disabled.${isOn() ? ' The browser connection remains available for interactive Browser Use.' : ' Disconnected/closed the browser session (if running).'}`,
      )
      return
    }

    if (sub !== 'on' && sub !== 'off') {
      addCommandMessage(
        text,
        'Usage: /browser [status|on|off|check-on|check-off|mode <attach|auto|extension|managed|isolated>|attach <target>|headless <on|off>|close]',
      )
      return
    }

    if (!options.subAgentRegistry) {
      addCommandMessage(text, "Sub-agent system isn't available, so the browser agent can't be toggled.")
      return
    }

    const enable = sub === 'on'
    if (enable === isOn()) {
      addCommandMessage(text, `Interactive browser agent is already ${enable ? 'ON' : 'OFF'}.`)
      return
    }

    const existing = loadUserConfig().browser ?? {}
    saveUserConfig({ browser: { ...existing, enabled: enable } })
    options.subAgentRegistry.setBrowserEnabled(enable)
    invalidateSystemPromptCache()

    if (enable) {
      addCommandMessage(text, 'Interactive browser agent ON — saved.')
      const readiness = await describeAttachReadiness(existing)
      const inspectUrl = inspectRemoteDebuggingUrl(existing.browser)
      const mode = existing.mode ?? 'attach'
      const modeNote =
        mode === 'attach' && !existing.cdpEndpoint && !existing.command
          ? `Default mode attaches to your already-open browser (${inspectUrl}) to reuse logins — X-Code will not silently open a blank browser.`
          : ''
      addCommandResult(
        [
          'The model can now delegate clicking, typing, login, and multi-step browser tasks.',
          modeNote,
          readiness,
          'The next message rebuilds the system prompt, so prompt-cache will miss once.',
        ]
          .filter(Boolean)
          .join('\n'),
      )
    } else {
      if (!isVisualCheckOn()) await shutdownBrowserMcp().catch(() => undefined)
      addCommandMessage(text, 'Interactive browser agent OFF — saved.')
      addCommandResult(
        `${isVisualCheckOn() ? 'The browser session stays available for automatic local visual checks.' : 'Disconnected/closed the browser session (if running).'} The next message rebuilds the system prompt, so prompt-cache will miss once.`,
      )
    }
  }

  return { handleBrowser }
}
