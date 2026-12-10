// @x-code-cli/cli — Managed versioned runtime store & launcher state.
//
// Zero external dependencies by design so `dist/cli.js` (the standalone
// bootstrap launcher) can import this directly without pulling in any runtime
// packages or chunks.
//
// Directory layout under `<X_CODE_HOME>/install/`:
//   versions/<slot>/             Immutable installed CLI packages (never edited in place)
//   staging/<slot>-<pid>-<rand>/ Isolated temp directory during install + verification
//   leases/<slot>/<pid>.lease    Active-process leases preventing GC of in-use versions
//   current.json                 Atomically-swapped pointer { current, previous, ... }
//   update.lock                  Exclusive lock serializing concurrent `xc update` runs
import { randomUUID } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { compareSemver, isValidSemver } from './semver.js'

export const MANAGED_POINTER_SCHEMA_VERSION = 1
export const LAUNCH_INFO_SYMBOL = Symbol.for('x-code-cli.launch-info')

export interface ManagedInstallEntry {
  version: string
  slot: string
  platform: string
  arch: string
  nodeMajor: number
  /** Relative path inside `versions/<slot>/` (e.g. `node_modules/@x-code-cli/cli/dist/main.js`). */
  entryPath: string
  installedAt: string
}

export interface ManagedInstallPointer {
  schemaVersion: 1
  current: ManagedInstallEntry
  previous?: ManagedInstallEntry | null
  /** Bundled package version when `current.json` was written. Used with
   *  `pinned` so explicit downgrades work while still letting a newer manual
   *  `npm install -g` / `pnpm add -g` take precedence later. */
  bundledVersionAtWrite?: string
  pinned?: boolean
}

export interface LaunchInfo {
  mode: 'managed' | 'bundled'
  activeVersion: string
  bundledVersion: string
  bundledEntryPath: string
  entryPath: string
  slot?: string
  installRoot: string
  fallbackWarning?: string
}

export interface InstallPaths {
  root: string
  versionsDir: string
  stagingDir: string
  leasesDir: string
  pointerPath: string
  lockPath: string
}

export interface LaunchCandidate {
  mode: 'managed' | 'bundled'
  version: string
  entryPath: string
  slot?: string
  reason: 'managed-current' | 'managed-previous' | 'bundled'
}

const SAFE_SLOT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/
const STALE_STAGING_MS = 60 * 60 * 1000

export function resolveXcodeHome(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.X_CODE_HOME?.trim()
  return override || path.join(os.homedir(), '.x-code')
}

export function resolveInstallPaths(xcodeHome: string = resolveXcodeHome()): InstallPaths {
  const root = path.join(xcodeHome, 'install')
  return {
    root,
    versionsDir: path.join(root, 'versions'),
    stagingDir: path.join(root, 'staging'),
    leasesDir: path.join(root, 'leases'),
    pointerPath: path.join(root, 'current.json'),
    lockPath: path.join(root, 'update.lock'),
  }
}

export function getLaunchInfo(): LaunchInfo | undefined {
  return (globalThis as Record<symbol, LaunchInfo | undefined>)[LAUNCH_INFO_SYMBOL]
}

export function setLaunchInfo(info: LaunchInfo): void {
  ;(globalThis as Record<symbol, LaunchInfo | undefined>)[LAUNCH_INFO_SYMBOL] = info
}

export function isSafeSlotName(slot: string): boolean {
  return SAFE_SLOT_PATTERN.test(slot) && !slot.includes('..')
}

export function buildVersionSlot(
  version: string,
  platform: string = process.platform,
  arch: string = process.arch,
  suffix?: string,
): string {
  const base = `${version}-${platform}-${arch}`
  const slot = suffix ? `${base}-${suffix}` : base
  if (!isSafeSlotName(slot)) {
    throw new Error(`Invalid version slot identifier: ${slot}`)
  }
  return slot
}

/** Resolve an entry file path inside `versions/<slot>/`, rejecting any path
 *  traversal outside the version slot directory. */
