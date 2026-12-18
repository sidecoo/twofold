import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Address, Hex } from '@0xbow/privacy-pools-v2-sdk';
import {
  BSC_MAINNET_READONLY_PROFILE,
  EPOCH_BLOCKS,
  createBscTestnetProfile,
  type ChainProfile,
  type SpendShapeRecord,
} from '../../../packages/core/src/index.ts';

export interface ExitHistoryEntry {
  ip: string;
  at: string;
  tunnelId: string;
}

export interface LastExitsRecord {
  deposit?: ExitHistoryEntry;
  spend?: ExitHistoryEntry;
  readonly?: ExitHistoryEntry;
  /** Bounded rolling history per role (RT-12) so an older exit IP cannot be reused across roles. */
  history?: {
    deposit?: ExitHistoryEntry[];
    spend?: ExitHistoryEntry[];
    readonly?: ExitHistoryEntry[];
  };
}

const MAX_EXIT_HISTORY_PER_ROLE = 20;

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  renameSync(tmp, filePath);
}

export function loadLastExits(stateDir: string): LastExitsRecord {
  const file = join(stateDir, 'last-exits.json');
  if (!existsSync(file)) return {};
  return JSON.parse(readFileSync(file, 'utf8')) as LastExitsRecord;
}

export function recordedExitIpsForRole(
  record: LastExitsRecord,
  role: 'deposit' | 'spend' | 'readonly',
): Set<string> {
  const out = new Set<string>();
  const latest = record[role]?.ip;
  if (latest) out.add(latest);
  for (const h of record.history?.[role] ?? []) {
    if (h.ip) out.add(h.ip);
  }
  return out;
}

export function saveLastExit(
  stateDir: string,
  role: 'deposit' | 'spend' | 'readonly',
  entry: { ip: string; tunnelId: string },
): void {
  const file = join(stateDir, 'last-exits.json');
  const current = loadLastExits(stateDir);
  const stamped: ExitHistoryEntry = { ...entry, at: new Date().toISOString() };
  current[role] = stamped;
  current.history ??= {};
  const prev = current.history[role] ?? [];
  const next = [...prev.filter((e) => e.ip !== stamped.ip), stamped].slice(-MAX_EXIT_HISTORY_PER_ROLE);
  current.history[role] = next;
  atomicWriteJson(file, current);
}

export function loadShapeRecords(stateDir: string): SpendShapeRecord[] {
  const file = join(stateDir, 'shapes.json');
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')) as SpendShapeRecord[];
}

export function appendShapeRecord(stateDir: string, record: SpendShapeRecord): void {
  const file = join(stateDir, 'shapes.json');
  const records = loadShapeRecords(stateDir);
  records.push(record);
  atomicWriteJson(file, records);
}

/**
 * Reads a private key from an env var or an env-style key file (KEY=0x...).
 * Never logs or echoes the key value.
 */
export function loadPrivateKey(opts: { keyEnv?: string; keysFile?: string; keyName?: string }): Hex {
  if (opts.keyEnv) {
    const raw = process.env[opts.keyEnv]?.trim();
    if (!raw) throw new Error(`environment variable ${opts.keyEnv} is not set`);
    return normalizeHexKey(raw, opts.keyEnv);
  }
  if (opts.keysFile && opts.keyName) {
    const content = readFileSync(opts.keysFile, 'utf8');
    for (const line of content.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const k = trimmed.slice(0, eq).trim();
      if (k === opts.keyName) {
        const val = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
        return normalizeHexKey(val, opts.keyName);
      }
    }
    throw new Error(`key ${opts.keyName} not found in keys file`);
  }
  throw new Error('provide either --key-env <VAR> or --keys-file <PATH> --key-name <NAME>');
}

function normalizeHexKey(value: string, label: string): Hex {
  const prefixed = value.startsWith('0x') ? value : `0x${value}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error(`key "${label}" is not a valid 32-byte hex private key`);
  }
  return prefixed as Hex;
}

interface DeploymentJson {
  chainId: number;
  deploymentBlock: number | string;
  contracts: {
    poolVault: Address;
    entrypoint: Address;
    keystore: Address;
    aspRegistry: Address;
    privacyPoolRelay: Address;
    announcer?: Address;
  };
  swaps?: { relaySwaps?: Address };
  yield?: {
    native?: {
      share: Address;
      zap: Address;
      router: Address;
      underlying: Address;
      shareDecimals: number;
      underlyingDecimals: number;
    };
  };
}

export function resolveProfile(opts: {
  profile: string;
  deploymentFile?: string;
  rpcUrl?: string;
  aspUrl?: string;
  relayerUrl?: string;
  epochBlocks?: bigint;
}): ChainProfile {
  if (opts.profile === 'bsc-mainnet-readonly') {
    return BSC_MAINNET_READONLY_PROFILE;
  }
  if (opts.profile !== 'bsc-testnet') {
    throw new Error(`unknown profile "${opts.profile}" (expected bsc-testnet or bsc-mainnet-readonly)`);
  }
  if (!opts.deploymentFile) {
    throw new Error('--deployment <file.json> is required for bsc-testnet');
  }
  const dep = JSON.parse(readFileSync(opts.deploymentFile, 'utf8')) as DeploymentJson;
  const aspUrl = opts.aspUrl ?? process.env.TWOFOLD_ASP_URL;
  const relayerUrl = opts.relayerUrl ?? process.env.TWOFOLD_RELAYER_URL;
  if (!aspUrl) throw new Error('--asp-url or TWOFOLD_ASP_URL is required for bsc-testnet');
  if (!relayerUrl) throw new Error('--relayer-url or TWOFOLD_RELAYER_URL is required for bsc-testnet');

  return createBscTestnetProfile({
    rpcUrl: opts.rpcUrl ?? process.env.TWOFOLD_RPC_URL ?? 'https://bsc-testnet-rpc.publicnode.com',
    aspUrl,
    relayerUrl,
    deployment: {
      poolVault: dep.contracts.poolVault,
      entrypoint: dep.contracts.entrypoint,
      keystore: dep.contracts.keystore,
      aspRegistry: dep.contracts.aspRegistry,
      privacyPoolRelay: dep.contracts.privacyPoolRelay,
      relaySwaps: dep.swaps?.relaySwaps,
      announcer: dep.contracts.announcer,
    },
    deploymentBlock: BigInt(dep.deploymentBlock),
    epochBlocks: opts.epochBlocks ?? EPOCH_BLOCKS,
    yieldNative: dep.yield?.native,
  });
}
