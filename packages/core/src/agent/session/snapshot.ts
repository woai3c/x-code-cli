// @x-code-cli/core — File-history snapshot store (content-addressed)
//
// Backs the `/rewind` command. Each user-message turn produces a checkpoint
// that captures the current state of every file in `state.filesModified`.
// Content is deduplicated by sha256 blob — repeated files across checkpoints
// occupy disk once. Per session, layout under
// ~/.x-code/projects/<project-key>/file-history/<sid>/:
//
//   blobs/<sha256>           — content-addressed file contents (shared)
//   checkpoints/<id>.json    — manifest mapping abs path -> blob hash | absent | skip
//
// Why content-addressed (vs per-checkpoint copies): in a typical agent run
// most files are unchanged between adjacent user messages — the model edits
// 1-3 files per turn while `filesModified` may have 30+ accumulated. With
// dedup the marginal cost of a new checkpoint is just the bytes of the
// files that actually changed, not the whole tracked set.
//
// Why no shadow-git (per the design discussion): file-copy keeps this
// working in non-git projects, sidesteps .gitignore conflicts, and avoids
// any chance of touching the user's real .git index.
import { diffLines } from 'diff'

import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { atomicWriteFile } from '../../utils/atomic-file.js'
import { fileExists, generateTimestampId } from '../../utils/index.js'
import { projectStorageDir } from '../../utils/project-storage.js'
import type { LoopState } from '../loop-state.js'

const FILE_HISTORY_SUBDIR = 'file-history'
const BLOBS_SUBDIR = 'blobs'
const CHECKPOINTS_SUBDIR = 'checkpoints'
const ORIGINS_FILENAME = 'origins.json'

/** Files larger than this are recorded with `skip: true` in the manifest
 *  and left untouched on restore. Keeps a stray build artifact (megabytes
 *  to gigabytes) from blowing up the blob store; agent-tracked source
 *  files are essentially never this large. */
const MAX_FILE_BYTES = 10 * 1024 * 1024

/** Ring-buffer cap. Older checkpoints are evicted; orphaned blobs are GC'd
 *  on the next restore or eviction. 100 matches Claude Code's bound. */
const MAX_CHECKPOINTS = 100
const SNAPSHOT_CONCURRENCY = 8

const checkpointMutationQueues = new WeakMap<LoopState, Promise<unknown>>()

function serializeCheckpointMutation<T>(state: LoopState, mutation: () => Promise<T>): Promise<T> {
  const previous = checkpointMutationQueues.get(state) ?? Promise.resolve()
  const current = previous.catch(() => undefined).then(mutation)
  checkpointMutationQueues.set(state, current)
  return current.finally(() => {
    if (checkpointMutationQueues.get(state) === current) checkpointMutationQueues.delete(state)
  })
}

/** Public, in-memory representation of a checkpoint. Mirrored to jsonl as
 *  a `meta:checkpoint` line so /rewind survives /resume. */
export interface CheckpointEntry {
  ckptId: string
  /** `state.messages.length` immediately AFTER the user message was pushed.
   *  Rewind truncates messages to `messageCount - 1` (drops that user msg
   *  + everything after). Not stable across compaction — the in-memory
   *  list is cleared by markBoundaryAndReflush. */
  messageCount: number
  ts: string
  /** First ~200 chars of the user message that triggered this checkpoint —
   *  drives the picker's preview. */
  userPrompt: string
}

interface ManifestFileEntry {
  /** sha256 hex of the file content at snapshot time. Points to blobs/<hash>. */
  hash?: string
  /** File did not exist (or wasn't a regular file) at snapshot time. On
   *  restore: unlink if currently present. */
  absent?: boolean
  /** File was too large or unreadable at snapshot time. On restore: leave
   *  the live file alone — we couldn't capture it, so we can't undo it. */
  skip?: boolean
}

