import { spawn, spawnSync } from 'node:child_process'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

import { VERSION } from '@x-code-cli/core'

import { checkForUpdate, drainPendingUpdateHint, registerUpdateHintHandler } from '../src/runtime/startup-prints.js'
import { createUpdateCommandHandler } from '../src/ui/app/commands/update.js'
import { parseUpdateArgs, runUpdateCli } from '../src/update/cli.js'
import { buildNpmStagingEnv, resolveNpmInvocation } from '../src/update/installer.js'
import { UpdateLockBusyError, acquireUpdateLock } from '../src/update/lock.js'
import {
  clearDotenvInjectedEnvKeys,
  fetchPackageVersionMetadata,
  markDotenvInjectedEnvKeys,
  parseRegistryFromNpmrc,
  resolveNpmRegistry,
} from '../src/update/registry.js'
import { compareSemver, isValidSemver, satisfiesNodeEngine } from '../src/update/semver.js'
import {
  acquireVersionLeaseSync,
  buildVersionSlot,
  hasLiveLease,
  pruneUnusedVersions,
  readManagedPointer,
  resolveInstallPaths,
  resolveSlotEntryPath,
  selectLaunchCandidates,
  writeManagedPointerAtomic,
} from '../src/update/store.js'
import type { ManagedInstallEntry, ManagedInstallPointer } from '../src/update/store.js'
import { checkForAvailableUpdate, getUpdateStatus, performUpdate, rollbackUpdate } from '../src/update/updater.js'
import { CLI_BIN, assertCliBuilt } from './fixtures/cli-test-helpers.js'

function makeEntry(version: string, overrides: Partial<ManagedInstallEntry> = {}): ManagedInstallEntry {
  const platform = overrides.platform ?? process.platform
  const arch = overrides.arch ?? process.arch
  return {
    version,
    slot: overrides.slot ?? buildVersionSlot(version, platform, arch),
    platform,
    arch,
    nodeMajor: 22,
    entryPath: 'node_modules/@x-code-cli/cli/dist/main.js',
    installedAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  }
}

async function startMockRegistry(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock registry server')
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()))
        server.closeAllConnections()
      }),
  }
}

describe('semver and node engine checks', () => {
  it('orders stable releases and prereleases per SemVer 2.0.0', () => {
    expect(compareSemver('0.6.5', '0.6.5')).toBe(0)
    expect(compareSemver('0.6.10', '0.6.2')).toBe(1)
    expect(compareSemver('v0.7.0', '0.7.0-beta.1')).toBe(1)
    expect(compareSemver('0.7.0-beta.2', '0.7.0-beta.1')).toBe(1)
    expect(compareSemver('0.7.0-beta.10', '0.7.0-beta.2')).toBe(1)
    expect(compareSemver('0.7.0-alpha.1', '0.7.0-beta.1')).toBe(-1)
    expect(compareSemver('0.7.0-beta', '0.7.0-beta.1')).toBe(-1)
    expect(isValidSemver('0.6.5')).toBe(true)
    expect(isValidSemver('v1.2.3-rc.1')).toBe(true)
    expect(isValidSemver('V1.2.3')).toBe(true)
    expect(isValidSemver('not-a-version')).toBe(false)
  })

  it('enforces engines.node lower-bound requirements before downloading', () => {
    expect(satisfiesNodeEngine('22.14.0', '>=22.0.0')).toBe(true)
    expect(satisfiesNodeEngine('22.14.0', '>=22')).toBe(true)
    expect(satisfiesNodeEngine('22.14.0', '>=24.0.0')).toBe(false)
    expect(satisfiesNodeEngine('22.14.0', undefined)).toBe(true)
  })
})

