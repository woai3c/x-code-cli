// @x-code-cli/core — Drop stale, fully-superseding tool results from context
//
// Some tools return a large payload that the NEXT call completely replaces: a
// browser accessibility snapshot is the whole page's tree, a screenshot is a
// full image. Only the most recent one is useful — older ones just sit in the
// conversation and get re-billed on every turn. For the browser sub-agent,
// which snapshots and screenshots repeatedly across many turns (including
// snapshots embedded in click/navigate/type responses or spilled to
// `x-code-browser-*/page-*.yml` files and read via `readFile`), that
// compounding dominates the token bill.
//
// Crucially, mutating an older message invalidates the LLM prefix cache from
// that point onward. We therefore NEVER rewrite tiny snapshot links (such as
// Playwright MCP's 1-line `[Snapshot](.../page-*.yml)` pointers) or small
// snapshots below MIN_COLLAPSIBLE_SNAPSHOT_CHARS — only genuinely large
// superseded payloads get collapsed so prompt caching stays intact.
import type { ModelMessage } from 'ai'

type ToolResultPartLike = {
  type?: string
  toolCallId?: string
  toolName?: string
  output?: { type?: string; value?: unknown }
}

type ToolCallPartLike = {
  type?: string
  toolCallId?: string
  toolName?: string
  input?: Record<string, unknown>
}

const SNAPSHOT_OMITTED_BODY = '[Older page snapshot omitted to save context.]'
const SNAPSHOT_FILE_OMITTED = '[Older browser snapshot file read omitted to save context.]'
const SNAPSHOT_HEADING_RE = /^### (?:Page )?Snapshot(?:\s+r\d+)?\r?$/
const SNAPSHOT_CHANGES_HEADING_RE = /^### Snapshot changes since [^\r\n]+\r?$/
const LEGACY_INLINE_SNAPSHOT_RE = /(- Page Snapshot:\r?\n```yaml\r?\n)([\s\S]*?)(\r?\n```)/g
const SNAPSHOT_FILE_LINK_RE = /^-\s*\[Snapshot\]\([^)]+\)\s*$/
const BROWSER_SNAPSHOT_FILE_RE = /(?:^|[/\\])x-code-browser-[^/\\]+[/\\]page-[^/\\]+\.ya?ml$/i
/** Minimum superseded snapshot size worth rewriting history for. Below this
 *  threshold, mutating an earlier message would bust the prompt prefix cache
 *  for more tokens than the rewrite saves. */
const MIN_COLLAPSIBLE_SNAPSHOT_CHARS = 2_000

function collapsePart(part: ToolResultPartLike, suffix: string, reason: string): boolean {
  const placeholder = `[${reason} ${suffix} result dropped to save context.]`
  const out = part.output
  if (out?.type === 'text' && out.value === placeholder) return false
  part.output = { type: 'text', value: placeholder }
  return true
}

function isBrowserToolName(name: string): boolean {
  return name.startsWith('browser__') || name.startsWith('browser_')
}

function splitMarkdownSections(text: string): string[] {
  return text.split(/(?=^### )/m)
}

function firstLineAndBody(section: string): { heading: string; body: string } {
  const nl = section.indexOf('\n')
  if (nl < 0) return { heading: section, body: '' }
  return { heading: section.slice(0, nl), body: section.slice(nl + 1) }
}

function collapsibleSnapshotBodyLength(body: string): number {
  const trimmed = body.trim()
  if (!trimmed || trimmed === SNAPSHOT_OMITTED_BODY) return 0
  // A 1-line `[Snapshot](.../page-*.yml)` pointer costs ~25 tokens; rewriting
  // it would invalidate thousands of cached prefix tokens for zero gain.
  if (SNAPSHOT_FILE_LINK_RE.test(trimmed)) return 0
  return trimmed.length
}

function hasAnySnapshotMarker(text: string): boolean {
  for (const section of splitMarkdownSections(text)) {
    const { heading, body } = firstLineAndBody(section)
    if (SNAPSHOT_HEADING_RE.test(heading) && body.trim() !== SNAPSHOT_OMITTED_BODY) return true
    if (SNAPSHOT_CHANGES_HEADING_RE.test(heading)) return true
  }
  LEGACY_INLINE_SNAPSHOT_RE.lastIndex = 0
  return LEGACY_INLINE_SNAPSHOT_RE.test(text)
}

function collapsibleSnapshotChars(text: string): number {
  let total = 0
  for (const section of splitMarkdownSections(text)) {
    const { heading, body } = firstLineAndBody(section)
    if (SNAPSHOT_HEADING_RE.test(heading)) {
      total += collapsibleSnapshotBodyLength(body)
      continue
    }
    if (SNAPSHOT_CHANGES_HEADING_RE.test(heading)) {
      total += body.trim().length
      continue
    }
    LEGACY_INLINE_SNAPSHOT_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = LEGACY_INLINE_SNAPSHOT_RE.exec(section)) !== null) {
      total += match[2]?.length ?? 0
    }
  }
  return total
}

