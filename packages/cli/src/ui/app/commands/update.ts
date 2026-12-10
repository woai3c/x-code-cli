// @x-code-cli/cli — `/update` interactive slash command handler.
// Runs update checks, isolated installs, and rollbacks asynchronously without
// blocking ChatInput's TUI render loop. Running sessions stay untouched; the
// new version takes effect after restarting `xc`.
import { parseUpdateArgs } from '../../../update/cli.js'
import { checkForAvailableUpdate, getUpdateStatus, performUpdate, rollbackUpdate } from '../../../update/updater.js'

export interface UpdateCommandDeps {
  echoCommand: (text: string) => void
  addInfoMessage: (content: string) => void
  clearUpdateNotice?: () => void
  inFlightRef?: { current: boolean }
  controllerRef?: { current: AbortController | null }
}

export function createUpdateCommandHandler(deps: UpdateCommandDeps) {
  const inFlightRef = deps.inFlightRef ?? { current: false }
  const controllerRef = deps.controllerRef ?? { current: null }

  return async function handleUpdate(text: string, argument: string): Promise<void> {
    deps.echoCommand(text)

    const tokens = argument.trim() ? argument.trim().split(/\s+/) : []
    const parsed = parseUpdateArgs(tokens)

    if (parsed.kind === 'help') {
      deps.addInfoMessage(
        [
          '**Usage:** `/update [check|rollback|status|<version>] [--force]`',
          '',
          '- `/update` — install the latest release into an isolated version directory',
          '- `/update check` — check for updates without installing',
          '- `/update rollback` — switch back to the previous version (offline)',
          '- `/update status` — show active, bundled, and managed install details',
          '- `/update <version>` — install a specific version or dist-tag',
        ].join('\n'),
      )
      return
    }

    if (parsed.kind === 'error') {
      deps.addInfoMessage(`Error: ${parsed.message}\nRun \`/update help\` for usage.`)
      return
    }

    if (inFlightRef.current) {
      deps.addInfoMessage('An update operation is already running in this session. Wait for it to finish.')
      return
    }

    inFlightRef.current = true
    const controller = new AbortController()
    controllerRef.current = controller
    try {
      if (parsed.kind === 'status') {
        const status = await getUpdateStatus({ registry: parsed.registry })
        const lines = [
          '**X-Code CLI Update Status**',
          '',
          `- Active version: \`v${status.runningVersion}\` (${status.mode})`,
          `- Bundled version: \`v${status.bundledVersion}\``,
          `- Managed current: ${status.managedCurrent ? `\`v${status.managedCurrent.version}\` (${status.managedCurrent.slot})` : 'none'}`,
          `- Rollback target: ${status.managedPrevious ? `\`v${status.managedPrevious.version}\`` : status.managedCurrent ? `\`v${status.bundledVersion}\` (bundled)` : 'none'}`,
          `- Install store: \`${status.installRoot}\``,
          `- Registry: \`${status.registry}\``,
        ]
        if (status.fallbackWarning) {
          lines.push('', `⚠ ${status.fallbackWarning}`)
        }
        deps.addInfoMessage(lines.join('\n'))
        return
      }

      if (parsed.kind === 'check') {
        const result = await checkForAvailableUpdate({
          target: parsed.target,
          registry: parsed.registry,
          signal: controller.signal,
        })
        if (result.pendingRestart && !result.updateAvailable) {
          deps.clearUpdateNotice?.()
          deps.addInfoMessage(
            `\`v${result.installedVersion}\` is already installed and ready. Restart \`xc\` to switch from \`v${result.runningVersion}\`.`,
          )
          return
        }
        if (result.updateAvailable) {
          deps.addInfoMessage(
            `Update available: \`v${result.installedVersion}\` → \`v${result.latestVersion}\`. Run \`/update\` or \`xc update\` to install (this session will not be interrupted).`,
          )
          return
        }
        deps.clearUpdateNotice?.()
        deps.addInfoMessage(`X-Code CLI is up to date (\`v${result.installedVersion}\`).`)
        return
      }

      if (parsed.kind === 'rollback') {
        const result = await rollbackUpdate({ signal: controller.signal })
        if (result.status === 'nothing-to-rollback') {
          deps.addInfoMessage(
            `No managed update is active (running bundled \`v${result.bundledVersion}\`). Nothing to roll back.`,
          )
          return
        }
        const suffix = result.toMode === 'bundled' ? ' (bundled installation)' : ''
        deps.addInfoMessage(
          `Rolled back X-Code CLI: \`v${result.fromVersion}\` → \`v${result.toVersion}\`${suffix}.\n\nThis session continues on \`v${result.fromVersion}\`. Restart \`xc\` to use \`v${result.toVersion}\`.`,
        )
        return
      }

      deps.addInfoMessage(
        parsed.target
          ? `Checking and installing X-Code CLI \`${parsed.target}\` in an isolated staging directory...`
          : 'Checking for updates and installing into an isolated staging directory...',
      )

      const result = await performUpdate({
        target: parsed.target,
        force: parsed.force,
        registry: parsed.registry,
        signal: controller.signal,
      })

      if (result.status === 'up-to-date') {
        deps.clearUpdateNotice?.()
        if (result.pendingRestart) {
          deps.addInfoMessage(
            `\`v${result.targetVersion}\` is already installed and verified. Restart \`xc\` to switch from \`v${result.runningVersion}\`.`,
          )
        } else {
          deps.addInfoMessage(`X-Code CLI is already up to date (\`v${result.runningVersion}\`).`)
        }
        return
      }

      deps.clearUpdateNotice?.()
      const suffix = result.reusedExistingSlot ? ' (verified cached release)' : ''
      deps.addInfoMessage(
        `Updated X-Code CLI: \`v${result.fromVersion}\` → \`v${result.toVersion}\`${suffix}.\n\nThis session continues safely on \`v${result.fromVersion}\`. Restart \`xc\` to use \`v${result.toVersion}\`.`,
      )
    } catch (error) {
      if (controller.signal.aborted) return
      const message = error instanceof Error ? error.message : String(error)
      deps.addInfoMessage(`Update failed: ${message}`)
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null
      inFlightRef.current = false
    }
  }
}
