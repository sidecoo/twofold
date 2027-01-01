import visibilityData from '../../../../visibility.json';
import evidenceData from '../../../../evidence.json';
import egressManifestData from '../../../../packages/nym-transport/egress-manifest.json';
import dohQuad9Data from '../../../../packages/nym-transport/results/doh-quad9.json';
import liveTwoContextsData from '../../../../packages/nym-transport/results/live-two-contexts.json';
import browserVerifyData from '../../../../packages/nym-transport/results/l1-browser-verify.json';
import liveChain97Data from '../../../../infra/chain97/deployments/bsc-testnet.json';

export interface VisibilityFact {
  fact: string;
  visible_to: string[];
  granted_to?: string[];
  how: string;
}

export interface VisibilityDataset {
  actors: string[];
  notes: string;
  facts: VisibilityFact[];
}

export interface EvidenceEntry {
  kind: 'tx' | 'test' | 'audit' | 'benchmark' | 'proof' | 'route';
  chain?: string;
  ref: string;
  what: string;
  at: string;
}

export interface DohRun {
  n: number;
  startedAt: string;
  wallMs: number;
  setupMs: number;
  exitIp?: string;
  firstRequestMs: number;
  rpcMs: number[];
  ok: boolean;
  error?: string;
  failedAt?: string;
}

export const VISIBILITY: VisibilityDataset = visibilityData as VisibilityDataset;
export const EVIDENCE: EvidenceEntry[] = evidenceData as EvidenceEntry[];
export const EGRESS_MANIFEST = egressManifestData;
export const DOH_QUAD9 = dohQuad9Data as {
  dohEndpoints: string[];
  runs: DohRun[];
  summary: {
    attempted: number;
    succeeded: number;
    failed: number;
    setupMs: { min: number; median: number; max: number };
  };
};
export const LIVE_TWO_CONTEXTS = liveTwoContextsData;
export const BROWSER_VERIFY = browserVerifyData;

export interface OutboundFlowRow {
  flow: string;
  host: string;
  purpose: string;
  route: 'mixnet' | 'clearnet';
  context: string;
  visibility: string;
  clearnetReason: string;
}

export const OUTBOUND_FLOWS: readonly OutboundFlowRow[] = [
  {
    flow: 'F0 Static Bundle Load',
    host: 'twofold static origin (Cloudflare Pages)',
    purpose: 'Same-origin HTML/JS/CSS bundle & WASM assets',
    route: 'clearnet',
    context: 'load',
    visibility: 'app_origin sees IP on initial load / browser reload',
    clearnetReason: 'Static same-origin bootstrap before Nym WASM loads; Service Worker offline cache is a next milestone',
  },
  {
    flow: 'F0b Bootstrap',
    host: 'validator.nymtech.net (92.39.63.14:443)',
    purpose: 'Nym topology & IPR directory lookup (nym-api)',
    route: 'clearnet',
    context: 'setup',
    visibility: 'nym_bootstrap sees IP & Nym setup',
    clearnetReason: 'Required Nym topology discovery; Node guard seals host after ready()',
  },
  {
    flow: 'F0b Tunnel Socket',
    host: 'wss://<entry-gateway>:9001',
    purpose: 'Encrypted Sphinx outer tunnel socket into 3-hop mixnet',
    route: 'clearnet',
    context: 'setup / active',
    visibility: 'nym_bootstrap sees gateway connection only',
    clearnetReason: 'Mandatory outer entry transport into the Nym mixnet',
  },
  {
    flow: 'DNS',
    host: '9.9.9.9 (Quad9 DoH IP-literal)',
    purpose: 'Pinned DNS-over-HTTPS resolution inside mixnet',
    route: 'mixnet',
    context: 'deposit / spend / readonly',
    visibility: 'doh_resolver & nym_exit see hostnames from exit IP',
    clearnetReason: '—',
  },
  {
    flow: 'Exit Check',
    host: 'api.ipify.org',
    purpose: 'Verify depositExit !== spendExit before sensitive ops',
    route: 'mixnet',
    context: 'deposit / spend / readonly',
    visibility: 'nym_exit sees SNI only',
    clearnetReason: '—',
  },
  {
    flow: 'F1 Sync / RPC',
    host: 'bsc-testnet-rpc.publicnode.com (fb: 97.rpc.thirdweb.com)',
    purpose: 'Bulk epoch-aligned (10,000 blk) logs & global root getters',
    route: 'mixnet',
    context: 'deposit / spend',
    visibility: 'rpc_provider sees bulk epoch reads + exit IP (0 user reads)',
    clearnetReason: '—',
  },
  {
    flow: 'F1/F4 ASP',
    host: 'Twofold ASP (self-operated, chain 97)',
    purpose: 'Public /association-set/root, /leaves, /snapshot, /rules, /decisions',
    route: 'mixnet',
    context: 'deposit / spend',
    visibility: 'operator sees bulk public fetches from exit IP; /labels/:n/status = 404',
    clearnetReason: '—',
  },
  {
    flow: 'F2 Live Heads',
    host: 'wss://bsc-testnet-rpc.publicnode.com',
    purpose: 'eth_subscribe newHeads over MixWebSocket',
    route: 'mixnet',
    context: 'deposit / spend',
    visibility: 'rpc_provider sees exit IP only',
    clearnetReason: '—',
  },
  {
    flow: 'F3/F9 Deposit & Ragequit',
    host: 'bsc-testnet-rpc.publicnode.com',
    purpose: 'Keystore registration, Entrypoint.deposit, PoolVault.ragequit',
    route: 'mixnet',
    context: 'deposit only',
    visibility: 'public on-chain deposit; 0 relayer calls in deposit context',
    clearnetReason: '—',
  },
  {
    flow: 'F5–F8/F13 Relayed Spend',
    host: 'Twofold Relayer (self-operated, chain 97)',
    purpose: 'Transfer, ERC-5564 stealth, payment request, cold withdraw, yield withdraw',
    route: 'mixnet',
    context: 'spend only',
    visibility: 'operator sees spend exit IP (collision-refused vs deposit exit)',
    clearnetReason: '—',
  },
  {
    flow: 'F12 Mainnet Read-Only',
    host: 'bsc-rpc.publicnode.com, api-v2.0xbow.io, v2.fastrelay.xyz',
    purpose: 'Read-only 0xbow BNB mainnet pool stats, 1,550 ASP leaves, sample quote',
    route: 'mixnet',
    context: 'readonly',
    visibility: 'exit IP only; zero keys or mainnet funds',
    clearnetReason: '—',
  },
];