export function resolveSlotEntryPath(
  installRoot: string,
  entry: Pick<ManagedInstallEntry, 'slot' | 'entryPath'>,
): string | null {
  if (!isSafeSlotName(entry.slot)) return null
  if (!entry.entryPath || path.isAbsolute(entry.entryPath)) return null
  const slotDir = path.resolve(installRoot, 'versions', entry.slot)
  const resolved = path.resolve(slotDir, entry.entryPath)
  const rel = path.relative(slotDir, resolved)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  return resolved
}

function isValidManagedEntry(value: unknown): value is ManagedInstallEntry {
  if (!value || typeof value !== 'object') return false
  const e = value as Record<string, unknown>
  return (
    typeof e.version === 'string' &&
    isValidSemver(e.version) &&
    typeof e.slot === 'string' &&
    isSafeSlotName(e.slot) &&
    typeof e.platform === 'string' &&
    e.platform.length > 0 &&
    typeof e.arch === 'string' &&
    e.arch.length > 0 &&
    typeof e.nodeMajor === 'number' &&
    Number.isInteger(e.nodeMajor) &&
    typeof e.entryPath === 'string' &&
    e.entryPath.length > 0 &&
    typeof e.installedAt === 'string'
  )
}

export function parseManagedPointer(raw: unknown): ManagedInstallPointer | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== MANAGED_POINTER_SCHEMA_VERSION) return null
  if (!isValidManagedEntry(obj.current)) return null
  let previous: ManagedInstallEntry | null | undefined = null
  if (obj.previous !== undefined && obj.previous !== null) {
    if (!isValidManagedEntry(obj.previous)) return null
    previous = obj.previous
  }
  const bundledVersionAtWrite =
    typeof obj.bundledVersionAtWrite === 'string' && isValidSemver(obj.bundledVersionAtWrite)
      ? obj.bundledVersionAtWrite
      : undefined
  const pinned = obj.pinned === true
  return {
    schemaVersion: 1,
    current: obj.current,
    previous,
    ...(bundledVersionAtWrite ? { bundledVersionAtWrite } : {}),
    ...(pinned ? { pinned: true } : {}),
  }
}

export function readManagedPointerSync(installRoot: string): ManagedInstallPointer | null {
  const pointerPath = path.join(installRoot, 'current.json')
  try {
    const text = fsSync.readFileSync(pointerPath, 'utf-8')
    return parseManagedPointer(JSON.parse(text))
  } catch {
    return null
  }
}

export async function readManagedPointer(installRoot: string): Promise<ManagedInstallPointer | null> {
  const pointerPath = path.join(installRoot, 'current.json')
  try {
    const text = await fs.readFile(pointerPath, 'utf-8')
    return parseManagedPointer(JSON.parse(text))
  } catch {
    return null
  }
}

/** Windows AV scanners and concurrent readers can momentarily hold a file
 *  handle during `rename`. Retry briefly on transient lock codes. */
export async function renameWithRetry(source: string, target: string, retries = 10): Promise<void> {
  let attempt = 0
  while (true) {
    try {
      await fs.rename(source, target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
      if (!transient || attempt >= retries) throw error
      attempt++
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt))
    }
  }
}

async function syncDirectoryBestEffort(dir: string): Promise<void> {
  const handle = await fs.open(dir, 'r').catch(() => null)
  if (!handle) return
  await handle.sync().catch(() => {})
  await handle.close().catch(() => {})
}

export async function writeManagedPointerAtomic(installRoot: string, pointer: ManagedInstallPointer): Promise<void> {
  await fs.mkdir(installRoot, { recursive: true })
  const pointerPath = path.join(installRoot, 'current.json')
  const tempPath = path.join(installRoot, `.current.json.${process.pid}.${randomUUID()}.tmp`)
  const handle = await fs.open(tempPath, 'wx', 0o600)
  try {
    await handle.writeFile(JSON.stringify(pointer, null, 2) + '\n', 'utf-8')
    await handle.sync().catch(() => {})
  } finally {
    await handle.close()
  }
  try {
    await renameWithRetry(tempPath, pointerPath)
    await syncDirectoryBestEffort(installRoot)
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => {})
    throw error
  }
}

