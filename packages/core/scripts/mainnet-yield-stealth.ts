#!/usr/bin/env node
/**
 * BSC Mainnet (Chain 56) 0xbow Privacy Pools v2 CLI runner for:
 *   1. Real `USDT -> ppUSDT` Aave v3 yield deposit & partial relayed yield withdrawal (`PPRouter`)
 *   2. Real ERC-5564 atomic stealth withdrawal (`PrivacyPoolRelay.relayAndAnnounce`)
 *
 * Defaults to `--quote-only` (read-only balance check + live relayer fee quote + strict `< $1.00` cap check).
 * Pass `--execute` ONLY with an isolated mainnet wallet key (`--key-env TWOFOLD_MAINNET_PK`) that is NOT
 * concurrently broadcasting from another process (to prevent nonce collisions).
 */
import { createPublicClient, createWalletClient, formatEther, http, parseAbi, parseEther, type Address, type Hex } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { bsc } from 'viem/chains';
import { createDirectTestBackend, createTunnelContext } from '../../nym-transport/src/index.ts';
import {
  BSC_MAINNET_PPUSDT_YIELD,
  BSC_MAINNET_READONLY_PROFILE,
  createBscMainnetProfile,
  createProfileEgressPolicy,
  createTwofoldWallet,
  createViemWalletSigner,
} from '../src/index.ts';
import { evaluateMainnetYieldStealthQuote } from '../src/mainnet-yield-quote.ts';

const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
]);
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

async function fetchLiveQuotes(relayerUrl: string, yieldWithdrawWei: bigint, stealthWithdrawWei: bigint) {
  const detailsRes = await fetch(`${relayerUrl}/v1/details/evm/56`);
  if (!detailsRes.ok) throw new Error(`Relayer details HTTP ${detailsRes.status}`);
  const details = (await detailsRes.json()) as {
    contracts: { relay: Address };
    yield?: Array<{ ppToken: Address; router: Address; underlying: Address }>;
  };
  const dummyRecipient = '0x000000000000000000000000000000000000dEaD' as Address;

  const postQuote = async (processor: Address, amount: bigint) => {
    const res = await fetch(`${relayerUrl}/v1/quote/evm/56/receive`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        asset: BSC_MAINNET_PPUSDT_YIELD.share,
        amount: amount.toString(),
        recipient: dummyRecipient,
        processor,
        commit: false,
        extraGas: false,
      }),
    });
    if (!res.ok) throw new Error(`Relayer quote HTTP ${res.status}: ${await res.text()}`);
    return (await res.json()) as { feeAmount: string; gasPrice: string; txCost: string; amountSent: string };
  };

  const [yieldQuote, stealthQuote] = await Promise.all([
    postQuote(BSC_MAINNET_PPUSDT_YIELD.router, yieldWithdrawWei),
    postQuote(details.contracts.relay, stealthWithdrawWei),
  ]);

  return { details, yieldQuote, stealthQuote };
}