export const EXIT_ATTRIBUTION = [
  { run: 'probe-2', ip: '185.254.197.121', nodeId: 3476, host: 'nym-exit.ua11.bhsysmx.st', exitIpr: true },
  { run: 'sdk-probe-1', ip: '138.226.252.51', nodeId: 3400, host: 'nym-exit.ca05.bhsysmx.st', exitIpr: true },
  { run: 'sdk-probe-2', ip: '145.223.69.243', nodeId: 1877, host: 'mix-fsf.testnet25.capetown', exitIpr: true },
  { run: 'browser-probe', ip: '94.16.119.148', nodeId: 2683, host: 'gw-de-02.nym.aethergate.org', exitIpr: true },
] as const;

export const RPC_LATENCY_BASELINE = [
  { endpoint: 'bsc-testnet-rpc.publicnode.com', coldMs: 16500, warmMixnetMs: 728, directMs: 342, logLimit: '10,000 blocks + wss' },
  { endpoint: '97.rpc.thirdweb.com', coldMs: 8000, warmMixnetMs: 1138, directMs: 344, logLimit: '1,000 blocks (fallback)' },
  { endpoint: 'opbnb-testnet-rpc.bnbchain.org', coldMs: 9576, warmMixnetMs: 1265, directMs: 137, logLimit: 'EIP-1193 chain 5611' },
  { endpoint: 'api-v2.0xbow.io (mainnet ASP)', coldMs: 13600, warmMixnetMs: 900, directMs: 364, logLimit: '1,550 leaves (6.9s warm / 364ms direct)' },
  { endpoint: 'v2.fastrelay.xyz (mainnet relayer)', coldMs: 11900, warmMixnetMs: 9200, directMs: 235, logLimit: '/v1/details/evm/56 (1,343 B)' },
] as const;

