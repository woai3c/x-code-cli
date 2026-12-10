// @x-code-cli/cli — High-level update orchestrator (check, staged update, rollback, status).
import { randomBytes } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { VERSION } from '@x-code-cli/core'

import { installIntoStaging, verifyStagedInstallation } from './installer.js'
import type { VerificationResult } from './installer.js'
import { acquireUpdateLock } from './lock.js'
import { buildTrustedUpdateEnv, fetchPackageVersionMetadata, resolveNpmRegistry } from './registry.js'
import type { PackageVersionMetadata } from './registry.js'
import { compareSemver, isValidSemver, normalizeVersionString, satisfiesNodeEngine } from './semver.js'
import {
  buildVersionSlot,
  getLaunchInfo,
  pruneUnusedVersions,
  readManagedPointer,
  removeManagedPointer,
  renameWithRetry,
  resolveInstallPaths,
  resolveSlotEntryPath,
  resolveXcodeHome,
  shouldUseManagedEntry,
  writeManagedPointerAtomic,
} from './store.js'
import type { ManagedInstallEntry, ManagedInstallPointer, PruneResult } from './store.js'

export interface UpdateStatusInfo {
  runningVersion: string
  bundledVersion: string
  mode: 'managed' | 'bundled'
  activeSlot?: string
  managedCurrent?: ManagedInstallEntry | null
  managedPrevious?: ManagedInstallEntry | null
  installRoot: string
  registry: string
  fallbackWarning?: string
}

export interface CheckUpdateResult {
  runningVersion: string
  installedVersion: string
  latestVersion: string
  registry: string
  updateAvailable: boolean
  pendingRestart: boolean
}

export type UpdateOutcome =
  | {
      status: 'up-to-date'
      runningVersion: string
      targetVersion: string
      pendingRestart: boolean
      registry: string
    }
  | {
      status: 'updated'
      fromVersion: string
      toVersion: string
      slot: string
      reusedExistingSlot: boolean
      pinned: boolean
      registry: string
      prune?: PruneResult
    }

export type RollbackOutcome =
  | {
      status: 'nothing-to-rollback'
      runningVersion: string
      bundledVersion: string
    }
  | {
      status: 'rolled-back'
      fromVersion: string
      toVersion: string
      toMode: 'managed' | 'bundled'
    }

export interface UpdateCommonOptions {
  xcodeHome?: string
  registry?: string
  runningVersion?: string
  bundledVersion?: string
  signal?: AbortSignal
  fetchFn?: typeof fetch
}

export interface PerformUpdateOptions extends UpdateCommonOptions {
  /** Exact semver (e.g. `0.6.6` or `v0.6.6`) or dist-tag (default `latest`). */
  target?: string
  force?: boolean
  onProgress?: (message: string) => void
  /** Override package spec passed to npm (e.g. a local `.tgz` path in tests). */
  packageSource?: string
  /** Dependency-injection hooks for deterministic unit tests. */
  fetchMetadataFn?: (spec: string, registry: string) => Promise<PackageVersionMetadata>
  installFn?: (args: {
    stagingDir: string
    targetVersion: string
    registry: string
    packageSource?: string
    signal?: AbortSignal
  }) => Promise<void>
  verifyFn?: (args: { slotDir: string; expectedVersion: string; signal?: AbortSignal }) => Promise<VerificationResult>
}

function getEffectiveVersions(options: UpdateCommonOptions): { runningVersion: string; bundledVersion: string } {
  const launch = getLaunchInfo()
  const runningVersion = options.runningVersion ?? launch?.activeVersion ?? VERSION
  const bundledVersion = options.bundledVersion ?? launch?.bundledVersion ?? VERSION
  return { runningVersion, bundledVersion }
}

function resolvePointerState(
  installRoot: string,
  pointer: ManagedInstallPointer | null,
  bundledVersion: string,
): {
  currentEntry: ManagedInstallEntry | null
  currentEffective: boolean
  effectiveNextVersion: string
} {
  const currentEntry =
    pointer?.current && pointer.current.platform === process.platform && pointer.current.arch === process.arch
      ? pointer.current
      : null
  const currentPath = currentEntry ? resolveSlotEntryPath(installRoot, currentEntry) : null
  const currentHealthy = Boolean(currentPath && fsSync.existsSync(currentPath))
  const currentEffective = Boolean(
    pointer &&
    currentEntry &&
    currentHealthy &&
    shouldUseManagedEntry({
      bundledVersion,
      pointer,
      platform: process.platform,
      arch: process.arch,
    }),
  )
  return {
    currentEntry,
    currentEffective,
    effectiveNextVersion: currentEffective && currentEntry ? currentEntry.version : bundledVersion,
  }
}

