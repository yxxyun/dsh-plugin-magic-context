/**
 * A lease left behind by a previous fiber of the SAME process.
 *
 * `openDreamLease` reclaims a lease whose owner pid is dead, because waiting out a
 * fifteen-minute TTL after a crash stalls the scheduler. That rule cannot see the case
 * this file covers: the owner pid is *ours*, so it looks perfectly alive, while the fiber
 * that took the lease has been disposed.
 *
 * Measured 2026-11-30 00:23 — disabling and re-enabling the plugin (the only way to
 * reload it without a full restart) left
 *
 *     dream: verify for dir:addef9f024b0 is leased elsewhere
 *
 * for the whole TTL, because the disposed instance had acquired the lease moments before
 * it went away.
 *
 * The grace period is what keeps this from stealing a live lease: a holder that is really
 * running refreshes `acquired_at` on every run, so only an abandoned row is old enough.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDreamLease } from '../src/core/dream-lease.ts'

const KEY = 'dream:memory:git:lease'

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-lease-'))
  const db = new DatabaseSync(join(dir, 'l.db'))
  return { db, done: () => { try { db.close() } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }) } }
}

/** A lease row as a disposed fiber would have left it. */
function plantLease(db: DatabaseSync, fields: { holderId: string; ownerPid: number; acquiredAt: number; expiresAt: number }) {
  db.exec(`CREATE TABLE IF NOT EXISTS dream_lease(
    lease_key TEXT PRIMARY KEY, holder_id TEXT NOT NULL, owner_pid INTEGER NOT NULL,
    acquired_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)`)
  db.prepare('INSERT OR REPLACE INTO dream_lease VALUES (?, ?, ?, ?, ?)')
    .run(KEY, fields.holderId, fields.ownerPid, fields.acquiredAt, fields.expiresAt)
}

describe('reclaiming an abandoned lease from this same process', () => {
  it('takes over a same-pid lease that has sat past the grace period', () => {
    const h = harness()
    try {
      const now = 10_000_000
      // The disposed fiber: our pid, a different holder id, acquired two minutes ago.
      plantLease(h.db, { holderId: 'old-fiber', ownerPid: process.pid, acquiredAt: now - 120_000, expiresAt: now + 780_000 })
      const lease = openDreamLease({ db: h.db, now: () => now })
      expect(lease.acquire(KEY)).not.toBeNull()
      expect(lease.heldBy(KEY)).toBe(true)
    } finally { h.done() }
  })

  it('leaves a same-pid lease alone inside the grace period', () => {
    const h = harness()
    try {
      const now = 10_000_000
      // Ten seconds old: this could be a holder that is genuinely mid-run.
      plantLease(h.db, { holderId: 'other-fiber', ownerPid: process.pid, acquiredAt: now - 10_000, expiresAt: now + 890_000 })
      const lease = openDreamLease({ db: h.db, now: () => now })
      expect(lease.acquire(KEY)).toBeNull()
      // And the row still belongs to whoever held it.
      expect(lease.blocker(KEY)?.holderId).toBe('other-fiber')
    } finally { h.done() }
  })

  it('never touches a live lease from another pid', () => {
    const h = harness()
    try {
      const now = 10_000_000
      plantLease(h.db, { holderId: 'other-proc', ownerPid: process.pid + 1, acquiredAt: now - 600_000, expiresAt: now + 300_000 })
      const lease = openDreamLease({ db: h.db, now: () => now, pidAlive: () => true })
      // A different, living process: its lease is its own no matter how old.
      expect(lease.acquire(KEY)).toBeNull()
    } finally { h.done() }
  })

  it('still reclaims from a dead pid immediately', () => {
    const h = harness()
    try {
      const now = 10_000_000
      plantLease(h.db, { holderId: 'dead', ownerPid: process.pid + 1, acquiredAt: now - 1_000, expiresAt: now + 899_000 })
      const lease = openDreamLease({ db: h.db, now: () => now, pidAlive: () => false })
      // Within the grace period, but the owner is gone: the original rule applies.
      expect(lease.acquire(KEY)).not.toBeNull()
    } finally { h.done() }
  })

  it('releases what it holds', () => {
    const h = harness()
    try {
      const now = 10_000_000
      const lease = openDreamLease({ db: h.db, now: () => now })
      expect(lease.acquire(KEY)).not.toBeNull()
      lease.release(KEY)
      expect(lease.blocker(KEY)).toBeNull()
    } finally { h.done() }
  })
})
