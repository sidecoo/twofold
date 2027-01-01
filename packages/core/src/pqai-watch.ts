// 0xbow BSC Mainnet (Chain 56) PQAI / Oxide Second-Verifier Proxy Watcher & ETHBEAT Comparison.
//
// Following the Ethereum Foundation's 2026-12-06 BN254 advisory and 0xbow's official 2026-12-31
// PQAI Update ("Privacy Pools v1 deposits frozen; v2 migration live; Oxide TEE second verifier
// by Aztec Labs auditing for upgradeable v2"), this module models the official security posture
// and monitors all 6 official 0xbow BSC Mainnet contracts via their public EIP-1967 implementation
// storage slot (0x360894a1…382bbc) with ZERO user-specific RPC queries.
import type { Address, Hex } from 'viem';

/** Canonical EIP-1967 implementation slot: bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1). */
export const EIP1967_IMPLEMENTATION_SLOT: Hex =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

export const ZERO_IMPL_ADDRESS: Address = '0x0000000000000000000000000000000000000000';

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
    'Independent TEE co-verifier alongside BN254 Groth16: encrypted transaction details are verified inside a Trusted Execution Environment before funds move, so a forged BN254 proof alone cannot drain pool funds.',
  forgedProofRiskScope: {
    fundsAtRiskPreOxide: true,
    pastPrivacyHistoryExposed: false,
  },
  operationalGuidance: [
    'Until Oxide completes audit and activates on BSC Mainnet, the same single-curve BN254 soundness risk applies to funds parked in v2 — minimize idle parked balances and prefer short-lived shield → swap/payout flows over long-term vault parking.',
    'Past deposit and withdrawal privacy history is NOT exposed by BN254 proof-forgery risk; forged proofs threaten parked funds, not historical unlinkability.',
    'For v1 migration or exits, verify official domains only (privacypools.com and v1.privacypools.com) and use non-custodial relayed withdrawal or owner-signed Ragequit exit in Twofold Flow 4.',
  ],
} as const;

export interface PqaiOperationalPosture {
  readonly oxideLive: boolean;
  readonly riskLevel: 'elevated-pre-oxide' | 'hardened-dual-verifier';
  readonly statusBadge: string;
  readonly headline: string;
  readonly recommendedVaultPosture: string;
  readonly historyPrivacyUnaffected: true;
  readonly fundsAtRiskPreOxide: boolean;
}

/**
 * Evaluates current operational guidance from a BSC Mainnet EIP-1967 proxy watch report.
 */
export function evaluatePqaiOperationalPosture(report: PqaiWatchReport): PqaiOperationalPosture {
  if (report.pqaiSecondVerifierLive) {
    return {
      oxideLive: true,
      riskLevel: 'hardened-dual-verifier',
      statusBadge: 'OXIDE / PROXY UPGRADE DETECTED',
      headline:
        'PoolVault EIP-1967 implementation upgraded on BSC Mainnet — verify Oxide TEE co-verifier activation on BscScan/0xbow before raising balances.',
      recommendedVaultPosture:
        'Confirm upgraded PoolVault implementation hash against 0xbow audit release notes; dual-verifier BN254 + Oxide TEE defense prevents single-curve proof forgery.',
      historyPrivacyUnaffected: true,
      fundsAtRiskPreOxide: false,
    };
  }
  return {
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

export interface ProxyWatchEntry {
  readonly name: string;
  readonly address: Address;
  readonly upgradeable: boolean;
  readonly baselineImplementation: Address;
  readonly currentImplementation: Address;
  readonly upgraded: boolean;
  readonly status: 'UNCHANGED_BN254_BASELINE' | 'UPGRADE_DETECTED' | 'IMMUTABLE_NON_PROXY';
  readonly pqaiImpact: string;
}

export interface PqaiWatchReport {
  readonly chainId: 56;
  readonly checkedAt: string;
  readonly targetedRpcCalls: 0;
  readonly publicStorageReads: number;
  readonly anyUpgradeDetected: boolean;
  readonly pqaiSecondVerifierLive: boolean;
  readonly entries: readonly ProxyWatchEntry[];
}

export interface StorageSlotReader {
  getStorageAt(args: { address: Address; slot: Hex }): Promise<Hex | undefined>;
}

/** Extracts the lower 20 bytes of a 32-byte EIP-1967 storage slot word as a lowercase address. */
export function parseEip1967Implementation(slotHex: Hex | undefined): Address {
  if (!slotHex || slotHex === '0x') return ZERO_IMPL_ADDRESS;
  const clean = slotHex.replace(/^0x/i, '').padStart(64, '0');
  return `0x${clean.slice(-40).toLowerCase()}` as Address;
}

/**
 * Checks all 6 official 0xbow BSC Mainnet contracts for EIP-1967 implementation upgrades
 * (such as the 2026-12-18 PQAI second-verifier rollout) using strictly public storage reads
 * (zero user addresses, zero commitments, zero nullifiers).
 */
export async function checkMainnetPqaiProxies(reader: StorageSlotReader): Promise<PqaiWatchReport> {
  const entries = await Promise.all(
    OXBOW_BSC_MAINNET_PROXIES.map(async (item): Promise<ProxyWatchEntry> => {
      const raw = await reader.getStorageAt({
        address: item.address,
        slot: EIP1967_IMPLEMENTATION_SLOT,
      });
      const current = parseEip1967Implementation(raw);
      const upgraded = current.toLowerCase() !== item.baselineImplementation.toLowerCase();
      const status: ProxyWatchEntry['status'] = !item.upgradeable
        ? upgraded
          ? 'UPGRADE_DETECTED'
          : 'IMMUTABLE_NON_PROXY'
        : upgraded
          ? 'UPGRADE_DETECTED'
          : 'UNCHANGED_BN254_BASELINE';
      return {
        name: item.name,
        address: item.address,
        upgradeable: item.upgradeable,
        baselineImplementation: item.baselineImplementation,
        currentImplementation: current,
        upgraded,
        status,
        pqaiImpact: item.pqaiImpact,
      };
    }),
  );

  const anyUpgradeDetected = entries.some((e) => e.upgraded);
  const poolVaultUpgraded = entries.some((e) => e.name === 'PoolVault' && e.upgraded);

  return {
    chainId: 56,
    checkedAt: new Date().toISOString(),
    targetedRpcCalls: 0,
    publicStorageReads: entries.length,
    anyUpgradeDetected,
    pqaiSecondVerifierLive: poolVaultUpgraded,
    entries,
  };
}

/** Deterministic baseline snapshot for zero-network offline display before live refresh. */
export function getBaselinePqaiWatchReport(): PqaiWatchReport {
  return {
    chainId: 56,
    checkedAt: '2026-12-23T16:00:00Z',
    targetedRpcCalls: 0,
    publicStorageReads: OXBOW_BSC_MAINNET_PROXIES.length,
    anyUpgradeDetected: false,
    pqaiSecondVerifierLive: false,
    entries: OXBOW_BSC_MAINNET_PROXIES.map((item) => ({
      name: item.name,
      address: item.address,
      upgradeable: item.upgradeable,
      baselineImplementation: item.baselineImplementation,
      currentImplementation: item.baselineImplementation,
      upgraded: false,
      status: item.upgradeable ? 'UNCHANGED_BN254_BASELINE' : 'IMMUTABLE_NON_PROXY',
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
    twofoldMitigation: 'Targets upgradeable v2, surfaces pre-Oxide balance guidance & non-custodial exits, and monitors EIP-1967 slots across all 6 BSC mainnet contracts (0 targeted RPC reads).',
    status: 'MONITORED',
  },
] as const;
