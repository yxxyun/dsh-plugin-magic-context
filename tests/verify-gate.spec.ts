/**
 * The gate that brings a memory back when its CODE changed.
 *
 * Every case here starts from the same observation: the memory's text is
 * unchanged, so the content-hash skip cannot see any of it. These are the only
 * paths by which a byte-identical memory becomes stale.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gateMemories, readFileChangeTimes, resolveGitRoot } from '../src/core/verify-gate.ts'

function repo(): { dir: string; git: (...args: string[]) => void; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mc-gate-'))
  const git = (...args: string[]): void => {
    execFileSync('git', args, {
      cwd: dir,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
      },
    })
  }
  git('init', '-q')
  git('config', 'commit.gpgsign', 'false')
  return { dir, git, done: () => rmSync(dir, { recursive: true, force: true }) }
}

const commit = (r: ReturnType<typeof repo>, message: string): void => {
  r.git('add', '-A')
  r.git('commit', '-q', '--allow-empty', '-m', message)
}

describe('gateMemories', () => {
  it('re-checks a memory whose file was committed AFTER it was verified', async () => {
    const r = repo()
    try {
      mkdirSync(join(r.dir, 'src'), { recursive: true })
      writeFileSync(join(r.dir, 'src/a.ts'), 'export const x = 1\n')
      commit(r, 'first')

      // Verified long ago — before the next commit exists.
      const verifiedAt = Date.now() - 60_000
      // Now change the file and commit.
      writeFileSync(join(r.dir, 'src/a.ts'), 'export const x = 2\n')
      commit(r, 'second')

      const out = await gateMemories({
        projectDirectory: r.dir,
        now: Date.now(),
        memories: [{ id: 1, verifiedAt, files: ['src/a.ts'] }],
      })
      // The memory text never changed; only the code did. This is the whole point.
      expect(out.inScope).toEqual([1])
      expect(out.reason).toBe('incremental')
    } finally { r.done() }
  })

  it('leaves a memory fresh when nothing it cites has moved since verification', async () => {
    const r = repo()
    try {
      writeFileSync(join(r.dir, 'a.ts'), 'export const x = 1\n')
      commit(r, 'first')
      // Verified NOW: every existing commit is older.
      const out = await gateMemories({
        projectDirectory: r.dir,
        now: Date.now(),
        memories: [{ id: 2, verifiedAt: Date.now() + 60_000, files: ['a.ts'] }],
      })
      expect(out.inScope).toEqual([])
      expect(out.fresh).toEqual([2])
    } finally { r.done() }
  })

  it('re-checks when the working tree has an uncommitted edit', async () => {
    const r = repo()
    try {
      writeFileSync(join(r.dir, 'a.ts'), 'export const x = 1\n')
      commit(r, 'first')
      writeFileSync(join(r.dir, 'a.ts'), 'export const x = 2\n')
      // No commit: `git log` cannot see this, which is exactly why the gate has
      // a separate working-tree check.
      const out = await gateMemories({
        projectDirectory: r.dir,
        now: Date.now(),
        memories: [{ id: 3, verifiedAt: Date.now() + 60_000, files: ['a.ts'] }],
      })
      expect(out.inScope).toEqual([3])
    } finally { r.done() }
  })

  it('re-checks when the file was deleted', async () => {
    const r = repo()
    try {
      writeFileSync(join(r.dir, 'a.ts'), 'x\n')
      commit(r, 'first')
      unlinkSync(join(r.dir, 'a.ts'))
      commit(r, 'gone')
      const out = await gateMemories({
        projectDirectory: r.dir,
        now: Date.now(),
        memories: [{ id: 4, verifiedAt: Date.now() + 60_000, files: ['a.ts'] }],
      })
      expect(out.inScope).toEqual([4])
    } finally { r.done() }
  })

  it('always re-checks a mapped-but-never-verified memory', async () => {
    const r = repo()
    try {
      writeFileSync(join(r.dir, 'a.ts'), 'x\n')
      commit(r, 'first')
      const out = await gateMemories({
        projectDirectory: r.dir,
        now: Date.now(),
        // verifiedAt 0 = mapped, never looked at.
        memories: [{ id: 5, verifiedAt: 0, files: ['a.ts'] }],
      })
      expect(out.inScope).toEqual([5])
    } finally { r.done() }
  })

  it('keeps file-independent memories fresh without asking git', async () => {
    const r = repo()
    try {
      const out = await gateMemories({
        projectDirectory: r.dir,
        now: Date.now(),
        memories: [{ id: 6, verifiedAt: 1, files: [] }],
      })
      // Nothing on disk can contradict a memory that cites nothing.
      expect(out.inScope).toEqual([])
      expect(out.fresh).toEqual([6])
    } finally { r.done() }
  })

  it('falls back to full verification outside a repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-notgit-'))
    try {
      expect(await resolveGitRoot(dir)).toBeNull()
      const out = await gateMemories({
        projectDirectory: dir,
        now: Date.now(),
        memories: [{ id: 7, verifiedAt: Date.now() + 60_000, files: ['a.ts'] }],
      })
      // Re-checking is cheap; skipping a stale memory is invisible.
      expect(out.reason).toBe('full')
      expect(out.inScope).toEqual([7])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe('readFileChangeTimes', () => {
  it('reports the newest commit time for a path', async () => {
    const r = repo()
    try {
      writeFileSync(join(r.dir, 'a.ts'), '1\n')
      commit(r, 'first')
      writeFileSync(join(r.dir, 'a.ts'), '2\n')
      commit(r, 'second')
      const times = await readFileChangeTimes(r.dir, Date.now() - 3_600_000)
      expect(times).not.toBeNull()
      const at = times?.get('a.ts')
      expect(at).toBeGreaterThan(Date.now() - 3_600_000)
    } finally { r.done() }
  })
})
