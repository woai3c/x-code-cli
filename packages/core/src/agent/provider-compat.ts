// @x-code-cli/core — Provider-specific compatibility shims
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import type { ModelMessage } from 'ai'

import type { NativeMediaKind } from '../providers/capabilities.js'
import {
  NATIVE_MEDIA_INLINE_MAX_BYTES,
  buildUnsupportedImageNotice,
  buildUnsupportedVideoNotice,
  capabilitiesOf,
  isModelAcceptedImage,
  isModelAcceptedImageMime,
  modelSupportsNativeMedia,
  modelSupportsNativeToolMedia,
  modelSupportsVision,
  nativeMediaKindOfMime,
  normalizeImageMime,
  normalizeNativeMediaMime,
  sniffImageMime,
} from '../providers/capabilities.js'
import {
  ATTACH_BYTE_BUDGET,
  MAX_EDGE_PX,
  buildImageProcessingFailureNotice,
  compressImage,
  formatBytes,
} from '../utils/image-compress.js'
import { truncateUtf8 } from '../utils/index.js'
import { LruCache, bufferFingerprint } from '../utils/lru-cache.js'
import { MAX_AUDIO_SOURCE_BYTES } from './ingest/audio-limits.js'
import { formatTranscription, transcribeAudio } from './ingest/audio-transcribe.js'
import { inspectFileBuffer } from './ingest/file-classifier.js'
import { ocrImage } from './ingest/image-ocr.js'
import { toToolResultContent, toUserContentParts } from './ingest/local-media.js'
import type { ProcessedLocalPart } from './ingest/local-media.js'
import { MAX_PDF_SOURCE_BYTES, formatPdfReference, processPdf } from './ingest/pdf-ingest.js'
import { toolMediaUserMessage } from './messages.js'
import type { ToolImage } from './messages.js'

// ── Image/PDF downgrade for text-only providers ───────────────────────────
//
// If the active model can't receive image/file parts (for example DeepSeek V4
// Pro, plus `custom` unless the user opts in), walk every message that would be
// sent on the next turn and replace each binary part with something the
// provider CAN accept.
//
// Two flavors:
//   - User messages: ImagePart / FilePart → TextPart with OCR'd text.
//   - Tool result messages: `content` value array with tagged image `file`
//     entries (plus legacy `image-data`) → same content array but with image entries replaced by
//     `text` entries (OCR'd).
//
// OCR runs locally via tesseract.js. Results are memoized by a content
// hash so repeatedly sending the same image across turns doesn't re-run
// OCR on every turn.

type MaybeOutput = { type?: string; value?: unknown; filename?: string }

interface ToolContentEntry {
  type?: string
  data?: string | { type?: string; data?: unknown }
  mediaType?: string
  text?: string
  filename?: string
  [key: string]: unknown
}

function isToolImageEntry(entry: ToolContentEntry): boolean {
  if (entry.type === 'file') {
    const mediaType = entry.mediaType?.toLowerCase() ?? ''
    return mediaType === 'image' || mediaType.startsWith('image/')
  }
  return entry.type === 'image-data' || (entry.type === 'media' && (entry.mediaType?.startsWith('image/') ?? false))
}

function toolImageBase64(entry: ToolContentEntry): string | undefined {
  if (entry.type === 'file') {
    if (typeof entry.data === 'string') return entry.data
    return entry.data?.type === 'data' && typeof entry.data.data === 'string' ? entry.data.data : undefined
  }
  return typeof entry.data === 'string' ? entry.data : undefined
}

function withToolImageData(
  entry: ToolContentEntry,
  data: string,
  mediaType: string,
  filename?: string,
): ToolContentEntry {
  return entry.type === 'file'
    ? { ...entry, data: { type: 'data', data }, mediaType, filename }
    : { ...entry, data, mediaType, filename }
}

