# Twofold — Package Interface Contract (2026-12-18)

This file defines the interfaces each Twofold package provides and consumes so all modules compose cleanly. Spec: `SPEC.md` (v2).

Common rules for every lane:
- TypeScript, ESM, Node ≥ 24; vitest. During parallel lanes each package installs standalone in its own directory; npm workspaces are wired at integration.
- SDK: `@0xbow/privacy-pools-v2-sdk@1.1.0` (exact). viem `2.45.3` (the SDK's pin).
- No private key, mnemonic, ASP key or relayer key in the repo or in logs. Keys load from `S2-wallet/secrets/` or env.
- Logs never contain request bodies, note fields, addresses of the user, or query strings beyond the route class.
- Stop only processes started by the harness, by PID.

---

## L1 `packages/nym-transport` — network layer

Provides:

```ts
type ContextRole = 'deposit' | 'spend' | 'readonly';

interface TunnelContextOptions {
  role: ContextRole;
  clientId?: string;            // default: random per context instance
  preferredGateway?: string;
  preferredIpr?: string;
  dohEndpoints?: string[];      // default: one pinned resolver (configurable), never the app's front host
  iprAttemptTimeoutMs?: number; // default 30_000
  iprMaxAttempts?: number;      // default 10
  connectTimeoutMs?: number;    // default 300_000
  routeLog: RouteLogSink;
  egress: EgressPolicy;
}

interface TunnelContext {
  readonly id: string;                         // tunnel id used in the route log
  readonly role: ContextRole;
  ready(): Promise<void>;                      // fail-closed: rejects; never falls back to direct
  exitIp(): Promise<string>;                   // echo through the tunnel (api.ipify.org)
  fetch(input: string, init?: RequestInit): Promise<Response>;  // mixFetch + route log + egress check
  httpClient(): IHTTPClient;                   // SDK interface: get/post/getBinary; POST never retried
  viemTransport(url: string): Transport;       // viem http transport over this.fetch; batch off
  webSocket(url: string): MixWebSocketLike;    // MixWebSocket + route log
  close(wipeStorage: boolean): Promise<void>;  // browser: deletes this context's Nym IndexedDB store
}

interface RouteLogEntry {                      // JSONL, one line per request
  t: string; ctx: ContextRole; tunnelId: string;
  kind: 'http' | 'ws' | 'rpc' | 'dns';
  method?: string; host: string; pathClass: string; rpcMethod?: string;
  status?: number; ms?: number; bytesOut?: number; bytesIn?: number;
}

interface EgressPolicy {
  // Throws EgressRefused for anything on the deny list or not on the allow list.
  checkHttp(host: string, pathClass: string): void;
  checkRpc(method: string, params: unknown[]): void;
}
```

Deny list for `checkRpc` (second line of defence; the mirror must make these unreachable): `eth_call` whose 4-byte selector is any of `PoolVault.commitments`, `PoolVault.spentNullifiers`, `Keystore.nullifyingKeys`, `Keystore.viewingKeys`, and any other read taking an address or 32-byte value as argument unless listed in `egress-manifest.json`; `eth_getLogs` without `address`, with topic filters beyond `topic0`, or with `fromBlock`/`toBlock` not aligned to the epoch (see L2).

Also provides: `installBrowserGuard()`, `installNodeGuard()` (wrap `globalThis.fetch`, undici dispatcher, `net.connect`, `tls.connect`; throw for non-tunnel hosts), and `createNymProvider({ chainId, rpcUrl, context }): EIP1193Provider` for BSC testnet (97), opBNB testnet, and BSC mainnet read-only (56).

Consumes: `@nymproject/mix-fetch@3.1.2`, `@nymproject/mix-websocket@0.3.7`.

Done when: unit tests for policy, route log and guards; a live test that opens two contexts and shows different `clientId`, gateway and exit IP; the provider passes `eth_chainId`, `eth_blockNumber`, `eth_getBalance` on 97 and opBNB testnet through Nym.

---

## L2 `packages/chain-mirror` — local answers for the SDK

Provides:

```ts
interface MirrorOptions {
  chainId: number;
  deployment: { poolVault: Address; entrypoint: Address; keystore: Address; aspRegistry: Address; relay: Address };
  deploymentBlock: bigint;
  epochBlocks: bigint;                 // public epoch size; all ranges sent out align to it
  upstream: IRPCInteractor;            // bulk-only source (transport-backed in the app, plain viem in tests)
  asp?: IASPDataProvider;              // optional snapshot + note-events source (epoch-aligned)
  store: MirrorStore;                  // memory | file | IndexedDB
}

interface ChainMirror {
  sync(opts?: { toBlock?: bigint }): Promise<{ syncedTo: bigint }>;
  rpcInteractor(): IRPCInteractor;     // pass to PoolSessionBuilder.withRpcInteractor()
  verify(): Promise<void>;             // recompute state and keystore roots from mirrored leaves and
                                       // compare with the on-chain root getters; throws on mismatch
}
```

`rpcInteractor()` behaviour:
- `readContract` on the pool or keystore with a user-specific argument (`commitments(c)`, `spentNullifiers(n)`, `nullifyingKeys(a)`, `viewingKeys(a)`, and every other such getter the SDK calls; the implementer lists them from the SDK source) is answered from mirrored events and returns **exactly** what the contract would return. If the mirror is not synced far enough to know, it throws `MirrorNotSynced`. It never answers "absent" from missing data.
- `getLogs` / `getLogsPaginated` for mirrored contracts are answered locally; others go upstream with ranges rounded to `epochBlocks`.
- Everything else (block number, receipts, gas, `eth_call` of global getters such as roots and asset configs, broadcasts) goes upstream unchanged.
- Upstream requests carry no user-specific value; the test below proves it.

Data sources, in order: ASP `event-snapshot` and `note-events` with `since`/`until` aligned to epochs; then upstream `eth_getLogs` by contract address, epoch-aligned, chunk ≤ 10,000 blocks; block timestamps for commitment leaves (`Poseidon(TAG, c, t)`) from the snapshot or block headers.

Done when: on the chain-97 fork, the day-1 flow (`infra/chain97/flow.ts`) runs with the mirror injected and an upstream recorder that fails the test on any user-specific read; an equivalence test compares every mirror answer with a direct contract read for all notes in the run; `verify()` passes; a tampered ASP snapshot is detected.

---

## L3 `services/asp` — Twofold ASP

Provides HTTP (shapes exactly as the SDK's `HttpASPDataProvider` parses them, schemas in the SDK `core-sdk` `schemas/`):
`GET /association-set/root`, `GET /association-set/leaves`, `GET /public-key`, `GET /:chainId/public/event-snapshot/payload`, `GET /:chainId/public/note-events?since&until` (400 unless both are multiples of `epochBlocks`), yield feeds if L4 needs them, `GET /rules`, `GET /decisions`, `GET /health`. `GET /labels/:n/status` returns 404.

Behaviour: indexes chain-97 pool events into persistent storage (SQLite or JSON file); decrypts deposit ASP payloads with its key to vet deposits; publishes one root update per batch (every 6 h at fixed UTC times; demo mode 10 min, flagged in `/rules`) via `ASPRegistry.updateASPRoot` with the postman key; rules R1–R3 (SPEC §10.1); decision log of leaf hashes only; `(time, route, source IP)` log honouring one proxy hop. Memory ≤ 200 MB; Dockerfile and compose service.

Consumes: chain-97 deployment JSON (`infra/chain97/deployments/<network>.json`), ASP key and postman key from files outside the repo, upstream `packages/mock-asp` code (MIT) as the base, and `infra/chain97/asp.ts` (day 1).

Done when: the day-1 flow passes against this ASP instead of mock-asp; restarts keep approvals; an epoch-misaligned request gets 400; `/labels/:n/status` is 404; memory measured.

---

## L4 `infra/chain97` — yield pool on chain 97

Deploys, on the chain-97 fork first: upstream `DeployE2ELocal` (done), upstream swaps deploy as the relayer's yield boot requires (`RelaySwaps.approvedZapList()`), upstream `DeployE2ELocalYield` unchanged; Twofold uses its **native-mode stack** (mock WETH9 as wrapped BNB, mock Aave pool, ppWETH share, zap, native PPRouter). Relayer config adds the share with `quoter: "Underlying"` over the wrapped-native asset (`Native`), `allowed_processors` = the native PPRouter. All yield is **simulated** (mock Aave).

Done when: SDK yield deposit of native BNB and a relayed yield withdrawal back to native BNB succeed on the fork; deployment JSON extended; gas measured. Timebox: half a day of agent time; if it does not run, record exactly where in `S2-wallet/STATUS.md`.

---

## Joins

| From | To | What crosses |
|---|---|---|
| L1 | L2 | `TunnelContext.viemTransport()` builds the upstream `ViemRPCInteractor`; `EgressPolicy` wraps it |
| L1 | SDK | `TunnelContext.httpClient()` → `withHttpClient()` |
| L2 | SDK | `ChainMirror.rpcInteractor()` → `withRpcInteractor()` |
| L3 | L2 | snapshot and note-events (epoch-aligned) |
| L3 | SDK | root, leaves, public key |
| L4 | L3 | yield feeds, if the SDK's yield flows need them |
| L4 | relayer | share, router, zap addresses in the relayer config |

## Integration notes (2026-12-18, from lane reports)

- **Epoch size:** `EPOCH_BLOCKS = 10_000` for every lane and every chain (one `eth_getLogs` per epoch per contract fits publicnode's 10,000-block limit; about 75 min on BSC). A range is aligned when `fromBlock % E == 0` and `(toBlock + 1) % E == 0`, or `toBlock` is a tag. ASP `since`/`until` follow the same rule. Tests may use a smaller E.
- **L2 additions:** `MirrorOptions.blocks: BlockTimestampSource` (commitment leaves need block timestamps; `IRPCInteractor` has no block read); extra API `createChainMirror()`, `aspDataProvider(inner)`, `exportSnapshot()`, `findings`, `allowUpstreamSelectors`. Build the upstream `ViemRPCInteractor` **without** `minFromBlock` (it breaks alignment).
- **SDK 1.1.0 packaging:** `POOL_VAULT_ABI`, `KEYSTORE_ABI` and the event ABIs appear in the type declarations but are `undefined` at runtime; do not import them from the SDK.
- **L1:** one live tunnel context per process or page (`ContextBusy` otherwise); a context switch is a new process or a page reload. DoH endpoints must be IP literals; default to be changed from `1.1.1.1` to Quad9 `9.9.9.9` and re-measured (the app origin is on Cloudflare). A spend-role context cannot broadcast or estimate gas.
- **L3:** `/admin/*` is off unless `ADMIN_ENABLED=1` (test only); yield feeds return 404, which the SDK treats as "not enabled".
- **L4:** yield deposit and withdrawal do not need the ASP yield feeds. With the mirror, yield and ERC-4626 reads that carry an amount (`previewRedeem`, `quote`, …) are refused by default; integration must compute them locally from global reads (`totalAssets`, `totalSupply`, fee) with the contract's exact rounding.
- **flow.ts mirror mode:** patch at `packages/chain-mirror/e2e/flow-mirror-mode.patch` (owned by `infra/chain97`); apply during integration.