interface Manifest {
  ckptId: string
  ts: string
  messageCount: number
  userPrompt: string
  /** Keys are absolute paths (whatever `state.filesModified` stores). */
  files: Record<string, ManifestFileEntry>
}

interface OriginManifest {
  version: 1
  /** State immediately before the agent first mutated each path. A path is
   *  captured once per session, before the write reaches the filesystem. */
  files: Record<string, ManifestFileEntry>
}

function historyDir(sessionId: string, cwd: string): string {
  return path.join(projectStorageDir(cwd), FILE_HISTORY_SUBDIR, sessionId)
}

function blobsDir(sessionId: string, cwd: string): string {
  return path.join(historyDir(sessionId, cwd), BLOBS_SUBDIR)
}

function checkpointsDir(sessionId: string, cwd: string): string {
  return path.join(historyDir(sessionId, cwd), CHECKPOINTS_SUBDIR)
}

function originsPath(sessionId: string, cwd: string): string {
  return path.join(historyDir(sessionId, cwd), ORIGINS_FILENAME)
}

function manifestPath(sessionId: string, ckptId: string, cwd: string): string {
  return path.join(checkpointsDir(sessionId, cwd), `${ckptId}.json`)
}

function blobPath(sessionId: string, hash: string, cwd: string): string {
  return path.join(blobsDir(sessionId, cwd), hash)
}

/** Distinguish "file truly doesn't exist" from "couldn't stat for any other
 *  reason (EACCES, EPERM, EBUSY...)". Mislabeling a permission-protected file
 *  as ENOENT would mark it `absent` and silently try to unlink it on restore —
 *  worse than leaving it alone. */
type StatOutcome = { kind: 'ok'; stat: Stats } | { kind: 'absent' } | { kind: 'unreadable' }
async function statSafe(p: string): Promise<StatOutcome> {
  try {
    return { kind: 'ok', stat: await fs.stat(p) }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'absent' }
    return { kind: 'unreadable' }
  }
}

async function writeBlobIfMissing(sessionId: string, hash: string, content: Buffer, cwd: string): Promise<void> {
  const p = blobPath(sessionId, hash, cwd)
  if (await fileExists(p)) return
  await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 })
  await fs.writeFile(p, content)
}

function isManifestFileEntry(value: unknown): value is ManifestFileEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const entry = value as Record<string, unknown>
  const flags = [typeof entry.hash === 'string', entry.absent === true, entry.skip === true].filter(Boolean).length
  return flags === 1
}

async function readOrigins(sessionId: string, cwd: string): Promise<OriginManifest> {
  let raw: string
  try {
    raw = await fs.readFile(originsPath(sessionId, cwd), 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, files: {} }
    throw err
  }

  const parsed = JSON.parse(raw) as Partial<OriginManifest>
  if (parsed.version !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) {
    throw new Error('Invalid checkpoint origin manifest')
  }
  for (const entry of Object.values(parsed.files)) {
    if (!isManifestFileEntry(entry)) throw new Error('Invalid checkpoint origin entry')
  }
  return parsed as OriginManifest
}

async function writeOrigins(sessionId: string, origins: OriginManifest, cwd: string): Promise<void> {
  await atomicWriteFile(originsPath(sessionId, cwd), JSON.stringify(origins, null, 2))
}

/** Capture a path immediately before its first agent mutation in this
 *  session. Checkpoint manifests only contain files known at checkpoint
 *  creation time, so this origin record disambiguates a pre-existing file
 *  from a file genuinely created after an older checkpoint.
 *
 *  The write is durable before the caller mutates the file. A corrupt origin
 *  store throws and blocks the mutation rather than silently losing rewind
 *  provenance. Paths already tracked by the session need no origin lookup. */
