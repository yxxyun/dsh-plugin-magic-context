/**
 * The activity journal — the adapter's observability layer for the validation
 * period.
 *
 * Why it exists: the harness's `ctx.logger` output is not persisted by the
 * Desktop application (there is no plugin log file to inspect afterwards), and
 * the adapter's other tables hold *state*, not *history* — they can say what is
 * true now, never why a pass deferred or what a request cost. The journal is an
 * append-only record of decisions and outcomes, written to the adapter's own
 * SQLite database next to that state, plus an optional human-readable mirror
 * file for `tail`/grep.
 *
 * Privacy and size discipline: message text is NEVER recorded. Call sites pass
 * counts, tag numbers, token estimates, reasons and durations; every string is
 * truncated and every array capped by {@link redactData}, so a long session
 * cannot bloat the store.
 *
 * The review side lives in `scripts/mc-report.mjs`, which reads this table
 * read-only and prints per-day rollups, key metrics and health hints.
 */
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { errText } from "./types.js";
/**
 * Close the historian runs a previous mount left open. An hmr remount (or an
 * app restart) disposes the stores while a run is in flight, so its `start`
 * row never gets a terminal sibling — indistinguishable from a wedged run and
 * a standing acceptance failure. At mount time no run of the NEW composition
 * can be in flight yet, so every still-open start predates this process and
 * gets exactly one synthetic terminal (`kind: 'adapter-remount'`). The audit
 * invariant — start + exactly one terminal — is restored, not rewritten:
 * the original start row stays untouched.
 *
 * @returns the number of recovered runs.
 */
export function recoverOrphanHistorianRuns(stores, journal) {
    const recovered = [];
    try {
        const rows = stores.listJournal({ kinds: ['historian'], limit: 10_000 });
        // Pass 1: starts already banked by a previous mount carry
        // `recoveredStartAt` on their synthetic terminal. The markers sit at the
        // journal tail — after the historic rows they repair — so they must be
        // collected BEFORE pairing, or the supersede branch would re-report the
        // same historic double-start on every remount.
        const alreadyRecovered = new Set();
        for (const row of rows) {
            const data = row.data;
            if (data?.phase === 'failed' && typeof data.recoveredStartAt === 'number') {
                alreadyRecovered.add(`${row.sessionId ?? '-'}:${String(data.recoveredStartAt)}`);
            }
        }
        // Pass 2: the pairing scan (chronological).
        const open = new Map();
        for (const row of [...rows].reverse()) {
            const phase = row.data?.phase;
            const key = row.sessionId ?? '-';
            if (phase === 'start') {
                // A second start in one session means the first was superseded while
                // still open — the pairing maps would silently overwrite it (the same
                // shape the acceptance audit counts as a silent evaporate), so the
                // superseded start is recovered right here.
                const previous = open.get(key);
                if (previous !== undefined && !alreadyRecovered.has(`${key}:${String(previous.at)}`)) {
                    recovered.push({ entry: previous, sessionId: row.sessionId });
                }
                open.set(key, row);
            }
            else if (phase === 'done' || phase === 'failed') {
                open.delete(key);
            }
        }
        for (const [key, start] of open) {
            if (!alreadyRecovered.has(`${key}:${String(start.at)}`)) {
                recovered.push({ entry: start, sessionId: key === '-' ? undefined : key });
            }
        }
    }
    catch {
        return 0;
    }
    let count = 0;
    for (const { entry: start, sessionId } of recovered) {
        try {
            journal.error('historian', 'historian run failed (adapter-remount): a previous mount was disposed before this run finished', {
                phase: 'failed',
                kind: 'adapter-remount',
                reason: 'the adapter remounted (hmr or restart) while the run was in flight',
                recovered: true,
                recoveredStartAt: start.at,
            }, sessionId);
            count += 1;
        }
        catch {
            /* a failing recovery must never block the mount */
        }
    }
    return count;
}
const LEVEL_RANK = { info: 0, warn: 1, error: 2 };
const MAX_STRING = 300;
const MAX_ARRAY = 20;
const MAX_DEPTH = 3;
/**
 * Bound one entry's structured payload: truncate long strings, cap arrays,
 * limit nesting. Message content must never be passed here in the first place;
 * this is the safety net that keeps a slip from bloating the store.
 */
