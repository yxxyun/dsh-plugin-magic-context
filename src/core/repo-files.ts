/**
 * Turn a cited path into a repository path.
 *
 * ## Why this exists
 *
 * `map-memories` reads paths out of memory text with a regex, so it recovers what
 * the author WROTE — which is usually a shorthand: `stores.ts`, `director.py`,
 * `cordis.patch.yml`. The file is at `src/core/stores.ts`, and a gate that calls
 * `existsSync(join(root, 'stores.ts'))` concludes the file does not exist.
 *
 * That conclusion is not wrong, it is unanswerable: "the file was deleted" and
 * "the path was never complete" look identical to `existsSync`, and both put the
 * memory back in the pool forever. Measured 2026-11-29 on the live corpus: 843
 * mapped file rows across 535 distinct paths, most of them bare filenames — the
 * incremental lane would have re-verified essentially everything, at full cost,
 * which is the exact behaviour the mapping was built to avoid.
 *
 * Upstream does not have this problem because its mapper is an agent that can
 * look: it resolves the reference while the repository is in front of it. This
 * module gives the regex mapper the same ability cheaply: one `git ls-files` and
 * a suffix match.
 *
 * ## The rule
 *
 * A cited path resolves when exactly ONE tracked file ends with it, compared on
 * path segments. Two matches is ambiguous and resolves to nothing — picking one
 * would attach a memory to the wrong file, and a memory verified against the
 * wrong file is worse than one that is merely re-checked.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)

export interface RepoFileIndex {
  /** Every tracked path, repository-relative with `/` separators. */
  readonly files: ReadonlySet<string>
  /** Resolve a cited path, or `undefined` when it is absent or ambiguous. */
  resolve(cited: string): string | undefined
  readonly size: number
}

/**
 * Build the index from `git ls-files`.
 *
 * Returns `undefined` outside a repository: a project that is not a repo has no
 * tracked files to match against, and guessing on the filesystem would make the
 * result depend on what happens to be in the working tree.
 */
export async function openRepoFileIndex(gitRoot: string): Promise<RepoFileIndex | undefined> {
  let stdout: string
  try {
    const result = await exec('git', ['ls-files', '-z'], {
      cwd: gitRoot,
      timeout: 20_000,
      maxBuffer: 64 * 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    })
    stdout = result.stdout
  } catch {
    return undefined
  }
  const files = new Set(stdout.split('\0').filter(path => path.length > 0))
  // Suffix → the tracked paths ending with it. Built once: the mapper resolves
  // every memory's references against the same index.
  const byBasename = new Map<string, string[]>()
  for (const path of files) {
    const segments = path.split('/')
    const base = segments[segments.length - 1] as string
    byBasename.set(base, [...byBasename.get(base) ?? [], path])
  }
  return {
    files,
    size: files.size,
    resolve(cited: string): string | undefined {
      const normalized = cited.replace(/\\/g, '/').replace(/^\.\//, '')
      if (files.has(normalized)) return normalized
      const segments = normalized.split('/').filter(segment => segment.length > 0)
      if (segments.length === 0) return undefined
      const base = segments[segments.length - 1] as string
      const candidates = byBasename.get(base)
      if (candidates === undefined) return undefined
      // A cited path with directories must match those directories as a suffix;
      // a bare filename matches any depth, which is the common case.
      const matching = segments.length === 1
        ? candidates
        : candidates.filter(candidate => {
          const parts = candidate.split('/')
          if (parts.length < segments.length) return false
          return segments.every((segment, offset) =>
            parts[parts.length - segments.length + offset] === segment)
        })
      // Exactly one: a memory attached to the wrong file is worse than one that
      // is merely re-checked.
      return matching.length === 1 ? matching[0] : undefined
    },
  }
}
