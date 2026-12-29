/**
 * `<project-docs>` loader — reads curated project documentation files for
 * m[0] injection (upstream `dreamer.inject_docs`).
 *
 * Pure filesystem read bounded by a token budget and confined strictly inside
 * the project root (path traversal is rejected). Fail-open: unreadable or
 * missing files are skipped silently so a missing doc never blocks a turn.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { estimateTokens } from './token-estimate.ts'

export const DEFAULT_PROJECT_DOC_FILES: readonly string[] = ['ARCHITECTURE.md', 'STRUCTURE.md']
export const DEFAULT_PROJECT_DOCS_MAX_TOKENS = 4_000
const MAX_SINGLE_DOC_BYTES = 128 * 1024

export interface ProjectDocEntry {
  readonly path: string
  readonly content: string
  readonly tokens: number
}

function resolveInside(root: string, candidate: string): string | undefined {
  const normalizedRoot = resolve(root)
  const target = resolve(normalizedRoot, candidate)
  const rel = relative(normalizedRoot, target)
  if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) return undefined
  return target
}

/**
 * Load existing project docs under `projectRoot` up to `maxTokens`.
 * Entries are trimmed to fit the remaining token budget when needed.
 */
export function loadProjectDocs(
  projectRoot: string,
  docFiles: readonly string[] = DEFAULT_PROJECT_DOC_FILES,
  maxTokens = DEFAULT_PROJECT_DOCS_MAX_TOKENS,
): ProjectDocEntry[] {
  if (projectRoot.trim().length === 0 || maxTokens <= 0) return []
  const files = docFiles.length > 0 ? docFiles : DEFAULT_PROJECT_DOC_FILES
  const out: ProjectDocEntry[] = []
  let usedTokens = 0
  for (const relPath of files) {
    if (usedTokens >= maxTokens) break
    const cleaned = relPath.trim()
    if (cleaned.length === 0) continue
    const fullPath = resolveInside(projectRoot, cleaned)
    if (fullPath === undefined) continue
    let raw: string
    try {
      if (!existsSync(fullPath)) continue
      const stat = statSync(fullPath)
      if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SINGLE_DOC_BYTES) continue
      raw = readFileSync(fullPath, 'utf8').trim()
    } catch {
      continue
    }
    if (raw.length === 0) continue
    const fullTokens = estimateTokens(raw)
    const remaining = maxTokens - usedTokens
    if (fullTokens <= remaining) {
      out.push({ path: cleaned, content: raw, tokens: fullTokens })
      usedTokens += fullTokens
      continue
    }
    // Trim proportionally to fit remaining budget when at least 120 tokens remain.
    if (remaining < 120) break
    const ratio = remaining / Math.max(1, fullTokens)
    const charCap = Math.max(80, Math.floor(raw.length * ratio * 0.9))
    const trimmed = `${raw.slice(0, charCap).trimEnd()}\n…[truncated to project-docs budget]`
    const trimmedTokens = estimateTokens(trimmed)
    out.push({ path: cleaned, content: trimmed, tokens: trimmedTokens })
    usedTokens += trimmedTokens
    break
  }
  return out
}
