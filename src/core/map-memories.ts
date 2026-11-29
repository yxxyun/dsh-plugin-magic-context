/**
 * `map-memories`: record which repository files back each memory.
 *
 * ## Why this is a separate task from `verify`
 *
 * Upstream splits them for a reason that only shows up at scale: `verify` needs
 * to know WHICH files to look at, and working that out is the expensive half. If
 * every verify run re-derives it, the pool is bounded by how many file references
 * one prompt can carry — which is why this adapter's verify today reads every
 * cited file up front and therefore cannot grow.
 *
 * Splitting it also makes the mapping a DECISION rather than a guess made fresh
 * each time. Once a memory is mapped as file-independent, that is recorded and
 * never asked again.
 *
 * ## Why no model here
 *
 * Upstream uses an agent (`DREAMER_MEMORY_MAPPER_AGENT` with read/grep/glob) to
 * locate backing files, because a memory can cite `director.py` while describing
 * behaviour that lives in `render/aspect.ts`. This adapter starts with the
 * extractor it already trusts (`extractFileReferences`), which reads the paths
 * the text names — 671 of 2,162 active memories name one, measured 2026-11-29.
 *
 * The trade is deliberate and its cost is known: a memory that mentions no path
 * gets the file-independent sentinel, which is a stronger claim than "we looked
 * and found nothing". That is acceptable only because the alternative — no
 * mapping at all — is what keeps the pool frozen today. When the tool loop is
 * proven in `verify`, this lane can grow the same tool loop and revisit the
 * sentinel for rows whose text looked path-free but named an identifier.
 */

import type { MemoryWriter } from './memory-write.ts'
import type { Journal } from './journal.ts'
import { extractFileReferences } from './memory-evidence.ts'

export interface MapMemoriesDeps {
  readonly writer?: MemoryWriter
  readonly identity?: string
  readonly journal?: Journal
  readonly now?: () => number
  /** How many memories to map per run. */
  readonly batchSize?: number
  /**
   * Where the code lives, so cited shorthands can be resolved to real paths.
   *
   * Without it a memory that says `stores.ts` is mapped to `stores.ts`, the gate
   * cannot find that next to the repository root, and the memory is re-verified
   * forever — the exact cost the mapping exists to remove. With it the mapping
   * records `src/core/stores.ts` and `git log` can answer.
   */
  readonly projectRoot?: string
  /**
   * Turns a cited path into a repository path.
   *
   * Injected so the resolver (one `git ls-files` per run) is built by the caller
   * and shared, and so a test can answer without a repository.
   */
  readonly resolvePath?: (cited: string) => string | undefined
}

export interface MapMemoriesOutcome {
  /** Active rows in this project. */
  readonly pool: number
  /** Rows examined this run. */
  readonly scanned: number
  /** Rows that now have a mapping (new rows only). */
  readonly mapped: number
  /** Rows recorded as file-independent. */
  readonly independent: number
  /** File references written across all mapped rows. */
  readonly files: number
  /**
   * Cited paths that could not be resolved to a tracked file.
   *
   * Reported, never stored: a shorthand the repository cannot match is not a
   * file reference, and storing it as written would make the gate treat the
   * memory as permanently stale.
   */
  readonly unresolved: number
  readonly reason?: 'writer-unavailable' | 'read-only' | 'empty-pool'
}

/**
 * Rows per run.
 *
 * Much larger than the model-driven lanes use, because this one makes no model
 * call: the work is a regex over content plus one INSERT per row. Measured on the
 * live corpus 2026-11-29, the whole 400-row pool maps in well under a second.
 *
 * The size matters for a reason other than speed: the pool is capped by
 * `listMemories`, so a small batch means the mapper spends days reaching rows
 * that the incremental verify cannot see until it does. Measured: 159 of 400 rows
 * in one project cite files, but the first 40-row batch mapped only 19 — a
 * 20-hour wait before verify could use the other 140.
 */
