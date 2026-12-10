// @x-code-cli/cli — Isolated staging install and pre-activation health gate.
//
// Every `xc update` installs into a throwaway staging directory and must pass
// all five verification gates BEFORE the release is promoted to `versions/`
// and pointed to by `current.json`:
//   1. Package manifest name & exact version match
//   2. Entrypoint (`dist/main.js` or legacy `dist/cli.js`) and worker files exist
//   3. On Windows x64/arm64, bundled native helpers match manifest SHA-256
//   4. Required runtime dependencies (`undici`, `node-pty`, `fs-ext-extra-prebuilt`,
//      `@vscode/ripgrep` including its `rg` binary) resolve cleanly in Node
//   5. Boot smoke test (`<entry> --version` with managed-launcher bypass) exits 0
//      and prints the exact expected version
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { CLI_PACKAGE_NAME, buildTrustedUpdateEnv } from './registry.js'

const REQUIRED_WORKERS = [
  'audio-transcribe-worker.js',
  'pdf-render-worker.js',
  'image-compress-worker.js',
  'office-xlsx-worker.js',
] as const

const WINDOWS_NATIVE_EXECUTABLES = ['xc-shell-supervisor.exe', 'xc-peer-broker.exe'] as const

export interface CommandInvocation {
  executable: string
  args: string[]
}

export interface CommandOutput {
  stdout: string
  stderr: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
}

export interface VerificationResult {
  ok: boolean
  /** Relative path inside the slot directory (e.g. `node_modules/@x-code-cli/cli/dist/main.js`). */
  entryPath?: string
  stage?: string
  reason?: string
}

function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function wrapWindowsCmd(executable: string, args: string[]): CommandInvocation {
  // Node 22 rejects direct `.cmd` spawning with EINVAL on Windows. Using an
  // encoded PowerShell command preserves spaces and Unicode cleanly.
  const script = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$ProgressPreference = 'SilentlyContinue'",
    `& ${[executable, ...args].map(powershellQuote).join(' ')}`,
    '$__ec = if ($null -ne $LASTEXITCODE) { $LASTEXITCODE } elseif ($?) { 0 } else { 1 }',
    'exit $__ec',
  ].join('\n')
  return {
    executable: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  }
}

/** Prefer the `npm-cli.js` shipped alongside `process.execPath` so updates run
 *  under the exact same Node 22+ runtime as `xc` and avoid `.cmd` shell
 *  escaping on Windows. Fall back to `npm` on PATH when unavailable. */
export function resolveNpmInvocation(
  args: string[],
  options: {
    execPath?: string
    platform?: NodeJS.Platform
    existsSync?: (p: string) => boolean
  } = {},
): CommandInvocation {
  const execPath = options.execPath ?? process.execPath
  const platform = options.platform ?? process.platform
  const exists = options.existsSync ?? fsSync.existsSync
  const binDir = path.dirname(execPath)

  const candidates =
    platform === 'win32'
      ? [path.join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
      : [
          path.resolve(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          path.resolve(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ]

  for (const npmCliJs of candidates) {
    if (exists(npmCliJs)) {
      return { executable: execPath, args: [npmCliJs, ...args] }
    }
  }

  if (platform === 'win32') {
    return wrapWindowsCmd('npm.cmd', args)
  }
  return { executable: 'npm', args }
}

function terminateChildTree(
  child: ReturnType<typeof spawn>,
  isPosixGroup: boolean,
): ReturnType<typeof setTimeout> | null {
  const pid = child.pid
  if (!pid) return null

  const fallbackKill = () => {
    try {
      child.kill()
    } catch {
      // Already exited.
    }
  }

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/T', '/F', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
      })
      // Avoid killing `child` before `taskkill /T` runs (which would orphan
      // grandchildren); fall back to `child.kill()` only if `taskkill` fails.
      killer.once('error', fallbackKill)
      killer.once('exit', (code) => {
        if (code !== 0) fallbackKill()
      })
      killer.unref()
    } catch {
      fallbackKill()
    }
    return null
  }

  const sendPosix = (sig: NodeJS.Signals) => {
    if (isPosixGroup) {
      try {
        process.kill(-pid, sig)
        return
      } catch {
        // Group may already be gone; fall back to direct child.
      }
    }
    try {
      child.kill(sig)
    } catch {
      // Already exited.
    }
  }

  sendPosix('SIGTERM')
  const force = setTimeout(() => sendPosix('SIGKILL'), 1_500)
  force.unref()
  return force
}

