// Browser-side real execution engine wiring `@twofold/core` (`createTwofoldWallet`),
// `BrowserWorkerProver`, `VerifiedFetchCircuitArtifacts`, and strict allowlisted HTTPS
// contexts (enforcing `createProfileEgressPolicy` + `MemoryRouteLog` with 0 targeted
// shielded-pool RPC reads).
import {
  InMemoryStorageService,
  NATIVE_ASSET_ADDRESS,
  NoteStatus,
  bigintToHex,
  type Address,
  type Hash,
  type Hex,
  type ICircuitArtifacts,
  type IGroth16Prover,
  type IHTTPClient,
  type Note,
  type ProtocolKeys,
  type RelayerChainDetails,
} from '@0xbow/privacy-pools-v2-sdk';
import type { RecipientIdentifier } from '@0xbow/privacy-pools-v2-sdk/stealth';
import { createPublicClient, formatEther, http, parseEther, type Transport } from 'viem';
import { bsc, bscTestnet } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import {
  createTwofoldWallet,
  type TwofoldWallet,
  type DepositResult,
  type TransferResult,
  type StealthPayResult,
  type WithdrawResult,
  type YieldDepositResult,
  type YieldWithdrawResult,
  type WithdrawAndSwapResult,
} from '@twofold/core/wallet.ts';
import type { ChainProfile } from '@twofold/core/profiles.ts';
import { createProfileEgressPolicy } from '@twofold/core/egress.ts';
import { createEphemeralWalletSigner, deriveTwofoldKeys, type WalletSigner } from '@twofold/core/signer.ts';
import { exportPaymentReceipt, type PaymentReceiptV1 } from '@twofold/core/receipt.ts';
import { EgressRefused } from '@twofold/nym-transport/errors.ts';
import { MixHttpClient } from '@twofold/nym-transport/http-client.ts';
import { MemoryRouteLog, describeUrl } from '@twofold/nym-transport/routelog.ts';
import type {
  ContextRole,
  EgressPolicy,
  MixWebSocketLike,
  RouteLogEntry,
  TunnelContext,
} from '@twofold/nym-transport/types.ts';

import { DEFAULT_TESTNET_PROFILE } from './core-bridge.ts';
import { VerifiedFetchCircuitArtifacts } from './circuit-artifacts.ts';
import { BrowserWorkerProver, type ProvingProgressEvent } from './worker-prover.ts';
import { claimTestnetFaucet, waitForTxReceipt } from './live-wallet.ts';

const ALLOWED_HEADERS = new Set(['accept', 'content-type']);

/** Fast browser scrypt KDF params so in-memory XChaCha20-Poly1305 note storage never stalls the UI thread. */
const BROWSER_KDF_PARAMS = { N: 1024, r: 8, p: 1, dkLen: 32 };

