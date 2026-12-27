export const DEFAULT_POLICY = {
    executeThreshold: 65,
    executeThresholdTokens: 0,
    forceThreshold: 85,
    assumedContextWindow: 256_000,
    ttlMs: 5 * 60_000,
    ttlRebuild: true,
    protectedToolResults: 8,
    historianProtectedNodes: 8,
    historianMinNodes: 3,
    historianMaxSpanTokens: 0,
    dropSmallResultFloor: 1_024,
    historianTimeoutMs: 120_000,
    historianMaxTokens: 8192,
    historianMaxTokensCeiling: 32_768,
    historianAssumedWindow: 128_000,
    historianMinBudgetTokens: 5_000,
    baselineTokens: 24_000,
    memoryBudgetTokens: 8000,
    memoryLimit: 0,
    // Upstream's 1092×1092 canvas at 3 columns × 121 rows = 363 lines.
    muralCueLimit: 363,
    // 363 cues measured 24,944 chars ≈ 6,236 tokens on 2026-12-15; 6,000 is the
    // declared, enforceable cap (the line cap remains as the canvas-shaped guard).
    muralBudgetTokens: 6_000,
    forceWaitReadyMs: 0,
};
/**
 * The request's total input tokens as the provider counts them against the
 * window: the DSH TokenUsage splits input into uncached input plus cache
 * read/write, so pressure must sum all three (MC's OpenCode usage figure is
 * already the total; this is the same quantity reassembled).
 */
export function totalInputTokens(usage) {
    return (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
}
/** Usage percent against the model's context window, or undefined when unknown. */
export function pressurePercent(latest, contextWindow) {
    if (latest === undefined || contextWindow === undefined || contextWindow <= 0)
        return undefined;
    const total = totalInputTokens(latest);
    if (total <= 0)
        return 0;
    return (total / contextWindow) * 100;
}
/**
 * The denominator for pressure math: the window the routed model disclosed, or
 * {@link PressurePolicy.assumedContextWindow} when it disclosed none (also for
 * a placeholder 0 or a non-finite reading).
 *
 * Every pressure reader resolves through here, so one number governs the pass
 * decision, its journal row and `/ctx-status`. Callers that need the fact
 * itself — the DSH route window as disclosed — still read `contextWindow`.
 */
export function pressureWindowTokens(contextWindow, policy) {
    return contextWindow !== undefined && Number.isFinite(contextWindow) && contextWindow > 0
        ? contextWindow
        : policy.assumedContextWindow;
}
/**
 * One pass decision. Mirrors MC's scheduler (`scheduler.ts:116-119`): execute
 * at the threshold, or on an idle gap past `ttlMs`; otherwise defer.
 *
 * The idle branch is a PERMISSION, and it is only safe because a pass that
 * finds nothing to reclaim now re-renders byte-identical bytes: `compartments.ts`
 * derives tiers and headers from positions, never from a clock, and
 * `refreshBaseline` compares the rendered block against the one already on the
 * wire before writing. That is the upstream reading of the same trade
 * (`m0_compose.rs:1-9`, `transform.rs:4641` `hard_fold_loses_provider_cache`)
 * — "when the provider forgot the cache, folding costs nothing extra" — and it
 * is the reason the v0.49.44 removal (which existed to stop a byte-unstable
 * renderer from re-writing the prefix every minute) is no longer needed.
 *
 * Iron rule: the adapter must never leave the main wire unpairable. A
 * stranded `tool_result` 400s every strict-provider request, so any live
 * wire defect forces the execute band before pressure is even considered.
 */
export function decidePass(args) {
    if ((args.wireDefects ?? 0) > 0)
        return { kind: 'execute', reason: 'wire-repair' };
    if (args.latest === undefined)
        return { kind: 'defer', reason: 'no-usage' };
    if (args.pressure === undefined)
        return { kind: 'defer', reason: 'no-window' };
    if (args.pressure >= args.policy.executeThreshold)
        return { kind: 'execute', reason: 'execute-threshold' };
    const idle = idleMsOf(args.latest, args.now);
    if (idle !== undefined && args.policy.ttlMs > 0 && idle > args.policy.ttlMs) {
        return { kind: 'execute', reason: 'cache-ttl-idle' };
    }
    return { kind: 'defer', reason: 'below-threshold' };
}
/** Milliseconds since the last recorded response, or undefined without both clocks. */
export function idleMsOf(latest, now) {
    if (latest === undefined || now === undefined)
        return undefined;
    const idle = now - latest.recordedAt;
    return Number.isFinite(idle) ? Math.max(0, idle) : undefined;
}
/** Upstream `MAX_EXECUTE_THRESHOLD_PERCENTAGE` (scheduler.rs:17). */
export const MAX_EXECUTE_THRESHOLD_PERCENTAGE = 90;
/**
 * Resolve the effective execute threshold for one route's window.
 *
 * MC's `execute_threshold_tokens` (CONFIGURATION.md:296, `scheduler.rs:483-508`)
 * is an absolute per-model token count that OVERRIDES the percentage in both
 * directions; the only guard is the 90%-of-window clamp. This adapter took a
 * single number instead of MC's per-model map (documented divergence: one route
 * per session is the common case here) but also refused to let it *raise* the
 * threshold, so a stale token value could never delay compaction.
 *
 * That safety read was wrong for the case that needs the override most. On a
 * 1 M window, `executeThreshold: 30` is 300 k and a long session lives above it,
 * so every second pass is an execute: measured 2026-11-11, 21 execute passes in
 * four hours at an average pressure of 30.6 %, each one able to publish a
 * compartment that rewrites the whole cached prefix. The fix upstream ships for
 * exactly this (`execute_threshold_tokens` per model) was unreachable here
 * because 450 k of a 1 M window is 45 % ≥ 30 %, i.e. "not applied".
 *
 * So: override, both directions, clamped at 90 % — the same contract as
 * upstream, and the operator keeps their percentages untouched.
 */
export function withTokenThreshold(policy, windowTokens) {
    const tokens = policy.executeThresholdTokens;
    if (!(tokens > 0) || windowTokens === undefined || !(windowTokens > 0))
        return policy;
    const percent = Math.min(MAX_EXECUTE_THRESHOLD_PERCENTAGE, (tokens / windowTokens) * 100);
    if (percent === policy.executeThreshold)
        return policy;
    return { ...policy, executeThreshold: percent };
}
/** Parse MC's drop-range grammar: "3-5,8,12-15" → ascending unique tag numbers. */
export function parseTagRanges(input) {
    const tags = new Set();
    for (const part of input.split(',')) {
        const token = part.trim();
        if (token.length === 0)
            continue;
        const range = token.match(/^(\d+)-(\d+)$/);
        if (range !== null) {
            const start = Number(range[1]);
            const end = Number(range[2]);
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end - start > 10_000)
                continue;
            for (let tag = start; tag <= end; tag++)
                tags.add(tag);
            continue;
        }
        if (/^\d+$/.test(token)) {
            const tag = Number(token);
            if (tag >= 1)
                tags.add(tag);
        }
    }
    return [...tags].sort((a, b) => a - b);
}
