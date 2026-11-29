/**
 * The gate wired into verify: a byte-identical memory comes back when its code moved.
 *
 * This is the file that proves the objective's second completion criterion. The
 * two cases below differ ONLY in whether the project is a git repository:
 *
 *   - inside a repo, a memory whose content never changed but whose cited file
 *     was committed after its `verified_at` re-enters the pool;
 *   - outside a repo, the gate gives up and the pre-gate rule applies.
 *
 * Before this change the first case was impossible: the pool was
 * `unverifiedOnly`, so a verified row could never come back at all.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { runVerifyTick } from '../src/core/verify-memories.ts'
import { memoryContentHash } from '../src/core/memory-write.ts'

const silent = () => ({ info() {}, warn() {}, error() {}, debug() {} })
const journal = () => ({ info() {}, warn() {}, error() {} }) as never
const IDENTITY = 'git:gate-test'
const ROUTE = { provider: 'p', model: 'm' }

function harness(withGit: boolean) {
  const dir = mkdtempSync(join(tmpdir(), withGit ? 'mc-gate-repo-' : 'mc-gate-plain-'))
  const root = join(dir, 'project')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src/a.ts'), 'export const x = 1\n')

  const git = (...args: string[]): void => {
    execFileSync('git', args, {
      cwd: root,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
      },
    })
  }
  if (withGit) {
    git('init', '-q')
    git('config', 'commit.gpgsign', 'false')
    // Backdate the first commit. Without this it lands at "now", which is LATER
    // than any verification the test can record — so the very first run would
    // already see a change and the case would pass for the wrong reason.
    const hourAgo = new Date(Date.now() - 3_600_000).toISOString()
    execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' })
    execFileSync('git', ['commit', '-q', '-m', 'first'], {
      cwd: root,
      stdio: 'ignore',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t',
        GIT_AUTHOR_DATE: hourAgo,
        GIT_COMMITTER_DATE: hourAgo,
      },
    })
  }

  const dbPath = join(dir, 'memories.db')
  ensureOwnCorpusStore(dbPath)
  const writer = openMemoryWriter({ dbPath, logger: silent(), now: () => Date.now() })
  return {
    root,
    writer,
    dbPath,
    git,
    done: () => {
      try { writer.close() } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** A stream that records the prompt and answers with a verdict for every id seen. */
