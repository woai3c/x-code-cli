import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { persistRule, readPersistedRules } from '../src/permissions/persistence.js'
import { clearSessionRules, loadPersistedRules, sessionRulesMatch } from '../src/permissions/session-store.js'
import { projectStorageDir } from '../src/utils/project-storage.js'

describe('permission persistence', () => {
  let cwd: string
  let xcodeHome: string
  let originalXcodeHome: string | undefined

  beforeEach(async () => {
    clearSessionRules()
    originalXcodeHome = process.env.X_CODE_HOME
    cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-permissions-'))
    xcodeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-permissions-home-'))
    process.env.X_CODE_HOME = xcodeHome
  })

  afterEach(async () => {
    clearSessionRules()
    if (originalXcodeHome === undefined) delete process.env.X_CODE_HOME
    else process.env.X_CODE_HOME = originalXcodeHome
    await fs.rm(cwd, { recursive: true, force: true })
    await fs.rm(xcodeHome, { recursive: true, force: true })
  })

  it('appends rules, deduplicates entries, and stores them under global project storage without touching cwd', async () => {
    const rules = [
      { tool: 'shell', pattern: 'git commit', type: 'prefix' as const },
      { tool: 'shell', pattern: 'git push', type: 'prefix' as const },
    ]

    persistRule(cwd, rules[0]!)
    persistRule(cwd, rules[1]!)
    persistRule(cwd, rules[0]!)

    const storageDir = projectStorageDir(cwd)
    const data = JSON.parse(await fs.readFile(path.join(storageDir, 'permissions.json'), 'utf-8')) as {
      version: number
      allow: unknown[]
    }
    expect(data).toEqual({
      version: 2,
      allow: [
        { tool: 'shell', pattern: 'git commit', type: 'prefix', cwd: path.resolve(cwd) },
        { tool: 'shell', pattern: 'git push', type: 'prefix', cwd: path.resolve(cwd) },
      ],
    })
    await expect(fs.access(path.join(cwd, '.x-code'))).rejects.toThrow()
    await expect(fs.access(path.join(storageDir, '.gitignore'))).rejects.toThrow()
  })

  it('recovers from malformed data and loads only valid rules', async () => {
    const storageDir = projectStorageDir(cwd)
    await fs.mkdir(storageDir, { recursive: true })
    await fs.writeFile(path.join(storageDir, 'permissions.json'), '{ malformed', 'utf-8')

    persistRule(cwd, { tool: 'shell', pattern: 'npm install', type: 'prefix' })
    const filePath = path.join(storageDir, 'permissions.json')
    const data = JSON.parse(await fs.readFile(filePath, 'utf-8')) as { allow: unknown[] }
    data.allow.push('invalid', 42)
    await fs.writeFile(filePath, JSON.stringify(data), 'utf-8')

    loadPersistedRules(cwd)
    expect(sessionRulesMatch('shell', { command: 'npm install lodash' }, path.resolve(cwd))).toBe(true)
    expect(readPersistedRules(cwd)).toEqual([
      { tool: 'shell', pattern: 'npm install', type: 'prefix', cwd: path.resolve(cwd) },
    ])
  })

  it('keeps persistence synchronous and propagates write failures', async () => {
    const invalidHome = path.join(cwd, 'not-a-directory')
    await fs.writeFile(invalidHome, 'blocks directory creation', 'utf-8')
    process.env.X_CODE_HOME = invalidHome

    expect(() => persistRule(cwd, { tool: 'shell', pattern: 'git push', type: 'prefix' })).toThrow()
  })
})