function updateCheckCachePath(xcodeHome: string): string {
  return path.join(xcodeHome, 'cache', 'update-check.json')
}

async function refreshUpdateCheckCache(xcodeHome: string, version: string, onlyIfNewer: boolean): Promise<void> {
  if (!isValidSemver(version)) return
  const cachePath = updateCheckCachePath(xcodeHome)
  try {
    if (onlyIfNewer) {
      const existing = JSON.parse(await fs.readFile(cachePath, 'utf-8')) as { latest?: unknown }
      if (typeof existing.latest === 'string' && isValidSemver(existing.latest)) {
        if (compareSemver(existing.latest, version) > 0) return
      }
    }
  } catch {
    // Missing or unreadable cache — overwrite cleanly.
  }
  try {
    await fs.mkdir(path.dirname(cachePath), { recursive: true })
    await fs.writeFile(cachePath, JSON.stringify({ checkedAt: Date.now(), latest: version }), 'utf-8')
  } catch {
    // Non-fatal cache write failure.
  }
}

function trustedXcodeHome(override?: string): string {
  return override ?? resolveXcodeHome(buildTrustedUpdateEnv(process.env))
}

export async function getUpdateStatus(options: UpdateCommonOptions = {}): Promise<UpdateStatusInfo> {
  const xcodeHome = trustedXcodeHome(options.xcodeHome)
  const paths = resolveInstallPaths(xcodeHome)
  const launch = getLaunchInfo()
  const { runningVersion, bundledVersion } = getEffectiveVersions(options)
  const pointer = await readManagedPointer(paths.root)
  const state = resolvePointerState(paths.root, pointer, bundledVersion)
  const registry = resolveNpmRegistry({ explicitRegistry: options.registry })
  return {
    runningVersion,
    bundledVersion,
    mode: launch?.mode ?? 'bundled',
    ...(launch?.slot ? { activeSlot: launch.slot } : {}),
    managedCurrent: state.currentEffective ? state.currentEntry : null,
    managedPrevious: state.currentEffective ? (pointer?.previous ?? null) : null,
    installRoot: paths.root,
    registry,
    ...(launch?.fallbackWarning ? { fallbackWarning: launch.fallbackWarning } : {}),
  }
}

export async function checkForAvailableUpdate(
  options: UpdateCommonOptions & { target?: string } = {},
): Promise<CheckUpdateResult> {
  const xcodeHome = trustedXcodeHome(options.xcodeHome)
  const paths = resolveInstallPaths(xcodeHome)
  const { runningVersion, bundledVersion } = getEffectiveVersions(options)
  const spec = options.target?.trim() || 'latest'
  const meta = await fetchPackageVersionMetadata(spec, {
    registry: options.registry,
    signal: options.signal,
    fetchFn: options.fetchFn,
  })

  if (spec === 'latest') {
    await refreshUpdateCheckCache(xcodeHome, meta.version, false)
  }

  const pointer = await readManagedPointer(paths.root)
  const { effectiveNextVersion: installedVersion } = resolvePointerState(paths.root, pointer, bundledVersion)

  const pendingRestart =
    isValidSemver(installedVersion) &&
    isValidSemver(runningVersion) &&
    compareSemver(installedVersion, runningVersion) !== 0
  const updateAvailable = !isValidSemver(installedVersion) || compareSemver(meta.version, installedVersion) > 0

  return {
    runningVersion,
    installedVersion,
    latestVersion: meta.version,
    registry: meta.registry,
    updateAvailable,
    pendingRestart,
  }
}

