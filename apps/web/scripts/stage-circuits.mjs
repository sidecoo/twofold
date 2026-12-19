#!/usr/bin/env node
// Stages ceremony Groth16 circuit artifacts (deposit, ragequit, transact_1x1..2x2) into
// `apps/web/public/circuits/` with Cloudflare-Pages-safe chunking (< 20 MiB per file),
// SHA-256 manifest pinning, and GPL-3.0-or-later corresponding source archive.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(__dirname, '..');
const repoRoot = resolve(webDir, '../..');
const defaultMonorepo = resolve(repoRoot, '../vendor/privacy-pools-v2-monorepo');
const monorepoDir = process.env.PRIVACY_POOLS_MONOREPO
  ? resolve(process.env.PRIVACY_POOLS_MONOREPO)
  : defaultMonorepo;

const circuitsRoot = join(monorepoDir, 'packages/circuits');
const buildRoot = join(circuitsRoot, 'build');
const outRoot = join(webDir, 'public/circuits');

const CIRCUITS = ['deposit', 'ragequit', 'transact_1x1', 'transact_1x2', 'transact_2x1', 'transact_2x2'];
const MAX_SINGLE_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB safety margin under Cloudflare Pages 25 MiB limit
const CHUNK_SIZE_BYTES = 14 * 1024 * 1024; // 14 MiB chunks for 2x1 / 2x2 zkeys

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

if (!existsSync(buildRoot)) {
  console.error(`[stage-circuits] Missing upstream circuit build dir: ${buildRoot}`);
  console.error('Set PRIVACY_POOLS_MONOREPO to a checkout of 0xbow-io/privacy-pools-v2-monorepo.');
  process.exit(1);
}

mkdirSync(outRoot, { recursive: true });

const UPSTREAM_COMMIT = 'c06c4b984da848cf517ee4a3e9b933d3188c06e0';

const manifest = {
  version: 1,
  upstreamRepo: '0xbow-io/privacy-pools-v2-monorepo',
  upstreamCommit: UPSTREAM_COMMIT,
  license: 'GPL-3.0-or-later',
  ceremony: 'ppv2-ceremony phase-2 trusted setup (500 contributions + Ethereum RANDAO)',
  generatedAt: new Date().toISOString(),
  circuits: {},
  correspondingSource: null,
};

for (const name of CIRCUITS) {
  const srcDir = join(buildRoot, name);
  const wasmSrc = join(srcDir, `${name}_js`, `${name}.wasm`);
  const zkeySrc = join(srcDir, 'groth16_pkey.zkey');
  const vkeySrc = join(srcDir, 'groth16_vkey.json');

  for (const p of [wasmSrc, zkeySrc, vkeySrc]) {
    if (!existsSync(p)) {
      throw new Error(`Missing required circuit artifact: ${p}`);
    }
  }

  const destDir = join(outRoot, name);
  rmSync(destDir, { recursive: true, force: true });
  mkdirSync(destDir, { recursive: true });

  const wasmBuf = readFileSync(wasmSrc);
  const zkeyBuf = readFileSync(zkeySrc);
  const vkeyBuf = readFileSync(vkeySrc);

  writeFileSync(join(destDir, `${name}.wasm`), wasmBuf);
  writeFileSync(join(destDir, 'groth16_vkey.json'), vkeyBuf);

  const zkeyChunks = [];
  if (zkeyBuf.length <= MAX_SINGLE_FILE_BYTES) {
    const rel = `${name}/groth16_pkey.zkey`;
    writeFileSync(join(outRoot, rel), zkeyBuf);
    zkeyChunks.push({ path: rel, bytes: zkeyBuf.length, sha256: sha256(zkeyBuf) });
  } else {
    let offset = 0;
    let partIdx = 0;
    while (offset < zkeyBuf.length) {
      const slice = zkeyBuf.subarray(offset, Math.min(offset + CHUNK_SIZE_BYTES, zkeyBuf.length));
      const rel = `${name}/groth16_pkey.zkey.part${partIdx}`;
      writeFileSync(join(outRoot, rel), slice);
      zkeyChunks.push({ path: rel, bytes: slice.length, sha256: sha256(slice) });
      offset += slice.length;
      partIdx += 1;
    }
  }

  manifest.circuits[name] = {
    wasm: {
      path: `${name}/${name}.wasm`,
      bytes: wasmBuf.length,
      sha256: sha256(wasmBuf),
    },
    zkey: {
      bytes: zkeyBuf.length,
      sha256: sha256(zkeyBuf),
      chunks: zkeyChunks,
    },
    vkey: {
      path: `${name}/groth16_vkey.json`,
      bytes: vkeyBuf.length,
      sha256: sha256(vkeyBuf),
    },
  };
}

