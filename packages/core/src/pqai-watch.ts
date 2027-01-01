// 0xbow BSC Mainnet (Chain 56) PQAI / Oxide Second-Verifier Proxy Watcher & ETHBEAT Comparison.
//
// Following the Ethereum Foundation's 2026-12-06 BN254 advisory and 0xbow's official 2026-12-31
// PQAI Update ("Privacy Pools v1 deposits frozen; v2 migration live; Oxide TEE second verifier
// by Aztec Labs auditing for upgradeable v2"), this module models the official security posture
// and monitors all 6 official 0xbow BSC Mainnet contracts via their public EIP-1967 implementation
// storage slot (0x360894a1…382bbc) with ZERO user-specific RPC queries.
//
// Honest 4-state verification contract:
//   - BASELINE_UNCHANGED: all 6 slots match the known single-curve BN254 baseline (amber pre-Oxide).
//   - IMPLEMENTATION_CHANGED_UNVERIFIED: a proxy implementation changed, but NOT to an officially
//     published & audited Oxide PoolVault implementation address (amber/warning — NEVER green!).
//   - OXIDE_VERIFIED: PoolVault implementation matches an officially published Oxide address (ONLY green state).
//   - RPC_UNAVAILABLE: any slot read failed, returned empty ('0x'), or returned 0x0 on an upgradeable
//     proxy (warning/danger — NEVER green!).
import type { Address, Hex } from 'viem';

/** Canonical EIP-1967 implementation slot: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1). */
export const EIP1967_IMPLEMENTATION_SLOT: Hex =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

export const ZERO_IMPL_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

/**
 * Officially published & audited BSC Mainnet PoolVault implementation addresses that activate
 * 0xbow's Oxide TEE second verifier. Remains EMPTY until 0xbow publishes an audited mainnet
 * Oxide deployment hash — guaranteeing an arbitrary proxy change never triggers a fake green state.
 */
export const VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS: ReadonlySet<string> = new Set<string>([]);

export type PqaiWatchState =
  | 'BASELINE_UNCHANGED'
  | 'IMPLEMENTATION_CHANGED_UNVERIFIED'
  | 'OXIDE_VERIFIED'
  | 'RPC_UNAVAILABLE';

export interface OxbowPqaiAdvisory {
  readonly publishedAt: string;
  readonly officialBlogUrl: string;
  readonly officialAppUrl: string;
  readonly officialV1MigrationUrl: string;
  readonly v1Status: 'DEPOSITS_FROZEN_IMMUTABLE';
  readonly v1FrozenDate: string;
  readonly v1Summary: string;
  readonly v2Status: 'UPGRADEABLE_OXIDE_AUDIT_PENDING';
  readonly v2EntrypointBscMainnet: Address;
  readonly v2PoolVaultBscMainnet: Address;
  readonly secondVerifierName: string;
  readonly secondVerifierMechanism: string;
  readonly teeTrustDisclosure: string;
  readonly forgedProofRiskScope: {
    readonly fundsAtRiskPreOxide: true;
    readonly pastPrivacyHistoryExposed: false;
  };
  readonly operationalGuidance: readonly string[];
}

/**
 * Structured representation of 0xbow's official 2026-12-31 PQAI & BN254 security update.
 */
