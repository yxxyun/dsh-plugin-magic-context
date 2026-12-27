import { cosineScore } from "./vector-math.js";
/** Weights shared with the memory lane so merged rankings stay comparable. */
const SEMANTIC_WEIGHT = 0.7;
const FTS_WEIGHT = 0.3;
const SINGLE_SOURCE_PENALTY = 0.8;
/**
 * Turn free text into a safe FTS5 query.
 *
 * FTS5 treats `"`, `*`, `:`, `(`, `)`, `-` and the boolean keywords as syntax, so
 * a raw user query can be a syntax error rather than an empty result. Tokens are
 * reduced to alphanumerics and joined with AND; an empty result means the caller
 * falls back to LIKE.
 *
 * @param query - the raw query.
 */
export function sanitizeCommitFtsQuery(query) {
    const tokens = query
        .split(/[^\p{L}\p{N}_]+/u)
        .map(token => token.trim())
        .filter(token => token.length > 0);
    if (tokens.length === 0)
        return '';
    return tokens.map(token => `"${token.replaceAll('"', '')}"`).join(' AND ');
}
/** Escape LIKE metacharacters so a literal `%` or `_` does not widen the match. */
function escapeLikePattern(value) {
    return value.replace(/[\\%_]/g, character => `\\${character}`);
}
function rowToCommit(row) {
    return {
        sha: row.sha,
        shortSha: row.short_sha,
        message: row.message,
        author: row.author,
        committedAtMs: row.committed_at,
    };
}
/**
 * Search a project's indexed commits.
 *
 * @param db - the corpus database.
 * @param projectPath - the project to search within.
 * @param query - the raw query.
 * @param options - limit, date bounds, and the query vector when available.
 * @returns scored hits, best first.
 */
