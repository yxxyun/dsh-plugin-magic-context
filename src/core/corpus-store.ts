/**
 * Own-corpus bootstrap — the plugin's memory database, owned end to end.
 *
 * Cutover (user ruling 2026-10-13): before small-scale distribution the
 * adapter stops sharing upstream Magic Context's `context.db`. Dual-writer
 * conflicts were structural, not incidental — upstream releases near-daily
 * (0.47/0.48/0.49 within four days), the fence had zero version margin, and
 * MC 0.48's indexCoordination treats every non-MC connection as a foreign
 * body. The corpus now lives in the plugin's OWN data dir; the legacy file is
 * read exactly once, by the importer (2026-10-13, retired after the run; the
 * recipe lives in git history at 5c45d04e6), and
 * never touched again. Upstream is followed for FEATURES only, never for
 * storage compatibility.
 *
 * Schema lineage: the shape is inherited verbatim from the upstream v95
 * store the corpus was imported from (validated against the live DDL
 * 2026-10-13), so `MEMORY_SCHEMA_MAX_VERSION` keeps guarding the SAME
 * numbering — but from this module on, every new `schema_migrations` row is
 * OURS: a version above the ceiling can only mean this build is older than
 * the corpus, which must fence exactly as before.
 *
 * Table set: exactly what the openers touch (memory-bridge / memory-write /
 * profile-write / memory-search / vector-lane), nothing more. Upstream
 * subsystems the adapter never reads (workspaces, authority guards, tags,
 * session_meta, primers, git_commits_fts …) are deliberately absent:
 *  - `workspaces` absence is by design — domain resolution reads the
 *    adapter's own domains tables (design v2, no workspace takeover);
 *  - authority-guard triggers protected upstream's module-managed projects;
 *    no such modules exist here, so the writer's hasAuthority=false path is
 *    the honest one.
 */
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** The version this build creates and understands. Own lineage, inherited shape. */
/**
 * 96: the `memory_verifications` side table (upstream v95 already had it; this
 * adapter's corpus stopped at 95 without it, so the number moves forward rather
 * than pretending the table was always there).
 *
 * The mural cue columns are already part of the inherited v95 shape, so no bump
 * was needed for them: `memories` has carried mural_cue / mural_cue_hash /
 * mural_cue_at / mural_cue_rejection_count since the corpus was first created
 * here. Only the read/write paths were missing.
 */
export const CORPUS_SCHEMA_VERSION = 96

/** Marker row for a corpus imported from the legacy shared store. The main
 * fence lane reads `MAX(version) WHERE version < 10000`, so sidecar markers
 * at ≥ 10000 never influence it. */
export const CORPUS_IMPORT_MARKER_VERSION = 10_001

export type CorpusBootstrapOutcome =
  | 'exists' // a corpus is already there — hands off, whatever its shape
  | 'created' // no file: schema laid down
  | 'repaired-empty' // a 0-byte file existed (a failed opener's residue): replaced
  | 'failed' // create or sanity check threw — caller proceeds; openers will refuse loudly

