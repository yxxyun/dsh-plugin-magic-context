/**
 * Validate the generated market index with the same official library the DSH
 * plugin manager reads. The index URL matters: the parser resolves relative
 * icons against it and rejects an invalid format-1 document before deployment.
 */
import fs from 'node:fs';
import { parseMarketIndex, marketInstallTarget } from '@deepseek-ai/dsh-plugin-market-index'

const INDEX_URL = 'https://yxxyun.github.io/dsh-plugin-magic-context/index.json'
const EXPECTED_NAME = 'dsh-plugin-magic-context'
const file = process.argv[2] || 'market-dist/index.json'
const index = parseMarketIndex(JSON.parse(fs.readFileSync(file, 'utf8')), INDEX_URL)

for (const plugin of index.plugins) {
  if (plugin.name !== EXPECTED_NAME) throw new Error(`unexpected market plugin ${plugin.name}`)
  if (plugin.versions.length === 0) throw new Error(`${plugin.name} has no versions`)
  for (const version of plugin.versions) {
    if (version.source.type !== 'git') throw new Error(`${plugin.name}@${version.version} is not a pinned Git snapshot`)
    if (!version.engines.dsh) throw new Error(`${plugin.name}@${version.version} has no engines.dsh`)
    console.log(`${plugin.name} ${version.version}: ${marketInstallTarget(plugin.name, version).spec}`)
  }
}
console.log('Official DSH format-1 validation passed')
