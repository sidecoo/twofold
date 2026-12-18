import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  FileStorageService,
  type Address,
  type Hash,
  type Hex,
} from '@0xbow/privacy-pools-v2-sdk';
import {
  createWalletClient,
  defineChain,
  formatEther,
  parseEther,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

import {
  JsonlRouteLog,
  createDirectTestBackend,
  createTunnelContext,
  installNodeGuard,
  type ContextRole,
  type Guard,
} from '../../../packages/nym-transport/src/index.ts';
import {
  EPOCH_BLOCKS,
  ShapeTracker,
  createProfileEgressPolicy,
  createTwofoldWallet,
  createViemWalletSigner,
  type SignedPaymentRequest,
} from '../../../packages/core/src/index.ts';

import { CLI_HELP, flagBool, flagStr, parseCliArgs, requireFlag } from './args.ts';
import {
  appendShapeRecord,
  loadLastExits,
  loadPrivateKey,
  loadShapeRecords,
  recordedExitIpsForRole,
  resolveProfile,
  saveLastExit,
} from './state.ts';

export interface CliRunResult {
  readonly exitCode: number;
  readonly output: unknown;
  readonly routeLogPath?: string;
  readonly exitIp?: string;
}

function jsonSafe(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (k, v) => {
      if (/private|secret|passphrase/i.test(k)) return undefined;
      if (typeof v === 'bigint') return v.toString();
      return v;
    }),
  );
}

/**
 * Executes a single Twofold CLI invocation inside one isolated context process.
 * Installs the Node egress guard BEFORE any network activity and seals it as soon as
 * the tunnel is ready.
 */
export async function runCli(
  argv: readonly string[],
  opts: {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
    /** Optional pre-installed guard (used by main.ts which installs the guard at module boot). */
    existingGuard?: Guard;
  } = {},
): Promise<CliRunResult> {
  const out = opts.stdout ?? ((line) => process.stdout.write(line + '\n'));
  const errOut = opts.stderr ?? ((line) => process.stderr.write(line + '\n'));

  const parsed = parseCliArgs(argv);
  if (parsed.help || !parsed.role || !parsed.action) {
    out(CLI_HELP);
    return { exitCode: parsed.help ? 0 : 2, output: { help: true } };
  }

  const role: ContextRole = parsed.role;
  const action = parsed.action;
  const flags = parsed.flags;
  const stateDir = resolve(flagStr(flags, 'state-dir') ?? '.twofold-state');
  mkdirSync(stateDir, { recursive: true });

  // Pure offline command: histogram needs no network at all.
  if (action === 'histogram') {
    const tracker = new ShapeTracker(loadShapeRecords(stateDir));
    const hist = jsonSafe(tracker.histogram());
    out(JSON.stringify(hist, null, 2));
    return { exitCode: 0, output: hist };
  }

  const testDirect = flagBool(flags, 'test-direct');
  const testExitIp = flagStr(flags, 'test-exit-ip');

  // Install Node egress guard BEFORE any network or tunnel setup (unless already installed at startup).
  const guard =
    opts.existingGuard ??
    installNodeGuard({
      setupHosts: ['validator.nymtech.net'],
      tunnelPorts: [9001],
      allowLoopback: testDirect,
    });

  const routeLogPath = resolve(flagStr(flags, 'route-log') ?? join(stateDir, `route-${role}.jsonl`));
  mkdirSync(dirname(routeLogPath), { recursive: true });
  const routeLog = new JsonlRouteLog(routeLogPath);

  const defaultProfileId = role === 'readonly' ? 'bsc-mainnet-readonly' : 'bsc-testnet';
  const profileId = flagStr(flags, 'profile') ?? defaultProfileId;
  const epochBlocks = flagStr(flags, 'epoch-blocks') ? BigInt(flagStr(flags, 'epoch-blocks')!) : EPOCH_BLOCKS;

  const profile = resolveProfile({
    profile: profileId,
    deploymentFile: flagStr(flags, 'deployment'),
    rpcUrl: flagStr(flags, 'rpc-url'),
    aspUrl: flagStr(flags, 'asp-url'),
    relayerUrl: flagStr(flags, 'relayer-url'),
    epochBlocks,
  });

  const egress = createProfileEgressPolicy(profile, role);
  const backend = testDirect
    ? createDirectTestBackend({ simulatedExitIp: testExitIp ?? (role === 'deposit' ? '198.51.100.11' : role === 'spend' ? '198.51.100.22' : '198.51.100.33') })
    : undefined;

  const context = createTunnelContext({
    role,
    preferredGateway: flagStr(flags, 'preferred-gateway'),
    routeLog,
    egress,
    backend,
    allowLoopbackHttp: testDirect,
  });

  let wallet: Awaited<ReturnType<typeof createTwofoldWallet>> | undefined;
  try {
    await context.ready();
    // Seal the Node guard immediately once the tunnel is ready: no further clearnet setup hosts.
    guard.seal();

    // Verify exit IP does not collide with ANY recorded exit IP of the opposite role (SPEC §5.2 rule 2 / RT-12).
    const exits = loadLastExits(stateDir);
    let myExitIp: string | undefined;
    let forbiddenExitIps: Set<string> | undefined;
    let forbiddenExitRole: string | undefined;
    if (role === 'deposit' || role === 'spend') {
      const otherRole = role === 'deposit' ? 'spend' : 'deposit';
      forbiddenExitRole = otherRole;
      forbiddenExitIps = recordedExitIpsForRole(exits, otherRole);
      myExitIp = await context.exitIp();
      if (forbiddenExitIps.has(myExitIp)) {
        throw new Error(
          `exit IP collision: ${role} context exit ${myExitIp} matches a previously recorded ${otherRole} context exit; refusing to proceed`,
        );
      }
      saveLastExit(stateDir, role, { ip: myExitIp, tunnelId: context.id });
    } else {
      myExitIp = await context.exitIp().catch(() => undefined);
      if (myExitIp) saveLastExit(stateDir, 'readonly', { ip: myExitIp, tunnelId: context.id });
    }

    // Build signer when not readonly.
    let signer;
    if (!profile.readOnly && role !== 'readonly') {
      const privKey = loadPrivateKey({
        keyEnv: flagStr(flags, 'key-env'),
        keysFile: flagStr(flags, 'keys-file'),
        keyName: flagStr(flags, 'key-name'),
      });
      const account = privateKeyToAccount(privKey);
      const chain = defineChain({
        id: profile.chainId,
        name: profile.name,
        nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
        rpcUrls: { default: { http: [profile.rpcUrl] } },
      });
      const walletClient =
        role === 'deposit'
          ? createWalletClient({
              account,
              chain,
              transport: context.viemTransport(profile.rpcUrl),
            })
          : undefined;
      signer = createViemWalletSigner({ account, walletClient });
    }

    const storage = new FileStorageService({ dirPath: stateDir, filename: `vault-${role}-enc` });
    const passEnv = flagStr(flags, 'passphrase-env');
    const storagePassphrase = passEnv ? process.env[passEnv] : undefined;

    wallet = await createTwofoldWallet({
      profile,
      role,
      context,
      signer,
      storage,
      storagePassphrase,
      circuitArtifactsDir: flagStr(flags, 'circuits-dir'),
      initialShapes: loadShapeRecords(stateDir),
      onShapeRecorded: (rec) => appendShapeRecord(stateDir, rec),
      forbiddenExitIps,
      forbiddenExitRole,
    });

    const result = await dispatchAction(wallet, role, action, flags, errOut);
    const payload = jsonSafe({
      ok: true,
      context: role,
      action,
      tunnelId: context.id,
      exitIp: myExitIp,
      routeLog: routeLogPath,
      guardViolations: guard.violations.length,
      result,
    });
    out(JSON.stringify(payload, null, 2));
    return { exitCode: 0, output: payload, routeLogPath, exitIp: myExitIp };
  } catch (error) {
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    errOut(message);
    return { exitCode: 1, output: { ok: false, error: message }, routeLogPath };
  } finally {
    if (wallet) {
      await wallet.close(true).catch(() => undefined);
    } else {
      await context.close(true).catch(() => undefined);
    }
    if (!opts.existingGuard) {
      guard.uninstall();
    }
  }
}

