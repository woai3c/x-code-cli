import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

import { userXcodeDir } from './index.js'

const PROJECTS_SUBDIR = 'projects'
const PROJECT_SLUG_MAX_LEN = 32
const PROJECT_HASH_LEN = 16

/** Resolve the deepest existing ancestor through symlinks, then append any
 *  nonexistent suffix. Keeps project keys identical whether a caller passes a
 *  symlinked path (for example macOS `/var/...` vs `/private/var/...`) or its
 *  canonical path. */
function resolveCanonicalProjectPath(cwd: string): string {
  let candidate = path.resolve(cwd)
  const suffix: string[] = []
  while (true) {
    try {
      return path.join(realpathSync.native(candidate), ...suffix.reverse())
    } catch {
      const parent = path.dirname(candidate)
      if (parent === candidate) return path.resolve(cwd)
      suffix.push(path.basename(candidate))
      candidate = parent
    }
  }
}

function projectSlug(canonicalPath: string): string {
  const slug = path
    .basename(canonicalPath)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, PROJECT_SLUG_MAX_LEN)
    .replace(/-+$/g, '')
  return slug || 'project'
}

/** Return the per-project runtime storage root under `~/.x-code/projects/<key>/`
 *  (or `$X_CODE_HOME/projects/<key>/`). Uses a bounded `<slug>-<hash>` key so
 *  directories stay recognizable without colliding or hitting Windows path
 *  length limits. */
export function projectStorageDir(cwd: string = process.cwd(), homeDir: string = userXcodeDir()): string {
  const canonical = resolveCanonicalProjectPath(cwd)
  const hashInput = process.platform === 'win32' ? canonical.toLowerCase() : canonical
  const digest = createHash('sha256').update(hashInput, 'utf-8').digest('hex').slice(0, PROJECT_HASH_LEN)
  return path.join(homeDir, PROJECTS_SUBDIR, `${projectSlug(canonical)}-${digest}`)
}

/** Create a project-storage directory with owner-only permissions. */
export async function ensureProjectStorageDir(directory: string): Promise<void> {
  try {
    // mode 0o700: sessions / history / permissions may contain pasted secrets —
    // owner-only (ignored on Windows, where mkdir has no POSIX mode bits).
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
  } catch {
    // Project persistence is best-effort and must never prevent the CLI from running.
  }
}