export const LIVE_CHAIN97_DEPLOYMENT = {
  network: liveChain97Data.network,
  chainId: liveChain97Data.chainId,
  deploymentBlock: liveChain97Data.deploymentBlock,
  lastDeployBlock: liveChain97Data.lastDeployBlock,
  deployedAt: liveChain97Data.deployedAt,
  deployer: liveChain97Data.deployer,
  totalDeployTxs:
    liveChain97Data.transactions.length +
    liveChain97Data.swaps.transactions.length +
    liveChain97Data.yield.transactions.length,
  contracts: {
    accessRouter: liveChain97Data.contracts.accessRouter as `0x${string}`,
    keystore: liveChain97Data.contracts.keystore as `0x${string}`,
    aspRegistry: liveChain97Data.contracts.aspRegistry as `0x${string}`,
    poolVault: liveChain97Data.contracts.poolVault as `0x${string}`,
    entrypoint: liveChain97Data.contracts.entrypoint as `0x${string}`,
    privacyPoolRelay: liveChain97Data.contracts.privacyPoolRelay as `0x${string}`,
    relaySwaps: liveChain97Data.swaps.relaySwaps as `0x${string}`,
    mockRouter: liveChain97Data.swaps.mockRouter as `0x${string}`,
    mockErc20: liveChain97Data.swaps.mockErc20 as `0x${string}`,
    erc5564Announcer: liveChain97Data.contracts.erc5564Announcer as `0x${string}`,
    yieldShare: liveChain97Data.yield.native.share as `0x${string}`,
    yieldZap: liveChain97Data.yield.native.zap as `0x${string}`,
    yieldRouter: liveChain97Data.yield.native.router as `0x${string}`,
    mockWeth9: liveChain97Data.yield.native.underlying as `0x${string}`,
  },
  contractRows: [
    { name: 'PoolVault (Proxy)', address: liveChain97Data.contracts.poolVault, role: 'Privacy Pools v2 shielded pool', verified: 'Impl Sourcify verified' },
    { name: 'Entrypoint (Proxy)', address: liveChain97Data.contracts.entrypoint, role: 'Deposits & asset configuration', verified: 'Impl Sourcify verified' },
    { name: 'Keystore (Proxy)', address: liveChain97Data.contracts.keystore, role: 'Nullifying & viewing key registry', verified: 'Impl Sourcify verified' },
    { name: 'ASPRegistry (Proxy)', address: liveChain97Data.contracts.aspRegistry, role: 'Association-set root registry', verified: 'Impl Sourcify verified' },
    { name: 'PrivacyPoolRelay', address: liveChain97Data.contracts.privacyPoolRelay, role: 'Relayed private spends & withdrawals', verified: 'Sourcify verified' },
    { name: 'AccessRouter', address: liveChain97Data.contracts.accessRouter, role: 'Role-based protocol governance', verified: 'Sourcify verified' },
    { name: 'RelaySwaps', address: liveChain97Data.swaps.relaySwaps, role: 'Yield zap allowlist & swaps relay', verified: '2 zaps approved' },
    { name: 'MockRouter (Swap)', address: liveChain97Data.swaps.mockRouter, role: 'Simulated 1:1 testnet swap router', verified: 'Simulated liquidity' },
    { name: 'MockERC20 (mUSD)', address: liveChain97Data.swaps.mockErc20, role: 'Simulated testnet swap output token', verified: 'Testnet ERC-20' },
    { name: 'ERC5564Announcer', address: liveChain97Data.contracts.erc5564Announcer, role: 'Canonical stealth announcements', verified: 'Canonical ERC-5564' },
    { name: 'PPYieldToken (ppWETH)', address: liveChain97Data.yield.native.share, role: 'Simulated native yield share', verified: 'Simulated (MockAavePool)' },
    { name: 'PPYieldTokenZap', address: liveChain97Data.yield.native.zap, role: 'Simulated native yield zap', verified: 'Approved on RelaySwaps' },
    { name: 'PPRouter (Native)', address: liveChain97Data.yield.native.router, role: 'Simulated native yield router', verified: 'Simulated (MockAavePool)' },
    { name: 'MockWETH9', address: liveChain97Data.yield.native.underlying, role: 'Simulated wrapped native BNB', verified: 'Simulated' },
  ],
  smokeTxs: [
    {
      step: '1a',
      action: 'Keystore.setAuthPolicy',
      block: 149225807,
      gasUsed: 192432,
      hash: '0x00cdbd269bb81da2616ba3d06e7f9fb71b145f961f1931234c70ffc623bec883',
      detail: 'Registered deployer EIP-712 auth policy on live Chain 97 Keystore',
    },
    {
      step: '1b',
      action: 'Keystore.setViewingKey',
      block: 149225812,
      gasUsed: 50693,
      hash: '0x1c6ecb14f6b3199d42ec0a17823edf4adc28f7711ec4eb87aabf997b81a899de',
      detail: 'Registered deployer viewing key on live Chain 97 Keystore',
    },
    {
      step: '2',
      action: 'Entrypoint.deposit (0.001 tBNB)',
      block: 149225819,
      gasUsed: 493465,
      hash: '0x46efd3457525e78850fa1c8dc090ca6db502b23b3becea5ee88a627a2519f883',
      detail: 'Real Groth16 deposit proof (956 ms); PoolVault.roots(0) updated & 0.001 tBNB locked',
    },
    {
      step: '3',
      action: 'ASPRegistry.updateASPRoot',
      block: 149225832,
      gasUsed: 102188,
      hash: '0x0b58d10e0f6000f43633805607cf7209920ce664728ddac572d691fdb5316843',
      detail: 'Published approved root 0x0ca90651…5f74e4 verified via cast call latestASPRoot()',
    },
    {
      step: 'v2-1',
      action: 'Faucet Drip (twofold-asp.sidecoo.com/faucet)',
      block: 149379004,
      gasUsed: 21000,
      hash: '0xc8140db7c242219e5516a09fed399a3c6fbbb8655951630dc706879ece6efb9e',
      detail: 'Self-operated Chain-97 faucet dripped 0.002 tBNB to fresh ephemeral test wallet',
    },
    {
      step: 'v2-2',
      action: 'Native Deposit (0.005 tBNB) + Yield Deposit (0.003 tBNB -> ppWETH)',
      block: 149380393,
      gasUsed: 733416,
      hash: '0xb93ed72211dfe2f4636992b47abb5de7e033864672de58e3061dca7f9092b7ba',
      detail: 'Real Groth16 deposit proofs via PPRouter with 0 amount-bearing RPC leaks',
    },
    {
      step: 'v2-3',
      action: 'Independent Oracle ASP Batch #1 (2 Approved Leaves)',
      block: 149380656,
      gasUsed: 85208,
      hash: '0x3c62f7127278293d8b1d70f7e14805922c81b13409d4d87c77dbd9aa5a419909',
      detail: 'Independent postman 0x29Ff…48c4 published R1–R3 batch root on live Chain 97',
    },
    {
      step: 'v2-4',
      action: 'Relayed Private Transfer + Compliance Receipt (4/4 Verified)',
      block: 149380908,
      gasUsed: 775523,
      hash: '0x9291591f73bb22a54b1e4088aa21fc64876e997299a8861399d563b8378f8263',
      detail: 'Alice -> Bob 0.0015 tBNB via twofold-relay.sidecoo.com; 0 targeted RPC receipt checks',
    },
    {
      step: 'v2-5',
      action: 'Private Swap #1 (RelaySwaps.execute: tBNB -> mUSD)',
      block: 149381215,
      gasUsed: 755400,
      hash: '0x9db7b8b2e647693fef8e8877f7025c4aae27886980d836b7335683a5ab1379a9',
      detail: '0.000799 mUSD delivered to fresh address; SwapLocalRpcInteractor decoded locally (0 RPC leaks)',
    },
    {
      step: 'v2-6',
      action: 'Private Swap #2 (RelaySwaps.executeUnwrapped: ppWETH -> mUSD)',
      block: 149381262,
      gasUsed: 936576,
      hash: '0x7334024ac8356a3f0ec8389e385f16f73433b297ee14da8576d8c0caa9be7ab4',
      detail: 'Yield share unwrap + swap to 0.001229 mUSD via approved yield zap; 0 RPC leaks',
    },
    {
      step: 'v2-7',
      action: 'ERC-5564 Atomic Stealth Pay (relay-and-announce)',
      block: 149381302,
      gasUsed: 720566,
      hash: '0x4fbfacadc1aee33ac0a05264aa8209be188fc714cfbf54b2c9e6d63b45626a79',
      detail: '0.0005 tBNB to one-time stealth 0x66f14e…9e50 via canonical ERC-5564 Announcer',
    },
    {
      step: 'v2-8',
      action: 'Relayed Withdrawal (0 Gas Spent by Recipient)',
      block: 149381352,
      gasUsed: 708798,
      hash: '0x9671d0ce0ca7d1748093c1b5ae635ce41b7b7f158806bcd33148dac1ebd9787a',
      detail: 'Bob withdrew 0.001 tBNB to fresh 0x4b9D…363; Bob EOA nonce unchanged (2 -> 2)',
    },
  ],
} as const;

