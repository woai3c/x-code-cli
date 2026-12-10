// @x-code-cli/cli — Non-interactive `xc update` CLI subcommand.
//
// Routed from `index.ts` before yargs parses positional prompt arguments and
// before provider API-key checks, matching `xc plugin` and `xc login`.
import { Chalk } from 'chalk'

import { checkForAvailableUpdate, getUpdateStatus, performUpdate, rollbackUpdate } from './updater.js'

const chalk = new Chalk({ level: process.stdout.isTTY && !process.env.NO_COLOR ? 3 : 0 })

export type ParsedUpdateArgs =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'status'; registry?: string }
  | { kind: 'check'; target?: string; registry?: string }
  | { kind: 'rollback' }
  | { kind: 'update'; target?: string; force: boolean; registry?: string }

export function parseUpdateArgs(args: readonly string[]): ParsedUpdateArgs {
  const state: { mode: 'update' | 'check' | 'rollback' | 'status' } = { mode: 'update' }
  let force = false
  let registry: string | undefined
  let target: string | undefined

  const setMode = (next: 'check' | 'rollback' | 'status'): string | null => {
    if (state.mode !== 'update' && state.mode !== next) {
      return `Conflicting options: cannot combine --${state.mode} with --${next}.`
    }
    state.mode = next
    return null
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === '-h' || arg === '--help' || arg === 'help') {
      return { kind: 'help' }
    }
    if (arg === '--check' || arg === 'check') {
      const err = setMode('check')
      if (err) return { kind: 'error', message: err }
      continue
    }
    if (arg === '--rollback' || arg === 'rollback') {
      const err = setMode('rollback')
      if (err) return { kind: 'error', message: err }
      continue
    }
    if (arg === '--status' || arg === 'status') {
      const err = setMode('status')
      if (err) return { kind: 'error', message: err }
      continue
    }
    if (arg === '--force' || arg === '-f') {
      force = true
      continue
    }
    if (arg === '--registry') {
      const value = args[++i]
      if (!value || value.startsWith('-')) {
        return { kind: 'error', message: 'Missing value for --registry.' }
      }
      registry = value
      continue
    }
    if (arg.startsWith('--registry=')) {
      const value = arg.slice('--registry='.length)
      if (!value) return { kind: 'error', message: 'Missing value for --registry.' }
      registry = value
      continue
    }
    if (arg === '--version' || arg === '-V') {
      const value = args[++i]
      if (!value || value.startsWith('-')) {
        return { kind: 'error', message: 'Missing value for --version.' }
      }
      if (target) return { kind: 'error', message: `Unexpected extra version argument: ${value}` }
      target = value
      continue
    }
    if (arg.startsWith('--version=')) {
      const value = arg.slice('--version='.length)
      if (!value) return { kind: 'error', message: 'Missing value for --version.' }
      if (target) return { kind: 'error', message: `Unexpected extra version argument: ${value}` }
      target = value
      continue
    }
    if (arg.startsWith('-')) {
      return { kind: 'error', message: `Unknown option: ${arg}` }
    }
    if (target) {
      return { kind: 'error', message: `Unexpected extra argument: ${arg}` }
    }
    target = arg
  }

  if (state.mode === 'rollback') {
    if (target || force || registry) {
      return { kind: 'error', message: '--rollback does not accept a target version, --force, or --registry.' }
    }
    return { kind: 'rollback' }
  }
  if (state.mode === 'status') {
    if (target || force) {
      return { kind: 'error', message: '--status does not accept a target version or --force.' }
    }
    return { kind: 'status', ...(registry ? { registry } : {}) }
  }
  if (state.mode === 'check') {
    if (force) {
      return { kind: 'error', message: '--check cannot be combined with --force.' }
    }
    return { kind: 'check', ...(target ? { target } : {}), ...(registry ? { registry } : {}) }
  }
  return { kind: 'update', force, ...(target ? { target } : {}), ...(registry ? { registry } : {}) }
}

export function formatUpdateUsage(): string {
  return [
    'Usage: xc update [options] [version|tag]',
    '',
    'Safely update X-Code CLI into an isolated version directory without disturbing',
    'running xc sessions. New versions take effect the next time you start xc.',
    '',
    'Options:',
    '  --check               Check for updates without installing',
    '  --rollback            Switch back to the previous version (offline)',
    '  --status              Show active, bundled, and managed install details',
    '  --version <ver>       Install a specific version or dist-tag (e.g. 0.6.6)',
    '  --force, -f           Reinstall even if already at the target version',
    '  --registry <url>      Override the npm registry URL for this run',
    '  -h, --help            Show this help message',
  ].join('\n')
}

