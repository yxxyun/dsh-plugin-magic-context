/**
 * Magic Context — DeepSeek Harness adapter (Phase 2: historian + baseline).
 *
 * Composition root: boot probes → seam listeners → neutral stores.
 * All DSH contact happens through `./dsh/`; all policy logic is neutral
 * (`./core`). See docs/dsh-port-feasibility-2026-10-06.md for the seam map
 * and the upgrade-insulation contract.
 *
 * The wiring bands live in their own modules (each moved verbatim out of this
 * file, closure locals become the destructured fields of a deps object):
 *  - `dsh/config.ts` — the configuration interface;
 *  - `dsh/volatile.ts` — the volatile-reference readers + `policyOf`;
 *  - `dsh/memory-lane.ts` — the memory gate/bridge/writer/search lane and the
 *    ctx_memory closures;
 *  - `dsh/pre-step.ts` — the preStep band (tagging, drift, identity, the
 *    pressure decision and its execute pass) and the reduce-guidance inject;
 *  - `dsh/maintenance-wiring.ts` — the dreamer-slice sweep and its timers.
 *
 * What remains here is the composition itself: probe, open stores/journal,
 * wire each band, mount the compaction seam, telemetry, and the dispose list.
 *
 * Phase 1 — the context-management loop without an LLM historian:
 *  - §N§ tags at admission/landing (Phase 0);
 *  - pressure measurement from durable usage + the logged context window;
 *  - execute/defer pass decisions (threshold + cache TTL; MC scheduler);
 *  - ctx_reduce marks queue and LAND only inside the execute band;
 *  - ctx_expand restores original content from cited source events;
 *  - emergency reclaim + retry on CONTEXT_WINDOW_EXCEEDED;
 *  - /ctx-status command.
 *
 * Phase 2 — the historian, the m[0]/m[1] baseline, project memories, and the
 * compaction seam:
 *  - the historian digests the oldest eligible span into a four-tier
 *    compartment, out of band, only writing a store row;
 *  - the execute band publishes compartments as `[compacted §C<n>§]` range
 *    replacements and refreshes the baseline node it composes;
 *  - project memories are recalled from the plugin's own corpus (memories.db)
 *    into m[0] (read-only);
 *  - a custom CompactionEngine occupies the `ctx.compaction` seam so no
 *    checkpoint-summarizing engine competes with the reclaim lanes.
 */
import { join } from 'node:path';
import { parseProviderLimitTokens, provenLimitKey } from "./core/provider-limit.js";
import { runHostTurn } from "./dsh/host-turn.js";
import { READ_ONLY_TOOL_NAMES } from "./dsh/tool-host.js";
import { CONTEXT_WINDOW_EXCEEDED_CODE, DSH_EVENTS, enumerateSurfaceNodes, enumerateSurfaceToolResults, probeDshSeams, readUsageFields, requestContextOf, tagToolResultContent, toolNameForCallId, } from "./dsh/seams.js";
import { reclaimForEmergency } from "./dsh/emergency.js";
import { historianInFlight } from "./dsh/historian.js";
import { publishReadyCompartments, surfaceTokens, surfaceWireTokens } from "./dsh/management-pass.js";
import { defineCtxExpandTool, defineCtxReduceTool, defineCtxMemoryTool, defineCtxSearchTool, defineCtxNoteTool, } from "./dsh/tool-bridge.js";
import { appendReminderToContent, buildChannel1Reminder, contentTextTokens, ReduceNudgeTracker, } from "./dsh/reduce-guidance.js";
import { registerCtxStatusCommand } from "./dsh/status-command.js";
import { registerCtxRecompCommand } from "./dsh/recomp.js";
import { registerCtxFlushCommand } from "./dsh/flush-command.js";
import { registerCtxSessionSwitchCommands } from "./dsh/session-switch.js";
import { registerCtxDreamCommand } from "./dsh/dream-command.js";
import { registerCtxEmbedCommand } from "./dsh/embed-command.js";
import { registerCtxWrapupCommand } from "./dsh/wrapup.js";
import { registerCtxProfileCommand } from "./dsh/command-surface.js";
import { hostToolsAsLoopTools } from "./dsh/tool-host.js";
import { SearchHintTracker } from "./dsh/search-hint.js";
import { registerMagicCompactionEngine } from "./dsh/compaction-engine.js";
import { liveJournal } from "./dsh/live-journal.js";
import { createTelemetryService } from "./dsh/telemetry.js";
import { createDashboardService } from "./dsh/dashboard.js";
import { openMemoryLane } from "./dsh/memory-lane.js";
import { injectReduceGuidance, measureReduceTail, observeSystemPrompt, preStepListener, } from "./dsh/pre-step.js";
import { ensureDreamSchedules, runDueDreamTasks } from "./core/dream-runner.js";
import { buildDreamHandlers } from "./dsh/dream-handlers.js";
import { resolveDreamConfig } from "./dsh/dream-config.js";
import { vectorBackfillEnabled, wireMaintenance } from "./dsh/maintenance-wiring.js";
import { SWITCH_SNAPSHOT_META_KEY, buildSwitchSnapshot, diffSwitches } from "./dsh/config-switches.js";
import { isQuotaExhaustedDetail, quotaSkipSince, resolveMaintenanceRoute, RouteHealth, } from "./core/route-health.js";
import { DEFAULT_POLICY } from "./core/policy.js";
import z from '@deepseek-ai/schemastery';
import { ensureTag, tagPrefix } from "./core/tagger.js";
import { sweepOrphanedDrops } from "./core/session-sweep.js";
import { recoverOrphanHistorianRuns } from "./core/journal.js";
import { defaultDataDir, openStores, SCHEMA_VERSION } from "./core/stores.js";
import { errText } from "./core/types.js";
import { liveBoolean, liveNumber, liveRoute, liveString, policyOf } from "./dsh/volatile.js";
import { pressureUsedTokens, shouldLogContextPressure, } from "./dsh/context-pressure.js";
/**
 * Whether a resolved project root still has to be written to `meta`.
 *
 * Split out because the answer is not obvious from the call site and getting it
 * wrong is invisible: `registerDreamProject` runs from the pre-step on EVERY
 * model step, and `setMeta` is a real `INSERT … ON CONFLICT`. Writing
 * unconditionally turned the persistence fix into one write transaction per
 * model call — measured 2026-11-17, the main session alone has 5,285 usage
 * records, so that is 5,285 pointless upserts of a value that changes never.
 *
 * @param persisted - the root this process last wrote for the identity, if any.
 * @param root - the root the pre-step just resolved.
 * @returns true when the stored value differs and must be refreshed.
 */
export function dreamRootNeedsPersist(persisted, root) {
    return persisted !== root;
}
export const name = 'magic-context-dsh-poc';
/**
 * Required host services. Declaring the injection makes the loader wait for
 * availability (a bare `ctx.get()` does not) and unlocks guarded property
 * access inside apply. A host without a tools registry or LLM seam pends this
 * plugin visibly instead of half-mounting it.
 */
export const inject = ['tools', 'llm', 'agents'];
/**
 * Which level a dream-tool-host report deserves.
 *
 * A host that echoes every call id is behaving: the positional fallback is unused
 * and the report is an ordinary diagnostic. Only a PARTIAL echo is the condition
 * the message exists to surface (a host that does not echo ids makes every tool
 * look like it produced no result, and the model is told its calls failed —
 * measured 2026-11-29 20:30). It used to be `warn` unconditionally, which produced
 * 2,245 warn rows in 7 days, every one of them `echoed N of N`, drowning the
 * 1,744 that were real.
 */