export async function performUpdate(options: PerformUpdateOptions = {}): Promise<UpdateOutcome> {
  const xcodeHome = trustedXcodeHome(options.xcodeHome)
  const paths = resolveInstallPaths(xcodeHome)
  const { runningVersion, bundledVersion } = getEffectiveVersions(options)
  const explicitTarget = options.target?.trim()
  const spec = explicitTarget || 'latest'
  const progress = options.onProgress ?? (() => {})
  const registry = resolveNpmRegistry({ explicitRegistry: options.registry })
  const verify =
    options.verifyFn ??
    ((args) =>
      verifyStagedInstallation({ slotDir: args.slotDir, expectedVersion: args.expectedVersion, signal: args.signal }))
  const install =
    options.installFn ??
    ((args) =>
      installIntoStaging({
        stagingDir: args.stagingDir,
        targetVersion: args.targetVersion,
        registry: args.registry,
        packageSource: args.packageSource,
        signal: args.signal,
      }))

  const lock = await acquireUpdateLock(paths.lockPath, { waitMs: 3_000, signal: options.signal })
  try {
    progress(`Checking ${registry} for ${spec === 'latest' ? 'latest version' : spec}...`)
    const meta = options.fetchMetadataFn
      ? await options.fetchMetadataFn(spec, registry)
      : await fetchPackageVersionMetadata(spec, {
          registry,
          signal: options.signal,
          fetchFn: options.fetchFn,
        })

    const targetVersion = normalizeVersionString(meta.version)
    if (!satisfiesNodeEngine(process.versions.node, meta.nodeEngine)) {
      throw new Error(
        `X-Code CLI v${targetVersion} requires Node.js ${meta.nodeEngine}, but you are running ${process.versions.node}. Upgrade Node.js first; your current installation was left unchanged.`,
      )
    }

    const existingPointer = await readManagedPointer(paths.root)
    const {
      currentEntry: existingCurrentEntry,
      currentEffective: existingCurrentEffective,
      effectiveNextVersion,
    } = resolvePointerState(paths.root, existingPointer, bundledVersion)

    // Compare against the effective next-launch version (not only `runningVersion`)
    // so rolling back or downgrading inside a TUI session and then re-running
    // `/update` still restores `current.json` cleanly.
    if (!options.force && isValidSemver(effectiveNextVersion)) {
      const cmp = compareSemver(targetVersion, effectiveNextVersion)
      const alreadyDesired = (!explicitTarget && cmp <= 0) || (explicitTarget && cmp === 0)
      if (alreadyDesired) {
        await refreshUpdateCheckCache(xcodeHome, targetVersion, spec !== 'latest')
        const pendingRestart =
          !isValidSemver(runningVersion) || compareSemver(effectiveNextVersion, runningVersion) !== 0
        return {
          status: 'up-to-date',
          runningVersion,
          targetVersion: effectiveNextVersion,
          pendingRestart,
          registry: meta.registry,
        }
      }
    }

    const defaultSlot = buildVersionSlot(targetVersion, process.platform, process.arch)
    const defaultSlotDir = path.join(paths.versionsDir, defaultSlot)

    let activatedSlot = defaultSlot
    let entryPath: string | undefined
    let reusedExistingSlot = false

    // Fast path: if the target version is already unpacked in `versions/<slot>`
    // (for example after a rollback) and passes full verification, reuse it!
    if (!options.force && fsSync.existsSync(defaultSlotDir)) {
      progress(`Verifying cached v${targetVersion}...`)
      const verifiedExisting = await verify({
        slotDir: defaultSlotDir,
        expectedVersion: targetVersion,
        signal: options.signal,
      })
      if (verifiedExisting.ok && verifiedExisting.entryPath) {
        entryPath = verifiedExisting.entryPath
        reusedExistingSlot = true
      }
    }

    if (!entryPath) {
      // Versions directories are strictly immutable: if `defaultSlotDir` already
      // exists on disk (e.g. `--force` reinstall, or replacing a damaged slot
      // that another process may still hold open on Windows), always promote
      // into a brand-new unique slot and let deferred GC reclaim the old one.
      if (fsSync.existsSync(defaultSlotDir)) {
        activatedSlot = buildVersionSlot(
          targetVersion,
          process.platform,
          process.arch,
          `r${Date.now()}-${randomBytes(2).toString('hex')}`,
        )
      }

      const stagingDir = path.join(
        paths.stagingDir,
        `${activatedSlot}-p${process.pid}-${randomBytes(4).toString('hex')}`,
      )
      try {
        progress(`Installing @x-code-cli/cli@${targetVersion} in isolated staging directory...`)
        await install({
          stagingDir,
          targetVersion,
          registry: meta.registry,
          packageSource: options.packageSource,
          signal: options.signal,
        })

        progress(`Verifying v${targetVersion} before activating...`)
        const verified = await verify({
          slotDir: stagingDir,
          expectedVersion: targetVersion,
          signal: options.signal,
        })
        if (!verified.ok || !verified.entryPath) {
          throw new Error(
            `Verification failed (${verified.stage ?? 'unknown'}): ${verified.reason ?? 'unknown error'}\n` +
              'Your existing X-Code CLI installation was left untouched.',
          )
        }
        entryPath = verified.entryPath

        progress(`Activating v${targetVersion}...`)
        await fs.mkdir(paths.versionsDir, { recursive: true })
        await renameWithRetry(stagingDir, path.join(paths.versionsDir, activatedSlot))
      } catch (error) {
        await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {})
        throw error
      }
    }

    const pinned = Boolean(
      explicitTarget && isValidSemver(bundledVersion) && compareSemver(targetVersion, bundledVersion) <= 0,
    )
    const nextEntry: ManagedInstallEntry = {
      version: targetVersion,
      slot: activatedSlot,
      platform: process.platform,
      arch: process.arch,
      nodeMajor: Number.parseInt(process.versions.node.split('.')[0] ?? '22', 10),
      entryPath,
      installedAt: new Date().toISOString(),
    }
    // Only preserve an effective healthy managed entry as `previous`; stale
    // pointers from before a manual global upgrade must never poison rollback.
    const previousEntry =
      existingCurrentEffective && existingCurrentEntry && existingCurrentEntry.slot !== activatedSlot
        ? existingCurrentEntry
        : existingCurrentEffective
          ? (existingPointer?.previous ?? null)
          : null

    const nextPointer: ManagedInstallPointer = {
      schemaVersion: 1,
      current: nextEntry,
      previous: previousEntry && previousEntry.slot !== activatedSlot ? previousEntry : null,
      ...(isValidSemver(bundledVersion) ? { bundledVersionAtWrite: bundledVersion } : {}),
      ...(pinned ? { pinned: true } : {}),
    }

    await writeManagedPointerAtomic(paths.root, nextPointer)
    await refreshUpdateCheckCache(xcodeHome, targetVersion, spec !== 'latest')
    const prune = await pruneUnusedVersions(paths.root, nextPointer)

    return {
      status: 'updated',
      fromVersion: runningVersion,
      toVersion: targetVersion,
      slot: activatedSlot,
      reusedExistingSlot,
      pinned,
      registry: meta.registry,
      prune,
    }
  } finally {
    await lock.release()
  }
}

