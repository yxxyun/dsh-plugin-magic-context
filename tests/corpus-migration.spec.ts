/**
 * An existing corpus must still receive new tables.
 *
 * The bug this pins (2026-11-29): `memory_verifications` was added to
 * `SCHEMA_DDL` and the version bumped to 96, but `ensureOwnCorpusStore` returned
 * `exists` for a non-empty file before reaching the DDL. The live 44 MB corpus
 * stayed at v95, `map-memories` reported `mapped 0` on every project, and
 * nothing errored — `recordMemoryMapping` guards on the table's existence and
 * quietly returns 0.
 */
import { describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CORPUS_SCHEMA_VERSION, ensureOwnCorpusStore } from '../src/core/corpus-store.ts'

function temp(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mc-migrate-'))
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) }
}

/** A corpus frozen at v95: the schema new code has to upgrade from. */
function writeV95Corpus(path: string): void {
  const db = new DatabaseSync(path)
  db.exec(`
    CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);
    CREATE TABLE memories(
      id INTEGER PRIMARY KEY, project_path TEXT, category TEXT, content TEXT,
      normalized_hash TEXT, importance INTEGER, scope TEXT, shareable INTEGER,
      source_type TEXT, seen_count INTEGER, retrieval_count INTEGER,
      first_seen_at INTEGER, created_at INTEGER, updated_at INTEGER,
      last_seen_at INTEGER, status TEXT, verification_status TEXT, verified_at INTEGER,
      metadata_json TEXT
    );
    INSERT INTO schema_migrations(version, name, applied_at) VALUES(95, 'inherited upstream v95 shape', 1);
    INSERT INTO memories(id, project_path, category, content, status)
      VALUES(1, 'git:x', 'CONSTRAINTS', 'a rule that was here first', 'active');
  `)
  db.close()
}

describe('corpus migration on an existing store', () => {
  it('adds memory_verifications to a corpus that predates it', () => {
    const t = temp()
    const path = join(t.dir, 'memories.db')
    try {
      writeV95Corpus(path)
      const before = new DatabaseSync(path, { readOnly: true })
      expect(before.prepare("SELECT name FROM sqlite_master WHERE name='memory_verifications'").get()).toBeUndefined()
      before.close()

      const outcome = ensureOwnCorpusStore(path)
      // `exists` is still the right outcome — the file was there. The detail is
      // what says work happened, so a silent no-op cannot look identical.
      expect(outcome.outcome).toBe('exists')
      expect(outcome.detail).toContain('migrated')

      const after = new DatabaseSync(path, { readOnly: true })
      expect(after.prepare("SELECT name FROM sqlite_master WHERE name='memory_verifications'").get()).toBeDefined()
      expect(after.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: CORPUS_SCHEMA_VERSION })
      // The row that was already there survives: a migration that loses data is
      // worse than the missing table it was meant to add.
      expect(after.prepare('SELECT COUNT(*) AS c FROM memories').get()).toEqual({ c: 1 })
      after.close()
    } finally { t.done() }
  })

  it('is idempotent: a second call does nothing', () => {
    const t = temp()
    const path = join(t.dir, 'memories.db')
    try {
      writeV95Corpus(path)
      const first = ensureOwnCorpusStore(path)
      expect(first.detail).toContain('migrated')
      const second = ensureOwnCorpusStore(path)
      // No detail means no work: re-running must not re-insert a migration row.
      expect(second.detail).toBeUndefined()
      const db = new DatabaseSync(path, { readOnly: true })
      expect(db.prepare('SELECT COUNT(*) AS c FROM schema_migrations WHERE version = 96').get()).toEqual({ c: 1 })
      db.close()
    } finally { t.done() }
  })

  it('creates a fresh corpus at the current version with the table present', () => {
    const t = temp()
    const path = join(t.dir, 'fresh.db')
    try {
      const outcome = ensureOwnCorpusStore(path)
      expect(outcome.outcome).toBe('created')
      const db = new DatabaseSync(path, { readOnly: true })
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='memory_verifications'").get()).toBeDefined()
      expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: CORPUS_SCHEMA_VERSION })
      db.close()
    } finally { t.done() }
  })

  it('leaves a zero-byte file alone as repairable rather than treating it as a corpus', () => {
    const t = temp()
    const path = join(t.dir, 'empty.db')
    try {
      writeFileSync(path, '')
      const outcome = ensureOwnCorpusStore(path)
      // An empty file has no schema_migrations to read, so it is rebuilt from the
      // DDL rather than migrated.
      expect(outcome.outcome).toBe('repaired-empty')
      const db = new DatabaseSync(path, { readOnly: true })
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name='memory_verifications'").get()).toBeDefined()
      db.close()
    } finally { t.done() }
  })
})
