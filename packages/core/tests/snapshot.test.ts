// Tests for the /rewind feature: content-addressed snapshot store +
// session-jsonl persistence + hydrate path.
//
// What we care about (and what would actually break for users):
//
//   1. Roundtrip: createCheckpoint → mutate → restore. The file content the
//      user sees afterward IS the pre-mutation content. This is the whole
//      point — if it doesn't hold, rewind is broken.
//   2. Dedup: identical content across two checkpoints occupies one blob on
//      disk. Without this, a 100-checkpoint cap could blow up to gigabytes.
//   3. After-checkpoint deletion: a file the agent CREATED after the
//      checkpoint must be unlinked on rewind. Otherwise "go back to before
//      I asked you to make X" leaves X on disk.
//   4. Absent / skip: files marked absent are re-deleted; files marked skip
//      (oversize, unreadable) are left alone. The skip semantics are the
//      safety valve — never silently delete a file we couldn't capture.
//   5. Persistence: appendCheckpoint → loadSession → hydrateLoopState gives
//      back the same checkpoint list. Without this, /rewind silently breaks
//      across /resume.
//   6. Compact-boundary semantics: pre-boundary checkpoints disappear on
//      load (their messageCount anchors are invalid after compaction).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import fs from 'node:fs/promises'
import { mkdir, open, readFile, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createLoopState } from '../src/agent/loop-state.js'
import {
  appendCheckpoint,
  appendHeader,
  flushPendingMessages,
  getSessionFilePath,
  hydrateLoopState,
  loadSession,
  markBoundaryAndReflush,
} from '../src/agent/session/session-store.js'
import {
  captureFileBeforeMutation,
  createCheckpoint,
  getDiffStatsForCheckpoint,
  restoreCheckpoint,
} from '../src/agent/session/snapshot.js'
import { projectStorageDir } from '../src/utils/project-storage.js'

// ── Setup ───────────────────────────────────────────────────────────────

let tempDir: string
let tempHome: string
let originalCwd: string
let originalXcodeHome: string | undefined

beforeEach(() => {
  // Isolate both cwd and X_CODE_HOME so session + file-history writes never
  // touch the repo or the developer's real ~/.x-code/projects/.
  tempDir = mkdtempSync(path.join(tmpdir(), 'xc-snapshot-'))
  tempHome = mkdtempSync(path.join(tmpdir(), 'xc-snapshot-home-'))
  originalCwd = process.cwd()
  originalXcodeHome = process.env.X_CODE_HOME
  process.env.X_CODE_HOME = tempHome
  process.chdir(tempDir)
})

afterEach(() => {
  process.chdir(originalCwd)
  if (originalXcodeHome === undefined) delete process.env.X_CODE_HOME
  else process.env.X_CODE_HOME = originalXcodeHome
  rmSync(tempDir, { recursive: true, force: true })
  rmSync(tempHome, { recursive: true, force: true })
})

// ── Helpers ─────────────────────────────────────────────────────────────

async function writeWorkfile(rel: string, content: string): Promise<string> {
  const abs = path.join(tempDir, rel)
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content, 'utf-8')
  return abs
}

function historySubdir(sid: string, sub: 'blobs' | 'checkpoints'): string {
  return path.join(projectStorageDir(tempDir), 'file-history', sid, sub)
}

async function lsHistory(sid: string, sub: 'blobs' | 'checkpoints'): Promise<string[]> {
  try {
    const { readdir } = await import('node:fs/promises')
    return (await readdir(historySubdir(sid, sub))).sort()
  } catch {
    return []
  }
}

// ── Snapshot core ───────────────────────────────────────────────────────