/**
 * Move image parts out of tool results for multimodal Chat Completions
 * providers. Their `tool` role accepts only text, while the following `user`
 * role accepts typed image content. This also catches AI-SDK auto-executed
 * tools such as readFile, which bypass deliverToolImages.
 *
 * Images from one contiguous tool-result group become one user message after
 * the whole group, preserving strict assistant -> all tool results ordering.
 * Returns a request-only projection without mutating canonical history, so
 * stale screenshot pruning can still remove old binary payloads.
 */
export function reattachToolResultImagesForProvider(messages: ModelMessage[], modelId: string): ModelMessage[] {
  const caps = capabilitiesOf(modelId)
  if (caps.toolImageTransport !== 'user-message' || !caps.image || !modelSupportsVision(modelId)) {
    return messages
  }

  const rewritten: ModelMessage[] = []
  let pendingImages: ToolImage[] = []
  let movedAny = false

  const flushImages = () => {
    if (pendingImages.length === 0) return
    rewritten.push(toolMediaUserMessage(pendingImages))
    pendingImages = []
  }

  for (const message of messages) {
    if (message.role !== 'tool' || !Array.isArray(message.content)) {
      flushImages()
      rewritten.push(message)
      continue
    }

    let changed = false
    const content = message.content.map((part) => {
      if (part.type !== 'tool-result') return part
      const output = (part as { output?: MaybeOutput }).output
      if (!output || output.type !== 'content' || !Array.isArray(output.value)) return part

      const retained: unknown[] = []
      for (const entry of output.value as ToolContentEntry[]) {
        const data = toolImageBase64(entry)
        if (isToolImageEntry(entry) && data && typeof entry.mediaType === 'string') {
          pendingImages.push({ data, mediaType: entry.mediaType })
          movedAny = true
        } else {
          retained.push(entry)
        }
      }

      if (retained.length === output.value.length) return part
      changed = true
      let nextOutput: MaybeOutput
      if (
        retained.length > 0 &&
        retained.every(
          (entry) => typeof entry === 'object' && entry !== null && (entry as { type?: string }).type === 'text',
        )
      ) {
        nextOutput = {
          ...output,
          type: 'text',
          value: retained
            .map((entry) => (entry as { text?: string }).text ?? '')
            .filter(Boolean)
            .join('\n'),
        }
      } else if (retained.length > 0) {
        nextOutput = { ...output, value: retained }
      } else {
        nextOutput = {
          ...output,
          type: 'text',
          value: '[Tool returned media attached in the following message]',
        }
      }
      return { ...part, output: nextOutput }
    })

    rewritten.push(changed ? ({ ...message, content } as ModelMessage) : message)
  }

  flushImages()
  return movedAny ? rewritten : messages
}

const ocrCache = new LruCache<string>({ maxEntries: 50 })
const MAX_COMPAT_IMAGE_SOURCE_BYTES = 25 * 1024 * 1024
const MAX_COMPAT_OCR_BYTES = 256 * 1024

type CompatImageProjection =
  | { ok: true; data: Buffer; mimeType: string; changed: boolean }
  | { ok: false; notice: string }

const compatImageCache = new LruCache<CompatImageProjection>({ maxEntries: 20 })

type CompatNativeMediaProjection = { ok: true; mimeType: string } | { ok: false; notice: string }

type CompatPdfDowngrade = { ok: true; parts: ProcessedLocalPart[] } | { ok: false }

const compatNativeMediaCache = new LruCache<CompatNativeMediaProjection>({ maxEntries: 20 })
const audioDowngradeCache = new LruCache<string>({ maxEntries: 20 })
const pdfDowngradeCache = new LruCache<CompatPdfDowngrade>({ maxEntries: 10 })

function isTaggedInlineData(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Buffer.isBuffer(data) || data instanceof Uint8Array) return false
  if (data instanceof ArrayBuffer || data instanceof URL) return false
  return (data as { type?: string }).type === 'data'
}

function safeTempExtension(filename: string | undefined, fallback: string): string {
  const ext = filename ? path.extname(filename).toLowerCase() : ''
  return /^\.[a-z0-9]{1,8}$/.test(ext) ? ext : fallback
}