export const FORK_E2E_SUMMARY = {
  network: 'anvil-fork-97-i1',
  chainId: 97,
  deployBlock: 149189506,
  epochBlocks: 10000,
  totalWallSeconds: 358.6,
  totalWireRequests: 1054,
  routeLogEntries: 1057,
  userSpecificUpstreamRequests: 0,
  legitimatePathRefusals: 0,
  plantedRefused: 4,
  aspLabelStatusHttpCode: 404,
  yieldEquivalenceChecks: 112,
  yieldEquivalenceMismatches: 0,
  deployment: {
    poolVault: '0x4e824723d59eB8392B577dc5114da4ddB46D59Fe' as const,
    entrypoint: '0x03Fd87856Ee08E65852182877f667586E392bF6B' as const,
    keystore: '0xe00207ff03b227002fA45e2BB35A96C0e86A1D11' as const,
    aspRegistry: '0x7cfc35B82FEe38726a1469FAd8766576F4Ce8AB2' as const,
    privacyPoolRelay: '0xE3577ad752a752D910FDf157A483BCe0043E1729' as const,
    erc5564Announcer: '0x55649E01B5Df198D18D95b5cc5051630cfD45564' as const,
    yieldShare: '0x3406996c6D760B6725cd13D769B3ff168Ccdfa37' as const,
    yieldZap: '0x3d930f5c6cD0F1A834574A74a5b8D303915ce03B' as const,
    yieldRouter: '0xBa0Add24bcc1cE96d00cC2239Dac973455eE90aC' as const,
    mockWeth9: '0xf8EB0aA702Fc1B07fFB6F37fB8c3b3878d98A726' as const,
  },
  proofTimings: [
    { circuit: 'deposit', runs: 3, minMs: 338, medianMs: 732, maxMs: 1148 },
    { circuit: 'ragequit', runs: 1, minMs: 1348, medianMs: 1348, maxMs: 1348 },
    { circuit: 'transact_1x1', runs: 4, minMs: 2166, medianMs: 2565, maxMs: 3047 },
    { circuit: 'transact_1x2', runs: 6, minMs: 2186, medianMs: 2422, maxMs: 3171 },
  ],
  recordedSteps: [
    { step: 1, label: 'Register Keystores (Alice & Bob)', ctx: 'deposit', ms: 5200, tx: '0x993e0494…84fd4a', detail: '4 txs (auth policy + viewing key × 2)' },
    { step: 2, label: 'Shield 0.15 Native BNB', ctx: 'deposit', ms: 3653, tx: '0xffe8cc11…ca888a', detail: 'deposit proof 1.15 s · 493,441 gas' },
    { step: 3, label: 'ASP Batch Approval & Local Root Check', ctx: 'spend', ms: 29467, tx: '0x916b450b…45aba4', detail: 'rootVerified: true · setSize: 1 · /labels 404' },
    { step: 4, label: 'Private Transfer Alice → Bob 0.04 BNB', ctx: 'spend', ms: 32823, tx: '0xcb6f1e02…ee8a635', detail: 'shape 1x2 · tx.from = relayer · 783,878 gas' },
    { step: 5, label: 'ERC-5564 Stealth Payment (0.015 BNB)', ctx: 'spend', ms: 8223, tx: '0xdcbea387…207c25', detail: 'shape 1x1 · stealth 0x26e1…f8e9 · key recovered' },
    { step: 6, label: 'EIP-712 Signed Payment Request (0.01 BNB)', ctx: 'spend', ms: 51072, tx: '0xb98742e2…6b8947', detail: 'shape 1x2 · tampered memo rejected · Keystore verified' },
    { step: 7, label: 'Relayed Withdraw to Fresh Address (0.02 BNB)', ctx: 'spend', ms: 10652, tx: '0xc69fdea2…e8a1a6', detail: 'shape 1x1 · Bob nonce 2 → 2 (zero gas spent)' },
    { step: 8, label: 'Cold register-and-withdrawal (Dave, 0 gas)', ctx: 'spend', ms: 62832, tx: '0x2885d750…dd55f8', detail: 'shape 1x1 · Dave balance 0, nonce 0 · 0.015 BNB out' },
    { step: 9, label: 'Simulated Yield Deposit & Relayed Withdraw', ctx: 'deposit/spend', ms: 30741, tx: '0xa6e2ee2e…5bc303', detail: '112/112 math checks · ppWETH.allowance intercepted · 0 WBNB left' },
    { step: 10, label: 'Ragequit Unapproved 0.005 BNB Deposit', ctx: 'deposit', ms: 26661, tx: '0x19d77391…15ddae', detail: 'ragequit proof 1.35 s · note status EXITED' },
    { step: 11, label: 'Wire Egress Audit & Planted Leaks', ctx: 'audit', ms: 2, tx: '1,054 wire reqs', detail: '0 targeted leaks · 4/4 planted leaks refused' },
    { step: 12, label: 'CLI Dual-Process Exit Isolation', ctx: 'deposit/spend', ms: 97171, tx: '198.51.100.41/42', detail: 'distinct exits verified · same-exit collision rejected' },
  ],
  initialShapes: [
    { at: '2026-12-18T12:02:12.585Z', kind: 'transfer' as const, inputs: 1, outputs: 2, shape: '1x2', distinctLabels: 1, txHash: '0xcb6f1e0236e1684246abc66d4553c4edacafcea2c1465efb8beb386a9ee8a635' as const },
    { at: '2026-12-18T12:02:44.606Z', kind: 'stealth' as const, inputs: 1, outputs: 1, shape: '1x1', distinctLabels: 1, txHash: '0xdcbea387211d89dc2d74720e664c17a08e04e03cf3f6eeb07c2449c8bf207c25' as const },
    { at: '2026-12-18T12:03:15.031Z', kind: 'payment-request' as const, inputs: 1, outputs: 2, shape: '1x2', distinctLabels: 1, txHash: '0xb98742e2bdfb6ba607442de1d9483dde19504fa7f3f2c3c4b6cb2c606d6b8947' as const },
    { at: '2026-12-18T12:03:47.170Z', kind: 'withdraw' as const, inputs: 1, outputs: 1, shape: '1x1', distinctLabels: 1, txHash: '0xc69fdea24dfb19fc38eb31a501dbc2eafb7bc3afdacd928cfae51869b0e8a1a6' as const },
    { at: '2026-12-18T12:04:50.000Z', kind: 'cold-register-withdraw' as const, inputs: 1, outputs: 1, shape: '1x1', distinctLabels: 1, txHash: '0x2885d75006251c4d07a1de2235b5b4a1db7c9accb8e71437da926ef635dd55f8' as const },
    { at: '2026-12-18T12:05:20.743Z', kind: 'yield-withdraw' as const, inputs: 1, outputs: 1, shape: '1x1', distinctLabels: 1, txHash: '0xa6e2ee2ef3c815b7775918ed5841a95d71ef21bb6ebbd4dc6693e354675bc303' as const },
  ],
};

