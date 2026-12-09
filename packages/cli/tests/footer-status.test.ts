import { describe, expect, it } from 'vitest'

import { formatCwdForFooter, formatTokenSpeed, sameFormattedTokenSpeed } from '../src/ui/chat-input/text-helpers.js'
import { visualWidth } from '../src/ui/render/text-width.js'

describe('formatCwdForFooter', () => {
  it('contracts POSIX home directories and shows the full path when column budget permits', () => {
    const home = '/Users/bin'
    expect(formatCwdForFooter('/Users/bin', 40, home)).toBe('~')
    expect(formatCwdForFooter('/Users/bin/x-code-cli', 40, home)).toBe('~/x-code-cli')
    expect(formatCwdForFooter('/Users/bin/res/x-code-cli', 40, home)).toBe('~/res/x-code-cli')
    expect(formatCwdForFooter('/Users/bin/Desktop/res/x-code-cli', 40, home)).toBe('~/Desktop/res/x-code-cli')
    expect(formatCwdForFooter('/Users/bin/Desktop/res/x-code-cli', 24, home)).toBe('~/Desktop/res/x-code-cli')
    expect(formatCwdForFooter('/Users/bin/work/org/packages/service/api', 60, home)).toBe(
      '~/work/org/packages/service/api',
    )
  })

  it('does not treat sibling prefixes of home as inside home', () => {
    expect(formatCwdForFooter('/Users/binary/project', 40, '/Users/bin')).toBe('/Users/binary/project')
    expect(formatCwdForFooter('/Users/binary/project', 18, '/Users/bin')).toBe('/…/binary/project')
    expect(formatCwdForFooter('/Users/bin/project', 40, '.')).toBe('/Users/bin/project')
    expect(formatCwdForFooter('/Users/bin/project', 16, '.')).toBe('/…/bin/project')
  })

  it('strips terminal escapes, newlines, and tabs from untrusted directory names', () => {
    const dirty = '/Users/bin/work/bad\nline\x1b]0;spoof\x07\t\x1b[2Jrepo'
    const formatted = formatCwdForFooter(dirty, 40, '/Users/bin')
    expect(formatted).not.toContain('\n')
    expect(formatted).not.toContain('\t')
    expect(formatted).not.toContain('\x1b')
    expect(formatted).not.toContain('\x07')
    expect(formatted).toBe('~/work/bad line repo')
  })

  it('handles Windows drive and UNC paths cross-platform', () => {
    expect(formatCwdForFooter('C:\\Users\\bin\\Desktop\\res\\x-code-cli', 40, 'c:\\users\\bin')).toBe(
      '~/Desktop/res/x-code-cli',
    )
    expect(formatCwdForFooter('C:\\Users\\bin\\Desktop\\res\\x-code-cli', 20, 'c:\\users\\bin')).toBe(
      '~/…/res/x-code-cli',
    )
    expect(formatCwdForFooter('D:\\work\\team\\repo', 40, 'C:\\Users\\bin')).toBe('D:/work/team/repo')
    expect(formatCwdForFooter('D:\\work\\team\\repo', 16, 'C:\\Users\\bin')).toBe('D:/…/team/repo')
    expect(formatCwdForFooter('D:\\', 24, 'C:\\Users\\bin')).toBe('D:/')
    expect(formatCwdForFooter('\\\\fileserver\\eng\\platform\\service\\api', 50, 'C:\\Users\\bin')).toBe(
      '//fileserver/eng/platform/service/api',
    )
    expect(formatCwdForFooter('\\\\fileserver\\eng\\platform\\service\\api', 30, 'C:\\Users\\bin')).toBe(
      '//fileserver/eng/…/service/api',
    )
    expect(formatCwdForFooter('\\\\fileserver\\eng\\platform\\service\\api', 28, 'C:\\Users\\bin')).toBe(
      '//fileserver/eng/…/api',
    )
  })

  it('degrades progressively from full path as column budget shrinks and respects CJK widths', () => {
    const cwd = '/Users/bin/work/org/packages/service/api'
    const home = '/Users/bin'

    expect(formatCwdForFooter(cwd, 31, home)).toBe('~/work/org/packages/service/api')
    expect(formatCwdForFooter(cwd, 28, home)).toBe('~/…/org/packages/service/api')
    expect(formatCwdForFooter(cwd, 24, home)).toBe('~/…/packages/service/api')
    expect(formatCwdForFooter(cwd, 15, home)).toBe('~/…/service/api')
    expect(formatCwdForFooter(cwd, 10, home)).toBe('~/…/api')

    const repo = '/Users/bin/Desktop/res/x-code-cli'
    expect(formatCwdForFooter(repo, 24, home)).toBe('~/Desktop/res/x-code-cli')
    expect(formatCwdForFooter(repo, 18, home)).toBe('~/…/res/x-code-cli')
    expect(formatCwdForFooter(repo, 16, home)).toBe('~/…/x-code-cli')
    expect(formatCwdForFooter(repo, 12, home)).toBe('x-code-cli')
    expect(formatCwdForFooter(repo, 9, home)).toBe('x-code-c…')
    expect(formatCwdForFooter(repo, 5, home)).toBe('')

    expect(formatCwdForFooter('/Users/bin/工作区/核心模块/前端仓库', 26, home)).toBe('~/工作区/核心模块/前端仓库')
    expect(formatCwdForFooter('/Users/bin/工作区/核心模块/前端仓库', 21, home)).toBe('~/…/核心模块/前端仓库')
    const cjk = formatCwdForFooter('/Users/bin/工作区/核心模块/前端仓库', 20, home)
    expect(cjk).toBe('~/…/前端仓库')
    expect(visualWidth(cjk)).toBeLessThanOrEqual(20)
  })
})

describe('formatTokenSpeed', () => {
  it('formats live estimates and finalized rates compactly', () => {
    expect(formatTokenSpeed({ tokensPerSecond: 76.4, isEstimate: true })).toBe('~76 tok/s')
    expect(formatTokenSpeed({ tokensPerSecond: 0.3, isEstimate: true })).toBe('~1 tok/s')
    expect(formatTokenSpeed({ tokensPerSecond: 78.44, isEstimate: false })).toBe('78.4 tok/s')
    expect(formatTokenSpeed({ tokensPerSecond: 142.7, isEstimate: false })).toBe('143 tok/s')
    expect(formatTokenSpeed({ tokensPerSecond: 0, isEstimate: false })).toBe('')
    expect(formatTokenSpeed({ tokensPerSecond: Number.NaN, isEstimate: false })).toBe('')
  })

  it('deduplicates equivalent formatted speeds while distinguishing estimate from exact', () => {
    expect(
      sameFormattedTokenSpeed(
        { tokensPerSecond: 78.41, isEstimate: false },
        { tokensPerSecond: 78.44, isEstimate: false },
      ),
    ).toBe(true)
    expect(
      sameFormattedTokenSpeed(
        { tokensPerSecond: 78.0, isEstimate: true },
        { tokensPerSecond: 78.0, isEstimate: false },
      ),
    ).toBe(false)
  })
})
