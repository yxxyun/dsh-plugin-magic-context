/**
 * Resolving a cited shorthand to a tracked path.
 *
 * The rule that matters is the ambiguous case: two files with the same basename
 * must resolve to NOTHING. Attaching a memory to the wrong file is worse than
 * leaving it unresolved — a wrong mapping makes the gate re-verify against
 * something irrelevant and never notice the real file changed.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openRepoFileIndex } from '../src/core/repo-files.ts'

function repo(files: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mc-repofiles-'))
  execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' })
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, body)
  }
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' })
  return { root, done: () => rmSync(root, { recursive: true, force: true }) }
}

describe('openRepoFileIndex', () => {
  it('resolves a bare filename to its one tracked location', async () => {
    const r = repo({ 'src/core/stores.ts': 'x', 'README.md': 'y' })
    try {
      const index = await openRepoFileIndex(r.root)
      expect(index?.resolve('stores.ts')).toBe('src/core/stores.ts')
      expect(index?.resolve('README.md')).toBe('README.md')
    } finally { r.done() }
  })

  it('refuses an ambiguous basename instead of guessing', async () => {
    const r = repo({ 'src/a/index.ts': '1', 'src/b/index.ts': '2' })
    try {
      const index = await openRepoFileIndex(r.root)
      // Attaching a memory to the wrong file is worse than leaving it unresolved:
      // the gate would re-verify against something irrelevant and never see the
      // real file change.
      expect(index?.resolve('index.ts')).toBeUndefined()
      // With the directory named it becomes unambiguous again.
      expect(index?.resolve('a/index.ts')).toBe('src/a/index.ts')
    } finally { r.done() }
  })

  it('accepts an exact path that is already correct', async () => {
    const r = repo({ 'src/core/stores.ts': 'x' })
    try {
      const index = await openRepoFileIndex(r.root)
      expect(index?.resolve('src/core/stores.ts')).toBe('src/core/stores.ts')
      expect(index?.resolve('./src/core/stores.ts')).toBe('src/core/stores.ts')
    } finally { r.done() }
  })

  it('returns undefined for a path that is not tracked at all', async () => {
    const r = repo({ 'a.ts': 'x' })
    try {
      const index = await openRepoFileIndex(r.root)
      expect(index?.resolve('director.py')).toBeUndefined()
    } finally { r.done() }
  })

  it('returns undefined outside a repository rather than reading the working tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-norepo-'))
    try {
      // Guessing from the filesystem would make the result depend on whatever
      // happens to be lying around, which is not what "tracked" means.
      expect(await openRepoFileIndex(dir)).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('requires a directory-qualified citation to match those directories', async () => {
    const r = repo({ 'src/core/stores.ts': '1', 'test/fixtures/stores.ts': '2' })
    try {
      const index = await openRepoFileIndex(r.root)
      // Two basenames match, so the bare name is ambiguous...
      expect(index?.resolve('stores.ts')).toBeUndefined()
      // ...and a qualifier picks one by suffix, not by "contains".
      expect(index?.resolve('core/stores.ts')).toBe('src/core/stores.ts')
    } finally { r.done() }
  })
})