export const OXBOW_PQAI_DEC31_ADVISORY: OxbowPqaiAdvisory = {
  publishedAt: '2026-12-31T16:13:00Z',
  officialBlogUrl:
    'https://0xbow.io/blog/pqai-update-privacy-pools-v1-deposits-frozen-v2-migration-live',
  officialAppUrl: 'https://privacypools.com',
  officialV1MigrationUrl: 'https://v1.privacypools.com',
  v1Status: 'DEPOSITS_FROZEN_IMMUTABLE',
  v1FrozenDate: '2026-12-31',
  v1Summary:
    'Privacy Pools v1 contracts are immutable and cannot add a second verifier. New v1 deposits were turned OFF on 2026-12-31; withdrawals and Ragequit exits remain open for migration to v2 or full exit.',
  v2Status: 'UPGRADEABLE_OXIDE_AUDIT_PENDING',
  v2EntrypointBscMainnet: '0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3',
  v2PoolVaultBscMainnet: '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed',
  secondVerifierName: 'Oxide (by Aztec Labs)',
  secondVerifierMechanism:
    'Independent TEE co-verifier alongside BN254 Groth16: the client encrypts private transaction witness details and sends them into a Trusted Execution Environment for independent verification before funds move, so a forged BN254 proof alone cannot drain pool funds.',
  teeTrustDisclosure:
    'Oxide introduces hardware TEE trust (client encrypts private witness to the TEE enclave, requires client-side remote attestation + EgressPolicy allowlist) and defends against classical/AI-assisted BN254 breaks — it is NOT post-quantum cryptography.',
  forgedProofRiskScope: {
    fundsAtRiskPreOxide: true,
    pastPrivacyHistoryExposed: false,
  },
  operationalGuidance: [
    'Until Oxide completes audit and activates on BSC Mainnet, the same single-curve BN254 soundness risk applies to funds parked in v2 — minimize idle parked balances and prefer short-lived shield → swap/payout flows over long-term vault parking.',
    'Past deposit and withdrawal privacy history is NOT exposed by BN254 proof-forgery risk; forged proofs threaten parked funds, not historical unlinkability.',
    'Oxide requires sending encrypted private transaction details to a TEE (hardware trust assumption; mitigates classical/AI-assisted BN254 breaks, not post-quantum attacks). Twofold enforces remote-attestation and EgressPolicy checks before transmitting witness payloads once the official Oxide interface ships.',
    'For v1 migration or exits, verify official domains only (privacypools.com and v1.privacypools.com) and use non-custodial relayed withdrawal or owner-signed Ragequit exit in Twofold Flow 4.',
  ],
} as const;

export interface PqaiOperationalPosture {
  readonly state: PqaiWatchState;
  readonly oxideLive: boolean;
  readonly riskLevel:
    | 'elevated-pre-oxide'
    | 'unverified-upgrade'
    | 'rpc-unavailable'
    | 'hardened-dual-verifier';
  readonly statusBadge: string;
  readonly headline: string;
  readonly recommendedVaultPosture: string;
  readonly historyPrivacyUnaffected: true;
  readonly fundsAtRiskPreOxide: boolean;
}

/**
 * Evaluates honest operational guidance from a BSC Mainnet EIP-1967 proxy watch report.
 * Only `OXIDE_VERIFIED` (matching an officially published Oxide PoolVault implementation)
 * returns `oxideLive: true` and `fundsAtRiskPreOxide: false`.
 */
