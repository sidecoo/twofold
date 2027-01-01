import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MerkleService,
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  PoseidonHashService,
  RecipientViewingKeyUnregistered,
  InvalidTransactParams,
  bigintToHex,
  type Address,
  type Hash,
  type Hex,
  type ICircuitArtifacts,
  type IGroth16Prover,
  type IRPCInteractor,
  type Note,
  type RelayerChainDetails,
} from '@0xbow/privacy-pools-v2-sdk';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { parseEther } from 'viem';
import {
  ContextBusy,
  MemoryRouteLog,
  createDirectTestBackend,
  createTunnelContext,
  type MixBackend,
  type NymTunnelContext,
} from '../../nym-transport/src/index.ts';
import {
  ApprovalVerificationError,
  RelayQuoteError,
  assertRelayQuoteAcceptable,
  checkLocalApprovalStatusWithRetry,
  computeApprovalLeaf,
  countTargetedPoolReads,
  createBscTestnetProfile,
  createProfileEgressPolicy,
  createTwofoldWallet,
  createViemWalletSigner,
  isTransientAspRootMismatch,
} from '../src/index.ts';
import {
  SerializableMemoryStorage,
  computeMaxNetWithdrawalWei,
  createUniqueWalPath,
  evaluateFullTransferBudget,
  readWalFile,
  writeWalAtomic,
  type TransferWalState,
} from '../scripts/mainnet-private-transfer.ts';

const TEST_POOL = '0x30fe0EfCE7931Fb3725F136F280a9833aB880661' as Address;
const TEST_ENTRYPOINT = '0xc44552568173265c7c85c7DFD92a6128885CFBB0' as Address;
const TEST_KEYSTORE = '0x1111111111111111111111111111111111111111' as Address;
const TEST_ASP_REG = '0x2222222222222222222222222222222222222222' as Address;
const TEST_RELAY = '0xAd81D0fcaBAA5925cf48Ac17dDb450f73A264f9e' as Address;
const TEST_RELAYER_ADDR = '0xf9fEB8c612428a989bd67E4ed19beca3D01DD51c' as Address;

const TEST_PROFILE = createBscTestnetProfile({
  rpcUrl: 'https://rpc.example.test',
  aspUrl: 'https://asp.example.test',
  relayerUrl: 'https://relay.example.test',
  deployment: {
    poolVault: TEST_POOL,
    entrypoint: TEST_ENTRYPOINT,
    keystore: TEST_KEYSTORE,
    aspRegistry: TEST_ASP_REG,
    privacyPoolRelay: TEST_RELAY,
  },
  deploymentBlock: 100_000n,
  epochBlocks: 10_000n,
});

const DUMMY_CIRCUITS: ICircuitArtifacts = {
  async getWasm() {
    throw new Error('wasm must not be fetched before guardrail check');
  },
  async getProvingKey() {
    throw new Error('zkey must not be fetched before guardrail check');
  },
  async getVerificationKey() {
    throw new Error('vkey must not be fetched before guardrail check');
  },
};

const TEST_RELAYER_DETAILS: RelayerChainDetails<Address> = {
  id: 97,
  name: 'bsc-testnet',
  type: 'evm',
  relayerAddress: TEST_RELAYER_ADDR,
  contracts: {
    entrypoint: TEST_ENTRYPOINT,
    poolVault: TEST_POOL,
    relay: TEST_RELAY,
  },
  assets: [
    {
      address: NATIVE_ASSET_ADDRESS as Address,
      ticker: 'BNB',
      fixedFeeAmount: '21000',
      feeBPS: '10',
    },
  ],
} as unknown as RelayerChainDetails<Address>;