// GPL-3.0-or-later compliance: ship LICENSE, notices, and corresponding Circom sources same-origin.
const licenseSrc = join(circuitsRoot, 'LICENSE');
if (existsSync(licenseSrc)) {
  copyFileSync(licenseSrc, join(outRoot, 'LICENSE'));
}

const sourceArchivePath = join(outRoot, 'corresponding-source.tar.gz');
execFileSync(
  'tar',
  [
    '-czf',
    sourceArchivePath,
    '-C',
    circuitsRoot,
    'circuits',
    'package.json',
    'circomkit.json',
    'circuits.json',
    'CEREMONY.md',
    'LICENSE',
  ],
  { stdio: 'inherit' },
);
const sourceBuf = readFileSync(sourceArchivePath);
manifest.correspondingSource = {
  path: 'corresponding-source.tar.gz',
  bytes: sourceBuf.length,
  sha256: sha256(sourceBuf),
};

writeFileSync(join(outRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

const pinRows = Object.entries(manifest.circuits)
  .map(([name, c]) => {
    const zChunkNote = c.zkey.chunks.length > 1 ? ` (${c.zkey.chunks.length} chunks < 15 MiB)` : '';
    return `| \`${name}\` | ${c.wasm.bytes.toLocaleString()} | \`${c.wasm.sha256.slice(0, 16)}…\` | ${c.zkey.bytes.toLocaleString()}${zChunkNote} | \`${c.zkey.sha256.slice(0, 16)}…\` |`;
  })
  .join('\n');

writeFileSync(
  join(outRoot, 'PIN.md'),
  [
    '# Pinned Groth16 Circuit Artifacts (SHA-256 Verified at Runtime)',
    '',
    `Redistributed unmodified from \`0xbow-io/privacy-pools-v2-monorepo\` commit \`${UPSTREAM_COMMIT}\` (\`packages/circuits\`, **GPL-3.0-or-later**).`,
    'Every WASM, proving key (including chunked `transact_2x1` / `transact_2x2` zkeys), and verification key is fetched, reassembled, and SHA-256 verified by `VerifiedFetchCircuitArtifacts` against the build-time bundled `manifest.json` before passing verified buffers to the dedicated `groth16-prover.worker.ts` Web Worker (`snarkjs`, **GPL-3.0-or-later**).',
    'Binary `.wasm`, `.zkey*`, and `corresponding-source.tar.gz` artifacts are excluded from git (`.gitignore`) and generated into `apps/web/public/circuits/` by `npm run stage:circuits` for same-origin static hosting.',
    '',
    '| Circuit | WASM (bytes) | WASM SHA-256 | Proving Key (bytes) | Full ZKey SHA-256 |',
    '|---|---:|---|---:|---|',
    pinRows,
    '',
    `- **Corresponding Source Archive:** \`corresponding-source.tar.gz\` (${sourceBuf.length.toLocaleString()} bytes, SHA-256 \`${manifest.correspondingSource.sha256}\`)`,
    '- **Machine-Readable Manifest:** `manifest.json`',
    '',
  ].join('\n'),
  'utf8',
);

writeFileSync(
  join(outRoot, 'THIRD-PARTY-NOTICES.md'),
  [
    '# Third-Party Circuit Notices',
    '',
    '- **Privacy Pools v2 Circuits (`packages/circuits`)**: Copyright 0xbow / Privacy Pools contributors, licensed under **GPL-3.0-or-later**. See `LICENSE` and `corresponding-source.tar.gz` in this directory.',
    '- **circomlib**: Licensed under **GPL-3.0-or-later**.',
    '- **snarkjs**: Licensed under **GPL-3.0-or-later**.',
    '',
  ].join('\n'),
  'utf8',
);

console.log(`[stage-circuits] Staged ${CIRCUITS.length} circuits + GPL-3.0 source archive into ${outRoot}`);
