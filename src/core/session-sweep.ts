/**
 * Delete queued drops whose session no longer exists.
 *
 * Upstream (`mc-store::delete_session`, `crates/mc-store/src/lib.rs:8470`) wipes every
 * session-scoped row when a session is deleted — a second pass walks `sqlite_master`,
 * finds every table with a `session_id` column, and deletes that session's rows. So a
 * drop queue row lives exactly as long as its session does, and no longer.
 *
 * DSH has no session-deletion event to hook. The nearest one, `api-session/removed`, is
 * emitted from `session/disposed` (`dsh-api-session-controller/src/index.ts:158-160`) —
 * i.e. on every close. Deleting drops there would silently discard the queue of a live
 * session the moment its tab closed, which is the opposite of what upstream does. The
 * authority this host does provide is the sessions directory itself: one directory per
 * session under `<DSH_HOME>/sessions/<cwd-key>/<session-id>/`, and a deleted session
 * takes its directory with it.
 *
 * Measured 2026-12-13: of the five sessions holding queued drops, `session-3fdf8ee5-*`
 * had no directory at all (its rows could never land), while the three dormant ones did
 * (upstream would keep those, and so do we).
 *
 * Fails open on purpose. An empty scan means the root is wrong, unreadable, or this
 * build runs against a different `DSH_HOME` — never that every session is gone — so a
 * scan that finds nothing deletes nothing.
 */
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** The directory the host keeps one folder per session in. */
export function resolveSessionsRoot(): string {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/**
 * Session ids that still have a directory under `root`.
 *
 * Two levels: `<cwd-key>/<session-id>`. A missing or unreadable root yields an empty
 * list, which every caller must read as "unknown", not as "none left".
 */
export function scanSessionIds(root: string): string[] {
  const ids: string[] = []
  let buckets: string[]
  try {
    buckets = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return []
  }
  for (const bucket of buckets) {
    try {
      for (const entry of readdirSync(join(root, bucket), { withFileTypes: true })) {
        if (entry.isDirectory()) ids.push(entry.name)
      }
    } catch {
      // One unreadable workspace must not hide every other session.
      continue
    }
  }
  return ids
}

/**
 * Session id → the workspace key it was filed under.
 *
 * The host files every session under `<cwd-key>/<session-id>/`, and that key is the
 * only workspace identity this adapter can see: the session row carries no cwd, and
 * the journal does not record one either. Read-only; an unreadable root yields an
 * empty map, which callers must render as "unknown", not as "no workspace".
 */
export function scanSessionWorkspaces(root: string = resolveSessionsRoot()): Map<string, string> {
  const map = new Map<string, string>()
  let buckets: string[]
  try {
    buckets = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
  } catch {
    return map
  }
  for (const bucket of buckets) {
    try {
      for (const entry of readdirSync(join(root, bucket), { withFileTypes: true })) {
        if (entry.isDirectory() && !map.has(entry.name)) map.set(entry.name, bucket)
      }
    } catch {
      continue
    }
  }
  return map
}

export interface OrphanSweepResult {
  /** Rows deleted. */
  readonly swept: number
  /** Sessions that had queued drops but no directory. */
  readonly missing: readonly string[]
  /** True when the scan found no sessions at all, so nothing was deleted. */
  readonly skipped: boolean
}

/** The store surface this sweep needs. */
export interface OrphanSweepStores {
  listPendingDropSessions(): string[]
  deletePendingDropsForSession(sessionId: string): number
}

/**
 * Sweep queued drops whose session directory is gone.
 *
 * @param stores - the adapter store with the two queue methods.
 * @param options.root - sessions root; defaults to {@link resolveSessionsRoot}.
 * @param options.scan - session-id scan; injectable so tests need no filesystem.
 */
export function sweepOrphanedDrops(
  stores: OrphanSweepStores,
  options: { readonly root?: string; readonly scan?: (root: string) => string[] } = {},
): OrphanSweepResult {
  const root = options.root ?? resolveSessionsRoot()
  const scan = options.scan ?? scanSessionIds
  const alive = new Set(scan(root))
  if (alive.size === 0) return { swept: 0, missing: [], skipped: true }

  const missing: string[] = []
  let swept = 0
  for (const sessionId of stores.listPendingDropSessions()) {
    if (alive.has(sessionId)) continue
    missing.push(sessionId)
    swept += stores.deletePendingDropsForSession(sessionId)
  }
  return { swept, missing, skipped: false }
}