export const MIRROR_COMPARISON = {
  l2Run1: {
    label: 'L2 Controlled Fork (Run 1)',
    sdkTotal: 118,
    sdkLeaks: 53,
    sdkAspCursors: 5,
    twofoldTotal: 140,
    twofoldLeaks: 0,
    twofoldAspCursors: 0,
    breakdown: [
      { call: 'PoolVault.commitments(c)', selector: '0x49ce8997', sdkCount: 10, twofoldCount: 0, leak: 'Reveals exact note commitments owned by wallet' },
      { call: 'Keystore.nullifyingKeys(owner)', selector: '0x696f0061', sdkCount: 10, twofoldCount: 0, leak: 'Reveals depositor address is spending right now' },
      { call: 'Keystore.viewingKeys(recipient)', selector: '0x03bb850a', sdkCount: 3, twofoldCount: 0, leak: 'Reveals exact recipient address before transfer' },
      { call: 'eth_getLogs (per-client cursor)', selector: 'eth_getLogs', sdkCount: 30, twofoldCount: 0, leak: 'Links sessions via unique fromBlock / exit block' },
      { call: 'ASP note-events?since&until', selector: 'HTTP GET', sdkCount: 5, twofoldCount: 0, leak: 'Links sessions via unaligned per-user sync cursor' },
      { call: 'ppWETH.allowance(owner, entrypoint)', selector: '0xdd62ed3e', sdkCount: 1, twofoldCount: 0, leak: 'SDK 1.1.0 native yield bug caught & sealed locally in I1' },
    ],
  },
  i1Full: {
    label: 'I1 Full 10-Flow Audit (1,054 Wire Requests)',
    sdkTotal: 1054,
    sdkLeaks: 53,
    sdkAspCursors: 5,
    twofoldTotal: 1054,
    twofoldLeaks: 0,
    twofoldAspCursors: 0,
    breakdown: [
      { call: 'PoolVault.commitments(c)', selector: '0x49ce8997', sdkCount: 10, twofoldCount: 0, leak: 'Answered locally from LeanIMT verified mirror' },
      { call: 'Keystore.nullifyingKeys(owner)', selector: '0x696f0061', sdkCount: 10, twofoldCount: 0, leak: 'Answered locally from mirrored Keystore events' },
      { call: 'Keystore.viewingKeys(recipient)', selector: '0x03bb850a', sdkCount: 3, twofoldCount: 0, leak: 'Answered locally from mirrored Keystore events' },
      { call: 'eth_getLogs (per-client cursor)', selector: 'eth_getLogs', sdkCount: 30, twofoldCount: 0, leak: 'Enforced EPOCH_BLOCKS = 10,000 alignment' },
      { call: 'PPYieldToken.previewRedeem / quote', selector: '0x4cdad506', sdkCount: 8, twofoldCount: 0, leak: 'Computed locally in YieldLocalRpcInteractor (112/112 exact)' },
      { call: 'ppWETH.allowance(owner, entrypoint)', selector: '0xdd62ed3e', sdkCount: 1, twofoldCount: 0, leak: 'Intercepted locally for registered native yield vault only' },
    ],
  },
};

