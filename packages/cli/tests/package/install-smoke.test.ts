import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

import { TINY_VORBIS_EXPECTED, makeTinyM4aBuffer, makeTinyVorbisBuffer } from '../../../core/tests/helpers/audio.js'
import { makePdfBuffer } from '../../../core/tests/helpers/pdf.js'
import { REPO_ROOT, createTestWorkspace, isolatedCliEnv, listFilesRecursively } from '../fixtures/cli-test-helpers.js'
import { startFakeProvider } from '../fixtures/fake-provider-server.js'

interface CommandResult {
  stdout: string
  stderr: string
  exitCode: number | null
}

interface TarEntry {
  name: string
  data: Buffer
}

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm'

let suiteRoot = ''
let packDir = ''
let installPrefix = ''
let tarballPath = ''
let installedCliJs = ''

function powershellQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function commandInvocation(executable: string, args: string[]): { executable: string; args: string[] } {
  if (process.platform !== 'win32' || !executable.toLowerCase().endsWith('.cmd')) return { executable, args }

  // Node 22 rejects direct .cmd spawning with EINVAL on Windows. An encoded
  // PowerShell invocation preserves spaces and Unicode without cmd.exe's
  // nested quoting ambiguities.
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

function command(
  executable: string,
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const invocation = commandInvocation(executable, args)
    const child = spawn(invocation.executable, invocation.args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (value: Buffer) => {
      stdout += value.toString('utf-8')
    })
    child.stderr.on('data', (value: Buffer) => {
      stderr += value.toString('utf-8')
    })
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      setTimeout(() => child.kill('SIGKILL'), 2000).unref()
    }, options.timeoutMs ?? 120_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('close', (exitCode) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, exitCode })
    })
  })
}

function readTarEntries(buffer: Buffer): TarEntry[] {
  const tar = gunzipSync(buffer)
  const entries: TarEntry[] = []
  let offset = 0
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (header.every((value) => value === 0)) break
    const text = (start: number, end: number) => header.subarray(start, end).toString('utf-8').replace(/\0.*$/s, '')
    const name = text(0, 100)
    const prefix = text(345, 500)
    const size = Number.parseInt(text(124, 136).trim() || '0', 8)
    const fullName = prefix ? `${prefix}/${name}` : name
    const dataStart = offset + 512
    entries.push({ name: fullName, data: tar.subarray(dataStart, dataStart + size) })
    offset = dataStart + Math.ceil(size / 512) * 512
  }
  return entries
}

beforeAll(async () => {
  suiteRoot = await fs.mkdtemp(path.join(process.env.TMPDIR ?? process.env.TEMP ?? '/tmp', 'xc-package-smoke-'))
  packDir = path.join(suiteRoot, 'packed artifacts')
  installPrefix = path.join(suiteRoot, 'npm prefix')
  const packageStage = path.join(suiteRoot, 'package source')
  await fs.mkdir(packDir, { recursive: true })
  await fs.mkdir(packageStage, { recursive: true })

  const cliPackageRoot = path.join(REPO_ROOT, 'packages', 'cli')
  await Promise.all([
    fs.copyFile(path.join(cliPackageRoot, 'package.json'), path.join(packageStage, 'package.json')),
    fs.cp(path.join(cliPackageRoot, 'dist'), path.join(packageStage, 'dist'), { recursive: true }),
  ])

  const packed = await command(npmCommand, ['pack', '--ignore-scripts', '--pack-destination', packDir], {
    cwd: packageStage,
  })
  if (packed.exitCode !== 0) throw new Error(`npm pack failed\n${packed.stdout}\n${packed.stderr}`)
  const tarballs = (await fs.readdir(packDir)).filter((name) => name.endsWith('.tgz'))
  if (tarballs.length !== 1) throw new Error(`Expected one CLI tarball, found: ${tarballs.join(', ')}`)
  tarballPath = path.join(packDir, tarballs[0]!)

  const installed = await command(
    npmCommand,
    ['install', '--no-audit', '--no-fund', '--prefix', installPrefix, tarballPath],
    {
      cwd: suiteRoot,
      timeoutMs: 180_000,
    },
  )
  if (installed.exitCode !== 0) throw new Error(`npm install failed\n${installed.stdout}\n${installed.stderr}`)
  installedCliJs = path.join(installPrefix, 'node_modules', '@x-code-cli', 'cli', 'dist', 'cli.js')
})

afterAll(async () => {
  if (suiteRoot) await fs.rm(suiteRoot, { recursive: true, force: true })
})