export function dreamToolHostLevel(echoed, sent) {
    return echoed >= sent ? 'info' : 'warn';
}
export async function apply(ctx, config = {}) {
    if (config.enabled === false) {
        ctx.logger.info('magic-context dsh adapter: disabled by config');
        return;
    }
    const probe = probeDshSeams(ctx);
    if (!probe.ok) {
        // Fail loud, not silent: an adapter that cannot see its seams must not
        // pretend to manage context (Magic Context's fail-closed discipline).
        throw new Error(`magic-context dsh adapter: DSH seam probe failed on this host build: ${probe.problems.join('; ')}`);
    }
    const policy = policyOf(config.policy);
    /**
     * The generation pin (historian + `/compact` summaries), re-read at every use
     * point so a settings-form edit reaches the next run without a remount.
     * `undefined` = follow the session's own route (the pre-step lane passes it
     * as the fallback; the engine/command lanes pass no override).
     */
    const historianRouteOf = () => liveRoute(config.historian?.provider, config.historian?.model);
    /** Process start, for the telemetry uptime readout. */
    const startedAt = Date.now();
    const storeDir = config.dataDir ?? defaultDataDir();
    const stores = openStores(storeDir);
    /**
     * Re-evaluated per pass, so a settings-form edit applies immediately.
     *
     * The thresholds are edited in the Plugins page's own config card, which writes
     * through the host's `configEditor.edit` into `config.policy`. That card is the
     * one channel: a plugin-owned overlay file was tried and removed — it duplicated
     * the same two numbers in a second place, so the two could disagree with no way
     * to tell which one the pass had actually used.
     */
    const activePolicy = () => policyOf(config.policy);
    ctx.logger.info(`magic-context dsh adapter: stores at ${stores.dbPath}`);
    // §N§ registry retention (the tags table only ever grows; the journal's
    // mount-time prune is the precedent): one DELETE per mount, logged only when
    // it removed something, and never allowed to break the mount.
    try {
        const tagsRetentionDays = liveNumber(config.tags?.retentionDays, 30);
        const prunedTags = stores.pruneTags(Date.now() - tagsRetentionDays * 24 * 60 * 60_000);
        if (prunedTags > 0) {
            ctx.logger.info(`magic-context dsh adapter: pruned ${String(prunedTags)} tag registry rows past ${String(tagsRetentionDays)}d retention`);
        }
    }
    catch (error) {
        ctx.logger.warn(`magic-context dsh adapter: tag retention prune failed: ${errText(error)}`);
    }
    // Volatile config leaves arrive as live references (see `Config`), so every
    // consumer reads through the `live*` helpers instead of comparing the raw
    // value: `config.registerCompactionEngine !== false` is TRUE for a reference,
    // which would mount the engine a user had explicitly disabled.
    //
    // `journal` is a LIVE wrapper when the composition boots with the journal
    // on: enabled/level/mirror/retention are read at write time, so a
    // settings-form edit applies to the next entry (a volatile commit never
    // remounts, and the old mount-time construction made every journal edit a
    // dead option until restart — the audit, 2026-10-10). Booting with
    // `journal.enabled: false` still wires `undefined`: the maintenance tick
    // reads a missing journal as "do not run", and the boot-time opt-out keeps
    // that meaning (turning it back on then needs an app restart, which the
    // form's hint says).
    const journal = liveBoolean(config.journal?.enabled, true) === false
        ? undefined
        : liveJournal({ config, stores, storeDir, logger: ctx.logger });
    /** Sessions already announced, so the journal gets exactly one first-seen row. */
    const seenSessions = new Set();
    // Journal repair: an hmr remount disposes stores mid-run and leaves a
    // historian `start` without a terminal sibling. At mount time no run of the
    // new composition is in flight yet, so every still-open start predates this
    // process and gets one synthetic `adapter-remount` terminal (journal.ts).
    const recoveredHistorianRuns = journal === undefined ? 0 : recoverOrphanHistorianRuns(stores, journal);
    /** Resolved tool-constructor path, recorded at boot for the review. */
    let toolMode = 'skipped';
    /** The LLM seam (declared inject); the historian's auxiliary call uses it. */
    const llm = ctx.llm;
    /**
     * The same service, narrowed to the two reads the settings picker needs.
     *
     * Read through one cast because `llm` above is typed to the historian's
     * `stream` seam: the registry methods exist on the service, not on that
     * narrow view.
     */
    const registry = ctx.llm;
    /** Reduce-guidance state per session (Channel 1/2 sticky bands, turn counts). */
    const reduceTracker = new ReduceNudgeTracker();
    // ── The memory lane ────────────────────────────────────────────────────────
    // `memory` is deliberately NOT declared in the exported Config: a schemastery
    // key would be materialized into every profile. It arrives as a plain object,
    // and since the distribution defaults (0.9.0) the gate is:
    //   absent config        → on    (defaults; corpus beside the adapter store)
    //   enabled: false       → off   (explicit opt-out; reported as disabled-by-config)
    //   anything else        → on
    // The bundle's presence in `dsh.profile.bundles` IS the consent: after
    // `dsh plugin add` the features must work with no profile hand-editing.
    // Read once, inside the lane, so a disabled adapter can never half-open.
    // Union of the two opt-outs: the options-page scalar (`memoryEnabled`) and the
    // patch-level `memory.enabled`. Off from either side closes the lane, and the
    // lane is what both the bridge and `ctx_memory` hang off, so one false can
    // never produce a half-open adapter.
    const memoryDisabledByConfig = config.memoryEnabled === false || config.memory?.enabled === false;
    const laneConfig = memoryDisabledByConfig
        ? { ...config, memory: { ...(config.memory ?? {}), enabled: false } }
        : config;
    const lane = openMemoryLane(ctx, laneConfig, stores);
    const { memoryRecall, memoryWriter, profileWriter, memorySearch, describeMemoryWrite } = lane;
    const { memorySettings } = lane;
    const disposers = [];
    const on = (name, listener) => {
        disposers.push(ctx.on.call(ctx, name, listener));
    };
    // ── The compaction seam ────────────────────────────────────────────────────
    // Occupying `ctx.compaction` is what makes this adapter authoritative over
    // reclaim. The seam is FIRST-COME-FIRST-SERVED — measured on the real host
    // stack (tests/compaction-conflict.spec.ts, 2026-10-14): when compaction-
    // basic mounts first (the stock composition — the base bundle ships it),
    // OUR engine's registration is rejected and the adapter stands down (warn
    // log + `unavailable:` meta; compaction-basic keeps compaction; everything
    // else about the adapter is unaffected). When the adapter mounts first,
    // compaction-basic cannot mount at all. Takeover therefore needs a profile
    // that does not mount compaction-basic — defaulting the switch on cannot
    // win on stock and stays opt-in.
    // `registerCompactionEngine` is a LIVE switch: the pre-step band calls
    // `reconcileEngine` on every step, so a settings-form toggle mounts or
    // unmounts the engine without a restart. The switch is volatile, and a
    // volatile commit never remounts the plugin — the old mount-time branch
    // made the form's toggle a dead option: it saved, and nothing changed
    // until the app restarted (the audit, 2026-10-10). The state sits here,
    // before any `await` in apply, so a pre-step firing mid-apply (during the
    // tools section's dynamic import) cannot hit a temporal-dead-zone read.
    let adapterDisposed = false;
    let engineHandle;
    let engineBusy = false;
    /** One mount attempt per ON transition: a failing mount must not retry on every step. */
    let engineFailed = false;
    const reconcileEngine = () => {
        const wanted = liveBoolean(config.registerCompactionEngine, false);
        // A failed mount leaves `engineHandle === undefined`, which makes the
        // consistency check below see "already matches wanted=false" and return
        // BEFORE the unmount branch that is the only place clearing the latch — so
        // one transient host failure (e.g. `ctx.compaction` not ready yet) locked the
        // engine out for the whole process, and the meta row read `unavailable:`
        // forever as if the feature were switched off. Turning the switch off is the
        // user's "try again" signal; honour it here, where it is still visible.
        if (!wanted && engineFailed)
            engineFailed = false;
        if (engineBusy || adapterDisposed || wanted === (engineHandle !== undefined))
            return;
        if (wanted && engineFailed)
            return;
        engineBusy = true;
        if (wanted) {
            void (async () => {
                try {
                    const base = config.compactionBase ?? (await import('@deepseek-ai/dsh-compaction')).CompactionEngine;
                    // Awaiting: a duplicate-mount rejection (`ctx.compaction` already
                    // owned) must land in the catch below, not become an unhandled
                    // rejection.
                    engineHandle = await registerMagicCompactionEngine(ctx, {
                        base,
                        stores,
                        policy,
                        activePolicy,
                        logger: ctx.logger,
                        ...llm === undefined ? {} : { llm },
                        ...journal === undefined ? {} : { journal },
                        activeRoute: historianRouteOf,
                        ...memoryRecall === undefined ? {} : { recall: memoryRecall },
                        isDisposed: () => adapterDisposed,
                    });
                    ctx.logger.info('magic-context dsh adapter: CompactionEngine mounted on ctx.compaction');
                    stores.setMeta('compaction_engine', 'magic-context-dsh');
                    journal?.info('engine', 'CompactionEngine mounted on ctx.compaction', { action: 'mounted' });
                }
                catch (error) {
                    const detail = errText(error);
                    engineFailed = true;
                    stores.setMeta('compaction_engine', `unavailable: ${detail}`);
                    journal?.warn('engine', `CompactionEngine not mounted: ${detail}`, { action: 'unavailable', detail });
                    ctx.logger.warn(`magic-context dsh adapter: CompactionEngine not mounted `
                        + `(${detail}); the management loop is unaffected`);
                }
                finally {
                    engineBusy = false;
                }
            })();
            return;
        }
        const handle = engineHandle;
        if (handle === undefined) {
            // Unreachable past the guard above; kept so the narrowing is explicit.
            engineBusy = false;
            return;
        }
        engineHandle = undefined;
        engineFailed = false;
        void handle.dispose()
            .then(() => {
            // Record the opt-out explicitly: a stale "mounted" value from an
            // earlier composition would otherwise keep claiming the seam.
            stores.setMeta('compaction_engine', 'disabled-by-config');
            journal?.info('engine', 'CompactionEngine unmounted by configuration', { action: 'unmounted' });
            ctx.logger.info('magic-context dsh adapter: CompactionEngine unmounted (disabled by configuration)');
        })
            .catch((error) => {
            ctx.logger.warn(`magic-context dsh adapter: engine unmount failed: ${errText(error)}`);
        })
            .finally(() => { engineBusy = false; });
    };
    // Boot: mount eagerly, or record the opt-out explicitly (a stale "mounted"
    // value from an earlier composition would otherwise keep claiming the seam).
    if (liveBoolean(config.registerCompactionEngine, false)) {
        reconcileEngine();
    }
    else {
        stores.setMeta('compaction_engine', 'disabled-by-config');
        journal?.info('engine', 'CompactionEngine disabled by configuration', { action: 'disabled-by-config' });
    }
    // Identities the preStep registers, the maintenance sweep serves and the
    // panel scopes by — one registry, three consumers.
    const projects = { seenIdentities: new Set(), sessionIdentity: new Map() };
    // ── Background tasks (phase 1: scheduler + promote-primers) ───────────────
    // Projects the scheduler serves. Populated from the pre-step's identity
    // resolution (the only place that knows `config.memory.project ?? cwd`), and
    // used purely as a throttle: it stops a per-turn pre-step from re-writing
    // schedule rows that already exist.
    /** identity → the directory that produced it. The identity is a hash, so
     *  this is the only route back to a path a task can read files from. */
    const dreamRoots = new Map();
    /**
     * The roots are also PERSISTED, because the map alone dies with the process.
     * Measured 2026-11-17: a remount at 12:21 meant `index-commits` had no root at
     * 12:46 (`no project root for this identity`) although the identity's schedule
     * rows were right there in the table — the path was only ever known to a
     * pre-step, and no conversation had run yet in that process. Reading the
     * persisted map back at mount closes that window without inventing paths: the
     * value is exactly what a pre-step resolved earlier.
     */
    const DREAM_ROOT_META_PREFIX = 'dream.root.';
    /**
     * What is already in `meta`, so `registerDreamProject` can skip a write that
     * would change nothing. Seeded from the warm-up below, so a value read back at
     * mount is not immediately written again by the first pre-step.
     */
    const persistedDreamRoots = new Map();
    try {
        for (const projectIdentity of stores.listDreamProjects()) {
            const root = stores.getMeta(`${DREAM_ROOT_META_PREFIX}${projectIdentity}`);
            if (root === undefined || root.length === 0)
                continue;
            dreamRoots.set(projectIdentity, root);
            persistedDreamRoots.set(projectIdentity, root);
        }
    }
    catch {
        // advisory: a store without the meta table just means no warm roots
    }
    const dreamLease = stores.dreamLease();
    // `classify-memories` needs the route, and the route lives further down (it is
    // set by the pre-step's per-turn note). The handler resolves it through this
    // closure at RUN time, so the assignment order here does not matter and the
    // task always follows the route the conversation is actually using.
    /**
     * Dream tunables, resolved at the start of each run.
     *
     * `config.dream` is a schemastery volatile reference: the reference is stable
     * but its contents change when the settings form commits. Resolving here (per
     * call) rather than once at mount is what makes an edit apply to the next run
     * without a restart.
     */
    /**
     * One-shot diagnostic: the live dream config as the runtime actually sees it.
     *
     * `verifyExtraRoots` is declared in the schema and set in the profile, yet the
     * verify lane ran with `extraRoots` empty (`referencesFound: 0` while
     * `C:/data/code` was configured) and never reported the index ceiling. Either
     * the profile value is not reaching `config.dream`, or the getter is being read
     * before the config settles. This row answers which, once per mount.
     */
    let dreamConfigLogged = false;
    const readDreamConfig = () => {
        const raw = config.dream;
        const resolved = resolveDreamConfig(raw);
        if (!dreamConfigLogged) {
            dreamConfigLogged = true;
            const rawRoots = raw?.verifyExtraRoots;
            journal?.info('engine', 'dream config observed at first read', {
                rawIsObject: typeof raw === 'object' && raw !== null,
                rawRoots: Array.isArray(rawRoots) ? rawRoots : null,
                resolvedRoots: resolved.verifyExtraRoots,
            });
        }
        return resolved;
    };
    const LAST_SESSION_ROUTE_META_KEY = 'last_session_route';
    const readPersistedRoute = () => {
        try {
            const raw = stores.getMeta(LAST_SESSION_ROUTE_META_KEY);
            if (raw === undefined || raw.length === 0)
                return undefined;
            const parsed = JSON.parse(raw);
            if (typeof parsed.provider === 'string' && parsed.provider.length > 0
                && typeof parsed.model === 'string' && parsed.model.length > 0) {
                return { provider: parsed.provider, model: parsed.model };
            }
        }
        catch {
            /* corrupt meta falls back to live route */
        }
        return undefined;
    };
    const readVerifyPinRoute = () => {
        const provider = liveString(config.maintenance?.verifyProvider, '');
        const model = liveString(config.maintenance?.verifyModel, '');
        return provider.length > 0 && model.length > 0 ? { provider, model } : undefined;
    };
    // Dreamer LLM route resolution:
    //  1. Explicit `maintenance.verifyProvider/verifyModel` pin (honoring Settings card);
    //  2. Live `lastSessionRoute` (restored from `meta` across restarts so idle
    //     restarts stop burning 404 "no llm route is known yet" skips);
    //  3. Explicit `historian.provider/model` pin;
    //  4. Guarded by volatile `routeHealth` quota-exhausted hold.
    const dreamRouteOf = (preferVerifyPin = true) => {
        const explicit = preferVerifyPin ? readVerifyPinRoute() : undefined;
        const candidate = resolveMaintenanceRoute(explicit, lastSessionRoute)
            ?? readVerifyPinRoute()
            ?? historianRouteOf();
        if (candidate === undefined)
            return undefined;
        if (quotaSkipSince(routeHealth, candidate, lastSessionRoute, Date.now()) !== undefined) {
            return undefined;
        }
        return candidate;
    };
    const dreamHandlers = buildDreamHandlers({
        ...lane.promotePrimers === undefined ? {} : { promotePrimers: lane.promotePrimers },
        classify: {
            ...memoryWriter === undefined ? {} : { writer: memoryWriter },
            // Auto-staging publishes through the gate instead of parking a card:
            // upstream has no approval step in this lane (code analysis P1-9 /
            // standing rule "follow upstream, no human approval").
            ...memoryWriter === undefined ? {} : { domainWriter: memoryWriter },
            ...llm === undefined ? {} : { llm: llm },
            route: () => dreamRouteOf(true),
            ...journal === undefined ? {} : { journal },
            sessionId: 'mc-dreamer',
            config: readDreamConfig,
        },
        verify: {
            ...memoryWriter === undefined ? {} : { writer: memoryWriter },
            // For the broad cycle watermark; `verify` ignores it.
            stores,
            ...llm === undefined ? {} : { llm: llm },
            route: () => dreamRouteOf(true),
            ...journal === undefined ? {} : { journal },
            sessionId: 'mc-dreamer',
            // Read at call time: the map is filled by the pre-step, which runs after
            // this closure is built.
            projectRootOf: (identity) => dreamRoots.get(identity),
            config: readDreamConfig,
            // The HOST's agent registry, preferred over `tools` below.
            //
            // DSH 0.4 removed AgentLoop.createAgent: ctx.agents.create returns the
            // caller-owned handle and takes the model route as agentOptions.
            hostTurn: async (request) => runHostTurn({
                agents: ctx.agents,
                journal,
            }, request),
            readOnlyToolNames: READ_ONLY_TOOL_NAMES,
            // The loop's tool half, resolved per run for the same reason the root is:
            // `tools` mounts independently and a captured value would freeze whichever
            // state it had at injection time. Absent ⇒ the lane pastes evidence.
            tools: () => {
                const service = ctx.tools;
                if (service === undefined)
                    return undefined;
                if (typeof service.definitions !== 'function' || typeof service.execute !== 'function')
                    return undefined;
                return hostToolsAsLoopTools(service, undefined, 
                // Which agent's view to ask about.
                //
                // `ctx.tools.definitions()` takes "the viewing scope (the agent), or
                // undefined for the global view". A dream task has no agent of its own, but
                // the host almost always has one live — and `dsh-ops` registers its tools
                // "in the Agent's own layer" on purpose, so the global view holds only
                // plugin-level tools (`ctx_*`, `ssh_*`, `team_*`) and no filesystem tool.
                //
                // Measured 2026-11-29: `global view has 21 definition(s), 0 usable`, all six
                // candidate names absent. Borrowing a live agent's view is what turns that
                // into a working lane. Any agent's view serves: the read-only tools are
                // the same set in every preset, and `execute` dispatches by name.
                () => {
                    try {
                        // `ctx.get` rather than `ctx.agents`: this plugin injects
                        // `['tools', 'llm']` only, and a bare property read on a service it
                        // does not inject is `undefined`. That is exactly why the first
                        // attempt at this fix still reported `0 usable` — the accessor, not
                        // the idea, was wrong.
                        const agents = ctx.get?.('agents');
                        return agents?.list?.()[0];
                    }
                    catch {
                        return undefined;
                    }
                }, 
                // What the view actually holds, so an empty lane explains itself instead
                // of looking like a model that refused to read.
                report => {
                    journal?.info('boot', `dream tools: view has ${String(report.available.length)} definition(s), `
                        + `${String(report.kept.length)} usable [${report.kept.join(' ')}] `
                        + `probe [${report.probe.join(' ')}] scope [${report.scope}]`, { available: report.available, kept: report.kept, probe: report.probe, scope: report.scope });
                }, 
                // How the host answered the batch. A host that does not echo our call ids
                // makes every tool look like it produced no result, and the model is told its
                // calls failed — the exact shape measured 2026-11-29 20:30, where both calls
                // came back `isError` with 30 and 34 characters, the lengths of
                // `tool 'read' returned no result` and `tool 'glob' returned no result`.
                //
                // Level by outcome: a host that echoes EVERY id is behaving; the positional
                // fallback is then unused and the report is an ordinary diagnostic. It used to
                // be `warn` unconditionally, and measured 2026-12-11 that produced 2,245 warn
                // rows in 7 days — all of them `echoed N of N`, drowning the 1,744 that were
                // real. A partial echo keeps `warn`, because that is the case the message exists
                // to surface.
                report => {
                    const echoed = report.received.length - report.unmatched;
                    // The positional clause only belongs on the row when something WAS matched
                    // by position. Every row measured 2026-12-13 read "echoed 2 of 2 call id(s);
                    // matched the rest by position" — a correct count followed by a claim that
                    // nothing was matched that way, which reads in the panel as a defect that
                    // does not exist.
                    const text = report.unmatched === 0
                        ? `tool host echoed all ${String(report.sent.length)} call id(s)`
                        : `tool host echoed ${String(echoed)} of `
                            + `${String(report.sent.length)} call id(s); matched the rest by position`;
                    const level = dreamToolHostLevel(echoed, report.sent.length);
                    if (level === 'info')
                        journal?.info('dream-tool-host', text, report);
                    else
                        journal?.warn('dream-tool-host', text, report);
                });
            },
        },
        curate: {
            ...memoryWriter === undefined ? {} : { writer: memoryWriter },
            ...llm === undefined ? {} : { llm: llm },
            route: () => dreamRouteOf(true),
            ...journal === undefined ? {} : { journal },
            sessionId: 'mc-dreamer',
            // Resolved per run: a vector backfill under a new model changes the
            // dominant space, and a captured id would then compare nothing.
            embeddingSpace: () => memorySearch?.dominantEmbeddingModel()?.modelId,
            config: readDreamConfig,
        },
        retrospective: {
            stores,
            ...llm === undefined ? {} : { llm: llm },
            route: () => dreamRouteOf(true),
            ...journal === undefined ? {} : { journal },
            sessionId: 'mc-dreamer',
            config: readDreamConfig,
        },
        // Smart-note evaluation moved out of the fixed-interval sweep and into its
        // own scheduled task, where upstream keeps it. Host-only: a note carries a
        // declarative condition, so waking it is filesystem/git/http work.
        smartNotes: { stores, journal },
        // User-memory review as its own task, where upstream keeps it. Its candidate
        // TTL expiry runs unconditionally, so the pool stays bounded even with no
        // route.
        reviewUserMemories: {
            ...profileWriter === undefined ? {} : { profileWriter },
            stores,
            journal,
            ...llm === undefined ? {} : { llm: llm },
            route: () => dreamRouteOf(true),
            config: readDreamConfig,
        },
        // The lanes moved off the fixed-interval sweep. All three read their switches
        // per run (the `*Enabled` closures), so a settings change applies to the next
        // run without a restart.
        housekeeping: {
            stores,
            ...journal === undefined ? {} : { journal },
            ...memoryWriter === undefined ? {} : { writer: memoryWriter },
            // The same writer, under the name that says it is a full contract rather
            // than the `dbPath`-only handle above. `map-memories` writes mapping rows.
            ...memoryWriter === undefined ? {} : { memoryWriter },
            // The recall scorer, so `compress-cues` cues the rows the injection path renders.
            // Same accessor the pre-step uses (`lane.memoryScoring`), not a second config
            // derivation — one ordering or the two lanes drift apart again.
            memoryScoring: (identity) => lane.memoryScoring(identity),
            // Upstream's two names, unless the profile overrides them. Empty ⇒ omit, so the
            // lane falls back to `DEFAULT_DOC_FILES` inside the task and the default stays
            // upstream-aligned rather than being restated here.
            ...(() => {
                const names = readDreamConfig().docFiles;
                return names.length === 0 ? {} : { docFiles: names };
            })(),
            // The primer side table for `refresh-primers`. Built by the lane, which
            // already holds the open corpus handle — reaching for a second connection
            // here would duplicate `commitDb`'s open/verify/close discipline.
            ...lane.primerStore === undefined ? {} : { primerStore: lane.primerStore },
            // Every root this host has registered, so a memory that cites another
            // project's files can still be resolved. The store already persists them
            // (`dream.root.*`); reading them back beats asking a person to retype a list.
            knownRoots: () => [...new Set(dreamRoots.values())],
            ...llm === undefined ? {} : { llm: llm },
            route: () => dreamRouteOf(true),
            autoStageEnabled: () => liveBoolean(config.memory?.global?.machine?.autoStage, true),
            ...lane.vectorBackfill === undefined ? {} : { vectorBackfill: lane.vectorBackfill },
            vectorBackfillEnabled: () => vectorBackfillEnabled(config.memory),
            vectorBackfillLimit: () => config.memory?.vectorBackfillLimit ?? 24,
            ...lane.indexCommits === undefined ? {} : { indexCommits: lane.indexCommits },
            indexCommitsEnabled: () => liveBoolean(config.memory?.indexCommits, true),
            projectRootOf: (identity) => dreamRoots.get(identity),
            // `prune-journal` uses the store call directly rather than going through
            // the live journal wrapper: the wrapper owns the config getters, and the
            // DELETE is the same `stores.pruneJournal` either way.
            pruneJournal: (cutoff) => stores.pruneJournal(cutoff),
            prunePendingDrops: (cutoff) => stores.prunePendingDrops(cutoff),
            // Upstream's trigger (`delete_session`) rather than the time window: a row
            // goes when its session does, and a dormant session keeps its queue.
            sweepOrphanedDrops: () => sweepOrphanedDrops(stores).swept,
            journalRetentionDays: () => liveNumber(config.journal?.retentionDays, 30),
        },
    });
    /**
     * How often the scheduler looks for due work.
     *
     * Five minutes, not one: cron has minute resolution but a task due at 04:17
     * being picked up at 04:21 costs nothing, and a one-minute tick wakes the
     * process (and takes a read lock) 1,440 times a day to find no work.
     */
    const DREAM_TICK_MS = 5 * 60 * 1000;
    let dreamTickInFlight = false;
    /**
     * How long after mount an empty `dream_schedule` table is still normal.
     *
     * Seeding happens on the first pre-step of a conversation, so a freshly
     * mounted process legitimately has zero rows for a while. Two minutes is long
     * enough for a boot that immediately runs a step, and short enough that a
     * wiring mistake surfaces on the very first tick instead of never.
     */
    const DREAM_SEED_GRACE_MS = 2 * 60 * 1000;
    const mountedAt = Date.now();
    let seedChecked = false;
    /**
     * One-shot self-check for the failure mode that has actually bitten this repo.
     *
     * On 2026-11-17 `ensureDreamSchedules` was wired to `injectReduceGuidance`
     * (which only injects a system prompt) instead of the pre-step listener. The
     * result: `dream_schedule` stayed at 0 rows and the journal had zero `dream-*`
     * entries — while every unit test and all five acceptance scripts were green,
     * because they call the functions directly rather than through `apply()`.
     *
     * A full assembly smoke test is the thorough answer and is not built yet. This
     * is the cheap half: if no project has been registered two minutes after mount,
     * say so once, loudly, in the journal and the host log. It cannot tell WHICH
     * wire is wrong, but it turns a silent no-op into a visible one.
     */
    const checkDreamSeeding = (now) => {
        if (seedChecked)
            return;
        if (now - mountedAt < DREAM_SEED_GRACE_MS)
            return;
        let projects;
        try {
            projects = stores.listDreamProjects().length;
        }
        catch {
            return;
        }
        seedChecked = true;
        if (projects > 0)
            return;
        const detail = `no project registered ${String(Math.round((now - mountedAt) / 1000))}s after mount: `
            + 'dream_schedule is empty, so no background task can ever run. '
            + 'The usual cause is a wiring mistake in apply() — check that '
            + '`ensureDreamSchedules` reaches the pre-step listener.';
        journal?.warn('dream-seeded', detail, { projects, sinceMountMs: now - mountedAt });
        ctx.logger.warn(`magic-context dsh adapter: ${detail}`);
    };
    const dreamTick = () => {
        // A slow task must not stack ticks behind it: the lease already prevents a
        // second *process* from running the same task, this prevents this process
        // from queueing runs of its own.
        if (dreamTickInFlight)
            return;
        dreamTickInFlight = true;
        checkDreamSeeding(Date.now());
        void runDueDreamTasks({
            stores,
            lease: dreamLease,
            handlers: dreamHandlers,
            log: (message, data) => {
                try {
                    journal?.info('dream-run', message, data);
                }
                catch {
                    /* the journal is diagnostics; never fail a tick for it */
                }
            },
        })
            .then((outcomes) => {
            // One line per tick naming WHAT it saw, not just what each task did.
            // The 2026-12-04 starvation took an hour to diagnose because the journal
            // showed the tasks that ran and said nothing about the ones that had been
            // due for forty minutes — the per-task lines look identical whether a
            // tick drained the table or only its head.
            if (outcomes.length === 0)
                return;
            const counts = {};
            for (const outcome of outcomes)
                counts[outcome.task] = (counts[outcome.task] ?? 0) + 1;
            journal?.info('dream-run', `dream: tick handled ${String(outcomes.length)} row(s)`, {
                tasks: counts,
                skipped: outcomes.filter(outcome => outcome.status === 'skipped').length,
            });
        })
            .catch((error) => {
            ctx.logger.warn(`magic-context: background-task tick failed: ${errText(error)}`);
        })
            .finally(() => {
            dreamTickInFlight = false;
        });
    };
    const dreamTimer = setInterval(dreamTick, DREAM_TICK_MS);
    dreamTimer.unref?.();
    disposers.push(() => { clearInterval(dreamTimer); });
    /**
     * Register one project with the scheduler.
     *
     * Called from the pre-step's identity resolution — the only place that already
     * knows `config.memory.project ?? session cwd`. The in-process set is the
     * throttle: `ensureDreamSchedules` writes rows and a pre-step runs on every
     * model step, so without it every step would open a write transaction.
     *
     * `root` is recorded even when the seeding is throttled: the identity is a hash
     * for a plain directory, so the original spec is the only route back to a path
     * the verify task can read files from.
     */
    const registerDreamProject = (projectIdentity, now, root) => {
        if (root !== undefined) {
            dreamRoots.set(projectIdentity, root);
            // Persist so a remount does not have to wait for the next pre-step to
            // learn where this project lives (see the preload above).
            //
            // Guarded by a change check, NOT written unconditionally: this runs from
            // the pre-step on every model step, and `setMeta` is a real
            // `INSERT … ON CONFLICT` — one write transaction per step. Writing only when
            // the value differs keeps the first step after a boot (the case this
            // persistence exists for) and costs nothing afterwards.
            if (dreamRootNeedsPersist(persistedDreamRoots.get(projectIdentity), root)) {
                try {
                    stores.setMeta(`${DREAM_ROOT_META_PREFIX}${projectIdentity}`, root);
                    persistedDreamRoots.set(projectIdentity, root);
                }
                catch {
                    // advisory: the in-memory map still serves this process
                }
            }
        }
        // The seed is idempotent — it only inserts the tasks a project is missing — so
        // this runs on every execute pass rather than once per process.
        //
        // A per-process `has` guard meant a project seeded under an older task list
        // never learned about tasks added later. Measured 2026-11-29: the canonical list
        // grew from 11 to 15 entries across three releases, `dir:addef9f024b0` was
        // seeded at 11 on 11-28 and stayed there — it had no rows for `compress-cues`,
        // `maintain-docs`, `map-memories`, `refresh-primers` or `verify-broad`, so none
        // of the new lanes could ever run in the project being worked on. The seeding
        // was silent about it because there was nothing to report: the code believed the
        // project was done.
        try {
            const { seeded } = ensureDreamSchedules(stores, projectIdentity, now);
            if (seeded.length > 0) {
                journal?.info('dream-seeded', `seeded ${String(seeded.length)} background-task schedules`, {
                    project: projectIdentity,
                    tasks: seeded,
                });
            }
        }
        catch (error) {
            // A scheduler that cannot seed its own rows must not fail the turn that
            // happened to open the project.
            ctx.logger.warn(`magic-context: dream schedule seeding failed: ${errText(error)}`);
        }
    };
    // Auto-search hint state: one hint per user turn (preStep runs per model step).
    const searchHints = new SearchHintTracker();
    // The main conversation's latest route (last-seen-wins across sessions) and
    // the volatile per-provider quota observations fed from request-finish / legacy request-error.
    // The maintenance lane follows the route when unpinned, and skips its LLM
    // steps while the route's latest observation is an exhausted quota — the
    // signal is owned by real traffic and never persisted, so an externally
    // reset quota cannot be trapped by a stale guess.
    let lastSessionRoute = readPersistedRoute();
    /** Working directory of the most recent turn, for lanes that need a filesystem path. */
    let lastSessionCwd;
    const routeHealth = new RouteHealth();
    // ── §N§ tags + the pressure decision on the admitted user batch ───────────
    // One lease for this process's lifetime. Creating it here (not per pass) keeps
    // the holder id stable, so a lease this process already owns is renewed rather
    // than fought over — the acquire path treats "same holder" as success.
    const compartmentLease = stores.compartmentLease(journal === undefined
        ? {}
        : { log: (sessionId, message) => journal.info('historian', message, {}, sessionId) });
    on(DSH_EVENTS.preStep, preStepListener({
        ctx,
        config,
        stores,
        journal,
        llm,
        reduceTracker,
        lane,
        projects,
        seenSessions,
        activePolicy,
        lease: compartmentLease,
        /** Engine mount/unmount rides the step band: a form toggle applies without a restart. */
        reconcileEngine: () => reconcileEngine(),
        searchHints,
        noteSessionRoute: route => {
            const changed = lastSessionRoute?.provider !== route.provider || lastSessionRoute?.model !== route.model;
            lastSessionRoute = route;
            if (changed) {
                try {
                    stores.setMeta(LAST_SESSION_ROUTE_META_KEY, JSON.stringify(route));
                }
                catch {
                    /* route persistence is advisory */
                }
            }
        },
        noteSessionCwd: cwd => { lastSessionCwd = cwd; },
        /** Background-task seeding rides the pre-step: it is the only place holding both the identity and its path. */
        ensureDreamSchedules: registerDreamProject,
        ...lane.recordQuestion === undefined ? {} : { recordQuestion: lane.recordQuestion },
    }));
    // ── §N§ tags on tool results at landing (Phase 0) ─────────────────────────
    on(DSH_EVENTS.postToolExecute, async (exec, result, next) => {
        const decision = await next();
        if (decision.kind !== 'accept' || 'value' in decision || result.isError)
            return decision;
        const session = exec.agent?.session;
        if (session === undefined)
            return decision;
        const sessionId = session.id;
        const base = decision.content ?? result.content;
        // Nothing to tag (a result without content blocks); the decision is
        // already the host's, so it passes through unchanged.
        if (base === undefined)
            return decision;
        // A §N§ tag is a convenience the reduce/expand loop is built on, not a term
        // of the host's contract — and `ensureTag` is a real write transaction that
        // runs here in the host's waterfall, where a throw becomes a visible tool
        // failure. Fail open: an untagged result is recoverable (`ctx_reduce` later
        // reports "no such tag"), a thrown waterfall is not. Same discipline as
        // `compaction-engine.ts`'s `usable()`, which code analysis 2026-11-17 (P1-11)
        // pointed at as the pattern to copy.
        let tag;
        try {
            if (adapterDisposed || stores.closed === true)
                return decision;
            // A muted session gets no tags: the handle exists only to feed ctx_reduce /
            // ctx_expand, and a user who switched the adapter off for this conversation
            // asked for it to leave no traces on the wire either.
            if (stores.isSessionMuted?.(sessionId) === true)
                return decision;
            tag = ensureTag(stores, sessionId, { kind: 'tool-result', callId: exec.callId });
        }
        catch (error) {
            journal?.warn('tool-call', `tag allocation failed; result left untagged: ${errText(error)}`, {
                call: exec.callId,
            });
            return decision;
        }
        const taggedContent = tagToolResultContent(base, tagPrefix, tag);
        if (liveBoolean(config.reduceGuidance, true)) {
            let toolName;
            try {
                toolName = toolNameForCallId(session, exec.callId);
                if (toolName === 'ctx_reduce') {
                    // Upstream tool.execute.after: the queued drops belong to the next
                    // refresh; hold Channel 1 and remember the band visible before it.
                    reduceTracker.markReduceCompleted(sessionId);
                }
                else {
                    const measurement = measureReduceTail(session, stores, sessionId);
                    const nudge = reduceTracker.decideAfterTool(sessionId, {
                        undroppedTokens: measurement.undroppedTokens,
                        // The just-finished result is not on the surface yet. Upstream
                        // counts it in T only (newest output is not reclaimable input U).
                        tailTokens: measurement.liveTailTokens + contentTextTokens(taggedContent),
                    });
                    if (nudge.fire) {
                        const reminder = buildChannel1Reminder(nudge.level, nudge.undroppedTokens, measurement.reclaimableCount, measurement.hints, nudge.sticky);
                        journal?.info('pass', `reduce nudge (${nudge.level})`, {
                            decision: 'reduce-nudge',
                            band: nudge.band,
                            channel: 1,
                            tailToolTokens: nudge.tailTokens,
                            undroppedTokens: nudge.undroppedTokens,
                            verdict: nudge.verdictReason,
                            dampening: nudge.dampeningState,
                            sticky: nudge.sticky,
                        }, sessionId);
                        return { kind: 'accept', content: appendReminderToContent(taggedContent, reminder) };
                    }
                }
            }
            catch (error) {
                // A nudge is advisory: a failed measurement must never fail the tool
                // result or lose the §N§ tag that was already allocated above.
                journal?.warn('pass', `reduce nudge skipped for ${toolName ?? 'tool'}: ${errText(error)}`, {
                    tool: toolName,
                }, sessionId);
            }
        }
        return { kind: 'accept', content: taggedContent };
    });
    // ── Reduce guidance through the SystemPrompt service (MC parity) ──────────
    injectReduceGuidance({
        ctx, config, stores, journal, llm, reduceTracker, lane, projects, seenSessions, activePolicy,
    });
    // The system prompt's fingerprint and size come from the ASSEMBLY waterfall —
    // the `text` provider inside `systemPrompt.context` receives an AssembleContext,
    // not the assembled prompt (see observeSystemPrompt's docstring).
    observeSystemPrompt({ ctx });
    // ── Usage recording from durable assistant/message events (Phase 0) ───────
    on(DSH_EVENTS.sessionEvent, (session, event) => {
        const fields = readUsageFields(event);
        if (fields === undefined)
            return;
        const record = { sessionId: session.id, recordedAt: Date.now(), ...fields };
        try {
            stores.recordUsage(record);
        }
        catch (error) {
            const detail = errText(error);
            journal?.warn('error', `usage recording failed: ${detail}`, { scope: 'usage', detail }, session.id);
            // Best effort by design (mirrors MC per-turn fail-open): the next
            // assistant/message anchors a fresh row.
            ctx.logger.warn(`magic-context: usage recording failed for ${session.id}@${String(fields.seq)}: ${detail}`);
        }
    });
    // ── Emergency reclaim + retry on provider-confirmed overflow ──────────────
    const handleRequestFailure = async (failure, provider, agent, signal, next) => {
        // Route-health feed, best-effort by design: these reads sit BEFORE the
        // band try/catch below, so a drifted payload shape would throw into the
        // host's request-finish waterfall. An exhausted-quota wording for a known
        // provider arms the maintenance lane's skip; anything else is ignored.
        try {
            if (typeof provider === 'string' && provider.length > 0 && failure !== undefined) {
                const detail = `${failure.code ?? ''} ${failure.message ?? ''}`;
                if (isQuotaExhaustedDetail(detail))
                    routeHealth.observeQuotaFailure(provider, Date.now());
            }
        }
        catch (feedError) {
            ctx.logger.warn(`magic-context: route-health feed failed: ${errText(feedError)}`);
        }
        // Shape-tolerant guard: these reads sit BEFORE the band try/catch below, so
        // a drifted payload shape would throw into the host's request-finish
        // waterfall. Degrade to pass-through instead — the emergency lane simply
        // stays idle, and the doctor heartbeat is what surfaces the drift.
        if (failure?.code !== CONTEXT_WINDOW_EXCEEDED_CODE || signal?.aborted)
            return next();
        // Record the limit the provider just stated. It is the only trustworthy
        // source for this route (`providerProvenLimitTokens`): a catalog value may
        // describe a different deployment, and the emergency latch refuses to disarm
        // without a proven number.
        //
        // Fail-open, and NOT because a miss is free: a message whose limit cannot be
        // parsed leaves the latch armed, so the next overflow tries again. The reason
        // is that the alternative is worse — a throw here would replace the
        // provider's own error with ours, and the person would lose the message that
        // said what actually went wrong.
        try {
            const context = agent?.session === undefined
                ? undefined
                : requestContextOf(agent.session);
            const proven = parseProviderLimitTokens(failure.message);
            if (proven !== undefined && context?.provider !== undefined && context.model !== undefined) {
                stores.setMeta(provenLimitKey(context.provider, context.model), String(proven));
                journal?.info('provider-limit', `provider stated a ${String(proven)} token limit for ${context.provider}/${context.model}`, { provider: context.provider, model: context.model, limit: proven }, agent?.session?.id);
            }
        }
        catch (limitError) {
            ctx.logger.warn(`magic-context: proving the provider limit failed: ${errText(limitError)}`);
        }
        const session = agent?.session;
        const sessionId = session?.id;
        if (session === undefined || sessionId === undefined)
            return next();
        const before = session.surface.replaceGeneration;
        try {
            // C1: the token window scales with the route's context window.
            const context = requestContextOf(session);
            // ── Tier 0 (fusion, mon3stera's ready bank): land ready compartments
            // BEFORE the drop lane. One replacement reclaims a whole digested
            // span; an emergency drop only individual tool results — and the
            // request has already failed once, so this bust cannot lose more than
            // the failed retry did. This lane is a forced execute band in
            // everything but name (the same exception family as the wire-repair
            // iron rule: the provider rejected the wire as-is). Fail-open: a
            // publish failure falls through to the drop lane, never skips it. No
            // baseline refresh and no fact promotion here — both belong to the
            // next execute pass (facts stay durable in the compartment row).
            // Arm the session for emergency recovery BEFORE reclaiming. Upstream keeps
            // this beside the detected limit (`needsEmergencyRecovery` +
            // `emergencyRecoveryOrigin`, storage-meta-persisted.ts:2138) because the
            // fail-closed gate refuses a request only when the arming came from a
            // provider overflow — an untyped flag may not abort. Best-effort: the
            // reclaim below must run whether or not this write lands.
            try {
                stores.putDrainState(sessionId, {
                    ...stores.getDrainState(sessionId),
                    overflowArmedAt: Date.now(),
                    overflowOrigin: 'provider_overflow',
                });
            }
            catch (armingError) {
                ctx.logger.warn(`magic-context: arming emergency recovery failed: ${errText(armingError)}`);
            }
            const livePolicy = activePolicy();
            const publishedIds = [];
            const publishOnce = () => {
                const bank = publishReadyCompartments({
                    session,
                    sessionId,
                    stores,
                    policy: livePolicy,
                    ...journal === undefined ? {} : { journal },
                });
                publishedIds.push(...bank.ids);
            };
            publishOnce();
            // ── Tier 0.5 (OFF by default): a digest in flight gets a bounded
            // chance to finish before the drop lane fires (mon3stera's
            // waitReadyTimeout race). `forceWaitReadyMs: 0` — the shipped default —
            // skips the wait; flip it after the force-path observation window.
            if (publishedIds.length === 0) {
                const waitReadyMs = Math.max(0, livePolicy.forceWaitReadyMs);
                const inFlight = historianInFlight(sessionId);
                if (waitReadyMs > 0 && inFlight !== undefined) {
                    await Promise.race([
                        inFlight.catch(() => undefined),
                        new Promise(resolve => {
                            const timer = setTimeout(resolve, waitReadyMs);
                            timer.unref?.();
                        }),
                    ]);
                    journal?.info('force-path', `overflow path waited on the in-flight historian (${String(waitReadyMs)}ms cap)`, {
                        tier: 'wait',
                        waitReadyMs,
                    }, sessionId);
                    publishOnce();
                }
            }
            if (publishedIds.length > 0) {
                journal?.warn('force-path', `provider rejected the request as too long; landed ${String(publishedIds.length)} ready compartment(s) before the drop lane`, {
                    tier: 'publish',
                    published: publishedIds,
                    reason: 'context-window-exceeded',
                    generationBefore: before,
                    generationAfter: session.surface.replaceGeneration,
                }, sessionId);
            }
            // Re-enumerate AFTER any publish: it shadows surface nodes, and
            // dropping against a stale seq would throw into the waterfall.
            const nodes = enumerateSurfaceToolResults(session, callId => stores.getTag(sessionId, { kind: 'tool-result', callId }));
            // #731: the whole-surface estimate (measured AFTER any Tier-0 publish)
            // lets the drop lane refuse a reclaim that cannot fit the request. It must
            // be the WIRE estimate, not the text one: `surfaceTokens` excludes tool-call
            // arguments and reasoning, so it under-reports by ~2.4x on a tool-heavy
            // session (measured 2026-11-18) — and a 2.4x optimistic input is exactly how
            // this guard concludes "dropping will fit" when it will not.
            const reclaim = reclaimForEmergency(session, nodes, livePolicy, context.contextWindow, surfaceWireTokens(session), 100);
            journal?.warn('emergency-reclaim', `provider rejected the request as too long; dropped ${String(reclaim.dropped.length)} tool output(s)`, {
                dropped: reclaim.dropped.length,
                protected: reclaim.protectedCount,
                reason: 'context-window-exceeded',
                tier: reclaim.skipped === 'cannot-fit'
                    ? 'skipped-cannot-fit'
                    : reclaim.dropped.length > 0 ? 'drop' : publishedIds.length > 0 ? 'publish-only' : 'none',
                // #731: dropping everything reclaimable still leaves residualTokens
                // against the window — the results are preserved and no retry fires
                // (no drop ⇒ no surface progress ⇒ `next()` passes the error through).
                ...(reclaim.skipped === 'cannot-fit'
                    ? { skipped: reclaim.skipped, residualTokens: reclaim.residualTokens, contextWindow: context.contextWindow }
                    : {}),
                publishedBeforeDrop: publishedIds,
                generationBefore: before,
                generationAfter: session.surface.replaceGeneration,
                retried: session.surface.replaceGeneration > before,
            }, sessionId);
            ctx.logger.warn(`magic-context: overflow reclaim landed ${String(publishedIds.length)} compartment(s), dropped ${String(reclaim.dropped.length)} tool outputs `
                + `(${String(reclaim.protectedCount)} protected) after a context-overflow rejection`);
        }
        catch (error) {
            const detail = errText(error);
            journal?.error('error', `emergency reclaim failed: ${detail}`, { scope: 'request-error', detail }, sessionId);
            ctx.logger.warn(`magic-context: emergency reclaim failed: ${detail}`);
            return next();
        }
        // Durable surface progress is the retry proof (compaction-basic pattern):
        // a retry re-derives the request from the shrunken surface.
        if (!signal?.aborted && session.surface.replaceGeneration > before) {
            return { kind: 'retry' };
        }
        return next();
    };
    // DSH 0.3 only; 0.4 removed this event. Keeping the legacy listener lets the
    // same adapter run on both host lines.
    on(DSH_EVENTS.requestError, async (payload, next) => handleRequestFailure(payload?.failure, payload?.provider, payload?.agent, payload?.signal, next));
    // DSH 0.4 fires request-finish after every attempt, including successful
    // ones; only failed attempts (error / aborted with a failure) enter recovery.
    on(DSH_EVENTS.requestFinish, async (payload, next) => {
        const reason = payload?.reason;
        if (reason?.kind !== 'error' && reason?.kind !== 'aborted')
            return next();
        return handleRequestFailure(reason.failure, payload?.config?.provider, payload?.agent, payload?.signal, next);
    });
    // ── Tools + command ────────────────────────────────────────────────────────
    if (config.registerTools !== false) {
        // Constructor resolution: host-injected → dynamic import. The import is
        // the normal path (`@deepseek-ai/dsh-tools` is a hard dependency); when
        // neither resolves, the failure propagates and the mount aborts loudly —
        // the ctx_* tools are the only entry for the agent's reduce marks, so a
        // boot without them must not half-run. See dsh/tool-bridge.ts.
        let defineTool = config.defineTool;
        toolMode = 'host-injected';
        if (defineTool === undefined) {
            defineTool = (await import('@deepseek-ai/dsh-tools')).defineTool;
            toolMode = 'dynamic-import';
        }
        try {
            const registrar = ctx.tools;
            // The host's `defineTool` takes a wider option type than the subset this
            // package authors; `tool-bridge`'s seam names that subset so the three
            // tool bodies keep their argument types (see `LocalDefineTool`).
            // Both session services are soft: `ctx.sessionQuery` supplies exact
            // history reads on 0.3/0.4, while `ctx.sessionSearch` supplies full-text
            // message search on 0.4. Resolve them per call through `ctx.get` so a
            // composition without either backend degrades instead of pending mount.
            const sessionQueryOf = () => {
                try {
                    const query = ctx.get?.('sessionQuery');
                    return query;
                }
                catch {
                    return undefined;
                }
            };
            // DSH 0.4 replaced session-history content search with the standalone
            // `ctx.sessionSearch`; it is soft too, so resolve it per call and let
            // 0.3 hosts without the service fall back to `sessionQuery`.
            const sessionSearchOf = () => {
                try {
                    const search = ctx.get?.('sessionSearch');
                    return search;
                }
                catch {
                    return undefined;
                }
            };
            const deps = {
                stores,
                defineTool: defineTool,
                ...journal === undefined ? {} : { journal },
                sessionQueryOf: sessionQueryOf,
            };
            registrar.register(defineCtxReduceTool(deps));
            registrar.register(defineCtxExpandTool(deps));
            // One registration object serves both ctx_memory and ctx_search's memory
            // lane: the search closure, the identity resolver and the visible-id set
            // are the same three things in both tools, and building it twice would
            // rebind the lane journal for no reason.
            const memoryRegistration = memoryRecall === undefined
                ? undefined
                : lane.ctxMemoryRegistration({
                    activePolicy,
                    defineTool,
                    journal,
                });
            if (memoryRegistration !== undefined) {
                registrar.register(defineCtxMemoryTool(memoryRegistration));
            }
            registrar.register(defineCtxSearchTool({
                ...deps,
                ...memoryRegistration?.search === undefined ? {} : { search: memoryRegistration.search },
                // Retrieval telemetry for the memory lane (§9.1). The lane is the only counter now
                // that `ctx_memory` has no search action.
                ...memoryRegistration?.writer === undefined ? {} : { writer: memoryRegistration.writer },
                ...memoryRegistration?.resolveIdentity === undefined
                    ? {}
                    : { resolveIdentity: memoryRegistration.resolveIdentity },
                ...memoryRegistration?.visibleMemoryIdsOf === undefined
                    ? {}
                    : { visibleMemoryIdsOf: memoryRegistration.visibleMemoryIdsOf },
                // The commit lane rides the same lane object as the memory registration:
                // both read the corpus, and both are absent when it is unavailable.
                ...lane.searchCommits === undefined ? {} : { searchCommits: lane.searchCommits },
                ...lane.searchPrimers === undefined ? {} : { searchPrimers: lane.searchPrimers },
                sessionQueryOf,
                sessionSearchOf,
            }));
            // ctx_note — the pending-intention queue (write/read/update/dismiss). The
            // anchor ordinal records where in the session the note was written so a
            // later reader can expand back to that point; it degrades to `null` when
            // the session index is off, which costs nothing.
            registrar.register(defineCtxNoteTool({
                ...deps,
                anchorOrdinalOf: exec => {
                    const session = exec?.agent?.session;
                    if (session === undefined)
                        return undefined;
                    try {
                        const nodes = enumerateSurfaceNodes(session);
                        const last = nodes[nodes.length - 1];
                        return last === undefined ? undefined : last.seq;
                    }
                    catch {
                        return undefined;
                    }
                },
            }));
            ctx.logger.info(`magic-context dsh adapter: ctx_reduce / ctx_expand / ctx_search / ctx_note registered (${toolMode})`);
        }
        catch (error) {
            // Fail closed: without its tools the adapter cannot accept the
            // agent's reduce marks, so a mount without them must be loud, not
            // silently half-alive. Use registerTools: false to opt out explicitly.
            throw new Error(`magic-context dsh adapter: agent tools failed to register `
                + `(${errText(error)})`);
        }
    }
    if (config.registerStatusCommand !== false) {
        registerCtxStatusCommand(ctx, { stores, policy: activePolicy });
        // `/ctx-off` / `/ctx-on`: the only per-session switch in the adapter. Rides
        // the same gate as the other commands because it needs nothing else — the
        // mute is a store row, and the pre-step band reads it independently.
        registerCtxSessionSwitchCommands(ctx, {
            stores,
            ...journal === undefined ? {} : { journal },
        });
        // Recomp rides the same gate: it needs the same seams as the historian, and
        // its handler refuses with a readable message when the LLM is absent or the
        // historian is switched off.
        registerCtxRecompCommand(ctx, {
            stores,
            policy: activePolicy,
            logger: ctx.logger,
            // LIVE gate: the same volatile `historianEnabled` the pre-step band
            // reads at decision time (the old mount-time boolean disagreed with
            // the live gate after a settings-form toggle).
            enabled: () => liveBoolean(config.historianEnabled, true) !== false,
            ...journal === undefined ? {} : { journal },
            ...llm === undefined ? {} : { llm },
            activeRoute: historianRouteOf,
        });
        // Upstream `execute-flush.ts`: settle the queue without waiting for a band.
        registerCtxFlushCommand(ctx, { stores, policy: activePolicy });
        // Upstream `executeDreaming`: run the background tasks now. The project list
        // is the same set the pre-step seeds, so a project that has schedules is
        // exactly a project this command can force.
        registerCtxDreamCommand(ctx, {
            runner: () => ({ stores, lease: dreamLease, handlers: dreamHandlers }),
            projects: () => [...dreamRoots.keys()],
        });
        // Upstream `ctx-embed`: coverage by default, one manual backfill tick on
        // `start`. Both go through the SAME handle the maintenance tick uses, so a
        // manual run cannot bypass the shared-space gate.
        registerCtxEmbedCommand(ctx, {
            corpusDbPath: () => lane.memoryRecall?.dbPath,
            backfill: () => lane.vectorBackfill,
            journal: () => journal,
        });
        ctx.logger.info('magic-context dsh adapter: /ctx-status, /ctx-flush, /ctx-recomp, /ctx-dream and /ctx-embed registered');
        // The global-domain surface rides the same gate: with Magic Context's
        // dashboard gone these commands ARE the operating surface for the profile
        // queue and the domains.
        registerCtxProfileCommand(ctx, {
            stores,
            ...memoryRecall === undefined ? {} : { corpusDbPath: memoryRecall.dbPath },
            // WP12/DoD: retiring a profile row is the user domain's only write from
            // the command surface. Without the writer the command says so instead of
            // reporting a retirement that never happened.
            ...profileWriter === undefined || profileWriter.status.ok !== true ? {} : { profileWriter },
        });
        ctx.logger.info('magic-context dsh adapter: /ctx-profile and /ctx-global registered');
        // `/ctx-wrapup` deliberately sits OUTSIDE the `registerCompactionEngine`
        // gate: it needs the historian's LLM seam, not `ctx.compaction`. Bundling
        // the two made the useful half (ask for one summary before moving on)
        // unreachable for every user who did not also adopt this adapter as their
        // compaction engine. See docs/decision-wrapup-outside-engine-gate.md.
        registerCtxWrapupCommand(ctx, {
            stores,
            policy: activePolicy,
            logger: ctx.logger,
            enabled: () => liveBoolean(config.historianEnabled, true) !== false,
            ...journal === undefined ? {} : { journal },
            ...llm === undefined ? {} : { llm },
            activeRoute: historianRouteOf,
        });
        ctx.logger.info('magic-context dsh adapter: /ctx-wrapup registered');
    }
    stores.setMeta('adapter_version', 'phase2');
    stores.setMeta('memory_bridge', memoryRecall === undefined
        ? memorySettings === undefined ? 'off' : 'disabled-by-config'
        : memoryRecall.status.ok
            ? `ok schema v${String(memoryRecall.status.schemaVersion)}`
            : `unavailable: ${String(memoryRecall.status.detail)}`);
    stores.setMeta('memory_write', describeMemoryWrite());
    // ── Telemetry for the browser half (validation-period observability) ──────
    // The Remote event whitelist is a compile-time constant, so a third-party
    // bundle cannot subscribe to plugin events; a web route we own is the
    // supported seam (verified by docs/dsh-plugin-ui-telemetry-contract.md).
    //
    // `ctx.get('webServer')` is a SNAPSHOT read: the web server's provider fiber
    // is normally not active yet when a bundle applies, so reading it eagerly
    // returned undefined and the route never registered (measured as a 404 in an
    // isolated profile while the desktop instance happened to win the race).
    // `ctx.inject` waits for the service and re-runs on its lifecycle, which is
    // how @deepseek-ai/dsh-client-modules attaches its own route.
    let telemetry;
    let dashboard;
    ctx.inject(['webServer'], (scope) => {
        const webServer = scope.webServer;
        telemetry = createTelemetryService({
            stores,
            ...journal === undefined ? {} : { journal },
            meta: () => ({
                engine: stores.getMeta('compaction_engine'),
                memory: stores.getMeta('memory_bridge'),
                memoryWrite: stores.getMeta('memory_write'),
                toolsMode: toolMode,
            }),
            // Dreamer-slice KPIs for the panel: the viewed session's project
            // verification coverage + the newest maintenance tally. Lazy getters —
            // the panel polls them, nothing runs at mount.
            memoryStats: (sessionId, identity) => {
                if (memoryWriter === undefined)
                    return undefined;
                // The identity telemetry resolved from this scope's newest recall comes
                // first: it is the very project the header shows, and the process
                // serves several sessions (first-seen would answer for someone else's
                // project). Config and the session registry are the fallbacks.
                const resolved = identity
                    ?? config.memory?.project
                    ?? (sessionId !== undefined ? projects.sessionIdentity.get(sessionId) : undefined)
                    ?? [...projects.seenIdentities][0];
                if (resolved === undefined)
                    return undefined;
                try {
                    const stats = memoryWriter.stats(resolved);
                    return { total: stats.rows, verified: stats.verified, unverified: stats.unverified };
                }
                catch {
                    return undefined;
                }
            },
            maintenanceLast: maintenance.maintenanceLast,
            /**
             * Cache accounting from `usage_records`.
             *
             * Three-way, never a bare number: a provider that omits usage makes the
             * hit rate UNKNOWABLE, and printing 0% for that reads as a total miss.
             * Without a session the scope is every row in the window the store keeps,
             * which is what the dashboard's overview shows.
             */
            cacheStats: (sessionId) => {
                try {
                    const rows = sessionId === undefined
                        ? stores.listUsageSince(Date.now() - 24 * 60 * 60 * 1000)
                        : stores.listUsage(sessionId);
                    let read = 0;
                    let input = 0;
                    let write = 0;
                    let reported = false;
                    let requests = 0;
                    let missed = 0;
                    let partial = 0;
                    for (const row of rows) {
                        const cacheRead = row.cacheReadTokens ?? 0;
                        const cacheWrite = row.cacheWriteTokens ?? 0;
                        const inputTokens = row.inputTokens ?? 0;
                        if (cacheRead <= 0 && cacheWrite <= 0)
                            continue;
                        reported = true;
                        requests += 1;
                        read += cacheRead;
                        input += inputTokens;
                        write += cacheWrite;
                        // Bucketed by how much of the prefix went uncached, NOT by
                        // miss-vs-hit. "Total miss" never happened here (630 of 630 requests
                        // read at least the system block) and "partial miss" was all 630, so
                        // both counters were constants carrying no information — measured
                        // 2026-11-28, the same day I added them. What varies and what matters
                        // is the size of the uncached share.
                        const uncachedShare = inputTokens / Math.max(1, cacheRead + inputTokens);
                        if (uncachedShare >= 0.5)
                            missed += 1;
                        else if (uncachedShare >= 0.1)
                            partial += 1;
                    }
                    const total = read + input + write;
                    return {
                        reported,
                        readTokens: read,
                        inputTokens: input,
                        writeTokens: write,
                        requests,
                        missedRequests: missed,
                        partialRequests: partial,
                        ...reported && total > 0 ? { hitRate: read / total } : {},
                    };
                }
                catch {
                    return undefined;
                }
            },
            /**
             * The served check's newest comparison, read from the journal.
             *
             * Reading the recorded `served` payload (rather than re-running the
             * comparison) keeps this a pure read: the panel must not need a live
             * Session, and a comparison recomputed here would describe a surface the
             * panel is not looking at.
             */
            servedCheck: (sessionId) => {
                try {
                    for (const entry of stores.listJournal({ limit: 120, ...(sessionId === undefined ? {} : { sessionId }) })) {
                        if (entry.kind !== 'pass' || entry.data === undefined)
                            continue;
                        const served = entry.data.served;
                        if (served === null || typeof served !== 'object')
                            continue;
                        const view = served;
                        if (view.known === false)
                            return { known: false };
                        return {
                            known: true,
                            prefixIntact: view.prefixIntact === true,
                            rewroteInPlace: view.rewroteInPlace === true,
                            previousWasFirst: view.previousWasFirst === true,
                            ...typeof view.firstChangeIndex === 'number' ? { firstChangeIndex: view.firstChangeIndex } : {},
                            ...typeof view.appended === 'number' ? { appended: view.appended } : {},
                            at: entry.at,
                        };
                    }
                    return { known: false };
                }
                catch {
                    return undefined;
                }
            },
            startedAt,
        });
        const service = telemetry;
        scope.effect(() => webServer.register({
            kind: 'prefix',
            path: '/mc-telemetry',
            handler: (req, res) => service.handle(req, res),
        }));
        journal?.info('boot', 'telemetry route attached for the browser half', {
            telemetry: '/mc-telemetry',
            routes: ['/mc-telemetry/summary', '/mc-telemetry/events'],
        });
        // ── The read-only dashboard ─────────────────────────────────────────────
        // Upstream ships a Tauri app for this (packages/dashboard, Rust half opening
        // the SQLite files directly); a DSH plugin cannot ship a window, and the
        // harness already owns a web server, so the same surface is served as HTML +
        // JSON here. No build step, no new dependency — the page is one string.
        //
        // Read-only by construction: only the store's list/get readers are called
        // and there is no mutation route. The route has no auth beyond the loopback
        // bind, so it serves counts, timestamps, kinds and identities — never
        // message content, memory content, or file contents.
        dashboard = createDashboardService({
            stores,
            ...journal === undefined ? {} : { journal },
            ...memoryWriter === undefined ? {} : { memoryWriter },
            meta: () => ({
                engine: stores.getMeta('compaction_engine'),
                memory: stores.getMeta('memory_bridge'),
                memoryWrite: stores.getMeta('memory_write'),
                toolsMode: toolMode,
            }),
            liveSessions: () => [...projects.sessionIdentity.keys()],
            // The host's live registry, for the settings card's provider/model
            // pickers. The client RPC that used to serve this directory was renamed
            // between host versions and a wrong name fails SILENTLY (empty text
            // boxes, no error), so the picker reads a route this process answers.
            ...registry === undefined ? {} : {
                llmCatalog: {
                    groupIds: () => registry.listProviders().map(provider => provider.id),
                    modelsOf: async (groupId) => (await registry.listModels(groupId)).map(model => ({
                        id: model.id,
                        name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
                    })),
                },
            },
            // Metadata-only slice of the profile lane: the dashboard route has no
            // auth beyond loopback, and candidate rows are the user's own prose.
            ...profileWriter === undefined || profileWriter.status.ok !== true ? {} : {
                // Projected field by field: `ProfileCandidateRow` carries `content`, and
                // handing the dashboard a shape it could read prose from defeats the point
                // of the narrow dep. Only these four fields cross the seam.
                directivePool: {
                    countCandidates: () => profileWriter.countCandidates(),
                    listCandidates: (limit) => profileWriter.listCandidates(limit).map(row => ({
                        id: row.id,
                        sessionId: row.sessionId,
                        ...row.compartmentStart === null ? {} : { compartmentStart: row.compartmentStart },
                        ...row.compartmentEnd === null ? {} : { compartmentEnd: row.compartmentEnd },
                        createdAt: row.createdAt,
                    })),
                },
            },
            startedAt,
        });
        const dash = dashboard;
        scope.effect(() => webServer.register({
            kind: 'prefix',
            path: '/mc-dashboard',
            handler: (req, res) => dash.handle(req, res),
        }));
        journal?.info('boot', 'read-only dashboard attached', {
            dashboard: '/mc-dashboard',
            routes: ['/', '/api/overview', '/api/sessions', '/api/projects', '/api/journal', '/api/session'],
        });
    });
    // ── Maintenance tick (the adapter's slice of MC's dreamer) ─────────────────
    const maintenance = wireMaintenance({
        ctx,
        config,
        stores,
        journal,
        llm,
        writer: memoryWriter,
        profileWriter,
        vectorBackfill: lane.vectorBackfill,
        routeHealth,
        lastSessionRoute: () => lastSessionRoute,
        lastSessionCwd: () => lastSessionCwd,
        ...lane.indexCommits === undefined ? {} : { indexCommits: lane.indexCommits },
        ...lane.promotePrimers === undefined ? {} : { promotePrimers: lane.promotePrimers },
        projects,
        disposers,
        isDisposed: () => adapterDisposed,
    });
    // The occupancy gauge the native meter shows, from the SAME source: the
    // host's `contextPressure` projection. projectedTokens is the last
    // request's prompt-side usage plus the surface's signed movement since the
    // sample — the answer for the NEXT request, not the last-request bill our
    // pass ledger carries (the two read differently and the user noticed).
    // A reading lands in the journal only when it is genuinely new (see
    // dsh/context-pressure.ts): every distinct reading used to write a row,
    // measured at ~10 rows/minute during heavy work. Telemetry serves the newest
    // row to the panel, so both gauges agree within one threshold step.
    ctx.inject(['sessionProjections'], (scope) => {
        // Structural, not host-typed on purpose: `SessionProjectionMap` is
        // merge-extensible and `contextPressure` is registered at runtime by the
        // token meter, so the host type's key union cannot name our key.
        const registry = scope.sessionProjections;
        if (journal === undefined || registry === undefined)
            return;
        const lastBySession = new Map();
        const disposeListener = registry.onChanged((session, key, value) => {
            try {
                if (key !== 'contextPressure')
                    return;
                const reading = value;
                const sid = typeof session?.id === 'string' ? session.id : '';
                if (!shouldLogContextPressure(lastBySession.get(sid), reading))
                    return;
                lastBySession.set(sid, { used: pressureUsedTokens(reading), window: reading.contextWindow ?? 0 });
                if (lastBySession.size > 64) {
                    const oldest = lastBySession.keys().next().value;
                    if (oldest !== undefined)
                        lastBySession.delete(oldest);
                }
                const used = pressureUsedTokens(reading);
                journal.info('context-pressure', `context pressure reading: ${String(used)} / ${String(reading.contextWindow ?? 0)} tok`, {
                    projectedTokens: reading.projectedTokens,
                    pressureTokens: reading.pressureTokens,
                    contextWindow: reading.contextWindow,
                }, sid === '' ? undefined : sid);
            }
            catch {
                // a failed reading must never break the host's projection drive
            }
        });
        // Register the listener's disposer on the inject scope so HMR remounts
        // detach cleanly instead of leaking duplicate projection callbacks.
        scope.effect(() => disposeListener);
    });
    // Config-drift alarm (2026-10-12): the profile's `config` block is REPLACE
    // semantics and once silently dropped three switch keys — the switches fell
    // back to defaults with no error row, found ~12h later by inference. Diff
    // this mount's effective snapshot against the previous mount's (persisted in
    // the adapter meta table) and say so LOUDLY when something went off. First
    // mount only seeds. Fail-open: a meta failure must not break the boot.
    const switches = buildSwitchSnapshot(config);
    try {
        const previousRaw = stores.getMeta(SWITCH_SNAPSHOT_META_KEY);
        if (previousRaw !== undefined) {
            const previous = JSON.parse(previousRaw);
            for (const row of diffSwitches(previous, switches)) {
                const detail = { key: row.key, before: row.before, after: row.after };
                if (row.severity === 'went-off') {
                    journal?.warn('config-drift', `switch went OFF: ${row.key} (${String(row.before)} -> ${String(row.after)})`, detail);
                }
                else {
                    journal?.info('config-drift', `switch changed: ${row.key} (${String(row.before)} -> ${String(row.after)})`, detail);
                }
            }
        }
        stores.setMeta(SWITCH_SNAPSHOT_META_KEY, JSON.stringify(switches));
    }
    catch (error) {
        journal?.warn('config-drift', `switch snapshot diff failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Settings-card diagnostic. The browser half only registers its Plugins-page
    // card when the Host's settings document serves OUR namespace (`whileServed`),
    // and that list is derived from `settings.describe()` — which silently drops an
    // entry whose schema, fiber state, or volatile fields are not all present. When
    // the card is missing there is no other way to tell "namespace absent" from
    // "browser half never loaded", so the answer is recorded once at boot.
    ctx.inject(['settings'], (settingsScope) => {
        try {
            const service = settingsScope.settings;
            const rows = service?.describe?.({ redactSecrets: true }) ?? [];
            const namespaces = rows.map(row => row.ns);
            journal?.info('boot', `settings namespaces served: ${String(namespaces.length)}`, {
                settingsCard: namespaces.includes('magic-context-dsh') ? 'available' : 'absent',
                namespaces,
            });
            // Why a namespace can be missing even though the schema is fine: the
            // settings surface reads `configEditor.entries()`, which keeps only loader
            // entries whose parent is the `include` plugin AND whose id occurs exactly
            // once. A row the profile patch declares *and* a bundle patch inserts lands
            // twice, so the pair is dropped as ambiguous — no error, no card. Count the
            // raw loader entries so the cause is visible instead of guessed.
            const loader = settingsScope.loader;
            const raw = [...(loader?.entries?.() ?? [])];
            const counts = new Map();
            for (const entry of raw) {
                const id = entry.options?.id;
                if (id !== undefined)
                    counts.set(id, (counts.get(id) ?? 0) + 1);
            }
            const underInclude = raw.filter(entry => entry.parent?.tree?.ctx?.fiber?.entry?.id === 'include');
            journal?.info('boot', `loader entries: ${String(raw.length)}, under include: ${String(underInclude.length)}`, {
                ourEntryCount: counts.get('magic-context-dsh') ?? 0,
                duplicates: [...counts.entries()].filter(([, count]) => count > 1).map(([id, count]) => `${id}x${String(count)}`).slice(0, 20),
            });
        }
        catch (error) {
            // A settings service that refuses describe must not break the mount.
            journal?.warn('boot', `settings namespace probe failed: ${errText(error)}`);
        }
    });
    journal?.info('boot', `adapter booted (tools: ${toolMode}, historian: ${liveBoolean(config.historianEnabled, true) === false ? 'off' : llm === undefined ? 'no-llm' : 'on'})`, {
        version: 'phase2',
        dbPath: stores.dbPath,
        schemaVersion: SCHEMA_VERSION,
        recoveredHistorianRuns,
        switches,
        // Set only when this mount laid the own corpus down (fresh machine)
        ...lane.corpusBootstrap === undefined ? {} : { corpusBootstrap: lane.corpusBootstrap },
        tools: { mode: toolMode, registered: config.registerTools !== false },
        engine: stores.getMeta('compaction_engine'),
        memory: stores.getMeta('memory_bridge'),
        memoryWrite: stores.getMeta('memory_write'),
        telemetry: telemetry === undefined ? 'pending (registers with webServer)' : '/mc-telemetry',
        // Resolved once for display; the tick itself resolves at decision time.
        maintenance: {
            enabled: liveBoolean(config.maintenance?.enabled, true) !== false,
            intervalMs: Math.max(60_000, liveNumber(config.maintenance?.intervalMs, 1_800_000)),
            verify: llm === undefined
                ? 'off (no llm)'
                : (() => {
                    const provider = liveString(config.maintenance?.verifyProvider, '');
                    const model = liveString(config.maintenance?.verifyModel, '');
                    if (provider.length > 0 && model.length > 0)
                        return `${provider}/${model}`;
                    // Unpinned: the tick follows the main conversation's latest route
                    // (last-seen-wins); the per-tick journal rows carry the actual route.
                    return 'follow-session';
                })(),
        },
        historian: {
            enabled: liveBoolean(config.historianEnabled, true) !== false && llm !== undefined,
            // Resolved once for display; the lanes themselves re-read at use time.
            route: historianRouteOf() === undefined
                ? 'follow-session'
                : `${historianRouteOf().provider}/${historianRouteOf().model}`,
        },
        journal: { enabled: journal !== undefined, mirror: journal?.mirrorPath, retentionDays: liveNumber(config.journal?.retentionDays, 30) },
        tagsRetentionDays: liveNumber(config.tags?.retentionDays, 30),
        // 融合 v7 的待观察翻转（boot 行可见，巡检核对配置漂移）。
        // compartmentGuardMode 已于 2026-10-16 退役，不再进 boot 行。
        forceWaitReadyMs: liveNumber(config.policy?.forceWaitReadyMs, 0),
        memoryScoringEnabled: liveBoolean(config.memory?.scoring?.enabled, true),
        policy: {
            executeThreshold: policy.executeThreshold,
            executeThresholdTokens: policy.executeThresholdTokens,
            forceThreshold: policy.forceThreshold,
            assumedContextWindow: policy.assumedContextWindow,
            ttlMs: policy.ttlMs,
            ttlRebuild: policy.ttlRebuild,
            protectedToolResults: policy.protectedToolResults,
            historianProtectedNodes: policy.historianProtectedNodes,
            historianMinNodes: policy.historianMinNodes,
            historianTimeoutMs: policy.historianTimeoutMs,
            historianMaxTokens: policy.historianMaxTokens,
            historianMaxTokensCeiling: policy.historianMaxTokensCeiling,
            historianMinBudgetTokens: policy.historianMinBudgetTokens,
            baselineTokens: policy.baselineTokens,
            memoryLimit: policy.memoryLimit,
        },
    });
    ctx.effect(() => () => {
        // Flag FIRST: a stale engine holding the old closure must see disposed
        // before it can touch any of the handles being closed below.
        adapterDisposed = true;
        for (const dispose of disposers.splice(0))
            dispose();
        telemetry?.close();
        memoryWriter?.close();
        profileWriter?.close();
        memorySearch?.close();
        memoryRecall?.close();
        stores.close();
    }, 'magic-context dsh adapter listeners and stores');
    ctx.logger.info('magic-context dsh adapter: phase-2 management loop wired');
}
// Public entry surface: only what external consumers (the POC suite and the
// loader's default export) actually import. Everything else is imported
// in-package from its owning module.
export { replaceToolResultWithPlaceholder } from "./dsh/seams.js";
export { reclaimForEmergency } from "./dsh/emergency.js";
export { openStores } from "./core/stores.js";
export { DEFAULT_POLICY } from "./core/policy.js";
export { openJournal, redactData, formatJournalLine, recoverOrphanHistorianRuns } from "./core/journal.js";
export { runManagementPass } from "./dsh/management-pass.js";
export { policyOf } from "./dsh/volatile.js";
/**
 * The runtime schema the loader (and the plugin page's settings form) reads.
 *
 * Only the fields a user may tune are declared, and only those are `.volatile()`
 * — the Host's `settings.describe` projects volatile fields exclusively, so an
 * undeclared or non-volatile field simply has no form control. schemastery
 * passes undeclared keys through untouched (verified), so `defineTool`,
 * `compactionBase`, `historian` and the rest stay exactly as configured.
 *
 * Volatility is also the mechanism behind "apply immediately": the loader
 * commits a volatile-only change into the live reference without remounting the
 * fiber, and this plugin reads those references through {@link policyOf} at
 * every decision point.
 *
 * `memory` is deliberately NOT declared here. schemastery materialises declared
 * nested objects with their defaults, so declaring it would hand every profile
 * a `memory` object even when the user configured none — and in this plugin the
 * mere presence of `memory` opens the read/write bridge on the shared store.
 * Memory stays opt-in by configuration; its thresholds are edited in the patch.
 */
export const Config = z.object({
    /**
     * Options-page master switch for the memory lane (`ctx_memory`, the injected
     * memory block, writer/promotion).
     *
     * A SCALAR on purpose: declaring the `memory` object would materialise it into
     * every profile, and its mere presence opens the shared-store bridge. A
     * boolean carries no such side effect.
     *
     * NON-volatile on purpose: the lane opens once at mount (`openMemoryLane`), so
     * the switch must remount the fiber to take effect — a volatile commit would
     * save and change nothing until a restart (the trap the compaction-engine
     * switch hit, 2026-10-10).
     *
     * Either spelling opts out; the patch-level `memory.enabled:false` still wins
     * for profiles configured before this switch existed.
     */
    memoryEnabled: z.boolean()
        .default(true)
        .description('Master switch for the memory lane. Changing it needs a restart: the lane opens its stores once at mount.'),
    /**
     * Machine domain (cross-project sharing) for the memory lane.
     *
     * A scalar for the same reason `memoryEnabled` is one: declaring the
     * `memory` object would materialise it into every profile. The hand-written
     * spelling `memory.global.machine.enabled` still wins when present, so a
     * profile edited before this switch existed keeps working.
     *
     * Volatile: the mount projection and the per-pass sync both read it through
     * a live getter, so a settings-form edit applies on the next pass.
     */
    machineDomainEnabled: z.boolean().volatile()
        .description('Share memories across projects on this machine. Applies on the next pass.'),
    /**
     * Volatile USE switch for the memory lane — the one the settings form can
     * actually save. The Host refuses writes to non-volatile fields
     * (`dsh-settings` write(): `Config field "X" is not volatile`), which is
     * why the card could not persist `memoryEnabled` at all (2026-11-12).
     *
     * `memoryEnabled` keeps its mount-time meaning (open the lane at all);
     * this one gates recall/injection per pass, so flipping it applies on the
     * next pass with no remount. See src/dsh/live-flags.ts.
     */
    memoryLive: z.boolean().default(true).volatile()
        .description('Use switch for the memory lane that the settings form can save. Off keeps the stores open but stops injecting and writing.'),
    historianEnabled: z.boolean().default(true).volatile()
        .description('Run the out-of-band historian that folds old turns into compartments. Applies on the next pass.'),
    registerCompactionEngine: z.boolean().default(false).volatile()
        .description('Let Magic Context own ctx.compaction instead of the harness engine. Off leaves compaction-basic in charge; switching needs a restart.'),
    /** One notice entry in the session stream per action-bearing pass (see session-notice.ts). */
    sessionNotices: z.boolean().default(true).volatile()
        .description('Write one notice entry into the session stream for each pass that reclaimed or promoted something.'),
    /**
     * Auto-search hint: one "you may recall something related" entry per user turn,
     * built from the user's own words (see search-hint.ts).
     */
    searchHint: z.boolean().default(true).volatile()
        .description('Add one "you may recall something related" hint per user turn, built from the user\'s own words.'),
    /**
     * Maintenance tick (the adapter's slice of MC's dreamer): TTL expiry always
     * runs when the memory writer is writable; LLM verification additionally
     * needs an explicit route because a tick has no session to inherit one from.
     */
    maintenance: z.object({
        enabled: z.boolean().default(true).volatile()
            .description('Turn this lane on.'),
        intervalMs: z.number().min(60_000).default(1_800_000).volatile()
            .description('How often the maintenance tick runs, in milliseconds (minimum 60000).'),
        /** Empty provider/model = verify off (schemastery objects cannot be optional). */
        verifyProvider: z.string().default('').volatile()
            .description('Provider used to verify memories. Empty disables LLM verification: a tick has no session to inherit a route from.'),
        verifyModel: z.string().default('').volatile()
            .description('Model used to verify memories. Both provider and model must be set to pin the route.'),
    }).description('Maintenance tick: TTL expiry plus optional LLM verification of stored memories.'),
    /**
     * Generation route: the out-of-band historian and `/compact` summaries.
     *
     * A PAIR, like the maintenance route: both halves must be non-empty to pin;
     * empty halves mean "follow the session's routed model", which is the
     * shipped default (and the right one — the digest becomes future context, so
     * the conversation's own model is usually the safe choice). Declaring the
     * block is safe: unlike `memory`, its only effect is a route override, so a
     * materialised empty object switches nothing on.
     */
    historian: z.object({
        provider: z.string().default('').volatile()
            .description("Provider for historian and /compact summaries. Leave empty to follow the session's own model."),
        model: z.string().default('').volatile()
            .description("Model for historian and /compact summaries. Leave empty to follow the session's own model."),
    }).description('Generation route for the historian and /compact summaries. Both halves empty means "follow the session\'s routed model".'),
    /**
     * Background-task tunables (the dreamer lane).
     *
     * Declaring this block is safe, unlike `memory`: every field is optional in
     * meaning, so a materialised `{}` changes nothing — `curateDryRun` still
     * resolves to the dry run, and an empty `verifyExtraRoots` still means "search
     * only the project root". Nothing here switches a subsystem on by existing.
     *
     * All volatile, and read through `resolveDreamConfig` at the START OF EACH
     * RUN. A settings commit mutates the volatile reference in place and never
     * remounts the fiber, so a value captured at mount would silently ignore the
     * edit until the next restart — which is exactly the complaint this block
     * exists to answer.
     *
     * Schedules are NOT here: they live in `dream_schedule`, per project, with a
     * run history. A cron in config would fight the table on every boot.
     */
    dream: z.object({
        /** Age at which an importance score is re-ranked (default 14 days). */
        classifyStaleAfterMs: z.number().min(3_600_000).max(31_536_000_000).default(1_209_600_000).volatile()
            .description("Age at which a memory's importance is re-ranked, in milliseconds (default 14 days)."),
        classifyBatchSize: z.number().min(1).max(200).default(16).volatile()
            .description('Memories per importance-classification call.'),
        verifyBatchSize: z.number().min(1).max(100).default(16).volatile()
            .description('Memories per verification call.'),
        /** False is the ONLY value that lets curate write; true or absent = dry run. */
        curateDryRun: z.boolean().default(true).volatile()
            .description('Dry run for curation. Only false lets curation write; true or unset changes nothing.'),
        curateSimilarityFloor: z.number().min(0).max(1).default(0.92).volatile()
            .description('Similarity at or above which two memories count as merge candidates (0-1).'),
        curateMaxPairs: z.number().min(1).max(50).default(6).volatile()
            .description('Merge pairs proposed per curation run.'),
        retrospectiveWindowMs: z.number().min(3_600_000).max(31_536_000_000).default(604_800_000).volatile()
            .description('How far back a retrospective looks, in milliseconds (default 7 days).'),
        /** Candidates per user-memory review call. Small on purpose: a large batch
         *  makes the model think until it exhausts its output budget. */
        profileReviewBatch: z.number().min(1).max(60).default(12).volatile()
            .description('Candidates per user-memory review call. Small on purpose: a large batch makes the model think until it exhausts its output budget.'),
        /**
         * Distinct sessions one promotion must rest on.
         *
         * Measured 2026-11-17: the real pool had 147 candidates from 6 sessions and
         * not one cross-session duplicate, so the old fixed 2 held back every
         * promotion, every day, forever. 1 is the single-operator default; raise it
         * only if this machine runs several independent sessions per day.
         */
        profileReviewMinSessions: z.number().min(1).max(5).default(1).volatile()
            .description('Distinct sessions a promotion must rest on. 1 suits a single operator; raise it only if this machine runs several independent sessions per day.'),
        /**
         * Extra trees `verify` may search for cited files, e.g. `C:/data/code`.
         *
         * Point these at PARENT directories of your checkouts, not at each project:
         * the list then stays stable as repositories come and go. Keep each under
         * the index's file ceiling (~20k source files) — a root that truncates makes
         * real files read as missing.
         */
        verifyExtraRoots: z.array(z.string()).default([]).volatile()
            .description('Extra directories verification may search for cited files. Point them at parent directories of your checkouts, not at each project.'),
    }).description('Background-task tunables (the dreamer lane). Every field is optional in meaning, so an empty block changes nothing.'),
    journal: z.object({
        enabled: z.boolean().default(true).volatile()
            .description('Turn this lane on.'),
        level: z.string().default('info').volatile()
            .description('Journal verbosity: debug, info, warn or error.'),
        /** min(1): a stray 0/negative would prune the whole table at open. */
        retentionDays: z.number().min(1).default(30).volatile()
            .description('Days of journal history to keep. Minimum 1: a zero would prune the whole table at open.'),
        mirror: z.boolean().default(true).volatile()
            .description('Also write journal entries into the session stream so they show up next to the conversation.'),
    }).description("The adapter's own journal: what each pass did, readable in the Magic Context panel."),
    /**
     * §N§ tag registry retention: one registry row per tagged target, pruned
     * once per mount. Rows that old belong to compacted spans and the
     * per-session counters are never touched, so tag numbers stay monotonic.
     */
    tags: z.object({
        retentionDays: z.number().min(1).default(30).volatile()
            .description('Days of journal history to keep. Minimum 1: a zero would prune the whole table at open.'),
    }).description('Retention of the §N§ tag registry behind the expand/drop pair.'),
    policy: z.object({
        /** Usage percent (0-100) at which the execute band opens. */
        executeThreshold: z.number().min(0).max(100).default(65).volatile()
            .description('Usage percentage (0-100) at which a reclaim pass becomes eligible to run.'),
        /**
         * Absolute-tokens variant of `executeThreshold` (MC
         * `execute_threshold_tokens`): > 0 overrides the percentage for the current
         * window, clamped to 90% of it. 0 = disabled.
         */
        executeThresholdTokens: z.number().min(0).default(0).volatile()
            .description('Absolute token count with the same meaning as the execute threshold. Above 0 it overrides the percentage, clamped to 90% of the window; 0 disables it.'),
        /**
         * Usage percent (0-100) at which reclaim becomes unconditional.
         *
         * A FLOOR, not a free setting. The band actually in force is
         * `max(85, executeThreshold + 2)` (upstream `escalationBands`), so a value
         * below the derivation is ignored — raise it to buy more headroom, but
         * lowering it below 85 has no effect. The status line prints the effective
         * value, not this one.
         *
         * Editable from the settings card: this field is volatile, so a change lands
         * on the next pass without a restart and without touching the profile YAML.
         * `min(0)` stays deliberate — clamping to 85 here would fail validation on
         * any existing profile still carrying a lower value and keep the plugin from
         * loading at all.
         */
        forceThreshold: z.number().min(0).max(100).default(85).volatile()
            .description('Percentage at which reclaim becomes unconditional. A floor, not a free setting: the band in force is max(85, execute threshold + 2), so a lower value here has no effect.'),
        /**
         * Window assumed for scheduling when the routed model discloses none.
         * Without it a route that publishes no window defers 'no-window' forever,
         * which silently disables the execute band.
         */
        assumedContextWindow: z.number().min(1).default(256_000).volatile()
            .description('Window assumed for scheduling when the routed model reports none. Without it a route that publishes no window never reaches the execute band.'),
        ttlMs: z.number().default(300_000).volatile()
            .description('Idle time before the baseline is treated as expired, in milliseconds.'),
        /**
         * Idle expiry rebuilds m[0] (the pre-v0.49.44 shape), not just opens the
         * band. On in DSH on purpose: the provider cache is already dead at that
         * moment, and DSH has no manual flush command — see `PressurePolicy.ttlRebuild`.
         */
        ttlRebuild: z.boolean().default(true).volatile()
            .description('On idle expiry, rebuild the baseline instead of only re-opening the band. On by default: the provider cache is already dead at that moment.'),
        protectedToolResults: z.number().default(8).volatile()
            .description('Newest tool results kept verbatim, in call order.'),
        historianProtectedNodes: z.number().default(8).volatile()
            .description('Newest conversation nodes the historian never digests.'),
        historianMinNodes: z.number().default(3).volatile()
            .description('Smallest span worth one historian run.'),
        /**
         * Hard cap on the tokens one historian run may digest (0 = uncapped).
         *
         * Leave at 0 unless the route is slow: a backlog then decides the run size,
         * and bigger runs time out proportionally more often. A cap turns one
         * oversized run into several ordinary ones, which is what a slow local model
         * needs. Volatile — a change lands on the next pass.
         */
        historianMaxSpanTokens: z.number().min(0).default(0).volatile()
            .description('Token cap for a single historian run (0 = uncapped). Leave at 0 unless the route is slow: a backlog then decides the run size.'),
        /**
         * Tool results at or under this many BYTES, within the newest 20 tool calls,
         * are left alone: a few hundred bytes of reclaim is not worth losing a
         * step's actual output. 0 disables the protection.
         */
        dropSmallResultFloor: z.number().min(0).default(1_024).volatile()
            .description('Tool results at or under this many bytes, within the newest 20 calls, are left alone. 0 disables the protection.'),
        /** Wall-clock budget for one historian run; a spent budget journals `failed`.
         *  120s: large backlogs (600+ pending nodes) measured ~60s+ per digest. */
        historianTimeoutMs: z.number().default(120_000).volatile()
            .description('Wall-clock budget for one historian run, in milliseconds. A spent budget is journalled as failed.'),
        /** Generation cap for the historian; the historian raises anything below 8192. */
        historianMaxTokens: z.number().default(8_192).volatile()
            .description('Generation cap for the historian. Anything below 8192 is raised to 8192.'),
        /** Ceiling the historian may escalate to after a token-cap truncation (retry doubling). */
        historianMaxTokensCeiling: z.number().default(32_768).volatile()
            .description('Ceiling the historian may escalate to after a token-cap truncation.'),
        /**
         * Window the historian assumes when the routed model discloses none, used
         * only for its trigger-budget math (how many tokens one run should target).
         *
         * Distinct from `assumedContextWindow`, which sizes the PRESSURE
         * denominator: the historian may reasonably run on a smaller assumed window
         * than the pass does. It existed in `DEFAULT_POLICY` without a schema entry,
         * so it could not be set from the options page at all and a profile value
         * was silently ignored — the one field in this block that was YAML-only.
         */
        historianAssumedWindow: z.number().min(1).default(128_000).volatile()
            .description('Window the historian assumes for its trigger-budget math when the routed model reports none. Distinct from the pressure denominator.'),
        historianMinBudgetTokens: z.number().default(5_000).volatile()
            .description('Smallest digest budget the historian will target.'),
        baselineTokens: z.number().default(24_000).volatile()
            .description('Token budget for the m[0] baseline block.'),
        memoryBudgetTokens: z.number().default(8_000).volatile()
            .description('Token budget for the injected memory block.'),
        memoryLimit: z.number().min(0).default(0).volatile()
            .description('Optional hard row cap for the injected memory block (0 = budget-only, matching upstream).'),
        muralCueLimit: z.number().min(0).default(363).volatile()
            .description('Cue lines the <mural> overflow index may carry (upstream canvas cap: 3 columns x 121 rows = 363).'),
        muralBudgetTokens: z.number().min(0).default(6_000).volatile()
            .description('Token budget for the <mural> block, independent of the project-memory budget.'),
        /**
         * Overflow-path wait on an in-flight historian before the drop lane
         * (0 = never wait — the shipped default; flip after observation).
         */
        forceWaitReadyMs: z.number().min(0).default(0).volatile()
            .description('How long the overflow path waits for an in-flight historian before dropping, in milliseconds. 0 never waits.'),
    }).description('Pressure policy: when a reclaim pass runs, how much it protects, and what the historian may spend.'),
});
/**
 * The plugin as a loadable object. This is what every loading mode mounts:
 * the profile loader takes a package's default export, and in-tree glue and
 * tests pass it to `ctx.plugin` directly — one source of truth for the
 * required services (`inject`), the apply entry, and the runtime `Config`.
 *
 * `Config` MUST live on the default export: the loader's `unwrapExports` picks
 * the default object and reads `Config` from it, so a named `export const
 * Config` alone is silently ignored and the configuration never parses
 * (measured on cordis 4.0.4).
 */
export default { name, inject, apply, Config };