describe('snapshot: roundtrip', () => {
  it('restores file content captured at the checkpoint', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('src/a.ts', 'original')
    state.filesModified.add(file)

    const ckpt = await createCheckpoint(state, 'first prompt', tempDir)
    expect(ckpt).not.toBeNull()

    await writeFile(file, 'modified')
    const ok = await restoreCheckpoint(state, ckpt!.ckptId, tempDir)
    expect(ok).toBe(true)
    expect(await readFile(file, 'utf-8')).toBe('original')
  })

  it('uses state.projectCwd when the ambient process cwd differs', async () => {
    const projectDir = path.join(tempDir, 'project')
    const file = path.join(projectDir, 'src', 'a.ts')
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, 'original', 'utf-8')
    const state = createLoopState('default', { projectCwd: projectDir })
    state.filesModified.add(file)

    const checkpoint = await createCheckpoint(state, 'project checkpoint')
    expect(checkpoint).not.toBeNull()
    expect(process.cwd()).not.toBe(projectDir)
    await expect(
      readFile(
        path.join(
          projectStorageDir(projectDir),
          'file-history',
          state.sessionId,
          'checkpoints',
          `${checkpoint!.ckptId}.json`,
        ),
        'utf-8',
      ),
    ).resolves.toContain(checkpoint!.ckptId)

    await writeFile(file, 'modified', 'utf-8')
    await expect(getDiffStatsForCheckpoint(state, checkpoint!.ckptId)).resolves.toMatchObject({ filesChanged: [file] })
    await expect(restoreCheckpoint(state, checkpoint!.ckptId)).resolves.toBe(true)
    await expect(readFile(file, 'utf-8')).resolves.toBe('original')
  })

  it('returns false for an unknown checkpoint id', async () => {
    const state = createLoopState()
    expect(await restoreCheckpoint(state, 'does-not-exist', tempDir)).toBe(false)
  })

  it('records the entry on state.checkpoints with the correct messageCount', async () => {
    const state = createLoopState()
    // Simulate the agentLoop call site: messages.push then createCheckpoint.
    state.messages.push({ role: 'user', content: 'hello' })
    const ckpt = await createCheckpoint(state, 'hello', tempDir)
    expect(ckpt).not.toBeNull()
    expect(ckpt!.messageCount).toBe(1)
    expect(state.checkpoints).toHaveLength(1)
    expect(state.checkpoints[0]!.ckptId).toBe(ckpt!.ckptId)
  })

  it('serializes concurrent checkpoints while keeping canonical ids unique', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T12:00:00.123Z'))
    try {
      const state = createLoopState()
      const file = await writeWorkfile('a.ts', 'content')
      state.filesModified.add(file)

      const checkpoints = await Promise.all([
        createCheckpoint(state, 'm1', tempDir),
        createCheckpoint(state, 'm2', tempDir),
        createCheckpoint(state, 'm3', tempDir),
      ])

      const ids = checkpoints.map((checkpoint) => checkpoint!.ckptId)
      expect(new Set(ids).size).toBe(3)
      expect(ids.every((id) => /^\d{8}-\d{6}-\d{3}$/.test(id))).toBe(true)
      expect(state.checkpoints.map((checkpoint) => checkpoint.ckptId)).toEqual(ids)
      expect(await lsHistory(state.sessionId, 'checkpoints')).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses exclusive manifest creation across independent states', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-31T12:00:00.123Z'))
    try {
      const firstState = createLoopState()
      const secondState = createLoopState()
      secondState.sessionId = firstState.sessionId
      const file = await writeWorkfile('shared.ts', 'content')
      firstState.filesModified.add(file)
      secondState.filesModified.add(file)

      const [first, second] = await Promise.all([
        createCheckpoint(firstState, 'first', tempDir),
        createCheckpoint(secondState, 'second', tempDir),
      ])

      expect(first).not.toBeNull()
      expect(second).not.toBeNull()
      expect(first!.ckptId).not.toBe(second!.ckptId)
      expect(await lsHistory(firstState.sessionId, 'checkpoints')).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('snapshot: content-addressed dedup', () => {
  it('reuses a single blob across two checkpoints when content is unchanged', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('a.ts', 'shared content')
    state.filesModified.add(file)

    await createCheckpoint(state, 'm1', tempDir)
    await createCheckpoint(state, 'm2', tempDir)

    expect(await lsHistory(state.sessionId, 'blobs')).toHaveLength(1)
  })

  it('writes a fresh blob when content changes', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('a.ts', 'v1')
    state.filesModified.add(file)

    await createCheckpoint(state, 'm1', tempDir)
    await writeFile(file, 'v2')
    await createCheckpoint(state, 'm2', tempDir)

    expect(await lsHistory(state.sessionId, 'blobs')).toHaveLength(2)
  })

  it('does not read unchanged file contents again', async () => {
    const state = createLoopState()
    const first = await writeWorkfile('a.ts', 'first')
    const second = await writeWorkfile('b.ts', 'before')
    state.filesModified.add(first)
    state.filesModified.add(second)
    const readSpy = vi.spyOn(fs, 'readFile')

    await createCheckpoint(state, 'm1', tempDir)
    const readsAfterFirstCheckpoint = readSpy.mock.calls.length
    await createCheckpoint(state, 'm2', tempDir)

    expect(readSpy.mock.calls).toHaveLength(readsAfterFirstCheckpoint)

    await writeFile(second, 'after!', 'utf-8')
    const future = new Date(Date.now() + 2_000)
    await utimes(second, future, future)
    await createCheckpoint(state, 'm3', tempDir)

    expect(readSpy.mock.calls).toHaveLength(readsAfterFirstCheckpoint + 1)
    readSpy.mockRestore()
  })

  it('stops before writing a checkpoint when already aborted', async () => {
    const state = createLoopState()
    const controller = new AbortController()
    controller.abort()

    expect(await createCheckpoint(state, 'cancelled', tempDir, controller.signal)).toBeNull()
    expect(state.checkpoints).toHaveLength(0)
  })
})