describe('published CLI tarball', () => {
  it('contains the built CLI but no source, sessions, logs, tests, or secrets', async () => {
    const entries = readTarEntries(await fs.readFile(tarballPath))
    const names = entries.map((entry) => entry.name)

    expect(names).toContain('package/package.json')
    expect(names).toContain('package/dist/cli.js')
    expect(names).toContain('package/dist/main.js')
    expect(names).toContain('package/dist/audio-transcribe-worker.js')
    expect(names).toContain('package/dist/pdf-render-worker.js')
    expect(names).toContain('package/dist/image-compress-worker.js')
    expect(names).toContain('package/dist/office-xlsx-worker.js')

    // Standalone launcher must stay lightweight and depend only on Node built-ins.
    const launcherEntry = entries.find((entry) => entry.name === 'package/dist/cli.js')!
    expect(launcherEntry.data.byteLength).toBeLessThan(32 * 1024)
    const launcherSource = launcherEntry.data.toString('utf-8')
    const staticImports = [...launcherSource.matchAll(/from\s*["']([^"']+)["']/g)].map((m) => m[1]!)
    expect(staticImports.every((specifier) => specifier.startsWith('node:'))).toBe(true)
    expect(names.some((name) => /(?:^|\/)src\//.test(name))).toBe(false)
    expect(names.some((name) => /(?:^|\/)tests?\//.test(name))).toBe(false)
    expect(names.some((name) => /(?:^|\/)(?:\.env|sessions?|logs?)(?:\/|$)/.test(name))).toBe(false)
    expect(names.some((name) => name.includes('packages/core'))).toBe(false)

    const manifest = JSON.parse(
      entries.find((entry) => entry.name === 'package/package.json')!.data.toString('utf-8'),
    ) as {
      files?: string[]
      dependencies?: Record<string, string>
      optionalDependencies?: Record<string, string>
    }
    expect(manifest.files).toEqual(['dist'])
    expect(manifest.dependencies?.['@napi-rs/canvas']).toBe('0.1.80')
    expect(manifest.dependencies?.['node-pty']).toBe('^1.1.0')
    expect(manifest.dependencies?.['pdf-parse']).toBe('2.4.5')
    expect(manifest.dependencies?.['music-metadata']).toBeUndefined()
    expect(manifest.dependencies?.['tesseract.js']).toBe('7.0.0')
    expect(manifest.optionalDependencies?.['@fugood/whisper.node']).toBe('1.1.1')
    expect(manifest.optionalDependencies?.['@napi-audio/decoder']).toBe('0.1.0')
  })

  it('installs and loads the optional Whisper runtime for a normal CLI installation', async () => {
    const packageJson = path.join(path.dirname(path.dirname(installedCliJs)), 'package.json')
    const script = `
      const { createRequire } = require('node:module')
      const requireFromCli = createRequire(${JSON.stringify(packageJson)})
      const whisper = requireFromCli('@fugood/whisper.node')
      const timer = setTimeout(() => { console.error('Whisper runtime timeout'); process.exit(1) }, 15000)
      whisper.loadWhisperModule().then(() => {
        clearTimeout(timer)
        process.stdout.write('package-whisper-runtime-loaded')
      }).catch((error) => {
        clearTimeout(timer)
        console.error(error?.stack || error)
        process.exit(1)
      })
    `
    const result = await command(process.execPath, ['-e', script], { cwd: suiteRoot, timeoutMs: 20_000 })
    if (result.exitCode !== 0) throw new Error(`Installed Whisper runtime was not resolvable:\n${result.stderr}`)
    expect(result.stdout).toContain('package-whisper-runtime-loaded')
  })

  it('loads native Whisper and the packaged bounded audio decoders through the isolated process entry', async () => {
    const workerPath = path.join(path.dirname(installedCliJs), 'audio-transcribe-worker.js')
    const audioPath = path.join(suiteRoot, 'metadata smoke.wav')
    const pcmPath = path.join(suiteRoot, 'metadata smoke.pcm')
    const flacPath = path.join(suiteRoot, 'metadata smoke.flac')
    const flacPcmPath = path.join(suiteRoot, 'metadata smoke flac.pcm')
    const vorbisPath = path.join(suiteRoot, 'metadata smoke.ogg')
    const vorbisPcmPath = path.join(suiteRoot, 'metadata smoke vorbis.pcm')
    const m4aPath = path.join(suiteRoot, 'metadata smoke.m4a')
    const m4aPcmPath = path.join(suiteRoot, 'metadata smoke m4a.pcm')
    const frames = 1_600
    const wav = Buffer.alloc(44 + frames * 2)
    wav.write('RIFF', 0, 'ascii')
    wav.writeUInt32LE(wav.length - 8, 4)
    wav.write('WAVEfmt ', 8, 'ascii')
    wav.writeUInt32LE(16, 16)
    wav.writeUInt16LE(1, 20)
    wav.writeUInt16LE(1, 22)
    wav.writeUInt32LE(16_000, 24)
    wav.writeUInt32LE(32_000, 28)
    wav.writeUInt16LE(2, 32)
    wav.writeUInt16LE(16, 34)
    wav.write('data', 36, 'ascii')
    wav.writeUInt32LE(frames * 2, 40)
    const flac = Buffer.from(
      'ZkxhQwAAACISABIAAAALAAANAfQA8AAAH0Ae4Bk2cWCcfWPP6JuSCtMThAAANgUAAABBcHBsZQEAAAAlAAAAV0FWRUZPUk1BVEVYVEVOU0lCTEVfQ0hBTk5FTF9NQVNLPTB4NP/4VAgArQAAANVn//h0CAENP6oAAAAw/A==',
      'base64',
    )
    await Promise.all([
      fs.writeFile(audioPath, wav),
      fs.writeFile(flacPath, flac),
      fs.writeFile(vorbisPath, makeTinyVorbisBuffer()),
      fs.writeFile(m4aPath, makeTinyM4aBuffer()),
    ])
    const script = `
      const { fork } = require('node:child_process')
      const child = fork(${JSON.stringify(workerPath)}, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
      const timer = setTimeout(() => { child.kill('SIGKILL'); console.error('Whisper process timeout'); process.exit(1) }, 15000)
      child.stderr.on('data', (chunk) => process.stderr.write(chunk))
      child.once('error', (error) => { clearTimeout(timer); console.error(error); process.exit(1) })
      child.on('message', (message) => {
        if (message.type === 'error') {
          clearTimeout(timer)
          console.error(message.error)
          child.kill('SIGKILL')
          process.exit(1)
        }
        if (message.id === 1 && message.type === 'ready') {
          setImmediate(() => child.send({
            id: 2,
            type: 'prepare-audio',
            filePath: ${JSON.stringify(audioPath)},
            pcmPath: ${JSON.stringify(pcmPath)},
          }))
          return
        }
        if (message.id === 2 && message.type === 'audio-prepared') {
          if (Math.abs(message.metadata.durationSeconds - 0.1) > 0.01) process.exit(1)
          if (require('node:fs').statSync(${JSON.stringify(pcmPath)}).size !== ${frames * 2}) process.exit(1)
          child.send({
            id: 4,
            type: 'prepare-audio',
            filePath: ${JSON.stringify(flacPath)},
            pcmPath: ${JSON.stringify(flacPcmPath)},
          })
          return
        }
        if (message.id === 4 && message.type === 'audio-prepared') {
          if (message.metadata.codec !== 'FLAC') process.exit(1)
          if (require('node:fs').statSync(${JSON.stringify(flacPcmPath)}).size !== 18432) process.exit(1)
          child.send({
            id: 5,
            type: 'prepare-audio',
            filePath: ${JSON.stringify(vorbisPath)},
            pcmPath: ${JSON.stringify(vorbisPcmPath)},
          })
          return
        }
        if (message.id === 5 && message.type === 'audio-prepared') {
          if (message.metadata.codec !== 'Vorbis' || message.metadata.container !== 'Ogg') process.exit(1)
          if (message.metadata.numberOfChannels !== ${TINY_VORBIS_EXPECTED.numberOfChannels}) process.exit(1)
          if (message.metadata.sampleRate !== ${TINY_VORBIS_EXPECTED.sampleRate}) process.exit(1)
          if (Math.abs(message.metadata.durationSeconds - ${TINY_VORBIS_EXPECTED.durationSeconds}) > 1e-9) process.exit(1)
          if (require('node:fs').statSync(${JSON.stringify(vorbisPcmPath)}).size !== ${TINY_VORBIS_EXPECTED.pcmBytes}) process.exit(1)
          child.send({
            id: 6,
            type: 'prepare-audio',
            filePath: ${JSON.stringify(m4aPath)},
            pcmPath: ${JSON.stringify(m4aPcmPath)},
          })
          return
        }
        if (message.id === 6 && message.type === 'audio-prepared') {
          if (message.metadata.codec !== 'AAC' || message.metadata.container !== 'MPEG-4') process.exit(1)
          if (message.metadata.numberOfChannels !== 1 || message.metadata.sampleRate !== 16000) process.exit(1)
          if (require('node:fs').statSync(${JSON.stringify(m4aPcmPath)}).size !== 8192) process.exit(1)
          child.send({ id: 3, type: 'shutdown' })
        }
      })
      child.once('spawn', () => child.send({ id: 1, type: 'probe' }))
      child.once('exit', (code) => {
        clearTimeout(timer)
        if (code !== 0) process.exit(1)
        process.stdout.write('package-whisper-process-started')
      })
    `
    const result = await command(process.execPath, ['-e', script], { cwd: suiteRoot, timeoutMs: 20_000 })
    if (result.exitCode !== 0) throw new Error(`Installed Whisper process failed:\n${result.stderr}`)
    expect(result.stdout).toContain('package-whisper-process-started')
  })

  it('starts the Tesseract Node worker from the isolated installation', async () => {
    const packageJson = path.join(path.dirname(path.dirname(installedCliJs)), 'package.json')
    const script = `
      const { createRequire } = require('node:module')
      const requireFromCli = createRequire(${JSON.stringify(packageJson)})
      const { createWorker } = requireFromCli('tesseract.js')
      const timer = setTimeout(() => { console.error('Tesseract worker timeout'); process.exit(1) }, 30000)
      createWorker([], 1).then(async (worker) => {
        clearTimeout(timer)
        await worker.terminate()
        process.stdout.write('package-tesseract-worker-started')
      }).catch((error) => {
        clearTimeout(timer)
        console.error(error?.stack || error)
        process.exit(1)
      })
    `
    const result = await command(process.execPath, ['-e', script], { cwd: suiteRoot, timeoutMs: 40_000 })
    if (result.exitCode !== 0) throw new Error(`Installed Tesseract worker failed:\n${result.stdout}\n${result.stderr}`)
    expect(result.stdout).toContain('package-tesseract-worker-started')
  })

  it('renders a PDF page through the worker from the isolated installation', async () => {
    const pdfPath = path.join(suiteRoot, 'worker smoke.pdf')
    const workerPath = path.join(path.dirname(installedCliJs), 'pdf-render-worker.js')
    await fs.writeFile(pdfPath, makePdfBuffer([{ text: 'Installed package PDF worker smoke test' }]))
    const script = `
      const fs = require('node:fs')
      const { fork } = require('node:child_process')
      const { Worker } = require('node:worker_threads')
      const childMode = process.platform === 'win32'
      const worker = childMode
        ? fork(${JSON.stringify(workerPath)}, [], {
            execArgv: ['--max-old-space-size=512'],
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
          })
        : new Worker(${JSON.stringify(workerPath)})
      const postMessage = (message, transferList = []) => {
        if (childMode) worker.send(message)
        else worker.postMessage(message, transferList)
      }
      const timer = setTimeout(() => { console.error('worker timeout'); process.exit(1) }, 30000)
      const fail = (error) => { clearTimeout(timer); console.error(error?.stack || error); process.exit(1) }
      let destroyAcknowledged = false
      worker.on('error', fail)
      worker.on('exit', (code) => {
        clearTimeout(timer)
        if (!destroyAcknowledged || code !== 0) return fail(new Error('PDF worker did not exit cleanly after destroy'))
        process.stdout.write('package-pdf-rendered', () => process.exit(0))
      })
      worker.on('message', (response) => {
        if (!response.ok) return fail(new Error(response.error))
        if (response.result.type === 'init') {
          if (response.result.totalPages !== 1) return fail(new Error('wrong page count'))
          postMessage({ id: 2, type: 'render', pageNumber: 1, desiredWidth: 320, maxPixels: 1000000 })
          return
        }
        if (response.result.type === 'render') {
          const png = Buffer.from(response.result.data)
          if (!png.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return fail(new Error('not PNG'))
          postMessage({ id: 3, type: 'destroy' })
          return
        }
        destroyAcknowledged = true
      })
      const bytes = Uint8Array.from(fs.readFileSync(${JSON.stringify(pdfPath)}))
      postMessage({ id: 1, type: 'init', data: bytes.buffer }, [bytes.buffer])
    `
    const result = await command(process.execPath, ['-e', script], { cwd: suiteRoot, timeoutMs: 40_000 })
    if (result.exitCode !== 0) throw new Error(`Installed PDF worker failed:\n${result.stdout}\n${result.stderr}`)
    expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('package-pdf-rendered') })
  })

  it('normalizes a BMP through the image worker from the isolated installation', async () => {
    const workerPath = path.join(path.dirname(installedCliJs), 'image-compress-worker.js')
    const bitmap = Buffer.alloc(58)
    bitmap.write('BM', 0, 'ascii')
    bitmap.writeUInt32LE(bitmap.length, 2)
    bitmap.writeUInt32LE(54, 10)
    bitmap.writeUInt32LE(40, 14)
    bitmap.writeInt32LE(1, 18)
    bitmap.writeInt32LE(1, 22)
    bitmap.writeUInt16LE(1, 26)
    bitmap.writeUInt16LE(24, 28)
    bitmap.writeUInt32LE(4, 34)
    bitmap.set([0, 0, 255, 0], 54)
    const script = `
      const { Worker } = require('node:worker_threads')
      const bytes = Uint8Array.from(Buffer.from(${JSON.stringify(bitmap.toString('base64'))}, 'base64'))
      const worker = new Worker(${JSON.stringify(workerPath)}, {
        workerData: { data: bytes.buffer, mimeType: 'image/bmp', maxEdge: 2000, byteBudget: 3932160 },
        transferList: [bytes.buffer],
      })
      const timer = setTimeout(() => { console.error('worker timeout'); process.exit(1) }, 30000)
      worker.on('error', (error) => { clearTimeout(timer); console.error(error); process.exit(1) })
      let resultReceived = false
      worker.on('exit', (code) => {
        clearTimeout(timer)
        if (!resultReceived || code !== 0) process.exit(1)
        process.stdout.write('package-image-normalized', () => process.exit(0))
      })
      worker.on('message', (response) => {
        if (!response.ok) { console.error(response.error); process.exit(1) }
        const png = Buffer.from(response.result.data)
        if (response.result.mimeType !== 'image/png' || !png.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) process.exit(1)
        resultReceived = true
      })
    `
    const result = await command(process.execPath, ['-e', script], { cwd: suiteRoot, timeoutMs: 40_000 })
    if (result.exitCode !== 0) throw new Error(`Installed image worker failed:\n${result.stdout}\n${result.stderr}`)
    expect(result.stdout).toContain('package-image-normalized')
  })

  it('parses a validated XLSX through the worker from the isolated installation', async () => {
    const requireFromCore = createRequire(path.join(REPO_ROOT, 'packages', 'core', 'package.json'))
    const { strToU8, zipSync } = requireFromCore('fflate') as {
      strToU8(value: string): Uint8Array
      zipSync(files: Record<string, Uint8Array>): Uint8Array
    }
    const workbookPath = path.join(suiteRoot, 'worker smoke.xlsx')
    const workerPath = path.join(path.dirname(installedCliJs), 'office-xlsx-worker.js')
    await fs.writeFile(
      workbookPath,
      Buffer.from(
        zipSync({
          'xl/workbook.xml': strToU8(
            '<?xml version="1.0"?><workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Data" sheetId="1" r:id="rId1"/></sheets></workbook>',
          ),
          'xl/_rels/workbook.xml.rels': strToU8(
            '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
          ),
          'xl/worksheets/sheet1.xml': strToU8(
            '<?xml version="1.0"?><worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>package xlsx ok</t></is></c></row></sheetData></worksheet>',
          ),
        }),
      ),
    )
    const script = `
      import fs from 'node:fs'
      import { Worker } from 'node:worker_threads'
      const bytes = Uint8Array.from(fs.readFileSync(${JSON.stringify(workbookPath)}))
      const worker = new Worker(${JSON.stringify(workerPath)}, {
        execArgv: [],
        workerData: { archive: bytes.buffer },
        transferList: [bytes.buffer],
      })
      const timer = setTimeout(() => { console.error('worker timeout'); process.exit(1) }, 30000)
      worker.on('error', (error) => { clearTimeout(timer); console.error(error); process.exit(1) })
      worker.on('message', (response) => {
        clearTimeout(timer)
        if (!response.ok) { console.error(response.error); process.exit(1) }
        if (!response.text?.includes('--- Sheet: Data ---\\npackage xlsx ok')) process.exit(1)
        process.stdout.write('package-xlsx-parsed')
      })
    `
    const result = await command(process.execPath, ['--input-type=module', '-e', script], {
      cwd: suiteRoot,
      timeoutMs: 40_000,
    })
    if (result.exitCode !== 0) throw new Error(`Installed XLSX worker failed:\n${result.stdout}\n${result.stderr}`)
    expect(result.stdout).toContain('package-xlsx-parsed')
  })

  it('contains hash-verified Windows helpers for x64 and arm64', async () => {
    const entries = readTarEntries(await fs.readFile(tarballPath))
    const byName = new Map(entries.map((entry) => [entry.name, entry.data]))
    const manifestBytes = byName.get('package/dist/native/windows/manifest.json')
    expect(manifestBytes).toBeDefined()
    const manifest = JSON.parse(manifestBytes!.toString('utf-8')) as {
      manifestVersion: number
      artifacts: Record<
        string,
        Record<string, { file: string; protocolVersion: number; sha256: string; sourceSha256: string }>
      >
    }

    expect(manifest.manifestVersion).toBe(2)
    for (const arch of ['x64', 'arm64']) {
      for (const [artifactName, protocolVersion] of [
        ['shellSupervisor', 2],
        ['peerBroker', 2],
      ] as const) {
        const artifact = manifest.artifacts[arch]![artifactName]!
        const bytes = byName.get(`package/dist/native/windows/${artifact.file}`)
        expect(bytes, `missing ${arch} Windows ${artifactName}`).toBeDefined()
        expect(artifact.protocolVersion).toBe(protocolVersion)
        expect(artifact.sourceSha256).toMatch(/^[a-f0-9]{64}$/)
        expect(createHash('sha256').update(bytes!).digest('hex')).toBe(artifact.sha256)
      }
    }
  })

  it('installs both bin aliases and runs version/help outside the repository', async () => {
    const cwd = path.join(suiteRoot, '外部 project with spaces')
    await fs.mkdir(cwd, { recursive: true })
    const binDir = path.join(installPrefix, 'node_modules', '.bin')
    const suffix = process.platform === 'win32' ? '.cmd' : ''
    const xc = path.join(binDir, `xc${suffix}`)
    const xCode = path.join(binDir, `x-code${suffix}`)

    await expect(fs.access(xc)).resolves.toBeUndefined()
    await expect(fs.access(xCode)).resolves.toBeUndefined()
    const isolatedEnv = { ...process.env, X_CODE_NO_MANAGED_LAUNCH: '1' }
    const version = await command(xc, ['--version'], { cwd, env: isolatedEnv })
    const help = await command(xCode, ['--help'], { cwd, env: isolatedEnv })
    const manifest = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'packages', 'cli', 'package.json'), 'utf-8'),
    ) as {
      version: string
    }
    expect(version).toMatchObject({ exitCode: 0, stdout: expect.stringContaining(manifest.version) })
    expect(help).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('Options:') })
    expect(help.stderr).not.toMatch(/API key/i)
  })

  it('installs and loads the native PTY dependency outside the repository', async () => {
    const script = `
      const { createRequire } = require('node:module')
      const load = createRequire(${JSON.stringify(installedCliJs)})
      const pty = load('node-pty')
      if (typeof pty.spawn !== 'function') process.exit(1)
      process.stdout.write('package-pty-loaded')
    `
    const result = await command(process.execPath, ['-e', script], { cwd: suiteRoot, timeoutMs: 20_000 })

    expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('package-pty-loaded') })
  })

  it('runs a fake-provider print task from the installed package', async () => {
    const provider = await startFakeProvider([{ type: 'completion', text: 'installed-package-ok' }])
    const workspace = await createTestWorkspace('xc-installed-task-')
    try {
      const result = await command(
        process.execPath,
        [installedCliJs, '--print', '--no-plugins', '--no-hooks', '--max-turns', '2', 'hi'],
        { cwd: workspace.cwd, env: isolatedCliEnv(workspace, provider) },
      )
      expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('installed-package-ok') })
      expect(provider.requests()).toHaveLength(1)
      expect(provider.requests()[0]).toMatchObject({ model: 'test-model', authorizationPresent: true })
    } finally {
      await provider.close()
      await workspace.cleanup()
    }
  })

  it('executes a tty shell tool through the bundled provider', async () => {
    const provider = await startFakeProvider([
      { type: 'tool-call', name: 'shell', input: { command: 'node --version', tty: true } },
      { type: 'completion', text: 'installed-pty-tool-ok' },
    ])
    const workspace = await createTestWorkspace('xc-installed-pty-tool-')
    try {
      const result = await command(
        process.execPath,
        [installedCliJs, '--print', '--trust', '--no-plugins', '--no-hooks', '--max-turns', '3', 'run a tty command'],
        { cwd: workspace.cwd, env: isolatedCliEnv(workspace, provider), timeoutMs: 30_000 },
      )
      expect(result).toMatchObject({ exitCode: 0, stdout: expect.stringContaining('installed-pty-tool-ok') })
      const requests = provider.mainRequests()
      expect(requests).toHaveLength(2)
      const observedToolResult = JSON.stringify(requests[1]!.messages)
      expect(observedToolResult).toContain(process.version)
      expect(observedToolResult).toContain('Chunk ID:')
      expect(observedToolResult).toContain('Process exited with code 0')
      expect(observedToolResult).not.toMatch(/supervisor artifact|protocol (?:error|mismatch)/i)
    } finally {
      await provider.close()
      await workspace.cleanup()
    }
  })

  it('returns an actionable non-zero error in print mode when no API key is configured', async () => {
    const workspace = await createTestWorkspace('xc-installed-no-key-')
    try {
      const result = await command(process.execPath, [installedCliJs, '--print', '--no-plugins', '--no-hooks', 'hi'], {
        cwd: workspace.cwd,
        env: isolatedCliEnv(workspace),
      })
      expect(result.exitCode).toBe(1)
      expect(result.stderr).toMatch(/No API key found|Set at least one provider API key/i)
      expect(result.stderr).not.toMatch(/Fatal error|\n\s+at\s/)
    } finally {
      await workspace.cleanup()
    }
  })

  it('keeps first-run state inside X_CODE_HOME without creating <cwd>/.x-code or modifying .gitignore', async () => {
    const provider = await startFakeProvider([{ type: 'completion', text: 'first-run-ok' }])
    const workspace = await createTestWorkspace('xc-first-run-中文 space-')
    try {
      const gitignorePath = path.join(workspace.cwd, '.gitignore')
      await fs.writeFile(gitignorePath, 'node_modules\n', 'utf-8')
      const beforeRepoFiles = await listFilesRecursively(path.join(REPO_ROOT, 'packages', 'cli', 'src'))
      const result = await command(
        process.execPath,
        [installedCliJs, '--print', '--no-plugins', '--no-hooks', '--max-turns', '2', 'hi'],
        { cwd: workspace.cwd, env: isolatedCliEnv(workspace, provider) },
      )
      const afterRepoFiles = await listFilesRecursively(path.join(REPO_ROOT, 'packages', 'cli', 'src'))
      const workspaceFiles = await listFilesRecursively(workspace.cwd)

      expect(result.exitCode).toBe(0)
      expect(result.stderr).not.toMatch(/module not found|ERR_MODULE_NOT_FOUND/i)
      expect(afterRepoFiles).toEqual(beforeRepoFiles)
      expect(
        workspaceFiles.some((name) => name.startsWith('.x-code-home/projects/') && name.includes('/sessions/')),
      ).toBe(true)
      expect(workspaceFiles.some((name) => name.startsWith('.x-code/'))).toBe(false)
      await expect(fs.readFile(gitignorePath, 'utf-8')).resolves.toBe('node_modules\n')
    } finally {
      await provider.close()
      await workspace.cleanup()
    }
  })

  it('self-updates via xc update into an isolated slot without touching the installed global package and rolls back cleanly', async () => {
    const workspace = await createTestWorkspace('xc-packaged-update-')
    const v99Stage = path.join(workspace.cwd, 'v99-stage')
    const v99PackDir = path.join(workspace.cwd, 'v99-pack')
    let server: http.Server | null = null

    try {
      const cliPackageRoot = path.join(REPO_ROOT, 'packages', 'cli')
      const origManifest = JSON.parse(await fs.readFile(path.join(cliPackageRoot, 'package.json'), 'utf-8')) as Record<
        string,
        unknown
      >
      const origVersion = String(origManifest.version)
      const nextVersion = '99.0.0'

      await fs.mkdir(v99Stage, { recursive: true })
      await fs.mkdir(v99PackDir, { recursive: true })
      await fs.writeFile(
        path.join(v99Stage, 'package.json'),
        JSON.stringify({ ...origManifest, version: nextVersion }, null, 2) + '\n',
        'utf-8',
      )
      await fs.cp(path.join(cliPackageRoot, 'dist'), path.join(v99Stage, 'dist'), { recursive: true })

      const packed = await command(npmCommand, ['pack', '--ignore-scripts', '--pack-destination', v99PackDir], {
        cwd: v99Stage,
      })
      if (packed.exitCode !== 0) throw new Error(`npm pack v99 failed\n${packed.stdout}\n${packed.stderr}`)
      const tgzName = (await fs.readdir(v99PackDir)).find((name) => name.endsWith('.tgz'))!
      const tgzBytes = await fs.readFile(path.join(v99PackDir, tgzName))
      const shasum = createHash('sha1').update(tgzBytes).digest('hex')
      const integrity = `sha512-${createHash('sha512').update(tgzBytes).digest('base64')}`

      const upstreamRegistryResult = await command(npmCommand, ['config', 'get', 'registry'], { cwd: workspace.cwd })
      const upstreamRegistry = (upstreamRegistryResult.stdout.trim() || 'https://registry.npmjs.org').replace(
        /\/+$/,
        '',
      )

      server = http.createServer((req, res) => {
        const reqPath = req.url ?? '/'
        const port = (server!.address() as { port: number }).port
        const versionDoc = {
          ...origManifest,
          version: nextVersion,
          dist: {
            shasum,
            integrity,
            tarball: `http://127.0.0.1:${port}/tarballs/${tgzName}`,
          },
        }
        if (reqPath === '/@x-code-cli/cli/latest' || reqPath === `/@x-code-cli/cli/${nextVersion}`) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify(versionDoc))
          return
        }
        if (reqPath === '/@x-code-cli%2fcli' || reqPath === '/@x-code-cli/cli') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              name: '@x-code-cli/cli',
              'dist-tags': { latest: nextVersion },
              versions: { [nextVersion]: versionDoc },
            }),
          )
          return
        }
        if (reqPath === `/tarballs/${tgzName}`) {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': tgzBytes.length })
          res.end(tgzBytes)
          return
        }
        res.writeHead(302, { Location: `${upstreamRegistry}${reqPath}` })
        res.end()
      })
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
      const registryUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`

      const installedPkgRoot = path.dirname(path.dirname(installedCliJs))
      const beforeInstalledFiles = await listFilesRecursively(installedPkgRoot)

      // Preserve host proxy env (if any) so transitive npm lookups work behind corporate/local proxies.
      const proxyPass: NodeJS.ProcessEnv = {}
      for (const key of [
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'NO_PROXY',
        'http_proxy',
        'https_proxy',
        'all_proxy',
        'no_proxy',
        'GITHUB_TOKEN',
        'HOME',
      ]) {
        if (process.env[key] !== undefined) proxyPass[key] = process.env[key]
      }
      const env = isolatedCliEnv(workspace, undefined, {
        ...proxyPass,
        X_CODE_UPDATE_REGISTRY: registryUrl,
        npm_config_prefer_offline: 'true',
      })

      // 1. Before update, installed CLI reports original version.
      const beforeVer = await command(process.execPath, [installedCliJs, '--version'], { cwd: workspace.cwd, env })
      expect(beforeVer).toMatchObject({ exitCode: 0 })
      expect(beforeVer.stdout.trim()).toBe(origVersion)

      // 2. Run real `xc update` against the local mock registry.
      const updated = await command(process.execPath, [installedCliJs, 'update'], {
        cwd: workspace.cwd,
        env,
        timeoutMs: 180_000,
      })
      if (updated.exitCode !== 0) {
        throw new Error(`xc update failed:\nSTDOUT:\n${updated.stdout}\nSTDERR:\n${updated.stderr}`)
      }
      expect(updated.stdout).toContain(`v${origVersion}`)
      expect(updated.stdout).toContain(`v${nextVersion}`)
      expect(updated.stdout).toContain('Running xc sessions are unaffected')

      // 3. Original installed package directory was NEVER modified in place.
      const afterInstalledFiles = await listFilesRecursively(installedPkgRoot)
      expect(afterInstalledFiles).toEqual(beforeInstalledFiles)

      // 4. Next launch of the exact same `installedCliJs` immediately runs v99.0.0!
      const afterVer = await command(process.execPath, [installedCliJs, '--version'], { cwd: workspace.cwd, env })
      expect(afterVer).toMatchObject({ exitCode: 0 })
      expect(afterVer.stdout.trim()).toBe(nextVersion)

      const statusOut = await command(process.execPath, [installedCliJs, 'update', '--status'], {
        cwd: workspace.cwd,
        env,
      })
      expect(statusOut).toMatchObject({ exitCode: 0 })
      expect(statusOut.stdout).toContain(`Active version:   v${nextVersion} (managed)`)
      expect(statusOut.stdout).toContain(`Bundled version:  v${origVersion}`)

      // 5. Offline `xc update --rollback` returns immediately to bundled original version.
      const rolledBack = await command(process.execPath, [installedCliJs, 'update', '--rollback'], {
        cwd: workspace.cwd,
        env: isolatedCliEnv(workspace),
      })
      expect(rolledBack).toMatchObject({ exitCode: 0 })
      expect(rolledBack.stdout).toContain(`v${nextVersion}`)
      expect(rolledBack.stdout).toContain(`v${origVersion}`)

      const postRollbackVer = await command(process.execPath, [installedCliJs, '--version'], {
        cwd: workspace.cwd,
        env: isolatedCliEnv(workspace),
      })
      expect(postRollbackVer).toMatchObject({ exitCode: 0 })
      expect(postRollbackVer.stdout.trim()).toBe(origVersion)
    } finally {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()))
      }
      await workspace.cleanup()
    }
  }, 180_000)
})