export async function captureFileBeforeMutation(
  state: LoopState,
  filePath: string,
  cwd: string = state.projectCwd,
  signal?: AbortSignal,
): Promise<void> {
  const targetState = state.rewindTargetState ?? state
  const absPath = path.resolve(cwd, filePath)
  if (targetState.checkpoints.length === 0 || targetState.filesModified.has(absPath)) return
  signal?.throwIfAborted()

  await serializeCheckpointMutation(targetState, async () => {
    if (targetState.checkpoints.length === 0 || targetState.filesModified.has(absPath)) return
    signal?.throwIfAborted()

    const origins = await readOrigins(targetState.sessionId, cwd)
    if (origins.files[absPath]) return

    const outcome = await statSafe(absPath)
    signal?.throwIfAborted()
    let entry: ManifestFileEntry
    if (outcome.kind === 'absent') {
      entry = { absent: true }
    } else if (outcome.kind === 'unreadable' || !outcome.stat.isFile() || outcome.stat.size > MAX_FILE_BYTES) {
      entry = { skip: true }
    } else {
      try {
        const content = signal ? await fs.readFile(absPath, { signal }) : await fs.readFile(absPath)
        signal?.throwIfAborted()
        const hash = createHash('sha256').update(content).digest('hex')
        await writeBlobIfMissing(targetState.sessionId, hash, content, cwd)
        entry = { hash }
      } catch (err) {
        if (signal?.aborted) throw err
        entry = { skip: true }
      }
    }

    origins.files[absPath] = entry
    await writeOrigins(targetState.sessionId, origins, cwd)
  })
}

/** Capture the current on-disk state of every file in `state.filesModified`
 *  into a new content-addressed checkpoint and append the entry to
 *  `state.checkpoints`. Returns the entry on success, null on FS failure
 *  (in which case rewind to this point would be unsafe — caller should
 *  treat the snapshot as unavailable, NOT silently skip it).
 *
 *  Snapshotting is best-effort per-file: a read failure on one path marks
 *  it `skip` and continues, so a transient EACCES on a single file doesn't
 *  doom the whole checkpoint. */
export async function createCheckpoint(
  state: LoopState,
  userPromptPreview: string,
  cwd: string = state.projectCwd,
  signal?: AbortSignal,
): Promise<CheckpointEntry | null> {
  return serializeCheckpointMutation(state, () => createCheckpointUnlocked(state, userPromptPreview, cwd, signal))
}