export function evaluatePqaiOperationalPosture(report: PqaiWatchReport): PqaiOperationalPosture {
  if (report.state === 'OXIDE_VERIFIED' && report.pqaiSecondVerifierLive) {
    return {
      state: 'OXIDE_VERIFIED',
      oxideLive: true,
      riskLevel: 'hardened-dual-verifier',
      statusBadge: 'OXIDE DUAL-VERIFIER VERIFIED',
      headline:
        'PoolVault EIP-1967 implementation matches an officially published & audited 0xbow Oxide TEE co-verifier address on BSC Mainnet.',
      recommendedVaultPosture:
        'Dual-verifier BN254 + Oxide TEE co-verification is confirmed on PoolVault (0x0Eb4…97ed). Remember Oxide uses hardware TEE trust (not post-quantum); verify client remote attestation before sending encrypted witness payloads.',
      historyPrivacyUnaffected: true,
      fundsAtRiskPreOxide: false,
    };
  }

  if (report.state === 'IMPLEMENTATION_CHANGED_UNVERIFIED') {
    return {
      state: 'IMPLEMENTATION_CHANGED_UNVERIFIED',
      oxideLive: false,
      riskLevel: 'unverified-upgrade',
      statusBadge: 'PROXY IMPLEMENTATION CHANGED · UNVERIFIED',
      headline:
        'One or more 0xbow BSC Mainnet EIP-1967 proxy slots changed from baseline, but the new implementation is NOT yet in Twofold’s verified Oxide release registry.',
      recommendedVaultPosture:
        'Do NOT assume Oxide is active until you independently verify the new implementation hash against 0xbow’s signed audit release notes on BscScan/0xbow.io; keep parked balances minimal.',
      historyPrivacyUnaffected: true,
      fundsAtRiskPreOxide: true,
    };
  }

  if (report.state === 'RPC_UNAVAILABLE') {
    return {
      state: 'RPC_UNAVAILABLE',
      oxideLive: false,
      riskLevel: 'rpc-unavailable',
      statusBadge: 'EIP-1967 RPC CHECK UNAVAILABLE',
      headline:
        'Live BSC Mainnet EIP-1967 storage check failed or returned an empty/zero slot for an upgradeable proxy — status cannot be verified.',
      recommendedVaultPosture:
        'Treat v2 as pre-Oxide single-curve BN254 until a clean RPC check completes. Keep idle parked balances minimal and retry the live check.',
      historyPrivacyUnaffected: true,
      fundsAtRiskPreOxide: true,
    };
  }

  return {
    state: 'BASELINE_UNCHANGED',
    oxideLive: false,
    riskLevel: 'elevated-pre-oxide',
    statusBadge: 'BN254 SINGLE-CURVE ACTIVE · OXIDE AUDIT PENDING',
    headline:
      'v2 uses BN254 Groth16 today and is upgradeable for Oxide (Aztec Labs TEE). Until Oxide activates post-audit, minimize idle parked balances.',
    recommendedVaultPosture:
      'Use short-lived shield → transfer / swap / payout flows rather than long-term vault parking until Oxide activates on BSC Mainnet PoolVault (0x0Eb4…97ed).',
    historyPrivacyUnaffected: true,
    fundsAtRiskPreOxide: true,
  };
}

export interface MainnetProxyBaseline {
  readonly name: string;
  readonly address: Address;
  readonly upgradeable: boolean;
  readonly baselineImplementation: Address;
  readonly pqaiImpact: string;
}

/**
 * Verified baseline of all 6 official 0xbow BSC Mainnet (chain 56) contracts
 * read directly from BSC Mainnet `eth_getStorageAt(address, EIP1967_IMPLEMENTATION_SLOT)`.
 */
export const OXBOW_BSC_MAINNET_PROXIES: readonly MainnetProxyBaseline[] = [
  {
    name: 'PoolVault',
    address: '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed',
    upgradeable: true,
    baselineImplementation: '0x5f89cd5c3610c2ad870b1b33126d209fecdb69c7',
    pqaiImpact:
      'Primary upgradeable target for 0xbow Oxide (Aztec Labs TEE) co-verifier alongside BN254 Groth16.',
  },
  {
    name: 'Entrypoint',
    address: '0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3',
    upgradeable: true,
    baselineImplementation: '0xce641ed02c54b074be5d04ce345d1cedeaaf39ed',
    pqaiImpact:
      'Upgradeable v2 deposit gate & asset configuration (contrasts with immutable frozen v1); monitored for Oxide/verifier rollout.',
  },
  {
    name: 'ASPRegistry',
    address: '0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0',
    upgradeable: true,
    baselineImplementation: '0x046991310b099e86af239d3a4f3ab3e196f24ec7',
    pqaiImpact: 'Association-set root registry; monitors postman & governance upgrades.',
  },
  {
    name: 'Keystore',
    address: '0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71',
    upgradeable: true,
    baselineImplementation: '0x7b915008ffa267271e9e328430fe328ea02c5f04',
    pqaiImpact: 'Nullifying/viewing key tree; monitors auth-policy verifier upgrades.',
  },
  {
    name: 'PrivacyPoolRelay',
    address: '0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461',
    upgradeable: false,
    baselineImplementation: ZERO_IMPL_ADDRESS,
    pqaiImpact: 'Immutable relay contract (non-proxy); PR #10 INTL-06(a) binding requires redeploying relay processor.',
  },
  {
    name: 'RelaySwaps',
    address: '0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8',
    upgradeable: false,
    baselineImplementation: ZERO_IMPL_ADDRESS,
    pqaiImpact: 'Immutable swap relay contract (non-proxy); verified bytecode stays fixed.',
  },
] as const;

