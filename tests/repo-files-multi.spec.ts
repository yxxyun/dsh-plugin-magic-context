/**
 * Resolving across more than one repository.
 *
 * A memory is written from the project it belongs to but can describe code in
 * another one — measured 2026-11-29, a project rooted at a conversation directory
 * had all 16 of its memories citing this plugin's files. Resolving against the
 * project's own tree alone leaves every one of them unresolved, and an unresolved
 * citation means the gate can never answer "did this file change".
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRepoFileIndexes } from '../src/core/repo-files.ts'

function repo(files: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mc-multiroot-'))
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' })
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, body)
  }
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' })
  return { root, done: () => rmSync(root, { recursive: true, force: true }) }
}

describe('openRepoFileIndexes', () => {
  it('resolves a citation that only the sibling tree carries', async () => {
    const own = repo({ 'README.md': 'mine' })
    const sibling = repo({ 'src/core/stores.ts': 'theirs' })
    try {
      const index = await openRepoFileIndexes([own.root, sibling.root])
      // The project's own tree cannot answer this; the sibling can.
      expect(index?.resolve('stores.ts')).toBe('src/core/stores.ts')
    } finally { own.done(); sibling.done() }
  })

  it('prefers the project own tree when both could answer', async () => {
    const own = repo({ 'stores.ts': 'mine' })
    const sibling = repo({ 'src/core/stores.ts': 'theirs' })
    try {
      const index = await openRepoFileIndexes([own.root, sibling.root])
      // Own tree first: a citation that matches the project IS about the project.
      expect(index?.resolve('stores.ts')).toBe('stores.ts')
    } finally { own.done(); sibling.done() }
  })

  it('keeps a single root strict when the same filename appears twice', async () => {
    const a = repo({ 'x/thing.ts': 'a', 'y/thing.ts': 'a2' })
    try {
      const index = await openRepoFileIndexes([a.root])
      // Within ONE tree, two files with the same basename is the case the rule
      // exists for: the memory is imprecise, so no file is chosen.
      expect(index?.resolve('thing.ts')).toBeUndefined()
    } finally { a.done() }
  })

  it('ignores a root that is not a repository and uses the ones that are', async () => {
    const real = repo({ 'lib/idle.ts': 'x' })
    const notRepo = mkdtempSync(join(tmpdir(), 'mc-plain-'))
    try {
      const index = await openRepoFileIndexes([notRepo, real.root])
      expect(index?.resolve('idle.ts')).toBe('lib/idle.ts')
    } finally { real.done(); rmSync(notRepo, { recursive: true, force: true }) }
  })

  it('returns undefined when no root is usable', async () => {
    const notRepo = mkdtempSync(join(tmpdir(), 'mc-none-'))
    try {
      expect(await openRepoFileIndexes([notRepo])).toBeUndefined()
      expect(await openRepoFileIndexes([])).toBeUndefined()
    } finally { rmSync(notRepo, { recursive: true, force: true }) }
  })
})