function createMockNetworkBackend(opts: {
  transferFeeWei?: string;
  withdrawFeeWei?: string;
  withdrawAmountSent?: string;
} = {}): MixBackend {
  const transferFee = opts.transferFeeWei ?? '99000000021000';
  const withdrawFee = opts.withdrawFeeWei ?? '123000000000000';
  return {
    async setup() {},
    async disconnect() {},
    async state() {
      return 'ready';
    },
    webSocket() {
      throw new Error('ws not used in unit test');
    },
    async fetch(url: string, init: RequestInit) {
      if (url.includes('/v1/quote/evm/97/transfer')) {
        return new Response(
          JSON.stringify({
            feeAmount: transferFee,
            gasPrice: '100000000',
            txCost: '990000',
            processor: TEST_RELAYER_ADDR,
            feeCommitment: {
              data: '0x' + '00'.repeat(128),
              asset: NATIVE_ASSET_ADDRESS,
              expiration: Math.floor(Date.now() / 1000) + 600,
              feeAmount: transferFee,
              signedRelayerCommitment: '0x' + '11'.repeat(65),
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/quote/evm/97/receive')) {
        const body = JSON.parse(String(init.body ?? '{}')) as { amount?: string; recipient?: string };
        const amt = BigInt(body.amount ?? '1000000000000000');
        const fee = BigInt(withdrawFee);
        const amountSent = opts.withdrawAmountSent ?? (amt + fee).toString();
        return new Response(
          JSON.stringify({
            feeAmount: withdrawFee,
            amountSent,
            amountReceived: amt.toString(),
            gasPrice: '100000000',
            txCost: '1230000',
            feeCommitment: {
              data: '0x' + '00'.repeat(128),
              asset: NATIVE_ASSET_ADDRESS,
              expiration: Math.floor(Date.now() / 1000) + 600,
              feeAmount: withdrawFee,
              signedRelayerCommitment: '0x' + '22'.repeat(65),
              recipient: body.recipient ?? '0x000000000000000000000000000000000000dEaD',
              amountSent,
              amountReceived: amt.toString(),
              extraGas: false,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      // JSON-RPC mock for mirror / block number / empty epoch logs
      if (url.includes('rpc.example.test')) {
        const rpc = JSON.parse(String(init.body ?? '{}')) as { id?: number; method?: string };
        let result: unknown = '0x' + '00'.repeat(32);
        if (rpc.method === 'eth_chainId') result = '0x61';
        else if (rpc.method === 'eth_blockNumber') result = '0x186a0'; // 100_000 (deploymentBlock)
        else if (rpc.method === 'eth_getLogs') result = [];
        else if (rpc.method === 'eth_getBlockByNumber') {
          result = {
            number: '0x186a0',
            hash: '0x' + '11'.repeat(32),
            parentHash: '0x' + '00'.repeat(32),
            timestamp: '0x67730000',
          };
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  };
}

const openContexts: NymTunnelContext[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const ctx of openContexts.splice(0)) {
    await ctx.close(false).catch(() => {});
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Real unmocked SDK W3 & S6 wallet guardrails', () => {
  it('W3-1: real SDK prepareTransfer rejects unregistered recipient with RecipientViewingKeyUnregistered', async () => {
    const alice = privateKeyToAccount(generatePrivateKey());
    const unregisteredBob = privateKeyToAccount(generatePrivateKey()).address;
    const routeLog = new MemoryRouteLog();
    const ctx = createTunnelContext({
      role: 'spend',
      routeLog,
      egress: createProfileEgressPolicy(TEST_PROFILE, 'spend'),
      backend: createMockNetworkBackend(),
    });
    openContexts.push(ctx);

    const proverSpy = vi.fn(async () => {
      throw new Error('prover must never be called when recipient viewing key is unregistered');
    });
    const fakeProver = { prove: proverSpy } as unknown as IGroth16Prover;

    const wallet = await createTwofoldWallet({
      profile: TEST_PROFILE,
      role: 'spend',
      context: ctx,
      signer: createViemWalletSigner({ account: alice }),
      relayerDetails: TEST_RELAYER_DETAILS,
      storageKdfParams: { N: 1024, r: 8, p: 1, dkLen: 32 },
      circuitArtifacts: DUMMY_CIRCUITS,
      prover: fakeProver,
    });

    const activeNote: Note = {
      commitment: ('0x' + 'aa'.repeat(32)) as Hex,
      label: ('0x' + 'bb'.repeat(32)) as Hex,
      value: bigintToHex(parseEther('0.004')),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note;

    // Seed an active note into the real SDK account export lookup via spy on notes() while keeping real SDK prepareTransfer untouched
    vi.spyOn(wallet, 'notes').mockResolvedValue([activeNote]);

    await expect(
      wallet.transfer({
        to: unregisteredBob,
        amount: parseEther('0.003'),
        inputCommitments: [activeNote.commitment as Hash],
      }),
    ).rejects.toBeInstanceOf(RecipientViewingKeyUnregistered);

    expect(proverSpy).not.toHaveBeenCalled();
    expect(countTargetedPoolReads(routeLog.entries)).toBe(0);
  });

  it('W3-2: real SDK registerAndWithdraw rejects already-registered Keystore account with InvalidTransactParams', async () => {
    const alice = privateKeyToAccount(generatePrivateKey());
    const freshRecipient = privateKeyToAccount(generatePrivateKey()).address;
    const routeLog = new MemoryRouteLog();
    const ctx = createTunnelContext({
      role: 'spend',
      routeLog,
      egress: createProfileEgressPolicy(TEST_PROFILE, 'spend'),
      backend: createMockNetworkBackend({ withdrawFeeWei: '50000000000000' }), // 50e12 = 1.6% of 0.003
    });
    openContexts.push(ctx);

    const proverSpy = vi.fn(async () => {
      throw new Error('prover must never be called when account is already registered');
    });
    const wallet = await createTwofoldWallet({
      profile: TEST_PROFILE,
      role: 'spend',
      context: ctx,
      signer: createViemWalletSigner({ account: alice }),
      relayerDetails: TEST_RELAYER_DETAILS,
      storageKdfParams: { N: 1024, r: 8, p: 1, dkLen: 32 },
      circuitArtifacts: DUMMY_CIRCUITS,
      prover: { prove: proverSpy } as unknown as IGroth16Prover,
    });

    const activeNote: Note = {
      commitment: ('0x' + 'cc'.repeat(32)) as Hex,
      label: ('0x' + 'dd'.repeat(32)) as Hex,
      value: bigintToHex(parseEther('0.004')),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note;

    // Simulate that Alice already registered Keystore on chain (the real Flow 1 post-condition)
    vi.spyOn(wallet, 'notes').mockResolvedValue([activeNote]);
    vi.spyOn(wallet.mirror!, 'nullifyingKeyHash').mockResolvedValue(123456789n);

    await expect(
      wallet.coldRegisterAndWithdraw({
        recipient: freshRecipient,
        amount: parseEther('0.003'),
        inputCommitments: [activeNote.commitment as Hash],
      }),
    ).rejects.toThrow(/Account is already registered; use relayWithdraw instead/);

    await expect(
      wallet.coldRegisterAndWithdraw({
        recipient: freshRecipient,
        amount: parseEther('0.003'),
        inputCommitments: [activeNote.commitment as Hash],
      }),
    ).rejects.toBeInstanceOf(InvalidTransactParams);

    expect(proverSpy).not.toHaveBeenCalled();
  });

  it('S6: transfer fee cap rejects predatory 72% relayer quote BEFORE Groth16 proving', async () => {
    // 1. Direct guard check in 'transfer' mode
    expect(() =>
      assertRelayQuoteAcceptable(
        {
          feeAmount: parseEther('0.0108').toString(), // 72% of 0.015 BNB
          feeCommitment: { feeAmount: parseEther('0.0108').toString() },
        },
        { expectedAmount: parseEther('0.015'), mode: 'transfer' },
      ),
    ).toThrow(RelayQuoteError);

    // Reasonable transfer fee (33 bps = 0.0000495 BNB on 0.015 BNB) passes
    const ok = assertRelayQuoteAcceptable(
      {
        feeAmount: '49500000021000',
        feeCommitment: { feeAmount: '49500000021000' },
      },
      { expectedAmount: parseEther('0.015'), mode: 'transfer' },
    );
    expect(ok.feeAmount).toBe(49_500_000_021_000n);

    // 2. End-to-end check inside real TwofoldWallet.transfer() before session.relayTransfer()
    const alice = privateKeyToAccount(generatePrivateKey());
    const registeredBob = privateKeyToAccount(generatePrivateKey()).address;
    const routeLog = new MemoryRouteLog();
    const ctx = createTunnelContext({
      role: 'spend',
      routeLog,
      egress: createProfileEgressPolicy(TEST_PROFILE, 'spend'),
      backend: createMockNetworkBackend({
        transferFeeWei: parseEther('0.0072').toString(), // 72% of 0.01 BNB
      }),
    });
    openContexts.push(ctx);

    const proverSpy = vi.fn();
    const wallet = await createTwofoldWallet({
      profile: TEST_PROFILE,
      role: 'spend',
      context: ctx,
      signer: createViemWalletSigner({ account: alice }),
      relayerDetails: TEST_RELAYER_DETAILS,
      storageKdfParams: { N: 1024, r: 8, p: 1, dkLen: 32 },
      circuitArtifacts: DUMMY_CIRCUITS,
      prover: { prove: proverSpy } as unknown as IGroth16Prover,
    });

    const activeNote: Note = {
      commitment: ('0x' + 'ee'.repeat(32)) as Hex,
      label: ('0x' + 'ff'.repeat(32)) as Hex,
      value: bigintToHex(parseEther('0.02')),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note;

    vi.spyOn(wallet, 'notes').mockResolvedValue([activeNote]);
    vi.spyOn(wallet.session!, 'prepareTransfer').mockResolvedValue({
      relayOptions: [
        {
          selectedQuote: {
            relayerInfo: {} as never,
            quote: {
              feeAmount: parseEther('0.0072').toString(),
              feeCommitment: { feeAmount: parseEther('0.0072').toString() },
            },
          },
        },
      ],
    } as never);
    const relaySpy = vi.spyOn(wallet.session!, 'relayTransfer');

    await expect(
      wallet.transfer({
        to: registeredBob,
        amount: parseEther('0.01'),
        inputCommitments: [activeNote.commitment as Hash],
      }),
    ).rejects.toBeInstanceOf(RelayQuoteError);

    expect(relaySpy).not.toHaveBeenCalled();
    expect(proverSpy).not.toHaveBeenCalled();
  });
});

describe('S5 transient ASP root retry vs fail-closed tampering', () => {
  it('retries transient ASP-vs-RPC root lag and succeeds once RPC catches up', async () => {
    const hash = await PoseidonHashService.create();
    const label = '0xabc123' as Hex;
    const leaf = await computeApprovalLeaf(label);
    const leaves = [bigintToHex(leaf)];
    const merkle = new MerkleService({ hashService: hash });
    const rootHex = (await merkle.generateMerkleProof(leaves, leaves[0]!)).root;
    const realRoot = BigInt(rootHex);
    const staleRpcRoot = realRoot + 1n;

    let rpcCalls = 0;
    const retries: number[] = [];
    const res = await checkLocalApprovalStatusWithRetry({
      label,
      asp: {
        async getRoot() {
          return rootHex;
        },
        async getLeaves() {
          return leaves;
        },
      },
      rpc: {
        async readContract() {
          rpcCalls += 1;
          return rpcCalls === 1 ? staleRpcRoot : realRoot;
        },
      } as unknown as IRPCInteractor,
      aspRegistryAddress: TEST_ASP_REG,
      maxTransientRetries: 3,
      retryDelayMs: 5,
      onTransientMismatch: (err, attempt) => {
        expect(isTransientAspRootMismatch(err)).toBe(true);
        retries.push(attempt);
      },
    });

    expect(res.approved).toBe(true);
    expect(rpcCalls).toBe(2);
    expect(retries).toEqual([1]);
  });

  it('fails closed immediately WITHOUT retry if ASP leaf list disagrees with ASP root (tampering)', async () => {
    const hash = await PoseidonHashService.create();
    const label1 = '0x1111' as Hex;
    const label2 = '0x2222' as Hex;
    const leaf1 = await computeApprovalLeaf(label1);
    const leaf2 = await computeApprovalLeaf(label2);
    const leaves = [bigintToHex(leaf1), bigintToHex(leaf2)];
    const merkle = new MerkleService({ hashService: hash });
    const rootHex = (await merkle.generateMerkleProof(leaves, leaves[0]!)).root;

    let rpcCalls = 0;
    await expect(
      checkLocalApprovalStatusWithRetry({
        label: label1,
        asp: {
          async getRoot() {
            return rootHex;
          },
          async getLeaves() {
            return [bigintToHex(leaf1)]; // tampered: missing leaf2!
          },
        },
        rpc: {
          async readContract() {
            rpcCalls += 1;
            return BigInt(rootHex);
          },
        } as unknown as IRPCInteractor,
        aspRegistryAddress: TEST_ASP_REG,
        maxTransientRetries: 3,
        retryDelayMs: 5,
      }),
    ).rejects.toBeInstanceOf(ApprovalVerificationError);

    expect(rpcCalls).toBe(1); // No retries on tampering
  });
});

describe('P0-1/P0-2/P0-3/S7 script context sequencing, WAL persistence, full-recovery budget, and real leak counter', () => {
  it('P0-1: closing each context before opening the next avoids ContextBusy; overlapping throws ContextBusy', async () => {
    const log = new MemoryRouteLog();
    const policyDeposit = createProfileEgressPolicy(TEST_PROFILE, 'deposit');
    const policySpend = createProfileEgressPolicy(TEST_PROFILE, 'spend');

    // Overlapping live contexts throw ContextBusy
    const c1 = createTunnelContext({
      role: 'deposit',
      routeLog: log,
      egress: policyDeposit,
      backend: createDirectTestBackend({ simulatedExitIp: 'direct' }),
    });
    openContexts.push(c1);
    await c1.ready();

    const c2 = createTunnelContext({
      role: 'spend',
      routeLog: log,
      egress: policySpend,
      backend: createDirectTestBackend({ simulatedExitIp: 'direct' }),
    });
    await expect(c2.ready()).rejects.toBeInstanceOf(ContextBusy);

    // Sequential open -> close -> open succeeds across all 4 stages
    await c1.close(true);
    for (const role of ['spend', 'spend', 'spend'] as const) {
      const seq = createTunnelContext({
        role,
        routeLog: log,
        egress: policySpend,
        backend: createDirectTestBackend({ simulatedExitIp: 'direct' }),
      });
      await seq.ready();
      await seq.close(true);
    }
  });

  it('P0-2: WAL atomic write/read preserves Bob key + SerializableMemoryStorage snapshot without overwriting prior runs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'twofold-wal-test-'));
    tempDirs.push(dir);

    const p1 = createUniqueWalPath(dir, 97);
    const p2 = createUniqueWalPath(dir, 97);
    expect(p1).not.toBe(p2);

    const storage = new SerializableMemoryStorage();
    await storage.set('payment-request:1', { ciphertext: '0xdeadbeef', nonce: 1 });

    const bobKey = generatePrivateKey();
    const aliceAddr = privateKeyToAccount(generatePrivateKey()).address;
    const bobAddr = privateKeyToAccount(bobKey).address;
    const returnAddr = privateKeyToAccount(generatePrivateKey()).address;

    const wal: TransferWalState = {
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      chainId: 97,
      transportMode: 'direct',
      rpcUrl: TEST_PROFILE.rpcUrl,
      aspUrl: TEST_PROFILE.aspUrl,
      relayerUrl: TEST_PROFILE.relayerUrl,
      depositBnb: '0.004',
      transferBnb: '0.003',
      requestedWithdrawBnb: null,
      skipAliceChange: false,
      aliceAddress: aliceAddr,
      bobAddress: bobAddr,
      bobPrivateKey: bobKey,
      returnRecipient: returnAddr,
      status: 'bob_request_ready',
      bobStorageSnapshot: storage.toRecord(),
      outPath: 'evidence/chain97-inpool-transfer.json',
    };

    writeWalAtomic(p1, wal);
    expect(existsSync(p1)).toBe(true);

    const restored = readWalFile(p1);
    expect(restored.bobPrivateKey).toBe(bobKey);
    expect(restored.returnRecipient).toBe(returnAddr);
    const restoredStorage = new SerializableMemoryStorage(restored.bobStorageSnapshot);
    expect(await restoredStorage.get('payment-request:1')).toEqual({ ciphertext: '0xdeadbeef', nonce: 1 });
  });

  it('P0-3: dynamic max-withdrawal and budget check recover full principal (<= $0.20) and flag unrecovered pool funds', async () => {
    const solved = await computeMaxNetWithdrawalWei({
      availableWei: parseEther('0.015'),
      quoteFeeForAmount: async (amt) => 70_000_000_000_000n + (amt * 10n) / 10_000n, // ~0.000085 BNB
    });
    expect(solved).not.toBeNull();
    expect(solved!.withdrawWei + solved!.quotedFeeWei).toBeLessThanOrEqual(parseEther('0.015'));
    expect(solved!.expectedDustWei).toBeLessThan(parseEther('0.00001'));

    // Full recovery mode (dynamic Bob withdraw + Alice change recovery): net cost <= $0.20
    const fullRecovery = evaluateFullTransferBudget({
      depositWei: parseEther('0.02'),
      vettingFeeBps: 0n,
      transferWei: parseEther('0.015'),
      requestedWithdrawWei: null,
      skipAliceChange: false,
      estDepositGasWei: 815_000n * 50_000_000n, // 0.05 gwei = 0.00004075 BNB
      estTransferFeeWei: 49_500_000_021_000n,
      estBobWithdrawFeeWei: 73_000_000_000_000n,
      estAliceChangeWithdrawFeeWei: 73_000_000_000_000n,
      bnbPriceUsd: 650,
      maxNetUsd: 0.20,
    });
    expect(fullRecovery.withinBudget).toBe(true);
    expect(fullRecovery.estimatedTotalNetCostUsd).toBeLessThanOrEqual(0.20);
    expect(fullRecovery.totalUnrecoveredPoolWei).toBe(0n);

    // Legacy partial withdraw (0.012) + skipped Alice change MUST fail budget check by counting unrecovered ~0.008 BNB!
    const partialLoss = evaluateFullTransferBudget({
      depositWei: parseEther('0.02'),
      vettingFeeBps: 0n,
      transferWei: parseEther('0.015'),
      requestedWithdrawWei: parseEther('0.012'),
      skipAliceChange: true,
      estDepositGasWei: 815_000n * 50_000_000n,
      estTransferFeeWei: 49_500_000_021_000n,
      estBobWithdrawFeeWei: 73_000_000_000_000n,
      estAliceChangeWithdrawFeeWei: 73_000_000_000_000n,
      bnbPriceUsd: 650,
      maxNetUsd: 1.50,
    });
    expect(partialLoss.withinBudget).toBe(false);
    expect(partialLoss.estimatedUnrecoveredPoolUsd).toBeGreaterThan(5.0);
  });

  it('S7: countTargetedPoolReads computes real leaks from route logs instead of hardcoding 0', () => {
    expect(
      countTargetedPoolReads([
        { t: '2026-12-31T00:00:00Z', ctx: 'spend', tunnelId: 't1', kind: 'rpc', host: 'rpc', pathClass: '/', rpcMethod: 'eth_getLogs' },
        { t: '2026-12-31T00:00:00Z', ctx: 'spend', tunnelId: 't1', kind: 'rpc', host: 'rpc', pathClass: '/', rpcMethod: 'eth_call', rpcSelector: '0x6a761202' },
        { t: '2026-12-31T00:00:00Z', ctx: 'spend', tunnelId: 't1', kind: 'http', host: 'asp', pathClass: '/association-set/leaves' },
      ]),
    ).toBe(0);

    expect(
      countTargetedPoolReads([
        { t: '2026-12-31T00:00:00Z', ctx: 'spend', tunnelId: 't1', kind: 'rpc', host: 'rpc', pathClass: '/', rpcMethod: 'eth_call', rpcSelector: '0x49ce8997' }, // commitments(c)
        { t: '2026-12-31T00:00:00Z', ctx: 'deposit', tunnelId: 't1', kind: 'rpc', host: 'rpc', pathClass: '/', rpcMethod: 'eth_call', rpcSelector: '0xdd62ed3e' }, // allowance
        { t: '2026-12-31T00:00:00Z', ctx: 'spend', tunnelId: 't1', kind: 'http', host: 'asp', pathClass: '/labels/:id/status' },
      ]),
    ).toBe(3);
  });

  it('RelaySwaps mode: validates committed feeCommitment.amountSent against gross swap spend and rejects inflated amountSent or >600 bps fee', () => {
    const grossSwap = parseEther('0.003');
    const feeWei = parseEther('0.000113'); // 376 bps <= 600 bps

    // Real 0xbow RelaySwaps committed quote: quote.amountSent omitted, feeCommitment.amountSent === grossSwap
    const accepted = assertRelayQuoteAcceptable(
      {
        feeAmount: feeWei.toString(),
        feeCommitment: {
          feeAmount: feeWei.toString(),
          amountSent: grossSwap.toString(),
        },
      },
      {
        expectedAmount: grossSwap,
        mode: 'swap',
        maxRelayFeeBps: 600,
      },
    );
    expect(accepted.feeAmount).toBe(feeWei);
    expect(accepted.amountSent).toBe(grossSwap);

    // Inflated feeCommitment.amountSent (gross + fee double-charged) MUST be rejected
    expect(() =>
      assertRelayQuoteAcceptable(
        {
          feeAmount: feeWei.toString(),
          feeCommitment: {
            feeAmount: feeWei.toString(),
            amountSent: (grossSwap + feeWei).toString(),
          },
        },
        {
          expectedAmount: grossSwap,
          mode: 'swap',
          maxRelayFeeBps: 600,
        },
      ),
    ).toThrow(RelayQuoteError);

    // Excessive relayer fee (>600 bps on 0.002 BNB) MUST be rejected
    expect(() =>
      assertRelayQuoteAcceptable(
        {
          feeAmount: parseEther('0.00013').toString(), // 650 bps > 600 bps
          feeCommitment: {
            feeAmount: parseEther('0.00013').toString(),
            amountSent: parseEther('0.002').toString(),
          },
        },
        {
          expectedAmount: parseEther('0.002'),
          mode: 'swap',
          maxRelayFeeBps: 600,
        },
      ),
    ).toThrow(RelayQuoteError);
  });
});