export type ProxyWatchEntryStatus =
  | 'BASELINE_UNCHANGED'
  | 'IMPLEMENTATION_CHANGED_UNVERIFIED'
  | 'OXIDE_VERIFIED'
  | 'IMMUTABLE_NON_PROXY'
  | 'RPC_UNAVAILABLE';

export interface ProxyWatchEntry {
  readonly name: string;
  readonly address: Address;
  readonly upgradeable: boolean;
  readonly baselineImplementation: Address;
  readonly currentImplementation: Address | null;
  readonly upgraded: boolean;
  readonly status: ProxyWatchEntryStatus;
  readonly readError?: string;
  readonly pqaiImpact: string;
}

export interface PqaiWatchReport {
  readonly chainId: 56;
  readonly checkedAt: string;
  readonly source: 'live-rpc' | 'baseline-snapshot';
  readonly state: PqaiWatchState;
  readonly targetedRpcCalls: 0;
  readonly publicStorageReads: number;
  readonly rpcErrorsCount: number;
  readonly anyUpgradeDetected: boolean;
  /** True ONLY when PoolVault matches an officially published Oxide implementation (`state === 'OXIDE_VERIFIED'`). */
  readonly pqaiSecondVerifierLive: boolean;
  readonly entries: readonly ProxyWatchEntry[];
}

export interface StorageSlotReader {
  getStorageAt(args: { address: Address; slot: Hex }): Promise<Hex | undefined>;
}

export interface CheckMainnetPqaiOptions {
  /** Override verified official Oxide PoolVault implementation addresses (defaults to VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS). */
  readonly verifiedOxideImplementations?: ReadonlySet<string> | readonly Address[];
}

/**
 * Extracts the lower 20 bytes of a 32-byte EIP-1967 storage slot word as a lowercase address.
 * Returns `null` if the RPC response is missing, empty (`0x`), or malformed hex so empty/failed
 * responses are never misclassified as an implementation change.
 */
export function parseEip1967Implementation(slotHex: Hex | undefined): Address | null {
  if (!slotHex || typeof slotHex !== 'string') return null;
  const trimmed = slotHex.trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(trimmed)) return null;
  const clean = trimmed.slice(2).padStart(64, '0');
  return `0x${clean.slice(-40).toLowerCase()}` as Address;
}

/**
 * Checks all 6 official 0xbow BSC Mainnet contracts for EIP-1967 implementation upgrades
 * using strictly public storage reads (zero user addresses, zero commitments, zero nullifiers).
 *
 * Fail-closed rules:
 * - RPC errors, empty `'0x'` responses, or `0x000…000` on an upgradeable proxy produce `RPC_UNAVAILABLE` (NEVER green).
 * - An unknown non-baseline implementation produces `IMPLEMENTATION_CHANGED_UNVERIFIED` (NEVER green).
 * - ONLY a PoolVault implementation matching `verifiedOxideImplementations` produces `OXIDE_VERIFIED` (green).
 */