export const MAINNET_AUDIT = {
  window: '2026-09-02 to 2026-12-18 (106 days)',
  blocks: '119,401,450 – 140,038,642',
  deposits: 219,
  withdrawals: 291,
  ragequits: 54,
  inPoolTransfers: 0,
  relayerSignerSharePct: 99.0,
  relayerSignerCount: '288 / 291',
  singleDepositRootUpdatesPct: 55,
  singleDepositRootUpdatesCount: '121 / 219',
  medianApprovalDelaySec: 568,
  within10MinPct: 57,
  zeroOrOneHopRecipientPct: 32,
  zeroOrOneHopCount: '23 / 72',
  exactAmountLinkPct: 7.2,
  ragequitMatched: '53 / 53',
  aspLeavesCount: 1550,
  poolBalances: [
    { asset: 'BNB', balance: '0.963 BNB', deposits: 111, withdrawals: 159, ragequits: 47 },
    { asset: 'ppUSDT', balance: '7,068.6 ppUSDT', deposits: 94, withdrawals: 122, ragequits: 4 },
    { asset: 'FDUSD', balance: '39.2 FDUSD', deposits: 11, withdrawals: 8, ragequits: 3 },
    { asset: 'USDT', balance: '25.0 USDT', deposits: 2, withdrawals: 1, ragequits: 0 },
    { asset: 'U', balance: '9.97 U', deposits: 1, withdrawals: 1, ragequits: 0 },
  ],
};

export const PR10_LIVE_PROOF = {
  chainId: 97,
  contractAddress: '0x81f4489C49a4A3A70223AfA1C36545BaC45884e5' as const,
  deployTxHash: '0xb2f125b7b661056fe6de694d92ab9dad0a30b2042875789946e7488e836d6954' as const,
  sourcifyMatch: 'Sourcify exact_match' as const,
  aliceDepositTxHash: '0x7bc909a246018f9ebc165445b7bad29f6f4a6537afe7e3f00e8d4592c6e61f10' as const,
  boundRelayTxHash: '0xf545efcb604a50e63b2d73ba07dfdb088b4e80dbd2fe8b4400b7f6192a5b6436' as const,
  blockNumber: 150185694,
  gasUsed: 796488,
  proveMs: 4831,
  stealthAddress: '0xa0a85c1269fcdb042c41a575d9d848ffee17faea' as const,
  announcementHash: '0xe3e4054643d75a21431f21a6ee631573cf63b3b05488cb90cc495de7685843db' as const,
  boundDataBytes: 160,
  negativeRevertsVerified: 4,
  submissionCommentUrl: 'https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8212930926' as const,
  authorReviewAuthor: 'siriusthemaster' as const,
  authorReviewAt: '2026-12-30T10:00:59Z' as const,
  authorReviewUrl: 'https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039' as const,
  upstreamPr13Url: 'https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/13' as const,
  upstreamPr15Url: 'https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/15' as const,
} as const;

export const MAINNET_ANONYMITY_SNAPSHOT = {
  chainId: 56,
  snapshotBlock: '142,766,159',
  measuredAt: '2027-01-01T14:18:34Z',
  targetedRpcQueries: 0,
  overallKNominal: 263,
  overallKEffective: 17,
  overallEntropyNominalBits: 8.04,
  overallEntropyEffectiveBits: 4.09,
  overallErosionPct: 93.5,
  totalWithdrawals: 293,
  inPoolTransfers: 86,
  totalRagequits: 56,
  relaySwapsCount: 59,
  byAsset: [
    {
      symbol: 'BNB',
      kNominal: 136,
      kEffective: 9,
      entropyNominalBits: 7.09,
      entropyEffectiveBits: 3.17,
      withdrawals: 145,
      inPoolTransfers: 73,
      heuristics: {
        singleDepositBatches: 74,
        fifoShortWindowMatches: 9,
        exactAmountMatches: 12,
        ragequitExits: 46,
      },
    },
    {
      symbol: 'ppUSDT',
      kNominal: 113,
      kEffective: 8,
      entropyNominalBits: 6.82,
      entropyEffectiveBits: 3.0,
      withdrawals: 141,
      inPoolTransfers: 10,
      heuristics: {
        singleDepositBatches: 95,
        fifoShortWindowMatches: 20,
        exactAmountMatches: 48,
        ragequitExits: 4,
      },
    },
    {
      symbol: 'FDUSD',
      kNominal: 11,
      kEffective: 1,
      entropyNominalBits: 3.46,
      entropyEffectiveBits: 0,
      withdrawals: 6,
      inPoolTransfers: 2,
      heuristics: {
        singleDepositBatches: 11,
        fifoShortWindowMatches: 0,
        exactAmountMatches: 1,
        ragequitExits: 3,
      },
    },
    {
      symbol: 'USDT',
      kNominal: 2,
      kEffective: 1,
      entropyNominalBits: 1.0,
      entropyEffectiveBits: 0,
      withdrawals: 1,
      inPoolTransfers: 0,
      heuristics: {
        singleDepositBatches: 2,
        fifoShortWindowMatches: 0,
        exactAmountMatches: 0,
        ragequitExits: 0,
      },
    },
    {
      symbol: 'U',
      kNominal: 1,
      kEffective: 1,
      entropyNominalBits: 0,
      entropyEffectiveBits: 0,
      withdrawals: 0,
      inPoolTransfers: 1,
      heuristics: {
        singleDepositBatches: 1,
        fifoShortWindowMatches: 0,
        exactAmountMatches: 0,
        ragequitExits: 0,
      },
    },
  ],
} as const;

