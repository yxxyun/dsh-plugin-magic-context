/**
 * Bind `ctx.tools` to the loop's narrow seam.
 *
 * The loop (`core/tool-loop.ts`) knows two things: schemas in, outcomes out. This
 * module is the only place that speaks the host's vocabulary, so a test can drive
 * the loop without a Context and a task can drive it without knowing
 * `ToolBatchInput`.
 *
 * ## Why a whitelist, and why read-only
 *
 * A dream task runs outside any turn, late at night, with nobody watching. It is
 * allowed to LOOK at the repository in order to judge a memory's claim; it is not
 * allowed to edit, delete, run commands, or reach the network. Exposing whatever
 * happens to be registered would give a background tick the same surface as an
 * interactive turn, which is the opposite of the containment this adapter's
 * write paths are built around.
 *
 * The list is therefore names, not capabilities: a tool whose name is absent is
 * invisible to the model (it never appears in `schemas()`) and unreachable even
 * if the model asks for it by name.
 */
/**
 * Read-only tools a maintenance task may use, by capability.
 *
 * A bare name list was wrong, and it cost six restarts to see. Measured
 * 2026-11-29: `dream tools: global view has 21 definition(s), 0 usable []` — the
 * global view held no `read`, `grep` or `glob`, so `schemas()` returned nothing and
 * `runToolLoop` omitted `tools` from the request entirely. The model was never
 * offered a tool; that is why every run answered in prose, and why three genuine
 * fixes to the chunk shapes changed nothing.
 *
 * The cause is `dsh-ops`: its `hide-official` row republishes the host's
 * filesystem tools behind a prefix and denies the originals
 * (`RAW_OFFICIAL_REPLACEMENTS` maps `read` to `inspect_local_file`, and
 * `publicToolName` prepends `ops_`). The tools are present under other names.
 *
 * Both families are listed, OEM first: a host without the OPS bundle resolves the
 * original names exactly as before, and this host resolves the republished ones.
 */
export const READ_ONLY_TOOL_NAMES = [
    'read',
    'grep',
    'glob',
    // The `dsh-ops` republished equivalents, same order.
    'ops_inspect_local_file',
    'ops_grep',
    'ops_glob',
];
/**
 * One entry per required ability; each is satisfiable by any of its names.
 *
 * Kept separate from the flat list because "the host offers grep" and "the host
 * offers grep under an unexpected name" are different answers, and a lane that
 * reports the first when it means the second is how this went unnoticed.
 */
export const READ_CAPABILITIES = [
    { capability: 'read', names: ['read', 'ops_inspect_local_file'] },
    { capability: 'grep', names: ['grep', 'ops_grep'] },
    { capability: 'glob', names: ['glob', 'ops_glob'] },
];
/**
 * A tool call's arguments as the host hands them over: a JSON string.
 *
 * Malformed JSON becomes `{}` rather than throwing: a tool that needs arguments will say
 * so itself, and a parse error here would be reported as an adapter failure.
 */
function parseArguments(raw) {
    try {
        const parsed = JSON.parse(raw);
        return parsed;
    }
    catch {
        return {};
    }
}
/**
 * One outcome's text.
 *
 * Host results have three shapes in the wild — a `text` field, a `content` block
 * array, or an `error` object — and a loop that reads only one of them gives the
 * model an empty string for the other two, which looks like "the file is empty"
 * rather than "this adapter did not understand the result".
 */
function textOf(outer) {
    // Unwrap the host's envelope first; everything below reads the flat shape.
    const result = outer.result ?? outer;
    if (typeof result.text === 'string')
        return result.text;
    const content = result.content;
    if (typeof content === 'string')
        return content;
    if (Array.isArray(content)) {
        const parts = [];
        for (const block of content) {
            if (typeof block === 'string')
                parts.push(block);
            else if (typeof block === 'object' && block !== null) {
                const text = block.text;
                if (typeof text === 'string')
                    parts.push(text);
            }
        }
        if (parts.length > 0)
            return parts.join('\n');
    }
    if (result.error !== undefined) {
        return typeof result.error === 'string' ? result.error : JSON.stringify(result.error);
    }
    return '';
}
/**
 * Build the loop's tool seam from the host service.
 *
 * `signal` is threaded through rather than created here: the caller owns the
 * deadline, and a loop that invents its own abort controller keeps running after
 * the tick that started it has given up.
 */
