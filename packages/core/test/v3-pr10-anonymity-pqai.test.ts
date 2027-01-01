import { NATIVE_ASSET_ADDRESS, NoteStatus, type Address, type Hex, type Note } from '@0xbow/privacy-pools-v2-sdk';
import { describe, expect, it, vi } from 'vitest';
import { EgressRefused } from '../../nym-transport/src/index.ts';
import {
  BOUND_PAYOUT_ROUTING_LENGTH,
  BSC_MAINNET_READONLY_PROFILE,
  CHAIN97_DUAL_VERIFIER_LAB,
  DUAL_VERIFIER_LAB_DISCLAIMER,
  DUAL_VERIFIER_LAB_ERROR_SELECTOR,
  EIP1967_IMPLEMENTATION_SLOT,
  ETHBEAT_COMPARISON_ROWS,
  MAX_RELAY_BATCH,
  OXBOW_BSC_MAINNET_PROXIES,
  OXBOW_PQAI_DEC31_ADVISORY,
  PAYOUT_ROUTING_LENGTH,
  PR10_ERROR_SELECTORS,
  PR10_ERROR_SIGNATURES,
  SecondVerifierRefusalError,
  VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS,
  WRONG_EPHEMERAL_PUBKEY,
  assertSecondVerifierEndpointAllowed,
  checkMainnetPqaiProxies,
  checkPr10RelayCall,
  checkLabelReuseForRecipient,
  clearRelayerDetailsCache,
  computeAnnouncementHash,
  computeAnonymityReportFromSnapshot,
  computeEffectiveAnonymitySet,
  createProfileEgressPolicy,
  decodePayoutData,
  encodeBoundPayoutData,
  encodePlainPayoutData,
  evaluatePqaiOperationalPosture,
  evaluateSpendPrivacyAdvisory,
  fetchRelayerDetailsWithRetry,
  getBaselinePqaiWatchReport,
  hexByteLength,
  parseEip1967Implementation,
  planBatchWithdrawal,
  prepareWitnessForSecondVerifier,
  selectNotesForSpend,
  simulateForgeProofLabOffline,
  simulateIntL06aAttack,
  type BoundAnnouncement,
  type PayoutRouting,
  type SecondVerifierAttestation,
} from '../src/index.ts';