async function createCheckpointUnlocked(
  state: LoopState,
  userPromptPreview: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<CheckpointEntry | null> {
  if (signal?.aborted) return null
  // Consecutive snapshots can finish within one millisecond. Advance the local
  // timestamp until its canonical filename is unique without blocking the UI.
  const existingIds = new Set(state.checkpoints.map((checkpoint) => checkpoint.ckptId))
  let checkpointDate = new Date()
  let ckptId = generateTimestampId(checkpointDate)
  while (existingIds.has(ckptId)) {
    checkpointDate = new Date(checkpointDate.getTime() + 1)
    ckptId = generateTimestampId(checkpointDate)
  }
  const messageCount = state.messages.length
  const files: Record<string, ManifestFileEntry> = {}

  for (const cachedPath of state.checkpointFileCache.keys()) {
    if (!state.filesModified.has(cachedPath)) state.checkpointFileCache.delete(cachedPath)
  }

  const paths = [...state.filesModified]
  let cursor = 0
  const worker = async () => {
    while (!signal?.aborted) {
      const absPath = paths[cursor++]
      if (absPath === undefined) return
      const outcome = await statSafe(absPath)
      if (signal?.aborted) return
      if (outcome.kind === 'absent') {
        state.checkpointFileCache.delete(absPath)
        files[absPath] = { absent: true }
        continue
      }
      if (outcome.kind === 'unreadable') {
        // Couldn't stat for reasons OTHER than "file doesn't exist" — most
        // likely a permission issue. Mark skip so restore won't try to delete
        // a file the user (or another process) actively cares about.
        state.checkpointFileCache.delete(absPath)
        files[absPath] = { skip: true }
        continue
      }
      const stat = outcome.stat
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
        // Symlinks / dirs / oversized blobs — record as skip so restore knows
        // to leave them alone (vs misclassifying as absent and deleting).
        state.checkpointFileCache.delete(absPath)
        files[absPath] = { skip: true }
        continue
      }

      const cached = state.checkpointFileCache.get(absPath)
      if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
        files[absPath] = { hash: cached.hash }
        continue
      }

      try {
        const buf = signal ? await fs.readFile(absPath, { signal }) : await fs.readFile(absPath)
        const hash = createHash('sha256').update(buf).digest('hex')
        await writeBlobIfMissing(state.sessionId, hash, buf, cwd)
        state.checkpointFileCache.set(absPath, { size: stat.size, mtimeMs: stat.mtimeMs, hash })
        files[absPath] = { hash }
      } catch {
        if (signal?.aborted) return
        state.checkpointFileCache.delete(absPath)
        files[absPath] = { skip: true }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SNAPSHOT_CONCURRENCY, paths.length) }, () => worker()))
  if (signal?.aborted) return null

  try {
    await fs.mkdir(checkpointsDir(state.sessionId, cwd), { recursive: true, mode: 0o700 })
  } catch {
    return null
  }

  let manifest: Manifest
  while (true) {
    manifest = {
      ckptId,
      ts: checkpointDate.toISOString(),
      messageCount,
      userPrompt: userPromptPreview.slice(0, 200),
      files,
    }
    try {
      await fs.writeFile(manifestPath(state.sessionId, ckptId, cwd), JSON.stringify(manifest, null, 2), {
        encoding: 'utf-8',
        flag: 'wx',
      })
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null
      existingIds.add(ckptId)
      do {
        checkpointDate = new Date(checkpointDate.getTime() + 1)
        ckptId = generateTimestampId(checkpointDate)
      } while (existingIds.has(ckptId))
    }
  }

  const entry: CheckpointEntry = {
    ckptId,
    messageCount,
    ts: manifest.ts,
    userPrompt: manifest.userPrompt,
  }
  state.checkpoints.push(entry)

  // Ring-buffer eviction. Drop oldest manifests; defer blob GC to the
  // amortized sweep below so we don't re-read remaining manifests on every
  // eviction.
  let evicted = false
  while (state.checkpoints.length > MAX_CHECKPOINTS) {
    const dropped = state.checkpoints.shift()
    if (!dropped) break
    void fs.unlink(manifestPath(state.sessionId, dropped.ckptId, cwd)).catch(() => undefined)
    evicted = true
  }
  if (evicted) {
    // Awaited (not fire-and-forget) so tests see deterministic blob counts
    // and so a subsequent eviction can't race a still-running sweep into
    // double-deleting a blob the new manifest references. GC is O(remaining
    // checkpoints * files per manifest) — a few hundred reads at most,
    // amortized over hundreds of normal checkpoints between evictions.
    await garbageCollectBlobs(state, cwd).catch(() => undefined)
  }

  return entry
}

/** Restore the working tree to the state captured at `ckptId`. Algorithm,
 *  applied to the union of (current `filesModified`, manifest keys):
 *    - in manifest with `hash` → write blob content back
 *    - in manifest with `absent` → unlink (if present)
 *    - in manifest with `skip`   → leave alone (couldn't capture)
 *    - NOT in manifest           → consult the first-mutation origin sidecar
 *      (`hash` restores a pre-existing file; `absent` deletes a new file)
 *    - missing from both stores  → leave alone (legacy/unknown provenance)
 *  Files outside this union are untouched — we only undo what the agent
 *  has historically touched.
 *
 *  After a successful restore:
 *    - `state.filesModified` is rebuilt from the manifest's keys (so the
 *      agent's notion of "touched files" matches the restored point).
 *    - Checkpoints after the target are dropped from `state.checkpoints`
 *      and their manifests deleted; orphaned blobs get GC'd.
 *
 *  Caller (use-agent) is responsible for truncating `state.messages` to
 *  `entry.messageCount - 1` and rewriting the session jsonl — restore
 *  here only touches the working tree + checkpoint bookkeeping. */