const SCHEMA_DDL = `
  CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT,
    applied_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_path TEXT NOT NULL,
    category TEXT NOT NULL,
    content TEXT NOT NULL,
    normalized_hash TEXT NOT NULL,
    importance INTEGER,
    scope TEXT NOT NULL DEFAULT 'project',
    shareable INTEGER NOT NULL DEFAULT 0,
    source_session_id TEXT,
    source_type TEXT DEFAULT 'historian',
    seen_count INTEGER DEFAULT 1,
    retrieval_count INTEGER DEFAULT 0,
    first_seen_at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL,
    last_retrieved_at INTEGER,
    status TEXT DEFAULT 'active',
    expires_at INTEGER,
    verification_status TEXT DEFAULT 'unverified',
    verified_at INTEGER,
    classified_at INTEGER,
    superseded_by_memory_id INTEGER,
    merged_from TEXT,
    metadata_json TEXT,
    mural_cue TEXT,
    mural_cue_hash TEXT,
    mural_cue_at INTEGER,
    mural_cue_rejection_count INTEGER NOT NULL DEFAULT 0,
    UNIQUE(project_path, category, normalized_hash)
  );
  CREATE INDEX idx_memories_project_status_category ON memories(project_path, status, category);
  CREATE INDEX idx_memories_project_status_expires ON memories(project_path, status, expires_at);
  CREATE INDEX idx_memories_project_category_hash ON memories(project_path, category, normalized_hash);

  CREATE VIRTUAL TABLE memories_fts USING fts5(
    content, category, content='memories', content_rowid='id', tokenize='porter unicode61');

  CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
    INSERT INTO memories_fts(rowid, content, category) VALUES (new.id, new.content, new.category);
  END;
  CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, category) VALUES ('delete', old.id, old.content, old.category);
  END;
  CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN
    INSERT INTO memories_fts(memories_fts, rowid, content, category) VALUES ('delete', old.id, old.content, old.category);
    INSERT INTO memories_fts(rowid, content, category) VALUES (new.id, new.content, new.category);
  END;

  CREATE TABLE memory_embeddings (
    memory_id INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    embedding BLOB NOT NULL,
    model_id TEXT NOT NULL,
    PRIMARY KEY(memory_id, model_id)
  );


  /**
   * Which repository files back each memory, and when each was last checked.
   *
   * Upstream's table, kept column-for-column (storage-memory-verifications.ts
   * and storage-db.ts:1587), because the semantics are subtle in a way a
   * redesign would lose:
   *
   *  - verified_at = 0 means MAPPED but not yet content-verified. map-memories
   *    writes rows with 0; verify promotes them to a timestamp. A single
   *    "verified" boolean could not express "we know which files to look at, we
   *    have not looked yet", and that state is the whole point of the mapper.
   *  - file_path = '' (MEMORY_VERIFICATION_SENTINEL) means the memory is
   *    file-independent — a decision someone made, recorded so the mapper never
   *    asks about it again. NULL would have been ambiguous with "no rows yet".
   *  - mapping_origin separates rows a mapper authored from rows a host wrote
   *    as a fallback, so a later pass can tell whose judgement it is trusting.
   *
   * NOTE: this comment lives inside a template literal. Never put a backtick in
   * it — the first one ends the SQL string, and the resulting parse error points
   * at an innocent line two hundred characters later.
   */
  CREATE TABLE IF NOT EXISTS memory_verifications (
    memory_id    INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
    file_path    TEXT NOT NULL,
    verified_at  INTEGER NOT NULL,
    mapped_at    INTEGER NOT NULL DEFAULT 0,
    mapping_origin TEXT NOT NULL DEFAULT 'mapper',
    PRIMARY KEY (memory_id, file_path)
  );
  CREATE INDEX IF NOT EXISTS idx_memory_verifications_memory ON memory_verifications(memory_id);

  CREATE TABLE memory_mutation_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_path TEXT NOT NULL,
    mutation_type TEXT NOT NULL CHECK (mutation_type IN ('archive', 'delete', 'update', 'superseded')),
    target_memory_id INTEGER NOT NULL,
    superseded_by_id INTEGER,
    category TEXT,
    new_content TEXT,
    queued_at INTEGER NOT NULL
  );
  CREATE INDEX idx_memory_mutation_log_project ON memory_mutation_log(project_path, id);
  CREATE INDEX idx_memory_mutation_log_visibility ON memory_mutation_log(project_path, category, id, target_memory_id);
  CREATE INDEX idx_memory_mutation_log_target ON memory_mutation_log(project_path, target_memory_id, id);

  CREATE TABLE project_state (
    project_path TEXT PRIMARY KEY,
    project_memory_epoch INTEGER NOT NULL DEFAULT 0,
    project_user_profile_version INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE user_memories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    promoted_at INTEGER NOT NULL,
    source_candidate_ids TEXT DEFAULT '[]',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    source_candidate_provenance TEXT
  );

  CREATE TABLE user_memory_candidates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    content TEXT NOT NULL,
    session_id TEXT NOT NULL,
    source_compartment_start INTEGER,
    source_compartment_end INTEGER,
    created_at INTEGER NOT NULL
  );
`