export async function removeManagedPointer(installRoot: string): Promise<void> {
  const pointerPath = path.join(installRoot, 'current.json')
  await fs.rm(pointerPath, { force: true })
}

export function shouldUseManagedEntry(options: {
  bundledVersion: string
  pointer: ManagedInstallPointer
  platform: string
  arch: string
}): boolean {
  const { bundledVersion, pointer, platform, arch } = options
  const current = pointer.current
  if (current.platform !== platform || current.arch !== arch) return false

  if (pointer.pinned) {
    // Explicit version pin stays active while the underlying global package
    // has not been upgraded past the bundled version recorded at write time.
    if (pointer.bundledVersionAtWrite && isValidSemver(bundledVersion)) {
      if (compareSemver(bundledVersion, pointer.bundledVersionAtWrite) > 0) {
        return compareSemver(current.version, bundledVersion) > 0
      }
    }
    return true
  }

  if (!isValidSemver(bundledVersion)) return true
  return compareSemver(current.version, bundledVersion) > 0
}

/** Build the ordered launch chain: primary candidate followed by automatic
 *  fallback candidates ending with the globally bundled entrypoint. */
export function selectLaunchCandidates(options: {
  bundledVersion: string
  bundledEntryPath: string
  installRoot: string
  pointer: ManagedInstallPointer | null
  platform?: string
  arch?: string
  existsSync?: (p: string) => boolean
}): LaunchCandidate[] {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const exists = options.existsSync ?? fsSync.existsSync
  const bundledCandidate: LaunchCandidate = {
    mode: 'bundled',
    version: options.bundledVersion,
    entryPath: options.bundledEntryPath,
    reason: 'bundled',
  }

  const pointer = options.pointer
  if (!pointer) return [bundledCandidate]
  if (!shouldUseManagedEntry({ bundledVersion: options.bundledVersion, pointer, platform, arch })) {
    return [bundledCandidate]
  }

  const candidates: LaunchCandidate[] = []
  const seenPaths = new Set<string>()

  const currentEntry = resolveSlotEntryPath(options.installRoot, pointer.current)
  if (currentEntry && exists(currentEntry)) {
    candidates.push({
      mode: 'managed',
      version: pointer.current.version,
      entryPath: currentEntry,
      slot: pointer.current.slot,
      reason: 'managed-current',
    })
    seenPaths.add(currentEntry)
  }

  const prev = pointer.previous
  if (prev && prev.platform === platform && prev.arch === arch) {
    const prevEntry = resolveSlotEntryPath(options.installRoot, prev)
    const prevAcceptable =
      pointer.pinned ||
      !isValidSemver(options.bundledVersion) ||
      compareSemver(prev.version, options.bundledVersion) > 0
    if (prevEntry && prevAcceptable && !seenPaths.has(prevEntry) && exists(prevEntry)) {
      candidates.push({
        mode: 'managed',
        version: prev.version,
        entryPath: prevEntry,
        slot: prev.slot,
        reason: 'managed-previous',
      })
      seenPaths.add(prevEntry)
    }
  }

  candidates.push(bundledCandidate)
  return candidates
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** Register an active-process lease for a running managed version slot so
 *  deferred GC never deletes files belonging to a live session. Best-effort:
 *  read-only filesystems never block CLI startup. */
export function acquireVersionLeaseSync(installRoot: string, slot: string, pid: number = process.pid): () => void {
  if (!isSafeSlotName(slot)) return () => {}
  const leaseDir = path.join(installRoot, 'leases', slot)
  const leasePath = path.join(leaseDir, `${pid}.lease`)
  try {
    fsSync.mkdirSync(leaseDir, { recursive: true })
    fsSync.writeFileSync(leasePath, JSON.stringify({ pid, startedAt: new Date().toISOString() }) + '\n', 'utf-8')
  } catch {
    return () => {}
  }

  let released = false
  return () => {
    if (released) return
    released = true
    try {
      fsSync.rmSync(leasePath, { force: true })
    } catch {
      // Ignore best-effort lease teardown failures on exit.
    }
  }
}

/** Check whether any live process holds a lease on `slot`, pruning stale
 *  lease files whose PIDs have already exited. */
export async function hasLiveLease(
  installRoot: string,
  slot: string,
  checkAlive: (pid: number) => boolean = isProcessAlive,
): Promise<boolean> {
  if (!isSafeSlotName(slot)) return false
  const leaseDir = path.join(installRoot, 'leases', slot)
  let names: string[]
  try {
    names = await fs.readdir(leaseDir)
  } catch {
    return false
  }

  let liveCount = 0
  for (const name of names) {
    if (!name.endsWith('.lease')) continue
    const leasePath = path.join(leaseDir, name)
    let pid: number | null = null
    try {
      const parsed = JSON.parse(await fs.readFile(leasePath, 'utf-8')) as { pid?: unknown }
      if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        pid = parsed.pid
      }
    } catch {
      const fromName = Number.parseInt(name.slice(0, -'.lease'.length), 10)
      if (Number.isInteger(fromName) && fromName > 0) pid = fromName
    }

    if (pid !== null && checkAlive(pid)) {
      liveCount++
    } else {
      await fs.rm(leasePath, { force: true }).catch(() => {})
    }
  }

  if (liveCount === 0) {
    // Non-recursive rmdir fails atomically with ENOTEMPTY if a concurrent
    // process wrote a new lease file after our readdir, preventing data loss.
    await fs.rmdir(leaseDir).catch(() => {})
  }
  return liveCount > 0
}

