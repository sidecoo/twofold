#!/usr/bin/env node
/**
 * CI integrity check: verifies that README.md workspace test counts, README.md headline total,
 * evidence.json latest test summary counts, and (when provided via --actual JSON) actual CI
 * Vitest pass counts match 1:1. Fails closed on drift.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const WORKSPACES = [
  'packages/core',
  'packages/chain-mirror',
  'services/asp',
  'packages/nym-transport',
  'apps/cli',
  'apps/web',
];

function parseReadmeCounts(readmeText) {
  const counts = {};
  for (const ws of WORKSPACES) {
    const escaped = ws.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`\\|\\s*\`${escaped}\`\\s*\\|[^\\n]*\\|\\s*(\\d+)/(\\d+)\\s+pass\\s*\\|`);
    const m = re.exec(readmeText);
    if (!m) {
      throw new Error(`Could not find test count row for ${ws} in README.md`);
    }
    const passed = Number(m[1]);
    const total = Number(m[2]);
    if (passed !== total) {
      throw new Error(`README.md reports failing tests for ${ws}: ${passed}/${total}`);
    }
    counts[ws] = passed;
  }

  const headlineMatch = /\*\*(\d+)\s+automated tests\*\*/.exec(readmeText);
  if (!headlineMatch) {
    throw new Error('Could not find "**<N> automated tests**" headline in README.md');
  }
  const headlineTotal = Number(headlineMatch[1]);
  const sum = Object.values(counts).reduce((a, b) => a + b, 0);
  if (headlineTotal !== sum) {
    throw new Error(
      `README.md headline total (${headlineTotal}) does not equal sum of workspace rows (${sum}): ${JSON.stringify(counts)}`,
    );
  }
  return { counts, total: sum };
}

function parseEvidenceCounts(evidenceJson) {
  const summaryEntry = [...evidenceJson]
    .reverse()
    .find((e) => e.kind === 'test' && typeof e.what === 'string' && e.what.includes('All 6 workspaces:'));
  if (!summaryEntry) {
    throw new Error('evidence.json missing current "All 6 workspaces:" test summary entry');
  }
  const totalMatch = /(\d+)\/(\d+)\s+tests pass/.exec(summaryEntry.what);
  if (!totalMatch || Number(totalMatch[1]) !== Number(totalMatch[2])) {
    throw new Error(`Invalid total in evidence.json summary entry: ${summaryEntry.what}`);
  }
  return { total: Number(totalMatch[1]), what: summaryEntry.what };
}

function main() {
  const readmeText = readFileSync(resolve(REPO_ROOT, 'README.md'), 'utf8');
  const evidenceJson = JSON.parse(readFileSync(resolve(REPO_ROOT, 'evidence.json'), 'utf8'));

  const readme = parseReadmeCounts(readmeText);
  const evidence = parseEvidenceCounts(evidenceJson);

  if (evidence.total !== readme.total) {
    throw new Error(
      `evidence.json total (${evidence.total}) disagrees with README.md total (${readme.total})`,
    );
  }

  const actualIdx = process.argv.indexOf('--actual');
  if (actualIdx >= 0 && process.argv[actualIdx + 1]) {
    const actual = JSON.parse(process.argv[actualIdx + 1]);
    let actualTotal = 0;
    for (const ws of WORKSPACES) {
      const got = Number(actual[ws]);
      if (!Number.isFinite(got)) {
        throw new Error(`Missing actual test count for ${ws} in --actual JSON`);
      }
      if (got !== readme.counts[ws]) {
        throw new Error(
          `Actual CI test count for ${ws} (${got}) does not match README.md (${readme.counts[ws]})`,
        );
      }
      actualTotal += got;
    }
    if (actualTotal !== readme.total) {
      throw new Error(`Actual total (${actualTotal}) != README total (${readme.total})`);
    }
    console.log(`SYNC OK: README.md == evidence.json == actual CI (${actualTotal} tests across 6 workspaces)`);
  } else {
    console.log(`SYNC OK: README.md == evidence.json (${readme.total} tests across 6 workspaces: ${JSON.stringify(readme.counts)})`);
  }
}

main();
