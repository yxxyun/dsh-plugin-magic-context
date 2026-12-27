import { randomUUID } from 'node:crypto';
import { magicContextSource } from "./seams.js";
/** The host's one-line bound for `notice` summaries. */
export const NOTICE_SUMMARY_MAX_CHARS = 120;
function boundSummary(summary) {
    return summary.length <= NOTICE_SUMMARY_MAX_CHARS
        ? summary
        : `${summary.slice(0, NOTICE_SUMMARY_MAX_CHARS - 1)}…`;
}
function grouped(n) {
    return n.toLocaleString('en-US');
}
/** `1 compartment` / `2 compartments`; the notice carries no plural-rule table. */
function plural(count, one, many) {
    return count === 1 ? one : many;
}
/**
 * The one-line account of a pass, or null when nothing notable happened.
 * Baseline-only refreshes (a negative token delta with no discrete action)
 * stay quiet: an execute pass runs every step while pressure is high and a
 * notice per step would spam the transcript.
 */
export function sessionNoticeSummary(result) {
    const parts = [];
    const delta = result.tokensAfter - result.tokensBefore;
    if (result.forceDropped > 0) {
        parts.push(`emergency-dropped ${grouped(result.forceDropped)} `
            + plural(result.forceDropped, 'tool output', 'tool outputs'));
    }
    if (result.published.length > 0) {
        parts.push(`compacted ${grouped(result.published.length)} `
            + plural(result.published.length, 'compartment', 'compartments')
            + ` ${result.published.map(id => `§C${String(id)}§`).join(' ')}`
            + (delta < 0 ? ` · reclaimed ${grouped(-delta)} tok` : ''));
    }
    else if (delta < 0 && result.forceDropped > 0) {
        parts.push(`reclaimed ${grouped(-delta)} tok`);
    }
    if (result.factsPromoted > 0) {
        parts.push(`promoted ${grouped(result.factsPromoted)} `
            + plural(result.factsPromoted, 'memory', 'memories')
            + (result.factsSeenAgain > 0 ? ` (${grouped(result.factsSeenAgain)} already known)` : ''));
    }
    if (parts.length === 0)
        return null;
    return boundSummary(`Magic Context · ${parts.join(' · ')}`);
}
/**
 * Append one magic-context entry to the live stream. The single home of the entry
 * shape: a user-role message carrying the plugin source, appended with
 * `surfaceOp: 'append'` so the host accepts it as a normal tail node.
 *
 * Refuses on a headless surface: an out-of-band append before the host has
 * written surface node 0 (the first `system/message`) would take that position
 * itself and make the log unloadable on replay (2026-10-09 incident; the class
 * rule lives in {@link SessionNoticeSession}).
 *
 * Never throws: a broken transcript nicety must not wedge the turn.
 * @param session - the session whose stream is appended to.
 * @param text - the model-visible body (keep it short; it becomes context).
 * @param summary - the one-line collapsed row the transcript shows.
 * @returns the appended seq, or the refusal/append failure.
 */
export function appendMagicContextEntry(session, text, summary) {
    if (session.surface !== undefined && session.surface.nodes.length === 0) {
        return { ok: false, reason: 'headless-surface' };
    }
    const message = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: magicContextSource(boundSummary(summary)),
    };
    try {
        return { ok: true, seq: session.append('user/message', message, { surfaceOp: 'append' }) };
    }
    catch (error) {
        return { ok: false, reason: 'append-failed', detail: error instanceof Error ? error.message : String(error) };
    }
}
/**
 * Append one notice entry for a management pass outcome. Never throws: a
 * broken transcript nicety must not wedge the turn (fail-open, like every
 * other best-effort surface in the adapter).
 */
export function appendSessionNotice(input) {
    const summary = sessionNoticeSummary(input.result);
    if (summary === null)
        return { ok: false, reason: 'not-notable' };
    const lines = [summary];
    if (input.result.baselineUpdated)
        lines.push('Baseline refreshed (m[0] frozen point advanced)');
    const appended = appendMagicContextEntry(input.session, lines.join('\n'), summary);
    if (!appended.ok) {
        return appended.reason === 'headless-surface'
            ? { ok: false, reason: 'headless-surface' }
            : { ok: false, reason: 'append-failed', detail: appended.detail };
    }
    return { ok: true, summary, seq: appended.seq };
}
