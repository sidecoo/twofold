# Day-1 verification: Nym transport and the Privacy Pools v2 SDK (2026-12-18)

Host: Windows 11, Node v24.22.1. Packages: `@nymproject/mix-fetch@3.1.2`, `@nymproject/mix-websocket@0.3.7`, `@nymproject/mix-tunnel@0.3.7`, `@0xbow/privacy-pools-v2-sdk@1.1.0`, `viem@2.45.3`. Scripts: `packages/nym-probe/probe.mjs`, `packages/nym-probe/sdk-probe.mjs`. Raw results: `packages/nym-probe/results/*.json` (direct client IP redacted).

All requests below are reads. No key, no wallet, no transaction.

## 1. Tunnel setup

| Run | Options | Result |
|---|---|---|
| probe-1 | defaults (12 s IPR handshake), `connectTimeoutMs: 60000` | Entry gateway connected; 5 IPR exits in a row timed out at 12 s; setup failed after 120 s |
| probe-2 | `iprAttemptTimeoutMs: 30000`, `iprMaxAttempts: 10`, `connectTimeoutMs: 300000` | IPR connected in 1.0 s; tunnel ready in 26.7 s |
| sdk-probe-1 | same as probe-2 | ready in 10.2 s |
| sdk-probe-2 | same as probe-2 | ready in 13.2 s |

Decision: ship the longer handshake and attempt count (SPEC §7.2).

## 2. Source IP

Echo service `https://api.ipify.org?format=json`. Mixnet answers: 185.254.197.121 (probe-2), 138.226.252.51 (sdk-probe-1), 145.223.69.243 (sdk-probe-2). Direct answer differs in every run (redacted). Three runs, three different exits.

Exit attribution: all three mixnet IPs are listed by nym-api (`https://validator.nymtech.net/api/v1/nym-nodes/described`, 906 nodes, 644 declaring `exit_ipr`, read 2026-12-18) as Nym nodes with `exit_ipr: true`: 185.254.197.121 = node 3476 `nym-exit.ua11.bhsysmx.st`; 138.226.252.51 = node 3400 `nym-exit.ca05.bhsysmx.st`; 145.223.69.243 = node 1877 `mix-fsf.testnet25.capetown`.

## 3. BSC testnet RPCs through the mixnet (probe-2)

| Endpoint | Accepts Nym exit | First request | `eth_blockNumber` median, mixnet / direct (3 runs) | `eth_getLogs` 500 blocks through mixnet |
|---|---|---|---|---|
| bsc-testnet-rpc.publicnode.com | yes | 16.5 s | 728 / 392 ms | 200, ok |
| 97.rpc.thirdweb.com | yes | 8.0 s | 1138 / 344 ms | 200, ok |
| bsc-testnet.drpc.org | yes | 7.0 s | 840 / 98 ms | refused: free plan max 100 blocks |
| data-seed-prebsc-1-s1.bnbchain.org:8545 | yes | 17.0 s | 800 / 68 ms | refused: limit exceeded |
| data-seed-prebsc-2-s1.bnbchain.org:8545 | yes | 10.7 s | 1066 / 65 ms | refused: limit exceeded |
| api.zan.top/bsc-testnet | yes | 9.6 s | 879 / 94 ms | refused: unregistered |

`eth_getLogs` block-range limits measured directly: publicnode 10,000; thirdweb 1,000; drpc 100; seed nodes refuse any range.

## 4. Block subscription over `MixWebSocket` (probe-2)

| Endpoint | Open | First head | Heads in 30 s |
|---|---|---|---|
| wss://bsc-testnet-rpc.publicnode.com | 2.7 s | 3.6 s | 62 |
| wss://bsc-testnet.drpc.org | 4.0 s | 4.9 s | 10, then "connection reset without closing handshake" |

## 5. Privacy Pools v2 SDK classes over the mixnet (sdk-probe-2)