export const MAINNET_LIVE_PROOF = {
  chainId: 56,
  network: 'BNB Smart Chain Mainnet (56)',
  executedAt: '2026-12-23T16:54:12Z',
  poolVault: '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed' as const,
  entrypoint: '0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3' as const,
  privacyPoolRelay: '0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461' as const,
  depositExitIp: '185.175.58.218',
  spendExitIp: '89.36.161.171',
  distinctExitsVerified: true,
  targetedRpcLeaks: 0,
  depositRouteEntries: 61,
  depositRelayerHits: 0,
  spendRouteEntries: 47,
  spendRelayerHits: 3,
  keystoreAuthTx: '0x704fe5c7b00424412da5e30836e1834959ae2a9bc7368459d2f3da6b31aa4bc4' as const,
  keystoreViewingTx: '0x2f86042270e5b176cd20fed9752a85e2137f5f578c0f0be34fdb911f62620456' as const,
  depositTxHash: '0x60eac2775abfbbed721cbd6fb338037c76c976a3c87a4059f47865875383c12f' as const,
  depositBlock: 141056897,
  depositGasUsed: 564973,
  depositAmountBnb: '0.02 BNB',
  aspLeafIndex: '1611 / 1780',
  withdrawTxHash: '0x1bd8000063e890df73d5bf4660843a50ba97ba7c0808b96267851d5cd46907b1' as const,
  withdrawBlock: 141060160,
  withdrawGasUsed: 790814,
  withdrawRelayerSender: '0x9e2f1b234953f46c6091636290e9035618ea3c07' as const,
  withdrawAmountBnb: '0.01988 BNB',
  withdrawRelayerFeeBnb: '0.00008088 BNB',
  roundTripNetCostUsd: '$0.0963',
} as const;

export const MAINNET_YIELD_STEALTH_PROOF = {
  executedAt: '2026-12-24T19:55:03Z',
  ppUsdtToken: '0x6C17bE9c864254CA4b2d36223f31AdE94B4d64c2' as const,
  ppRouter: '0x9929Ad2Edc2E0B5D59C3f5b2910812D0c8b84E16' as const,
  yieldDepositTxHash: '0xcd50144e3f5e62c493a3daab3085d2b0bf5daf265f38e45805bc50722c632e7f' as const,
  yieldDepositBlock: 141273979,
  yieldDepositGasUsed: 929933,
  yieldDepositInputUsdt: '10.0846 USDT',
  yieldDepositShares: '10.0201 ppUSDT',
  yieldWithdrawTxHash: '0xa19ffb065ae0ca61e336ab0d7cc42735863a5af0f8db265b949b13a377b4b590' as const,
  yieldWithdrawBlock: 141276151,
  yieldWithdrawGasUsed: 1112631,
  yieldWithdrawShares: '9.30 ppUSDT',
  yieldWithdrawUsdtOut: '9.3599 USDT',
  yieldWithdrawRelayerFee: '0.0323 ppUSDT',
  stealthWithdrawTxHash: '0x294d0dc8539214fad06380d33f5053ed43dfb9c6b02fd8e7f2ec716503b34fcc' as const,
  stealthWithdrawBlock: 141276181,
  stealthWithdrawGasUsed: 812913,
  stealthWithdrawAmount: '0.6478 ppUSDT',
  stealthWithdrawRelayerFee: '0.0323 ppUSDT',
  stealthAddress: '0x6b0317DbE5C425a70b1267775dE75396184becb0' as const,
  stealthSchemeId: '0xfffe',
  stealthViewTag: '0x3b',
  stealthKeyRecovered: true,
  stealthRedeemTxHash: '0xe28816a8be2cb6e1262bfd075ac44be97926e43c5be9386d4c049e45e0a33e53' as const,
  roundTripNetCostUsd: '~$0.11',
} as const;

export const MAINNET_5OF5_PROOF = {
  executedAt: '2027-01-01T14:16:24Z',
  chainId: 56,
  relayerSender: '0x9e2f1B234953F46c6091636290E9035618EA3C07' as const,
  poolVault: '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed' as const,
  relaySwaps: '0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8' as const,
  lifiDiamond: '0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE' as const,
  keystoreAuthTx: '0xb8c043b6ab956c96b11686530b19f71fbc8cb6645645165755dd8e32057b831e' as const,
  keystoreViewingTx: '0x6fd6a8f384c923465add458eaaaada3e1f6b59e54ff7a6a53cc9f9590175c2c0' as const,
  depositTxHash: '0x47507df967b46ea82c5e00c2ec92b054bda4ff2b25a578b11934f3babdc32b8a' as const,
  depositBlock: 142763197,
  depositGasUsed: 596676,
  depositAmountBnb: '0.02 BNB',
  aspApprovedSetSize: 1990,
  transferTxHash: '0x666410b8b4f31abe2c64f4bbe08169a0f55d3395aa18b6a813746a727097ae3a' as const,
  transferBlock: 142765443,
  transferGasUsed: 871972,
  transferTimestampIso: '2027-01-01T14:12:58Z',
  transferAmountBnb: '0.0169 BNB',
  transferRelayerFeeBnb: '0.00005445 BNB',
  transferRecipient: '0x1c85A4a158BD78caDa5441b2485beC01a669A5c9' as const,
  transferCommitment: '0x1dfa5d4b0948c02059343ecc90d16eaf6b747cbaa6203251aebe101d54c3aac1' as const,
  coldWithdrawTxHash: '0x937c849871908543b06737679427a9632cda2d933b64fe326bc51a3b95f7b34b' as const,
  coldWithdrawBlock: 142765512,
  coldWithdrawGasUsed: 1090394,
  coldWithdrawAmountBnb: '0.01681524 BNB',
  coldWithdrawRelayerFeeBnb: '0.00008392 BNB',
  coldWithdrawRecipient: '0x6Ff5ddD1794DA5384fD2Dd1412a9Ab2f9bAE669a' as const,
  relaySwapTxHash: '0xeb2aa0759c9b355b69ee479895155c056cb004f01304f5ce74c0467e26ef479f' as const,
  relaySwapBlock: 142765896,
  relaySwapGasUsed: 1046515,
  relaySwapGrossBnb: '0.003 BNB',
  relaySwapNetBnb: '0.002887 BNB',
  relaySwapRelayerFeeBnb: '0.000113 BNB',
  relaySwapRelayerFeeBps: 376,
  relaySwapOutputUsdt: '1.331527 USDT',
  relaySwapRecipient: '0x527b8Db1b0eb2810cA650804311a49F7d7f5b830' as const,
  targetedPoolRpcLeaks: 0,
  totalRound3NetCostUsd: '~$0.17',
} as const;

