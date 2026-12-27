import { liveBoolean, liveNumber } from "./volatile.js";
import { vectorBackfillEnabled } from "./maintenance-wiring.js";
/** Every tracked switch. Booleans alarm on `went-off`; the rest report changes. */
export const SWITCH_KEYS = [
    'write',
    'autoPromote',
    'embedBackfill',
    'vectorBackfill',
    'scoring',
    'userRender',
    'userCollect',
    'userReview',
    'machine',
    'machineAutoStage',
    'forceWaitMs',
];
/** The effective switch values for THIS mount, defaults already applied. */
export function buildSwitchSnapshot(config) {
    return {
        write: liveBoolean(config.memory?.write, true),
        autoPromote: liveBoolean(config.memory?.autoPromote, true),
        embedBackfill: liveBoolean(config.memory?.embedBackfill, true),
        vectorBackfill: vectorBackfillEnabled(config.memory),
        scoring: liveBoolean(config.memory?.scoring?.enabled, true),
        userRender: liveBoolean(config.memory?.global?.user?.render, true),
        userCollect: liveBoolean(config.memory?.global?.user?.collect, true),
        userReview: liveBoolean(config.memory?.global?.user?.review, true),
        machine: liveBoolean(config.memory?.global?.machine?.enabled, true),
        machineAutoStage: liveBoolean(config.memory?.global?.machine?.autoStage, true),
        // liveNumber unwraps schemastery volatile references — a raw read
        // serialized the reference object into the boot row (measured 12:31: the
        // retired guard-mode switch arrived as {"get":"[depth]"}). The unwrapping
        // rule still applies to every volatile field here.
        forceWaitMs: liveNumber(config.policy?.forceWaitReadyMs, 0),
    };
}
/** Classify the movement between two snapshots; identical values produce no rows. */
export function diffSwitches(before, after) {
    const rows = [];
    for (const key of SWITCH_KEYS) {
        // Snapshot values are only boolean | string | number by construction.
        const was = before[key];
        const now = after[key];
        if (was === undefined || now === undefined || was === now)
            continue;
        if (typeof was === 'boolean' && typeof now === 'boolean') {
            rows.push({ key, before: was, after: now, severity: was && !now ? 'went-off' : 'came-on' });
        }
        else {
            rows.push({ key, before: was, after: now, severity: 'changed' });
        }
    }
    return rows;
}
/** The meta-table key holding the JSON snapshot of the previous mount. */
export const SWITCH_SNAPSHOT_META_KEY = 'switch_snapshot';
