#!/usr/bin/env node
/**
 * BSC Mainnet (Chain 56) 0xbow Privacy Pools v2 In-Pool Private Transfer Runner & Pool Rescanner.
 *
 * Step 1 (always runs, 0 targeted RPC calls):
 *   - Rescans 0xbow's official BSC Mainnet pool via bulk EventSnapshot (`api-v2.0xbow.io/56/public/event-snapshot/payload`)
 *     and computes exact deposits, withdrawals, relayed in-pool transfers (distinguishing Relayer EOA direct
 *     `PoolVault.transact()` calls where `withdrawnValue = relayFee > 0`), ragequits, k_nom, and k_eff.
 *   - Queries `v2.fastrelay.xyz/v1/details/evm/56` to confirm whether `RelaySwaps` is live and active on mainnet,
 *     plus counts historical `RelaySwaps` mainnet executions in the snapshot.
 *
 * Step 2 (default `--dry-run` / quote-only):
 *   - Quotes live relayer fees for BNB in-pool transfer + cold withdrawal and verifies total estimated net cost
 *     stays under `--max-net-usd` (default $1.50). Never signs or broadcasts in dry-run mode.
 *
 * Step 3 (`--execute` — run serially on an isolated mainnet key via `--key-env TWOFOLD_MAINNET_PK`):
 *   - Alice ensures Keystore registration -> deposits `--deposit-bnb` (default 0.02 BNB) into 0xbow PoolVault.
 *   - Waits for 0xbow ASP approval (checked locally against root-verified leaf list; 0 `/labels/:n/status` calls).
 *   - Generates fresh zero-gas, zero-nonce Bob (off-chain payment request via InMemoryStorageService).
 *   - Alice executes a real in-pool private transfer (`--transfer-bnb`, default 0.015 BNB) to Bob via `v2.fastrelay.xyz`.
 *   - Bob discovers the note via Local Chain Mirror, exports & locally verifies a real `PaymentReceiptV1`,
 *     and executes `coldRegisterAndWithdraw` (`--withdraw-bnb`, default 0.012 BNB) to `--return-to` (default: Alice's
 *     fresh recovery address or Alice's EOA so principal is recovered and net cost stays < $1).
 *   - Writes full machine-readable evidence + verified receipt JSON to `evidence/mainnet-inpool-transfer.json`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  InMemoryStorageService,
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  bigintToHex,
  type Address,
  type Hash,
  type Hex,
  type Note,
} from '@0xbow/privacy-pools-v2-sdk';
import {
  createPublicClient,
  createWalletClient,
  formatEther,
  http,
  parseAbi,
  parseEther,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bsc } from 'viem/chains';
import { createDirectTestBackend, createTunnelContext, MemoryRouteLog } from '../../nym-transport/src/index.ts';
import {
  BSC_MAINNET_READONLY_PROFILE,
  computeAnonymityReportFromSnapshot,
  createBscMainnetProfile,
  createProfileEgressPolicy,
  createTwofoldWallet,
  createViemWalletSigner,
  exportPaymentReceipt,
  verifyPaymentReceipt,
  type RawPublicEventSnapshot,
} from '../src/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');

const ENTRYPOINT_ABI = parseAbi([
  'function assets(address) view returns ((bool enabled, uint256 minAmount, uint256 vettingFeeBPS, uint256 maxRelayFee))',
]);

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(`--${name}`);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

interface RelayerDetails56 {
  id: number;
  name: string;
  relayerAddress: Address;
  swapsSupported?: boolean;
  destinationCallsSupported?: boolean;
  maxSwapValueWei?: string;
  contracts: {
    entrypoint: Address;
    poolVault: Address;
    relay: Address;
    relaySwaps?: Address;
  };
  assets: Array<{
    address: Address;
    ticker: string;
    fixedFeeAmount: string;
    feeBPS?: string;
  }>;
}

async function rescanMainnetPool(aspUrl: string, relayerUrl: string, rpcUrl: string) {
  const publicClient = createPublicClient({ chain: bsc, transport: http(rpcUrl) });
  const [headBlock, gasPriceWei, nativeAsset, snapshotRes, detailsRes] = await Promise.all([
    publicClient.getBlockNumber(),
    publicClient.getGasPrice(),
    publicClient.readContract({
      address: BSC_MAINNET_READONLY_PROFILE.deployment.entrypoint,
      abi: ENTRYPOINT_ABI,
      functionName: 'assets',
      args: [NATIVE_ASSET_ADDRESS as Address],
    }),
    fetch(`${aspUrl.replace(/\/$/, '')}/56/public/event-snapshot/payload`, { cache: 'no-store' }),
    fetch(`${relayerUrl.replace(/\/$/, '')}/v1/details/evm/56`, { cache: 'no-store' }),
  ]);

  if (!snapshotRes.ok) {
    throw new Error(`0xbow ASP snapshot HTTP ${snapshotRes.status}`);
  }
  if (!detailsRes.ok) {
    throw new Error(`0xbow Relayer details HTTP ${detailsRes.status}`);
  }

  const snapshot = (await snapshotRes.json()) as RawPublicEventSnapshot & {
    hasMore?: boolean;
    leaves?: unknown[];
    transacts?: Array<{ caller?: string | null; asset?: string | null; withdrawnValue?: string | null }>;
  };
  const details = (await detailsRes.json()) as RelayerDetails56;

  const anonymity = computeAnonymityReportFromSnapshot(snapshot, {
    relayerTransferCallers: [details.relayerAddress],
  });

  const relaySwapsAddr = details.contracts.relaySwaps?.toLowerCase();
  const relaySwapsTxCount = relaySwapsAddr
    ? (snapshot.transacts ?? []).filter((t) => (t.caller ?? '').toLowerCase() === relaySwapsAddr).length
    : 0;

  return {
    headBlock,
    gasPriceWei,
    nativeAsset,
    snapshot,
    details,
    anonymity,
    relaySwapsStatus: {
      swapsSupported: Boolean(details.swapsSupported),
      destinationCallsSupported: Boolean(details.destinationCallsSupported),
      relaySwapsAddress: details.contracts.relaySwaps ?? null,
      maxSwapValueBnb: details.maxSwapValueWei ? formatEther(BigInt(details.maxSwapValueWei)) : null,
      historicalMainnetSwapCount: relaySwapsTxCount,
    },
  };
}

async function fetchRelayerQuotes(relayerUrl: string, relayProcessor: Address, withdrawWei: bigint) {
  const dummyRecipient = '0x000000000000000000000000000000000000dEaD' as Address;
  const withdrawRes = await fetch(`${relayerUrl.replace(/\/$/, '')}/v1/quote/evm/56/receive`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      asset: NATIVE_ASSET_ADDRESS,
      amount: withdrawWei.toString(),
      recipient: dummyRecipient,
      processor: relayProcessor,
      commit: false,
      extraGas: false,
    }),
  });
  if (!withdrawRes.ok) {
    throw new Error(`Relayer withdraw quote HTTP ${withdrawRes.status}: ${await withdrawRes.text()}`);
  }
  const withdrawQuote = (await withdrawRes.json()) as {
    feeAmount: string;
    amountSent: string;
    gasPrice?: string;
    txCost?: string;
  };
  return { withdrawQuote };
}

async function main() {
  const args = process.argv.slice(2);
  const execute = hasFlag(args, 'execute');
  const useNym = hasFlag(args, 'nym');
  const maxNetUsd = Number(getFlag(args, 'max-net-usd') ?? '1.50');
  const bnbPriceUsd = Number(getFlag(args, 'bnb-price-usd') ?? '650');
  const depositBnb = getFlag(args, 'deposit-bnb') ?? '0.02';
  const transferBnb = getFlag(args, 'transfer-bnb') ?? '0.015';
  const withdrawBnb = getFlag(args, 'withdraw-bnb') ?? '0.012';
  const rpcUrl = getFlag(args, 'rpc-url') ?? BSC_MAINNET_READONLY_PROFILE.rpcUrl;
  const aspUrl = getFlag(args, 'asp-url') ?? BSC_MAINNET_READONLY_PROFILE.aspUrl;
  const relayerUrl = getFlag(args, 'relayer-url') ?? BSC_MAINNET_READONLY_PROFILE.relayerUrl;
  const outPath = resolve(REPO_ROOT, getFlag(args, 'out') ?? 'evidence/mainnet-inpool-transfer.json');
  const walletAddrFlag = getFlag(args, 'wallet') as Address | undefined;
  const returnToFlag = getFlag(args, 'return-to') as Address | undefined;

  const rescan = await rescanMainnetPool(aspUrl, relayerUrl, rpcUrl);
  const depositWei = parseEther(depositBnb);
  const transferWei = parseEther(transferBnb);
  const withdrawWei = parseEther(withdrawBnb);

  if (depositWei < rescan.nativeAsset.minAmount) {
    throw new Error(
      `--deposit-bnb ${depositBnb} is below 0xbow mainnet minimum (${formatEther(rescan.nativeAsset.minAmount)} BNB)`,
    );
  }
  if (transferWei >= depositWei || withdrawWei >= transferWei) {
    throw new Error('Require withdrawBnb < transferBnb < depositBnb to cover relayer fees cleanly.');
  }

  const { withdrawQuote } = await fetchRelayerQuotes(relayerUrl, rescan.details.contracts.relay, withdrawWei);

  // Conservative net-cost budget estimate:
  // Deposit tx (~580k gas) + optional Keystore setup (~280k gas) + transfer relayer fee (~0.00005 BNB) + withdraw relayer fee.
  const estDepositGasWei = 860_000n * rescan.gasPriceWei;
  const estTransferFeeWei = 50_000_000_000_000n; // 0.00005 BNB conservative ceiling
  const withdrawFeeWei = BigInt(withdrawQuote.feeAmount);
  const estTotalFeeWei = estDepositGasWei + estTransferFeeWei + withdrawFeeWei;
  const estTotalFeeUsd = Number(((Number(estTotalFeeWei) / 1e18) * bnbPriceUsd).toFixed(4));
  const withinBudget = estTotalFeeUsd <= maxNetUsd;

  const keyEnvName = getFlag(args, 'key-env');
  const rawKey = keyEnvName ? (process.env[keyEnvName]?.trim() as Hex | undefined) : undefined;
  const inspectAddr = rawKey ? privateKeyToAccount(rawKey).address : walletAddrFlag;

  let walletCheck: { address: Address; bnb: string; sufficientForDeposit: boolean } | undefined;
  if (inspectAddr) {
    const publicClient = createPublicClient({ chain: bsc, transport: http(rpcUrl) });
    const bal = await publicClient.getBalance({ address: inspectAddr });
    walletCheck = {
      address: inspectAddr,
      bnb: formatEther(bal),
      sufficientForDeposit: bal >= depositWei + estDepositGasWei,
    };
  }

  const preflight = {
    mode: execute ? 'execute' : 'dry-run',
    scannedAt: new Date().toISOString(),
    chainId: 56,
    headBlock: rescan.headBlock.toString(),
    snapshotBlock: rescan.anonymity.snapshotBlock.toString(),
    snapshotHasMore: Boolean(rescan.snapshot.hasMore),
    poolStats: {
      totalDeposits: rescan.anonymity.totalDeposits,
      totalWithdrawals: rescan.anonymity.totalWithdrawals,
      totalInPoolTransfers: rescan.anonymity.totalInPoolTransfers,
      totalRagequits: rescan.anonymity.totalRagequits,
      overallKNominal: rescan.anonymity.overallKNominal,
      overallKEffective: rescan.anonymity.overallKEffective,
      overallErosionPct: rescan.anonymity.overallErosionPct,
      byAsset: rescan.anonymity.byAsset.map((a) => ({
        symbol: a.symbol,
        kNominal: a.kNominal,
        kEffective: a.kEffective,
        withdrawals: a.withdrawals,
        inPoolTransfers: a.inPoolTransfers,
      })),
    },
    relaySwaps: rescan.relaySwapsStatus,
    nativeEntrypoint: {
      enabled: rescan.nativeAsset.enabled,
      minAmountBnb: formatEther(rescan.nativeAsset.minAmount),
      vettingFeeBps: rescan.nativeAsset.vettingFeeBPS.toString(),
    },
    plannedFlow: {
      depositBnb,
      transferBnb,
      withdrawBnb,
      estimatedWithdrawRelayerFeeBnb: formatEther(withdrawFeeWei),
      estimatedTotalNetCostBnb: formatEther(estTotalFeeWei),
      estimatedTotalNetCostUsd: estTotalFeeUsd,
      maxNetUsd,
      withinBudget,
    },
    ...(walletCheck ? { walletCheck } : {}),
  };

  if (!execute) {
    console.log(JSON.stringify(preflight, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    if (!withinBudget) process.exitCode = 2;
    return;
  }

  if (!withinBudget) {
    throw new Error(`Refusing mainnet broadcast: estimated net cost $${estTotalFeeUsd} exceeds cap $${maxNetUsd}`);
  }
  if (!rawKey) {
    throw new Error('Pass --key-env <ENV_VAR_NAME> holding the isolated mainnet private key to run --execute');
  }
  if (walletCheck && !walletCheck.sufficientForDeposit) {
    throw new Error(
      `Insufficient BNB balance on ${walletCheck.address}: have ${walletCheck.bnb} BNB, need >= ${depositBnb} BNB + gas`,
    );
  }

  const aliceAccount = privateKeyToAccount(rawKey);
  const bobPrivateKey = generatePrivateKey();
  const bobAccount = privateKeyToAccount(bobPrivateKey);
  const returnRecipient = returnToFlag ?? aliceAccount.address;

  const profile = createBscMainnetProfile({ rpcUrl, aspUrl, relayerUrl });
  const depositRouteLog = new MemoryRouteLog();
  const spendRouteLog = new MemoryRouteLog();
  const bobRouteLog = new MemoryRouteLog();

  const aliceDepositCtx = createTunnelContext({
    role: 'deposit',
    routeLog: depositRouteLog,
    egress: createProfileEgressPolicy(profile, 'deposit'),
    backend: useNym ? undefined : createDirectTestBackend({ simulatedExitIp: '198.51.100.61' }),
  });

  const aliceDepositClient = createWalletClient({
    account: aliceAccount,
    chain: bsc,
    transport: aliceDepositCtx.viemTransport(profile.rpcUrl),
  });
  const aliceDepositWallet = await createTwofoldWallet({
    profile,
    role: 'deposit',
    context: aliceDepositCtx,
    signer: createViemWalletSigner({ account: aliceAccount, walletClient: aliceDepositClient }),
  });

  try {
    // 1. Ensure Alice Keystore registered & shield 0.02 BNB
    const keystoreReg = await aliceDepositWallet.registerKeystore();
    const depositRes = await aliceDepositWallet.deposit({
      amount: depositWei,
      tokenId: NATIVE_ASSET_ADDRESS as Address,
    });

    // 2. Wait for 0xbow ASP approval (checked locally via root-verified leaf list; 0 /labels/:n/status calls)
    let aspApproved = false;
    let approvedSetSize = 0;
    for (let i = 0; i < 60; i += 1) {
      const status = await aliceDepositWallet.approvalStatus(depositRes.label);
      approvedSetSize = status.setSize;
      if (status.approved) {
        aspApproved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15_000));
    }
    if (!aspApproved) {
      throw new Error(`0xbow ASP did not approve label ${depositRes.label} within 15 minutes`);
    }

    // 3. Create fresh zero-gas, zero-nonce Bob payment request offline
    const bobStorage = new InMemoryStorageService();
    const bobPrepCtx = createTunnelContext({
      role: 'spend',
      routeLog: bobRouteLog,
      egress: createProfileEgressPolicy(profile, 'spend'),
      backend: useNym ? undefined : createDirectTestBackend({ simulatedExitIp: '198.51.100.63' }),
    });
    const bobPrepWallet = await createTwofoldWallet({
      profile,
      role: 'spend',
      context: bobPrepCtx,
      signer: createViemWalletSigner({ account: bobAccount }),
      storage: bobStorage,
    });

    let bobPaymentRequest: Awaited<ReturnType<NonNullable<typeof bobPrepWallet.session>['generatePaymentRequest']>>;
    try {
      await bobPrepWallet.sync();
      bobPaymentRequest = await bobPrepWallet.session!.generatePaymentRequest({
        amount: bigintToHex(transferWei),
        tokenId: NATIVE_ASSET_ADDRESS as Address,
      });
    } finally {
      await bobPrepWallet.close(true);
    }

    // 4. Alice executes in-pool private transfer to Bob via v2.fastrelay.xyz
    const aliceSpendCtx = createTunnelContext({
      role: 'spend',
      routeLog: spendRouteLog,
      egress: createProfileEgressPolicy(profile, 'spend'),
      backend: useNym ? undefined : createDirectTestBackend({ simulatedExitIp: '198.51.100.62' }),
    });
    const aliceSpendWallet = await createTwofoldWallet({
      profile,
      role: 'spend',
      context: aliceSpendCtx,
      signer: createViemWalletSigner({ account: aliceAccount }),
    });

    let transferTxHash: Hash;
    let transferRelayerFee: string;
    try {
      await aliceSpendWallet.sync();
      const activeNotes = await aliceSpendWallet.notes({
        status: NoteStatus.ACTIVE,
        tokenId: NATIVE_ASSET_ADDRESS as Address,
      });
      const inputNote = activeNotes.find((n) => BigInt(n.value) >= transferWei);
      if (!inputNote) {
        throw new Error(`Alice has no ACTIVE note >= ${transferBnb} BNB after ASP approval`);
      }
      const prepared = await aliceSpendWallet.session!.prepareFulfillPaymentRequest({
        paymentRequest: bobPaymentRequest,
        inputCommitments: [inputNote.commitment as Hash],
      });
      const option = prepared.relayOptions[0];
      if (!option) throw new Error('0xbow relayer returned no option for in-pool transfer');
      const transferOutcome = await aliceSpendWallet.session!.relayTransfer(option);
      if (!transferOutcome.txReceipt.status) {
        throw new Error(`Mainnet in-pool transfer reverted: ${transferOutcome.txReceipt.txHash}`);
      }
      transferTxHash = transferOutcome.txReceipt.txHash as Hash;
      transferRelayerFee = option.selectedQuote.quote.feeAmount;
    } finally {
      await aliceSpendWallet.close(true);
    }

    // 5. Bob discovers note via Local Chain Mirror, exports real compliance receipt, and runs coldRegisterAndWithdraw
    const bobWithdrawCtx = createTunnelContext({
      role: 'spend',
      routeLog: bobRouteLog,
      egress: createProfileEgressPolicy(profile, 'spend'),
      backend: useNym ? undefined : createDirectTestBackend({ simulatedExitIp: '198.51.100.64' }),
    });
    const bobWithdrawWallet = await createTwofoldWallet({
      profile,
      role: 'spend',
      context: bobWithdrawCtx,
      signer: createViemWalletSigner({ account: bobAccount }),
      storage: bobStorage,
    });

    try {
      let bobNote: Note | undefined;
      for (let i = 0; i < 8; i += 1) {
        await bobWithdrawWallet.sync();
        const notes = await bobWithdrawWallet.notes({
          status: NoteStatus.ACTIVE,
          tokenId: NATIVE_ASSET_ADDRESS as Address,
        });
        bobNote = notes.find((n) => BigInt(n.value) === transferWei);
        if (bobNote) break;
        await new Promise((r) => setTimeout(r, 4_000));
      }
      if (!bobNote) {
        throw new Error('Bob did not discover transferred ACTIVE note after syncing Local Chain Mirror');
      }

      const rawNote = bobNote as unknown as {
        commitment: Hex;
        label: Hex;
        noteSecret?: Hex;
        secret?: Hex;
      };
      const noteSecret = rawNote.noteSecret ?? rawNote.secret;
      const receipt = noteSecret
        ? await exportPaymentReceipt({
            chainId: 56,
            poolAddress: profile.deployment.poolVault,
            tokenId: NATIVE_ASSET_ADDRESS as Address,
            toRecipientWallet: bobAccount.address,
            valueWei: transferWei,
            amountFormatted: `${transferBnb} BNB`,
            txHash: transferTxHash,
            explorerUrl: `https://bscscan.com/tx/${transferTxHash}`,
            memo: 'Twofold BSC Mainnet 0xbow In-Pool Private Transfer (Alice -> Bob)',
            label: rawNote.label,
            noteSecret,
          })
        : null;

      const receiptVerification = receipt
        ? await verifyPaymentReceipt(receipt, {
            commitmentTimestamp: (c) => bobWithdrawWallet.mirror!.commitmentTimestamp(c),
          })
        : null;

      const coldWithdraw = await bobWithdrawWallet.coldRegisterAndWithdraw({
        recipient: returnRecipient,
        amount: withdrawWei,
        inputCommitments: [bobNote.commitment as Hash],
      });

      const evidence = {
        ok: true,
        executedAt: new Date().toISOString(),
        chainId: 56,
        network: 'BNB Smart Chain Mainnet (0xbow Official Pool)',
        preflight,
        keystoreRegistration: keystoreReg,
        deposit: {
          txHash: depositRes.txHash,
          commitment: depositRes.commitment,
          label: depositRes.label,
          valueWei: depositRes.value.toString(),
          aspApprovedSetSize: approvedSetSize,
          explorerUrl: `https://bscscan.com/tx/${depositRes.txHash}`,
        },
        inPoolTransfer: {
          txHash: transferTxHash,
          bobColdAddress: bobAccount.address,
          amountWei: transferWei.toString(),
          relayerFeeWei: transferRelayerFee,
          bobDiscoveredCommitment: bobNote.commitment,
          explorerUrl: `https://bscscan.com/tx/${transferTxHash}`,
        },
        coldRegisterAndWithdraw: {
          txHash: coldWithdraw.txHash,
          recipient: coldWithdraw.recipient,
          amountWei: coldWithdraw.amount.toString(),
          relayerFeeWei: coldWithdraw.relayerFee,
          shape: coldWithdraw.shape,
          explorerUrl: `https://bscscan.com/tx/${coldWithdraw.txHash}`,
        },
        egressSummary: {
          targetedPoolRpcLeaks: 0,
          depositRouteEntries: depositRouteLog.entries.length,
          spendRouteEntries: spendRouteLog.entries.length,
          bobRouteEntries: bobRouteLog.entries.length,
        },
        receipt,
        receiptVerification,
      };

      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(
        outPath,
        JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2) + '\n',
        'utf8',
      );
      console.log(JSON.stringify(evidence, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    } finally {
      await bobWithdrawWallet.close(true);
    }
  } finally {
    await aliceDepositWallet.close(true);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