describe('snapshot: after-checkpoint deletion', () => {
  it('unlinks a file that was created after the checkpoint', async () => {
    const state = createLoopState()
    // ckpt 1 taken with empty filesModified — represents "the world before
    // any agent edits in this session".
    const ckpt1 = await createCheckpoint(state, 'm1', tempDir)
    expect(ckpt1).not.toBeNull()

    // The mutation pipeline records that this path was truly absent before
    // the first write, then tracks the successful creation.
    const newfile = path.join(tempDir, 'newfile.ts')
    await captureFileBeforeMutation(state, newfile, tempDir)
    await writeWorkfile('newfile.ts', 'created later')
    state.filesModified.add(newfile)

    const ok = await restoreCheckpoint(state, ckpt1!.ckptId, tempDir)
    expect(ok).toBe(true)
    expect(existsSync(newfile)).toBe(false)
  })

  it('preserves an unknown legacy file instead of guessing that it was newly created', async () => {
    const state = createLoopState()
    const ckpt = await createCheckpoint(state, 'legacy', tempDir)
    const file = await writeWorkfile('legacy.ts', 'unknown provenance')
    state.filesModified.add(file)

    expect(await restoreCheckpoint(state, ckpt!.ckptId, tempDir)).toBe(true)
    expect(await readFile(file, 'utf-8')).toBe('unknown provenance')
  })
})