export function redactData(value, depth = 0) {
    if (value === null || typeof value === 'number' || typeof value === 'boolean')
        return value;
    if (typeof value === 'string') {
        return value.length <= MAX_STRING ? value : `${value.slice(0, MAX_STRING)}…(${String(value.length)} chars)`;
    }
    if (value === undefined)
        return undefined;
    if (depth >= MAX_DEPTH)
        return '[depth]';
    if (Array.isArray(value)) {
        const items = value.slice(0, MAX_ARRAY).map(item => redactData(item, depth + 1));
        return value.length > MAX_ARRAY ? [...items, `…(${String(value.length)} items)`] : items;
    }
    if (typeof value === 'object') {
        const source = value;
        const result = {};
        let index = 0;
        for (const [key, item] of Object.entries(source)) {
            if (index >= MAX_ARRAY) {
                result['…'] = 'more keys omitted';
                break;
            }
            if (item === undefined)
                continue;
            result[key] = redactData(item, depth + 1);
            index += 1;
        }
        return result;
    }
    return String(value);
}
/** One mirror line: `ISO LEVEL kind [session] summary {json}`. */
export function formatJournalLine(entry) {
    const iso = new Date(entry.at).toISOString();
    const session = entry.sessionId === undefined ? '' : ` ${entry.sessionId.slice(0, 12)}`;
    const data = entry.data === undefined || Object.keys(entry.data).length === 0
        ? ''
        : ` ${JSON.stringify(entry.data)}`;
    return `${iso} ${entry.level.toUpperCase().padEnd(5)} ${entry.kind}${session} ${entry.summary}${data}\n`;
}
/** Rotate the mirror once at open so it cannot grow without bound. */
function rotateMirror(path, maxBytes) {
    try {
        const size = statSync(path).size;
        if (size > maxBytes)
            renameSync(path, `${path}.1`);
    }
    catch {
        /* missing file is the normal first-open case */
    }
}
/**
 * Open the journal. Pruning and mirror rotation happen once here; every later
 * write is a single small insert. Journal failures never propagate: they are
 * reported through the harness logger and the adapter keeps working (the
 * journal must not be able to break a turn).
 */
export function openJournal(options) {
    const now = options.now ?? (() => Date.now());
    const retentionDays = options.retentionDays ?? 30;
    const mirrorMaxBytes = options.mirrorMaxBytes ?? 5 * 1024 * 1024;
    const resolveLevel = () => {
        if (typeof options.level !== 'function')
            return options.level ?? 'info';
        return options.level() ?? 'info';
    };
    const resolveMirror = () => {
        const path = typeof options.mirrorPath === 'function' ? options.mirrorPath() : options.mirrorPath;
        return typeof path === 'string' && path.length > 0 ? path : undefined;
    };
    /** Each distinct mirror path is prepared (mkdir + rotate) exactly once. */
    const preparedMirrors = new Set();
    const prepareMirror = (path) => {
        if (preparedMirrors.has(path))
            return;
        preparedMirrors.add(path);
        try {
            mkdirSync(dirname(path), { recursive: true });
            rotateMirror(path, mirrorMaxBytes);
        }
        catch (error) {
            options.logger?.warn(`magic-context journal: mirror unavailable: ${errText(error)}`);
        }
    };
    try {
        const pruned = options.stores.pruneJournal(now() - retentionDays * 24 * 60 * 60_000);
        if (pruned > 0)
            options.logger?.info(`magic-context journal: pruned ${String(pruned)} entries past retention`);
    }
    catch (error) {
        options.logger?.warn(`magic-context journal: retention prune failed: ${errText(error)}`);
    }
    const write = (entry) => {
        try {
            options.stores.appendJournal(entry);
        }
        catch (error) {
            options.logger?.warn(`magic-context journal: write failed (${entry.kind}): ${errText(error)}`);
        }
        const mirror = resolveMirror();
        if (mirror !== undefined) {
            prepareMirror(mirror);
            try {
                appendFileSync(mirror, formatJournalLine(entry));
            }
            catch {
                /* the mirror is a convenience; the database is authoritative */
            }
        }
    };
    const record = (level, kind, summary, data, sessionId) => {
        if (LEVEL_RANK[level] < LEVEL_RANK[resolveLevel()])
            return;
        const entry = {
            at: now(),
            level,
            kind,
            summary,
            ...sessionId === undefined ? {} : { sessionId },
            ...data === undefined ? {} : { data: redactData(data) },
        };
        write(entry);
        if (level === 'error')
            options.logger?.warn(`magic-context [${kind}] ${summary}`);
    };
    return {
        enabled: true,
        record,
        info: (kind, summary, data, sessionId) => record('info', kind, summary, data, sessionId),
        warn: (kind, summary, data, sessionId) => record('warn', kind, summary, data, sessionId),
        error: (kind, summary, data, sessionId) => record('error', kind, summary, data, sessionId),
        tail: (limit = 50, sessionId) => options.stores.listJournal({
            limit,
            ...sessionId === undefined ? {} : { sessionId },
        }),
        byKind: since => options.stores.journalByKind(since),
        /** Live: follows a getter-backed `mirrorPath` option without a reopen. */
        get mirrorPath() { return resolveMirror(); },
    };
}
