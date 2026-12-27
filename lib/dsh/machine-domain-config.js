import { liveBoolean } from "./volatile.js";
/**
 * Read the machine domain's config.
 *
 * @param config - the plugin's resolved config (volatile getters included).
 * @returns the shape `syncMachineDomain` takes; `enabled` is false unless the
 *   scalar (or the legacy object spelling) says true, and `excludeProjects` is
 *   passed through only when it is an array.
 */
export function machineDomainConfigOf(config) {
    const machine = config.memory?.global?.machine;
    const excluded = machine?.excludeProjects;
    return {
        enabled: liveBoolean(config.machineDomainEnabled, liveBoolean(machine?.enabled, false)),
        ...Array.isArray(excluded) ? { excludeProjects: excluded } : {},
    };
}