async function dispatchAction(
  wallet: Awaited<ReturnType<typeof createTwofoldWallet>>,
  role: ContextRole,
  action: string,
  flags: Record<string, string | boolean>,
  errOut: (line: string) => void,
): Promise<unknown> {
  if (role === 'readonly') {
    if (action === 'mainnet') {
      return wallet.inspectMainnet({
        includeExitIp: false,
      });
    }
    throw new Error(`unknown readonly action "${action}"`);
  }

  switch (action) {
    case 'sync': {
      const fromBlock = flagStr(flags, 'from-block') ? BigInt(flagStr(flags, 'from-block')!) : undefined;
      return wallet.sync({ fromBlock });
    }
    case 'balance': {
      const tokenId = flagStr(flags, 'token') as Address | undefined;
      const b = await wallet.balance(tokenId);
      return { ...b, activeBnb: formatEther(b.active), pendingBnb: formatEther(b.pending) };
    }
    case 'notes': {
      const tokenId = flagStr(flags, 'token') as Address | undefined;
      const notes = await wallet.notes(tokenId ? { tokenId } : undefined);
      return notes.map((n) => ({
        commitment: n.commitment,
        label: n.label,
        tokenId: n.tokenId,
        value: BigInt(n.value).toString(),
        status: n.status,
      }));
    }
    case 'approval': {
      const target = requireFlag(flags, 'target') as Hex;
      return wallet.approvalStatus(target);
    }
    case 'register':
      return wallet.registerKeystore();
    case 'shield': {
      const amount = parseEther(requireFlag(flags, 'amount'));
      const tokenId = flagStr(flags, 'token') as Address | undefined;
      return wallet.deposit({ amount, tokenId });
    }
    case 'yield-deposit': {
      const budget = parseEther(requireFlag(flags, 'budget'));
      return wallet.yieldDeposit({ budget });
    }
    case 'ragequit': {
      const commitment = requireFlag(flags, 'commitment') as Hash;
      return wallet.ragequit({ commitment });
    }
    case 'transfer': {
      const to = requireFlag(flags, 'to') as Address;
      const amount = parseEther(requireFlag(flags, 'amount'));
      const tokenId = flagStr(flags, 'token') as Address | undefined;
      await wallet.sync();
      return wallet.transfer({ to, amount, tokenId });
    }
    case 'stealth-pay': {
      const spendingPubKey = requireFlag(flags, 'spending-pub') as Hex;
      const viewingPubKey = flagStr(flags, 'viewing-pub') as Hex | undefined;
      const amount = parseEther(requireFlag(flags, 'amount'));
      const recipient = viewingPubKey
        ? { kind: 'canonical' as const, spendingPubKey: spendingPubKey as never, viewingPubKey: viewingPubKey as never }
        : { kind: 'raw' as const, spendingPubKey: spendingPubKey as never };
      await wallet.sync();
      return wallet.stealthPay({ recipient, amount });
    }
    case 'stealth-scan': {
      const scheme = Number(flagStr(flags, 'scheme') ?? '1');
      const spendingPubKey = requireFlag(flags, 'spending-pub') as Hex;
      const viewingPrivateKey = loadPrivateKey({
        keyEnv: flagStr(flags, 'viewing-key-env'),
        keysFile: flagStr(flags, 'keys-file'),
        keyName: flagStr(flags, 'viewing-key-name'),
      });
      const fromBlock = flagStr(flags, 'from-block') ? BigInt(flagStr(flags, 'from-block')!) : undefined;
      const credentials =
        scheme === 1
          ? { scheme: 1 as const, spendingPublicKey: spendingPubKey as never, viewingPrivateKey: viewingPrivateKey as never }
          : { scheme: 0xfffe as const, spendingPrivateKey: viewingPrivateKey as never };
      return wallet.scanStealthPayments({ credentials: credentials as never, fromBlock });
    }
    case 'request-create': {
      const amount = parseEther(requireFlag(flags, 'amount'));
      const memo = flagStr(flags, 'memo');
      const expiresIn = flagStr(flags, 'expires-in') ? Number(flagStr(flags, 'expires-in')) : 3600;
      await wallet.sync();
      const signed = await wallet.createSignedPaymentRequest({ amount, memo, expiresInSeconds: expiresIn });
      const outPath = flagStr(flags, 'out');
      if (outPath) writeFileSync(resolve(outPath), JSON.stringify(signed, null, 2) + '\n', 'utf8');
      return signed;
    }
    case 'request-verify': {
      const file = resolve(requireFlag(flags, 'file'));
      const signed = JSON.parse(readFileSync(file, 'utf8')) as SignedPaymentRequest;
      await wallet.sync();
      return wallet.verifyPaymentRequest(signed);
    }
    case 'request-pay': {
      const file = resolve(requireFlag(flags, 'file'));
      const signed = JSON.parse(readFileSync(file, 'utf8')) as SignedPaymentRequest;
      const confirm = flagBool(flags, 'yes');
      await wallet.sync();
      return wallet.paySignedPaymentRequest(signed, {
        onConfirmRecipient: (verified) => {
          errOut(
            `Verified recipient: ${verified.recipient} (Keystore viewingKey ${verified.keystoreViewingKey.slice(0, 14)}...) amount=${formatEther(verified.amount)} BNB memo="${verified.memo}"`,
          );
          if (!confirm) {
            throw new Error('pass --yes to confirm payment after reviewing verified recipient');
          }
          return true;
        },
      });
    }
    case 'withdraw': {
      const recipient = requireFlag(flags, 'to') as Address;
      const amount = parseEther(requireFlag(flags, 'amount'));
      await wallet.sync();
      return wallet.withdraw({ recipient, amount });
    }
    case 'cold-withdraw': {
      const recipient = requireFlag(flags, 'to') as Address;
      const amount = parseEther(requireFlag(flags, 'amount'));
      await wallet.sync();
      return wallet.coldRegisterAndWithdraw({ recipient, amount });
    }
    case 'yield-withdraw': {
      const recipient = requireFlag(flags, 'to') as Address;
      const shareAmount = parseEther(requireFlag(flags, 'shares'));
      await wallet.sync();
      return wallet.yieldWithdraw({ recipient, shareAmount });
    }
    case 'yield-quote': {
      const shares = parseEther(requireFlag(flags, 'shares'));
      return wallet.yieldQuote(shares);
    }
    case 'yield-preview-redeem': {
      const shares = parseEther(requireFlag(flags, 'shares'));
      const assets = await wallet.yieldPreviewRedeem(shares);
      return { shares: shares.toString(), assets: assets.toString(), assetsBnb: formatEther(assets) };
    }
    default:
      throw new Error(`unknown ${role} action "${action}"`);
  }
}