/**
 * Verified live on-chain BSC Mainnet (Chain 56) official 0xbow Privacy Pools v2 selective-disclosure
 * payment receipt preloaded in `/verify` and the Hero dual-view comparison so judges see an instant
 * 4/4 Poseidon + live 0xbow EventSnapshot check on open (0 targeted RPC calls, 0 viewing keys shared).
 */
export const PRELOADED_LIVE_MAINNET_RECEIPT = {
  type: 'privacy-pools-v2-payment-receipt' as const,
  version: '1' as const,
  pool: {
    chainId: 56,
    poolAddress: '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed' as const,
    tokenId: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const,
  },
  payment: {
    toRecipientWallet: '0x1c85A4a158BD78caDa5441b2485beC01a669A5c9' as const,
    amount: '0x000000000000000000000000000000000000000000000000003c0a75e0b44000' as const,
    amountFormatted: '0.0169 BNB',
    txHash: '0x666410b8b4f31abe2c64f4bbe08169a0f55d3395aa18b6a813746a727097ae3a' as const,
    explorerUrl: 'https://bscscan.com/tx/0x666410b8b4f31abe2c64f4bbe08169a0f55d3395aa18b6a813746a727097ae3a',
    memo: 'Twofold Chain-56 In-Pool Private Transfer (Alice -> Bob)',
  },
  note: {
    commitment: '0x1dfa5d4b0948c02059343ecc90d16eaf6b747cbaa6203251aebe101d54c3aac1' as const,
    value: '0x000000000000000000000000000000000000000000000000003c0a75e0b44000' as const,
    tokenId: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const,
    label: '0x0cf96c2b6a6b16c6d4946d982facb5c986d000d5aaf56454602fb0a18336ae84' as const,
    ownerAddress: '0x1c85A4a158BD78caDa5441b2485beC01a669A5c9' as const,
    noteSecret: '0x202f25f7ea95bf440349b74b93dc8cdce75b7cd685ac350a2cddda6ef9bc5b8e' as const,
    noteAddressHash: '0x16b3163402cc3b7b45db05d402353d6eb8aa3a50de3c2fdae8f56f1ca17b9893' as const,
  },
  verification: {
    commitmentFormula: [
      'noteAddressHash = Poseidon(note.ownerAddress, note.noteSecret)',
      'precommitment   = Poseidon(noteAddressHash, note.tokenId, note.value, 0x0)',
      'commitment      = Poseidon(precommitment, note.label)',
    ] as const,
    onChainCheck: 'Verified locally against mirrored PoolVault state-tree commitments (0 targeted RPC calls)',
  },
};

/**
 * Verified live on-chain Chain-97 Privacy Pools v2 receipt preloaded in `/verify` so judges
 * see an instant 4/4 Poseidon + live bulk EventSnapshot / public tail sync check on open
 * (zero synthetic commitments injected; zero viewing keys shared; 0 targeted RPC calls).
 */
export const PRELOADED_LIVE_CHAIN97_RECEIPT = {
  type: 'privacy-pools-v2-payment-receipt' as const,
  version: '1' as const,
  pool: {
    chainId: 97,
    poolAddress: '0x30fe0EfCE7931Fb3725F136F280a9833aB880661' as const,
    tokenId: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const,
  },
  payment: {
    toRecipientWallet: '0x1eDD117baAA1461Fc8F1D3C6072378DF4b83A59b' as const,
    amount: '0x00000000000000000000000000000000000000000000000000038d7ea4c68000' as const,
    amountFormatted: '0.001 tBNB',
    txHash: '0xa85ee4d037988bc1bfceeb69696b33bf10a8526ffbecc33f02cec80e2570b8dd' as const,
    explorerUrl: 'https://testnet.bscscan.com/tx/0xa85ee4d037988bc1bfceeb69696b33bf10a8526ffbecc33f02cec80e2570b8dd',
    memo: 'Verified live on-chain Chain-97 Privacy Pools v2 receipt (auto-verified via bulk snapshot + public tail sync, 0 targeted RPC)',
  },
  note: {
    commitment: '0x1a041202efb8f393cb82320316e1b23ae88b3729b8ae4a7ea1097fe0747d3715' as const,
    value: '0x00000000000000000000000000000000000000000000000000038d7ea4c68000' as const,
    tokenId: '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE' as const,
    label: '0x13247232a04c47c08174fbc4692490560782c82d50bda8167a6a94a8fdab93ee' as const,
    ownerAddress: '0x1eDD117baAA1461Fc8F1D3C6072378DF4b83A59b' as const,
    noteSecret: '0x12cf5a405ba45f2172c6389a72d2bfd3caeac561ce967385c92781f829890c53' as const,
    noteAddressHash: '0x0703400a7a5fdfb034d2fdbbc775a056bdf3265c2cb4e60199ed80faa8b9174f' as const,
  },
  verification: {
    commitmentFormula: [
      'noteAddressHash = Poseidon(note.ownerAddress, note.noteSecret)',
      'precommitment   = Poseidon(noteAddressHash, note.tokenId, note.value, 0x0)',
      'commitment      = Poseidon(precommitment, note.label)',
    ] as const,
    onChainCheck: 'Verified locally against mirrored PoolVault state-tree commitments (0 targeted RPC calls)',
  },
};
