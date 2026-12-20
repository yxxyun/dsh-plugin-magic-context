/**
 * The expanded MC panel must portal out of the composer dock.
 *
 * DSH's `.composerSeat` — the box that wraps the composer and the
 * `conversation.composer.dock` row where this plugin renders its pill — carries
 * `will-change: transform` in the active chat phase (installed
 * `ConversationRoot.module.css`: "makes the seat the containing block for
 * fixed-position descendants, so every fixed overlay inside the composer
 * (tooltips, menus, panels) must portal to the document body").
 *
 * The MC panel is `position: fixed` with offsets measured against the viewport
 * (`anchorAbove`). Left inside the seat, those offsets are reinterpreted
 * against the seat's box. With the right sidebar closed the seat happens to end
 * at the viewport's right edge, so the panel lands above the pill by accident;
 * opening the right sidebar narrows the conversation column, the same `right`
 * value pushes the panel sideways, and the column clips it — the operator sees
 * only the right slice of the panel (the green "26%" header) at the column's
 * left edge.
 *
 * The official stat pills portal their dialogs with `createPortal(node,
 * document.body)` for the same reason (`ui-chat` StatsPills.tsx). This spec
 * drives the real component with a minimal hook harness: click the pill,
 * re-render, and assert the panel goes through `createPortal` to
 * `document.body`; it also pins the inline fallback when react-dom is absent.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const CLIENT = fileURLToPath(new URL('../src/client/index.js', import.meta.url))
const source = readFileSync(CLIENT, 'utf8')

interface PluginDefinition {
  factory?: (require: (name: string) => unknown) => Record<string, unknown>
}

interface VNode {
  type: unknown
  props: Record<string, unknown>
  children: unknown[]
}

interface PortalCall {
  node: VNode
  container: unknown
}

/** A tiny hooks engine: enough to render one function component twice. */
function makeHookEngine() {
  const cells: unknown[] = []
  let index = 0
  const React = {
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): VNode {
      return { type, props: props ?? {}, children }
    },
    useState(initial: unknown): [unknown, (value: unknown) => void] {
      const cell = index++
      if (!(cell in cells)) cells[cell] = initial
      const set = (value: unknown): void => {
        cells[cell] = typeof value === 'function' ? (value as (previous: unknown) => unknown)(cells[cell]) : value
      }
      return [cells[cell], set]
    },
    useRef(initial: unknown): { current: unknown } {
      const cell = index++
      if (!(cell in cells)) cells[cell] = { current: initial }
      return cells[cell] as { current: unknown }
    },
    useEffect(): void {
      index += 1
    },
  }
  return {
    React,
    reset() { index = 0 },
  }
}

/** Walk a VNode tree depth-first (arrays, portals and fragments included). */
function walk(node: unknown, visit: (node: VNode) => void): void {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  const candidate = node as VNode
  visit(candidate)
  for (const child of candidate.children ?? []) walk(child, visit)
}

function surfaceNodes(tree: unknown): VNode[] {
  const found: VNode[] = []
  walk(tree, (node) => {
    if (node.props !== undefined && node.props['data-mc-surface'] === '1') found.push(node)
  })
  return found
}

function findPillButton(tree: unknown): VNode {
  let button: VNode | undefined
  walk(tree, (node) => {
    if (node.type === 'button' && node.props !== undefined && node.props['data-mc-surface'] === '1') {
      if (node.props.onClick !== undefined) button = node
    }
  })
  if (button === undefined) throw new Error('the dock pill button was not rendered')
  return button
}

/**
 * Load the client factory with the given react-dom, run `apply`, and return
 * the component registered at `conversation.composer.dock` plus its hook
 * engine. `withPortal: false` simulates a shell whose module table has no
 * react-dom.
 */