export async function rollbackUpdate(
  options: UpdateCommonOptions & {
    onProgress?: (message: string) => void
    verifyFn?: (args: { slotDir: string; expectedVersion: string; signal?: AbortSignal }) => Promise<VerificationResult>
  } = {},
): Promise<RollbackOutcome> {
  const xcodeHome = trustedXcodeHome(options.xcodeHome)
  const paths = resolveInstallPaths(xcodeHome)
  const { runningVersion, bundledVersion } = getEffectiveVersions(options)
  const progress = options.onProgress ?? (() => {})
  const verify =
    options.verifyFn ??
    ((args) =>
      verifyStagedInstallation({ slotDir: args.slotDir, expectedVersion: args.expectedVersion, signal: args.signal }))

  const lock = await acquireUpdateLock(paths.lockPath, { waitMs: 3_000, signal: options.signal })
  try {
    const pointer = await readManagedPointer(paths.root)
    if (
      !pointer ||
      !shouldUseManagedEntry({
        bundledVersion,
        pointer,
        platform: process.platform,
        arch: process.arch,
      })
    ) {
      // Clean up an obsolete pointer (e.g. left over from before a manual
      // global `npm install -g` upgrade) without downgrading the active install.
      if (pointer) {
        await removeManagedPointer(paths.root).catch(() => {})
      }
      return {
        status: 'nothing-to-rollback',
        runningVersion,
        bundledVersion,
      }
    }

    const fromVersion = pointer.current.version
    const prev = pointer.previous
    if (prev && prev.platform === process.platform && prev.arch === process.arch) {
      const prevSlotDir = path.join(paths.versionsDir, prev.slot)
      if (fsSync.existsSync(prevSlotDir)) {
        progress(`Verifying previous managed version v${prev.version}...`)
        const verified = await verify({
          slotDir: prevSlotDir,
          expectedVersion: prev.version,
          signal: options.signal,
        })
        if (verified.ok && verified.entryPath) {
          const pinned = isValidSemver(bundledVersion) && compareSemver(prev.version, bundledVersion) <= 0
          // Clear `previous` so a second `--rollback` cleanly returns to the
          // globally bundled install instead of ping-ponging forever.
          const nextPointer: ManagedInstallPointer = {
            schemaVersion: 1,
            current: { ...prev, entryPath: verified.entryPath },
            previous: null,
            ...(isValidSemver(bundledVersion) ? { bundledVersionAtWrite: bundledVersion } : {}),
            ...(pinned ? { pinned: true } : {}),
          }
          await writeManagedPointerAtomic(paths.root, nextPointer)
          return {
            status: 'rolled-back',
            fromVersion,
            toVersion: prev.version,
            toMode: 'managed',
          }
        }
      }
    }

    // No previous managed slot available (or it was removed) — fall back cleanly
    // to the globally bundled npm/pnpm installation.
    await removeManagedPointer(paths.root)
    return {
      status: 'rolled-back',
      fromVersion,
      toVersion: bundledVersion,
      toMode: 'bundled',
    }
  } finally {
    await lock.release()
  }
}