function safeTempPdfName(filename: string | undefined): string {
  const base = filename ? path.basename(filename).replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '_') : ''
  const stem = base
    .replace(/\.pdf$/i, '')
    .replace(/[. ]+$/g, '')
    .slice(0, 60)
  return stem && stem !== '.' && stem !== '..' ? `${stem}.pdf` : 'document.pdf'
}

async function normalizeCompatNativeMedia(
  buffer: Buffer,
  expectedKind: NativeMediaKind,
  filename: string | undefined,
  modelId: string,
  abortSignal?: AbortSignal,
): Promise<CompatNativeMediaProjection> {
  abortSignal?.throwIfAborted()
  if (buffer.length > NATIVE_MEDIA_INLINE_MAX_BYTES) {
    return {
      ok: false,
      notice: `[${expectedKind} attachment omitted: ${filename ?? expectedKind} exceeds the ${formatBytes(NATIVE_MEDIA_INLINE_MAX_BYTES)} inline limit]`,
    }
  }
  const key = `${modelId}:${expectedKind}:${bufferFingerprint(buffer)}`
  const cached = compatNativeMediaCache.get(key)
  if (cached) return cached

  const inspected = await inspectFileBuffer(filename ?? `attachment.${expectedKind}`, buffer, abortSignal)
  let result: CompatNativeMediaProjection
  if (inspected.kind !== expectedKind || !inspected.mediaType) {
    result = {
      ok: false,
      notice: `[${expectedKind} attachment omitted: ${filename ?? expectedKind} is not a recognized ${expectedKind} payload]`,
    }
  } else {
    const mimeType = normalizeNativeMediaMime(inspected.mediaType)
    if (!modelSupportsNativeMedia(modelId, expectedKind, mimeType)) {
      result = {
        ok: false,
        notice: `[${expectedKind} attachment omitted: ${filename ?? expectedKind} (${mimeType}) is not accepted by the current model]`,
      }
    } else {
      result = { ok: true, mimeType }
    }
  }
  compatNativeMediaCache.set(key, result)
  return result
}