function mountDock(withPortal: boolean): {
  component: (props: unknown) => unknown
  render: (props: unknown) => unknown
  portalCalls: PortalCall[]
  documentRef: { body: unknown }
} {
  const portalCalls: PortalCall[] = []
  const documentRef = { body: { tagName: 'BODY' } as unknown }
  const harness = globalThis as unknown as { document?: unknown }
  harness.document = documentRef

  const engine = makeHookEngine()
  const ReactDOM = withPortal
    ? {
      createPortal(node: VNode, container: unknown) {
        portalCalls.push({ node, container })
        return { __portal: true, node, container }
      },
    }
    : undefined

  let definition: PluginDefinition | null = null
  const windowStub = { __ModuleLoader__: { load: (def: unknown) => { definition = def as PluginDefinition } } }
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function('window', source)(windowStub)
  const factory = definition?.factory
  if (typeof factory !== 'function') throw new Error('client bundle did not register a module')

  let component: ((props: unknown) => unknown) | undefined
  const cleanups: Array<() => void> = []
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
  const fork = { remote: undefined, configForms, on: () => () => {}, effect: (fn: () => void) => { fn() } }
  const ctx = {
    effect: (fn: () => unknown) => {
      const off = fn()
      if (typeof off === 'function') cleanups.push(off as () => void)
      return () => {}
    },
    slots: {
      inject: (_name: string, callback: () => unknown) => {
        const off = callback()
        return () => { if (typeof off === 'function') (off as () => void)() }
      },
      register: (options: { name: string }, registered: (props: unknown) => unknown) => {
        if (options.name === 'conversation.composer.dock') component = registered
        return () => {}
      },
      entries: () => [],
    },
    inject: (_names: string[], callback: (forked: unknown) => void) => { callback(fork) },
    locale: { bind: () => (key: string) => key, register: () => () => {}, t: (key: string) => key },
    configForms,
    remote: undefined,
    on: () => () => {},
  }

  const plugin = factory((name: string) => {
    if (name === 'react') return engine.React
    if (name === 'react-dom') {
      if (ReactDOM === undefined) throw new Error('react-dom not in module table')
      return ReactDOM
    }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return {}
    throw new Error('unexpected require: ' + name)
  }) as { apply: (context: unknown) => void }
  try {
    plugin.apply(ctx)
  } finally {
    // `apply` arms an overlay-fallback timer; run its cleanups so the test
    // process is not kept alive by it.
    for (const cleanup of cleanups) cleanup()
  }
  if (component === undefined) throw new Error('no component registered at conversation.composer.dock')

  return {
    component,
    render(props: unknown) {
      engine.reset()
      return component!(props)
    },
    portalCalls,
    documentRef,
  }
}

describe('the expanded MC panel portals out of the composer dock', () => {
  it('wraps the open panel with createPortal(panel, document.body)', () => {
    const harness = mountDock(true)
    const props = { sessionId: 's', t: (key: string) => key }
    try {
      const closed = harness.render(props)
      expect(harness.portalCalls).toHaveLength(0)
      // Closed: only the pill carries data-mc-surface.
      expect(surfaceNodes(closed)).toHaveLength(1)

      const pill = findPillButton(closed)
      ;(pill.props.onClick as () => void)()
      const opened = harness.render(props)

      expect(harness.portalCalls).toHaveLength(1)
      expect(harness.portalCalls[0]?.container).toBe(harness.documentRef.body)
      const panel = harness.portalCalls[0]?.node
      expect(panel?.props['data-mc-surface']).toBe('1')
      expect((panel?.props.style as Record<string, unknown>).width).toBe(352)

      // The returned tree hosts the portal marker, not the raw panel node.
      const portals: unknown[] = []
      walk(opened, (node) => {
        if ((node as { __portal?: boolean }).__portal === true) portals.push(node)
      })
      expect(portals).toHaveLength(1)
      expect(surfaceNodes(opened)).toHaveLength(1)
    } finally {
      delete (globalThis as unknown as { document?: unknown }).document
    }
  })

  it('falls back to the inline panel when react-dom is absent', () => {
    const harness = mountDock(false)
    const props = { sessionId: 's', t: (key: string) => key }
    try {
      const closed = harness.render(props)
      ;(findPillButton(closed).props.onClick as () => void)()
      const opened = harness.render(props)

      expect(harness.portalCalls).toHaveLength(0)
      const surfaces = surfaceNodes(opened)
      // Pill + inline panel.
      expect(surfaces).toHaveLength(2)
      expect(surfaces.some(node => (node.props.style as Record<string, unknown>).width === 352)).toBe(true)
    } finally {
      delete (globalThis as unknown as { document?: unknown }).document
    }
  })

  it('pins both return branches to the portaled panel', () => {
    expect(source.split('[panelOut, pill]').length - 1).toBe(2)
    expect(source).toContain('createPortal(panel, document.body)')
  })
})