export async function checkMainnetPqaiProxies(
  reader: StorageSlotReader,
  opts: CheckMainnetPqaiOptions = {},
): Promise<PqaiWatchReport> {
  const verifiedSet = new Set<string>(
    opts.verifiedOxideImplementations
      ? Array.from(opts.verifiedOxideImplementations, (a) => a.toLowerCase())
      : Array.from(VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS, (a) => a.toLowerCase()),
  );

  const entries = await Promise.all(
    OXBOW_BSC_MAINNET_PROXIES.map(async (item): Promise<ProxyWatchEntry> => {
      let raw: Hex | undefined;
      try {
        raw = await reader.getStorageAt({
          address: item.address,
          slot: EIP1967_IMPLEMENTATION_SLOT,
        });
      } catch (err) {
        return {
          name: item.name,
          address: item.address,
          upgradeable: item.upgradeable,
          baselineImplementation: item.baselineImplementation,
          currentImplementation: null,
          upgraded: false,
          status: 'RPC_UNAVAILABLE',
          readError: err instanceof Error ? err.message : String(err),
          pqaiImpact: item.pqaiImpact,
        };
      }

      const current = parseEip1967Implementation(raw);
      if (current === null) {
        return {
          name: item.name,
          address: item.address,
          upgradeable: item.upgradeable,
          baselineImplementation: item.baselineImplementation,
          currentImplementation: null,
          upgraded: false,
          status: 'RPC_UNAVAILABLE',
          readError: `Invalid or empty EIP-1967 slot response (${String(raw ?? 'undefined')})`,
          pqaiImpact: item.pqaiImpact,
        };
      }

      if (item.upgradeable && current.toLowerCase() === ZERO_IMPL_ADDRESS) {
        return {
          name: item.name,
          address: item.address,
          upgradeable: item.upgradeable,
          baselineImplementation: item.baselineImplementation,
          currentImplementation: current,
          upgraded: false,
          status: 'RPC_UNAVAILABLE',
          readError: 'Zero EIP-1967 implementation slot returned for upgradeable proxy',
          pqaiImpact: item.pqaiImpact,
        };
      }

      const changed = current.toLowerCase() !== item.baselineImplementation.toLowerCase();
      let status: ProxyWatchEntryStatus;
      if (!item.upgradeable) {
        status = changed ? 'IMPLEMENTATION_CHANGED_UNVERIFIED' : 'IMMUTABLE_NON_PROXY';
      } else if (!changed) {
        status = 'BASELINE_UNCHANGED';
      } else if (item.name === 'PoolVault' && verifiedSet.has(current.toLowerCase())) {
        status = 'OXIDE_VERIFIED';
      } else {
        status = 'IMPLEMENTATION_CHANGED_UNVERIFIED';
      }

      return {
        name: item.name,
        address: item.address,
        upgradeable: item.upgradeable,
        baselineImplementation: item.baselineImplementation,
        currentImplementation: current,
        upgraded: changed,
        status,
        pqaiImpact: item.pqaiImpact,
      };
    }),
  );

  const rpcErrorsCount = entries.filter((e) => e.status === 'RPC_UNAVAILABLE').length;
  const anyUpgradeDetected = entries.some((e) => e.upgraded);
  const poolVault = entries.find((e) => e.name === 'PoolVault');

  let state: PqaiWatchState;
  if (rpcErrorsCount > 0) {
    state = 'RPC_UNAVAILABLE';
  } else if (poolVault?.status === 'OXIDE_VERIFIED') {
    state = 'OXIDE_VERIFIED';
  } else if (anyUpgradeDetected) {
    state = 'IMPLEMENTATION_CHANGED_UNVERIFIED';
  } else {
    state = 'BASELINE_UNCHANGED';
  }

  return {
    chainId: 56,
    checkedAt: new Date().toISOString(),
    source: 'live-rpc',
    state,
    targetedRpcCalls: 0,
    publicStorageReads: entries.length,
    rpcErrorsCount,
    anyUpgradeDetected,
    pqaiSecondVerifierLive: state === 'OXIDE_VERIFIED',
    entries,
  };
}

/** Deterministic baseline snapshot for zero-network offline display before live refresh. */
export function getBaselinePqaiWatchReport(): PqaiWatchReport {
  return {
    chainId: 56,
    checkedAt: '2026-12-23T16:00:00Z',
    source: 'baseline-snapshot',
    state: 'BASELINE_UNCHANGED',
    targetedRpcCalls: 0,
    publicStorageReads: OXBOW_BSC_MAINNET_PROXIES.length,
    rpcErrorsCount: 0,
    anyUpgradeDetected: false,
    pqaiSecondVerifierLive: false,
    entries: OXBOW_BSC_MAINNET_PROXIES.map((item) => ({
      name: item.name,
      address: item.address,
      upgradeable: item.upgradeable,
      baselineImplementation: item.baselineImplementation,
      currentImplementation: item.baselineImplementation,
      upgraded: false,
      status: item.upgradeable ? 'BASELINE_UNCHANGED' : 'IMMUTABLE_NON_PROXY',
      pqaiImpact: item.pqaiImpact,
    })),
  };
}