export function hostToolsAsLoopTools(host, allowed = READ_ONLY_TOOL_NAMES, 
/**
 * Observation hook: what the global view held, and what survived the allowlist.
 *
 * Injected rather than logged here so this module stays free of the journal, and
 * so a test can assert the two lists without a logger.
 */
/**
 * The viewing scope to ask about. Called on every `schemas()` so a scope that
 * appears later (the first turn opens an agent) is picked up without a remount.
 *
 * Returning `undefined` means "use the global view", which is what a host with no
 * live agent can offer — and the report then says so explicitly.
 */
resolveScope, onSchemas, 
/**
 * Observation hook for one executed batch.
 *
 * Reports how many call ids the host echoed, so a host that answers positionally
 * instead of by id is visible in the journal rather than inferred from the character
 * count of `tool 'x' returned no result`.
 */
onExecute) {
    const allow = new Set(allowed);
    // The names worth probing: exactly the ones the allowlist wants, whether or not
    // they showed up in the global view. A name that `get()` resolves but
    // `definitions()` omits is registered under a scope this caller cannot see.
    const probeNames = [...allow];
    return {
        schemas() {
            const scope = resolveScope?.();
            const all = host.definitions(scope);
            const kept = all
                .filter(definition => allow.has(definition.name))
                .map(definition => ({
                name: definition.name,
                description: definition.description,
                parameters: definition.parameters,
            }));
            // Report the names, not just the count.
            //
            // `ctx.tools.definitions()` takes an OPTIONAL scope: "the viewing scope (the
            // agent); omitted = the global view" (`dsh-tools/lib/index.js:454`). A dream
            // task has no agent, so it asks the global view — and if the filesystem tools
            // are registered under some agent's scope instead of the root, the global
            // view is empty and `schemas()` returns nothing.
            //
            // Measured 2026-11-29: the tool lane produced 92 `text-delta` events and zero
            // `tool-call-delta`, which is exactly what a request sent WITHOUT tools looks
            // like. `tools` is omitted entirely when `schemas.length === 0`, so the model
            // was never offered them and there was nothing to call. Ten runs of shape
            // debugging had assumed the opposite.
            onSchemas?.({
                // Named so a reader can tell "the agent was not found" from "the agent's
                // view is empty" without guessing which of the two failed.
                scope: scope === undefined
                    ? 'none'
                    : String(scope.id ?? typeof scope),
                available: all.map(definition => definition.name),
                kept: kept.map(definition => definition.name),
                // Absent `get` means the probe says nothing at all — reporting every name as
                // "absent" would be a fabricated answer to a question that was never asked.
                probe: host.get === undefined
                    ? []
                    : probeNames.map(name => `${name}=${host.get?.(name, scope) === undefined ? 'absent' : 'present'}`),
            });
            return kept;
        },
        async execute(calls, signal, context) {
            // A name outside the allowlist is refused HERE, not silently sent: the
            // model may name anything it has seen in a prompt, and a refusal it can
            // read is better than a call that never comes back.
            const permitted = calls.filter(call => allow.has(call.name));
            const refused = calls
                .filter(call => !allow.has(call.name))
                .map(call => ({
                id: call.id,
                name: call.name,
                text: `tool '${call.name}' is not available to maintenance tasks`,
                isError: true,
            }));
            if (permitted.length === 0)
                return refused;
            // No `agent`, and deliberately no `log`.
            //
            // Surface writes in the host are gated on `input.log`, not on `agent`:
            // `dsh-tools/lib/pipeline.js:186` starts with `if (this.input.log === void 0) return
            // void 0` before `agent.session.append('tool/call', …)`, and `:196` guards
            // `'tool/result'` the same way. Omitting `log` is therefore what makes "a dream tick
            // does not pollute the session surface" a structural fact rather than a promise —
            // passing `agent` alone would still append nothing.
            // The SAME scope the schemas came from, AND a resolved tool set.
            //
            // Two separate omissions each produced `Error: unknown tool "…"`:
            //   - no `agent`   → `selectExecutor` falls back to the root scope, where the
            //                    agent-layer filesystem tools are not registered;
            //   - no `toolSet` → `executable()` drops every `when`-gated registration, while
            //                    `definitions()` ignores `when` and happily reports the tool.
            // The host's own loop always resolves a set per step and disposes it afterwards.
            const dispatchAgent = resolveScope?.();
            let toolSet;
            /** Why the step's set could not be built, when it could not. */
            let resolveError;
            if (host.resolve !== undefined && dispatchAgent !== undefined) {
                try {
                    // `modelSelection` is not optional in practice: `web_search`'s `when` reads
                    // `modelSelection.provider`, and the host fails the entire set when one
                    // condition throws. Passing the step's real route keeps that tool evaluable
                    // instead of silently disarming every other tool in the lane.
                    toolSet = await host.resolve({
                        agent: dispatchAgent,
                        signal,
                        ...context === undefined ? {} : {
                            modelSelection: { provider: context.provider, model: context.model },
                        },
                    });
                    const viewable = toolSet;
                    if (typeof viewable.view !== 'function')
                        toolSet = undefined;
                }
                catch (error) {
                    // A scope that cannot resolve is not a reason to drop the batch: the calls fall
                    // back to whatever the root executor can see, and the outcome says so.
                    //
                    // The REASON travels with it. Swallowing it cost a whole restart cycle on
                    // 2026-11-30 00:02: the journal said `received: []` and nothing else, which is
                    // indistinguishable from "the host has no tools" and "the set failed to build".
                    toolSet = undefined;
                    resolveError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
                    // Carried on THIS report, not only on the mismatch branch: a failed resolve
                    // never reaches that branch, and the first attempt at this diagnostic recorded
                    // the reason into a variable the emitter did not read.
                    onExecute?.({
                        sent: permitted.map(call => call.id), received: [], unmatched: 0, resolveError,
                    });
                }
            }
            try {
                const batch = await host.execute({
                    calls: permitted.map(call => ({
                        type: 'tool-call',
                        id: call.id,
                        name: call.name,
                        arguments: call.arguments,
                    })),
                    signal,
                    ...dispatchAgent === undefined ? {} : { agent: dispatchAgent },
                    ...toolSet === undefined ? {} : { toolSet },
                });
                const byId = new Map();
                for (const result of batch.results ?? []) {
                    const key = typeof result.id === 'string' ? result.id : result.callId;
                    if (typeof key === 'string' && key.length > 0)
                        byId.set(key, result);
                }
                // The host does not always echo the id we sent, and when it does not, EVERY call
                // reads as unanswered.
                //
                // Measured 2026-11-29 20:30: both tool calls in a verify run came back
                // `isError: true` with exactly 30 and 34 characters — which is the length of
                // `tool 'read' returned no result` and `tool 'glob' returned no result`. The tools
                // had executed; this map simply had no entry for them, and the model was told its
                // calls failed. It then answered nothing, and the lane fell back to pasted
                // evidence, which is why tool mode looked like it "produced nothing".
                //
                // Position is the fallback because the host answers in call order: the results
                // array is built from the calls array. Used only when the counts agree, so a
                // dropped result cannot shift every subsequent answer onto the wrong call.
                const positional = (batch.results ?? []).length === permitted.length ? batch.results ?? [] : [];
                // Say so when the ids do not line up. A silent positional match would hide a host
                // contract change, and the next person would have to rediscover it from character
                // counts — which is exactly how this one was found.
                // Is the definition VISIBLE from here, and did the executor still refuse it?
                //
                // `definitions`/`get` read `view(scope).visible`; `execute` goes through
                // `executable(name, scope, toolSet)` and then the executor's own selection. Logging
                // both answers separates "the tool is not in this scope" from "the tool is here and
                // the dispatch path lost it" — the two look identical in `unknown tool "x"`.
                const visibleNames = permitted.map(call => {
                    try {
                        return host.get?.(call.name, dispatchAgent) === undefined ? 'absent' : 'present';
                    }
                    catch {
                        return 'probe-failed';
                    }
                });
                const unmatched = permitted.filter(call => !byId.has(call.id)).length;
                // Emitted for EVERY batch, not only a failing one.
                //
                // Gating this on `unmatched > 0` hid the two facts that mattered: that the agent
                // resolved, and that the host could see the definitions. Both are cheap to record
                // and both decide whether "unknown tool" means a scope problem or a dispatch
                // problem — the question that cost four reload cycles.
                onExecute?.({
                    sent: permitted.map(call => call.id),
                    received: (batch.results ?? []).map(result => String(result.id ?? result.callId ?? '')),
                    unmatched,
                    ...resolveError === undefined ? {} : { resolveError },
                    visible: visibleNames,
                    hasAgent: dispatchAgent !== undefined,
                    hasToolSet: toolSet !== undefined,
                });
                const answered = permitted.map((call, index) => {
                    const result = byId.get(call.id) ?? positional[index];
                    if (result === undefined) {
                        return { id: call.id, name: call.name, text: `tool '${call.name}' returned no result`, isError: true };
                    }
                    // `isError` and `error` live inside the envelope the host pushes
                    // (`pipeline.js:218`), so the top-level check missed both and a failed tool read
                    // as a successful one with empty text.
                    const payload = result.result ?? result;
                    return {
                        id: call.id,
                        name: call.name,
                        text: textOf(result),
                        ...payload.isError === true || payload.error !== undefined ? { isError: true } : {},
                    };
                });
                // When the host says "unknown tool" but the definition IS visible from this
                // scope, the dispatch path is the problem, not the tool.
                //
                // Measured 2026-11-30 00:49: `get(name, agent)` answered `present` for both calls
                // while `execute` answered `Error: unknown tool "ops_glob"` twice. `ToolsService`
                // delegates to the selected EXECUTOR, and a PTC-style executor routes lookups
                // through its own `source.get` rather than `tools.executable` — so a lane that
                // resolved no step set can see a tool and still not dispatch it.
                //
                // The definition's own `execute` is the same code the pipeline would run; the
                // read-only allowlist above is what decides whether anything runs at all, and it
                // is enforced before this point.
                const rescued = await Promise.all(answered.map(async (outcome, index) => {
                    if (outcome.isError !== true || !outcome.text.includes('unknown tool'))
                        return outcome;
                    const call = permitted[index];
                    if (call === undefined)
                        return outcome;
                    const definition = host.get?.(call.name, dispatchAgent);
                    if (definition?.execute === undefined)
                        return outcome;
                    try {
                        const raw = await definition.execute(parseArguments(call.arguments), {
                            callId: call.id,
                            name: call.name,
                            arguments: parseArguments(call.arguments),
                            ...dispatchAgent === undefined ? {} : { agent: dispatchAgent },
                            ...toolSet === undefined ? {} : { toolSet },
                            signal,
                        });
                        const text = textOf(raw);
                        const failed = raw?.isError === true;
                        return { id: call.id, name: call.name, text, ...failed ? { isError: true } : {} };
                    }
                    catch (error) {
                        return {
                            id: call.id,
                            name: call.name,
                            text: error instanceof Error ? error.message : String(error),
                            isError: true,
                        };
                    }
                }));
                return [...rescued, ...refused];
            }
            finally {
                // The set is per step and must be released: a maintenance tick that leaked one
                // would pin admitted registrations for the life of the process.
                toolSet?.dispose();
            }
        },
    };
}