describe('0xbow PR #10 (INTL-06(a)) ERC-5564 Proof-Context Announcement Binding', () => {
  const payout: PayoutRouting = {
    recipient: '0xF236126F35184De906A7Cdeb00432a682F8352F4',
    feeRecipient: '0x9e2f1B234953F46c6091636290E9035618EA3C07',
    feeAmount: 80_800_000_000_000n,
    nativeGas: 0n,
  };

  const announcement: BoundAnnouncement = {
    schemeId: 1n,
    stealthAddress: '0xF236126F35184De906A7Cdeb00432a682F8352F4',
    ephemeralPubKey: '0x0379cc9a6af9d816bc02cdad69aea1eb9f55b43e5fa0331e86f99c3698442d555d',
    metadata: '0xc1',
  };

  it('encodes 128-byte plain and 160-byte PR #10 bound payout data cleanly', () => {
    const plain = encodePlainPayoutData(payout);
    expect(hexByteLength(plain)).toBe(PAYOUT_ROUTING_LENGTH);
    const decodedPlain = decodePayoutData(plain);
    expect(decodedPlain.mode).toBe('plain');
    expect(decodedPlain.payout.recipient.toLowerCase()).toBe(payout.recipient.toLowerCase());
    expect(decodedPlain.announcementHash).toBeUndefined();

    const bound = encodeBoundPayoutData(payout, announcement);
    expect(hexByteLength(bound.data)).toBe(BOUND_PAYOUT_ROUTING_LENGTH);
    expect(bound.announcementHash).toBe(computeAnnouncementHash(announcement));

    const decodedBound = decodePayoutData(bound.data);
    expect(decodedBound.mode).toBe('bound');
    expect(decodedBound.announcementHash).toBe(bound.announcementHash);
  });

  it('rejects malformed payout lengths with PrivacyPoolRelay_AnnouncementRequired', () => {
    const bad = `${encodePlainPayoutData(payout)}deadbeef` as Hex;
    expect(() => decodePayoutData(bad)).toThrow(PR10_ERROR_SIGNATURES.announcementRequired);
    const res = checkPr10RelayCall({
      fn: 'relayAndAnnounce',
      proofData: bad,
      announcement,
    });
    expect(res.accepted).toBe(false);
    expect(res.errorSelector).toBe(PR10_ERROR_SELECTORS.announcementRequired);
  });

  it('accepts honest bound relayAndAnnounce and rejects every INTL-06(a) tamper vector', () => {
    const honest = simulateIntL06aAttack('honest');
    expect(honest.upstreamOutcome.accepted).toBe(true);
    expect(honest.twofoldPr10Outcome.accepted).toBe(true);
    expect(honest.twofoldPr10Outcome.fundsLocked).toBe(false);

    // 1. Swapped ephemeralPubKey
    const swapKey = simulateIntL06aAttack('swap-ephemeral-key');
    expect(swapKey.upstreamOutcome.accepted).toBe(true);
    expect(swapKey.upstreamOutcome.fundsLocked).toBe(true);
    expect(swapKey.twofoldPr10Outcome.accepted).toBe(false);
    expect(swapKey.twofoldPr10Outcome.errorSignature).toBe(PR10_ERROR_SIGNATURES.announcementNotBound);
    expect(swapKey.twofoldPr10Outcome.nullifierSpent).toBe(false);

    // 2. Corrupted metadata / view tag
    const swapMeta = simulateIntL06aAttack('swap-metadata');
    expect(swapMeta.upstreamOutcome.fundsLocked).toBe(true);
    expect(swapMeta.twofoldPr10Outcome.accepted).toBe(false);
    expect(swapMeta.twofoldPr10Outcome.errorSignature).toBe(PR10_ERROR_SIGNATURES.announcementNotBound);

    // 3. Altered schemeId
    const swapScheme = simulateIntL06aAttack('swap-scheme');
    expect(swapScheme.upstreamOutcome.fundsLocked).toBe(true);
    expect(swapScheme.twofoldPr10Outcome.accepted).toBe(false);
    expect(swapScheme.twofoldPr10Outcome.errorSignature).toBe(PR10_ERROR_SIGNATURES.announcementNotBound);

    // 4. Skip announcement through plain relay()
    const skip = simulateIntL06aAttack('skip-announcement');
    expect(skip.upstreamOutcome.accepted).toBe(true);
    expect(skip.upstreamOutcome.fundsLocked).toBe(true);
    expect(skip.twofoldPr10Outcome.accepted).toBe(false);
    expect(skip.twofoldPr10Outcome.errorSignature).toBe(PR10_ERROR_SIGNATURES.announcementRequired);

    // 5. Strip 32-byte commitment from TransactParams.data
    const strip = simulateIntL06aAttack('strip-commitment');
    expect(strip.twofoldPr10Outcome.accepted).toBe(false);
    expect(strip.twofoldPr10Outcome.errorSignature).toBe(PR10_ERROR_SIGNATURES.proofContextMismatch);
  });

  it('rejects bound payout data on registerAndRelay and relayBatch as well', () => {
    const { data } = encodeBoundPayoutData(payout, announcement);
    for (const fn of ['relay', 'registerAndRelay', 'relayBatch'] as const) {
      const out = checkPr10RelayCall({ fn, proofData: data });
      expect(out.accepted).toBe(false);
      expect(out.errorSignature).toBe(PR10_ERROR_SIGNATURES.announcementRequired);
    }
    const swapped = { ...announcement, ephemeralPubKey: WRONG_EPHEMERAL_PUBKEY };
    const outAnn = checkPr10RelayCall({ fn: 'relayAndAnnounce', proofData: data, announcement: swapped });
    expect(outAnn.accepted).toBe(false);
    expect(outAnn.errorSignature).toBe(PR10_ERROR_SIGNATURES.announcementNotBound);
  });
});