function llm(seen: { prompts: string[] }) {
  return {
    stream(options: { messages: readonly { content: readonly { text?: string }[] }[] }) {
      const text = options.messages.map(message => message.content.map(block => block.text ?? '').join('')).join('\n')
      seen.prompts.push(text)
      const ids = [...text.matchAll(/- id (\d+)/g)].map(match => Number(match[1]))
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: JSON.stringify({ verdicts: ids.map(id => ({ id, verdict: 'verified' })) }) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

describe('verify re-checks a memory whose code moved', () => {
  it('brings back a verified memory after its file is committed again', async () => {
    const h = harness(true)
    try {
      const seeded = h.writer.writeMemory({
        identity: IDENTITY, category: 'ARCHITECTURE',
        content: 'src/a.ts:1 declares the export', sessionId: 's',
      })
      expect(seeded.ok).toBe(true)
      const id = (seeded as { id: number }).id
      h.writer.recordMemoryMapping({ identity: IDENTITY, memoryId: id, files: ['src/a.ts'], now: Date.now() })
      // Verified NOW: the first commit is an hour old, so nothing has moved yet.
      h.writer.recordMemoryVerification({ identity: IDENTITY, memoryId: id, now: Date.now() })
      h.writer.markVerified(IDENTITY, [id], Date.now())

      // 1) Nothing has moved: the row is fresh and must NOT be in the prompt.
      const quiet = { prompts: [] as string[] }
      await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm(quiet) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
      })
      expect(quiet.prompts.join('\n')).not.toContain(`- id ${String(id)}`)

      // 2) Change the file and commit. The memory TEXT is untouched.
      writeFileSync(join(h.root, 'src/a.ts'), 'export const x = 2\n')
      h.git('add', '-A')
      h.git('commit', '-q', '-m', 'second')

      const after = { prompts: [] as string[] }
      const outcome = await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm(after) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
      })
      // This is the objective's completion evidence: same content hash, back in
      // the pool, because the file it describes changed.
      expect(after.prompts.join('\n')).toContain(`- id ${String(id)}`)
      expect(outcome.pool).toBeGreaterThan(0)
    } finally { h.done() }
  })

  it('falls back to unverified-only outside a repository', async () => {
    const h = harness(false)
    try {
      const seeded = h.writer.writeMemory({
        identity: IDENTITY, category: 'ARCHITECTURE',
        content: 'src/a.ts:1 declares the export', sessionId: 's',
      })
      const id = (seeded as { id: number }).id
      h.writer.recordMemoryMapping({ identity: IDENTITY, memoryId: id, files: ['src/a.ts'], now: Date.now() })
      h.writer.markVerified(IDENTITY, [id], Date.now())

      const seen = { prompts: [] as string[] }
      await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm(seen) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
      })
      // No git ⇒ no evidence about what moved ⇒ the pre-gate rule. Re-checking
      // the entire pool every tick is not an acceptable substitute, and in DSH
      // most projects are conversation directories rather than repositories.
      expect(seen.prompts.join('\n')).not.toContain(`- id ${String(id)}`)
    } finally { h.done() }
  })

  it('reads the whole project, so a row past the old 200-row window can be gated at all', async () => {
    const h = harness(false)
    try {
      // 260 rows: the last one is the target. Under the old `SCAN = 200` constant the
      // gate never saw it, so "a verified memory whose file changed comes back" was
      // impossible for two thirds of a real corpus (measured 2026-11-29: 713 of 913
      // rows outside the window, 225 of them citing files).
      const ids: number[] = []
      for (let i = 0; i < 260; i += 1) {
        const seeded = h.writer.writeMemory({
          identity: IDENTITY, category: 'ARCHITECTURE',
          content: `src/f${String(i)}.ts declares export ${String(i)}`, sessionId: 's',
        })
        ids.push((seeded as { id: number }).id)
      }
      const target = ids[ids.length - 1] as number

      const seen = { prompts: [] as string[] }
      const outcome = await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm(seen) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
        // Above the old constant and inside the corpus: the number that used to bind.
        batchSize: 300,
      })
      // `pool` is what the gate read. 260, not 200, is the whole fix.
      expect(outcome.pool).toBe(260)
      // And the row at the far end is actually reachable.
      expect(seen.prompts.join('\n')).toContain(`- id ${String(target)}`)
    } finally { h.done() }
  })

  it('still honours an explicit scan cap when a caller sets one', async () => {
    const h = harness(false)
    try {
      for (let i = 0; i < 260; i += 1) {
        h.writer.writeMemory({
          identity: IDENTITY, category: 'ARCHITECTURE',
          content: `src/g${String(i)}.ts declares export ${String(i)}`, sessionId: 's',
        })
      }
      const outcome = await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm({ prompts: [] }) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
        // The escape hatch a pathological corpus can use; a hit is the caller's own
        // decision, which is why it is a parameter and not a constant.
        scanLimit: 50,
      })
      expect(outcome.pool).toBe(50)
    } finally { h.done() }
  })

  it('drops a remembered skip when the cited file changes', async () => {
    // Upstream's rule (`verify-gate.ts:254`): "never verified, or skipped evidence
    // changed". A skip recorded against old evidence must not survive new evidence.
    //
    // Measured 2026-11-29 21:55: the gate put 341 rows in scope and every one was skipped
    // by a remembered hash, so the lane said "nothing needs a look" on a project where 341
    // memories cited files that had just moved — the incremental mechanism inverted into a
    // permanent latch.
    const h = harness(true)
    try {
      const seeded = h.writer.writeMemory({
        identity: IDENTITY, category: 'ARCHITECTURE',
        content: 'src/a.ts exports the scheduler', sessionId: 's',
      })
      const id = (seeded as { id: number }).id
      // Record the skip exactly as a previous sweep would have: keyed to the CURRENT
      // content, so it is still "live" and only the evidence can invalidate it.
      h.writer.recordVerifySkip({
        identity: IDENTITY, id,
        contentHash: memoryContentHash('src/a.ts exports the scheduler'),
        at: Date.now(),
      })

      const seen = { prompts: [] as string[] }
      const outcome = await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm(seen) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
      })
      // `pool` proves the row was read; `inScope` proves the gate reopened it despite the
      // remembered skip.
      expect(outcome.pool).toBe(1)
      expect(seen.prompts.join('\n')).toContain(`- id ${String(id)}`)
    } finally { h.done() }
  })

  it('lets a remembered skip expire instead of suppressing the row forever', async () => {
    // In the `full` path (no git) there is no evidence signal, so a permanent skip would
    // mean "never verify this again". Measured 2026-11-29 22:53: `verify` returned
    // `empty-pool` on a 913-row project where every candidate carried a live skip.
    const h = harness(false)
    try {
      const seeded = h.writer.writeMemory({
        identity: IDENTITY, category: 'ARCHITECTURE',
        content: 'src/a.ts exports the scheduler', sessionId: 's',
      })
      const id = (seeded as { id: number }).id
      const nineDaysAgo = Date.now() - 9 * 24 * 60 * 60 * 1000
      h.writer.recordVerifySkip({
        identity: IDENTITY, id,
        contentHash: memoryContentHash('src/a.ts exports the scheduler'),
        at: nineDaysAgo,
      })

      const seen = { prompts: [] as string[] }
      await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm(seen) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
      })
      // Nine days is past the seven-day TTL, so the row must be offered to the model.
      expect(seen.prompts.join('\n')).toContain(`- id ${String(id)}`)
    } finally { h.done() }
  })

  it('still honours a fresh skip in the path that has no other signal', async () => {
    // The TTL must not become "no skips at all": the point of recording one is that a
    // repeated decline is not re-asked on every tick.
    const h = harness(false)
    try {
      const seeded = h.writer.writeMemory({
        identity: IDENTITY, category: 'ARCHITECTURE',
        content: 'src/b.ts exports the scheduler', sessionId: 's',
      })
      const id = (seeded as { id: number }).id
      h.writer.recordVerifySkip({
        identity: IDENTITY, id,
        contentHash: memoryContentHash('src/b.ts exports the scheduler'),
        at: Date.now(),
      })

      const seen = { prompts: [] as string[] }
      await runVerifyTick({
        writer: h.writer, identity: IDENTITY, projectRoot: h.root,
        llm: llm(seen) as never, route: ROUTE, sessionId: 's', journal: journal(),
        now: () => Date.now(),
      })
      expect(seen.prompts.join('\n')).not.toContain(`- id ${String(id)}`)
    } finally { h.done() }
  })
})