export async function runUpdateCli(
  args: readonly string[],
  io: {
    log?: (line: string) => void
    error?: (line: string) => void
  } = {},
): Promise<number> {
  const log = io.log ?? ((line: string) => console.log(line))
  const errorLog = io.error ?? ((line: string) => console.error(line))
  const parsed = parseUpdateArgs(args)

  if (parsed.kind === 'help') {
    log(formatUpdateUsage())
    return 0
  }
  if (parsed.kind === 'error') {
    errorLog(chalk.red(`Error: ${parsed.message}`))
    errorLog('')
    errorLog(formatUpdateUsage())
    return 1
  }

  const controller = new AbortController()
  let signalExitCode: number | null = null
  const onSigInt = () => {
    signalExitCode = 130
    controller.abort(new Error('Update cancelled by user'))
  }
  const onSigTerm = () => {
    signalExitCode = 143
    controller.abort(new Error('Update terminated'))
  }
  process.once('SIGINT', onSigInt)
  process.once('SIGTERM', onSigTerm)

  try {
    if (parsed.kind === 'status') {
      const status = await getUpdateStatus({ registry: parsed.registry })
      const lines = [
        `Active version:   v${status.runningVersion} (${status.mode})`,
        `Bundled version:  v${status.bundledVersion}`,
        `Managed current:  ${status.managedCurrent ? `v${status.managedCurrent.version} (${status.managedCurrent.slot})` : 'none'}`,
        `Rollback target:  ${status.managedPrevious ? `v${status.managedPrevious.version}` : status.managedCurrent ? `v${status.bundledVersion} (bundled)` : 'none'}`,
        `Install store:    ${status.installRoot}`,
        `Registry:         ${status.registry}`,
      ]
      if (status.fallbackWarning) {
        lines.push(`Warning:          ${status.fallbackWarning}`)
      }
      log(lines.join('\n'))
      return 0
    }

    if (parsed.kind === 'check') {
      const result = await checkForAvailableUpdate({
        target: parsed.target,
        registry: parsed.registry,
        signal: controller.signal,
      })
      if (result.pendingRestart && !result.updateAvailable) {
        log(
          `${chalk.green(`v${result.installedVersion}`)} is already installed and ready. Restart ${chalk.cyan('xc')} to switch from v${result.runningVersion}.`,
        )
        return 0
      }
      if (result.updateAvailable) {
        log(
          `${chalk.yellow('Update available:')} v${result.installedVersion} → ${chalk.green(`v${result.latestVersion}`)}\n` +
            `Run ${chalk.cyan('xc update')} to install. Running xc sessions will not be affected.`,
        )
        return 0
      }
      log(`X-Code CLI is up to date (${chalk.green(`v${result.installedVersion}`)}).`)
      return 0
    }

    if (parsed.kind === 'rollback') {
      const result = await rollbackUpdate({
        signal: controller.signal,
        onProgress: (msg) => log(chalk.gray(msg)),
      })
      if (result.status === 'nothing-to-rollback') {
        log(`No managed update is active (running bundled v${result.bundledVersion}). Nothing to roll back.`)
        return 0
      }
      const modeHint = result.toMode === 'bundled' ? ' (bundled installation)' : ''
      log(
        `${chalk.green('Rolled back X-Code CLI:')} v${result.fromVersion} → ${chalk.green(`v${result.toVersion}`)}${modeHint}\n` +
          `Running xc sessions are unaffected. Restart ${chalk.cyan('xc')} to use v${result.toVersion}.`,
      )
      return 0
    }

    const result = await performUpdate({
      target: parsed.target,
      force: parsed.force,
      registry: parsed.registry,
      signal: controller.signal,
      onProgress: (msg) => log(chalk.gray(msg)),
    })

    if (result.status === 'up-to-date') {
      if (result.pendingRestart) {
        log(
          `${chalk.green(`v${result.targetVersion}`)} is already installed and verified. Restart ${chalk.cyan('xc')} to switch from v${result.runningVersion}.`,
        )
      } else {
        log(`X-Code CLI is already up to date (${chalk.green(`v${result.runningVersion}`)}).`)
      }
      return 0
    }

    const suffix = result.reusedExistingSlot ? ' (verified cached release)' : ''
    log(
      `${chalk.green('Updated X-Code CLI:')} v${result.fromVersion} → ${chalk.green(`v${result.toVersion}`)}${suffix}\n` +
        `Running xc sessions are unaffected. Restart ${chalk.cyan('xc')} to use v${result.toVersion}.`,
    )
    return 0
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    errorLog(chalk.red(`Update failed: ${message}`))
    return signalExitCode ?? 1
  } finally {
    process.off('SIGINT', onSigInt)
    process.off('SIGTERM', onSigTerm)
  }
}