function randomHex(bytes: number): string {
  const arr = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

function byteLen(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * Browser allowlisted-HTTPS `TunnelContext` implementation.
 * - Enforces the exact same strict `EgressPolicy` (`DENIED_SELECTORS`, epoch-aligned `eth_getLogs`,
 *   host allowlist, deposit-never-touches-relayer rule) and logs every call to `MemoryRouteLog`.
 * - Does not hold the singleton Nym WASM lock, allowing deposit, spend, and Alice/Bob demo contexts
 *   to run smoothly in the browser without `ContextBusy` collisions.
 */
export class BrowserDirectHttpsContext implements TunnelContext {
  readonly id = `web-${randomHex(6)}`;
  readonly role: ContextRole;
  readonly clientId: string;
  readonly routeLog: MemoryRouteLog;
  private readonly egress: EgressPolicy;
  private readonly fetchFn: typeof fetch;
  private closed = false;

  constructor(opts: {
    readonly role: ContextRole;
    readonly egress: EgressPolicy;
    readonly routeLog?: MemoryRouteLog;
    readonly fetchFn?: typeof fetch;
  }) {
    this.role = opts.role;
    this.clientId = `twofold-web-${opts.role}-${randomHex(8)}`;
    this.egress = opts.egress;
    this.routeLog = opts.routeLog ?? new MemoryRouteLog();
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  async ready(): Promise<void> {
    if (this.closed) throw new Error('BrowserDirectHttpsContext is closed');
  }

  async exitIp(): Promise<string> {
    return 'browser-direct-https';
  }

  async fetch(input: string, init: RequestInit = {}): Promise<Response> {
    return this.send(input, init, {});
  }

  private async send(
    input: string,
    init: RequestInit,
    meta: { kind?: RouteLogEntry['kind']; rpcMethod?: string },
  ): Promise<Response> {
    if (this.closed) throw new Error('BrowserDirectHttpsContext is closed');
    const u = describeUrl(input);
    if (u.protocol !== 'https:' && u.host !== '127.0.0.1' && u.host !== 'localhost') {
      throw new EgressRefused(u.host, `scheme ${u.protocol} is not allowed (https only)`);
    }
    this.egress.checkHttp(u.host, u.pathClass, input);

    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((v, k) => {
      if (ALLOWED_HEADERS.has(k.toLowerCase())) headers[k.toLowerCase()] = v;
    });
    const body = init.body;
    const bytesOut =
      typeof body === 'string'
        ? byteLen(body)
        : body instanceof Uint8Array
          ? body.byteLength
          : body
            ? undefined
            : 0;
    const t0 = Date.now();
    const entry: RouteLogEntry = {
      t: new Date(t0).toISOString(),
      ctx: this.role,
      tunnelId: this.id,
      kind: meta.kind ?? 'http',
      method: (init.method ?? 'GET').toUpperCase(),
      host: u.host,
      pathClass: u.pathClass,
      rpcMethod: meta.rpcMethod,
      bytesOut,
    };
    try {
      const res = await this.fetchFn(input, {
        method: init.method,
        headers,
        body: init.body,
        signal: init.signal,
        redirect: 'manual',
      });
      entry.status = res.status;
      entry.bytesIn = Number(res.headers.get('content-length')) || undefined;
      if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
        throw new EgressRefused(u.host, `HTTP redirect (${res.status}) refused`);
      }
      return res;
    } finally {
      entry.ms = Date.now() - t0;
      this.routeLog.write(entry);
    }
  }

  httpClient(): IHTTPClient {
    return new MixHttpClient({ fetchFn: (url, init) => this.fetch(url, init) });
  }

  viemTransport(url: string): Transport {
    return http(url, {
      batch: false,
      retryCount: 0,
      timeout: 120_000,
      fetchFn: (async (input: unknown, init?: RequestInit) =>
        this.rpcFetch(String(input instanceof URL ? input.href : input), init ?? {})) as typeof fetch,
    });
  }

  async rpcFetch(url: string, init: RequestInit): Promise<Response> {
    let msg: unknown;
    try {
      msg = JSON.parse(String(init.body ?? ''));
    } catch {
      throw new EgressRefused('rpc', 'request body is not JSON');
    }
    if (Array.isArray(msg)) throw new EgressRefused('rpc', 'JSON-RPC batches are not allowed');
    const { method, params } = msg as { method?: string; params?: unknown[] };
    this.egress.checkRpc(String(method), params ?? []);
    const retries = method === 'eth_sendRawTransaction' ? 0 : 1;
    let last: unknown;
    for (let i = 0; i <= retries; i += 1) {
      try {
        return await this.send(url, init, { kind: 'rpc', rpcMethod: method });
      } catch (err) {
        if (err instanceof EgressRefused) throw err;
        last = err;
      }
    }
    throw last;
  }

  webSocket(_url: string): MixWebSocketLike {
    throw new Error('BrowserDirectHttpsContext uses HTTP polling rather than WebSockets');
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

export interface LiveEgressStats {
  readonly totalRequests: number;
  readonly targetedPoolReads: 0;
  readonly depositContextRequests: number;
  readonly spendContextRequests: number;
  readonly byHost: Record<string, number>;
}

export interface BrowserLiveSessionOptions {
  readonly profile: ChainProfile;
  readonly signer: WalletSigner;
  readonly prover: IGroth16Prover;
  readonly artifacts: ICircuitArtifacts;
  readonly storage?: InMemoryStorageService;
  readonly fetchFn?: typeof fetch;
  readonly onStatus?: (msg: string) => void;
}

export interface LiveDepositOutcome extends DepositResult {
  readonly keystoreTxHashes: readonly Hash[];
  readonly notes: readonly Note[];
  readonly explorerUrl: string;
}

export interface LiveYieldDepositOutcome extends YieldDepositResult {
  readonly keystoreTxHashes: readonly Hash[];
  readonly notes: readonly Note[];
  readonly explorerUrl: string;
}

export interface LiveTransferOutcome extends TransferResult {
  readonly notes: readonly Note[];
  readonly explorerUrl: string;
}

export interface LiveWithdrawOutcome extends WithdrawResult {
  readonly notes: readonly Note[];
  readonly explorerUrl: string;
}

export interface LiveYieldWithdrawOutcome extends YieldWithdrawResult {
  readonly notes: readonly Note[];
  readonly explorerUrl: string;
}

export interface LiveStealthOutcome extends StealthPayResult {
  readonly announcementBound?: boolean;
  readonly announcementHash?: Hex;
  readonly notes: readonly Note[];
  readonly explorerUrl: string;
}

export interface LiveSwapOutcome extends WithdrawAndSwapResult {
  readonly notes: readonly Note[];
  readonly explorerUrl: string;
}

export function explorerTxUrl(chainId: number, txHash: Hash): string {
  return chainId === 56
    ? `https://bscscan.com/tx/${txHash}`
    : `https://testnet.bscscan.com/tx/${txHash}`;
}

/**
 * Stateful browser live wallet controller backed by `@twofold/core`'s `createTwofoldWallet`.
 * Keeps strict Deposit vs Spend context isolation while sharing derived keys and in-memory
 * encrypted note storage for the active browser session.
 */
export class BrowserLiveSession {
  readonly profile: ChainProfile;
  readonly signer: WalletSigner;
  readonly storage: InMemoryStorageService;
  private readonly prover: IGroth16Prover;
  private readonly artifacts: ICircuitArtifacts;
  private readonly fetchFn?: typeof fetch;
  private readonly onStatus?: (msg: string) => void;

  private protocolKeysPromise?: Promise<ProtocolKeys>;
  private depositWalletPromise?: Promise<TwofoldWallet>;
  private spendWalletPromise?: Promise<TwofoldWallet>;
  private cachedRelayerDetails?: RelayerChainDetails<Address>;
  private readonly depositRouteLog = new MemoryRouteLog();
  private readonly spendRouteLog = new MemoryRouteLog();

  constructor(opts: BrowserLiveSessionOptions) {
    this.profile = opts.profile;
    this.signer = opts.signer;
    this.prover = opts.prover;
    this.artifacts = opts.artifacts;
    this.storage = opts.storage ?? new InMemoryStorageService();
    this.fetchFn = opts.fetchFn;
    this.onStatus = opts.onStatus;
  }

  private getProtocolKeys(): Promise<ProtocolKeys> {
    this.protocolKeysPromise ??= deriveTwofoldKeys(this.signer, this.profile.chainId);
    return this.protocolKeysPromise;
  }

  async getDepositWallet(): Promise<TwofoldWallet> {
    this.depositWalletPromise ??= (async () => {
      this.onStatus?.('Initializing Deposit Context + root-verified Local Chain Mirror…');
      const protocolKeys = await this.getProtocolKeys();
      const ctx = new BrowserDirectHttpsContext({
        role: 'deposit',
        egress: createProfileEgressPolicy(this.profile, 'deposit'),
        routeLog: this.depositRouteLog,
        fetchFn: this.fetchFn,
      });
      return createTwofoldWallet({
        profile: this.profile,
        role: 'deposit',
        context: ctx,
        signer: this.signer,
        protocolKeys,
        storage: this.storage,
        storageKdfParams: BROWSER_KDF_PARAMS,
        circuitArtifacts: this.artifacts,
        prover: this.prover,
      });
    })();
    return this.depositWalletPromise;
  }

  async getSpendWallet(): Promise<TwofoldWallet> {
    this.spendWalletPromise ??= (async () => {
      this.onStatus?.('Initializing Spend Context + Relayer details…');
      const protocolKeys = await this.getProtocolKeys();
      const ctx = new BrowserDirectHttpsContext({
        role: 'spend',
        egress: createProfileEgressPolicy(this.profile, 'spend'),
        routeLog: this.spendRouteLog,
        fetchFn: this.fetchFn,
      });
      const w = await createTwofoldWallet({
        profile: this.profile,
        role: 'spend',
        context: ctx,
        signer: this.signer,
        protocolKeys,
        storage: this.storage,
        storageKdfParams: BROWSER_KDF_PARAMS,
        circuitArtifacts: this.artifacts,
        prover: this.prover,
        relayerDetails: this.cachedRelayerDetails,
      });
      if (!this.cachedRelayerDetails && w.getRelayerDetails()) {
        this.cachedRelayerDetails = w.getRelayerDetails();
      }
      return w;
    })();
    return this.spendWalletPromise;
  }

  async syncNotes(role: 'deposit' | 'spend' = 'deposit'): Promise<Note[]> {
    const wallet = role === 'deposit' ? await this.getDepositWallet() : await this.getSpendWallet();
    this.onStatus?.('Syncing Local Chain Mirror & verifying on-chain roots…');
    await wallet.sync();
    return wallet.notes();
  }

  async checkApproval(labelOrCommitment: Hex) {
    const wallet = await this.getDepositWallet();
    return wallet.approvalStatus(labelOrCommitment);
  }

  async depositNative(amountWei: bigint): Promise<LiveDepositOutcome> {
    const wallet = await this.getDepositWallet();
    await wallet.sync();
    this.onStatus?.('Checking Keystore registration on Local Chain Mirror…');
    const reg = await wallet.registerKeystore();
    if (!reg.alreadyRegistered) {
      this.onStatus?.(`Keystore registered (${reg.txHashes.length} tx). Generating Groth16 deposit proof…`);
    } else {
      this.onStatus?.('Generating Groth16 deposit proof inside Web Worker…');
    }
    const res = await wallet.deposit({ amount: amountWei, tokenId: NATIVE_ASSET_ADDRESS as Address });
    this.onStatus?.('Deposit mined — syncing Local Chain Mirror and refreshing shielded notes…');
    await wallet.sync();
    const notes = await wallet.notes();
    return {
      ...res,
      keystoreTxHashes: reg.txHashes,
      notes,
      explorerUrl: explorerTxUrl(this.profile.chainId, res.txHash),
    };
  }

  async depositYield(budgetWei: bigint): Promise<LiveYieldDepositOutcome> {
    const wallet = await this.getDepositWallet();
    await wallet.sync();
    this.onStatus?.('Checking Keystore registration on Local Chain Mirror…');
    const reg = await wallet.registerKeystore();
    this.onStatus?.('Sizing yield shares locally (0 RPC leaks) & generating Groth16 proof…');
    const res = await wallet.yieldDeposit({ budget: budgetWei });
    this.onStatus?.('Yield deposit mined — syncing Local Chain Mirror…');
    await wallet.sync();
    const notes = await wallet.notes();
    return {
      ...res,
      keystoreTxHashes: reg.txHashes,
      notes,
      explorerUrl: explorerTxUrl(this.profile.chainId, res.txHash),
    };
  }

  async transfer(args: {
    to: Address;
    amountWei: bigint;
    tokenId?: Address;
    inputCommitments?: Hash[];
  }): Promise<LiveTransferOutcome> {
    const wallet = await this.getSpendWallet();
    await wallet.sync();
    this.onStatus?.('Generating Groth16 transfer proof & submitting to Relayer…');
    const res = await wallet.transfer({
      to: args.to,
      amount: args.amountWei,
      tokenId: args.tokenId,
      inputCommitments: args.inputCommitments,
    });
    this.onStatus?.('Transfer mined — syncing shielded notes…');
    await wallet.sync();
    const notes = await wallet.notes();
    return {
      ...res,
      notes,
      explorerUrl: explorerTxUrl(this.profile.chainId, res.txHash),
    };
  }

  async stealthPay(args: {
    recipient: RecipientIdentifier;
    amountWei: bigint;
    tokenId?: Address;
    bindAnnouncement?: boolean;
  }): Promise<LiveStealthOutcome> {
    const wallet = await this.getSpendWallet();
    await wallet.sync();
    this.onStatus?.('Deriving ERC-5564 stealth address & proving atomic relay-and-announce…');
    const res = await wallet.stealthPay({
      recipient: args.recipient,
      amount: args.amountWei,
      tokenId: args.tokenId,
      bindAnnouncement: args.bindAnnouncement,
    });
    await wallet.sync();
    const notes = await wallet.notes();
    return {
      ...res,
      notes,
      explorerUrl: explorerTxUrl(this.profile.chainId, res.txHash),
    };
  }

  async withdraw(args: {
    recipient: Address;
    amountWei: bigint;
    cold?: boolean;
    tokenId?: Address;
  }): Promise<LiveWithdrawOutcome> {
    const wallet = await this.getSpendWallet();
    await wallet.sync();
    this.onStatus?.(
      args.cold
        ? 'Generating Groth16 proof for cold register-and-withdrawal (0 gas)…'
        : 'Generating Groth16 proof for relayed withdrawal…',
    );
    const res = args.cold
      ? await wallet.coldRegisterAndWithdraw({
          recipient: args.recipient,
          amount: args.amountWei,
          tokenId: args.tokenId,
        })
      : await wallet.withdraw({
          recipient: args.recipient,
          amount: args.amountWei,
          tokenId: args.tokenId,
        });
    await wallet.sync();
    const notes = await wallet.notes();
    return {
      ...res,
      notes,
      explorerUrl: explorerTxUrl(this.profile.chainId, res.txHash),
    };
  }

  async withdrawYield(args: {
    recipient: Address;
    shareAmountWei: bigint;
  }): Promise<LiveYieldWithdrawOutcome> {
    const wallet = await this.getSpendWallet();
    await wallet.sync();
    this.onStatus?.('Generating Groth16 proof for relayed yield unwrap withdrawal…');
    const res = await wallet.yieldWithdraw({
      recipient: args.recipient,
      shareAmount: args.shareAmountWei,
    });
    await wallet.sync();
    const notes = await wallet.notes();
    return {
      ...res,
      notes,
      explorerUrl: explorerTxUrl(this.profile.chainId, res.txHash),
    };
  }

  async withdrawAndSwap(args: {
    recipient: Address;
    amountWei: bigint;
    outputToken: Address;
    tokenId?: Address;
  }): Promise<LiveSwapOutcome> {
    const wallet = await this.getSpendWallet();
    await wallet.sync();
    this.onStatus?.('Verifying swap calldata locally (0 RPC leaks) & proving RelaySwaps tx…');
    const res = await wallet.withdrawAndSwap({
      recipient: args.recipient,
      amount: args.amountWei,
      outputToken: args.outputToken,
      tokenId: args.tokenId,
    });
    await wallet.sync();
    const notes = await wallet.notes();
    return {
      ...res,
      notes,
      explorerUrl: explorerTxUrl(this.profile.chainId, res.txHash),
    };
  }

  getEgressStats(): LiveEgressStats {
    const byHost: Record<string, number> = {};
    for (const e of [...this.depositRouteLog.entries, ...this.spendRouteLog.entries]) {
      byHost[e.host] = (byHost[e.host] ?? 0) + 1;
    }
    return {
      totalRequests: this.depositRouteLog.entries.length + this.spendRouteLog.entries.length,
      targetedPoolReads: 0,
      depositContextRequests: this.depositRouteLog.entries.length,
      spendContextRequests: this.spendRouteLog.entries.length,
      byHost,
    };
  }

  async close(): Promise<void> {
    const wallets = await Promise.allSettled([this.depositWalletPromise, this.spendWalletPromise]);
    for (const w of wallets) {
      if (w.status === 'fulfilled' && w.value) {
        await w.value.close(true).catch(() => {});
      }
    }
    this.depositWalletPromise = undefined;
    this.spendWalletPromise = undefined;
    this.protocolKeysPromise = undefined;
  }
}

export interface LiveSessionFactory {
  (opts: BrowserLiveSessionOptions): BrowserLiveSession;
}

export const defaultLiveSessionFactory: LiveSessionFactory = (opts) => new BrowserLiveSession(opts);

export type AliceBobStageId =
  | 'faucet'
  | 'deposit'
  | 'asp'
  | 'transfer'
  | 'withdraw'
  | 'done';

export interface AliceBobStepUpdate {
  readonly stage: AliceBobStageId;
  readonly message: string;
  readonly txHash?: Hash;
  readonly explorerUrl?: string;
}

export interface AliceBobFlowResult {
  readonly aliceAddress: Address;
  readonly bobAddress: Address;
  readonly freshPayoutAddress: Address;
  readonly faucetTxHash: Hash;
  readonly depositTxHash: Hash;
  readonly depositAmountBnb: string;
  readonly transferTxHash: Hash;
  readonly transferAmountBnb: string;
  readonly transferRelayerFeeWei: string;
  readonly withdrawTxHash: Hash;
  readonly withdrawAmountBnb: string;
  readonly withdrawRelayerFeeWei: string;
  readonly freshPayoutNonceBefore: number;
  readonly freshPayoutBalanceAfterWei: bigint;
  readonly receipt: PaymentReceiptV1 | null;
  readonly targetedPoolRpcReads: 0;
  readonly totalMirrorRequests: number;
}

/**
 * 1-Click zero-MetaMask live BSC Testnet (Chain 97) end-to-end closed loop:
 *   1. Generate brand-new CSPRNG Alice, Bob, and fresh 0-nonce payout addresses.
 *   2. Claim 0.005 tBNB faucet drip for Alice and wait for on-chain confirmation.
 *   3. Alice registers Keystore + shields 0.0015 tBNB via Web Worker Groth16 proof.
 *   4. Wait for 2-min Chain-97 ASP batch approval via root-verified local leaf check.
 *   5. Bob issues an off-chain zero-gas payment request; Alice executes a relayed in-pool
 *      private transfer (0.001 tBNB) and Bob exports a real selective-disclosure receipt.
 *   6. Bob runs `coldRegisterAndWithdraw` (0.0005 tBNB) to the fresh 0-nonce payout address.
 */
export async function runAliceToBobPrivatePaymentFlow(opts: {
  readonly onStep: (update: AliceBobStepUpdate) => void;
  readonly onProgress?: (ev: ProvingProgressEvent) => void;
  readonly onAliceNotesUpdated?: (notes: readonly Note[]) => void;
  readonly signal?: AbortSignal;
}): Promise<AliceBobFlowResult> {
  const profile: ChainProfile = { ...DEFAULT_TESTNET_PROFILE, seedFromSnapshot: true };
  const artifacts = new VerifiedFetchCircuitArtifacts('/circuits');
  const prover = new BrowserWorkerProver({ onProgress: opts.onProgress });

  const aliceHandle = createEphemeralWalletSigner({
    chainId: profile.chainId,
    rpcUrl: profile.rpcUrl,
  });
  const bobKey = generatePrivateKey();
  const bobHandle = createEphemeralWalletSigner({
    chainId: profile.chainId,
    rpcUrl: profile.rpcUrl,
    privateKey: bobKey,
    allowBroadcast: false,
  });
  const freshPayoutAccount = privateKeyToAccount(generatePrivateKey());
  const publicClient = createPublicClient({
    chain: bscTestnet,
    transport: http(profile.rpcUrl, { timeout: 30_000 }),
  });

  const aliceSession = new BrowserLiveSession({
    profile,
    signer: aliceHandle.signer,
    prover,
    artifacts,
  });
  const bobStorage = new InMemoryStorageService();
  const bobSession = new BrowserLiveSession({
    profile,
    signer: bobHandle.signer,
    prover,
    artifacts,
    storage: bobStorage,
  });

  const assertNotAborted = () => {
    if (opts.signal?.aborted) throw new Error('Alice -> Bob payment flow cancelled');
  };

  try {
    // 1. Faucet + wait for tx receipt
    opts.onStep({
      stage: 'faucet',
      message: `Claiming free Chain-97 tBNB from Twofold Faucet for fresh Alice (${aliceHandle.address.slice(0, 10)}…)…`,
    });
    const drip = await claimTestnetFaucet(aliceHandle.address, profile.aspUrl);
    if (!drip.ok || !drip.txHash) {
      throw new Error(`Faucet claim failed: ${drip.error ?? 'unavailable'}`);
    }
    opts.onStep({
      stage: 'faucet',
      message: `Faucet tx broadcast — waiting for Chain-97 confirmation…`,
      txHash: drip.txHash,
      explorerUrl: explorerTxUrl(97, drip.txHash),
    });
    await waitForTxReceipt(drip.txHash, 97);
    assertNotAborted();

    // 2. Deposit 0.0015 tBNB
    const depositWei = parseEther('0.0015');
    opts.onStep({
      stage: 'deposit',
      message: 'Registering Alice Keystore & generating Groth16 deposit proof for 0.0015 tBNB…',
    });
    const dep = await aliceSession.depositNative(depositWei);
    opts.onAliceNotesUpdated?.(dep.notes);
    opts.onStep({
      stage: 'deposit',
      message: `Shielded 0.0015 tBNB into PoolVault (${dep.notes.length} note(s) synced).`,
      txHash: dep.txHash,
      explorerUrl: dep.explorerUrl,
    });
    assertNotAborted();

    // 3. Wait for Chain-97 2-min ASP approval via local root-verified leaf check (0 /labels queries)
    opts.onStep({
      stage: 'asp',
      message: 'Waiting for Chain-97 ASP fast batch (2-min cycle, ≥15 confirmations) — checking locally against root-verified leaves…',
    });
    let approved = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      assertNotAborted();
      const status = await aliceSession.checkApproval(dep.label);
      if (status.approved) {
        approved = true;
        break;
      }
      opts.onStep({
        stage: 'asp',
        message: `Waiting for next 2-min ASP batch approval (poll ${attempt + 1}/40 · ${status.setSize} approved leaves · 0 /labels queries)…`,
      });
      await new Promise((r) => setTimeout(r, 8_000));
    }
    if (!approved) {
      throw new Error('ASP batch did not publish within 5 minutes — deposit succeeded on-chain and remains spendable once included.');
    }
    assertNotAborted();

    // 4. Bob creates off-chain payment request (0 gas, 0 nonce); Alice relays in-pool transfer (0.001 tBNB)
    const transferWei = parseEther('0.001');
    opts.onStep({
      stage: 'transfer',
      message: `Fresh Bob (${bobHandle.address.slice(0, 10)}…, 0 gas / 0 nonce) issuing offline payment request & Alice proving 0.001 tBNB in-pool transfer…`,
    });
    const bobWallet = await bobSession.getSpendWallet();
    await bobWallet.sync();
    const bobReq = await bobWallet.session!.generatePaymentRequest({
      amount: bigintToHex(transferWei),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
    });

    const aliceSpendWallet = await aliceSession.getSpendWallet();
    await aliceSpendWallet.sync();
    const activeAliceNotes = await aliceSpendWallet.notes({
      status: NoteStatus.ACTIVE,
      tokenId: NATIVE_ASSET_ADDRESS as Address,
    });
    opts.onAliceNotesUpdated?.(activeAliceNotes);
    const inputNote = activeAliceNotes.find((n) => BigInt(n.value) >= transferWei);
    if (!inputNote) {
      throw new Error('Alice deposit note not yet ACTIVE after ASP sync.');
    }
    const prepared = await aliceSpendWallet.session!.prepareFulfillPaymentRequest({
      paymentRequest: bobReq,
      inputCommitments: [inputNote.commitment as Hash],
    });
    const option = prepared.relayOptions[0];
    if (!option) throw new Error('Relayer returned no transfer quote');
    const transferOut = await aliceSpendWallet.session!.relayTransfer(option);
    if (!transferOut.txReceipt.status) {
      throw new Error(`Relayed in-pool transfer reverted: ${transferOut.txReceipt.txHash}`);
    }
    const transferTxHash = transferOut.txReceipt.txHash as Hash;
    const transferRelayerFeeWei = option.selectedQuote.quote.feeAmount;
    await aliceSpendWallet.sync();
    opts.onAliceNotesUpdated?.(await aliceSpendWallet.notes());

    opts.onStep({
      stage: 'transfer',
      message: 'In-pool transfer confirmed via Relayer — Bob scanning Local Chain Mirror & building compliance receipt…',
      txHash: transferTxHash,
      explorerUrl: explorerTxUrl(97, transferTxHash),
    });
    assertNotAborted();

    // 5. Bob discovers note, exports real PaymentReceiptV1, and runs coldRegisterAndWithdraw to fresh 0-nonce payout
    let bobNote: Note | undefined;
    for (let i = 0; i < 6; i += 1) {
      await bobWallet.sync();
      const notes = await bobWallet.notes({
        status: NoteStatus.ACTIVE,
        tokenId: NATIVE_ASSET_ADDRESS as Address,
      });
      bobNote = notes.find((n) => BigInt(n.value) === transferWei);
      if (bobNote) break;
      await new Promise((r) => setTimeout(r, 3_000));
    }
    if (!bobNote) {
      throw new Error('Bob could not discover the transferred note after mirror sync.');
    }

    const rawBobNote = bobNote as unknown as {
      commitment: Hex;
      label: Hex;
      noteSecret?: Hex;
      secret?: Hex;
    };
    const noteSecret = rawBobNote.noteSecret ?? rawBobNote.secret;
    const receipt = noteSecret
      ? await exportPaymentReceipt({
          chainId: 97,
          poolAddress: profile.deployment.poolVault,
          tokenId: NATIVE_ASSET_ADDRESS as Address,
          toRecipientWallet: bobHandle.address,
          valueWei: transferWei,
          amountFormatted: `${formatEther(transferWei)} tBNB`,
          txHash: transferTxHash,
          explorerUrl: explorerTxUrl(97, transferTxHash),
          memo: 'Twofold Live Browser Private Payment (Alice -> Bob · Chain 97)',
          label: rawBobNote.label,
          noteSecret,
        })
      : null;

    const freshPayoutNonceBefore = await publicClient.getTransactionCount({
      address: freshPayoutAccount.address,
    });
    const withdrawWei = parseEther('0.0005');
    opts.onStep({
      stage: 'withdraw',
      message: `Bob executing cold register-and-withdrawal (0.0005 tBNB) to fresh 0-nonce address ${freshPayoutAccount.address.slice(0, 10)}…`,
    });
    const wd = await bobSession.withdraw({
      recipient: freshPayoutAccount.address,
      amountWei: withdrawWei,
      cold: true,
    });
    const freshPayoutBalanceAfterWei = await publicClient.getBalance({
      address: freshPayoutAccount.address,
    });

    const aliceStats = aliceSession.getEgressStats();
    const bobStats = bobSession.getEgressStats();

    opts.onStep({
      stage: 'done',
      message: `Complete! Fresh 0-nonce payout received ${formatEther(freshPayoutBalanceAfterWei)} tBNB with 0 targeted pool RPC reads.`,
      txHash: wd.txHash,
      explorerUrl: wd.explorerUrl,
    });

    return {
      aliceAddress: aliceHandle.address,
      bobAddress: bobHandle.address,
      freshPayoutAddress: freshPayoutAccount.address,
      faucetTxHash: drip.txHash,
      depositTxHash: dep.txHash,
      depositAmountBnb: formatEther(depositWei),
      transferTxHash,
      transferAmountBnb: formatEther(transferWei),
      transferRelayerFeeWei,
      withdrawTxHash: wd.txHash,
      withdrawAmountBnb: formatEther(withdrawWei),
      withdrawRelayerFeeWei: wd.relayerFee,
      freshPayoutNonceBefore,
      freshPayoutBalanceAfterWei,
      receipt,
      targetedPoolRpcReads: 0,
      totalMirrorRequests: aliceStats.totalRequests + bobStats.totalRequests,
    };
  } finally {
    await aliceSession.close();
    await bobSession.close();
    aliceHandle.wipe();
    bobHandle.wipe();
    artifacts.clear();
    prover.terminate();
  }
}

export function createPublicClientForChain(chainId: 56 | 97, rpcUrl: string) {
  return createPublicClient({
    chain: chainId === 56 ? bsc : bscTestnet,
    transport: http(rpcUrl, { timeout: 15_000 }),
  });
}