Our `MixHttpClient` implements the SDK's `IHTTPClient` (`get`, `post`, `getBinary`) on top of `mixFetch`; GETs retry once, POSTs never retry. The SDK's `ViemRPCInteractor` gets a viem public client whose transport is `http(url, { fetchFn: mixFetch })`. Targets are 0xbow's live BNB Chain (56) services.

| Call | Result | Time |
|---|---|---|
| `HttpASPDataProvider.getRoot()` (api-v2.0xbow.io, chain 56) | root returned | 13.6 s (first request to host) |
| `HttpASPDataProvider.getLeaves()` | 1,550 leaves | 6.9 s |
| `HttpASPDataProvider.getASPPublicKey()` | key returned | 0.9 s |
| `HttpASPDataProvider.getEventSnapshot()` | full pool snapshot | 44.4 s |
| relayer `GET /v1/details/evm/56`, v2.fastrelay.xyz | 200, relay 0x01a8…A461 | 11.9 s |
| relayer `GET /v1/details/evm/56`, v2-tor.fastrelay.xyz | 200, same relayer | 9.2 s |
| `ViemRPCInteractor.getBlockNumber()` (bsc-rpc.publicnode.com) | ok | 13.8 s (first request) |
| viem `getLogs` PoolVault, 2,000 blocks | ok (0 logs) | 0.8 s |

Both relayer front ends accepted a Nym exit (0xbow's own source notes that the Google front end answers most Tor exits with 403).

## 5b. Browser: mix-fetch in headless Chrome with a NetLog (browser-probe)

`packages/nym-probe/browser/index.html` loads mix-fetch/mix-websocket from `node_modules` through an import map; `browser/run.mjs` runs it in headless Chrome (`--log-net-log`) via playwright-core and lists every destination in the NetLog with its time relative to tunnel ready.

| Step | Result | Time |
|---|---|---|
| tunnel setup | ready | 12.5 s |
| ipify through mixnet | 94.16.119.148 (nym-api node 2683 `gw-de-02.nym.aethergate.org`, `exit_ipr: true`) | 6.0 s |
| `eth_blockNumber` publicnode ×3 | ok | 13.9 s (first), 0.74 s, 0.83 s |
| `MixWebSocket` newHeads, 15 s | 32 heads | — |

NetLog destinations (ms relative to tunnel ready): app server 127.0.0.1:8711 (−13.8 s), `validator.nymtech.net` (−12.0 s), entry gateway `wss://exits-nl-29.aurorasky.org:9001` (−10.3 s), Chrome's own `www.gstatic.com` (−14.0 s), and `local.adguard.org` (−13.7 s, injected by the AdGuard desktop filter installed on this PC; absent in the container harness). **No destination appears after the tunnel is ready**: every RPC, echo and WebSocket request went through the tunnel. The raw NetLog is not committed (it contains local socket details); the parsed list is `results/browser-probe.json`.

## 6. What this settles for the contract's day-1 list

| Item | Status |
|---|---|
| 3. SDK `httpClient` replaced by mixFetch | Done for the SDK's HTTP and RPC classes against live services. The full builder path (`withHttpClient` + `withRpcInteractor`) on our chain-97 deployment runs against hosted public ASP and relayer endpoints once deployed. |
| 4. BSC testnet RPCs that accept Nym exits | All six tried accept it. Use publicnode (10k-block logs, working wss) as primary, thirdweb as secondary. |
| 4b. mix-websocket new blocks | Works on publicnode. |
| 5. Nym credentials | No credential was asked for in any run (2026-12-18). Re-check weekly; report to the controller if gateways start asking. |

## 7. Open

- First-request latency to a new host is 7–17 s; design must warm the hosts a flow needs before the user acts.
- Default settings: 1 of 1 tunnel setups failed. Extended settings: 4 of 4 succeeded (three Node runs, one browser run). The sample is small; reliability over a demo session needs the IPR health list and ≥ 20 measured setups (SPEC §7).
