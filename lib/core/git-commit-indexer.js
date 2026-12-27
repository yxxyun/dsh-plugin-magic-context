import { readGitCommitsResult } from "./git-log.js";
import { enforceProjectCap, getLatestIndexedCommitSha, upsertCommits, } from "./git-commit-store.js";
import { saveCommitEmbedding, unembeddedCommits } from "./git-commit-search.js";
/**
 * One indexing pass for a project.
 *
 * Fail-open throughout: a directory that is not a repository, a missing git
 * binary, or an embedder that cannot load all leave the corpus unchanged and
 * report why. Indexing never fails the caller.
 *
 * @param options - database, project, limits, and embedder.
 */
export async function indexCommitsForProject(options) {
    const now = options.now ?? Date.now();
    const log = options.log ?? (() => { });
    const db = options.db;
    // Read only what became reachable since the newest indexed commit.
    const tip = getLatestIndexedCommitSha(db, options.projectPath);
    const read = await readGitCommitsResult(options.projectPath, {
        maxCommits: options.readLimit ?? 2_000,
        ...tip === undefined ? {} : { excludeReachableFrom: tip },
        ...options.projectIdentity === undefined ? {} : { projectIdentity: options.projectIdentity },
        log,
    });
    if (read.failure !== null) {
        return { read: 0, inserted: 0, updated: 0, embedded: 0, evicted: 0, failure: read.failure };
    }
    const commits = read.commits;
    const stored = commits.length === 0
        ? { inserted: 0, updated: 0 }
        : upsertCommits(db, options.projectPath, commits, now);
    const evicted = options.cap === undefined
        ? enforceProjectCap(db, options.projectPath)
        : enforceProjectCap(db, options.projectPath, options.cap);
    // Embedding lane: bounded, and skipped entirely when no embedder was supplied.
    let embedded = 0;
    const embedLimit = options.embedLimit ?? 0;
    if (embedLimit > 0 && options.embed !== undefined && options.modelId !== undefined) {
        const pending = unembeddedCommits(db, options.projectPath, options.modelId, embedLimit);
        if (pending.length > 0) {
            try {
                const vectors = await options.embed(pending.map(row => row.message));
                if (vectors.length === pending.length) {
                    for (const [index, row] of pending.entries()) {
                        const vector = vectors[index];
                        if (vector === undefined || vector.length === 0)
                            continue;
                        saveCommitEmbedding(db, row.sha, options.modelId, vector, now);
                        embedded += 1;
                    }
                }
            }
            catch (error) {
                // A model failure costs ranking quality for this pass, nothing else.
                log(`[git-commits] embedding skipped: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
    }
    return {
        read: commits.length,
        inserted: stored.inserted,
        updated: stored.updated,
        embedded,
        evicted,
    };
}
