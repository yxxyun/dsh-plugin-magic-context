/**
 * Which memories need re-checking, given what changed on disk.
 *
 * ## The problem this solves
 *
 * `verify` today skips a row when its CONTENT hash is unchanged. That answers
 * "did the memory change", which is the wrong question: a memory saying
 * "director.py:707 gates the aspect ratio" stays byte-identical while the code
 * it describes is rewritten three times. Nothing brings it back into the pool.
 *
 * Upstream's answer (verify-gate.ts:228-265) is to compare each memory's
 * `verified_at` against the commit time of the files it cites. Three conditions
 * put a row back in scope, and all three are needed:
 *
 *  1. a mapped file no longer exists — the claim lost its referent;
 *  2. a mapped file has an UNCOMMITTED edit — `git log` cannot see the working
 *     tree, and an edit in progress is exactly when a memory goes stale;
 *  3. a mapped file's last commit is at or after the memory was verified.
 *
 * ## Why git, and why the log rather than the diff
 *
 * A `git diff <lastHead>` answers "what changed since that commit", which is a
 * property of the REPOSITORY. The gate needs a property of each MEMORY: rows
 * verified at different times have different "since". So the window starts at the
 * OLDEST `verified_at` among the candidates, and each row decides for itself.
 *
 * ## Failure direction
 *
 * Any git failure returns "verify everything". Skipping a stale memory is
 * invisible; re-checking a fresh one only costs a read.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { existsSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

const exec = promisify(execFile)

/**
 * A memory's verification state, as the gate needs it.
 *
 * `verifiedAt === 0` means mapped-but-never-verified, which is always in scope.
 * `files` empty means file-independent: nothing can make it stale, so it never
 * re-enters on evidence — only a content change would, and that is the caller's
 * own skip-hash gate.
 */
export interface GateMemory {
  readonly id: number
  readonly verifiedAt: number
  readonly files: readonly string[]
}

export interface GateResult {
  /** Ids that must be re-checked. */
  readonly inScope: readonly number[]
  /** Ids the gate could skip: verified, and nothing they cite has moved. */
  readonly fresh: readonly number[]
  readonly reason: 'incremental' | 'full' | 'broad'
  readonly detail?: string
}

/** Git reports second granularity; a verification at 10:00:00.900 must cover a commit at 10:00:00. */
const SECOND_SLACK_MS = 1_000

async function git(cwd: string, args: readonly string[], maxBuffer = 4 * 1024 * 1024): Promise<string | null> {
  try {
    const { stdout } = await exec('git', args, {
      cwd,
      timeout: 10_000,
      maxBuffer,
      encoding: 'utf8',
      windowsHide: true,
    })
    return stdout
  } catch {
    return null
  }
}

/** The absolute git top-level for `cwd`, or null when this is not a repository. */
export async function resolveGitRoot(cwd: string): Promise<string | null> {
  const out = await git(cwd, ['rev-parse', '--show-toplevel'])
  const root = out?.trim()
  return root === undefined || root.length === 0 ? null : root
}

/** Current HEAD, or null when absent (fresh repo, no commits). */
export async function readGitHead(cwd: string): Promise<string | null> {
  const out = await git(cwd, ['rev-parse', 'HEAD'])
  const head = out?.trim()
  return head !== undefined && /^[0-9a-f]{40}$/i.test(head) ? head : null
}

/**
 * Files with a working-tree edit right now.
 *
 * Includes untracked files: a new file a memory could not have been checked
 * against is a change too, and `git diff` alone would not list it.
 */
export async function readUncommittedFiles(gitRoot: string): Promise<ReadonlySet<string>> {
  const out = await git(gitRoot, ['status', '--porcelain', '-z', '--untracked-files=all'])
  if (out === null) return new Set()
  const files = new Set<string>()
  // Porcelain v1 -z: each record is "XY <path>" with a NUL terminator, and the
  // shape differs for renames (two paths back to back). Rather than parse every
  // case, take whatever follows the two status characters — a superset is safe
  // here because the gate re-verifies on a match.
  for (const record of out.split('\0')) {
    if (record.length < 4) continue
    const path = record.slice(3)
    if (path.length > 0) files.add(path)
  }
  return files
}

/**
 * Last commit time (epoch ms) for every file touched at or after `sinceMs`.
 *
 * `git log --name-only --format=%ct` block format:
 *
 *     <unix-seconds>
 *     file-a
 *     file-b
 *     (blank)
 *
 * Newest first, so the FIRST time a path is seen is its latest commit time —
 * assign and skip later sightings.
 */
export async function readFileChangeTimes(
  gitRoot: string,
  sinceMs: number,
): Promise<ReadonlyMap<string, number> | null> {
  const sinceSec = Math.max(0, Math.floor(sinceMs / 1000))
  const out = await git(gitRoot, [
    'log',
    `--since=${String(sinceSec)}`,
    '--name-only',
    '--format=%ct',
    '--no-merges',
  ])
  if (out === null) return null
  const times = new Map<string, number>()
  let current: number | undefined
  for (const raw of out.split('\n')) {
    const line = raw.trim()
    if (line.length === 0) continue
    if (/^\d{9,}$/.test(line)) {
      current = Number(line) * 1_000
      continue
    }
    if (current === undefined) continue
    // First sighting wins: git walks newest → oldest.
    if (!times.has(line)) times.set(line, current)
  }
  return times
}