describe('SDK 1.2.0 / PrivacyPoolRelay MAX_BATCH = 10 Withdrawal Batch Planner', () => {
  const makeNote = (i: number, valueWei: bigint, label: Hex): Note =>
    ({
      commitment: `0x${i.toString(16).padStart(64, '0')}` as Hex,
      label,
      value: valueWei.toString(),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    }) as unknown as Note;

  it('packs 24 notes into 12 proofs split across 2 sequential relayBatch waves (10 + 2 <= MAX_BATCH)', () => {
    const labelA = `0x${'aa'.repeat(32)}` as Hex;
    const notes = Array.from({ length: 24 }, (_, i) => makeNote(i + 1, 10_000_000_000_000_000n, labelA));
    const plan = planBatchWithdrawal({
      notes,
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      targetAmountWei: 240_000_000_000_000_000n,
      maxInputsPerProof: 2,
    });

    expect(plan.maxBatchSize).toBe(MAX_RELAY_BATCH);
    expect(plan.totalProofs).toBe(12);
    expect(plan.waves.length).toBe(2);
    expect(plan.waves[0]!.slices.length).toBe(10);
    expect(plan.waves[0]!.usesRelayBatch).toBe(true);
    expect(plan.waves[1]!.slices.length).toBe(2);
    expect(plan.distinctLabels).toBe(1);
    expect(plan.warnings.some((w) => w.includes('MAX_BATCH'))).toBe(true);
    expect(plan.estimatedSingleTxGasSavedPct).toBeGreaterThan(0);
  });

  it('prefers single-label coverage over multi-label mixing', () => {
    const labelA = `0x${'11'.repeat(32)}` as Hex;
    const labelB = `0x${'22'.repeat(32)}` as Hex;
    const notes = [
      makeNote(1, 50_000_000_000_000_000n, labelA),
      makeNote(2, 50_000_000_000_000_000n, labelA),
      makeNote(3, 60_000_000_000_000_000n, labelB),
    ];
    const plan = planBatchWithdrawal({
      notes,
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      targetAmountWei: 80_000_000_000_000_000n,
      maxInputsPerProof: 2,
    });
    expect(plan.distinctLabels).toBe(1);
    expect(plan.totalSelectedNotes).toBe(2);
    expect(plan.waves.length).toBe(1);
  });
});