async function main() {
  const args = process.argv.slice(2);
  const execute = hasFlag(args, 'execute');
  const useNym = hasFlag(args, 'nym');
  const maxNetUsd = Number(getFlag(args, 'max-net-usd') ?? '1.00');
  const bnbPriceUsd = Number(getFlag(args, 'bnb-price-usd') ?? '650');
  const depositUsdt = getFlag(args, 'deposit-usdt') ?? '10.5';
  const yieldWithdrawPp = getFlag(args, 'yield-withdraw') ?? '5.5';
  const stealthWithdrawPp = getFlag(args, 'stealth-withdraw') ?? '4.8';
  const rpcUrl = getFlag(args, 'rpc-url') ?? BSC_MAINNET_READONLY_PROFILE.rpcUrl;
  const relayerUrl = getFlag(args, 'relayer-url') ?? BSC_MAINNET_READONLY_PROFILE.relayerUrl;
  const walletAddrFlag = getFlag(args, 'wallet') as Address | undefined;

  const publicClient = createPublicClient({ chain: bsc, transport: http(rpcUrl) });
  const [gasPriceWei, ppUsdtAsset] = await Promise.all([
    publicClient.getGasPrice(),
    publicClient.readContract({
      address: BSC_MAINNET_READONLY_PROFILE.deployment.entrypoint,
      abi: ENTRYPOINT_ABI,
      functionName: 'assets',
      args: [BSC_MAINNET_PPUSDT_YIELD.share],
    }),
  ]);

  const { yieldQuote, stealthQuote } = await fetchLiveQuotes(
    relayerUrl,
    parseEther(yieldWithdrawPp),
    parseEther(stealthWithdrawPp),
  );

  const quoteSummary = evaluateMainnetYieldStealthQuote({
    gasPriceWei,
    bnbPriceUsd,
    yieldWithdrawFeeWei: BigInt(yieldQuote.feeAmount),
    stealthWithdrawFeeWei: BigInt(stealthQuote.feeAmount),
    stealthAsset: 'ppUSDT',
    includeKeystoreSetup: true,
    maxNetCostUsd: maxNetUsd,
  });

  let walletCheck: { address: Address; bnb: string; usdt: string; ppUsdt: string } | undefined;
  const keyEnvName = getFlag(args, 'key-env');
  const rawKey = keyEnvName ? (process.env[keyEnvName]?.trim() as Hex | undefined) : undefined;
  const inspectAddr = rawKey ? privateKeyToAccount(rawKey).address : walletAddrFlag;
  if (inspectAddr) {
    const [bnbBal, usdtBal, ppBal] = await Promise.all([
      publicClient.getBalance({ address: inspectAddr }),
      publicClient.readContract({
        address: BSC_MAINNET_PPUSDT_YIELD.underlying,
        abi: ERC20_ABI,
        functionName: 'balanceOf',
        args: [inspectAddr],
      }),
      publicClient.readContract({
        address: BSC_MAINNET_PPUSDT_YIELD.share,
        abi: ERC20_ABI,
        functionName: 'balanceOf',
        args: [inspectAddr],
      }),
    ]);
    walletCheck = {
      address: inspectAddr,
      bnb: formatEther(bnbBal),
      usdt: formatEther(usdtBal),
      ppUsdt: formatEther(ppBal),
    };
  }

  const preflight = {
    mode: execute ? 'execute' : 'quote-only',
    chainId: 56,
    rpcUrl,
    relayerUrl,
    ppUsdtEntrypoint: {
      enabled: ppUsdtAsset.enabled,
      minAmountPpUsdt: formatEther(ppUsdtAsset.minAmount),
      vettingFeeBps: ppUsdtAsset.vettingFeeBPS.toString(),
    },
    plannedFlows: {
      yieldDepositUsdt: depositUsdt,
      yieldWithdrawPpUsdt: yieldWithdrawPp,
      stealthWithdrawPpUsdt: stealthWithdrawPp,
    },
    liveQuotes: {
      yieldWithdrawFeePpUsdt: formatEther(BigInt(yieldQuote.feeAmount)),
      stealthWithdrawFeePpUsdt: formatEther(BigInt(stealthQuote.feeAmount)),
    },
    quoteSummary,
    ...(walletCheck ? { walletCheck } : {}),
  };

  if (!execute) {
    console.log(JSON.stringify(preflight, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2));
    if (!quoteSummary.withinBudget) {
      process.exitCode = 2;
    }
    return;
  }

  if (!quoteSummary.withinBudget) {
    throw new Error(
      `Refusing broadcast: estimated net cost $${quoteSummary.totalEstimatedNetCostUsd} exceeds cap $${quoteSummary.maxNetCostUsd}`,
    );
  }
  if (!rawKey) {
    throw new Error('Pass --key-env <ENV_VAR_NAME> holding the isolated mainnet private key to run --execute');
  }

  const account = privateKeyToAccount(rawKey);
  const profile = createBscMainnetProfile({ rpcUrl, relayerUrl });
  const depositCtx = createTunnelContext({
    role: 'deposit',
    egress: createProfileEgressPolicy(profile, 'deposit'),
    backend: useNym ? undefined : createDirectTestBackend({ simulatedExitIp: '198.51.100.56' }),
  });
  const spendCtx = createTunnelContext({
    role: 'spend',
    egress: createProfileEgressPolicy(profile, 'spend'),
    backend: useNym ? undefined : createDirectTestBackend({ simulatedExitIp: '198.51.100.57' }),
  });

  const depositWalletClient = createWalletClient({
    account,
    chain: bsc,
    transport: depositCtx.viemTransport(profile.rpcUrl),
  });
  const depositSigner = createViemWalletSigner({ account, walletClient: depositWalletClient });
  const spendSigner = createViemWalletSigner({ account });

  const depositWallet = await createTwofoldWallet({
    profile,
    role: 'deposit',
    context: depositCtx,
    signer: depositSigner,
  });

  try {
    const reg = await depositWallet.registerKeystore();
    const yDep = await depositWallet.yieldDeposit({
      budget: parseEther(depositUsdt),
      shareToken: BSC_MAINNET_PPUSDT_YIELD.share,
    });

    // Wait for 0xbow ASP approval (checked locally against root-verified leaf list)
    let approved = false;
    for (let i = 0; i < 40; i += 1) {
      const status = await depositWallet.approvalStatus(yDep.label);
      if (status.approved) {
        approved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15_000));
    }
    if (!approved) {
      throw new Error(`ASP did not approve ppUSDT deposit label ${yDep.label} within 10 minutes`);
    }

    const spendWallet = await createTwofoldWallet({
      profile,
      role: 'spend',
      context: spendCtx,
      signer: spendSigner,
    });
    try {
      await spendWallet.sync();
      // 1. Relayed ppUSDT -> USDT yield withdrawal via PPRouter back to account
      const yWd = await spendWallet.yieldWithdraw({
        recipient: account.address,
        shareAmount: parseEther(yieldWithdrawPp),
        shareToken: BSC_MAINNET_PPUSDT_YIELD.share,
      });

      // 2. Atomic ERC-5564 stealth withdrawal of remaining ppUSDT note
      await spendWallet.sync();
      const stealthRecipientKey = generatePrivateKey();
      const stealthRecipientAccount = privateKeyToAccount(stealthRecipientKey);
      const stealthWd = await spendWallet.stealthPay({
        recipient: {
          kind: 'raw',
          spendingPubKey: stealthRecipientAccount.publicKey as never,
        },
        amount: parseEther(stealthWithdrawPp),
        tokenId: BSC_MAINNET_PPUSDT_YIELD.share,
      });

      console.log(
        JSON.stringify(
          {
            ok: true,
            preflight,
            keystoreRegistration: reg,
            yieldDeposit: yDep,
            yieldWithdraw: yWd,
            stealthWithdraw: stealthWd,
          },
          (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
          2,
        ),
      );
    } finally {
      await spendWallet.close(true);
    }
  } finally {
    await depositWallet.close(true);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