export async function restoreCheckpoint(
  state: LoopState,
  ckptId: string,
  cwd: string = state.projectCwd,
): Promise<boolean> {
  return serializeCheckpointMutation(state, () => restoreCheckpointUnlocked(state, ckptId, cwd))
}

async function restoreCheckpointUnlocked(state: LoopState, ckptId: string, cwd: string): Promise<boolean> {
  let raw: string
  try {
    raw = await fs.readFile(manifestPath(state.sessionId, ckptId, cwd), 'utf-8')
  } catch {
    return false
  }
  let manifest: Manifest
  try {
    manifest = JSON.parse(raw) as Manifest
  } catch {
    return false
  }

  let origins: OriginManifest
  try {
    origins = await readOrigins(state.sessionId, cwd)
  } catch {
    return false
  }

  const allFiles = new Set<string>([...state.filesModified, ...Object.keys(manifest.files)])
  for (const absPath of allFiles) {
    const entry = manifest.files[absPath] ?? origins.files[absPath]
    if (!entry) {
      // Old sessions have no origin sidecar, so a missing entry is
      // ambiguous. Preserve the live file: failing to remove a legacy-created
      // file is safer than deleting a pre-existing user file.
      continue
    }
    if (entry.skip) continue
    if (entry.absent) {
      await fs.unlink(absPath).catch(() => undefined)
      continue
    }
    if (entry.hash) {
      try {
        const buf = await fs.readFile(blobPath(state.sessionId, entry.hash, cwd))
        await fs.mkdir(path.dirname(absPath), { recursive: true })
        await fs.writeFile(absPath, buf)
      } catch {
        // Missing blob → can't restore this file. Don't fail the whole
        // rewind: a single bad file is better than leaving the rest in a
        // half-restored state.
      }
    }
  }

  // Rewinding to before a path's first mutation starts a new branch. Drop
  // that future origin so a later manual/user-created file at the same path
  // is captured from its new real state rather than inheriting stale
  // `absent`/hash provenance from the abandoned branch.
  let originsChanged = false
  for (const absPath of Object.keys(origins.files)) {
    if (!manifest.files[absPath]) {
      delete origins.files[absPath]
      originsChanged = true
    }
  }
  if (originsChanged) {
    try {
      await writeOrigins(state.sessionId, origins, cwd)
    } catch {
      return false
    }
  }

  // Rebuild filesModified from the manifest so subsequent checkpoints cover
  // the right set. Includes absent/skip entries: those files have been
  // touched by the agent historically and should remain in scope.
  state.filesModified.clear()
  for (const absPath of Object.keys(manifest.files)) {
    state.filesModified.add(absPath)
  }
  state.checkpointFileCache.clear()

  // Drop checkpoints AFTER the restored one (keep the target — the user is
  // now "at" that point and can re-rewind to it).
  const cutoffIndex = state.checkpoints.findIndex((c) => c.ckptId === ckptId)
  if (cutoffIndex >= 0) {
    const dropped = state.checkpoints.splice(cutoffIndex + 1)
    await Promise.all(
      dropped.map((entry) => fs.unlink(manifestPath(state.sessionId, entry.ckptId, cwd)).catch(() => undefined)),
    )
  }
  await garbageCollectBlobs(state, cwd).catch(() => undefined)
  return true
}

export interface DiffStats {
  filesChanged: string[]
  insertions: number
  deletions: number
}

async function readFileUtf8OrNull(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, 'utf-8')
  } catch {
    return null
  }
}

/** Compute how many files/lines would change if the working tree were
 *  restored to the given checkpoint. Returns null when the manifest cannot
 *  be read (evicted or corrupt). Uses the same `filesModified ∪ manifest`
 *  union as restoreCheckpoint so the preview exactly matches what a real
 *  rewind would touch. */