function hasCollapsibleSnapshotSection(text: string): boolean {
  return collapsibleSnapshotChars(text) >= MIN_COLLAPSIBLE_SNAPSHOT_CHARS
}

function stripSnapshotSectionsFromText(text: string): { text: string; changed: boolean } {
  if (!hasCollapsibleSnapshotSection(text)) return { text, changed: false }
  let changed = false
  const sections = splitMarkdownSections(text)
  const rebuilt: string[] = []

  for (const section of sections) {
    const { heading, body } = firstLineAndBody(section)
    if (SNAPSHOT_CHANGES_HEADING_RE.test(heading)) {
      changed = true
      continue
    }
    if (SNAPSHOT_HEADING_RE.test(heading)) {
      if (collapsibleSnapshotBodyLength(body) > 0) {
        changed = true
        rebuilt.push(`${heading.replace(/\r$/, '')}\n${SNAPSHOT_OMITTED_BODY}\n`)
        continue
      }
      rebuilt.push(section)
      continue
    }
    LEGACY_INLINE_SNAPSHOT_RE.lastIndex = 0
    const nextSection = section.replace(LEGACY_INLINE_SNAPSHOT_RE, () => {
      changed = true
      return `- Page Snapshot: ${SNAPSHOT_OMITTED_BODY}`
    })
    rebuilt.push(nextSection)
  }

  let next = rebuilt.join('')
  if (changed) next = next.replace(/\n{3,}/g, '\n\n').trimEnd()
  return { text: next, changed }
}

function partTextValue(part: ToolResultPartLike): string | null {
  const out = part.output
  if (!out) return null
  if (out.type === 'text' && typeof out.value === 'string') return out.value
  if (out.type === 'content' && Array.isArray(out.value)) {
    const texts = (out.value as Array<{ type?: string; text?: string }>)
      .filter((entry) => entry?.type === 'text' && typeof entry.text === 'string')
      .map((entry) => entry.text!)
    return texts.length > 0 ? texts.join('\n') : null
  }
  return null
}

function collectBrowserSnapshotReadFiles(messages: readonly ModelMessage[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const msg of messages) {
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue
    for (const part of msg.content as ToolCallPartLike[]) {
      if (part.type !== 'tool-call' || part.toolName !== 'readFile' || typeof part.toolCallId !== 'string') continue
      const filePath = typeof part.input?.filePath === 'string' ? part.input.filePath : ''
      if (BROWSER_SNAPSHOT_FILE_RE.test(filePath)) {
        map.set(part.toolCallId, filePath.replace(/\\/g, '/'))
      }
    }
  }
  return map
}

function collapseBrowserSnapshotPart(part: ToolResultPartLike): boolean {
  const out = part.output
  if (!out) return false
  if (out.type === 'text' && typeof out.value === 'string') {
    if (hasCollapsibleSnapshotSection(out.value)) {
      const stripped = stripSnapshotSectionsFromText(out.value)
      if (!stripped.changed) return false
      part.output = { type: 'text', value: stripped.text }
      return true
    }
    if (
      (part.toolName ?? '').endsWith('browser_snapshot') &&
      !hasAnySnapshotMarker(out.value) &&
      out.value.length >= MIN_COLLAPSIBLE_SNAPSHOT_CHARS
    ) {
      return collapsePart(part, 'browser_snapshot', 'Older')
    }
    return false
  }
  if (out.type === 'content' && Array.isArray(out.value)) {
    let changed = false
    const updated = (out.value as Array<{ type?: string; text?: string }>).map((entry) => {
      if (entry?.type !== 'text' || typeof entry.text !== 'string') return entry
      if (!hasCollapsibleSnapshotSection(entry.text)) return entry
      const stripped = stripSnapshotSectionsFromText(entry.text)
      if (!stripped.changed) return entry
      changed = true
      return { ...entry, text: stripped.text }
    })
    if (changed) {
      part.output = { ...out, value: updated }
      return true
    }
  }
  return false
}

/** Keep ONLY the most recent page snapshot across ALL `browser_*` tool results
 *  AND `readFile` reads of Playwright's spilled `x-code-browser-*\page-*.yml`
 *  snapshot files. Earlier large inline snapshots keep their page URL/title,
 *  action result, console/event notices, and errors while dropping the
 *  superseded YAML tree; earlier snapshot-file reads are replaced with a short
 *  placeholder while all chunks of the newest snapshot file stay intact. Small
 *  snapshots and 1-line `[Snapshot](...)` file links are never rewritten so the
 *  LLM prompt cache stays intact. Idempotent. */
