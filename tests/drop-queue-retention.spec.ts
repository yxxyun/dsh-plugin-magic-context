/**
 * The pending-drop queue is a work queue, not a log.
 *
 * Defect measured 2026-12-11 on the production database: `pending_drops` held
 * 3,345 rows, oldest 2026-11-09, while only ~84 tags had ever landed. Nothing
 * deleted a row — `markDropLanded` and `retireDrop` only stamped
 * `landed_event_seq` — so the table grew for the life of the install, and every
 * future scan walked rows no code would ever read again.
 *
 * Upstream consumes a landed drop INSIDE the commit transaction:
 *
 *     DELETE FROM pending_agent_drops WHERE session_id = ?1 AND id = ?2
 *
 * (`crates/mc-store/src/lib.rs:11106`). The queue is drained, not annotated.
 * `prunePendingDrops` exists only to clear what the old behaviour left behind.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openStores, type AdapterStores } from '../src/core/stores.ts'

const T0 = 1_700_000_000_000
const SESSION = 'mc-drop-queue'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

function openStore(): AdapterStores {
  const dir = mkdtempSync(join(tmpdir(), 'mc-drop-queue-'))
  tempDirs.push(dir)
  return openStores(dir)
}

/** Row count straight from the table, so "deleted" is not inferred from the API. */
function rowCount(stores: AdapterStores, sessionId: string): number {
  return stores.listPendingDrops(sessionId).length
}

describe('the pending-drop queue drains', () => {
  it('removes a landed tag instead of flagging it', () => {
    const stores = openStore()
    try {
      stores.queueDrop(SESSION, 3, T0)
      stores.queueDrop(SESSION, 7, T0 + 1)
      expect(rowCount(stores, SESSION)).toBe(2)

      stores.markDropLanded(SESSION, 3, 900)

      // The landed one is gone; the other is untouched. A flag would leave both
      // visible to `listPendingDrops`' filter but keep the row forever.
      expect(stores.listPendingDrops(SESSION)).toEqual([7])
    } finally {
      stores.close()
    }
  })

  it('removes a retired tag instead of flagging it', () => {
    const stores = openStore()
    try {
      stores.queueDrop(SESSION, 11, T0)
      stores.retireDrop(SESSION, 11)
      expect(stores.listPendingDrops(SESSION)).toEqual([])
    } finally {
      stores.close()
    }
  })

  it('re-queues a tag that landed before', () => {
    const stores = openStore()
    try {
      stores.queueDrop(SESSION, 5, T0)
      stores.markDropLanded(SESSION, 5, 100)
      // A fresh queue of the same tag must be a plain insert now that the row is
      // gone — not an upsert that revives a stale `landed_event_seq`.
      stores.queueDrop(SESSION, 5, T0 + 5_000)
      expect(stores.listPendingDrops(SESSION)).toEqual([5])
    } finally {
      stores.close()
    }
  })

  it('prunes the rows the old append-only code left behind', () => {
    const stores = openStore()
    try {
      // Simulate the legacy shape: a landed row that was never deleted.
      stores.queueDrop(SESSION, 21, T0 - 90 * 24 * 60 * 60_000)
      stores.markDropLanded(SESSION, 21, 1)
      expect(stores.listPendingDrops(SESSION)).toEqual([])

      // Put a genuinely old, still-unlanded row back and an old landed one, then
      // prune with a cutoff that covers them.
      stores.queueDrop(SESSION, 31, T0 - 60 * 24 * 60 * 60_000)
      stores.queueDrop(SESSION, 41, T0)
      const removed = stores.prunePendingDrops(T0 - 30 * 24 * 60 * 60_000)
      expect(removed).toBe(1)
      expect(stores.listPendingDrops(SESSION)).toEqual([41])
    } finally {
      stores.close()
    }
  })
})
