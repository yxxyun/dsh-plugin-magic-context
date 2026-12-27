import { cosineScore } from "./vector-math.js";
import { buildPrimerClusters, clusterEligibleForPromotion, summarizePrimerCluster, } from "./primer-cluster.js";
import { blobToFloat32Array, createPrimer, getActivePrimers, getPrimerCandidatesForProject, updatePrimerSupport, } from "./primer-store.js";
/** Similarity is the primary signal for "have we answered this". */
const SEMANTIC_WEIGHT = 0.7;
const TEXT_WEIGHT = 0.3;
const SINGLE_SOURCE_PENALTY = 0.8;
/**
 * Score a primer against the query text.
 *
 * Normalised substring and token overlap, in [0, 1]. Deliberately simple: the
 * embedding carries the real signal, and a cleverer text score would just add a
 * second thing to calibrate.
 */
function textScore(question, query) {
    const normalizedQuestion = question.trim().toLowerCase();
    const normalizedQuery = query.trim().toLowerCase();
    if (normalizedQuery.length === 0)
        return 0;
    if (normalizedQuestion.includes(normalizedQuery))
        return 1;
    // Token overlap: what fraction of the query's words appear in the question.
    const queryTokens = normalizedQuery.split(/[^\p{L}\p{N}_]+/u).filter(token => token.length > 1);
    if (queryTokens.length === 0)
        return 0;
    let matched = 0;
    for (const token of queryTokens) {
        if (normalizedQuestion.includes(token))
            matched += 1;
    }
    return matched / queryTokens.length;
}
/**
 * Search a project's active primers.
 *
 * @param db - the corpus database.
 * @param projectPath - project scope.
 * @param query - the raw query.
 * @param options - limit and the query vector when available.
 * @returns scored hits, best first.
 */
export function searchPrimers(db, projectPath, query, options) {
    const trimmed = query.trim();
    if (trimmed.length === 0 || options.limit <= 0)
        return [];
    const primers = getActivePrimers(db, projectPath);
    if (primers.length === 0)
        return [];
    const modelId = options.queryModelId ?? null;
    const vector = options.queryEmbedding ?? null;
    const hits = [];
    for (const primer of primers) {
        const text = textScore(primer.question, trimmed);
        let semantic;
        if (vector !== null
            && modelId !== null
            && primer.questionEmbeddingModelId === modelId
            && primer.questionEmbedding !== null) {
            semantic = cosineScore(vector, primer.questionEmbedding);
        }
        let score;
        let matchType;
        if (semantic !== undefined && text > 0) {
            score = SEMANTIC_WEIGHT * semantic + TEXT_WEIGHT * text;
            matchType = 'hybrid';
        }
        else if (semantic !== undefined) {
            score = semantic * SINGLE_SOURCE_PENALTY;
            matchType = 'semantic';
        }
        else if (text > 0) {
            score = text * SINGLE_SOURCE_PENALTY;
            matchType = 'text';
        }
        else {
            continue;
        }
        if (score <= 0)
            continue;
        hits.push({
            id: primer.id,
            question: primer.question,
            answer: primer.answer,
            totalSupport: primer.totalSupport,
            lastObservedAt: primer.lastObservedAt,
            score,
            matchType,
        });
    }
    hits.sort((left, right) => right.score - left.score || left.id - right.id);
    return hits.slice(0, options.limit);
}
/**
 * Promote every eligible cluster of a project.
 *
 * The only place that writes primers, and the function a maintenance tick calls.
 *
 * A cluster touching an existing primer refreshes its support and keeps its
 * answer; a cluster with no primer creates one with an EMPTY answer. This adapter
 * has no dreamer, so promotion records the question and leaves the answer to the
 * agent — inventing an answer here would be worse than an obviously empty one,
 * because `ctx_search` would then return a fabricated answer as established fact.
 *
 * @param db - the corpus database.
 * @param projectPath - project scope.
 * @param now - current time.
 * @returns ids of created primers and ids of refreshed ones.
 */
export function promotePrimerClusters(db, projectPath, now = Date.now()) {
    const candidates = getPrimerCandidatesForProject(db, projectPath, now);
    if (candidates.length === 0)
        return { created: [], refreshed: [], candidates: 0, withoutVector: 0 };
    // Reported, not acted on: the vector backfill runs before this in the handler
    // (it needs an async embedder, which this pure function does not have). The
    // count is here so a run that clustered nothing can say whether the reason was
    // "no recurrence" or "no vectors to compare with" — for three months this task
    // reported the first while the second was true.
    const withoutVector = candidates.filter(candidate => candidate.questionEmbedding === null || candidate.questionEmbeddingModelId === null).length;
    const clusters = buildPrimerClusters({
        candidates,
        activePrimers: getActivePrimers(db, projectPath),
    });
    const created = [];
    const refreshed = [];
    for (const cluster of clusters) {
        // A cluster with no candidates is an existing primer nobody re-asked.
        if (cluster.candidates.length === 0)
            continue;
        const summary = summarizePrimerCluster(cluster);
        if (!clusterEligibleForPromotion(summary))
            continue;
        if (cluster.primer !== null) {
            updatePrimerSupport(db, {
                primerId: cluster.primer.id,
                totalSupport: summary.support,
                lastObservedAt: summary.lastObservedAt,
                sourceCandidateIds: summary.sourceCandidateIds,
                ...summary.centroid === null ? {} : { questionEmbedding: summary.centroid },
                ...summary.modelId === null ? {} : { questionEmbeddingModelId: summary.modelId },
                now,
            });
            refreshed.push(cluster.primer.id);
            continue;
        }
        // The question to store is the EARLIEST occurrence's wording: the first time
        // the project asked is the phrasing the answer was shaped around.
        const first = [...cluster.candidates].sort((left, right) => left.sourceMessageTime - right.sourceMessageTime || left.id - right.id)[0];
        if (first === undefined)
            continue;
        created.push(createPrimer(db, {
            projectPath,
            question: first.question,
            totalSupport: summary.support,
            lastObservedAt: summary.lastObservedAt,
            sourceCandidateIds: summary.sourceCandidateIds,
            ...summary.centroid === null ? {} : { questionEmbedding: summary.centroid },
            ...summary.modelId === null ? {} : { questionEmbeddingModelId: summary.modelId },
            now,
        }));
    }
    return { created, refreshed, candidates: candidates.length, withoutVector };
}
/** Re-export so a caller can decode a stored vector without importing the store. */
export { blobToFloat32Array };