export async function getDiffStatsForCheckpoint(
  state: LoopState,
  ckptId: string,
  cwd: string = state.projectCwd,
): Promise<DiffStats | null> {
  let raw: string
  try {
    raw = await fs.readFile(manifestPath(state.sessionId, ckptId, cwd), 'utf-8')
  } catch {
    return null
  }
  let manifest: Manifest
  try {
    manifest = JSON.parse(raw) as Manifest
  } catch {
    return null
  }

  let origins: OriginManifest
  try {
    origins = await readOrigins(state.sessionId, cwd)
  } catch {
    return null
  }

  const filesChanged: string[] = []
  let insertions = 0
  let deletions = 0

  // Mirror restoreCheckpoint's file union: manifest keys (files tracked at
  // checkpoint time) + state.filesModified (files the agent has touched since
  // session start, including those created AFTER this checkpoint).
  const allFiles = new Set<string>([...state.filesModified, ...Object.keys(manifest.files)])
  for (const absPath of allFiles) {
    try {
      const entry = manifest.files[absPath] ?? origins.files[absPath]

      if (entry?.skip) continue

      const currentContent = await readFileUtf8OrNull(absPath)

      if (!entry) {
        // Unknown legacy provenance — restore leaves the file untouched.
        continue
      }

      if (entry.absent) {
        // File did not exist at checkpoint time — rewind would delete it.
        if (currentContent !== null) {
          const lineCount = currentContent.split('\n').length
          filesChanged.push(absPath)
          deletions += lineCount
        }
        continue
      }

      if (entry.hash) {
        const blobContent = await readFileUtf8OrNull(blobPath(state.sessionId, entry.hash, cwd))
        if (blobContent === null) continue

        if (currentContent === null) {
          // File was deleted after checkpoint — rewind would recreate it.
          const lineCount = blobContent.split('\n').length
          filesChanged.push(absPath)
          insertions += lineCount
          continue
        }

        if (currentContent === blobContent) continue

        const changes = diffLines(blobContent, currentContent)
        let fileInsertions = 0
        let fileDeletions = 0
        for (const change of changes) {
          if (change.added) fileDeletions += change.count ?? 0
          if (change.removed) fileInsertions += change.count ?? 0
        }
        if (fileInsertions > 0 || fileDeletions > 0) {
          filesChanged.push(absPath)
          insertions += fileInsertions
          deletions += fileDeletions
        }
      }
    } catch {
      // Single file failure — skip, don't doom the whole stats computation.
    }
  }

  return { filesChanged, insertions, deletions }
}

/** Sweep blobs/ and unlink any blob not referenced by a remaining manifest.
 *  Cheap: O(remaining checkpoints * files per manifest) reads + one readdir.
 *  Runs after eviction and after restore — the only paths that orphan blobs. */
async function garbageCollectBlobs(state: LoopState, cwd: string): Promise<void> {
  const referenced = new Set<string>()
  for (const ckpt of state.checkpoints) {
    try {
      const raw = await fs.readFile(manifestPath(state.sessionId, ckpt.ckptId, cwd), 'utf-8')
      const m = JSON.parse(raw) as Manifest
      for (const entry of Object.values(m.files)) {
        if (entry.hash) referenced.add(entry.hash)
      }
    } catch {
      // Manifest gone or unreadable — skip; its blobs become candidates for
      // collection along with the rest.
    }
  }
  try {
    const origins = await readOrigins(state.sessionId, cwd)
    for (const entry of Object.values(origins.files)) {
      if (entry.hash) referenced.add(entry.hash)
    }
  } catch {
    // A corrupt/unreadable origin store may still reference blobs. Fail
    // closed and keep every blob rather than deleting the only rewind copy.
    return
  }
  let names: string[]
  try {
    names = await fs.readdir(blobsDir(state.sessionId, cwd))
  } catch {
    return
  }
  for (const name of names) {
    if (!referenced.has(name)) {
      await fs.unlink(blobPath(state.sessionId, name, cwd)).catch(() => undefined)
    }
  }
}