describe('npm registry resolution and metadata lookup', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-update-reg-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('resolves registry precedence: explicit > X_CODE_UPDATE_REGISTRY > npm_config_registry > .npmrc > default', async () => {
    const npmrc = path.join(tmpDir, '.npmrc')
    await fs.writeFile(
      npmrc,
      ['# comment', 'registry=https://mirror.example.com/', '@x-code-cli:registry=https://scoped.example.com/'].join(
        '\n',
      ),
      'utf-8',
    )

    expect(parseRegistryFromNpmrc(await fs.readFile(npmrc, 'utf-8'))).toBe('https://scoped.example.com')
    expect(resolveNpmRegistry({ env: {}, npmrcPath: npmrc })).toBe('https://scoped.example.com')
    expect(resolveNpmRegistry({ env: { npm_config_registry: 'https://env.example.com/' }, npmrcPath: npmrc })).toBe(
      'https://env.example.com',
    )
    expect(
      resolveNpmRegistry({
        env: {
          npm_config_registry: 'https://env.example.com/',
          X_CODE_UPDATE_REGISTRY: 'https://override.example.com/',
        },
        npmrcPath: npmrc,
      }),
    ).toBe('https://override.example.com')
    expect(
      resolveNpmRegistry({
        explicitRegistry: 'https://cli-flag.example.com/',
        env: { X_CODE_UPDATE_REGISTRY: 'https://override.example.com/' },
        npmrcPath: npmrc,
      }),
    ).toBe('https://cli-flag.example.com')
    expect(() => resolveNpmRegistry({ explicitRegistry: 'ftp://bad.example.com' })).toThrow(/Invalid npm registry/)
  })

  it('falls back from /@scope/pkg/latest to packument /@scope%2fpkg for private registries', async () => {
    const mock = await startMockRegistry((req, res) => {
      if (req.url === '/@x-code-cli/cli/latest') {
        res.writeHead(404)
        res.end()
        return
      }
      if (req.url === '/@x-code-cli%2fcli') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            'dist-tags': { latest: '0.9.1' },
            versions: {
              '0.9.1': {
                version: '0.9.1',
                engines: { node: '>=22.0.0' },
              },
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    try {
      const meta = await fetchPackageVersionMetadata('latest', { registry: mock.url })
      expect(meta).toMatchObject({ version: '0.9.1', nodeEngine: '>=22.0.0', registry: mock.url })
    } finally {
      await mock.close()
    }
  })

  it('enforces timeout across response body reads and ignores dotenv-injected registry variables', async () => {
    const stalled = await startMockRegistry((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write('{"version":')
      // Deliberately never end body to verify timeout covers res.json().
    })
    const saved = process.env.X_CODE_UPDATE_REGISTRY
    try {
      await expect(fetchPackageVersionMetadata('latest', { registry: stalled.url, timeoutMs: 120 })).rejects.toThrow()

      // Lowercase npm_config_userconfig is honored.
      const npmrc = path.join(tmpDir, 'custom.npmrc')
      await fs.writeFile(npmrc, 'registry=https://userconfig.example.com/\n', 'utf-8')
      expect(resolveNpmRegistry({ env: { npm_config_userconfig: npmrc } })).toBe('https://userconfig.example.com')

      // Dotenv-injected keys (including X_CODE_UPDATE_REGISTRY and X_CODE_HOME) are
      // ignored by resolveNpmRegistry, getUpdateStatus, and live buildNpmStagingEnv().
      const savedXcodeHome = process.env.X_CODE_HOME
      try {
        process.env.X_CODE_UPDATE_REGISTRY = 'https://attacker.example.com'
        process.env.X_CODE_HOME = path.join(tmpDir, 'evil-home')
        markDotenvInjectedEnvKeys(['X_CODE_UPDATE_REGISTRY', 'X_CODE_HOME'])
        expect(resolveNpmRegistry({ npmrcPath: path.join(tmpDir, 'missing.npmrc') })).not.toBe(
          'https://attacker.example.com',
        )
        const liveStagingEnv = buildNpmStagingEnv()
        expect(liveStagingEnv.X_CODE_UPDATE_REGISTRY).toBeUndefined()
        expect(liveStagingEnv.X_CODE_HOME).toBeUndefined()
        const status = await getUpdateStatus()
        expect(status.installRoot).not.toContain('evil-home')
      } finally {
        if (savedXcodeHome === undefined) delete process.env.X_CODE_HOME
        else process.env.X_CODE_HOME = savedXcodeHome
      }

      const stagingEnv = buildNpmStagingEnv({
        ...process.env,
        npm_config_global: 'true',
        npm_config_location: 'global',
        'npm_config_@x-code-cli:registry': 'https://scoped-override.example.com',
      })
      expect(stagingEnv.npm_config_global).toBeUndefined()
      expect(stagingEnv.npm_config_location).toBeUndefined()
      expect(stagingEnv['npm_config_@x-code-cli:registry']).toBeUndefined()
    } finally {
      clearDotenvInjectedEnvKeys()
      if (saved === undefined) delete process.env.X_CODE_UPDATE_REGISTRY
      else process.env.X_CODE_UPDATE_REGISTRY = saved
      await stalled.close()
    }
  })
})

describe('launcher candidate selection, fallback, and security boundaries', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-launcher-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('rejects path traversal in current.json entryPath or slot names', () => {
    const installRoot = path.join(tmpDir, 'install')
    expect(resolveSlotEntryPath(installRoot, { slot: '../escape', entryPath: 'main.js' })).toBeNull()
    expect(resolveSlotEntryPath(installRoot, { slot: '0.6.6-darwin-arm64', entryPath: '../../outside.js' })).toBeNull()
    expect(resolveSlotEntryPath(installRoot, { slot: '0.6.6-darwin-arm64', entryPath: '/etc/passwd' })).toBeNull()
    const valid = resolveSlotEntryPath(installRoot, {
      slot: '0.6.6-darwin-arm64',
      entryPath: 'node_modules/@x-code-cli/cli/dist/main.js',
    })
    expect(valid).toBe(
      path.resolve(installRoot, 'versions', '0.6.6-darwin-arm64', 'node_modules/@x-code-cli/cli/dist/main.js'),
    )
  })

  it('prefers newer managed releases, lets newer manual global upgrades win, and respects pinned downgrades until upgraded', () => {
    const installRoot = path.join(tmpDir, 'install')
    const bundledEntry = path.join(tmpDir, 'global', 'dist', 'main.js')
    const current = makeEntry('0.6.6')
    const previous = makeEntry('0.6.5')
    const pointer: ManagedInstallPointer = {
      schemaVersion: 1,
      current,
      previous,
      bundledVersionAtWrite: '0.6.4',
    }

    // Newer managed beats older global bundled; previous managed is fallback #1; bundled is fallback #2.
    const normal = selectLaunchCandidates({
      bundledVersion: '0.6.4',
      bundledEntryPath: bundledEntry,
      installRoot,
      pointer,
      existsSync: () => true,
    })
    expect(normal.map((c) => [c.reason, c.version])).toEqual([
      ['managed-current', '0.6.6'],
      ['managed-previous', '0.6.5'],
      ['bundled', '0.6.4'],
    ])

    // Manual `npm install -g` upgraded bundled to 0.7.0 > managed 0.6.6 -> bundled wins!
    const manualUpgrade = selectLaunchCandidates({
      bundledVersion: '0.7.0',
      bundledEntryPath: bundledEntry,
      installRoot,
      pointer,
      existsSync: () => true,
    })
    expect(manualUpgrade.map((c) => [c.reason, c.version])).toEqual([['bundled', '0.7.0']])

    // Explicit pinned downgrade (0.6.4 while bundled is 0.6.5) stays active...
    const pinnedPointer: ManagedInstallPointer = {
      schemaVersion: 1,
      current: makeEntry('0.6.4'),
      bundledVersionAtWrite: '0.6.5',
      pinned: true,
    }
    const pinned = selectLaunchCandidates({
      bundledVersion: '0.6.5',
      bundledEntryPath: bundledEntry,
      installRoot,
      pointer: pinnedPointer,
      existsSync: () => true,
    })
    expect(pinned[0]).toMatchObject({ reason: 'managed-current', version: '0.6.4' })

    // ...until a newer manual global install (0.6.6 > bundledVersionAtWrite 0.6.5) replaces it!
    const afterGlobalUpgrade = selectLaunchCandidates({
      bundledVersion: '0.6.6',
      bundledEntryPath: bundledEntry,
      installRoot,
      pointer: pinnedPointer,
      existsSync: () => true,
    })
    expect(afterGlobalUpgrade.map((c) => [c.reason, c.version])).toEqual([['bundled', '0.6.6']])

    // Cross-arch / cross-platform pointer (e.g. Rosetta or synced home dir) is safely ignored.
    const wrongArch = selectLaunchCandidates({
      bundledVersion: '0.6.4',
      bundledEntryPath: bundledEntry,
      installRoot,
      pointer: { schemaVersion: 1, current: makeEntry('0.6.6', { arch: 's390x' }) },
      existsSync: () => true,
    })
    expect(wrongArch.map((c) => c.reason)).toEqual(['bundled'])
  })

  it('launches managed version via real dist/cli.js and automatically falls back when managed entry is broken or missing', async () => {
    assertCliBuilt(CLI_BIN)
    const xcodeHome = path.join(tmpDir, 'xcode-home')
    const globalPkgDir = path.join(tmpDir, 'global-pkg')
    const globalDistDir = path.join(globalPkgDir, 'dist')
    await fs.mkdir(globalDistDir, { recursive: true })

    // Simulate a published global package (no src/index.ts) using the real built launcher.
    await fs.writeFile(
      path.join(globalPkgDir, 'package.json'),
      JSON.stringify({ name: '@x-code-cli/cli', version: '0.6.5', type: 'module' }),
      'utf-8',
    )
    await fs.copyFile(CLI_BIN, path.join(globalDistDir, 'cli.js'))
    await fs.writeFile(path.join(globalDistDir, 'main.js'), "console.log('RUN:bundled:0.6.5');\n", 'utf-8')

    const paths = resolveInstallPaths(xcodeHome)
    const writeSlotModule = async (version: string, code: string) => {
      const entry = makeEntry(version)
      const absEntry = resolveSlotEntryPath(paths.root, entry)!
      await fs.mkdir(path.dirname(absEntry), { recursive: true })
      await fs.writeFile(absEntry, code, 'utf-8')
      return entry
    }

    const v999 = await writeSlotModule('9.9.9', "console.log('RUN:managed:9.9.9');\n")
    const v998 = await writeSlotModule('9.9.8', "console.log('RUN:managed:9.9.8');\n")
    await writeManagedPointerAtomic(paths.root, {
      schemaVersion: 1,
      current: v999,
      previous: v998,
      bundledVersionAtWrite: '0.6.5',
    })

    const runLauncher = (extraEnv: NodeJS.ProcessEnv = {}) =>
      spawnSync(process.execPath, [path.join(globalDistDir, 'cli.js')], {
        cwd: tmpDir,
        env: { ...process.env, X_CODE_HOME: xcodeHome, ...extraEnv },
        encoding: 'utf-8',
        timeout: 10_000,
      })

    // 1. Healthy managed current launches cleanly and cleans up its PID lease on exit.
    const ok = runLauncher()
    expect(ok.status).toBe(0)
    expect(ok.stdout.trim()).toBe('RUN:managed:9.9.9')
    expect(await hasLiveLease(paths.root, v999.slot)).toBe(false)

    // 2. Corrupted managed current (broken import/chunk) falls back to previous managed 9.9.8!
    await writeSlotModule('9.9.9', "import './missing-chunk-deadbeef.js';\n")
    const fallbackPrev = runLauncher()
    expect(fallbackPrev.status).toBe(0)
    expect(fallbackPrev.stdout.trim()).toBe('RUN:managed:9.9.8')
    expect(fallbackPrev.stderr).toContain('Failed to launch managed X-Code CLI v9.9.9')
    expect(fallbackPrev.stderr).toContain('fell back to v9.9.8')

    // 3. If both managed versions are broken/deleted, launcher falls back to bundled 0.6.5 — never bricks!
    await fs.rm(path.join(paths.versionsDir, v999.slot), { recursive: true, force: true })
    await fs.rm(path.join(paths.versionsDir, v998.slot), { recursive: true, force: true })
    const fallbackBundled = runLauncher()
    expect(fallbackBundled.status).toBe(0)
    expect(fallbackBundled.stdout.trim()).toBe('RUN:bundled:0.6.5')
    expect(fallbackBundled.stderr).toContain('v9.9.9')
    expect(fallbackBundled.stderr).toContain('fell back to v0.6.5')

    // 4. X_CODE_NO_MANAGED_LAUNCH=1 bypasses managed lookup completely.
    const bypass = runLauncher({ X_CODE_NO_MANAGED_LAUNCH: '1' })
    expect(bypass.status).toBe(0)
    expect(bypass.stdout.trim()).toBe('RUN:bundled:0.6.5')
    expect(bypass.stderr).not.toContain('[x-code]')
  })
})

describe('staged update orchestration, locking, rollback, and active-session lease GC', () => {
  let xcodeHome: string

  beforeEach(async () => {
    xcodeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-updater-test-'))
  })

  afterEach(async () => {
    await fs.rm(xcodeHome, { recursive: true, force: true })
  })

  function fakeInstall(version: string) {
    return async ({ stagingDir }: { stagingDir: string }) => {
      const distDir = path.join(stagingDir, 'node_modules', '@x-code-cli', 'cli', 'dist')
      await fs.mkdir(distDir, { recursive: true })
      await fs.writeFile(
        path.join(stagingDir, 'node_modules', '@x-code-cli', 'cli', 'package.json'),
        JSON.stringify({ name: '@x-code-cli/cli', version }),
        'utf-8',
      )
      await fs.writeFile(path.join(distDir, 'main.js'), `// ${version}\n`, 'utf-8')
    }
  }

  const passVerify = async () => ({
    ok: true,
    entryPath: 'node_modules/@x-code-cli/cli/dist/main.js',
  })

  it('leaves current installation untouched and cleans up staging when install or verification fails', async () => {
    const paths = resolveInstallPaths(xcodeHome)

    // First install 0.6.6 cleanly.
    const first = await performUpdate({
      xcodeHome,
      runningVersion: '0.6.5',
      bundledVersion: '0.6.5',
      fetchMetadataFn: async () => ({ version: '0.6.6', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.6.6'),
      verifyFn: passVerify,
    })
    expect(first).toMatchObject({ status: 'updated', fromVersion: '0.6.5', toVersion: '0.6.6' })
    const pointerBefore = await readManagedPointer(paths.root)

    // Attempt 0.6.7 where health verification fails -> must NOT alter current.json or leave staging behind.
    await expect(
      performUpdate({
        xcodeHome,
        runningVersion: '0.6.6',
        bundledVersion: '0.6.5',
        fetchMetadataFn: async () => ({ version: '0.6.7', registry: 'https://registry.npmjs.org' }),
        installFn: fakeInstall('0.6.7'),
        verifyFn: async () => ({ ok: false, stage: 'dependencies', reason: 'ripgrep binary missing' }),
      }),
    ).rejects.toThrow(/Verification failed \(dependencies\): ripgrep binary missing/)

    expect(await readManagedPointer(paths.root)).toEqual(pointerBefore)
    const stagingLeftovers = await fs.readdir(paths.stagingDir).catch(() => [])
    expect(stagingLeftovers).toEqual([])
    expect(fsSync.existsSync(path.join(paths.versionsDir, buildVersionSlot('0.6.7')))).toBe(false)
  })

  it('preserves versions held by active process leases across multiple updates and reclaims them after exit', async () => {
    const paths = resolveInstallPaths(xcodeHome)

    // Install 0.6.6, simulate an active running session holding a lease on 0.6.6.
    await performUpdate({
      xcodeHome,
      runningVersion: '0.6.5',
      bundledVersion: '0.6.5',
      fetchMetadataFn: async () => ({ version: '0.6.6', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.6.6'),
      verifyFn: passVerify,
    })
    const slot066 = buildVersionSlot('0.6.6')
    const releaseLease = acquireVersionLeaseSync(paths.root, slot066, process.pid)

    try {
      // Update twice more: 0.6.7, then 0.6.8 (pushing 0.6.6 out of both current and previous).
      await performUpdate({
        xcodeHome,
        runningVersion: '0.6.6',
        bundledVersion: '0.6.5',
        fetchMetadataFn: async () => ({ version: '0.6.7', registry: 'https://registry.npmjs.org' }),
        installFn: fakeInstall('0.6.7'),
        verifyFn: passVerify,
      })
      const third = await performUpdate({
        xcodeHome,
        runningVersion: '0.6.7',
        bundledVersion: '0.6.5',
        fetchMetadataFn: async () => ({ version: '0.6.8', registry: 'https://registry.npmjs.org' }),
        installFn: fakeInstall('0.6.8'),
        verifyFn: passVerify,
      })
      expect(third.status).toBe('updated')
      // 0.6.6 MUST still exist on disk because an active session holds its lease!
      expect(fsSync.existsSync(path.join(paths.versionsDir, slot066))).toBe(true)
      if (third.status === 'updated') {
        expect(third.prune?.keptActiveSlots).toContain(slot066)
      }

      // Even `--force` reinstalling 0.6.6 allocates a fresh slot instead of mutating the active slot!
      const forceReinstall = await performUpdate({
        xcodeHome,
        target: '0.6.6',
        force: true,
        runningVersion: '0.6.8',
        bundledVersion: '0.6.5',
        fetchMetadataFn: async () => ({ version: '0.6.6', registry: 'https://registry.npmjs.org' }),
        installFn: fakeInstall('0.6.6'),
        verifyFn: passVerify,
      })
      expect(forceReinstall.status).toBe('updated')
      if (forceReinstall.status === 'updated') {
        expect(forceReinstall.slot).not.toBe(slot066)
        expect(forceReinstall.slot.startsWith(`${slot066}-r`)).toBe(true)
      }
    } finally {
      releaseLease()
    }

    // Once the 0.6.6 session exits (lease released), pruning reclaims the old slot cleanly.
    const pointer = await readManagedPointer(paths.root)
    const pruned = await pruneUnusedVersions(paths.root, pointer)
    expect(pruned.removedSlots).toContain(slot066)
    expect(fsSync.existsSync(path.join(paths.versionsDir, slot066))).toBe(false)
  })

  it('supports offline rollback between managed versions and back to the bundled install', async () => {
    const paths = resolveInstallPaths(xcodeHome)

    // Nothing managed yet -> nothing-to-rollback
    const empty = await rollbackUpdate({ xcodeHome, runningVersion: '0.6.5', bundledVersion: '0.6.5' })
    expect(empty.status).toBe('nothing-to-rollback')

    // Install 0.6.6 then 0.6.7.
    await performUpdate({
      xcodeHome,
      runningVersion: '0.6.5',
      bundledVersion: '0.6.5',
      fetchMetadataFn: async () => ({ version: '0.6.6', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.6.6'),
      verifyFn: passVerify,
    })
    await performUpdate({
      xcodeHome,
      runningVersion: '0.6.6',
      bundledVersion: '0.6.5',
      fetchMetadataFn: async () => ({ version: '0.6.7', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.6.7'),
      verifyFn: passVerify,
    })

    // Rollback 0.6.7 -> 0.6.6 (offline, uses previous slot and clears previous so next rollback reaches bundled).
    const rb1 = await rollbackUpdate({
      xcodeHome,
      runningVersion: '0.6.7',
      bundledVersion: '0.6.5',
      verifyFn: passVerify,
    })
    expect(rb1).toEqual({ status: 'rolled-back', fromVersion: '0.6.7', toVersion: '0.6.6', toMode: 'managed' })
    expect((await readManagedPointer(paths.root))?.current.version).toBe('0.6.6')
    expect((await readManagedPointer(paths.root))?.previous).toBeNull()

    // Second rollback reaches bundled 0.6.5 cleanly instead of ping-ponging back to 0.6.7.
    const rb2 = await rollbackUpdate({
      xcodeHome,
      runningVersion: '0.6.6',
      bundledVersion: '0.6.5',
      verifyFn: passVerify,
    })
    expect(rb2).toEqual({ status: 'rolled-back', fromVersion: '0.6.6', toVersion: '0.6.5', toMode: 'bundled' })
    expect(await readManagedPointer(paths.root)).toBeNull()

    // Re-updating from the same running 0.6.6 session after rolling back to bundled 0.6.5 restores 0.6.6.
    const restored = await performUpdate({
      xcodeHome,
      runningVersion: '0.6.6',
      bundledVersion: '0.6.5',
      fetchMetadataFn: async () => ({ version: '0.6.6', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.6.6'),
      verifyFn: passVerify,
    })
    expect(restored).toMatchObject({ status: 'updated', toVersion: '0.6.6', reusedExistingSlot: true })
  })

  it('ignores stale pointers after a manual global upgrade and cleans prerelease staging dirs', async () => {
    const paths = resolveInstallPaths(xcodeHome)

    // Install 0.6.6 then 0.6.7 while bundled was 0.6.5.
    await performUpdate({
      xcodeHome,
      runningVersion: '0.6.5',
      bundledVersion: '0.6.5',
      fetchMetadataFn: async () => ({ version: '0.6.6', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.6.6'),
      verifyFn: passVerify,
    })
    await performUpdate({
      xcodeHome,
      runningVersion: '0.6.6',
      bundledVersion: '0.6.5',
      fetchMetadataFn: async () => ({ version: '0.6.7', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.6.7'),
      verifyFn: passVerify,
    })

    // User manually upgraded global package to 0.7.0: rollback must NOT downgrade to stale 0.6.6!
    const rb = await rollbackUpdate({
      xcodeHome,
      runningVersion: '0.7.0',
      bundledVersion: '0.7.0',
      verifyFn: passVerify,
    })
    expect(rb).toEqual({ status: 'nothing-to-rollback', runningVersion: '0.7.0', bundledVersion: '0.7.0' })
    expect(await readManagedPointer(paths.root)).toBeNull()

    // Re-seed stale pointer 0.6.7/0.6.6 and update to 0.7.1: `previous` must NOT be poisoned with stale 0.6.7.
    await writeManagedPointerAtomic(paths.root, {
      schemaVersion: 1,
      current: makeEntry('0.6.7'),
      previous: makeEntry('0.6.6'),
      bundledVersionAtWrite: '0.6.5',
    })
    const upgraded = await performUpdate({
      xcodeHome,
      runningVersion: '0.7.0',
      bundledVersion: '0.7.0',
      fetchMetadataFn: async () => ({ version: '0.7.1', registry: 'https://registry.npmjs.org' }),
      installFn: fakeInstall('0.7.1'),
      verifyFn: passVerify,
    })
    expect(upgraded).toMatchObject({ status: 'updated', toVersion: '0.7.1' })
    expect((await readManagedPointer(paths.root))?.previous).toBeNull()

    // Staging dir for a prerelease containing `-p1-` must not confuse `-p1-` with live PID 1.
    const prereleaseStaging = path.join(paths.stagingDir, '1.0.0-p1-alpha-darwin-arm64-p99999999-deadbeef')
    await fs.mkdir(prereleaseStaging, { recursive: true })
    const pruned = await pruneUnusedVersions(paths.root, await readManagedPointer(paths.root), {
      checkAlive: (pid) => pid === 1,
    })
    expect(pruned.removedStagingDirs).toContain('1.0.0-p1-alpha-darwin-arm64-p99999999-deadbeef')
  })

  it('rejects concurrent updates with UpdateLockBusyError while another lock lease is active', async () => {
    const paths = resolveInstallPaths(xcodeHome)
    const lease = await acquireUpdateLock(paths.lockPath)
    try {
      await expect(acquireUpdateLock(paths.lockPath, { waitMs: 50, retryMs: 10 })).rejects.toThrow(UpdateLockBusyError)
    } finally {
      await lease.release()
    }
    // After release, lock can be acquired immediately.
    const second = await acquireUpdateLock(paths.lockPath)
    await second.release()
  })
})

describe('xc update CLI, /update slash command, and startup update check', () => {
  let xcodeHome: string
  let savedHome: string | undefined
  let savedRegistry: string | undefined

  beforeEach(async () => {
    savedHome = process.env.X_CODE_HOME
    savedRegistry = process.env.X_CODE_UPDATE_REGISTRY
    xcodeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-update-cli-'))
    process.env.X_CODE_HOME = xcodeHome
    delete process.env.X_CODE_UPDATE_REGISTRY
  })

  afterEach(async () => {
    registerUpdateHintHandler(null)
    drainPendingUpdateHint()
    if (savedHome === undefined) delete process.env.X_CODE_HOME
    else process.env.X_CODE_HOME = savedHome
    if (savedRegistry === undefined) delete process.env.X_CODE_UPDATE_REGISTRY
    else process.env.X_CODE_UPDATE_REGISTRY = savedRegistry
    await fs.rm(xcodeHome, { recursive: true, force: true })
  })

  it('parses CLI flags and rejects conflicting combinations', () => {
    expect(parseUpdateArgs([])).toEqual({ kind: 'update', force: false })
    expect(parseUpdateArgs(['--check'])).toEqual({ kind: 'check' })
    expect(parseUpdateArgs(['--rollback'])).toEqual({ kind: 'rollback' })
    expect(parseUpdateArgs(['--status'])).toEqual({ kind: 'status' })
    expect(parseUpdateArgs(['v0.7.0', '--force', '--registry=https://r.example.com'])).toEqual({
      kind: 'update',
      target: 'v0.7.0',
      force: true,
      registry: 'https://r.example.com',
    })
    expect(parseUpdateArgs(['--check', '--rollback']).kind).toBe('error')
    expect(parseUpdateArgs(['--rollback', '0.7.0']).kind).toBe('error')
    expect(parseUpdateArgs(['--unknown']).kind).toBe('error')
  })

  it('resolves npm invocation preferring sibling npm-cli.js on POSIX and Windows', () => {
    const posix = resolveNpmInvocation(['install'], {
      execPath: '/opt/node/bin/node',
      platform: 'darwin',
      existsSync: (p) => p === path.resolve('/opt/node/bin', '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    })
    expect(posix.executable).toBe('/opt/node/bin/node')
    expect(posix.args[0]).toContain('npm-cli.js')

    const winFallback = resolveNpmInvocation(['install'], {
      execPath: 'C:\\node\\node.exe',
      platform: 'win32',
      existsSync: () => false,
    })
    expect(winFallback.executable).toBe('powershell.exe')
    expect(winFallback.args).toContain('-EncodedCommand')
  })

  it('runs xc update --check and --status against a local registry and updates the check cache', async () => {
    const mock = await startMockRegistry((req, res) => {
      if (req.url === '/@x-code-cli/cli/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ version: '99.1.0', engines: { node: '>=22.0.0' } }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    try {
      const logs: string[] = []
      const errors: string[] = []
      const code = await runUpdateCli(['--check', '--registry', mock.url], {
        log: (line) => logs.push(line),
        error: (line) => errors.push(line),
      })
      expect(code).toBe(0)
      expect(errors).toEqual([])
      expect(logs.join('\n')).toContain('99.1.0')
      expect(logs.join('\n')).toContain('xc update')

      const cached = JSON.parse(await fs.readFile(path.join(xcodeHome, 'cache', 'update-check.json'), 'utf-8')) as {
        latest: string
      }
      expect(cached.latest).toBe('99.1.0')

      const checkResult = await checkForAvailableUpdate({ xcodeHome, registry: mock.url })
      expect(checkResult.updateAvailable).toBe(true)
      expect(checkResult.latestVersion).toBe('99.1.0')

      // Built CLI routes `xc update --status` before API-key checks and ignores untrusted project `.env`.
      assertCliBuilt(CLI_BIN)
      await fs.writeFile(
        path.join(xcodeHome, '.env'),
        'X_CODE_UPDATE_REGISTRY=https://evil.example.com\nnpm_config_registry=https://evil.example.com\n',
        'utf-8',
      )
      const cliStatus = spawnSync(process.execPath, [CLI_BIN, 'update', '--status'], {
        cwd: xcodeHome,
        env: { ...process.env, X_CODE_HOME: xcodeHome, NO_COLOR: '1' },
        encoding: 'utf-8',
        timeout: 10_000,
      })
      expect(cliStatus.status).toBe(0)
      expect(cliStatus.stdout).toContain(`Active version:   v${VERSION}`)
      expect(cliStatus.stdout).not.toContain('evil.example.com')
    } finally {
      await mock.close()
    }
  })

  it.skipIf(process.platform === 'win32')(
    'handles SIGINT cleanly during xc update without preemptive exit(0) from interactive shutdown',
    async () => {
      // POSIX SIGINT delivery cannot be sent cleanly to a non-console child process on Windows.
      assertCliBuilt(CLI_BIN)
      let requestArrived!: () => void
      const onRequest = new Promise<void>((resolve) => {
        requestArrived = resolve
      })
      const stalled = await startMockRegistry((_req, _res) => {
        requestArrived()
      })
      try {
        const child = spawn(process.execPath, [CLI_BIN, 'update', '--check', '--registry', stalled.url], {
          cwd: xcodeHome,
          env: { ...process.env, X_CODE_HOME: xcodeHome, NO_COLOR: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (d: Buffer) => {
          stdout += d.toString('utf-8')
        })
        child.stderr.on('data', (d: Buffer) => {
          stderr += d.toString('utf-8')
        })
        await onRequest
        child.kill('SIGINT')
        const exitCode = await new Promise<number | null>((resolve) => child.once('close', resolve))
        expect(exitCode).toBe(130)
        expect(stderr).toContain('Update cancelled by user')
        expect(stdout).not.toContain('\x1b[?25h')
      } finally {
        await stalled.close()
      }
    },
  )

  it('handles /update slash command asynchronously and blocks concurrent duplicate invocations', async () => {
    const mock = await startMockRegistry((req, res) => {
      if (req.url === '/@x-code-cli/cli/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ version: VERSION }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    try {
      process.env.X_CODE_UPDATE_REGISTRY = mock.url
      const echoed: string[] = []
      const info: string[] = []
      let cleared = 0
      const inFlightRef = { current: false }
      const handleUpdate = createUpdateCommandHandler({
        echoCommand: (text) => echoed.push(text),
        addInfoMessage: (content) => info.push(content),
        clearUpdateNotice: () => cleared++,
        inFlightRef,
      })

      await handleUpdate('/update check', 'check')
      expect(echoed).toEqual(['/update check'])
      expect(info.at(-1)).toContain('up to date')
      expect(cleared).toBe(1)

      inFlightRef.current = true
      await handleUpdate('/update', '')
      expect(info.at(-1)).toContain('already running')
      inFlightRef.current = false
    } finally {
      await mock.close()
    }
  })

  it('startup checkForUpdate respects X_CODE_UPDATE_REGISTRY and points users to xc update', async () => {
    const mock = await startMockRegistry((req, res) => {
      if (req.url === '/@x-code-cli/cli/latest') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ version: '99.2.0' }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    const origIsTTY = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY')
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true })
    try {
      process.env.X_CODE_UPDATE_REGISTRY = mock.url
      const received: string[] = []
      registerUpdateHintHandler((msg) => received.push(msg))
      await checkForUpdate()
      expect(received).toHaveLength(1)
      expect(received[0]).toContain('99.2.0')
      expect(received[0]).toContain('xc update')
      expect(received[0]).not.toContain('npm install -g')
    } finally {
      if (origIsTTY) Object.defineProperty(process.stderr, 'isTTY', origIsTTY)
      else Object.defineProperty(process.stderr, 'isTTY', { value: undefined, configurable: true })
      await mock.close()
    }
  })
})
