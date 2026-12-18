# L1 transport: verification record (2026-12-18)

Package: `packages/nym-transport` (`@twofold/nym-transport`). Host: Windows 11, Node v24.22.1, headless Chrome (system install). Nym mainnet mixnet, free, no credential asked. Raw data: `packages/nym-transport/results/` (`live-two-contexts.json`, `l1-browser-verify.json`). Live tests: `npm run test:live` (kept out of `npm test`).

## 1. Browser build: keys in IndexedDB, default clientId (headless Chrome, NetLog)

| Question | Answer | Evidence |
|---|---|---|
| Does the browser build of mix-tunnel persist client keys in IndexedDB? | **Yes.** One database per clientId named `wasm-client-storage-<clientId>`, object stores `keys` (3 records), `gateway_registrations` (1), `active_gateway` (1), `_cipher_store` (1), `core` (0). Node build uses an in-memory IndexedDB (`fake-indexeddb`): new identity per process. | V1, V2 in `l1-browser-verify.json` |
| Default clientId (none passed) | **`smolmix-wasm`** (database `wasm-client-storage-smolmix-wasm`). | V1 run 1 |
| Is it stable across page loads? | **Yes, and so is the gateway.** Same profile, second load: same database (`dbsBefore` already holds it), same entry gateway (`nym-exit.nl-11.silentriver.foo:9001` both times). Setup 18.4 s then 15.8 s. The exit IP is chosen per session and changed (193.187.132.28 then 109.199.116.79). An earlier run of the same script gave the same gateway twice as well (`gw-au-02.nym.aethergate.org`), setup 31.7 s then 9.3 s. | V1 runs 1–2 (final file) |
| Consequence | With the default clientId a user's deposit and spend sessions share a stored identity and gateway. The context always passes its own random clientId (`twofold-<role>-<24 hex>`), and `close(true)` deletes the store. | |

## 2. Two contexts differ in clientId, gateway and exit IP

**Browser** (two incognito browser contexts of one Chrome, run at the same time; role deposit and spend):

| | deposit | spend |
|---|---|---|
| clientId | `twofold-deposit-4292…ae7e` | `twofold-spend-c4ee…1654` |
| IndexedDB store | its own `wasm-client-storage-<clientId>` | its own |
| exit IP (ipify through tunnel) | 128.127.180.251 | 213.109.107.54 |
| setup | 17.4 s | 14.8 s |
| entry gateways seen in the NetLog (`:9001`) | `gw-us-03.nym.aethergate.org` and `nym-exit.ua22.bhsysmx.st` (two different gateways for the two contexts) | |

NetLog cannot attribute a socket to a page; the pair is the evidence that two gateways were in use. The Node run below attributes each gateway to its context.

**Node** (two processes at the same time, `test/live/two-contexts.live.ts`; one Nym client per process, see section 5). Gateways were chosen from the nym-api list (`preferredGateway`) and then checked against the process's outer sockets:

| | deposit (chain 97) | spend (opBNB testnet 5611) |
|---|---|---|
| clientId | `twofold-deposit-a08e…a7ea` | `twofold-spend-37f4…bce27` |
| entry gateway (outer socket `:9001`) | 152.53.149.191 (`gw-de-03.nym.aethergate.org`) | 185.191.239.7 (`nym-exit.ch-11.spectredao.net`) |
| exit IP | 194.29.186.163 | 38.45.82.85 |
| setup | 28.5 s | 27.9 s |
| outer sockets of the process | nym-api `92.39.63.14:443`, gateway `:9001`, nothing else | same shape |
| planted direct `fetch` after the tunnel was ready | refused by the sealed node guard (`EgressRefused`), 1 violation recorded, no other | same |

The test asserts: clientIds differ, exit IPs differ, each process's `:9001` socket matches its own gateway's published IP and not the other's, the route log holds exactly `eth_chainId`, `eth_blockNumber`, `eth_getBalance` as `rpc` entries, and the queried address does not appear anywhere in the log.

## 3. opBNB testnet and the provider

| Item | Result |
|---|---|
| opBNB testnet chain id | **5611** (`0x15eb`), confirmed by `eth_chainId` through Nym |
| Public RPC that accepts Nym exits | `https://opbnb-testnet-rpc.bnbchain.org`: `eth_chainId` 9.6 s (first request to the host), `eth_blockNumber` 1.3 s, `eth_getBalance` 1.2 s (final run; an earlier run: 12.1 / 1.5 / 1.1 s) |
| BSC testnet 97 | `https://bsc-testnet-rpc.publicnode.com`: 11.1 s first, 0.7 s, 0.9 s (final run; earlier: 8.1 / 0.8 / 0.8 s). Failover list adds `97.rpc.thirdweb.com` (day 1: accepts Nym exits). |
| `createNymProvider` on 97 and 5611 | `eth_chainId`, `eth_blockNumber`, `eth_getBalance` all answered through Nym; on 56 the provider is read-only (raw transactions refused) |

## 4. Facts found on the way (not in the day-1 list)