async function downgradeNativeAudioBuffer(
  buffer: Buffer,
  filename: string | undefined,
  abortSignal?: AbortSignal,
): Promise<string> {
  abortSignal?.throwIfAborted()
  if (buffer.length > MAX_AUDIO_SOURCE_BYTES) {
    return `[Audio attachment omitted (${filename ?? 'audio'}): exceeds the ${formatBytes(MAX_AUDIO_SOURCE_BYTES)} local transcription limit.]`
  }
  const key = bufferFingerprint(buffer)
  const cached = audioDowngradeCache.get(key)
  if (cached != null) return cached

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-compat-audio-'))
  const tempFile = path.join(tempDir, `input${safeTempExtension(filename, '.audio')}`)
  try {
    await fs.writeFile(tempFile, buffer)
    const result = await transcribeAudio(tempFile, { abortSignal })
    const rendered =
      typeof result === 'string'
        ? `[Audio attachment could not be transcribed locally for the current model (${filename ?? 'audio'}): ${result}]`
        : (() => {
            const rawText = formatTranscription(result, filename ?? 'audio')
            const bounded =
              Buffer.byteLength(rawText, 'utf-8') <= MAX_COMPAT_OCR_BYTES
                ? rawText
                : truncateUtf8(rawText, MAX_COMPAT_OCR_BYTES) + '\n[Local audio transcription truncated at 256 KB.]'
            return `[Audio replaced by local Whisper transcription — the current model cannot natively process audio.]\n${bounded}`
          })()
    audioDowngradeCache.set(key, rendered)
    return rendered
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function downgradeNativePdfBuffer(
  buffer: Buffer,
  filename: string | undefined,
  acceptsImages: boolean,
  modelId: string,
  abortSignal?: AbortSignal,
): Promise<ProcessedLocalPart[] | null> {
  abortSignal?.throwIfAborted()
  if (buffer.length > MAX_PDF_SOURCE_BYTES) {
    return [
      {
        type: 'text',
        text: `[PDF attachment omitted (${filename ?? 'document.pdf'}): exceeds the ${formatBytes(MAX_PDF_SOURCE_BYTES)} local processing limit.]`,
      },
    ]
  }
  const key = `${modelId}:${acceptsImages}:${bufferFingerprint(buffer)}`
  const cached = pdfDowngradeCache.get(key)
  if (cached !== null) return cached.ok ? cached.parts : null

  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xc-compat-pdf-'))
  const tempFile = path.join(tempDir, safeTempPdfName(filename))
  try {
    await fs.writeFile(tempFile, buffer)
    const result = await processPdf(tempFile, {
      vision: acceptsImages,
      mode: 'auto',
      maxTextBytes: MAX_COMPAT_OCR_BYTES,
      abortSignal,
    })
    if (result.type === 'error') {
      pdfDowngradeCache.set(key, { ok: false })
      return null
    }
    if (result.type === 'reference') {
      const refParts: ProcessedLocalPart[] = [{ type: 'text', text: formatPdfReference(result) }]
      pdfDowngradeCache.set(key, { ok: true, parts: refParts })
      return refParts
    }
    const parts: ProcessedLocalPart[] = [
      {
        type: 'text',
        text: `[PDF converted locally for the current model (${filename ?? 'document.pdf'}) — the current model does not accept native PDF bytes directly.]`,
      },
    ]
    for (const part of result.parts) {
      if (part.type === 'text') {
        parts.push(part)
        continue
      }
      const normalized = await normalizeCompatImage(part.data, modelId, abortSignal)
      if (!normalized.ok) {
        parts.push({ type: 'text', text: normalized.notice })
        continue
      }
      parts.push({
        ...part,
        data: normalized.data,
        mediaType: normalized.mimeType as ProcessedLocalPart extends { type: 'image'; mediaType: infer M } ? M : never,
        filename: normalizedImageFilename(part.filename, normalized.mimeType),
      })
    }
    if (result.continuation) parts.push({ type: 'text', text: formatPdfReference(result.continuation) })
    pdfDowngradeCache.set(key, { ok: true, parts })
    return parts
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function normalizeCompatImage(
  buffer: Buffer,
  modelId: string,
  abortSignal?: AbortSignal,
): Promise<CompatImageProjection> {
  abortSignal?.throwIfAborted()
  if (buffer.length > MAX_COMPAT_IMAGE_SOURCE_BYTES) {
    return {
      ok: false,
      notice: `[image omitted: legacy payload exceeds the ${MAX_COMPAT_IMAGE_SOURCE_BYTES / (1024 * 1024)} MB local image limit]`,
    }
  }

  // Compatibility validation runs on every request projection. A full digest
  // lets repeated session images reuse the decoded result without allowing
  // same-size, same-header payloads to share a security decision.
  const key = `${modelId}:${bufferFingerprint(buffer)}`
  const cached = compatImageCache.get(key)
  if (cached) return cached

  const sniffedMime = await sniffImageMime(buffer)
  if (!sniffedMime?.startsWith('image/')) {
    return { ok: false, notice: '[image omitted: legacy payload is not a recognized image]' }
  }
  const compressed = await compressImage(buffer, sniffedMime, {
    byteBudget: ATTACH_BYTE_BUDGET,
    abortSignal,
  })
  const mimeType = normalizeImageMime(compressed.mimeType)
  let result: CompatImageProjection
  if (!isModelAcceptedImage(mimeType, { modelId, animated: compressed.animated })) {
    result = {
      ok: false,
      notice: buildUnsupportedImageNotice(mimeType, 'legacy session payload', modelId, compressed.animated),
    }
  } else if (
    compressed.failureReason ||
    compressed.data.length > ATTACH_BYTE_BUDGET ||
    compressed.width > MAX_EDGE_PX ||
    compressed.height > MAX_EDGE_PX
  ) {
    result = { ok: false, notice: buildImageProcessingFailureNotice('legacy session payload', compressed) }
  } else {
    result = { ok: true, data: compressed.data, mimeType, changed: compressed.changed }
  }
  compatImageCache.set(key, result)
  return result
}

function normalizedImageFilename(filename: string | undefined, mimeType: string): string | undefined {
  if (!filename) return undefined
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length)
  const stem = filename.replace(/\.[^./\\]+$/, '')
  return `${stem}.${extension}`
}

async function ocrBuffer(buffer: Buffer, abortSignal?: AbortSignal): Promise<string> {
  if (buffer.length > MAX_COMPAT_IMAGE_SOURCE_BYTES) {
    return `[image omitted: legacy payload exceeds the ${MAX_COMPAT_IMAGE_SOURCE_BYTES / (1024 * 1024)} MB local OCR limit]`
  }
  const key = bufferFingerprint(buffer)
  const cached = ocrCache.get(key)
  if (cached != null) return cached
  const sniffedMime = await sniffImageMime(buffer)
  if (!sniffedMime?.startsWith('image/')) return '[image omitted: legacy payload is not a recognized image]'
  const compressed = await compressImage(buffer, sniffedMime, {
    byteBudget: ATTACH_BYTE_BUDGET,
    abortSignal,
  })
  const finalMime = normalizeImageMime(compressed.mimeType)
  if (
    compressed.failureReason ||
    !isModelAcceptedImageMime(finalMime) ||
    compressed.data.length > ATTACH_BYTE_BUDGET ||
    compressed.width > MAX_EDGE_PX ||
    compressed.height > MAX_EDGE_PX
  ) {
    return buildImageProcessingFailureNotice('legacy session payload', compressed)
  }
  const rawText = await ocrImage(compressed.data, { abortSignal })
  const text =
    Buffer.byteLength(rawText, 'utf-8') <= MAX_COMPAT_OCR_BYTES
      ? rawText
      : truncateUtf8(rawText, MAX_COMPAT_OCR_BYTES) + '\n[Local OCR output truncated at 256 KB.]'
  ocrCache.set(key, text)
  return text
}

function filePartToBuffer(part: { data?: unknown }): Buffer | null {
  const unwrap = (value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || value instanceof Uint8Array) return value
    if (value instanceof ArrayBuffer || value instanceof URL) return value
    const tagged = value as { type?: string; data?: unknown }
    return tagged.type === 'data' ? tagged.data : value
  }
  const data = unwrap(part.data)
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  if (typeof data !== 'string') return null
  const commaIdx = data.indexOf(',')
  const payload = data.startsWith('data:') && commaIdx > 0 ? data.slice(commaIdx + 1) : data
  try {
    return Buffer.from(payload, 'base64')
  } catch {
    return null
  }
}

function cloneRequestValue<T>(value: T): T {
  if (Buffer.isBuffer(value)) return Buffer.from(value) as T
  if (value instanceof Uint8Array) return new Uint8Array(value) as T
  if (value instanceof ArrayBuffer) return value.slice(0) as T
  if (value instanceof URL) return new URL(value.href) as T
  if (Array.isArray(value)) return value.map((entry) => cloneRequestValue(entry)) as T
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, cloneRequestValue(entry)]),
  ) as T
}

