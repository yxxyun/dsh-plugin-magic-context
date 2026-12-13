/**
 * The client's registration invariant: the settings page always exists.
 *
 * Why this file exists: wiring the model catalog "before" the slots looked
 * harmless and shipped — the catalog read ran inside `apply`, an RPC that
 * throws on a shell without it took `apply` down with it, and because the pill
 * registers earlier it survived while `settings.section` never registered.
 * The operator sees "Magic Context vanished from Settings" with no error
 * anywhere: the failure mode is an absence, so nothing reports it.
 *
 * The invariant pinned here is narrow on purpose: whatever `remote` looks like
 * — the 0.3 `models.catalog`, the pre-0.3 `session.modelCatalog`, a callable
 * that throws, an empty object, nothing at all — `apply` must still register
 * the settings section, the bundle config and the pill. Optional capabilities
 * may fail; the page may not disappear.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const CLIENT = fileURLToPath(new URL('../src/client/index.js', import.meta.url))

interface PluginDefinition {
  name?: string
  factory?: (require: (name: string) => unknown) => Record<string, unknown>
}

let definition: PluginDefinition | null = null
const windowStub = { __ModuleLoader__: { load: (def: unknown) => { definition = def as PluginDefinition } } }
// eslint-disable-next-line @typescript-eslint/no-implied-eval
new Function('window', readFileSync(CLIENT, 'utf8'))(windowStub)
const factory = definition?.factory
if (typeof factory !== 'function') throw new Error('client bundle did not register a module')

const stubReact = {
  createElement: () => null,
  useState: (initial: unknown) => [initial, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
}

/** Run `apply` against a context whose only variable is the `remote` service. */
function applyWith(remote: unknown): { registered: string[]; threw?: string } {
  const registered: string[] = []
  const scopeForm = {
    subscribe: () => () => {},
    getSnapshot: () => ({ value: {}, status: 'ready', revision: 0 }),
    set: () => {},
    save: () => {},
  }
  const configForms = {
    get: () => scopeForm,
    whileServed: (_namespaces: string[], callback: () => void) => {
      callback()
      return () => {}
    },
  }
  // `ctx.inject(names, cb)` hands the callback a fork that carries what the
  // caller asked for; `configForms` is the one both sides read.
  const fork = { remote, configForms, on: () => () => {}, effect: (fn: () => void) => { fn() } }
  const ctx = {
    effect: (fn: () => void) => { fn(); return () => {} },
    slots: {
      inject: (_name: string, callback: () => void) => { callback(); return () => {} },
      register: (options: { name: string; id?: string; key?: string }) => {
        registered.push(options.name + ':' + (options.id ?? options.key ?? ''))
        return () => {}
      },
      entries: () => [],
    },
    inject: (_names: string[], callback: (forked: unknown) => void) => { callback(fork) },
    locale: { bind: () => (key: string) => key, register: () => () => {}, t: (key: string) => key },
    configForms,
    remote,
    on: () => () => {},
  }
  const plugin = factory!((name: string) => {
    if (name === 'react') return stubReact
    return { jsx: stubReact.createElement, jsxs: stubReact.createElement }
  }) as { apply: (context: unknown) => void }
  try {
    plugin.apply(ctx)
    return { registered }
  } catch (error) {
    return { registered, threw: error instanceof Error ? error.message : String(error) }
  }
}

const SHAPES: Array<[string, unknown]> = [
  ['0.3 models.catalog', { $on: () => () => {}, on: () => () => {}, models: { catalog: async () => ({ ok: true, value: { groups: [] } }) } }],
  ['catalog that throws', { $on: () => () => {}, on: () => () => {}, models: { catalog: () => { throw new Error('RPC not mounted') } } }],
  ['pre-0.3 session.modelCatalog', { $on: () => () => {}, on: () => () => {}, session: { modelCatalog: async () => ({ ok: true, value: { groups: [] } }) } }],
  ['empty remote', {}],
  ['no remote at all', undefined],
]

describe('client registration — the settings page cannot disappear', () => {
  it.each(SHAPES)('registers the settings section with %s', (_label, remote) => {
    const { registered, threw } = applyWith(remote)
    expect(threw).toBeUndefined()
    expect(registered).toContain('settings.section:magic-context-dsh')
    // The pill registering is not enough: it is exactly the slot that survived
    // while the page vanished, so both must be present in the same run.
    expect(registered.some(entry => entry.startsWith('conversation.composer.dock'))).toBe(true)
    expect(registered).toContain('plugins.bundle.config:dsh-plugin-magic-context')
  })
})