const DEFAULT_BATCH = 200

/**
 * Repository-relative path from a reference's raw text.
 *
 * `extractFileReferences` keeps the line suffix (`a.ts:12-14`) because the
 * evidence renderer wants it. A MAPPING must not: `git diff` reports `a.ts`, and
 * a mapping keyed on `a.ts:12-14` would never match a changed file.
 */
export function mappingPath(raw: string): string {
  const colon = raw.lastIndexOf(':')
  if (colon < 0) return raw
  // Only strip when what follows the colon is a line number or range.
  const tail = raw.slice(colon + 1)
  return /^\d+(-\d+)?$/.test(tail) ? raw.slice(0, colon) : raw
}

/**
 * One mapping pass.
 *
 * Idempotent by construction: it only considers rows with no mapping row at all,
 * so a second run over the same pool does nothing. That is what makes it safe to
 * schedule hourly without tracking what it already did.
 */
export async function runMapMemoriesTick(deps: MapMemoriesDeps): Promise<MapMemoriesOutcome> {
  const now = (deps.now ?? Date.now)()
  const writer = deps.writer
  const identity = deps.identity
  const base = { pool: 0, scanned: 0, mapped: 0, independent: 0, files: 0, unresolved: 0 }
  if (writer === undefined || identity === undefined || identity.length === 0) {
    return { ...base, reason: 'writer-unavailable' }
  }
  if (writer.status.readOnly === true) return { ...base, reason: 'read-only' }

  // The pool is every active row, not only the citing ones: a row that cites
  // nothing still needs the independent sentinel, or it stays in the queue
  // forever and this task re-reads it on every tick.
  const pool = writer.listMemories(identity, { now, limit: 400 })
  if (pool.length === 0) return { ...base, reason: 'empty-pool' }

  const unmapped = new Set(writer.unmappedMemoryIds(identity, pool.map(row => row.id)))
  const batch = pool.filter(row => unmapped.has(row.id)).slice(0, deps.batchSize ?? DEFAULT_BATCH)
  if (batch.length === 0) {
    deps.journal?.info('dream-map-memories', 'map-memories: every row is already mapped', {
      pool: pool.length,
    })
    return { ...base, pool: pool.length }
  }

  let mapped = 0
  let independent = 0
  let files = 0
  let unresolved = 0
  for (const row of batch) {
    // A path that appears twice in one memory is one mapping, not two.
    const cited = [...new Set(extractFileReferences(row.content).map(reference => mappingPath(reference.raw)))]
      .filter(path => path.length > 0)
      .sort()
    // Resolve before writing. A shorthand that cannot be resolved is DROPPED
    // rather than stored as written: storing it would put a path in the table
    // that no git query can ever match, and the gate would then treat the memory
    // as permanently stale — re-reading a file that was never at that path.
    const paths: string[] = []
    for (const path of cited) {
      if (deps.resolvePath === undefined) {
        paths.push(path)
        continue
      }
      const resolved = deps.resolvePath(path)
      if (resolved === undefined) {
        unresolved += 1
        continue
      }
      paths.push(resolved)
    }
    const written = writer.recordMemoryMapping({
      identity,
      memoryId: row.id,
      files: paths,
      now,
      origin: 'mapper',
    })
    if (written > 0) {
      mapped += 1
      if (paths.length === 0) independent += 1
      files += paths.length
    }
  }

  deps.journal?.info(
    'dream-map-memories',
    `map-memories: mapped ${String(mapped)} (${String(independent)} file-independent), `
      + `${String(files)} file references, ${String(unresolved)} cited paths unresolved, `
      + `${String(batch.length)} of ${String(pool.length)} examined`,
    { pool: pool.length, scanned: batch.length, mapped, independent, files, unresolved },
  )
  return { pool: pool.length, scanned: batch.length, mapped, independent, files, unresolved }
}
