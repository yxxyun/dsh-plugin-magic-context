/**
 * The message lane of `ctx_search`: raw conversation history, searched through
 * the HOST's own session index.
 *
 * Why this file exists at all, given Magic Context upstream ships an 884-line
 * `message-index.ts` with its own FTS5 table, rowid map, dual watermark and
 * backfill state: none of that is needed here. DSH 0.4 mounts the standalone
 * `ctx.sessionSearch` service (`@deepseek-ai/dsh-session-search-sqlite`), whose
 * `searchSession` answers ranked message-history hits inside one session. DSH
 * 0.3 exposed the narrower `ctx.sessionQuery.searchEvents`; that path remains
 * as a fallback for hosts without the newer service.
 *
 * The two things upstream's indexer does that the host's does not are handled
 * by NOT asking for them:
 *   - it filters out the live tail (everything after the last compartment) so
 *     the model cannot be handed back content already in its window. Here the
 *     whole tail IS the window, so the caller passes the cutoff explicitly;
 *   - it strips system reminders / task notifications before indexing. The host
 *     indexes the persisted event text as-is; the snippet is truncated to a few
 *     hundred characters anyway, so the noise never reaches the model in bulk.
 *
 * Failure discipline: a deployment can disable search (`SESSION_SEARCH_DISABLED`
 * on 0.4, `SESSION_QUERY_SEARCH_DISABLED` when the legacy index is `openAt:
 * never`). That is a deployment fact, not an error the agent should retry, so
 * it maps to a quiet `disabled` outcome the tool reports in one line.
 */
/** Error code the host raises when the index is configured `openAt: never`. */
export const SEARCH_DISABLED_CODE = 'SESSION_QUERY_SEARCH_DISABLED';
/** DSH 0.4's standalone search service is not mounted or is switched off. */
export const SESSION_SEARCH_DISABLED_CODE = 'SESSION_SEARCH_DISABLED';
const EVENT_TYPE_TO_FIELD = {
    'user/message': 'prompt',
    'assistant/message': 'response',
    'assistant/thinking': 'thinking',
    'tool/call': 'tool-call',
    'tool/result': 'tool-result',
};
const FIELD_TO_EVENT_TYPE = {
    prompt: 'user/message',
    response: 'assistant/message',
    thinking: 'assistant/message',
    'tool-call': 'tool/call',
    'tool-result': 'tool/result',
    title: 'session/title',
};
function codeOf(error) {
    if (typeof error !== 'object' || error === null)
        return undefined;
    const candidate = error.code;
    return typeof candidate === 'string' ? candidate : undefined;
}
/**
 * Search one session's persisted history.
 *
 * `liveSeqs` is the set of event seqs the model's current surface still shows.
 * Hits inside it are dropped: they are already in the window, so returning them
 * spends output tokens to say what the model just read (MC `messageOrdinalCutoff`
 * exists for the same reason). Absent = no filtering, which is what a caller
 * with no surface (headless replay) wants.
 */
export async function searchMessageHistory(sessionQuery, request, sessionSearch) {
    const trimmed = request.query.trim();
    if (trimmed.length === 0)
        return { ok: true, hits: [] };
    if (request.signal?.aborted === true)
        return { ok: true, hits: [] };
    if (sessionSearch !== undefined) {
        // DSH 0.4+: the standalone service is authoritative even when disabled.
        // Falling back to the legacy backend here would reopen its first-search
        // reconciliation on a host that intentionally switched search off.
        return searchWithSessionSearch(sessionSearch, request, trimmed);
    }
    if (sessionQuery === undefined) {
        return { ok: false, reason: 'the host exposes no session index' };
    }
    try {
        const page = await sessionQuery.searchEvents({
            sessionId: request.sessionId,
            query: trimmed,
            // Over-fetch: the live tail may swallow a large share of the raw hits,
            // and the caller wants `limit` survivors, not `limit` minus drops.
            limit: Math.max(1, Math.min(100, (request.limit ?? 10) * 3)),
            ...request.eventTypes === undefined || request.eventTypes.length === 0
                ? {}
                : { filters: [{ kind: 'type', values: request.eventTypes }] },
        }, request.signal === undefined ? undefined : { signal: request.signal });
        const live = request.liveSeqs;
        const hits = [];
        for (const item of page.items) {
            const isLive = live?.has(item.seq) === true;
            if (isLive)
                continue;
            // Date range narrows the survivors, so the over-fetch above still has to
            // yield `limit` in-range rows rather than silently returning fewer.
            if (request.from !== undefined && item.time < request.from)
                continue;
            if (request.to !== undefined && item.time > request.to)
                continue;
            hits.push({
                seq: item.seq,
                type: item.type,
                time: item.time,
                snippet: item.snippet ?? '',
                live: false,
            });
            if (hits.length >= (request.limit ?? 10))
                break;
        }
        return { ok: true, hits };
    }
    catch (error) {
        if (codeOf(error) === SEARCH_DISABLED_CODE)
            return { ok: false, reason: 'disabled' };
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
}
async function searchWithSessionSearch(sessionSearch, request, trimmed) {
    try {
        const capabilities = sessionSearch.capabilities?.();
        if (capabilities?.enabled === false)
            return { ok: false, reason: 'disabled' };
        const fields = request.eventTypes === undefined || request.eventTypes.length === 0
            ? undefined
            : [...new Set(request.eventTypes.map(type => EVENT_TYPE_TO_FIELD[type]).filter((field) => field !== undefined))];
        if (fields !== undefined && fields.length === 0)
            return { ok: true, hits: [] };
        const maxLimit = capabilities?.maxLimit ?? 100;
        const limit = Math.max(1, Math.min(maxLimit, 100, (request.limit ?? 10) * 3));
        const result = await sessionSearch.searchSession({
            sessionId: request.sessionId,
            query: trimmed,
            ...fields === undefined ? {} : { fields },
            limit,
            ...request.from === undefined && request.to === undefined
                ? {}
                : {
                    time: {
                        ...request.from === undefined ? {} : { from: request.from },
                        ...request.to === undefined ? {} : { to: request.to },
                    },
                },
        }, request.signal === undefined ? undefined : { signal: request.signal });
        const live = request.liveSeqs;
        const hits = [];
        for (const item of result.items) {
            if (typeof item.seq !== 'number')
                continue;
            if (live?.has(item.seq) === true)
                continue;
            if (request.from !== undefined && item.time < request.from)
                continue;
            if (request.to !== undefined && item.time > request.to)
                continue;
            hits.push({
                seq: item.seq,
                type: FIELD_TO_EVENT_TYPE[item.field] ?? item.field,
                time: item.time,
                snippet: item.snippet ?? '',
                live: false,
            });
            if (hits.length >= (request.limit ?? 10))
                break;
        }
        return { ok: true, hits };
    }
    catch (error) {
        const code = codeOf(error);
        if (code === SEARCH_DISABLED_CODE || code === SESSION_SEARCH_DISABLED_CODE) {
            return { ok: false, reason: 'disabled' };
        }
        if (code === 'SESSION_SEARCH_ABORTED')
            return { ok: true, hits: [] };
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
}
