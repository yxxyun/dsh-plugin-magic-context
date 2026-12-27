/**
 * Cross-process lease on a background-task domain.
 *
 * Why this exists separately from `compartment-lease.ts`, which has the same
 * shape: the two guard different state with different lifetimes. A compartment
 * lease is per session and lives for one pass; a dream lease is per project and
 * per lease domain (`dream:memory:<project>`), and it must survive a long
 * `verify` that outlives a single turn. Sharing one table would mean one row
 * namespace for two unrelated concepts, and a session id could collide with a
 * lease key.
 *
 * What a lost race costs here is worse than a lost compartment race: two dreamer
 * processes both read the same memory rows, both decide to archive the same
 * entries, and the second one applies a verdict computed against state the first
 * already changed. `curate` merging a cluster that no longer exists is the
 * concrete failure.
 *
 * The TTL is the real safety net: a crashed holder's row expires after
 * `DREAM_LEASE_TTL_MS` whether or not liveness detection works, so a failed
 * reclaim only delays the next run rather than wedging the scheduler forever.
 */
import { isPidAlive } from "./compartment-lease.js";
/** How long a lease stays valid without renewal. */
export const DREAM_LEASE_TTL_MS = 15 * 60 * 1000;
/**
 * How long a lease held by another fiber of THIS process must sit untouched before it is
 * treated as abandoned. A live holder refreshes on every run, so this only ever reclaims
 * a row whose owner stopped working.
 */
const SAME_PID_GRACE_MS = 60_000;
const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS dream_lease(
  lease_key TEXT PRIMARY KEY,
  holder_id TEXT NOT NULL,
  owner_pid INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`;
export function openDreamLease(options) {
    const { db } = options;
    const now = options.now ?? Date.now;
    const pidAlive = options.pidAlive ?? isPidAlive;
    const log = options.log ?? (() => { });
    const ttlMs = options.ttlMs ?? DREAM_LEASE_TTL_MS;
    const holderId = options.holderId ?? `${String(process.pid)}-${Math.random().toString(36).slice(2, 10)}`;
    db.exec(CREATE_TABLE_SQL);
    const blocker = (leaseKey) => {
        const row = db.prepare(`SELECT holder_id AS holderId, owner_pid AS ownerPid,
              acquired_at AS acquiredAt, expires_at AS expiresAt
         FROM dream_lease
        WHERE lease_key = ? AND expires_at > ?`).get(leaseKey, now());
        return row ?? null;
    };
    const acquire = (leaseKey) => {
        const acquiredAt = now();
        const expiresAt = acquiredAt + ttlMs;
        const ownerPid = process.pid;
        // Reclaim a lease whose owner is gone: waiting out its TTL would stall the
        // scheduler for fifteen minutes after a crash. The delete is fenced on every
        // column we read, so a lease that changed hands in between survives.
        const existing = blocker(leaseKey);
        // A lease left behind by a PREVIOUS fiber of this same process is dead too, but
        // `pidAlive` cannot see that: the pid is ours, so it looks alive.
        //
        // Measured 2026-11-30 00:23 — disabling and re-enabling the plugin to reload it left
        // `verify for dir:… is leased elsewhere` for the full fifteen-minute TTL, because the
        // disposed instance had taken the lease moments earlier. The grace period keeps the
        // rule honest: a holder that is genuinely running refreshes `acquired_at` every run,
        // so only an abandoned row is older than the grace.
        const samePidStale = existing !== null
            && existing.ownerPid === process.pid
            && existing.holderId !== holderId
            && now() - existing.acquiredAt > SAME_PID_GRACE_MS;
        if (existing !== null && (!pidAlive(existing.ownerPid) || samePidStale)) {
            const reclaimed = db.prepare(`DELETE FROM dream_lease
          WHERE lease_key = ? AND holder_id = ? AND owner_pid = ?
            AND acquired_at = ? AND expires_at = ?`).run(leaseKey, existing.holderId, existing.ownerPid, existing.acquiredAt, existing.expiresAt);
            if (Number(reclaimed.changes) === 1) {
                log(leaseKey, `reclaimed dream lease from dead owner holder=${existing.holderId} pid=${String(existing.ownerPid)}`);
            }
        }
        // One statement does the work: insert, or take over only when this holder
        // already owns the row or the row has expired. A live lease held by someone
        // else makes the WHERE fail, so `changes` is 0.
        const result = db.prepare(`INSERT INTO dream_lease
          (lease_key, holder_id, owner_pid, acquired_at, expires_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(lease_key) DO UPDATE SET
          holder_id = excluded.holder_id,
          owner_pid = excluded.owner_pid,
          acquired_at = excluded.acquired_at,
          expires_at = excluded.expires_at
       WHERE dream_lease.holder_id = excluded.holder_id
          OR dream_lease.expires_at <= ?`).run(leaseKey, holderId, ownerPid, acquiredAt, expiresAt, acquiredAt);
        if (Number(result.changes) !== 1)
            return null;
        return { leaseKey, holderId, acquiredAt, expiresAt, ownerPid };
    };
    const renew = (leaseKey) => {
        const at = now();
        const result = db.prepare(`UPDATE dream_lease
          SET expires_at = ?, acquired_at = ?
        WHERE lease_key = ? AND holder_id = ? AND expires_at > ?`).run(at + ttlMs, at, leaseKey, holderId, at);
        return Number(result.changes) === 1;
    };
    const release = (leaseKey) => {
        try {
            db.prepare('DELETE FROM dream_lease WHERE lease_key = ? AND holder_id = ?').run(leaseKey, holderId);
        }
        catch (error) {
            // Losing a release is safe: the row expires on its TTL. Turning transient
            // SQLite contention into a thrown error would fail a completed run.
            log(leaseKey, `lease release failed (${error instanceof Error ? error.message : String(error)}); row expires on its TTL`);
        }
    };
    const heldBy = (leaseKey) => db.prepare('SELECT 1 AS held FROM dream_lease WHERE lease_key = ? AND holder_id = ? AND expires_at > ?').get(leaseKey, holderId, now()) !== undefined;
    return { id: holderId, acquire, renew, release, blocker, heldBy };
}
