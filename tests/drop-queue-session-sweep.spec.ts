/**
 * The queue's real lifecycle: a row lives as long as its session does.
 *
 * Upstream cascades on session deletion (`mc-store::delete_session`), and a dormant
 * session keeps its queue indefinitely. DSH emits no deletion event, so the sessions
 * directory is the authority — and the two failure modes this pins are the ones a time
 * window alone gets wrong: a live-but-dormant session must keep its rows, and an empty
 * scan (wrong root, other DSH_HOME) must delete nothing.
 */
import { describe, expect, it } from 'vitest'
import { sweepOrphanedDrops } from '../src/core/session-sweep.ts'

/** A store stub that only answers the two queue questions. */
function storeWith(sessions: Record<string, number>) {
  const rows = new Map(Object.entries(sessions))
  const deleted: string[] = []
  return {
    deleted,
    listPendingDropSessions: () => [...rows.keys()],
    deletePendingDropsForSession: (sessionId: string) => {
      const count = rows.get(sessionId) ?? 0
      rows.delete(sessionId)
      deleted.push(sessionId)
      return count
    },
  }
}

describe('sweepOrphanedDrops', () => {
  it('deletes the queue of a session with no directory and keeps a dormant one', () => {
    const stores = storeWith({ 'session-gone': 3, 'session-alive': 2 })
    const result = sweepOrphanedDrops(stores, { scan: () => ['session-alive'] })

    expect(result).toEqual({ swept: 3, missing: ['session-gone'], skipped: false })
    expect(stores.deleted).toEqual(['session-gone'])
    expect(stores.listPendingDropSessions()).toEqual(['session-alive'])
  })

  it('deletes nothing when the scan finds no sessions at all', () => {
    // An unreadable root, a stale DSH_HOME, or a machine with no sessions yet all look
    // exactly like this. Treating it as "every session is gone" would wipe every queue.
    const stores = storeWith({ 'session-a': 1, 'session-b': 4 })
    const result = sweepOrphanedDrops(stores, { scan: () => [] })

    expect(result).toEqual({ swept: 0, missing: [], skipped: true })
    expect(stores.deleted).toEqual([])
  })

  it('counts rows, not sessions, when several dead sessions are swept', () => {
    const stores = storeWith({ 'session-x': 2, 'session-y': 5, 'session-live': 1 })
    const result = sweepOrphanedDrops(stores, { scan: () => ['session-live'] })

    expect(result.swept).toBe(7)
    expect(result.missing.sort()).toEqual(['session-x', 'session-y'])
  })
})