describe('Zero-Extra-RPC Effective Anonymity Monitor (Tutela / arXiv:2510.09433)', () => {
  it('computes k_nom vs k_eff deducting single-deposit batches, FIFO short-window, exact amount, and ragequits', () => {
    const bnb = NATIVE_ASSET_ADDRESS;
    const deposits = [
      // Batch 1 (4 clustered deposits within 120s, standard 0.1 BNB)
      { commitment: 1n, asset: bnb, value: 100_000_000_000_000_000n, timestamp: 1_000n, blockNumber: 100n },
      { commitment: 2n, asset: bnb, value: 100_000_000_000_000_000n, timestamp: 1_060n, blockNumber: 120n },
      { commitment: 3n, asset: bnb, value: 100_000_000_000_000_000n, timestamp: 1_120n, blockNumber: 140n },
      { commitment: 4n, asset: bnb, value: 100_000_000_000_000_000n, timestamp: 1_180n, blockNumber: 160n },
      // Isolated single-deposit batch with unique amount + immediate FIFO withdrawal
      { commitment: 5n, asset: bnb, value: 137_420_000_000_000_000n, timestamp: 5_000n, blockNumber: 500n },
      // Ragequit deposit
      { commitment: 6n, asset: bnb, value: 50_000_000_000_000_000n, timestamp: 9_000n, blockNumber: 900n },
    ];
    const transacts = [
      { asset: bnb, withdrawnValue: 137_300_000_000_000_000n, timestamp: 5_180n, blockNumber: 520n, caller: '0x9e2f1b234953f46c6091636290e9035618ea3c07' },
    ];
    const ragequits = [
      { commitment: 6n, asset: bnb, value: 50_000_000_000_000_000n, timestamp: 9_300n, blockNumber: 930n },
    ];

    const report = computeEffectiveAnonymitySet({ deposits, transacts, ragequits });
    expect(report.targetedRpcCalls).toBe(0);
    expect(report.overallKNominal).toBe(6);
    expect(report.overallKEffective).toBe(4);
    expect(report.singleRelayerSharePct).toBe(100);
    expect(report.byAsset[0]!.heuristics.ragequitExits).toBe(1);
    expect(report.byAsset[0]!.heuristics.singleDepositBatches).toBe(2);
    expect(report.byAsset[0]!.heuristics.fifoShortWindowMatches).toBe(1);
    expect(report.byAsset[0]!.heuristics.exactAmountMatches).toBe(1);

    const highRisk = evaluateSpendPrivacyAdvisory({
      poolKEffective: 12,
      holdDurationSec: 120,
      withdrawFraction: 1.0,
      isStandardDenomination: false,
    });
    expect(highRisk.riskLevel).toBe('high');
    expect(highRisk.projectedKEffective).toBe(1);

    const lowRisk = evaluateSpendPrivacyAdvisory({
      poolKEffective: 20,
      holdDurationSec: 3600,
      withdrawFraction: 0.5,
      isStandardDenomination: true,
    });
    expect(lowRisk.riskLevel).toBe('low');
    expect(lowRisk.projectedKEffective).toBe(20);
  });

  it('classifies relayed in-pool transfers (Relayer EOA direct PoolVault.transact with small relay fee > 0) separately from withdrawals', () => {
    const bnb = NATIVE_ASSET_ADDRESS;
    const ppUsdt = '0x6C17bE9c864254CA4b2d36223f31AdE94B4d64c2';
    const relayerEoa = '0x9e2f1B234953F46c6091636290E9035618EA3C07';
    const relayContract = '0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461';

    const report = computeAnonymityReportFromSnapshot({
      snapshotBlockNumber: '142320022',
      generatedAt: '2026-12-30T06:00:00Z',
      deposits: [
        { outputCommitment: '101', asset: bnb, depositedValue: '20000000000000000', blockTimestamp: '1798000000', blockNumber: '142300000' },
        { outputCommitment: '102', asset: ppUsdt, depositedValue: '10000000000000000000', blockTimestamp: '1798000060', blockNumber: '142300020' },
      ],
      transacts: [
        // Relayed BNB in-pool transfer: caller is Relayer EOA, withdrawnValue is pure fee (0.000025 BNB)
        { asset: bnb, withdrawnValue: '25000000021000', blockTimestamp: '1798000500', blockNumber: '142300100', caller: relayerEoa, outputCommitments: ['201', '202'] },
        // Relayed ppUSDT in-pool transfer: caller is Relayer EOA, withdrawnValue is pure fee (0.0323 ppUSDT)
        { asset: ppUsdt, withdrawnValue: '32275327706801168', blockTimestamp: '1798000600', blockNumber: '142300120', caller: relayerEoa, outputCommitments: ['203', '204'] },
        // Real BNB withdrawal via PrivacyPoolRelay contract
        { asset: bnb, withdrawnValue: '19880000000000000', blockTimestamp: '1798001200', blockNumber: '142300200', caller: relayContract, outputCommitments: ['205'] },
      ],
      ragequits: [],
    });

    expect(report.targetedRpcCalls).toBe(0);
    expect(report.snapshotBlock).toBe(142320022n);
    expect(report.totalInPoolTransfers).toBe(2);
    expect(report.totalWithdrawals).toBe(1);
    const bnbRow = report.byAsset.find((a) => a.symbol === 'BNB')!;
    const ppRow = report.byAsset.find((a) => a.symbol === 'ppUSDT')!;
    expect(bnbRow.inPoolTransfers).toBe(1);
    expect(bnbRow.withdrawals).toBe(1);
    expect(ppRow.inPoolTransfers).toBe(1);
    expect(ppRow.withdrawals).toBe(0);
  });

  it('avoids reusing a deposit label across distinct recipients when a fresh label is available (Guard #4)', () => {
    const labelA = `0x${'11'.repeat(32)}` as Hex;
    const labelB = `0x${'22'.repeat(32)}` as Hex;
    const notes = [
      { commitment: `0x${'01'.repeat(32)}` as Hex, label: labelA, value: '10000000000000000', tokenId: NATIVE_ASSET_ADDRESS as Address, status: NoteStatus.ACTIVE } as unknown as Note,
      { commitment: `0x${'02'.repeat(32)}` as Hex, label: labelB, value: '15000000000000000', tokenId: NATIVE_ASSET_ADDRESS as Address, status: NoteStatus.ACTIVE } as unknown as Note,
    ];
    const chosen = selectNotesForSpend(notes, NATIVE_ASSET_ADDRESS as Address, 10_000_000_000_000_000n, {
      avoidLabels: new Set([labelA]),
    });
    expect(chosen).toHaveLength(1);
    expect(String(chosen[0]!.label).toLowerCase()).toBe(labelB);

    const usedMap = new Map<string, Set<string>>([['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', new Set([labelA])]]);
    const warn = checkLabelReuseForRecipient([notes[0]!], '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', usedMap);
    expect(warn.reusedLabels).toEqual([labelA]);
    expect(warn.warning).toContain('Label reuse guard');
    const clean = checkLabelReuseForRecipient([notes[1]!], '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', usedMap);
    expect(clean.reusedLabels).toEqual([]);
    expect(clean.warning).toBeUndefined();
  });
});

