/**
 * /ctx-status — the adapter's status surface (Magic Context's command of the
 * same name, MVP scope): live pressure, the pass decision it implies, and
 * the tag/reclaim ledger.
 */
import { overheadFor } from "../core/token-estimate.js";
import { effectiveForceThreshold } from "../core/escalation-bands.js";
import { decidePass, pressurePercent, pressureWindowTokens, withTokenThreshold } from "../core/policy.js";
import { enumerateSurfaceToolResults, requestContextOf } from "./seams.js";
export function registerCtxStatusCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-status unavailable');
        return;
    }
    commands.register({
        name: 'ctx-status',
        description: 'Magic Context: pressure, reclaim ledger, and pass state for this session.',
        handler: (invocation) => {
            const sessionId = invocation.agent.session.id;
            const policy = typeof deps.policy === 'function' ? deps.policy() : deps.policy;
            const latest = deps.stores.latestUsage(sessionId);
            const { contextWindow } = requestContextOf(invocation.agent.session);
            // The same denominator the pass decision uses, so the reported percent
            // and the decision printed below it can never disagree.
            const pressureWindow = pressureWindowTokens(contextWindow, policy);
            const effectivePolicy = withTokenThreshold(policy, pressureWindow);
            const pressure = pressurePercent(latest, pressureWindow);
            const decision = decidePass({ latest, pressure, now: Date.now(), policy: effectivePolicy });
            const nodes = enumerateSurfaceToolResults(invocation.agent.session, callId => deps.stores.getTag(sessionId, { kind: 'tool-result', callId }));
            const tagged = nodes.filter(node => node.tagNumber !== undefined);
            const dropped = tagged.filter(node => node.isPlaceholder);
            const pending = deps.stores.listPendingDrops(sessionId);
            const compartments = deps.stores.listCompartments(sessionId);
            const unlanded = deps.stores.listUnlandedCompartments(sessionId);
            const baseline = deps.stores.baselineState(sessionId);
            const coveredTokens = compartments.reduce((total, compartment) => total + compartment.coveredTokens, 0);
            // Work metrics: growth vs. peak context held. `ratio` is the share of the
            // session's peak input that was actual new work; a low ratio means the
            // window is mostly a re-read the cache already pays for.
            let workLine = 'unavailable (no usage recorded)';
            try {
                const work = deps.stores.workMetrics(sessionId);
                const ratio = work.totalInputTokens === 0
                    ? undefined
                    : work.newWorkTokens / work.totalInputTokens;
                workLine = `${String(work.newWorkTokens)} new-work tok vs `
                    + `${String(work.totalInputTokens)} peak input tok`
                    + `${ratio === undefined ? '' : ` (${(ratio * 100).toFixed(1)}% new)`}`;
            }
            catch (error) {
                workLine = `read failed (${error instanceof Error ? error.message : String(error)})`;
            }
            // Fixed overhead for the route in force: the term the window maths used to
            // omit. The route comes from the newest usage row, which is the same route
            // the next request will take unless the user switches models.
            let overheadLine;
            try {
                const routeKey = latest === undefined ? undefined : `${latest.provider}/${latest.model}`;
                const overhead = overheadFor(routeKey);
                const window = pressureWindow;
                const share = window > 0 ? (overhead / window) * 100 : undefined;
                overheadLine = `${String(overhead)} tok`
                    + `${routeKey === undefined ? ' (route unknown; using the measured floor)' : ` on ${routeKey}`}`
                    + `${share === undefined ? '' : ` = ${share.toFixed(1)}% of the window`}`;
            }
            catch (error) {
                overheadLine = `read failed (${error instanceof Error ? error.message : String(error)})`;
            }
            // Journal health: the validation-period at-a-glance check (the full
            // review lives in scripts/mc-report.mjs).
            let journalLine = '- journal: unavailable';
            try {
                const bounds = deps.stores.journalBounds();
                const dayAgo = Date.now() - 24 * 60 * 60_000;
                const recent = deps.stores.journalByKind(dayAgo);
                const errors = recent.filter(row => row.level === 'error').reduce((total, row) => total + row.count, 0);
                const passes = recent.filter(row => row.kind === 'pass').reduce((total, row) => total + row.count, 0);
                journalLine = `- journal: ${String(bounds.rows)} entries`
                    + `${bounds.newest === undefined ? '' : `, latest ${new Date(bounds.newest).toISOString()}`}`
                    + `; last 24h: ${String(passes)} pass event(s), ${String(errors)} error(s)`
                    + `${bounds.rows === 0 ? ' (audit layer empty: was this build reloaded?)' : ''}`;
            }
            catch (error) {
                journalLine = `- journal: read failed (${error instanceof Error ? error.message : String(error)})`;
            }
            const lines = [
                'Magic Context (dsh adapter) — status',
                // First line after the header, because a muted session explains every
                // number below it: the counters are frozen at whatever they were when the
                // session went quiet, and reading them as live would be a misdiagnosis.
                ...(() => {
                    const mute = deps.stores.sessionMute(sessionId);
                    if (mute?.mutedAt !== undefined) {
                        return [
                            `- session: OFF (/ctx-off at ${new Date(mute.mutedAt).toISOString()}`
                                + `${mute.reason === undefined ? '' : `, reason: ${mute.reason}`})`
                                + ' — nothing below is being updated',
                        ];
                    }
                    if (mute?.resumeEpoch !== undefined) {
                        return [`- session: resuming (was off since ${new Date(mute.resumeEpoch).toISOString()}), the prefix re-aligns on the next pass`];
                    }
                    return [];
                })(),
                `- usage: ${latest === undefined
                    ? 'no response recorded yet'
                    : `${pressure === undefined ? '?' : pressure.toFixed(1)}% of ${String(pressureWindow)} tokens`
                        + `${contextWindow === undefined ? ' (assumed; the route discloses none)' : ''} `
                        + `(last input ${String(latest.inputTokens ?? 0)} + cache `
                        + `${String((latest.cacheReadTokens ?? 0) + (latest.cacheWriteTokens ?? 0))}, `
                        + `at ${new Date(latest.recordedAt).toISOString()})`}`,
                `- pass: ${decision.kind} (${decision.reason})`,
                // Work metrics separate growth from re-reading. A session whose
                // totalInput dwarfs newWork is spending its window on a stable prefix,
                // which is exactly when a rebuild cannot pay for itself.
                `- work: ${workLine}`,
                // The fixed part of every request: system prompt + tool definitions +
                // envelope. Measured per route (first-step prompt minus the first user
                // message), and absent from every persisted document — so no character
                // estimate can see it, and a window that ignores it looks emptier than it
                // is. Shown as its own line rather than folded into the pressure reading,
                // because the reading itself comes from the provider and is already exact.
                `- fixed overhead: ${overheadLine}`,
                `- tool outputs: ${String(tagged.length)} tagged, ${String(dropped.length)} dropped as placeholders`,
                `- reclaim queue: ${pending.length === 0 ? 'empty' : pending.map(tag => `§${String(tag)}§`).join(', ')}`,
                `- historian: ${String(compartments.length)} compartment(s), ~${String(coveredTokens)} tokens digested`
                    + `${unlanded.length === 0 ? '' : `, ${String(unlanded.length)} awaiting publication`}`,
                `- baseline: ${baseline === undefined
                    ? 'not built yet'
                    : `epoch ${String(baseline.epoch)}, node ${String(baseline.nodeSeq ?? '?')}, `
                        + `frozen ${new Date(baseline.frozenAt).toISOString()}`
                        + `${baseline.memoriesDigest === undefined ? '' : ', memories injected'}`}`,
                `- policy: execute ≥ ${String(policy.executeThreshold)}%, `
                    // The token variant OVERRIDES the percentage for the current window
                    // (MC `execute_threshold_tokens`); print whichever one is in force.
                    + (policy.executeThresholdTokens > 0
                        ? `execute-tokens ${String(policy.executeThresholdTokens)} tok (overrides the %), `
                        : '')
                    // The configured value is a floor: the band in force is
                    // max(85, execute + 2), so print the effective one and flag when the
                    // configuration is being raised (a stale lower setting is the
                    // configuration error that produced an empty execute band for hours).
                    + `force ≥ ${String(effectiveForceThreshold(policy))}%`
                    + (effectiveForceThreshold(policy) !== policy.forceThreshold
                        ? ` (configured ${String(policy.forceThreshold)}, derived up), `
                        : ', ')
                    // `ttl` is the idle execute band (MC `ttl_execute_fired`): a
                    // permission, never a rebuild reason — a pass with nothing to reclaim
                    // re-renders byte-identical bytes. 0 = off.
                    + `idle band ${policy.ttlMs > 0 ? `${String(Math.round(policy.ttlMs / 1000))}s` : 'off'}, `
                    + `protect newest ${String(policy.protectedToolResults)} `
                    + `(+${String(policy.historianProtectedNodes)} from the historian), `
                    + `assumed window ${String(policy.assumedContextWindow)} tokens`,
                journalLine,
            ];
            return { kind: 'success', text: lines.join('\n') };
        },
    });
}