/**
 * Make sure an own-corpus store exists at `dbPath`. Idempotent, fail-open:
 * every non-`exists` outcome still lets the caller open the store and hit
 * the same refusals the openers would have raised anyway. An EXISTING file
 * is never touched — an operator-pointed legacy store keeps its shape and
 * the fence keeps guarding it.
 */
/**
 * Bring an existing corpus up to the current version.
 *
 * `SCHEMA_DDL` describes a FRESH corpus and is only executed when the file is
 * new or empty. Every later addition therefore needs its own step here, and
 * forgetting one is silent: the DDL and the code disagree, the new table or
 * column simply does not exist, and the feature that needs it reports zero
 * results rather than an error.
 *
 * Measured 2026-11-29: `memory_verifications` was added to the DDL and the
 * version bumped to 96, but `ensureOwnCorpusStore` returned `exists` for the live
 * 44 MB corpus before reaching it. `map-memories` then reported `mapped 0` on
 * three projects — no error anywhere, because `recordMemoryMapping` guards on the
 * table's existence and quietly returns 0.
 *
 * Every step is idempotent (`IF NOT EXISTS`), so re-running is safe and a corpus
 * that already has the shape is left untouched.
 */
const CORPUS_MIGRATIONS: readonly { version: number; name: string; up: (db: DatabaseSync) => void }[] = [
  {
    version: 96,
    name: 'memory_verifications: the memory-to-files mapping table',
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS memory_verifications (
          memory_id    INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
          file_path    TEXT NOT NULL,
          verified_at  INTEGER NOT NULL,
          mapped_at    INTEGER NOT NULL DEFAULT 0,
          mapping_origin TEXT NOT NULL DEFAULT 'mapper',
          PRIMARY KEY (memory_id, file_path)
        );
        CREATE INDEX IF NOT EXISTS idx_memory_verifications_memory ON memory_verifications(memory_id);
      `)
    },
  },
]

export function ensureOwnCorpusStore(dbPath: string): { outcome: CorpusBootstrapOutcome; detail?: string } {
  try {
    const existed = existsSync(dbPath)
    if (existed && statSync(dbPath).size > 0) {
      // An existing corpus still needs whatever landed since it was created.
      const migrated = migrateOwnCorpus(dbPath)
      return migrated.length === 0
        ? { outcome: 'exists' }
        : { outcome: 'exists', detail: `migrated to v${String(CORPUS_SCHEMA_VERSION)}: ${migrated.join(', ')}` }
    }
    mkdirSync(dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('BEGIN')
      db.exec(SCHEMA_DDL)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES(?, ?, ?)')
        .run(CORPUS_SCHEMA_VERSION, 'own-corpus init (inherited upstream v95 shape)', Date.now())
      db.exec('COMMIT')
    } finally {
      db.close()
    }
    return { outcome: existed ? 'repaired-empty' : 'created', detail: `v${String(CORPUS_SCHEMA_VERSION)}` }
  } catch (error) {
    return { outcome: 'failed', detail: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * Apply the pending steps, returning the names of those that ran.
 *
 * A corpus whose `schema_migrations` cannot be read is left alone: guessing at a
 * schema this adapter did not create is how a writer damages a database it only
 * meant to read.
 */
function migrateOwnCorpus(dbPath: string): string[] {
  const applied: string[] = []
  let db: DatabaseSync | undefined
  try {
    db = new DatabaseSync(dbPath)
    const row = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as
      | { version: number | null }
      | undefined
    const current = row?.version ?? CORPUS_SCHEMA_VERSION
    if (current >= CORPUS_SCHEMA_VERSION) return applied
    for (const step of CORPUS_MIGRATIONS) {
      if (step.version <= current) continue
      step.up(db)
      db.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES(?, ?, ?)')
        .run(step.version, step.name, Date.now())
      applied.push(`v${String(step.version)}`)
    }
  } catch {
    return applied
  } finally {
    db?.close()
  }
  return applied
}