export interface EthbeatComparisonRow {
  readonly dimension: string;
  readonly ethbeatFinding: string;
  readonly defaultPrivacyPoolsV2: string;
  readonly twofoldMitigation: string;
  readonly status: 'CLOSED' | 'MONITORED' | 'MITIGATED';
}

/**
 * Structured comparison against the 2026-12-22 / 12-23 ETHBEAT (L2BEAT) Privacy Pools v2 review.
 */
export const ETHBEAT_COMPARISON_ROWS: readonly EthbeatComparisonRow[] = [
  {
    dimension: 'RPC / IP Leakage on Withdrawal',
    ethbeatFinding: 'Default withdrawal queries Alchemy RPC with user state + client IP simultaneously.',
    defaultPrivacyPoolsV2: '53+ targeted RPC calls (commitments, nullifyingKeys, viewingKeys, per-user cursors) sent over clearnet.',
    twofoldMitigation: 'Local Chain Mirror answers 100% of note/nullifier/Keystore reads locally (0 targeted RPC leaks) + dual-context Nym Mixnet (distinct Deposit/Spend exits).',
    status: 'CLOSED',
  },
  {
    dimension: 'ERC-5564 Relayer Announcement Tampering (INTL-06(a))',
    ethbeatFinding: '0xbow PR #10 (L-A): unchecked ephemeralPubKey/metadata allows relayer or front-runner to permanently lock stealth funds.',
    defaultPrivacyPoolsV2: '128-byte plain PayoutRouting checks only stealthAddress == recipient.',
    twofoldMitigation: 'Ships PR #10 160-byte proof-context announcement binding on Chain-97 + interactive /verify attack lab.',
    status: 'CLOSED',
  },
  {
    dimension: 'Shallow Anonymity Set & Single-Deposit ASP Timing',
    ethbeatFinding: 'Immediate per-deposit ASP root updates + full-amount withdrawals collapse effective anonymity set k_eff -> 1.',
    defaultPrivacyPoolsV2: '55% of BSC mainnet deposits are sole leaves between ASP root updates; no pre-spend k_eff warning.',
    twofoldMitigation: 'Fixed UTC ASP batching (Twofold ASP) + Zero-extra-RPC k_nom vs k_eff monitor (Tutela / arXiv:2510.09433) + full-exit 75% quick-action.',
    status: 'MITIGATED',
  },
  {
    dimension: 'Keystore Viewing Key Trust',
    ethbeatFinding: 'App trusts ASP-provided viewing keys instead of independently checking on-chain Keystore events.',
    defaultPrivacyPoolsV2: 'Relies on ASP metadata without client-side Keystore root verification.',
    twofoldMitigation: 'Reads ViewingKeySet directly from verified Local Chain Mirror + EIP-712 signed Payment Requests.',
    status: 'CLOSED',
  },
  {
    dimension: 'BN254 / PQAI Second-Verifier & Proxy Upgradeability',
    ethbeatFinding: 'EF 12/06 BN254 advisory + 12/31 v1 deposit freeze; upgradeable proxies without on-chain timelock.',
    defaultPrivacyPoolsV2: 'Immutable v1 deposits frozen 2026-12-31; upgradeable v2 auditing Oxide (Aztec Labs TEE) second verifier (single-curve BN254 active until Oxide deploys).',
    twofoldMitigation: 'Targets upgradeable v2, enforces fail-closed 4-state EIP-1967 proxy watching + client-side TEE attestation & EgressPolicy guards (`second-verifier.ts`), and ships a live Chain-97 Forge-a-Proof Dual-Verifier Lab.',
    status: 'MONITORED',
  },
] as const;