export function collapseStaleBrowserSnapshots(messages: ModelMessage[]): boolean {
  const snapshotReadFiles = collectBrowserSnapshotReadFiles(messages)

  type SnapshotEntry =
    | { kind: 'inline'; msgIndex: number; partIndex: number }
    | { kind: 'readFile'; msgIndex: number; partIndex: number; filePath: string }

  const entries: SnapshotEntry[] = []

  messages.forEach((msg, msgIndex) => {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) return
    ;(msg.content as ToolResultPartLike[]).forEach((part, partIndex) => {
      if (part.type !== 'tool-result') return
      const name = part.toolName ?? ''
      if (name === 'readFile' && typeof part.toolCallId === 'string') {
        const filePath = snapshotReadFiles.get(part.toolCallId)
        if (filePath) {
          entries.push({ kind: 'readFile', msgIndex, partIndex, filePath })
        }
        return
      }
      if (!isBrowserToolName(name)) return
      const text = partTextValue(part)
      if (!text) return
      if (
        hasAnySnapshotMarker(text) ||
        (name.endsWith('browser_snapshot') && text !== '[Older browser_snapshot result dropped to save context.]')
      ) {
        entries.push({ kind: 'inline', msgIndex, partIndex })
      }
    })
  })

  if (entries.length <= 1) return false
  const latest = entries.at(-1)!
  let changed = false

  for (const entry of entries) {
    if (entry === latest) continue
    // Keep every offset/limit chunk of the currently active snapshot file.
    if (entry.kind === 'readFile' && latest.kind === 'readFile' && entry.filePath === latest.filePath) {
      continue
    }
    const msg = messages[entry.msgIndex]
    if (!msg || !Array.isArray(msg.content)) continue
    const part = (msg.content as ToolResultPartLike[])[entry.partIndex]
    if (!part) continue

    if (entry.kind === 'readFile') {
      const text = partTextValue(part)
      if (text && text !== SNAPSHOT_FILE_OMITTED && text.length >= MIN_COLLAPSIBLE_SNAPSHOT_CHARS) {
        part.output = { type: 'text', value: SNAPSHOT_FILE_OMITTED }
        changed = true
      }
      continue
    }

    changed = collapseBrowserSnapshotPart(part) || changed
  }

  return changed
}

/** Replace the output of all-but-the-latest tool-result for each tool whose
 *  name ends with one of `toolSuffixes`. Suffix match (not equality) so a raw
 *  MCP name like 'browser_snapshot' still hits the server-mangled callable name
 *  'browser__browser_snapshot'. Idempotent: an already-collapsed result is left
 *  untouched so the cache prefix stays stable across turns. Mutates in place. */
export function collapseStaleToolResults(messages: ModelMessage[], toolSuffixes: readonly string[]): boolean {
  if (toolSuffixes.length === 0) return false
  let changed = false

  // Last message index carrying a result for each suffix — that one survives.
  const lastIdx = new Map<string, number>()
  messages.forEach((msg, i) => {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) return
    for (const part of msg.content as ToolResultPartLike[]) {
      if (part.type !== 'tool-result') continue
      const name = part.toolName ?? ''
      for (const suf of toolSuffixes) if (name.endsWith(suf)) lastIdx.set(suf, i)
    }
  })

  messages.forEach((msg, i) => {
    if (msg.role !== 'tool' || !Array.isArray(msg.content)) return
    for (const part of msg.content as ToolResultPartLike[]) {
      if (part.type !== 'tool-result') continue
      const name = part.toolName ?? ''
      const suf = toolSuffixes.find((s) => name.endsWith(s))
      if (!suf) continue
      if (lastIdx.get(suf) === i) continue // keep the most recent result intact

      changed = collapsePart(part, suf, 'Older') || changed
    }
  })
  return changed
}

/** Collapse matching tool results that a later assistant message has already
 *  consumed. A result immediately awaiting the model has no later assistant
 *  message and remains intact for exactly the request that needs to see it. */
export function collapseConsumedToolResults(messages: ModelMessage[], toolSuffixes: readonly string[]): boolean {
  if (toolSuffixes.length === 0) return false

  let latestAssistantIndex = -1
  messages.forEach((message, index) => {
    if (message.role === 'assistant') latestAssistantIndex = index
  })
  if (latestAssistantIndex < 0) return false
  let changed = false

  messages.forEach((message, index) => {
    if (index >= latestAssistantIndex || message.role !== 'tool' || !Array.isArray(message.content)) return
    for (const part of message.content as ToolResultPartLike[]) {
      if (part.type !== 'tool-result') continue
      const name = part.toolName ?? ''
      const suffix = toolSuffixes.find((candidate) => name.endsWith(candidate))
      if (suffix) changed = collapsePart(part, suffix, 'Consumed') || changed
    }
  })
  return changed
}