- **DoH endpoint must be an IP literal.** `dohEndpoints: ['https://cloudflare-dns.com/dns-query']` makes `setupMixTunnel` succeed but the first request fail with "DoH endpoint … must use an IP-literal host, not a hostname". The pinned default is therefore `https://1.1.1.1/dns-query` (reached through the tunnel; only one resolver is used).
- **One Nym tunnel per process or page.** The wasm module can be set up once ("tunnel already initialised; setupMixTunnel can only be called once per WASM module instance") and `disconnectMixTunnel()` leaves it unusable until reload. So one process (CLI) or one page (browser) hosts one context; a context switch is a new process or a page reload, as SPEC §5.2 already says. `createTunnelContext` enforces it: a second `ready()` while another context is live throws `ContextBusy`; after `close()` the slot is free for a fresh process image only (do not reuse in the same process for the real backend).
- The gateway's outer socket may be IPv6; the nym-api list carries both addresses for a gateway.
- Setup times (all runs of this lane): Node 16–29 s, browser 9–32 s.

## 5. Design decisions the other lanes need to know

- **`EgressPolicy` modes.** `createEgressPolicy({ mode: 'strict' | 'dapp', role, extraHosts, denyHosts, manifest, epochBlocks })`. `strict` (wallet): `eth_call` argument-free getters pass; argument-taking selectors pass only if in `egress-manifest.json` `rpcCalls` (isKnownRoot, assets, approvedZaps, approvedRouters); the four user-specific selectors (`commitments`, `spentNullifiers`, `nullifyingKeys`, `viewingKeys`) are refused always, also in `dapp` mode and also if a manifest lists them. `eth_getLogs`: address required, topics beyond topic0 refused, no `blockHash`, `fromBlock` a multiple of `epochBlocks`, `toBlock + 1` a multiple of `epochBlocks` or a tag (`latest`, `finalized`, `safe`); **without `epochBlocks` every `eth_getLogs` is refused** (L2 passes the epoch size). Other methods: global reads and transaction lifecycle (`eth_sendRawTransaction`, `eth_getTransactionReceipt`, `eth_getTransactionCount`, `eth_estimateGas`); `eth_getBalance`, `eth_getStorageAt`, `eth_getCode` are refused. A `spend` role may only read receipts and transactions by hash (no broadcast, no count, no estimate: the relayer sends). `eth_subscribe` allows `newHeads` only. `dapp` mode (EIP-1193 provider) allows address reads on purpose, because the user's dApp asks for them; it still refuses key methods.
- `egress-manifest.json` holds the transport hosts; the app adds its own ASP and relayer hosts via `extraHosts`. Refusals throw `EgressRefused` before anything is sent and are not written to the route log as traffic; pass `onRefusal` to collect them.
- **Fixed header set.** Only `accept` and `content-type` leave the context (no cookie, referer, authorization, custom headers). Only `https:` and `wss:`. `redirect: follow`.
- **Retries.** SDK `httpClient()`: GET retried once, POST never. viem transport: one JSON-RPC message per request (batches refused), reads retried once, `eth_sendRawTransaction` never.
- **Route log.** `host` + `pathClass` only. `pathClass` drops the query and replaces identifier-like segments (numbers over 4 digits, hex or key-like strings of 16+ characters, anything over 40 characters) with `:id`, so provider API keys in a path and per-user ids do not reach the log.
- **Guards.** `installNodeGuard()` (import from `@twofold/nym-transport` in Node; `/node` subpath also works) patches `globalThis.fetch`, `net.connect`, `net.createConnection`, `net.Socket.prototype.connect`, `tls.connect`, `dns.lookup`; `setupHosts` (nym-api) are open until `seal()`; connections to `tunnelPorts` (default 9001) stay open; after `seal()` DNS resolves only `tunnelHosts` (gateway names). It does not see worker threads or child processes. `installBrowserGuard()` patches `fetch`, `XMLHttpRequest.open`, `WebSocket`, `EventSource`, `sendBeacon` on the main thread; the mix-tunnel worker and browser-initiated loads are covered by CSP and NetLog, not by this guard. The package resolves `index.browser.ts` under the `browser` condition (no Node imports).
- **Package form.** TypeScript sources run directly under Node 24 (type stripping) and vitest; no build step yet (integration decides). The browser verification bundles with esbuild and stands in two small error classes for the SDK import (the web app bundles the real SDK; its Node-builtin imports need the app's own bundler settings).
- `TunnelContext` additions beyond the contract: `clientId`, `assertExitDiffersFrom(otherExit)` (SPEC §5.2 rule 2), `rpcFetch` (used by `viemTransport`), `MixBackend` seam for tests.

## 6. Not verified

- `MixWebSocket` through `TunnelContext.webSocket` was unit-tested with a fake backend only; the live run used `fetch` and `rpc`. (Day-1 probes cover the raw `MixWebSocket` live.)
- Tunnel setup reliability over ≥ 20 runs (SPEC §7): this lane made 16 live setups (8 Node, 8 browser, including the final `test:live`), none failed at the handshake; the two Node setups before the DoH fix completed but their first request failed (section 4).
- The guard on the browser main thread was tested with fake globals, not inside Chrome.
- Behaviour when the gateway drops mid-session (reconnect) is not tested.
