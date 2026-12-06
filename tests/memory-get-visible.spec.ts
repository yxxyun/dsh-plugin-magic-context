/**
 * `get` must read back every id this session was shown.
 *
 * Upstream documents `get` as "fetch by id (ids: 1–20), readable in every status", and its
 * visibility SQL states the pair explicitly
 * (`workspace_union_memory_visibility_filter_for_column`):
 *
 *   "Own rows keep the get-action's broad visibility. Foreign rows must satisfy the
 *    complete canonical predicate even when the caller requests a specific id."
 *
 * Before this test the adapter answered `No memory N in this project` for any row from a
 * domain peer — while `<project-memory>`, the mural and `ctx_search` were all handing that
 * same session those same ids.
 */
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openMemoryBridge } from '../src/core/memory-bridge.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { defineCtxMemoryTool } from '../src/dsh/tool-bridge.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { makeMemoryDb } from './helpers/memory-db'

const dirs: string[] = []
const quiet = { info: () => {}, warn: () => {} }

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }) } catch { /* temp sweep */ }
  }
})

const SELF = 'git:self'
const PEER = 'git:peer'

function build(): string {
  // The shared fixture carries MC's real DDL and `meta.schema_version`, which the bridge
  // probes: a hand-rolled table answers `unavailable` and every read returns undefined.
  const { path, dir } = makeMemoryDb({ prefix: 'mc-get-visible-', schemaVersion: 94 })
  dirs.push(dir)
  const db = new DatabaseSync(path)
  const insert = db.prepare(
    `INSERT INTO memories(project_path, category, content, normalized_hash, importance, scope,
                          shareable, status, expires_at, first_seen_at, created_at, updated_at, last_seen_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 1000, 1000, 1000, 1000)`,
  )
  // 1 own active · 2 own archived · 3 peer shareable CONSTRAINTS ·
  // 4 peer private · 5 peer category outside the allowlist · 6 peer archived ·
  // 7 peer expired
  insert.run(SELF, 'CONSTRAINTS', 'own active rule', 'h1', 60, 'project', 0, 'active', null)
  insert.run(SELF, 'CONSTRAINTS', 'own archived rule', 'h2', 60, 'project', 0, 'archived', null)
  insert.run(PEER, 'CONSTRAINTS', 'peer shared rule', 'h3', 60, 'project', 1, 'active', null)
  insert.run(PEER, 'CONSTRAINTS', 'peer private rule', 'h4', 60, 'project', 0, 'active', null)
  insert.run(PEER, 'NAMING', 'peer naming rule', 'h5', 60, 'project', 1, 'active', null)
  insert.run(PEER, 'CONSTRAINTS', 'peer archived rule', 'h6', 60, 'project', 1, 'archived', null)
  insert.run(PEER, 'CONSTRAINTS', 'peer expired rule', 'h7', 60, 'project', 1, 'active', 500)
  db.close()
  return path
}

function bridgeFor(path: string) {
  return openMemoryBridge({
    dbPath: path,
    logger: quiet,
    domainResolver: (identity: string) => identity === SELF || identity === PEER
      ? [{ identity: 'dir:global:machine', members: [SELF, PEER], shareCategories: ['CONSTRAINTS'], kind: 'machine' }]
      : undefined,
  })
}

describe('memory bridge: get by id visibility', () => {
  it('reads an own row in every status', () => {
    const bridge = bridgeFor(build())
    try {
      expect(bridge.getVisibleMemory(SELF, 1)?.content).toBe('own active rule')
      // Upstream: "readable in every status" — an archived row keeps its id addressable.
      expect(bridge.getVisibleMemory(SELF, 2)?.content).toBe('own archived rule')
    } finally { bridge.close() }
  })

  it('reads a peer row that satisfies the canonical predicate', () => {
    const bridge = bridgeFor(build())
    try {
      const row = bridge.getVisibleMemory(SELF, 3)
      expect(row?.content).toBe('peer shared rule')
      // The answer must say whose row it is: the caller is reading across projects.
      expect(row?.projectPath).toBe(PEER)
    } finally { bridge.close() }
  })

  it('refuses every peer row that fails one clause of the predicate', () => {
    const bridge = bridgeFor(build())
    try {
      expect(bridge.getVisibleMemory(SELF, 4)).toBeUndefined()  // shareable = 0
      expect(bridge.getVisibleMemory(SELF, 5)).toBeUndefined()  // category outside the allowlist
      expect(bridge.getVisibleMemory(SELF, 6)).toBeUndefined()  // archived
      expect(bridge.getVisibleMemory(SELF, 7)).toBeUndefined()  // expired
    } finally { bridge.close() }
  })

  it('refuses a row from a project that shares no domain with the caller', () => {
    const bridge = openMemoryBridge({ dbPath: build(), logger: quiet })
    try {
      // No resolver ⇒ no peers ⇒ foreign rows are invisible even though they are shareable.
      expect(bridge.getVisibleMemory(SELF, 3)).toBeUndefined()
      expect(bridge.getVisibleMemory(SELF, 1)?.content).toBe('own active rule')
    } finally { bridge.close() }
  })
})

describe('ctx_memory get wiring', () => {
  const exec = {
    callId: 'call-1',
    name: 'ctx_memory',
    agent: { session: { id: 'ses-get-visible', header: { cwd: SELF } } },
  } as never

  function buildTool(extra: Record<string, unknown>): { execute: (args: unknown, run: never) => Promise<{ memory?: { content: string }; outcome?: string }> } {
    const path = build()
    const writer = openMemoryWriter({ dbPath: path, logger: quiet })
    return defineCtxMemoryTool({
      defineTool,
      writer,
      resolveIdentity: () => SELF,
      ...extra,
    }) as never
  }

  it('prefers the visibility-aware reader over the own-project writer', async () => {
    const tool = buildTool({
      readMemory: (_identity: string, id: number) =>
        id === 3 ? { id, category: 'CONSTRAINTS', content: 'peer shared rule', importance: 60 } : undefined,
    })
    // Row 3 belongs to a domain PEER, so the writer alone would answer "No memory 3".
    const got = await tool.execute({ action: 'get', id: 3 }, exec)
    expect(got.memory?.content).toBe('peer shared rule')
  })

  it('still falls back to the writer when no reader is supplied', async () => {
    const tool = buildTool({})
    const got = await tool.execute({ action: 'get', id: 3 }, exec)
    expect(got.memory).toBeUndefined()
    expect(got.outcome).toContain('No memory 3')
  })
})