/**
 * Decide which memories still need a look.
 *
 * `projectDirectory` may be any directory inside the repository; the gate
 * resolves the top level itself so paths in the mapping (repo-relative) compare
 * against git's output without the caller knowing where the root is.
 */
export async function gateMemories(input: {
  readonly projectDirectory: string
  readonly memories: readonly GateMemory[]
  readonly now: number
  /**
   * Broad mode: ignore what changed and walk the whole pool, oldest-verified
   * first, bounded by a persisted cycle watermark.
   *
   * This is the lane that catches a WRONG mapping. The incremental gate only
   * asks "did a mapped file move"; if a memory was mapped to the wrong file, that
   * file never moves and the memory is never looked at again. A broad pass
   * ignores the mapping entirely.
   *
   * The watermark matters because a large pool cannot be verified in one tick:
   * without it every broad run would restart from the top and the tail would
   * never be reached. `cycleStartAt` is supplied by the caller (persisted on the
   * schedule row) so consecutive runs share one cycle.
   */
  readonly forceBroad?: boolean
  readonly cycleStartAt?: number
  /** Rows this run may take. The rest wait for the next tick of the same cycle. */
  readonly limit?: number
}): Promise<GateResult> {
  const all = (reason: GateResult['reason'], detail?: string): GateResult => ({
    inScope: input.memories.map(memory => memory.id),
    fresh: [],
    reason,
    ...detail === undefined ? {} : { detail },
  })
  if (input.memories.length === 0) return { inScope: [], fresh: [], reason: 'incremental' }

  // Broad mode does not consult git at all: the question is "what have we not
  // looked at in this cycle", not "what moved". Placed before the repository
  // check so a non-git project can still be swept.
  if (input.forceBroad === true) {
    const cycleStartAt = input.cycleStartAt ?? input.now
    const due = input.memories
      .filter(memory => memory.verifiedAt < cycleStartAt)
      // Oldest first: the point of draining across ticks is that the rows at
      // greatest risk of being stale are reached before the tick budget runs out.
      .sort((left, right) => left.verifiedAt - right.verifiedAt || left.id - right.id)
    const capped = input.limit === undefined ? due : due.slice(0, Math.max(0, input.limit))
    const taken = new Set(capped.map(memory => memory.id))
    return {
      inScope: capped.map(memory => memory.id),
      fresh: [...input.memories.filter(memory => !taken.has(memory.id)).map(memory => memory.id)],
      reason: 'broad',
      detail: `broad cycle from ${String(cycleStartAt)}: ${String(due.length)} remain, ${String(capped.length)} this run`,
    }
  }

  // File-independent rows never come back on evidence. Counting them as fresh is
  // honest: nothing on disk can contradict them.
  const evidenceBacked = input.memories.filter(memory => memory.files.length > 0)
  const independent = input.memories.filter(memory => memory.files.length === 0)
  if (evidenceBacked.length === 0) {
    return { inScope: [], fresh: independent.map(memory => memory.id), reason: 'incremental' }
  }

  const resolvedRoot = await resolveGitRoot(input.projectDirectory)
  if (resolvedRoot === null) {
    return all('full', 'not a git repository; every memory is re-checked')
  }
  const gitRoot = resolvedRoot

  // The window starts at the OLDEST verification among candidates: a row verified
  // last week needs commits back to last week, one verified today does not — but
  // one log call must serve all of them.
  const verifiedTimes = evidenceBacked
    .map(memory => memory.verifiedAt)
    .filter(provided => provided > 0)
  const sinceMs = verifiedTimes.length > 0 ? Math.min(...verifiedTimes) : input.now
  const changeTimes = await readFileChangeTimes(gitRoot, sinceMs)
  if (changeTimes === null) return all('full', 'git log unavailable; every memory is re-checked')

  const head = await readGitHead(gitRoot)
  const uncommitted = head === null ? new Set<string>() : await readUncommittedFiles(gitRoot)

  const inScope: number[] = []
  const fresh: number[] = [...independent.map(memory => memory.id)]
  for (const memory of evidenceBacked) {
    // Never content-verified: mapped, but nobody has looked.
    if (memory.verifiedAt === 0) {
      inScope.push(memory.id)
      continue
    }
    const stale = memory.files.some(file => {
      const absolute = isAbsolute(file) ? file : resolve(gitRoot, file)
      if (!existsSync(absolute)) return true
      // Normalize legacy Windows/absolute paths inside `gitRoot` to POSIX
      // repo-relative keys so `uncommitted` and `changeTimes` lookups match.
      const relKey = (() => {
        if (isAbsolute(file) || /^[a-zA-Z]:[\\/]/.test(file)) {
          const rel = relative(gitRoot, resolve(file))
          if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) {
            return rel.replace(/\\/g, '/')
          }
        }
        return file.replace(/\\/g, '/').replace(/^\.\//, '')
      })()
      if (uncommitted.has(relKey)) return true
      const changedAt = changeTimes.get(relKey) ?? 0
      return changedAt >= memory.verifiedAt - SECOND_SLACK_MS
    })
    if (stale) inScope.push(memory.id)
    else fresh.push(memory.id)
  }
  return { inScope, fresh, reason: 'incremental' }
}
