import { estimateTokens } from "../core/compartments.js";
import { dropPlaceholderContent, enumerateSurfaceNodes, enumerateSurfaceToolResults, replaceToolResultContent, } from "./seams.js";
/** Upstream `RECENT_TOOL_SKELETON_WINDOW` (apply-operations.ts:53). */
export const RECENT_TOOL_SKELETON_WINDOW = 20;
/** Upstream `SKELETON_REAL_INPUT_MAX_BYTES` (tool-input-size.ts:17). */
export const SKELETON_REAL_INPUT_MAX_BYTES = 1_024;
export function landPendingDrops(input) {
    const landed = [];
    const retired = [];
    const alreadyLanded = [];
    let skippedSmall = 0;
    let reclaimedTokens = 0;
    try {
        const toolNodes = enumerateSurfaceToolResults(input.session, callId => input.stores.getTag(input.sessionId, { kind: 'tool-result', callId }));
        // Capture the pre-drop text BEFORE any replacement: rebuilding this map after
        // the loop reads back the placeholder, so every drop estimates as 0 tokens
        // and the reclaim accounting shows nothing (measured 2026-11-09: one record,
        // 165 tags, estTokens 0).
        const textBySeq = new Map(enumerateSurfaceNodes(input.session).map(node => [node.seq, node.text]));
        // Newest RECENT_TOOL_SKELETON_WINDOW tool tags whose result is small enough
        // that dropping it costs more than it reclaims.
        const smallFloor = input.policy.dropSmallResultFloor > 0
            ? Math.min(input.policy.dropSmallResultFloor, SKELETON_REAL_INPUT_MAX_BYTES)
            : 0;
        const recentSmallToolTags = new Set(smallFloor === 0
            ? []
            : [...toolNodes]
                .filter(candidate => candidate.tagNumber !== undefined)
                .sort((left, right) => (right.tagNumber ?? 0) - (left.tagNumber ?? 0))
                .slice(0, RECENT_TOOL_SKELETON_WINDOW)
                .filter(candidate => (textBySeq.get(candidate.seq)?.length ?? 0) <= smallFloor)
                .map(candidate => candidate.tagNumber));
        for (const tag of input.stores.listPendingDrops(input.sessionId)) {
            const node = toolNodes.find(candidate => candidate.tagNumber === tag);
            if (node === undefined) {
                input.stores.retireDrop(input.sessionId, tag);
                retired.push(tag);
                continue;
            }
            if (node.isPlaceholder) {
                input.stores.markDropLanded(input.sessionId, tag, node.seq);
                alreadyLanded.push(tag);
                continue;
            }
            if (recentSmallToolTags.has(tag)) {
                skippedSmall += 1;
                continue;
            }
            const before = textBySeq.get(node.seq);
            const landedSeq = replaceToolResultContent(input.session, node.seq, dropPlaceholderContent(tag));
            input.stores.markDropLanded(input.sessionId, tag, landedSeq);
            landed.push(tag);
            if (before !== undefined)
                reclaimedTokens += estimateTokens(before);
        }
    }
    catch (error) {
        // Whatever landed before the failure stays landed; the queue keeps the rest.
        return { landed, retired, skippedSmall, reclaimedTokens, alreadyLanded, error };
    }
    return { landed, retired, skippedSmall, reclaimedTokens, alreadyLanded };
}