export interface PruneResult {
  removedSlots: string[]
  keptActiveSlots: string[]
  removedStagingDirs: string[]
}

/** Reclaim old version directories and abandoned staging directories without
 *  ever deleting `current`, `previous`, or any slot with a live process lease. */
export async function pruneUnusedVersions(
  installRoot: string,
  pointer: ManagedInstallPointer | null,
  options: {
    nowMs?: number
    checkAlive?: (pid: number) => boolean
  } = {},
): Promise<PruneResult> {
  const nowMs = options.nowMs ?? Date.now()
  const checkAlive = options.checkAlive ?? isProcessAlive
  const keep = new Set<string>()
  if (pointer?.current.slot) keep.add(pointer.current.slot)
  if (pointer?.previous?.slot) keep.add(pointer.previous.slot)

  const removedSlots: string[] = []
  const keptActiveSlots: string[] = []
  const removedStagingDirs: string[] = []

  const versionsDir = path.join(installRoot, 'versions')
  const versionEntries = await fs.readdir(versionsDir, { withFileTypes: true }).catch(() => [])
  for (const entry of versionEntries) {
    if (!entry.isDirectory()) continue
    const slot = entry.name
    if (keep.has(slot)) continue

    if (await hasLiveLease(installRoot, slot, checkAlive)) {
      keptActiveSlots.push(slot)
      continue
    }

    const slotPath = path.join(versionsDir, slot)
    try {
      await fs.rm(slotPath, { recursive: true, force: true })
      removedSlots.push(slot)
    } catch {
      // On Windows an unleased handle may still hold a native addon open; skip
      // safely and let a subsequent update reclaim it once the process exits.
      keptActiveSlots.push(slot)
    }
  }

  const stagingDir = path.join(installRoot, 'staging')
  const stagingEntries = await fs.readdir(stagingDir, { withFileTypes: true }).catch(() => [])
  for (const entry of stagingEntries) {
    const entryPath = path.join(stagingDir, entry.name)
    const pidMatch = /-p(\d+)-[0-9a-f]{8}$/.exec(entry.name)
    if (pidMatch) {
      const ownerPid = Number.parseInt(pidMatch[1]!, 10)
      if (checkAlive(ownerPid)) continue
    } else {
      const stat = await fs.stat(entryPath).catch(() => null)
      if (stat && nowMs - stat.mtimeMs < STALE_STAGING_MS) continue
    }
    try {
      await fs.rm(entryPath, { recursive: true, force: true })
      removedStagingDirs.push(entry.name)
    } catch {
      // Ignore transient cleanup failures.
    }
  }

  return { removedSlots, keptActiveSlots, removedStagingDirs }
}