function imagePartToBuffer(part: { image: unknown; mediaType?: string }): Buffer | null {
  const img = part.image
  if (Buffer.isBuffer(img)) return img
  if (img instanceof Uint8Array) return Buffer.from(img)
  if (typeof img === 'string') {
    // Could be base64 or a data URL. Strip the `data:...;base64,` prefix if present.
    const commaIdx = img.indexOf(',')
    const data = img.startsWith('data:') && commaIdx > 0 ? img.slice(commaIdx + 1) : img
    try {
      return Buffer.from(data, 'base64')
    } catch {
      return null
    }
  }
  return null
}

/** Replace EVERY binary part in the conversation with a text notice, in
 *  place. This is the 400-recovery path in the agent loop: when a provider
 *  rejects an image (corrupt bytes, size limit, a format that slipped past
 *  the ingestion gate), the offending part stays in history and would fail
 *  EVERY later request — session poisoning. Strip all binary parts once and
 *  retry the turn. Returns true only when something actually changed, so the
 *  caller can tell "retry is worthwhile" from "the bad part isn't in a shape
 *  we recognize — report the error instead of looping". */
export function stripBinaryPartsFromMessages(
  messages: ModelMessage[],
  deliveredFileCache?: { clear(): void },
): boolean {
  let changed = false
  const fileNotice = (mediaType?: string) =>
    `[File attachment omitted (${mediaType ?? 'binary'}) — the provider rejected it; removed so the session can continue.]`
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    if (msg.role === 'user' || msg.role === 'assistant') {
      let msgChanged = false
      const rewritten = (msg.content as Array<{ type: string; mediaType?: string }>).map((part) => {
        if (part.type === 'image') {
          msgChanged = true
          return { type: 'text', text: buildUnsupportedImageNotice(part.mediaType ?? 'unknown') }
        }
        if (part.type === 'file') {
          msgChanged = true
          return { type: 'text', text: fileNotice(part.mediaType) }
        }
        return part
      })
      if (msgChanged) {
        changed = true
        ;(msg as { content: unknown }).content = rewritten
      }
    } else if (msg.role === 'tool') {
      for (const part of msg.content) {
        if (part.type !== 'tool-result') continue
        const output = (part as { output?: MaybeOutput }).output
        if (!output || output.type !== 'content' || !Array.isArray(output.value)) continue
        const entries = output.value as ToolContentEntry[]
        if (!entries.some((e) => e?.type !== 'text' && e?.type !== 'custom')) continue
        output.value = entries.map((entry) => {
          if (entry?.type === 'text' || entry?.type === 'custom') return entry
          changed = true
          return {
            type: 'text',
            text: isToolImageEntry(entry)
              ? buildUnsupportedImageNotice(entry?.mediaType ?? 'unknown')
              : fileNotice(entry?.mediaType),
          }
        }) as never
      }
    }
  }
  if (changed) deliveredFileCache?.clear()
  return changed
}

