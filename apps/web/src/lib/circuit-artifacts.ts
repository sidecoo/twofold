// Browser-safe SHA-256 verified circuit artifact loader with transparent chunk reassembly
// for > 25 MiB proving keys (transact_2x1 / transact_2x2) under Cloudflare Pages.
import type { ICircuitArtifacts } from '@0xbow/privacy-pools-v2-sdk';
import EMBEDDED_MANIFEST_JSON from '../../public/circuits/manifest.json';

export interface ArtifactFilePin {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface CircuitZkeyPin {
  readonly bytes: number;
  readonly sha256: string;
  readonly chunks: readonly ArtifactFilePin[];
}

export interface CircuitManifestEntry {
  readonly wasm: ArtifactFilePin;
  readonly zkey: CircuitZkeyPin;
  readonly vkey: ArtifactFilePin;
}

export interface CircuitManifest {
  readonly version: number;
  readonly upstreamRepo: string;
  readonly license: string;
  readonly ceremony: string;
  readonly generatedAt: string;
  readonly circuits: Record<string, CircuitManifestEntry>;
  readonly correspondingSource?: ArtifactFilePin | null;
}

export class CircuitIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CircuitIntegrityError';
  }
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', copy.buffer);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Reassembles one or more binary chunks and verifies both per-chunk SHA-256 (when provided)
 * and the full reassembled buffer SHA-256. Fails closed on any single-byte mismatch.
 */
export async function reassembleAndVerifyChunks(args: {
  readonly label: string;
  readonly chunks: readonly Uint8Array[];
  readonly expectedFullSha256: string;
  readonly expectedFullBytes?: number;
  readonly expectedChunkSha256s?: readonly string[];
}): Promise<Uint8Array> {
  const { label, chunks, expectedFullSha256, expectedFullBytes, expectedChunkSha256s } = args;
  if (chunks.length === 0) {
    throw new CircuitIntegrityError(`${label}: empty chunk list`);
  }
  if (expectedChunkSha256s && expectedChunkSha256s.length !== chunks.length) {
    throw new CircuitIntegrityError(
      `${label}: chunk count mismatch (expected ${expectedChunkSha256s.length}, got ${chunks.length})`,
    );
  }

  let totalBytes = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    const chunk = chunks[i]!;
    if (expectedChunkSha256s) {
      const actual = await sha256Hex(chunk);
      if (actual !== expectedChunkSha256s[i]!.toLowerCase()) {
        throw new CircuitIntegrityError(
          `${label} chunk #${i} SHA-256 mismatch: expected ${expectedChunkSha256s[i]}, got ${actual}`,
        );
      }
    }
    totalBytes += chunk.byteLength;
  }

  if (expectedFullBytes !== undefined && totalBytes !== expectedFullBytes) {
    throw new CircuitIntegrityError(
      `${label}: total byte length mismatch (expected ${expectedFullBytes}, got ${totalBytes})`,
    );
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const fullHash = await sha256Hex(merged);
  if (fullHash !== expectedFullSha256.toLowerCase()) {
    merged.fill(0);
    throw new CircuitIntegrityError(
      `${label} full SHA-256 mismatch: expected ${expectedFullSha256}, got ${fullHash}`,
    );
  }

  return merged;
}

export class VerifiedFetchCircuitArtifacts implements ICircuitArtifacts {
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly pinnedManifest: CircuitManifest;
  private readonly cache = new Map<string, Uint8Array>();

  /**
   * Trust anchor (M1): SHA-256 digests are compiled directly into the app bundle via static JSON import
   * (`EMBEDDED_MANIFEST_JSON`), never trusted from an unauthenticated runtime HTTP fetch.
   */
  constructor(
    baseUrl = '/circuits',
    fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
    manifest: CircuitManifest = EMBEDDED_MANIFEST_JSON as CircuitManifest,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetchFn = fetchFn;
    this.pinnedManifest = manifest;
  }

  async loadManifest(): Promise<CircuitManifest> {
    return this.pinnedManifest;
  }

  private async getEntry(circuitName: string): Promise<CircuitManifestEntry> {
    const manifest = await this.loadManifest();
    const entry = manifest.circuits[circuitName];
    if (!entry) {
      throw new CircuitIntegrityError(`Circuit "${circuitName}" is not present in pinned manifest.json`);
    }
    return entry;
  }

  private async fetchBytes(relPath: string): Promise<Uint8Array> {
    const res = await this.fetchFn(`${this.baseUrl}/${relPath}`);
    if (!res.ok) {
      throw new CircuitIntegrityError(`Failed to fetch ${relPath}: HTTP ${res.status}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }

  async getWasm(circuitName: string): Promise<Uint8Array> {
    const cacheKey = `wasm:${circuitName}`;
    const hit = this.cache.get(cacheKey);
    if (hit) return hit;
    const entry = await this.getEntry(circuitName);
    const bytes = await this.fetchBytes(entry.wasm.path);
    const verified = await reassembleAndVerifyChunks({
      label: `${circuitName}.wasm`,
      chunks: [bytes],
      expectedFullSha256: entry.wasm.sha256,
      expectedFullBytes: entry.wasm.bytes,
    });
    this.cache.set(cacheKey, verified);
    return verified;
  }

  async getProvingKey(circuitName: string): Promise<Uint8Array> {
    const cacheKey = `zkey:${circuitName}`;
    const hit = this.cache.get(cacheKey);
    if (hit) return hit;
    const entry = await this.getEntry(circuitName);
    const chunkBuffers = await Promise.all(entry.zkey.chunks.map((c) => this.fetchBytes(c.path)));
    const verified = await reassembleAndVerifyChunks({
      label: `${circuitName}.zkey`,
      chunks: chunkBuffers,
      expectedFullSha256: entry.zkey.sha256,
      expectedFullBytes: entry.zkey.bytes,
      expectedChunkSha256s: entry.zkey.chunks.map((c) => c.sha256),
    });
    for (const buf of chunkBuffers) buf.fill(0);
    this.cache.set(cacheKey, verified);
    return verified;
  }

  async getVerificationKey(circuitName: string): Promise<Uint8Array> {
    const cacheKey = `vkey:${circuitName}`;
    const hit = this.cache.get(cacheKey);
    if (hit) return hit;
    const entry = await this.getEntry(circuitName);
    const bytes = await this.fetchBytes(entry.vkey.path);
    const verified = await reassembleAndVerifyChunks({
      label: `${circuitName}.vkey`,
      chunks: [bytes],
      expectedFullSha256: entry.vkey.sha256,
      expectedFullBytes: entry.vkey.bytes,
    });
    this.cache.set(cacheKey, verified);
    return verified;
  }

  /** Zeroes all cached binary buffers in memory (called on Clear Session / pagehide). */
  clear(): void {
    for (const buf of this.cache.values()) {
      buf.fill(0);
    }
    this.cache.clear();
  }
}