describe('0xbow BSC Mainnet PQAI Proxy Watcher (4 Honest States) & ETHBEAT Comparison', () => {
  it('enforces all 4 honest states: BASELINE_UNCHANGED, IMPLEMENTATION_CHANGED_UNVERIFIED, OXIDE_VERIFIED, and RPC_UNAVAILABLE', async () => {
    const baseline = getBaselinePqaiWatchReport();
    expect(baseline.entries.length).toBe(6);
    expect(baseline.targetedRpcCalls).toBe(0);
    expect(baseline.state).toBe('BASELINE_UNCHANGED');
    expect(baseline.anyUpgradeDetected).toBe(false);
    expect(baseline.pqaiSecondVerifierLive).toBe(false);
    expect(VERIFIED_OXIDE_POOL_VAULT_IMPLEMENTATIONS.size).toBe(0);
    expect(ETHBEAT_COMPARISON_ROWS.length).toBeGreaterThanOrEqual(5);

    expect(parseEip1967Implementation(`0x${'0'.repeat(24)}5f89cd5c3610c2ad870b1b33126d209fecdb69c7`)).toBe(
      '0x5f89cd5c3610c2ad870b1b33126d209fecdb69c7',
    );
    expect(parseEip1967Implementation('0x')).toBeNull();
    expect(parseEip1967Implementation(undefined)).toBeNull();

    // 1. Unverified PoolVault implementation change MUST NOT turn green (stays IMPLEMENTATION_CHANGED_UNVERIFIED)
    const unverifiedNewImpl = '0x1111111111111111111111111111111111111111' as Address;
    const unverifiedReport = await checkMainnetPqaiProxies({
      async getStorageAt({ address, slot }) {
        expect(slot).toBe(EIP1967_IMPLEMENTATION_SLOT);
        const match = OXBOW_BSC_MAINNET_PROXIES.find((p) => p.address.toLowerCase() === address.toLowerCase())!;
        const impl = match.name === 'PoolVault' ? unverifiedNewImpl : match.baselineImplementation;
        return `0x${impl.slice(2).padStart(64, '0')}` as Hex;
      },
    });
    expect(unverifiedReport.state).toBe('IMPLEMENTATION_CHANGED_UNVERIFIED');
    expect(unverifiedReport.anyUpgradeDetected).toBe(true);
    expect(unverifiedReport.pqaiSecondVerifierLive).toBe(false);
    const unverifiedPosture = evaluatePqaiOperationalPosture(unverifiedReport);
    expect(unverifiedPosture.oxideLive).toBe(false);
    expect(unverifiedPosture.riskLevel).toBe('unverified-upgrade');
    expect(unverifiedPosture.fundsAtRiskPreOxide).toBe(true);

    // 2. Empty ('0x'), zero (0x00..00 on upgradeable proxy), or thrown RPC error MUST return RPC_UNAVAILABLE (NEVER green!)
    for (const badMode of ['empty', 'zero', 'throw'] as const) {
      const rpcFailReport = await checkMainnetPqaiProxies({
        async getStorageAt({ address }) {
          const match = OXBOW_BSC_MAINNET_PROXIES.find((p) => p.address.toLowerCase() === address.toLowerCase())!;
          if (match.name === 'PoolVault') {
            if (badMode === 'empty') return '0x';
            if (badMode === 'zero') return `0x${'0'.repeat(64)}` as Hex;
            throw new Error('RPC timeout');
          }
          return `0x${match.baselineImplementation.slice(2).padStart(64, '0')}` as Hex;
        },
      });
      expect(rpcFailReport.state).toBe('RPC_UNAVAILABLE');
      expect(rpcFailReport.pqaiSecondVerifierLive).toBe(false);
      expect(rpcFailReport.rpcErrorsCount).toBe(1);
      const failPosture = evaluatePqaiOperationalPosture(rpcFailReport);
      expect(failPosture.oxideLive).toBe(false);
      expect(failPosture.riskLevel).toBe('rpc-unavailable');
      expect(failPosture.fundsAtRiskPreOxide).toBe(true);
    }

    // 3. ONLY a PoolVault implementation matching an officially published Oxide address turns green (OXIDE_VERIFIED)
    const officialOxideImpl = '0x2222222222222222222222222222222222222222' as Address;
    const oxideReport = await checkMainnetPqaiProxies(
      {
        async getStorageAt({ address }) {
          const match = OXBOW_BSC_MAINNET_PROXIES.find((p) => p.address.toLowerCase() === address.toLowerCase())!;
          const impl = match.name === 'PoolVault' ? officialOxideImpl : match.baselineImplementation;
          return `0x${impl.slice(2).padStart(64, '0')}` as Hex;
        },
      },
      { verifiedOxideImplementations: [officialOxideImpl] },
    );
    expect(oxideReport.state).toBe('OXIDE_VERIFIED');
    expect(oxideReport.pqaiSecondVerifierLive).toBe(true);
    const oxidePosture = evaluatePqaiOperationalPosture(oxideReport);
    expect(oxidePosture.oxideLive).toBe(true);
    expect(oxidePosture.riskLevel).toBe('hardened-dual-verifier');
    expect(oxidePosture.fundsAtRiskPreOxide).toBe(false);
    expect(oxidePosture.historyPrivacyUnaffected).toBe(true);
  });

  it('models 0xbow Dec 31, 2026 PQAI / Oxide TEE posture with explicit TEE hardware trust disclosure', () => {
    expect(OXBOW_PQAI_DEC31_ADVISORY.officialBlogUrl).toBe(
      'https://0xbow.io/blog/pqai-update-privacy-pools-v1-deposits-frozen-v2-migration-live',
    );
    expect(OXBOW_PQAI_DEC31_ADVISORY.officialAppUrl).toBe('https://privacypools.com');
    expect(OXBOW_PQAI_DEC31_ADVISORY.officialV1MigrationUrl).toBe('https://v1.privacypools.com');
    expect(OXBOW_PQAI_DEC31_ADVISORY.v1Status).toBe('DEPOSITS_FROZEN_IMMUTABLE');
    expect(OXBOW_PQAI_DEC31_ADVISORY.teeTrustDisclosure).toContain('NOT post-quantum');
    expect(OXBOW_PQAI_DEC31_ADVISORY.forgedProofRiskScope.fundsAtRiskPreOxide).toBe(true);
    expect(OXBOW_PQAI_DEC31_ADVISORY.forgedProofRiskScope.pastPrivacyHistoryExposed).toBe(false);

    const preOxide = evaluatePqaiOperationalPosture(getBaselinePqaiWatchReport());
    expect(preOxide.state).toBe('BASELINE_UNCHANGED');
    expect(preOxide.oxideLive).toBe(false);
    expect(preOxide.riskLevel).toBe('elevated-pre-oxide');
    expect(preOxide.fundsAtRiskPreOxide).toBe(true);
    expect(preOxide.recommendedVaultPosture).toContain('short-lived');
  });
});

