// @x-code-cli/cli — Zero-dependency bootstrap launcher (`dist/cli.js`).
//
// Why this exists:
//   `xc update` installs each new release into an immutable directory under
//   `~/.x-code/install/versions/<slot>/` instead of mutating the global npm/pnpm
//   installation in place. That guarantees:
//     1. Running `xc` sessions never lose lazy-loaded chunks, workers, or
//        locked Windows native binaries mid-session.
//     2. Failed or interrupted updates never damage the active installation.
//     3. If a managed version ever fails to load (deleted file, ABI issue),
//        this launcher automatically falls back to the previous managed version
//        or the globally bundled `./main.js` — `xc` never bricks itself.
//
// Keep this file strictly Node built-in only (plus pure `./update/store.js`)
// so `dist/cli.js` stays tiny, fast (<1ms), and decoupled from runtime deps.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  acquireVersionLeaseSync,
  readManagedPointerSync,
  resolveInstallPaths,
  selectLaunchCandidates,
  setLaunchInfo,
  shouldUseManagedEntry,
} from './update/store.js'
import type { LaunchCandidate } from './update/store.js'

const DIST_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.dirname(DIST_DIR)
const BUNDLED_ENTRY = path.join(DIST_DIR, 'main.js')

function readBundledVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf-8')) as { version?: unknown }
    if (typeof pkg.version === 'string' && pkg.version.length > 0) return pkg.version
  } catch {
    // Fall through.
  }
  return '0.0.0-dev'
}

function isSourceCheckout(): boolean {
  // Published packages ship `files: ["dist"]` and never include `src/index.ts`.
  return fs.existsSync(path.join(PKG_ROOT, 'src', 'index.ts'))
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function launch(): Promise<void> {
  const bundledVersion = readBundledVersion()
  const paths = resolveInstallPaths()

  const bypassManaged =
    process.env.X_CODE_NO_MANAGED_LAUNCH === '1' ||
    (isSourceCheckout() && process.env.X_CODE_FORCE_MANAGED_LAUNCH !== '1')

  const pointer = bypassManaged ? null : readManagedPointerSync(paths.root)
  const candidates: LaunchCandidate[] = selectLaunchCandidates({
    bundledVersion,
    bundledEntryPath: BUNDLED_ENTRY,
    installRoot: paths.root,
    pointer,
  })

  let failedPrimary: { version: string; reason: string } | null = null
  if (
    pointer &&
    shouldUseManagedEntry({
      bundledVersion,
      pointer,
      platform: process.platform,
      arch: process.arch,
    }) &&
    candidates[0]?.reason !== 'managed-current'
  ) {
    failedPrimary = { version: pointer.current.version, reason: 'entry file missing on disk' }
  }

  for (const candidate of candidates) {
    let releaseLease: (() => void) | null = null
    let exitHook: (() => void) | null = null
    if (candidate.mode === 'managed' && candidate.slot) {
      releaseLease = acquireVersionLeaseSync(paths.root, candidate.slot)
      exitHook = () => releaseLease?.()
      process.once('exit', exitHook)
    }

    const fallbackWarning = failedPrimary
      ? `Failed to launch managed X-Code CLI v${failedPrimary.version} (${failedPrimary.reason}); fell back to v${candidate.version}. Run "xc update --force" to repair.`
      : undefined

    setLaunchInfo({
      mode: candidate.mode,
      activeVersion: candidate.version,
      bundledVersion,
      bundledEntryPath: BUNDLED_ENTRY,
      entryPath: candidate.entryPath,
      ...(candidate.slot ? { slot: candidate.slot } : {}),
      installRoot: paths.root,
      ...(fallbackWarning ? { fallbackWarning } : {}),
    })

    if (fallbackWarning) {
      process.stderr.write(`[x-code] ${fallbackWarning}\n`)
    }

    try {
      await import(pathToFileURL(candidate.entryPath).href)
      return
    } catch (error) {
      if (exitHook) process.off('exit', exitHook)
      releaseLease?.()
      if (!failedPrimary && candidate.mode === 'managed') {
        failedPrimary = { version: candidate.version, reason: formatError(error) }
      }
      if (candidate.mode === 'bundled') {
        throw error
      }
    }
  }
}

launch().catch((error) => {
  process.stderr.write(`Fatal error launching X-Code CLI: ${formatError(error)}\n`)
  process.exit(1)
})