export function runCommand(
  invocation: CommandInvocation,
  options: {
    cwd: string
    env?: NodeJS.ProcessEnv
    timeoutMs: number
    signal?: AbortSignal
  },
): Promise<CommandOutput> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error('Update cancelled'))
      return
    }

    const usePosixGroup = process.platform !== 'win32'
    const child = spawn(invocation.executable, invocation.args, {
      cwd: options.cwd,
      env: options.env ?? buildTrustedUpdateEnv(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: usePosixGroup,
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false
    let abortDeadline: ReturnType<typeof setTimeout> | null = null
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null
    const MAX_CAPTURE = 64 * 1024

    const appendBounded = (buf: string, chunk: Buffer): string => {
      const next = buf + chunk.toString('utf-8')
      return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk)
    })

    const cleanup = () => {
      clearTimeout(timer)
      if (abortDeadline) clearTimeout(abortDeadline)
      if (forceKillTimer) clearTimeout(forceKillTimer)
      options.signal?.removeEventListener('abort', onAbort)
    }

    const onAbort = () => {
      if (aborted || settled) return
      aborted = true
      forceKillTimer = terminateChildTree(child, usePosixGroup)
      // Wait briefly for the child tree to release staging file handles (critical
      // on Windows so subsequent `fs.rm(stagingDir)` doesn't hit EBUSY).
      abortDeadline = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(options.signal?.reason ?? new Error('Update cancelled'))
      }, 3_000)
      abortDeadline.unref()
    }

    options.signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      timedOut = true
      forceKillTimer = terminateChildTree(child, usePosixGroup)
    }, options.timeoutMs)
    timer.unref()

    child.once('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(aborted ? (options.signal?.reason ?? new Error('Update cancelled')) : error)
    })

    child.once('close', (exitCode, signal) => {
      if (settled) return
      settled = true
      cleanup()
      if (aborted) {
        reject(options.signal?.reason ?? new Error('Update cancelled'))
        return
      }
      resolve({ stdout, stderr, exitCode, signal, timedOut })
    })
  })
}