export function searchGitCommits(db, projectPath, query, options) {
    const trimmed = query.trim();
    if (trimmed.length === 0 || options.limit <= 0)
        return [];
    const semanticWeight = options.semanticWeight ?? SEMANTIC_WEIGHT;
    const ftsWeight = options.ftsWeight ?? FTS_WEIGHT;
    const penalty = options.singleSourcePenalty ?? SINGLE_SOURCE_PENALTY;
    const fetchLimit = Math.max(options.limit * 3, 30);
    const hasBounds = options.from !== undefined || options.to !== undefined;
    const from = options.from ?? Number.MIN_SAFE_INTEGER;
    const to = options.to ?? Number.MAX_SAFE_INTEGER;
    const bounds = hasBounds ? ' AND committed_at >= ? AND committed_at <= ?' : '';
    const boundParams = hasBounds ? [from, to] : [];
    // ---- FTS pass ---------------------------------------------------------
    const bySha = new Map();
    const ftsOrder = [];
    const sanitized = sanitizeCommitFtsQuery(trimmed);
    if (sanitized.length > 0) {
        try {
            const rows = db.prepare(`SELECT c.sha, c.short_sha, c.message, c.author, c.committed_at
           FROM git_commits_fts f
           JOIN git_commits c ON c.sha = f.sha
          WHERE f.project_path = ? AND f.git_commits_fts MATCH ?${bounds}
          ORDER BY rank
          LIMIT ?`).all(projectPath, sanitized, ...boundParams, fetchLimit);
            for (const row of rows) {
                if (!bySha.has(row.sha))
                    ftsOrder.push(row.sha);
                bySha.set(row.sha, rowToCommit(row));
            }
        }
        catch {
            // A malformed MATCH is not fatal: the LIKE fallback below still runs, and it
            // accepts any literal text.
        }
    }
    // ---- LIKE fallback ----------------------------------------------------
    if (bySha.size === 0) {
        const rows = db.prepare(`SELECT sha, short_sha, message, author, committed_at
         FROM git_commits
        WHERE project_path = ? AND message LIKE ? ESCAPE '\\'${bounds}
        ORDER BY committed_at DESC
        LIMIT ?`).all(projectPath, `%${escapeLikePattern(trimmed)}%`, ...boundParams, fetchLimit);
        for (const row of rows) {
            if (!bySha.has(row.sha))
                ftsOrder.push(row.sha);
            bySha.set(row.sha, rowToCommit(row));
        }
    }
    // ---- Semantic pass ----------------------------------------------------
    const semanticScores = new Map();
    const vector = options.queryEmbedding ?? null;
    const modelId = options.queryModelId ?? null;
    if (vector !== null && modelId !== null && modelId !== 'off') {
        for (const [sha, embedding] of loadCommitEmbeddings(db, projectPath, modelId)) {
            const score = cosineScore(vector, embedding);
            if (score > 0)
                semanticScores.set(sha, score);
        }
    }
    // Semantic-only SHAs still need their metadata; fetch it in one statement.
    const semanticOnly = [...semanticScores.keys()].filter(sha => !bySha.has(sha));
    if (semanticOnly.length > 0) {
        const placeholders = semanticOnly.map(() => '?').join(', ');
        const rows = db.prepare(`SELECT sha, short_sha, message, author, committed_at
         FROM git_commits
        WHERE project_path = ? AND sha IN (${placeholders})${bounds}`).all(projectPath, ...semanticOnly, ...boundParams);
        for (const row of rows)
            bySha.set(row.sha, rowToCommit(row));
    }
    // ---- Merge and rank ---------------------------------------------------
    const ftsScores = new Map();
    ftsOrder.forEach((sha, rank) => ftsScores.set(sha, 1 / (rank + 1)));
    const hits = [];
    for (const [sha, commit] of bySha) {
        const fts = ftsScores.get(sha);
        const semantic = semanticScores.get(sha);
        let score;
        let matchType;
        if (semantic !== undefined && fts !== undefined) {
            score = semanticWeight * semantic + ftsWeight * fts;
            matchType = 'hybrid';
        }
        else if (semantic !== undefined) {
            score = semantic * penalty;
            matchType = 'semantic';
        }
        else if (fts !== undefined) {
            score = fts * penalty;
            matchType = 'fts';
        }
        else {
            continue;
        }
        if (score <= 0)
            continue;
        hits.push({
            sha,
            shortSha: commit.shortSha,
            message: commit.message,
            author: commit.author,
            committedAtMs: commit.committedAtMs,
            score,
            matchType,
        });
    }
    hits.sort((left, right) => right.score - left.score || left.sha.localeCompare(right.sha));
    return hits.slice(0, options.limit);
}
/** Read every stored commit vector for a project in one space. */
function loadCommitEmbeddings(db, projectPath, modelId) {
    const rows = db.prepare(`SELECT e.sha, e.embedding
       FROM git_commit_embeddings e
       JOIN git_commits c ON c.sha = e.sha
      WHERE c.project_path = ? AND e.model_id = ?`).all(projectPath, modelId);
    const out = new Map();
    for (const row of rows) {
        const vector = new Float32Array(row.embedding.byteLength / 4);
        // Copy: the buffer belongs to the statement result and is freed by the next
        // query, so holding a view would read released memory.
        new Uint8Array(vector.buffer).set(row.embedding);
        out.set(row.sha, vector);
    }
    return out;
}
/** Store one commit's vector. */
export function saveCommitEmbedding(db, sha, modelId, vector, now) {
    db.prepare(`INSERT INTO git_commit_embeddings(sha, embedding, model_id, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(sha) DO UPDATE SET
       embedding = excluded.embedding,
       model_id = excluded.model_id,
       created_at = excluded.created_at`).run(sha, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength), modelId, now);
}
/** Which commits in a project still lack a vector in this space. */
export function unembeddedCommits(db, projectPath, modelId, limit) {
    return db.prepare(`SELECT c.sha, c.message
       FROM git_commits c
       LEFT JOIN git_commit_embeddings e ON e.sha = c.sha AND e.model_id = ?
      WHERE c.project_path = ? AND e.sha IS NULL
      ORDER BY c.committed_at DESC
      LIMIT ?`).all(modelId, projectPath, Math.max(1, limit));
}
/** How many commits of a project have a vector in this space. */
export function countEmbeddedCommits(db, projectPath, modelId) {
    const row = db.prepare(`SELECT COUNT(*) AS count
       FROM git_commit_embeddings e
       JOIN git_commits c ON c.sha = e.sha
      WHERE c.project_path = ? AND e.model_id = ?`).get(projectPath, modelId);
    return row.count;
}
