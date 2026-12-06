/**
 * `retrieval_count` counts SEARCHES, not reads.
 *
 * Contract §9.1 (Magic Context `search.ts:2258-2276`): "Only count retrievals for explicit
 * agent-driven searches." A row read by id is not a search, and neither is a write — the
 * counter exists to say "this memory keeps being looked for", which is what makes a hit
 * worth injecting.
 *
 * This file used to pin that rule through `ctx_memory`'s `list` action and a host `recall`
 * callback. Both are gone: upstream keeps `list` dreamer-only and puts text retrieval on
 * `ctx_search` (`sources: ["memory"]`), so the counting rule moved to that lane and is
 * pinned in `memory-search.spec.ts` (§9.1 at the ctx_search memory boundary). What remains
 * here is the negative half, which is still live: the actions that survive on `ctx_memory`
 * must never move the counter.
 */
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { normalizedMemoryHash, openMemoryWriter, type MemoryWriter } from '../src/core/memory-write.ts'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { defineCtxMemoryTool } from '../src/dsh/tool-bridge.ts'
import { makeMemoryDb } from './helpers/memory-db'

const OWN = 'git:1111111111111111111111111111111111111111'
const T0 = 1_700_000_000_000

const silentLogger = { info: () => {}, warn: () => {} }

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
    } catch {
      /* best effort */
    }
  }
})

function createDb(): string {
  const { path, dir } = makeMemoryDb({
    prefix: 'mc-retrieval-', schemaVersion: 96, mutationLog: true, projectState: true,
  })
  tempDirs.push(dir)
  return path
}

function seedMemory(path: string, project: string, content: string, updatedAt = 1000): number {
  const db = new DatabaseSync(path)
  try {
    const result = db.prepare(
      `INSERT INTO memories(
         project_path, category, content, normalized_hash, importance, scope, shareable,
         source_type, seen_count, retrieval_count, first_seen_at, created_at, updated_at,
         last_seen_at, last_retrieved_at, status, verification_status)
       VALUES(?, 'CONSTRAINTS', ?, ?, 50, 'project', 0, 'agent', 1, 0, 0, 0, ?, ?, NULL, 'active', 'unverified')`,
    ).run(project, content, normalizedMemoryHash(content), updatedAt, updatedAt)
    return Number(result.lastInsertRowid)
  } finally {
    db.close()
  }
}

function telemetry(path: string, id: number): { retrieval_count: number; last_retrieved_at: number | null; updated_at: number } {
  const db = new DatabaseSync(path)
  try {
    return db.prepare(
      'SELECT retrieval_count, last_retrieved_at, updated_at FROM memories WHERE id = ?',
    ).get(id) as unknown as { retrieval_count: number; last_retrieved_at: number | null; updated_at: number }
  } finally {
    db.close()
  }
}

interface BuiltTool {
  execute(args: unknown, exec: unknown): Promise<unknown>
}

const RUN_CTX = { callId: 'c1', name: 'ctx_memory', agent: { session: { id: 'ses-1', header: { cwd: 'D:/work' } } } }

function build(writer: MemoryWriter): BuiltTool {
  return defineCtxMemoryTool({
    defineTool,
    writer,
    resolveIdentity: () => OWN,
  }) as unknown as BuiltTool
}

describe('a read is not a search', () => {
  it('does not count a single-row get', async () => {
    const path = createDb()
    const id = seedMemory(path, OWN, 'read one row', 1000)
    const writer = openMemoryWriter({ dbPath: path, logger: silentLogger, now: () => T0 })
    try {
      const tool = build(writer)
      const result = await tool.execute({ action: 'get', id }, RUN_CTX) as { memory?: { id: number } }
      expect(result.memory?.id).toBe(id)
      const after = telemetry(path, id)
      expect(after.retrieval_count).toBe(0)
      // A read must not even look like a write: `updated_at` is untouched.
      expect(after.updated_at).toBe(1000)
      expect(after.last_retrieved_at).toBeNull()
    } finally {
      writer.close()
    }
  })

  it('does not count a write', async () => {
    const path = createDb()
    const writer = openMemoryWriter({ dbPath: path, logger: silentLogger, now: () => T0 })
    try {
      const tool = build(writer)
      const written = await tool.execute(
        { action: 'write', category: 'CONSTRAINTS', content: 'a brand new rule' },
        RUN_CTX,
      ) as { outcome?: string }
      const id = Number(/memory (\d+)/.exec(written.outcome ?? '')?.[1])
      expect(Number.isInteger(id)).toBe(true)
      expect(telemetry(path, id).retrieval_count).toBe(0)
    } finally {
      writer.close()
    }
  })
})