/** Build a request-only projection that preserves supported native media,
 *  lazily downgrades native PDF/audio/images when switching to models that
 *  do not accept them natively, and removes unsupported legacy files.
 *  Canonical session messages are never mutated by this compatibility pass. */
export async function downgradeBinaryPartsForProvider(
  messages: ModelMessage[],
  modelId: string,
  abortSignal?: AbortSignal,
): Promise<ModelMessage[]> {
  const caps = capabilitiesOf(modelId)
  const acceptsImages = caps.image && modelSupportsVision(modelId)
  const projected = cloneRequestValue(messages)

  for (const msg of projected) {
    // User messages — content may be an array of TextPart | ImagePart | FilePart.
    if ((msg.role === 'user' || msg.role === 'assistant') && Array.isArray(msg.content)) {
      const rewritten: unknown[] = []
      for (const part of msg.content) {
        if (part.type === 'image') {
          const buffer = imagePartToBuffer(part as { image: unknown; mediaType?: string })
          if (!acceptsImages) {
            const text = buffer ? await ocrBuffer(buffer, abortSignal) : '[image omitted]'
            rewritten.push({
              type: 'text',
              text: `[Image replaced by local OCR — the current model cannot natively see images. Visual content is NOT visible.]\n${text}`,
            })
            continue
          }
          if (!buffer) {
            rewritten.push({ type: 'text', text: '[image omitted: legacy payload could not be decoded]' })
            continue
          }
          const normalized = await normalizeCompatImage(buffer, modelId, abortSignal)
          if (!normalized.ok) {
            rewritten.push({ type: 'text', text: normalized.notice })
            continue
          }
          const declaredMime = normalizeImageMime((part as { mediaType?: string }).mediaType ?? '')
          rewritten.push(
            !normalized.changed && declaredMime === normalized.mimeType
              ? part
              : {
                  ...part,
                  image: normalized.data.toString('base64'),
                  mediaType: normalized.mimeType,
                },
          )
          continue
        }
        if (part.type === 'file') {
          const file = part as { data?: unknown; filename?: string; mediaType?: string }
          const mediaType = file.mediaType?.toLowerCase() ?? ''
          const isImage = mediaType === 'image' || mediaType.startsWith('image/')
          if (isImage && acceptsImages) {
            const buffer = filePartToBuffer(file)
            if (!buffer) {
              rewritten.push({ type: 'text', text: '[image omitted: legacy payload could not be decoded]' })
              continue
            }
            const normalized = await normalizeCompatImage(buffer, modelId, abortSignal)
            if (!normalized.ok) {
              rewritten.push({ type: 'text', text: normalized.notice })
              continue
            }
            const declaredMime = normalizeImageMime(mediaType)
            rewritten.push(
              !normalized.changed && declaredMime === normalized.mimeType
                ? part
                : {
                    ...file,
                    data: { type: 'data', data: normalized.data.toString('base64') },
                    mediaType: normalized.mimeType,
                    filename: normalizedImageFilename(file.filename, normalized.mimeType),
                  },
            )
            continue
          }
          if (isImage) {
            const buffer = filePartToBuffer(file)
            const text = buffer ? await ocrBuffer(buffer, abortSignal) : '[image omitted]'
            rewritten.push({
              type: 'text',
              text: `[Image replaced by local OCR — the current model cannot natively see images. Visual content is NOT visible.]\n${text}`,
            })
            continue
          }
          const nativeKind = nativeMediaKindOfMime(mediaType)
          if (nativeKind && modelSupportsNativeMedia(modelId, nativeKind, mediaType)) {
            const buffer = filePartToBuffer(file)
            if (!buffer) {
              rewritten.push({
                type: 'text',
                text: `[${nativeKind} attachment omitted: payload could not be decoded]`,
              })
              continue
            }
            const verified = await normalizeCompatNativeMedia(buffer, nativeKind, file.filename, modelId, abortSignal)
            if (!verified.ok) {
              rewritten.push({ type: 'text', text: verified.notice })
              continue
            }
            const declaredMime = normalizeNativeMediaMime(mediaType)
            rewritten.push(
              isTaggedInlineData(file.data) && declaredMime === verified.mimeType
                ? part
                : {
                    ...file,
                    data: { type: 'data', data: buffer.toString('base64') },
                    mediaType: verified.mimeType,
                  },
            )
            continue
          }
          if (nativeKind === 'video') {
            rewritten.push({
              type: 'text',
              text: buildUnsupportedVideoNotice(
                file.filename ?? 'video attachment',
                normalizeNativeMediaMime(mediaType),
              ),
            })
            continue
          }
          if (nativeKind === 'audio' && isTaggedInlineData(file.data)) {
            const buffer = filePartToBuffer(file)
            if (buffer) {
              rewritten.push({
                type: 'text',
                text: await downgradeNativeAudioBuffer(buffer, file.filename, abortSignal),
              })
              continue
            }
          }
          if (nativeKind === 'pdf' && isTaggedInlineData(file.data)) {
            const buffer = filePartToBuffer(file)
            if (buffer) {
              const converted = await downgradeNativePdfBuffer(
                buffer,
                file.filename,
                acceptsImages,
                modelId,
                abortSignal,
              )
              if (converted) {
                rewritten.push(...toUserContentParts(converted))
                continue
              }
            }
          }
          rewritten.push({
            type: 'text',
            text: `[Legacy file attachment omitted: ${file.filename ?? (mediaType || 'unknown')} — reattach or read the original path to process it locally.]`,
          })
          continue
        }
        rewritten.push(part)
      }
      ;(msg as { content: unknown }).content = rewritten
      continue
    }

    // Tool result messages — content is always an array of tool-result parts.
    if (msg.role === 'tool' && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type !== 'tool-result') continue
        const output = (part as { output?: MaybeOutput }).output
        if (!output || output.type !== 'content' || !Array.isArray(output.value)) continue

        const rewritten: unknown[] = []
        for (const entry of output.value as ToolContentEntry[]) {
          // New sessions use tagged image FileParts; legacy sessions may still
          // contain image-data/media. OCR for text-only providers so they do
          // not reject the binary tool output.
          const isImageEntry = isToolImageEntry(entry)
          const imageData = toolImageBase64(entry)
          if (isImageEntry && (entry.mediaType?.startsWith('image/') ?? true) && acceptsImages) {
            const buffer = Buffer.from(imageData ?? '', 'base64')
            const normalized = await normalizeCompatImage(buffer, modelId, abortSignal)
            if (!normalized.ok) {
              rewritten.push({ type: 'text', text: normalized.notice })
              continue
            }
            const declaredMime = normalizeImageMime(entry.mediaType ?? '')
            rewritten.push(
              !normalized.changed && declaredMime === normalized.mimeType
                ? entry
                : withToolImageData(
                    entry,
                    normalized.data.toString('base64'),
                    normalized.mimeType,
                    normalizedImageFilename(entry.filename, normalized.mimeType),
                  ),
            )
            continue
          }
          if (isImageEntry && (entry.mediaType?.startsWith('image/') ?? true)) {
            const data = imageData ?? ''
            let text = '[image omitted]'
            try {
              const buffer = Buffer.from(data, 'base64')
              text = await ocrBuffer(buffer, abortSignal)
            } catch {
              // fall through with placeholder
            }
            rewritten.push({
              type: 'text',
              text: `[Image replaced by local OCR — the current model cannot natively see images.]\n${text}`,
            })
            continue
          }
          if (entry.type === 'file') {
            const entryMediaType = entry.mediaType?.toLowerCase() ?? ''
            const nativeKind = nativeMediaKindOfMime(entryMediaType)
            if (nativeKind && modelSupportsNativeToolMedia(modelId, nativeKind, entryMediaType)) {
              const buffer = filePartToBuffer(entry)
              if (!buffer) {
                rewritten.push({
                  type: 'text',
                  text: `[${nativeKind} attachment omitted: payload could not be decoded]`,
                })
                continue
              }
              const verified = await normalizeCompatNativeMedia(
                buffer,
                nativeKind,
                entry.filename,
                modelId,
                abortSignal,
              )
              if (!verified.ok) {
                rewritten.push({ type: 'text', text: verified.notice })
                continue
              }
              const declaredMime = normalizeNativeMediaMime(entryMediaType)
              rewritten.push(
                isTaggedInlineData(entry.data) && declaredMime === verified.mimeType
                  ? entry
                  : {
                      ...entry,
                      data: { type: 'data', data: buffer.toString('base64') },
                      mediaType: verified.mimeType,
                    },
              )
              continue
            }
            if (nativeKind === 'video') {
              rewritten.push({
                type: 'text',
                text: buildUnsupportedVideoNotice(
                  entry.filename ?? 'video attachment',
                  normalizeNativeMediaMime(entryMediaType),
                ),
              })
              continue
            }
            if (nativeKind === 'audio' && isTaggedInlineData(entry.data)) {
              const buffer = filePartToBuffer(entry)
              if (buffer) {
                rewritten.push({
                  type: 'text',
                  text: await downgradeNativeAudioBuffer(buffer, entry.filename, abortSignal),
                })
                continue
              }
            }
            if (nativeKind === 'pdf' && isTaggedInlineData(entry.data)) {
              const buffer = filePartToBuffer(entry)
              if (buffer) {
                const converted = await downgradeNativePdfBuffer(
                  buffer,
                  entry.filename,
                  acceptsImages,
                  modelId,
                  abortSignal,
                )
                if (converted) {
                  rewritten.push(...toToolResultContent(converted).value)
                  continue
                }
              }
            }
          }
          const isLegacyFileEntry =
            entry.type === 'file' ||
            entry.type === 'file-data' ||
            entry.type === 'file-url' ||
            entry.type === 'file-id' ||
            (entry.type === 'media' && !entry.mediaType?.startsWith('image/'))
          if (isLegacyFileEntry) {
            rewritten.push({
              type: 'text',
              text: `[Legacy file attachment omitted (${entry.filename ?? entry.mediaType ?? 'binary'}) — reattach or read the original path to process it locally.]`,
            })
            continue
          }
          rewritten.push(entry)
        }
        ;(output as MaybeOutput).value = rewritten
      }
    }
  }
  return projected
}