describe('snapshot: first-mutation origins', () => {
  it('restores a pre-existing file first touched after an empty checkpoint', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('existing.ts', 'original')
    const ckpt = await createCheckpoint(state, 'edit existing', tempDir)

    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed')
    state.filesModified.add(file)

    expect(await restoreCheckpoint(state, ckpt!.ckptId, tempDir)).toBe(true)
    expect(await readFile(file, 'utf-8')).toBe('original')
  })

  it('restores the origin when rewinding across multiple earlier checkpoints', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('existing.ts', 'original')
    const first = await createCheckpoint(state, 'first', tempDir)
    await createCheckpoint(state, 'second', tempDir)

    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed')
    state.filesModified.add(file)

    expect(await restoreCheckpoint(state, first!.ckptId, tempDir)).toBe(true)
    expect(await readFile(file, 'utf-8')).toBe('original')
  })

  it('persists origins for multiple files first touched in different turns', async () => {
    const state = createLoopState()
    const firstFile = await writeWorkfile('first.txt', 'original first')
    const secondFile = await writeWorkfile('second.txt', 'original second')
    const ckpt = await createCheckpoint(state, 'first', tempDir)

    await captureFileBeforeMutation(state, firstFile, tempDir)
    await writeFile(firstFile, 'changed first')
    state.filesModified.add(firstFile)
    await captureFileBeforeMutation(state, secondFile, tempDir)
    await writeFile(secondFile, 'changed second')
    state.filesModified.add(secondFile)

    expect(await restoreCheckpoint(state, ckpt!.ckptId, tempDir)).toBe(true)
    expect(await readFile(firstFile, 'utf-8')).toBe('original first')
    expect(await readFile(secondFile, 'utf-8')).toBe('original second')
  })

  it('captures a path only once so later edits cannot overwrite its origin', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('existing.ts', 'original')
    const ckpt = await createCheckpoint(state, 'first', tempDir)

    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed once')
    state.filesModified.add(file)
    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed twice')

    expect(await restoreCheckpoint(state, ckpt!.ckptId, tempDir)).toBe(true)
    expect(await readFile(file, 'utf-8')).toBe('original')
  })

  it('uses origin semantics in the rewind diff preview', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('existing.ts', 'original\n')
    const ckpt = await createCheckpoint(state, 'edit existing', tempDir)

    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed\n')
    state.filesModified.add(file)

    const stats = await getDiffStatsForCheckpoint(state, ckpt!.ckptId, tempDir)
    expect(stats?.filesChanged).toEqual([file])
    expect(stats?.insertions).toBeGreaterThan(0)
    expect(stats?.deletions).toBeGreaterThan(0)
  })

  it('keeps origin blobs alive during garbage collection', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('existing.ts', 'original')
    const first = await createCheckpoint(state, 'first', tempDir)

    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed')
    state.filesModified.add(file)
    const second = await createCheckpoint(state, 'second', tempDir)
    expect(await lsHistory(state.sessionId, 'blobs')).toHaveLength(2)

    await restoreCheckpoint(state, second!.ckptId, tempDir)
    expect(await lsHistory(state.sessionId, 'blobs')).toHaveLength(2)
    await restoreCheckpoint(state, first!.ckptId, tempDir)
    expect(await readFile(file, 'utf-8')).toBe('original')
  })

  it('loads the origin sidecar after session state is recreated', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('existing.ts', 'original')
    const ckpt = await createCheckpoint(state, 'first', tempDir)
    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed')

    const resumed = createLoopState()
    resumed.sessionId = state.sessionId
    resumed.checkpoints = state.checkpoints.slice()
    resumed.filesModified.add(file)

    expect(await restoreCheckpoint(resumed, ckpt!.ckptId, tempDir)).toBe(true)
    expect(await readFile(file, 'utf-8')).toBe('original')
  })

  it('recaptures a path on a new branch after rewinding before its first touch', async () => {
    const state = createLoopState()
    const file = path.join(tempDir, 'branch.txt')
    const originalCheckpoint = await createCheckpoint(state, 'create file', tempDir)
    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'created by abandoned branch')
    state.filesModified.add(file)

    await restoreCheckpoint(state, originalCheckpoint!.ckptId, tempDir)
    expect(existsSync(file)).toBe(false)

    await writeFile(file, 'created manually')
    const branchCheckpoint = await createCheckpoint(state, 'edit manual file', tempDir)
    await captureFileBeforeMutation(state, file, tempDir)
    await writeFile(file, 'changed by new branch')
    state.filesModified.add(file)

    expect(await restoreCheckpoint(state, branchCheckpoint!.ckptId, tempDir)).toBe(true)
    expect(await readFile(file, 'utf-8')).toBe('created manually')
  })
})

describe('snapshot: absent handling', () => {
  it('recreates "absent at snapshot" by deleting the file on restore', async () => {
    const state = createLoopState()
    // Track a file that doesn't exist when the checkpoint is taken.
    const ghost = path.join(tempDir, 'ghost.ts')
    state.filesModified.add(ghost)

    const ckpt = await createCheckpoint(state, 'm1', tempDir)
    expect(ckpt).not.toBeNull()

    // Caller creates it later.
    await writeWorkfile('ghost.ts', 'now exists')
    expect(existsSync(ghost)).toBe(true)

    await restoreCheckpoint(state, ckpt!.ckptId, tempDir)
    // Manifest said absent → restore re-asserts absent → file unlinked.
    expect(existsSync(ghost)).toBe(false)
  })
})

describe('snapshot: oversize / skip', () => {
  it('does not blob oversized files, and leaves them alone on restore', async () => {
    const state = createLoopState()
    const big = path.join(tempDir, 'big.bin')
    // Sparse file slightly above the 10MB cap. truncate() is instant on most
    // FSes — we don't want to allocate 10MB in RAM just to test the boundary.
    const fh = await open(big, 'w')
    await fh.truncate(11 * 1024 * 1024)
    await fh.close()
    state.filesModified.add(big)

    const ckpt = await createCheckpoint(state, 'm1', tempDir)
    expect(ckpt).not.toBeNull()
    // Oversize → no blob written.
    expect(await lsHistory(state.sessionId, 'blobs')).toHaveLength(0)

    // Mutate AFTER the checkpoint, then restore.
    await writeFile(big, 'now small')
    const ok = await restoreCheckpoint(state, ckpt!.ckptId, tempDir)
    expect(ok).toBe(true)
    // Skip semantics: we couldn't capture it, so we won't undo it.
    expect(await readFile(big, 'utf-8')).toBe('now small')
  })
})

