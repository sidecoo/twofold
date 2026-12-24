import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  CircuitIntegrityError,
  VerifiedFetchCircuitArtifacts,
  reassembleAndVerifyChunks,
  sha256Hex,
  type CircuitManifest,
} from '../src/lib/circuit-artifacts.ts';

const CIRCUITS_DIR = resolve(__dirname, '../public/circuits');
const MAX_CF_PAGES_FILE_BYTES = 25 * 1024 * 1024;

describe('Staged Groth16 circuits & SHA-256 chunk reassembly', () => {
  it('stages all 6 circuits under 25 MiB per file with GPL-3.0 PIN & corresponding source', () => {
    const manifest = JSON.parse(readFileSync(resolve(CIRCUITS_DIR, 'manifest.json'), 'utf8')) as CircuitManifest;
    const names = Object.keys(manifest.circuits);
    expect(names).toEqual(
      expect.arrayContaining([
        'deposit',
        'ragequit',
        'transact_1x1',
        'transact_1x2',
        'transact_2x1',
        'transact_2x2',
      ]),
    );
    expect(manifest.circuits.transact_2x1!.zkey.chunks.length).toBeGreaterThanOrEqual(2);
    expect(manifest.circuits.transact_2x2!.zkey.chunks.length).toBeGreaterThanOrEqual(2);

    for (const entry of Object.values(manifest.circuits)) {
      // Verification keys are committed in git; verify exact size unconditionally.
      const vkeyPath = resolve(CIRCUITS_DIR, entry.vkey.path);
      expect(statSync(vkeyPath).size).toBe(entry.vkey.bytes);
      expect(entry.vkey.sha256).toMatch(/^[0-9a-f]{64}$/);

      // Large .wasm / .zkey* binaries are gitignored and staged locally via `npm run stage:circuits`.
      // Always validate manifest size bounds & SHA-256 format; verify on-disk bytes whenever staged.
      for (const file of [entry.wasm, ...entry.zkey.chunks]) {
        expect(file.bytes).toBeGreaterThan(0);
        expect(file.bytes).toBeLessThan(MAX_CF_PAGES_FILE_BYTES);
        expect(file.sha256).toMatch(/^[0-9a-f]{64}$/);
        const fullPath = resolve(CIRCUITS_DIR, file.path);
        if (existsSync(fullPath)) {
          expect(statSync(fullPath).size).toBe(file.bytes);
        }
      }
    }

    expect(manifest.correspondingSource?.path).toBe('corresponding-source.tar.gz');
    expect(statSync(resolve(CIRCUITS_DIR, 'LICENSE')).size).toBeGreaterThan(1000);
    expect(statSync(resolve(CIRCUITS_DIR, 'PIN.md')).size).toBeGreaterThan(200);
  });

  it('reassembles multi-chunk buffers and rejects single-byte chunk or full-hash tampering', async () => {
    const part0 = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const part1 = new Uint8Array([9, 10, 11, 12, 13]);
    const full = new Uint8Array([...part0, ...part1]);
    const h0 = await sha256Hex(part0);
    const h1 = await sha256Hex(part1);
    const hFull = await sha256Hex(full);

    const merged = await reassembleAndVerifyChunks({
      label: 'transact_2x2.zkey',
      chunks: [part0, part1],
      expectedFullSha256: hFull,
      expectedFullBytes: full.byteLength,
      expectedChunkSha256s: [h0, h1],
    });
    expect(Array.from(merged)).toEqual(Array.from(full));

    // Flip 1 byte in chunk #1 -> fail closed
    const tampered1 = part1.slice();
    tampered1[2] ^= 0xff;
    await expect(
      reassembleAndVerifyChunks({
        label: 'transact_2x2.zkey',
        chunks: [part0, tampered1],
        expectedFullSha256: hFull,
        expectedFullBytes: full.byteLength,
        expectedChunkSha256s: [h0, h1],
      }),
    ).rejects.toBeInstanceOf(CircuitIntegrityError);

    // Wrong full SHA-256 -> fail closed
    await expect(
      reassembleAndVerifyChunks({
        label: 'transact_2x2.zkey',
        chunks: [part0, part1],
        expectedFullSha256: '00'.repeat(32),
        expectedFullBytes: full.byteLength,
      }),
    ).rejects.toBeInstanceOf(CircuitIntegrityError);
  });

  it('VerifiedFetchCircuitArtifacts verifies staged files and zeroes cached buffers on clear()', async () => {
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const rel = url.replace(/^\/circuits\//, '');
      const buf = readFileSync(resolve(CIRCUITS_DIR, rel));
      return new Response(buf, { status: 200 });
    }) as typeof fetch;

    const artifacts = new VerifiedFetchCircuitArtifacts('/circuits', mockFetch);
    const vkey = await artifacts.getVerificationKey('deposit');
    expect(vkey.byteLength).toBeGreaterThan(1000);

    // Verify clear() zeroes the cached buffer in place
    artifacts.clear();
    expect(vkey.every((b) => b === 0)).toBe(true);
  });
});