function summarizeOutput(output: CommandOutput): string {
  const combined = `${output.stderr}\n${output.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-10)
    .join('\n')
  return combined || `exit code ${output.exitCode ?? 'unknown'}`
}

/** Build the child environment for staged `npm install`: excludes variables
 *  injected by untrusted project `.env` files and strips global-location/scoped
 *  registry overrides that would break staging layout or ignore `--registry`. */
export function buildNpmStagingEnv(sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = buildTrustedUpdateEnv(sourceEnv)
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase()
    if (
      lower === 'npm_config_global' ||
      lower === 'npm_config_location' ||
      lower === 'npm_config_@x-code-cli:registry'
    ) {
      delete env[key]
    }
  }
  env.npm_config_update_notifier = 'false'
  env.npm_config_fund = 'false'
  env.npm_config_audit = 'false'
  return env
}

export async function installIntoStaging(options: {
  stagingDir: string
  targetVersion: string
  registry: string
  packageSource?: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<void> {
  await fs.mkdir(options.stagingDir, { recursive: true })
  // Isolated package.json prevents npm from walking upward and mutating an
  // unrelated project's node_modules.
  await fs.writeFile(
    path.join(options.stagingDir, 'package.json'),
    JSON.stringify({ private: true, name: 'x-code-managed-install' }, null, 2) + '\n',
    'utf-8',
  )

  const spec = options.packageSource ?? `${CLI_PACKAGE_NAME}@${options.targetVersion}`
  const npmArgs = [
    'install',
    '--prefix',
    options.stagingDir,
    '--location=project',
    '--no-audit',
    '--no-fund',
    '--omit=dev',
    '--no-save',
    '--loglevel=error',
    // Pass BOTH `--registry` and the scoped `--@x-code-cli:registry` so an
    // explicit `--registry` / `X_CODE_UPDATE_REGISTRY` always overrides any
    // `@x-code-cli:registry=...` line in `~/.npmrc`.
    ...(options.packageSource ? [] : ['--registry', options.registry, `--@x-code-cli:registry=${options.registry}`]),
    spec,
  ]

  const invocation = resolveNpmInvocation(npmArgs)
  const result = await runCommand(invocation, {
    cwd: options.stagingDir,
    env: buildNpmStagingEnv(process.env),
    timeoutMs: options.timeoutMs ?? 5 * 60 * 1000,
    signal: options.signal,
  })

  if (result.timedOut) {
    throw new Error(`npm install timed out while downloading ${spec}.`)
  }
  if (result.exitCode !== 0) {
    throw new Error(`npm install failed for ${spec}:\n${summarizeOutput(result)}`)
  }
}

async function verifyWindowsNativeHelpers(distDir: string, arch: NodeJS.Architecture): Promise<string | null> {
  if (arch !== 'x64' && arch !== 'arm64') return null
  const nativeRoot = path.join(distDir, 'native', 'windows')
  const manifestPath = path.join(nativeRoot, 'manifest.json')
  let manifest: {
    artifacts?: Record<string, Record<string, { file?: string; sha256?: string } | undefined> | undefined>
  }
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, 'utf-8')) as typeof manifest
  } catch {
    return `Windows native manifest is missing or unreadable (${manifestPath})`
  }

  const archEntries = manifest.artifacts?.[arch]
  if (!archEntries) return `Windows native manifest has no ${arch} entries`

  for (const exeName of WINDOWS_NATIVE_EXECUTABLES) {
    const entry = Object.values(archEntries).find((item) => item?.file === `${arch}/${exeName}`)
    if (!entry || !entry.sha256) return `Windows native manifest is missing ${arch}/${exeName}`
    const exePath = path.join(nativeRoot, arch, exeName)
    let bytes: Buffer
    try {
      bytes = await fs.readFile(exePath)
    } catch {
      return `Windows native helper is missing: ${arch}/${exeName}`
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== entry.sha256) {
      return `Windows native helper integrity mismatch for ${arch}/${exeName}`
    }
  }
  return null
}

/** Run the full pre-activation verification suite on a staged (or existing)
 *  managed version slot before `current.json` is ever pointed at it. */
export async function verifyStagedInstallation(options: {
  slotDir: string
  expectedVersion: string
  platform?: NodeJS.Platform
  arch?: NodeJS.Architecture
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<VerificationResult> {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const pkgDir = path.join(options.slotDir, 'node_modules', '@x-code-cli', 'cli')
  const pkgJsonPath = path.join(pkgDir, 'package.json')

  // Gate 1: Manifest name & exact version
  let manifest: { name?: unknown; version?: unknown }
  try {
    manifest = JSON.parse(await fs.readFile(pkgJsonPath, 'utf-8')) as { name?: unknown; version?: unknown }
  } catch {
    return { ok: false, stage: 'manifest', reason: `Installed package.json not found at ${pkgJsonPath}` }
  }
  if (manifest.name !== CLI_PACKAGE_NAME) {
    return { ok: false, stage: 'manifest', reason: `Unexpected package name: ${String(manifest.name)}` }
  }
  if (manifest.version !== options.expectedVersion) {
    return {
      ok: false,
      stage: 'manifest',
      reason: `Installed version mismatch: expected ${options.expectedVersion}, found ${String(manifest.version)}`,
    }
  }

  // Gate 2: Entrypoint & worker files
  const distDir = path.join(pkgDir, 'dist')
  const mainPath = path.join(distDir, 'main.js')
  const legacyCliPath = path.join(distDir, 'cli.js')
  const hasMain = fsSync.existsSync(mainPath)
  const hasLegacy = fsSync.existsSync(legacyCliPath)
  if (!hasMain && !hasLegacy) {
    return { ok: false, stage: 'entry', reason: `Missing CLI entrypoint under ${distDir}` }
  }
  const entryRel = hasMain
    ? path.posix.join('node_modules', '@x-code-cli', 'cli', 'dist', 'main.js')
    : path.posix.join('node_modules', '@x-code-cli', 'cli', 'dist', 'cli.js')
  const entryAbs = hasMain ? mainPath : legacyCliPath

  if (hasMain) {
    for (const worker of REQUIRED_WORKERS) {
      if (!fsSync.existsSync(path.join(distDir, worker))) {
        return { ok: false, stage: 'workers', reason: `Missing required worker bundle: dist/${worker}` }
      }
    }
  }

  // Gate 3: Windows native helper integrity
  if (platform === 'win32') {
    const nativeErr = await verifyWindowsNativeHelpers(distDir, arch)
    if (nativeErr) {
      return { ok: false, stage: 'windows-native', reason: nativeErr }
    }
  }

  const trustedEnv = buildTrustedUpdateEnv(process.env)

  // Gate 4: Critical runtime dependencies & ripgrep binary resolution
  const depProbeScript = `
    const fs = require('node:fs');
    const path = require('node:path');
    const { createRequire } = require('node:module');
    const req = createRequire(${JSON.stringify(pkgJsonPath)});
    for (const dep of ['undici', 'node-pty', 'fs-ext-extra-prebuilt', '@vscode/ripgrep']) {
      req.resolve(dep);
    }
    const rg = req('@vscode/ripgrep');
    if (!rg || typeof rg.rgPath !== 'string' || !fs.existsSync(rg.rgPath)) {
      throw new Error('ripgrep binary is missing after install: ' + (rg && rg.rgPath));
    }
    if (process.platform !== 'win32') {
      const ptyPkg = path.dirname(req.resolve('node-pty/package.json'));
      const helper = path.join(ptyPkg, 'prebuilds', process.platform + '-' + process.arch, 'spawn-helper');
      if (fs.existsSync(helper)) {
        try { fs.chmodSync(helper, 0o755); } catch {}
      }
    }
    process.stdout.write('deps-ok');
  `
  const depResult = await runCommand(
    { executable: process.execPath, args: ['-e', depProbeScript] },
    {
      cwd: options.slotDir,
      env: trustedEnv,
      timeoutMs: options.timeoutMs ?? 20_000,
      signal: options.signal,
    },
  )
  if (depResult.timedOut || depResult.exitCode !== 0 || !depResult.stdout.includes('deps-ok')) {
    return {
      ok: false,
      stage: 'dependencies',
      reason: `Runtime dependency verification failed:\n${summarizeOutput(depResult)}`,
    }
  }

  // Gate 5: Boot smoke check (`--version`) using isolated temp X_CODE_HOME
  const probeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-update-probe-'))
  try {
    const bootResult = await runCommand(
      { executable: process.execPath, args: [entryAbs, '--version'] },
      {
        cwd: options.slotDir,
        env: {
          ...trustedEnv,
          X_CODE_HOME: probeHome,
          X_CODE_NO_MANAGED_LAUNCH: '1',
          NO_COLOR: '1',
          FORCE_COLOR: '0',
        },
        timeoutMs: options.timeoutMs ?? 20_000,
        signal: options.signal,
      },
    )
    if (bootResult.timedOut) {
      return { ok: false, stage: 'boot', reason: 'Staged CLI timed out on --version smoke check' }
    }
    if (bootResult.exitCode !== 0) {
      return {
        ok: false,
        stage: 'boot',
        reason: `Staged CLI exited with code ${bootResult.exitCode}:\n${summarizeOutput(bootResult)}`,
      }
    }
    const reported = bootResult.stdout.trim()
    if (reported !== options.expectedVersion) {
      return {
        ok: false,
        stage: 'boot',
        reason: `Staged CLI reported version "${reported}" instead of "${options.expectedVersion}"`,
      }
    }
  } finally {
    await fs.rm(probeHome, { recursive: true, force: true }).catch(() => {})
  }

  return { ok: true, entryPath: entryRel }
}