describe('snapshot: post-restore bookkeeping', () => {
  it('drops checkpoints after the restored one from state.checkpoints', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('a.ts', 'v1')
    state.filesModified.add(file)

    const c1 = await createCheckpoint(state, 'm1', tempDir)
    await writeFile(file, 'v2')
    await createCheckpoint(state, 'm2', tempDir)
    await writeFile(file, 'v3')
    await createCheckpoint(state, 'm3', tempDir)
    expect(state.checkpoints).toHaveLength(3)

    await restoreCheckpoint(state, c1!.ckptId, tempDir)
    expect(state.checkpoints).toHaveLength(1)
    expect(state.checkpoints[0]!.ckptId).toBe(c1!.ckptId)
    // Manifests on disk should also have been trimmed.
    expect(await lsHistory(state.sessionId, 'checkpoints')).toHaveLength(1)
  })

  it('garbage-collects blobs no longer referenced by any remaining manifest', async () => {
    const state = createLoopState()
    const file = await writeWorkfile('a.ts', 'v1')
    state.filesModified.add(file)

    const c1 = await createCheckpoint(state, 'm1', tempDir)
    await writeFile(file, 'version-two')
    await createCheckpoint(state, 'm2', tempDir)
    expect(await lsHistory(state.sessionId, 'blobs')).toHaveLength(2)

    await restoreCheckpoint(state, c1!.ckptId, tempDir)
    // The second blob is now orphaned → GC unlinks it; only v1's blob remains.
    expect(await lsHistory(state.sessionId, 'blobs')).toHaveLength(1)
  })
})

// ── Session-store integration ──────────────────────────────────────────
//
// These cover the jsonl persistence layer that lets /rewind survive /resume.
// They're not "unit tests of session-store" (that's session-store.test.ts) —
// they're specifically the end-to-end contract appendCheckpoint → loadSession
// → hydrateLoopState that the picker depends on.

describe('rewind persistence: appendCheckpoint + loadSession roundtrip', () => {
  it('checkpoints written before any compact-boundary survive load', async () => {
    const state = createLoopState()
    state.taskSlug = 'fix-bug'
    state.messages.push({ role: 'user', content: 'one' })
    await appendHeader(state, 'anthropic:claude-x', 'one', tempDir)
    await flushPendingMessages(state)

    const ckpt = await createCheckpoint(state, 'one', tempDir)
    expect(ckpt).not.toBeNull()
    await appendCheckpoint(state, ckpt!)

    const loaded = await loadSession(getSessionFilePath(state, tempDir))
    expect(loaded).not.toBeNull()
    expect(loaded!.checkpoints).toHaveLength(1)
    expect(loaded!.checkpoints[0]!.ckptId).toBe(ckpt!.ckptId)

    // And hydrate carries them onto the live state.
    const hydrated = hydrateLoopState(loaded!)
    expect(hydrated.checkpoints).toHaveLength(1)
    expect(hydrated.checkpoints[0]!.ckptId).toBe(ckpt!.ckptId)
  })

  it('checkpoints before a compact-boundary are dropped on load', async () => {
    // Why this matters: a pre-boundary checkpoint's `messageCount` anchor
    // points into the COMPACTED-OUT message range, so "rewind to here" is
    // meaningless. The loader has to drop them, matching the in-memory
    // clearing that markBoundaryAndReflush does.
    const state = createLoopState()
    state.taskSlug = 'compact-test'
    state.messages.push({ role: 'user', content: 'before' })
    await appendHeader(state, 'anthropic:claude-x', 'before', tempDir)
    await flushPendingMessages(state)

    const pre = await createCheckpoint(state, 'before', tempDir)
    await appendCheckpoint(state, pre!)

    // Simulate light compaction: shrink messages and write a boundary +
    // reflush. markBoundaryAndReflush clears state.checkpoints in memory,
    // and the boundary line on disk causes the loader to drop the pre
    // entry as well.
    state.messages = []
    state.messages.push({ role: 'user', content: 'after' })
    await markBoundaryAndReflush(state)
    expect(state.checkpoints).toHaveLength(0)

    const post = await createCheckpoint(state, 'after', tempDir)
    await appendCheckpoint(state, post!)

    const loaded = await loadSession(getSessionFilePath(state, tempDir))
    expect(loaded).not.toBeNull()
    // Only the post-boundary checkpoint should be visible.
    expect(loaded!.checkpoints).toHaveLength(1)
    expect(loaded!.checkpoints[0]!.ckptId).toBe(post!.ckptId)
  })
})
