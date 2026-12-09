import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ensureProjectStorageDir, projectStorageDir } from '../src/utils/project-storage.js'

const tempDirs: string[] = []
let originalXcodeHome: string | undefined
let xcodeHome: string

async function makeTempDir(prefix = 'x-code-project-storage-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

beforeEach(async () => {
  originalXcodeHome = process.env.X_CODE_HOME
  xcodeHome = await makeTempDir('x-code-home-')
  process.env.X_CODE_HOME = xcodeHome
})

afterEach(async () => {
  if (originalXcodeHome === undefined) delete process.env.X_CODE_HOME
  else process.env.X_CODE_HOME = originalXcodeHome
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })))
})

describe('projectStorageDir', () => {
  it('routes per-project storage under X_CODE_HOME/projects with a readable bounded key', async () => {
    const parent = await makeTempDir()
    const cwd = path.join(parent, 'My Very Long Workspace Name With Spaces And Symbols 1234567890')
    await fs.mkdir(cwd, { recursive: true })

    const storageDir = projectStorageDir(cwd)
    expect(path.dirname(storageDir)).toBe(path.join(xcodeHome, 'projects'))
    const key = path.basename(storageDir)
    expect(key).toMatch(/^[a-z0-9-]+-[0-9a-f]{16}$/)
    expect(key.length).toBeLessThanOrEqual(49)
  })

  it('produces distinct storage directories for different paths with the same basename', async () => {
    const root = await makeTempDir()
    const a = path.join(root, 'team-a', 'app')
    const b = path.join(root, 'team-b', 'app')
    await fs.mkdir(a, { recursive: true })
    await fs.mkdir(b, { recursive: true })

    expect(projectStorageDir(a)).not.toBe(projectStorageDir(b))
    expect(path.basename(projectStorageDir(a)).startsWith('app-')).toBe(true)
    expect(path.basename(projectStorageDir(b)).startsWith('app-')).toBe(true)
  })

  it('resolves symlinks to the same canonical project storage directory', async () => {
    const root = await makeTempDir()
    const real = path.join(root, 'real-repo')
    const link = path.join(root, 'linked-repo')
    await fs.mkdir(real, { recursive: true })
    await fs.symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir')

    expect(projectStorageDir(link)).toBe(projectStorageDir(real))
  })

  it('falls back to a safe ASCII prefix for non-ASCII directory names', async () => {
    const root = await makeTempDir()
    const cjkDir = path.join(root, '前端仓库')
    await fs.mkdir(cjkDir, { recursive: true })

    expect(path.basename(projectStorageDir(cjkDir))).toMatch(/^project-[0-9a-f]{16}$/)
  })
})

describe('ensureProjectStorageDir', () => {
  it('creates storage under X_CODE_HOME without creating <cwd>/.x-code or editing .gitignore', async () => {
    const cwd = await makeTempDir()
    await fs.writeFile(path.join(cwd, '.gitignore'), 'node_modules\n', 'utf-8')

    const sessionsDir = path.join(projectStorageDir(cwd), 'sessions')
    await ensureProjectStorageDir(sessionsDir)

    expect((await fs.stat(sessionsDir)).isDirectory()).toBe(true)
    await expect(fs.access(path.join(cwd, '.x-code'))).rejects.toThrow()
    await expect(fs.readFile(path.join(cwd, '.gitignore'), 'utf-8')).resolves.toBe('node_modules\n')
  })
})
