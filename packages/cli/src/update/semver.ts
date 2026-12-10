// @x-code-cli/cli — Zero-dependency SemVer 2.0.0 parsing and comparison.
// Shared by the standalone launcher (`dist/cli.js`), startup update check,
// and `xc update` so version ordering is consistent everywhere.

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: readonly (number | string)[]
  raw: string
}

const SEMVER_PATTERN = /^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/
const NUMERIC_ID = /^(0|[1-9]\d*)$/

export function normalizeVersionString(input: string): string {
  const trimmed = input.trim()
  return trimmed.startsWith('v') || trimmed.startsWith('V') ? trimmed.slice(1) : trimmed
}

export function parseSemver(input: string): ParsedSemver | null {
  const match = SEMVER_PATTERN.exec(input.trim())
  if (!match) return null
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null

  const prerelease: (number | string)[] = []
  if (match[4] !== undefined) {
    const parts = match[4].split('.')
    for (const part of parts) {
      if (!part) return null
      if (/^\d+$/.test(part)) {
        if (!NUMERIC_ID.test(part)) return null
        const n = Number(part)
        if (!Number.isSafeInteger(n)) return null
        prerelease.push(n)
      } else {
        prerelease.push(part)
      }
    }
  }

  return {
    major,
    minor,
    patch,
    prerelease,
    raw: `${major}.${minor}.${patch}${match[4] ? `-${match[4]}` : ''}${match[5] ? `+${match[5]}` : ''}`,
  }
}

export function isValidSemver(input: string): boolean {
  return parseSemver(input) !== null
}

/** SemVer 2.0.0 precedence comparison: returns -1, 0, or 1. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) {
    if (a === b) return 0
    return a < b ? -1 : 1
  }

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1

  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.min(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]!
    const bi = bPre[i]!
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai < bi ? -1 : 1
    if (aNum) return -1
    if (bNum) return 1
    return ai < bi ? -1 : 1
  }

  if (aPre.length === bPre.length) return 0
  return aPre.length < bPre.length ? -1 : 1
}

/** Check simple npm `engines.node` lower-bound ranges (e.g. `>=22.0.0`, `>=22`).
 *  Returns true when satisfied or when the range syntax is unrecognized
 *  (non-blocking fallback — the staged boot smoke check still catches hard mismatches). */
export function satisfiesNodeEngine(nodeVersion: string, engineRange: string | undefined): boolean {
  if (!engineRange) return true
  const current = parseSemver(nodeVersion)
  if (!current) return true

  const match = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(engineRange.trim())
  if (!match) return true

  const req = `${match[1]}.${match[2] ?? '0'}.${match[3] ?? '0'}`
  return compareSemver(current.raw, req) >= 0
}