describe('Client Second-Verifier Guardrails (TEE Attestation + EgressPolicy) & Chain-97 Dual-Verifier Lab', () => {
  const expectedMeasurement = `0x${'ab'.repeat(32)}` as Hex;
  const validSig = `0x${'cd'.repeat(65)}` as Hex;
  const validAttestation: SecondVerifierAttestation = {
    provider: 'simulated-cosigner',
    hardwarePlatform: 'intel-tdx',
    enclaveMeasurementHex: expectedMeasurement,
    issuedAtSec: 1_800_000_000,
    expiresAtSec: 1_800_003_600,
    quoteSignatureHex: validSig,
    verifiedByClient: true,
  };

  it('refuses transmitting private witness if TEE endpoint is not in EgressPolicy allowlist', () => {
    const policy = createProfileEgressPolicy(BSC_MAINNET_READONLY_PROFILE, 'spend');
    expect(() =>
      assertSecondVerifierEndpointAllowed('https://rogue-tee.attacker.example/v1/verify', policy),
    ).toThrow(EgressRefused);

    expect(() =>
      prepareWitnessForSecondVerifier({
        endpointUrl: 'https://rogue-tee.attacker.example/v1/verify',
        attestation: validAttestation,
        expectedMeasurements: [expectedMeasurement],
        egressPolicy: policy,
        encryptedWitnessPayload: new Uint8Array([1, 2, 3, 4]),
        nowSec: 1_800_000_100,
      }),
    ).toThrow(EgressRefused);
  });

  it('refuses transmitting private witness if remote attestation is unverified, expired, or mismatched', () => {
    const policy = createProfileEgressPolicy(BSC_MAINNET_READONLY_PROFILE, 'spend', {
      extraHosts: ['oxide-tee.0xbow.io'],
    });
    const payload = new Uint8Array([10, 20, 30]);

    expect(() =>
      prepareWitnessForSecondVerifier({
        endpointUrl: 'https://oxide-tee.0xbow.io/v1/verify',
        attestation: { ...validAttestation, verifiedByClient: false },
        expectedMeasurements: [expectedMeasurement],
        egressPolicy: policy,
        encryptedWitnessPayload: payload,
        nowSec: 1_800_000_100,
      }),
    ).toThrow(SecondVerifierRefusalError);

    expect(() =>
      prepareWitnessForSecondVerifier({
        endpointUrl: 'https://oxide-tee.0xbow.io/v1/verify',
        attestation: { ...validAttestation, enclaveMeasurementHex: `0x${'ff'.repeat(32)}` as Hex },
        expectedMeasurements: [expectedMeasurement],
        egressPolicy: policy,
        encryptedWitnessPayload: payload,
        nowSec: 1_800_000_100,
      }),
    ).toThrow(/measurement/i);

    expect(() =>
      prepareWitnessForSecondVerifier({
        endpointUrl: 'https://oxide-tee.0xbow.io/v1/verify',
        attestation: validAttestation,
        expectedMeasurements: [expectedMeasurement],
        egressPolicy: policy,
        encryptedWitnessPayload: payload,
        nowSec: 1_800_009_999,
      }),
    ).toThrow(/expired/i);

    // Passes ONLY when both EgressPolicy allowlist AND attestation succeed
    const ok = prepareWitnessForSecondVerifier({
      endpointUrl: 'https://oxide-tee.0xbow.io/v1/verify',
      attestation: validAttestation,
      expectedMeasurements: [expectedMeasurement],
      egressPolicy: policy,
      encryptedWitnessPayload: payload,
      nowSec: 1_800_000_100,
    });
    expect(ok.allowed).toBe(true);
    expect(ok.encryptedWitnessBytes).toBe(3);
    expect(ok.trustBoundaryNote).toContain('NOT post-quantum');
  });

  it('models the Chain-97 DualVerifierLab pair (Pool A drained vs Pool B reverted) with explicit disclaimer', () => {
    expect(CHAIN97_DUAL_VERIFIER_LAB.chainId).toBe(97);
    expect(CHAIN97_DUAL_VERIFIER_LAB.disclaimer).toBe(DUAL_VERIFIER_LAB_DISCLAIMER);
    const sim = simulateForgeProofLabOffline('unit-test');
    expect(sim.poolA.drained).toBe(true);
    expect(sim.poolB.drained).toBe(false);
    expect(sim.poolB.reverted).toBe(true);
    expect(sim.poolB.errorSelector).toBe(DUAL_VERIFIER_LAB_ERROR_SELECTOR);
  });
});

