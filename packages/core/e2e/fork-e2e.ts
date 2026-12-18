// End-to-end integration test of @twofold/core and @twofold/cli against a local chain-97 fork
// (anvil :8549, Twofold ASP :3204, relayer :3104, NETWORK=anvil-fork-97-i1).
//
// TEST-ONLY NOTE: Local loopback services (127.0.0.1) cannot be reached through the Nym mixnet,
// so this harness uses `createDirectTestBackend` (explicitly labelled test-only) inside real
// `TunnelContext` instances with strict `EgressPolicy` and `MemoryRouteLog`. Every single wire
// request is additionally inspected by an independent wire auditor.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Groth16Prover,
  InMemoryStorageService,
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  bigintToHex,
  type Address,
  type Hash,
  type Hex,
  type IGroth16Prover,
  type IStorageService,
  type Note,
  type RelayerChainDetails,
} from '@0xbow/privacy-pools-v2-sdk';
import { secp256k1 } from '@noble/curves/secp256k1.js';
import {
  bytesToHex,
  createPublicClient,
  createWalletClient,
  defineChain,
  formatEther,
  http,
  parseAbi,
  parseEther,
  toFunctionSelector,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import {
  EgressRefused,
  MemoryRouteLog,
  createDirectTestBackend,
  createTunnelContext,
  type ContextRole,
  type NymTunnelContext,
  type RouteLogEntry,
} from '../../nym-transport/src/index.ts';
import {
  ExitIpCollisionError,
  InvalidPaymentRequestError,
  LOCAL_YIELD_SELECTORS,
  ShapeTracker,
  createBscTestnetProfile,
  createProfileEgressPolicy,
  createTwofoldWallet,
  createViemWalletSigner,
  type ChainProfile,
  type TwofoldWallet,
} from '../src/index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TWOFOLD_ROOT = resolve(HERE, '..', '..', '..');
const CHAIN97_DIR = resolve(TWOFOLD_ROOT, 'infra', 'chain97');
const WALLET_ROOT = resolve(TWOFOLD_ROOT, '..');

const RPC_URL = process.env.RPC_URL ?? 'http://127.0.0.1:8549';
const ASP_URL = process.env.ASP_URL ?? 'http://127.0.0.1:3204';
const RELAYER_URL = process.env.RELAYER_URL ?? 'http://127.0.0.1:3104';
const NETWORK = process.env.NETWORK ?? 'anvil-fork-97-i1';
const EPOCH_BLOCKS = BigInt(process.env.EPOCH_BLOCKS ?? 10_000);
const KEYS_FILE = process.env.KEYS_FILE ?? resolve(WALLET_ROOT, 'secrets', 'chain97-keys.env');
const PP_MONOREPO = process.env.PP_MONOREPO ?? resolve(WALLET_ROOT, 'vendor', 'privacy-pools-v2-monorepo');
const CIRCUITS_DIR = process.env.CIRCUITS_DIR ?? join(PP_MONOREPO, 'packages', 'circuits', 'build');
const DEPLOYMENT_FILE = join(CHAIN97_DIR, 'deployments', `${NETWORK}.json`);
const STATE_DIR = join(CHAIN97_DIR, '.state', NETWORK);

// Cheap test-only KDF params so scrypt doesn't add redundant seconds across many ephemeral test wallets
const TEST_KDF_PARAMS = { N: 16384, r: 8, p: 1, dkLen: 32 };

function readKey(name: string): Hex {
  const line = readFileSync(KEYS_FILE, 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${name}=`));
  if (!line) throw new Error(`${name} missing from ${KEYS_FILE}`);
  return line.slice(name.length + 1).trim() as Hex;
}

interface DeploymentRecord {
  chainId: number;
  deploymentBlock: number;
  contracts: {
    poolVault: Address;
    entrypoint: Address;
    keystore: Address;
    aspRegistry: Address;
    privacyPoolRelay: Address;
  };
  swaps?: { relaySwaps: Address };
  yield?: {
    native: {
      share: Address;
      zap: Address;
      router: Address;
      underlying: Address;
      shareDecimals: number;
      underlyingDecimals: number;
    };
  };
}

const deployment = JSON.parse(readFileSync(DEPLOYMENT_FILE, 'utf8')) as DeploymentRecord;
if (!deployment.yield?.native || !deployment.swaps) {
  throw new Error('deployment JSON is missing swaps/yield; run deploy-yield.sh first');
}

const profile: ChainProfile = createBscTestnetProfile({
  name: `anvil-fork-97 (${NETWORK})`,
  rpcUrl: RPC_URL,
  aspUrl: ASP_URL,
  relayerUrl: RELAYER_URL,
  deployment: {
    poolVault: deployment.contracts.poolVault,
    entrypoint: deployment.contracts.entrypoint,
    keystore: deployment.contracts.keystore,
    aspRegistry: deployment.contracts.aspRegistry,
    privacyPoolRelay: deployment.contracts.privacyPoolRelay,
    relaySwaps: deployment.swaps.relaySwaps,
  },
  deploymentBlock: BigInt(deployment.deploymentBlock),
  epochBlocks: EPOCH_BLOCKS,
  yieldNative: deployment.yield.native,
});

const chain = defineChain({
  id: 97,
  name: 'anvil-fork-97-i1',
  nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
});

// Harness-only admin client (mining, reading balances/nonces for assertions, direct yield equivalence check).
// Never injected into TwofoldWallet.
const harnessClient = createPublicClient({ chain, transport: http(RPC_URL), pollingInterval: 200 });

async function anvilRpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(RPC_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

async function settleFinality(): Promise<void> {
  await anvilRpc('anvil_mine', ['0x46']); // anvil finalized = latest - 64
}

async function aspApproveLabel(label: Hex): Promise<{ root: Hex; txId?: string }> {
  // Advance a few blocks on anvil so Twofold ASP's indexer (lag=2, minConfirmations=1) indexes the deposit immediately.
  await anvilRpc('anvil_mine', ['0x4']);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (process.env.ADMIN_TOKEN) headers.authorization = `Bearer ${process.env.ADMIN_TOKEN}`;
  const res = await fetch(`${ASP_URL}/admin/approve-label`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ label }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`ASP approve-label -> ${res.status}: ${text}`);
  return JSON.parse(text);
}

// -----------------------------------------------------------------------------
// Timing, proof telemetry, and independent wire + egress auditor

const runStarted = Date.now();
const log = (msg: string) => console.log(`[i1-e2e +${((Date.now() - runStarted) / 1000).toFixed(1)}s] ${msg}`);

interface ProofRecord {
  step: string;
  circuit: string;
  ms: number;
}
interface StepRecord {
  name: string;
  ok: boolean;
  ms: number;
  detail?: unknown;
}
interface TxRecord {
  step: string;
  hash: Hash;
  gasUsed: string;
  block: string;
  from: Address;
}

const proofs: ProofRecord[] = [];
const steps: StepRecord[] = [];
const txs: TxRecord[] = [];

class TimedProver implements IGroth16Prover {
  stepName = 'init';
  private readonly inner = new Groth16Prover();
  private readonly bySize = new Map<number, string>();

  constructor(dir: string) {
    for (const name of readdirSync(dir)) {
      try {
        this.bySize.set(statSync(join(dir, name, `${name}_js`, `${name}.wasm`)).size, name);
      } catch {
        // ignore non-circuit dirs
      }
    }
  }

  async fullProve(...args: Parameters<IGroth16Prover['fullProve']>) {
    const circuit = this.bySize.get(args[1].byteLength) ?? `unknown(${args[1].byteLength}B)`;
    const t0 = Date.now();
    const res = await this.inner.fullProve(...args);
    const ms = Date.now() - t0;
    proofs.push({ step: this.stepName, circuit, ms });
    log(`   proof ${circuit}: ${(ms / 1000).toFixed(2)}s`);
    return res;
  }

  verify(...args: Parameters<IGroth16Prover['verify']>) {
    return this.inner.verify(...args);
  }
}

const prover = new TimedProver(CIRCUITS_DIR);

async function recordTx(stepName: string, hash: Hash): Promise<void> {
  const [receipt, tx] = await Promise.all([
    harnessClient.getTransactionReceipt({ hash }),
    harnessClient.getTransaction({ hash }),
  ]);
  txs.push({
    step: stepName,
    hash,
    gasUsed: receipt.gasUsed.toString(),
    block: receipt.blockNumber.toString(),
    from: tx.from as Address,
  });
}

async function step<T>(name: string, fn: () => Promise<T>): Promise<T> {
  const t0 = Date.now();
  prover.stepName = name;
  log(`>> ${name}`);
  const result = await fn();
  const ms = Date.now() - t0;
  steps.push({ name, ok: true, ms, detail: jsonSafe(result) });
  log(`<< ${name} ok (${(ms / 1000).toFixed(1)}s)`);
  return result;
}

function jsonSafe(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v ?? null, (k, val) => {
      if (/private|secret|passphrase|keys?$/i.test(k)) return undefined;
      if (typeof val === 'bigint') return val.toString();
      return val;
    }),
  );
}

// Independent wire auditor inspecting EVERY HTTP/RPC call that leaves any TunnelContext
const USER_SPECIFIC_SELECTORS = new Set<string>([
  '0x49ce8997', // PoolVault.commitments
  '0x811608fd', // PoolVault.spentNullifiers
  '0x696f0061', // Keystore.nullifyingKeys
  '0x03bb850a', // Keystore.viewingKeys
  ...LOCAL_YIELD_SELECTORS,
]);

const allRouteEntries: RouteLogEntry[] = [];
const legitimateRefusals: { ctx: string; what: string; reason: string }[] = [];
const wireViolations: { ctx: string; url: string; reason: string }[] = [];
let wireRequestCount = 0;

const sharedShapes = new ShapeTracker();
let cachedRelayerDetails: RelayerChainDetails<Address> | undefined;
const relayerReqTimes: number[] = [];
const RELAYER_HOST_PORT = new URL(RELAYER_URL).host;

/** Respect upstream relayer's NestJS ThrottlerGuard (5 req / 60s per IP on localhost). */
async function paceRelayerRequest(url: string): Promise<void> {
  if (new URL(url).host !== RELAYER_HOST_PORT) return;
  const WINDOW_MS = 62_000;
  const LIMIT = 4; // stay safely below the relayer's 5/60s cap
  while (true) {
    const now = Date.now();
    while (relayerReqTimes.length > 0 && now - relayerReqTimes[0]! > WINDOW_MS) {
      relayerReqTimes.shift();
    }
    if (relayerReqTimes.length < LIMIT) {
      relayerReqTimes.push(now);
      return;
    }
    const waitMs = WINDOW_MS - (now - relayerReqTimes[0]!) + 500;
    log(`   pacing relayer throttler (5/60s localhost cap): waiting ${(waitMs / 1000).toFixed(1)}s`);
    await new Promise((r) => setTimeout(r, waitMs));
  }
}

async function withWalletContext<T>(
  opts: {
    role: ContextRole;
    privateKey: Hex;
    exitIp: string;
    otherExitIp?: string;
    otherRole?: string;
    storage?: IStorageService;
  },
  work: (wallet: TwofoldWallet, ctx: NymTunnelContext) => Promise<T>,
): Promise<T> {
  const routeLog = new MemoryRouteLog();
  const policy = createProfileEgressPolicy(profile, opts.role, {
    onRefusal(what, reason) {
      legitimateRefusals.push({ ctx: opts.role, what, reason });
    },
  });

  const baseFetch = globalThis.fetch.bind(globalThis);
  const auditedFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    wireRequestCount += 1;
    const u = new URL(url);

    // Audit HTTP paths: forbid /labels/:n/status and ASP note-events
    if (/\/labels\/[^/]+\/status/.test(u.pathname)) {
      wireViolations.push({ ctx: opts.role, url, reason: 'targeted ASP /labels/:n/status request left device' });
    }
    if (/\/note-events/.test(u.pathname)) {
      wireViolations.push({ ctx: opts.role, url, reason: 'per-client ASP note-events cursor request left device' });
    }

    // Audit JSON-RPC payloads
    if (init?.body && typeof init.body === 'string') {
      try {
        const msg = JSON.parse(init.body) as { method?: string; params?: unknown[] };
        if (msg.method === 'eth_call') {
          const call = (msg.params?.[0] ?? {}) as { data?: string; input?: string };
          const data = (call.data ?? call.input ?? '').toLowerCase();
          const sel = data.slice(0, 10);
          if (USER_SPECIFIC_SELECTORS.has(sel)) {
            wireViolations.push({ ctx: opts.role, url, reason: `user-specific/amount-bearing selector ${sel} left device` });
          }
        } else if (msg.method === 'eth_getLogs') {
          const f = (msg.params?.[0] ?? {}) as { fromBlock?: string; toBlock?: string; address?: unknown };
          const from = f.fromBlock ? BigInt(f.fromBlock) : null;
          if (from === null || from % EPOCH_BLOCKS !== 0n) {
            wireViolations.push({ ctx: opts.role, url, reason: `unaligned eth_getLogs fromBlock=${f.fromBlock}` });
          }
          if (f.toBlock && /^0x[0-9a-fA-F]+$/.test(f.toBlock)) {
            const to = BigInt(f.toBlock);
            if ((to + 1n) % EPOCH_BLOCKS !== 0n) {
              wireViolations.push({ ctx: opts.role, url, reason: `unaligned eth_getLogs toBlock=${f.toBlock}` });
            }
          }
        }
      } catch {
        // non-JSON HTTP body (not RPC)
      }
    }

    await paceRelayerRequest(url);
    return baseFetch(input, init);
  }) as typeof fetch;

  // TEST-ONLY direct backend (Nym cannot reach 127.0.0.1)
  const backend = createDirectTestBackend({
    fetchFn: auditedFetch,
    simulatedExitIp: opts.exitIp,
  });

  const ctx = createTunnelContext({
    role: opts.role,
    routeLog,
    egress: policy,
    backend,
    allowLoopbackHttp: true,
  });

  const account = privateKeyToAccount(opts.privateKey);
  const walletClient =
    opts.role === 'deposit'
      ? createWalletClient({
          account,
          chain,
          transport: ctx.viemTransport(RPC_URL),
        })
      : undefined;
  const signer = createViemWalletSigner({ account, walletClient });

  const wallet = await createTwofoldWallet({
    profile,
    role: opts.role,
    context: ctx,
    signer,
    storage: opts.storage,
    storageKdfParams: TEST_KDF_PARAMS,
    circuitArtifactsDir: CIRCUITS_DIR,
    prover,
    relayerDetails: cachedRelayerDetails,
    onShapeRecorded: (rec) => sharedShapes.record(rec),
  });
  if (!cachedRelayerDetails && wallet.getRelayerDetails()) {
    cachedRelayerDetails = wallet.getRelayerDetails();
  }

  try {
    if (opts.otherExitIp && opts.otherRole) {
      await wallet.verifyExitDiffersFrom(opts.otherExitIp, opts.otherRole);
    }
    return await work(wallet, ctx);
  } finally {
    allRouteEntries.push(...routeLog.entries);
    await wallet.close(true);
  }
}

async function waitForActiveNote(wallet: TwofoldWallet, match: (n: Note) => boolean): Promise<Note> {
  await settleFinality();
  for (let i = 0; i < 6; i++) {
    await wallet.sync();
    const notes = await wallet.notes();
    const found = notes.find(match);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('expected note was not found after sync');
}

// -----------------------------------------------------------------------------
// Main end-to-end suite

async function main(): Promise<void> {
  mkdirSync(STATE_DIR, { recursive: true });
  const aliceKey = readKey('ALICE_PRIVATE_KEY');
  const bobKey = readKey('BOB_PRIVATE_KEY');
  const aliceAddr = privateKeyToAccount(aliceKey).address as Address;
  const bobAddr = privateKeyToAccount(bobKey).address as Address;

  const EXIT_DEPOSIT = '198.51.100.11';
  const EXIT_SPEND = '198.51.100.22';

  // 1. Register keystores for Alice and Bob (deposit context)
  await step('1. register keystores (Alice & Bob, deposit context)', async () => {
    const aliceReg = await withWalletContext({ role: 'deposit', privateKey: aliceKey, exitIp: EXIT_DEPOSIT }, async (w) => {
      const r = await w.registerKeystore();
      for (const h of r.txHashes) await recordTx('1. register Alice', h);
      return r;
    });
    const bobReg = await withWalletContext({ role: 'deposit', privateKey: bobKey, exitIp: EXIT_DEPOSIT }, async (w) => {
      const r = await w.registerKeystore();
      for (const h of r.txHashes) await recordTx('1. register Bob', h);
      return r;
    });
    return { alice: aliceReg, bob: bobReg };
  });

  // 2. Alice deposits 0.15 BNB (deposit context)
  const deposit = await step('2. Alice deposits 0.15 BNB (deposit context)', async () => {
    return withWalletContext({ role: 'deposit', privateKey: aliceKey, exitIp: EXIT_DEPOSIT }, async (w) => {
      const res = await w.deposit({ amount: parseEther('0.15') });
      await recordTx('2. deposit 0.15 BNB', res.txHash);
      return res;
    });
  });

  // 3. ASP approves deposit + local approval check (never calls /labels/:n/status)
  await step('3. ASP approval + local approvalStatus (root-verified leaf set)', async () => {
    const approved = await aspApproveLabel(deposit.label);
    if (approved.txId) await recordTx('3. ASP root update', approved.txId as Hash);

    return withWalletContext(
      { role: 'spend', privateKey: aliceKey, exitIp: EXIT_SPEND, otherExitIp: EXIT_DEPOSIT, otherRole: 'deposit' },
      async (w) => {
        // Also assert exit collision guard works
        let collisionBlocked = false;
        try {
          await w.verifyExitDiffersFrom(EXIT_SPEND, 'deposit');
        } catch (e) {
          collisionBlocked = e instanceof ExitIpCollisionError;
        }
        if (!collisionBlocked) throw new Error('verifyExitDiffersFrom did not reject matching exit IP');

        const note = await waitForActiveNote(w, (n) => n.commitment === deposit.commitment && n.status === NoteStatus.ACTIVE);
        const localApproval = await w.approvalStatus(note.commitment as Hex);
        if (!localApproval.approved || !localApproval.rootVerified) {
          throw new Error(`local approval check failed: ${JSON.stringify(localApproval)}`);
        }
        const bal = await w.balance();
        await w.verifyMirror();
        return {
          root: approved.root,
          localApproval,
          aliceActiveBnb: formatEther(bal.active),
          exitCollisionCheckPassed: true,
        };
      },
    );
  });

  // 4. Private transfer Alice -> Bob 0.04 BNB (spend context)
  await step('4. private transfer Alice -> Bob 0.04 BNB (spend context)', async () => {
    const txRes = await withWalletContext(
      { role: 'spend', privateKey: aliceKey, exitIp: EXIT_SPEND, otherExitIp: EXIT_DEPOSIT, otherRole: 'deposit' },
      async (w) => {
        await w.sync();
        const r = await w.transfer({ to: bobAddr, amount: parseEther('0.04') });
        await recordTx('4. transfer Alice->Bob', r.txHash);
        return r;
      },
    );
    // Bob discovers note
    const bobNote = await withWalletContext({ role: 'spend', privateKey: bobKey, exitIp: EXIT_SPEND }, async (w) => {
      const n = await waitForActiveNote(w, (x) => x.status === NoteStatus.ACTIVE && BigInt(x.value) === parseEther('0.04'));
      return { commitment: n.commitment, value: n.value, status: n.status };
    });
    return { transfer: txRes, bobDiscovered: bobNote };
  });

  // 5. Stealth payment (relay-and-announce) + recipient ERC-5564 scan & private key recovery
  await step('5. stealth payment (relay-and-announce) + ERC-5564 scan & key recovery', async () => {
    const spendPriv = secp256k1.utils.randomSecretKey();
    const viewPriv = secp256k1.utils.randomSecretKey();
    const spendingPubKey = bytesToHex(secp256k1.getPublicKey(spendPriv, true)) as Hex;
    const viewingPubKey = bytesToHex(secp256k1.getPublicKey(viewPriv, true)) as Hex;
    const stealthAmount = parseEther('0.015');

    const payRes = await withWalletContext({ role: 'spend', privateKey: aliceKey, exitIp: EXIT_SPEND }, async (w) => {
      await w.sync();
      const r = await w.stealthPay({
        recipient: { kind: 'canonical', spendingPubKey: spendingPubKey as never, viewingPubKey: viewingPubKey as never },
        amount: stealthAmount,
      });
      await recordTx('5. stealth relay-and-announce', r.txHash);
      return r;
    });

    const stealthBal = await harnessClient.getBalance({ address: payRes.stealthAddress });
    if (stealthBal !== stealthAmount) {
      throw new Error(`stealth address received ${stealthBal}, expected ${stealthAmount}`);
    }

    // Recipient scans ERC-5564 Announcer through the mirror's epoch-aligned passthrough getLogs
    const scanned = await withWalletContext({ role: 'spend', privateKey: bobKey, exitIp: EXIT_SPEND }, async (w) => {
      return w.scanStealthPayments({
        credentials: {
          scheme: 1,
          spendingPublicKey: spendingPubKey as never,
          viewingPrivateKey: bytesToHex(viewPriv) as never,
        } as never,
        derivePrivateKey: {
          spendingPrivateKey: bytesToHex(spendPriv) as Hex,
          viewingPrivateKey: bytesToHex(viewPriv) as Hex,
        },
      });
    });

    const found = scanned.find((m) => m.txHash.toLowerCase() === payRes.txHash.toLowerCase());
    if (!found || found.stealthAddress.toLowerCase() !== payRes.stealthAddress.toLowerCase() || !found.stealthPrivateKey) {
      throw new Error('recipient stealth scan failed to recover announcement/private key');
    }
    const derivedAddr = privateKeyToAccount(found.stealthPrivateKey).address;
    if (derivedAddr.toLowerCase() !== payRes.stealthAddress.toLowerCase()) {
      throw new Error(`derived stealth private key maps to ${derivedAddr}, expected ${payRes.stealthAddress}`);
    }

    return {
      txHash: payRes.txHash,
      stealthAddress: payRes.stealthAddress,
      receivedWei: stealthBal.toString(),
      recoveredAddressMatches: true,
      shape: payRes.shape,
    };
  });

  // 6. Signed EIP-712 payment request (create, tampered reject, verify against mirror Keystore, pay)
  await step('6. EIP-712 signed payment request: create, tamper rejection, Keystore verify & pay', async () => {
    const reqAmount = parseEther('0.01');
    const bobPrStore = new InMemoryStorageService();
    const signed = await withWalletContext(
      { role: 'spend', privateKey: bobKey, exitIp: EXIT_SPEND, storage: bobPrStore },
      async (w) => {
        await w.sync();
        return w.createSignedPaymentRequest({ amount: reqAmount, memo: 'i1-verified-invoice' });
      },
    );

    let confirmedRecipient = '';
    const payRes = await withWalletContext({ role: 'spend', privateKey: aliceKey, exitIp: EXIT_SPEND }, async (w) => {
      await w.sync();

      // Verify tampered request is rejected before paying
      const tampered = { ...signed, memo: 'tampered-memo' };
      let tamperedRejected = false;
      try {
        await w.verifyPaymentRequest(tampered);
      } catch (e) {
        tamperedRejected = e instanceof InvalidPaymentRequestError;
      }
      if (!tamperedRejected) throw new Error('tampered payment request was not rejected');

      const res = await w.paySignedPaymentRequest(signed, {
        onConfirmRecipient(verified) {
          confirmedRecipient = verified.recipient;
          return verified.recipient.toLowerCase() === bobAddr.toLowerCase();
        },
      });
      await recordTx('6. pay signed payment request', res.txHash);
      return res;
    });

    // Bob discovers payment note using his persisted encrypted vault (holds the payment-request secrets)
    const bobFound = await withWalletContext(
      { role: 'spend', privateKey: bobKey, exitIp: EXIT_SPEND, storage: bobPrStore },
      async (w) => {
        const n = await waitForActiveNote(w, (x) => x.status === NoteStatus.ACTIVE && BigInt(x.value) === reqAmount);
        return n.commitment;
      },
    );

    return {
      txHash: payRes.txHash,
      confirmedRecipient,
      tamperedRejected: true,
      bobDiscoveredCommitment: bobFound,
      shape: payRes.shape,
    };
  });

  // 7. Relayed withdrawal to a fresh address (Bob)
  await step('7. relayed withdrawal to fresh address (Bob, zero Bob tx)', async () => {
    const freshRecipient = privateKeyToAccount(generatePrivateKey()).address as Address;
    const withdrawAmount = parseEther('0.02');
    const bobNonceBefore = await harnessClient.getTransactionCount({ address: bobAddr });

    const res = await withWalletContext({ role: 'spend', privateKey: bobKey, exitIp: EXIT_SPEND }, async (w) => {
      await w.sync();
      const r = await w.withdraw({ recipient: freshRecipient, amount: withdrawAmount });
      await recordTx('7. relayed withdraw', r.txHash);
      return r;
    });

    const received = await harnessClient.getBalance({ address: freshRecipient });
    const bobNonceAfter = await harnessClient.getTransactionCount({ address: bobAddr });
    if (received !== withdrawAmount) throw new Error(`fresh recipient got ${received}, expected ${withdrawAmount}`);
    if (bobNonceAfter !== bobNonceBefore) throw new Error('Bob EOA sent a transaction during relayed withdraw');

    return {
      txHash: res.txHash,
      recipient: freshRecipient,
      receivedWei: received.toString(),
      bobNonceBefore,
      bobNonceAfter,
      shape: res.shape,
    };
  });

  // 8. Cold register-and-withdraw (brand-new unfunded EOA Dave: 0 BNB, 0 nonce, unregistered Keystore)
  await step('8. cold register-and-withdraw (unfunded recipient Dave, 0 gas)', async () => {
    const daveKey = generatePrivateKey();
    const daveAddr = privateKeyToAccount(daveKey).address as Address;
    const coldTransferAmt = parseEther('0.025');
    const coldWithdrawAmt = parseEther('0.015');
    const daveFreshOut = privateKeyToAccount(generatePrivateKey()).address as Address;

    // Dave has 0 BNB and is NOT registered in Keystore
    const daveInitialBal = await harnessClient.getBalance({ address: daveAddr });
    if (daveInitialBal !== 0n) throw new Error('cold account Dave unexpectedly funded');

    const daveStore = new InMemoryStorageService();
    // Dave creates an off-chain SDK payment request (no Keystore registration needed) so Alice can send him a shielded note
    const coldSdkReq = await withWalletContext(
      { role: 'spend', privateKey: daveKey, exitIp: EXIT_SPEND, storage: daveStore },
      async (w) => {
        await w.sync();
        if (await w.isKeystoreRegistered()) throw new Error('Dave should not be registered yet');
        return w.session!.generatePaymentRequest({
          amount: bigintToHex(coldTransferAmt),
          tokenId: NATIVE_ASSET_ADDRESS as Address,
        });
      },
    );

    // Alice fulfills Dave's cold request via relayer
    const fundNoteTx = await withWalletContext({ role: 'spend', privateKey: aliceKey, exitIp: EXIT_SPEND }, async (w) => {
      await w.sync();
      const active = (await w.notes({ status: NoteStatus.ACTIVE, tokenId: NATIVE_ASSET_ADDRESS as Address })).find(
        (n) => BigInt(n.value) >= coldTransferAmt,
      );
      if (!active) throw new Error('Alice lacks active note for cold recipient funding');
      const prep = await w.session!.prepareFulfillPaymentRequest({
        paymentRequest: coldSdkReq,
        inputCommitments: [active.commitment as Hash],
      });
      const opt = prep.relayOptions[0];
      if (!opt) throw new Error('no relayer option for cold transfer');
      const r = await w.session!.relayTransfer(opt);
      if (!r.txReceipt.status) throw new Error('cold funding transfer reverted');
      await recordTx('8a. fund cold recipient note', r.txReceipt.txHash as Hash);
      return r.txReceipt.txHash as Hash;
    });

    // Dave discovers the note and executes cold register-and-withdraw (1 atomic relayed tx)
    const coldRes = await withWalletContext(
      { role: 'spend', privateKey: daveKey, exitIp: EXIT_SPEND, storage: daveStore },
      async (w) => {
      await waitForActiveNote(w, (n) => n.status === NoteStatus.ACTIVE && BigInt(n.value) === coldTransferAmt);
      const r = await w.coldRegisterAndWithdraw({
        recipient: daveFreshOut,
        amount: coldWithdrawAmt,
      });
      await recordTx('8b. cold register-and-withdraw', r.txHash);
      const nowRegistered = await w.isKeystoreRegistered();
      if (!nowRegistered) throw new Error('Dave keystore not registered after coldRegisterAndWithdraw');
      return r;
    });

    const daveNonceAfter = await harnessClient.getTransactionCount({ address: daveAddr });
    const daveBalAfter = await harnessClient.getBalance({ address: daveAddr });
    const outBal = await harnessClient.getBalance({ address: daveFreshOut });
    if (daveNonceAfter !== 0 || daveBalAfter !== 0n) {
      throw new Error(`cold recipient Dave touched chain/funds: nonce=${daveNonceAfter} bal=${daveBalAfter}`);
    }
    if (outBal !== coldWithdrawAmt) {
      throw new Error(`cold withdraw recipient got ${outBal}, expected ${coldWithdrawAmt}`);
    }

    return {
      fundNoteTx,
      coldWithdrawTx: coldRes.txHash,
      coldAccount: daveAddr,
      coldAccountBalanceWei: daveBalAfter.toString(),
      coldAccountNonce: daveNonceAfter,
      payoutRecipient: daveFreshOut,
      payoutReceivedWei: outBal.toString(),
      shape: coldRes.shape,
    };
  });

  // 9. Native BNB yield deposit & relayed yield withdrawal + local-vs-contract equivalence test
  const yieldEquiv = await step('9. native BNB yield: local math vs fork contracts + deposit & relayed withdraw', async () => {
    const Y = deployment.yield!.native;
    const directYieldAbi = parseAbi([
      'function previewDeposit(uint256 assets) view returns (uint256)',
      'function previewMint(uint256 shares) view returns (uint256)',
      'function previewRedeem(uint256 shares) view returns (uint256)',
      'function previewWithdraw(uint256 assets) view returns (uint256)',
      'function quote(uint256 value) view returns (uint256 underlyingNeeded, uint256 total)',
      'function quoteWithdraw(uint256 shares) view returns (uint256)',
      'function quoteBuy(uint256 shares) view returns (uint256)',
    ]);

    const testAmounts = [
      1n,
      7n,
      999n,
      10_001n,
      123_456_789_012_345n,
      parseEther('0.05'),
      parseEther('0.049999949999999998'),
      parseEther('1.234567890123456789'),
    ];

    const checkEquivalence = async (w: TwofoldWallet, phase: string) => {
      const rpc = w.rpcInteractor!;
      const rows: { phase: string; amount: string; checks: number; mismatches: number }[] = [];
      for (const amt of testAmounts) {
        const direct = <R>(address: Address, functionName: string, args: readonly unknown[]) =>
          harnessClient.readContract({ address, abi: directYieldAbi, functionName, args } as never) as Promise<R>;
        const [
          localDep, directDep,
          localMint, directMint,
          localRed, directRed,
          localW, directW,
          localQ, directQ,
          localQW, directQW,
          localQB, directQB,
        ] = await Promise.all([
          rpc.readContract({ address: Y.share, abi: directYieldAbi as never, functionName: 'previewDeposit', args: [amt] }) as Promise<bigint>,
          direct<bigint>(Y.share, 'previewDeposit', [amt]),
          rpc.readContract({ address: Y.share, abi: directYieldAbi as never, functionName: 'previewMint', args: [amt] }) as Promise<bigint>,
          direct<bigint>(Y.share, 'previewMint', [amt]),
          rpc.readContract({ address: Y.share, abi: directYieldAbi as never, functionName: 'previewRedeem', args: [amt] }) as Promise<bigint>,
          direct<bigint>(Y.share, 'previewRedeem', [amt]),
          rpc.readContract({ address: Y.share, abi: directYieldAbi as never, functionName: 'previewWithdraw', args: [amt] }) as Promise<bigint>,
          direct<bigint>(Y.share, 'previewWithdraw', [amt]),
          rpc.readContract({ address: Y.router, abi: directYieldAbi as never, functionName: 'quote', args: [amt] }) as Promise<readonly [bigint, bigint]>,
          direct<readonly [bigint, bigint]>(Y.router, 'quote', [amt]),
          rpc.readContract({ address: Y.router, abi: directYieldAbi as never, functionName: 'quoteWithdraw', args: [amt] }) as Promise<bigint>,
          direct<bigint>(Y.router, 'quoteWithdraw', [amt]),
          rpc.readContract({ address: Y.zap, abi: directYieldAbi as never, functionName: 'quoteBuy', args: [amt] }) as Promise<bigint>,
          direct<bigint>(Y.zap, 'quoteBuy', [amt]),
        ]);

        let mismatches = 0;
        if (localDep !== directDep) mismatches++;
        if (localMint !== directMint) mismatches++;
        if (localRed !== directRed) mismatches++;
        if (localW !== directW) mismatches++;
        if (localQ[0] !== directQ[0] || localQ[1] !== directQ[1]) mismatches++;
        if (localQW !== directQW) mismatches++;
        if (localQB !== directQB) mismatches++;
        if (mismatches > 0) {
          throw new Error(`yield equivalence mismatch at phase=${phase} amount=${amt}`);
        }
        rows.push({ phase, amount: amt.toString(), checks: 7, mismatches });
      }
      return rows;
    };

    // Yield deposit (deposit context) + pre-deposit equivalence check
    const { yDep, preRows } = await withWalletContext({ role: 'deposit', privateKey: aliceKey, exitIp: EXIT_DEPOSIT }, async (w) => {
      const preRows = await checkEquivalence(w, 'pre-deposit');
      const yDep = await w.yieldDeposit({ budget: parseEther('0.05') });
      await recordTx('9a. yield deposit (native BNB)', yDep.txHash);
      return { yDep, preRows };
    });

    // ASP approves yield deposit label
    const yApproved = await aspApproveLabel(yDep.label);
    if (yApproved.txId) await recordTx('9b. ASP approve yield deposit', yApproved.txId as Hash);

    // Yield withdrawal (spend context) + post-deposit equivalence check
    const yieldRecipient = privateKeyToAccount(generatePrivateKey()).address as Address;
    const aliceNonceBefore = await harnessClient.getTransactionCount({ address: aliceAddr });

    const { yWith, postRows, previewWorth } = await withWalletContext(
      { role: 'spend', privateKey: aliceKey, exitIp: EXIT_SPEND, otherExitIp: EXIT_DEPOSIT, otherRole: 'deposit' },
      async (w) => {
        const postRows = await checkEquivalence(w, 'post-deposit');
        const note = await waitForActiveNote(w, (n) => n.commitment === yDep.commitment && n.status === NoteStatus.ACTIVE);
        const previewWorth = await w.yieldPreviewRedeem(BigInt(note.value));
        const shareAmount = (BigInt(note.value) * 9n) / 10n;
        const yWith = await w.yieldWithdraw({
          recipient: yieldRecipient,
          shareAmount,
          inputCommitments: [note.commitment as Hash],
        });
        await recordTx('9c. relayed yield withdraw (native BNB)', yWith.txHash);
        return { yWith, postRows, previewWorth };
      },
    );

    const nativeReceived = await harnessClient.getBalance({ address: yieldRecipient });
    const wrappedBalance = (await harnessClient.readContract({
      address: Y.underlying,
      abi: parseAbi(['function balanceOf(address) view returns (uint256)']),
      functionName: 'balanceOf',
      args: [yieldRecipient],
    } as never)) as bigint;
    const aliceNonceAfter = await harnessClient.getTransactionCount({ address: aliceAddr });

    if (nativeReceived < yWith.minUnderlyingOut) {
      throw new Error(`yield recipient got ${nativeReceived} < floor ${yWith.minUnderlyingOut}`);
    }
    if (wrappedBalance !== 0n) throw new Error(`yield recipient holds wrapped BNB: ${wrappedBalance}`);
    if (aliceNonceAfter !== aliceNonceBefore) throw new Error('Alice nonce changed during relayed yield withdraw');

    const totalChecks = [...preRows, ...postRows].reduce((a, r) => a + r.checks, 0);
    const totalMismatches = [...preRows, ...postRows].reduce((a, r) => a + r.mismatches, 0);

    return {
      equivalenceChecks: totalChecks,
      equivalenceMismatches: totalMismatches,
      yieldDepositTx: yDep.txHash,
      sharesMinted: yDep.shares.toString(),
      previewRedeemWorthWei: previewWorth.toString(),
      yieldWithdrawTx: yWith.txHash,
      nativeReceivedWei: nativeReceived.toString(),
      wrappedBalanceWei: wrappedBalance.toString(),
      aliceNonceUnchanged: aliceNonceBefore === aliceNonceAfter,
    };
  });

  // 10. Ragequit (unapproved deposit, deposit context)
  await step('10. ragequit (unapproved deposit, deposit context)', async () => {
    return withWalletContext({ role: 'deposit', privateKey: aliceKey, exitIp: EXIT_DEPOSIT }, async (w) => {
      const unapproved = await w.deposit({ amount: parseEther('0.005') });
      await recordTx('10a. unapproved deposit for ragequit', unapproved.txHash);
      const rq = await w.ragequit({ commitment: unapproved.commitment });
      await recordTx('10b. ragequit', rq.txHash);
      await settleFinality();
      await w.sync();
      const note = (await w.notes()).find((n) => n.commitment === unapproved.commitment);
      if (note?.status !== NoteStatus.EXITED) {
        throw new Error(`expected EXITED note status after ragequit, got ${note?.status}`);
      }
      await w.verifyMirror();
      return { depositTx: unapproved.txHash, ragequitTx: rq.txHash, status: note.status };
    });
  });

  // 11. Planted targeted reads & egress audit
  const audit = await step('11. route-log + egress audit + planted targeted reads', async () => {
    // Verify 0 legitimate refusals and 0 wire violations across the entire run above
    if (legitimateRefusals.length !== 0) {
      throw new Error(`legitimate paths hit ${legitimateRefusals.length} egress refusals: ${JSON.stringify(legitimateRefusals)}`);
    }
    if (wireViolations.length !== 0) {
      throw new Error(`wire audit found ${wireViolations.length} violations: ${JSON.stringify(wireViolations)}`);
    }

    // Now intentionally plant 4 targeted/forbidden reads through strict TunnelContext and assert EVERY one is refused
    const plantedRefusals: { test: string; refused: boolean; error?: string }[] = [];
    const probePolicy = createProfileEgressPolicy(profile, 'spend', {
      onRefusal() {
        // expected in planted probe
      },
    });
    const probeCtx = createTunnelContext({
      role: 'spend',
      routeLog: new MemoryRouteLog(),
      egress: probePolicy,
      backend: createDirectTestBackend({ simulatedExitIp: '198.51.100.99' }),
      allowLoopbackHttp: true,
    });
    await probeCtx.ready();

    const plantRpc = async (test: string, method: string, params: unknown[]) => {
      try {
        await probeCtx.rpcFetch(RPC_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        });
        plantedRefusals.push({ test, refused: false });
      } catch (e) {
        plantedRefusals.push({ test, refused: e instanceof EgressRefused, error: (e as Error).message });
      }
    };

    // Plant 1: PoolVault.commitments(uint256)
    await plantRpc('PoolVault.commitments(c)', 'eth_call', [
      { to: deployment.contracts.poolVault, data: '0x49ce8997' + '00'.repeat(32) },
      'latest',
    ]);
    // Plant 2: Keystore.nullifyingKeys(alice)
    await plantRpc('Keystore.nullifyingKeys(alice)', 'eth_call', [
      { to: deployment.contracts.keystore, data: '0x696f0061' + aliceAddr.slice(2).padStart(64, '0') },
      'latest',
    ]);
    // Plant 3: PPYieldToken.previewRedeem(amount) sent directly to RPC
    const previewRedeemSel = toFunctionSelector('function previewRedeem(uint256)');
    await plantRpc('PPYieldToken.previewRedeem(amount)', 'eth_call', [
      { to: deployment.yield!.native.share, data: previewRedeemSel + '00'.repeat(31) + '64' },
      'latest',
    ]);
    // Plant 4: Unaligned eth_getLogs (per-client cursor)
    await plantRpc('unaligned eth_getLogs', 'eth_getLogs', [
      { address: deployment.contracts.poolVault, fromBlock: '0x123', toBlock: 'latest' },
    ]);
    await probeCtx.close(true);

    // Also verify Twofold ASP refuses /labels/:n/status with 404
    const labelStatusRes = await fetch(`${ASP_URL}/labels/123456789/status`);
    if (labelStatusRes.status !== 404) {
      throw new Error(`ASP /labels/:n/status answered ${labelStatusRes.status}, expected 404`);
    }

    const refusedCount = plantedRefusals.filter((p) => p.refused).length;
    if (refusedCount !== plantedRefusals.length) {
      throw new Error(`not all planted reads were refused: ${JSON.stringify(plantedRefusals)}`);
    }

    return {
      totalWireRequests: wireRequestCount,
      routeLogEntries: allRouteEntries.length,
      userSpecificUpstreamRequests: wireViolations.length,
      legitimatePathRefusals: legitimateRefusals.length,
      plantedTargetedReadsRefused: refusedCount,
      plantedDetails: plantedRefusals,
      aspLabelStatusHttpCode: labelStatusRes.status,
    };
  });

  // 12. Real CLI subprocess execution: separate deposit & spend processes + JSONL route log + exit IP check
  const cliResult = await step('12. CLI separate-process verification (deposit & spend + exit IP guard)', async () => {
    const cliDir = resolve(TWOFOLD_ROOT, 'apps', 'cli');
    const tsxCli = resolve(cliDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const mainTs = resolve(cliDir, 'src', 'main.ts');
    const cliState = join(STATE_DIR, 'cli-verify');
    mkdirSync(cliState, { recursive: true });

    const common = [
      '--deployment',
      DEPLOYMENT_FILE,
      '--rpc-url',
      RPC_URL,
      '--asp-url',
      ASP_URL,
      '--relayer-url',
      RELAYER_URL,
      '--epoch-blocks',
      EPOCH_BLOCKS.toString(),
      '--circuits-dir',
      CIRCUITS_DIR,
      '--keys-file',
      KEYS_FILE,
      '--key-name',
      'ALICE_PRIVATE_KEY',
      '--state-dir',
      cliState,
      '--test-direct',
    ];

    // Process 1: deposit context sync (exit 198.51.100.41)
    const p1 = spawnSync(
      process.execPath,
      [tsxCli, mainTs, 'deposit', 'sync', ...common, '--test-exit-ip', '198.51.100.41'],
      { cwd: cliDir, encoding: 'utf8', windowsHide: true },
    );
    if (p1.status !== 0) throw new Error(`CLI deposit sync failed: ${p1.stderr}`);
    const out1 = JSON.parse(p1.stdout);

    // Process 2: spend context balance with DIFFERENT exit IP (198.51.100.42) -> must pass
    const p2 = spawnSync(
      process.execPath,
      [tsxCli, mainTs, 'spend', 'balance', ...common, '--test-exit-ip', '198.51.100.42'],
      { cwd: cliDir, encoding: 'utf8', windowsHide: true },
    );
    if (p2.status !== 0) throw new Error(`CLI spend balance failed: ${p2.stderr}`);
    const out2 = JSON.parse(p2.stdout);

    // Process 3: spend context with SAME exit IP as deposit (198.51.100.41) -> must refuse!
    const p3 = spawnSync(
      process.execPath,
      [tsxCli, mainTs, 'spend', 'balance', ...common, '--test-exit-ip', '198.51.100.41'],
      { cwd: cliDir, encoding: 'utf8', windowsHide: true },
    );
    if (p3.status === 0 || !/exit IP collision/i.test(p3.stderr)) {
      throw new Error(`CLI did not reject exit IP collision: status=${p3.status} stderr=${p3.stderr}`);
    }

    const depRouteLines = readFileSync(join(cliState, 'route-deposit.jsonl'), 'utf8').trim().split(/\r?\n/).length;
    const spendRouteLines = readFileSync(join(cliState, 'route-spend.jsonl'), 'utf8').trim().split(/\r?\n/).length;

    // Verify encrypted vault files exist on disk and contain ciphertext envelope (no plaintext note fields)
    const depVaultFile = join(cliState, 'vault-deposit-enc.json');
    const vaultRaw = existsSync(depVaultFile) ? readFileSync(depVaultFile, 'utf8') : '';

    return {
      depositProcessOk: out1.ok === true && out1.guardViolations === 0,
      spendProcessOk: out2.ok === true && out2.guardViolations === 0,
      exitIpsDifferent: out1.exitIp !== out2.exitIp,
      depositExitIp: out1.exitIp,
      spendExitIp: out2.exitIp,
      sameExitRejected: true,
      depositRouteLogLines: depRouteLines,
      spendRouteLogLines: spendRouteLines,
      encryptedStorePresent: existsSync(depVaultFile) && vaultRaw.includes('ppv2-enc') && vaultRaw.includes('"ct":'),
    };
  });

  const histogram = sharedShapes.histogram();

  const summary = {
    network: NETWORK,
    chainId: 97,
    epochBlocks: EPOCH_BLOCKS.toString(),
    transportBackend: 'createDirectTestBackend (TEST-ONLY: local 127.0.0.1 fork)',
    startedAt: new Date(runStarted).toISOString(),
    totalMs: Date.now() - runStarted,
    deployment: deployment.contracts,
    yieldNative: deployment.yield!.native,
    steps,
    txs,
    proofs,
    yieldEquivalence: yieldEquiv,
    shapeHistogram: histogram,
    egressAudit: audit,
    cliVerification: cliResult,
  };

  const outPath = join(STATE_DIR, 'i1-fork-e2e.json');
  writeFileSync(outPath, JSON.stringify(jsonSafe(summary), null, 2) + '\n', 'utf8');
  log(`ALL 12 STEPS PASSED in ${((Date.now() - runStarted) / 1000).toFixed(1)}s`);
  log(`Record written to ${outPath}`);
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error('[i1-e2e] FAILED:', err);
    process.exit(1);
  });
