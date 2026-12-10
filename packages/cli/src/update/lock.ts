// @x-code-cli/cli — Cross-process exclusive lock for `xc update`.
// Uses OS advisory locks (`fs-ext-extra-prebuilt`, already a required runtime
// dependency of `@x-code-cli/cli`) so crashed or SIGKILL'd processes never
// leave permanent stale locks behind.
import { flock } from 'fs-ext-extra-prebuilt'

import fs from 'node:fs/promises'
import path from 'node:path'

export interface UpdateLockLease {
  release(): Promise<void>
}

export class UpdateLockBusyError extends Error {
  readonly holderPid?: number

  constructor(holderPid?: number) {
    super(
      holderPid
        ? `Another xc update is already in progress (pid ${holderPid}). Try again shortly.`
        : 'Another xc update is already in progress. Try again shortly.',
    )
    this.name = 'UpdateLockBusyError'
    this.holderPid = holderPid
  }
}

function flockAsync(fd: number, operation: 'exnb' | 'un'): Promise<void> {
  return new Promise((resolve, reject) => {
    flock(fd, operation, (error) => (error ? reject(error) : resolve()))
  })
}

function isLockBusyError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'EAGAIN' || code === 'EACCES' || code === 'EWOULDBLOCK'
}

async function readHolderPid(lockPath: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(lockPath, 'utf-8')) as { pid?: unknown }
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid
    }
  } catch {
    // Ignore unreadable or partially-written metadata.
  }
  return undefined
}

async function openLockFile(lockPath: string): Promise<fs.FileHandle> {
  await fs.mkdir(path.dirname(lockPath), { recursive: true })
  try {
    return await fs.open(lockPath, 'wx+', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return await fs.open(lockPath, 'r+', 0o600)
  }
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason ?? new Error('Update cancelled'))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new Error('Update cancelled'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** Acquire the exclusive update lock. Throws {@link UpdateLockBusyError} if
 *  another process holds the lock past `waitMs`. */
export async function acquireUpdateLock(
  lockPath: string,
  options: { waitMs?: number; retryMs?: number; signal?: AbortSignal } = {},
): Promise<UpdateLockLease> {
  const waitMs = options.waitMs ?? 0
  const retryMs = options.retryMs ?? 100
  const deadline = Date.now() + waitMs

  while (true) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('Update cancelled')
    }
    let handle: fs.FileHandle
    try {
      handle = await openLockFile(lockPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }

    try {
      await flockAsync(handle.fd, 'exnb')
      await handle.truncate(0)
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', 'utf-8')
      await handle.sync().catch(() => {})

      let released = false
      return {
        release: async () => {
          if (released) return
          released = true
          await flockAsync(handle.fd, 'un').catch(() => {})
          await handle.close().catch(() => {})
        },
      }
    } catch (error) {
      await handle.close().catch(() => {})
      if (!isLockBusyError(error)) throw error
      if (Date.now() >= deadline) {
        throw new UpdateLockBusyError(await readHolderPid(lockPath))
      }
      await delay(retryMs, options.signal)
    }
  }
}