describe('Relayer /v1/details Cache & HTTP 429 Retry-After Handling (P0-1)', () => {
  it('caches /v1/details and retries HTTP 429 honoring retry-after-relay instead of aborting', async () => {
    clearRelayerDetailsCache();
    let calls = 0;
    const sleeps: number[] = [];
    const notices: Array<{ sec: number; attempt: number }> = [];

    const mockDetails = {
      chainId: 97,
      relayerAddress: '0xf9fEB8c612428a989bd67E4ed19beca3D01DD51c' as Address,
      contracts: {},
      assets: [],
    };

    const httpClient = {
      get: vi.fn(async (): Promise<typeof mockDetails> => {
        calls += 1;
        if (calls === 1) {
          const err = Object.assign(new Error('HTTP 429 Too Many Requests'), {
            status: 429,
            retryAfterSeconds: 3,
          });
          throw err;
        }
        return mockDetails;
      }) as unknown as <T>(url: string) => Promise<T>,
    };

    const url = 'https://twofold-relay.sidecoo.com/v1/details/evm/97';
    const first = await fetchRelayerDetailsWithRetry(httpClient, url, {
      onRateLimitRetry: (sec, attempt) => notices.push({ sec, attempt }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(first.relayerAddress).toBe(mockDetails.relayerAddress);
    expect(calls).toBe(2);
    expect(sleeps).toEqual([3000]);
    expect(notices).toEqual([{ sec: 3, attempt: 1 }]);

    // Second call hits cache with ZERO extra HTTP requests
    const second = await fetchRelayerDetailsWithRetry(httpClient, url);
    expect(second.relayerAddress).toBe(mockDetails.relayerAddress);
    expect(calls).toBe(2);
    clearRelayerDetailsCache();
  });
});
