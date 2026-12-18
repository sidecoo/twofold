# Twofold — Routing Report Design (v2, 2026-12-18)

The routing report follows Nym's official template (https://nym.com/docs/developers/routing-report: outbound flows, source IP, bypass check, latency) and adds server-side proof, packet-level proof, per-context exits, and layered controls.

## 1. Runs

A **report run** is one scripted session on BSC testnet against the final public hosts of our ASP and relayer (never a temporary tunnel: it would change the source IP and add a party).

| Harness | Runs | Captures |
|---|---|---|
| H1 CLI | `apps/cli` in a Linux container | transport route log; `net.client.socket` diagnostics; in-process guard log; pcap of the container interface; iptables counters |
| H2 Browser | `apps/web` in headless Chromium (Playwright) in the same kind of container | transport route log (page-side); leak-guard log; CSP reports; Chrome NetLog; pcap; iptables counters |
| H3 Baseline | same flows, direct mode (benchmark build only) | timings |

Flow order per run: install (F0, first run only) → deposit context: tunnel setup, F1 sync, F3 deposit → context switch (service-worker reload) → spend context: F4 approval check, F5 pay, F6 stealth pay, F7 payment request, F8 withdraw (cold recipient), F9 ragequit (separate deposit), F11 price, F12 mainnet read-only; F2 live blocks throughout. F10 receipt if shipped.

Count: ≥ 20 runs per harness for steady-state numbers; every raw value published.

The harness pins `preferredGateway` so the kernel allowlist can name the gateway IP; normal use picks gateways dynamically. The report states this difference.

## 2. Part 1 — Outbound flows

Route per flow comes from the transport's **per-request route log** (time, context, tunnel id, method, host, path class, bytes), written by the `mixFetch` / `MixWebSocket` / RPC wrappers. Everything inside the tunnel is one `wss:9001` socket to the outside world, so NetLog and pcap cannot label routes; they serve as negative evidence (§4). The route log is cross-checked with the ASP and relayer IP logs (same requests, seen from the server side).

| Column | Source |
|---|---|
| Flow (F0–F12, DNS) | route log + manifest `packages/core/egress-manifest.json` |
| Destination host | route log |
| Purpose | manifest |
| Route: mixnet / clearnet | route log; clearnet rows from NetLog/pcap |
| Context: deposit / spend / install / setup | route log |
| Who sees what | from `visibility.json` |
| Clearnet reason | manifest (required for every clearnet row) |

Expected clearnet rows, each with its reason: app origin at install only (F0); nym-api topology and IPR discovery at each tunnel setup; entry gateway `wss:9001`. DoH lookups go to one pinned resolver **through** the tunnel and are listed as mixnet rows. Any other clearnet row fails the report build. A context switch must add **zero** clearnet rows (G10: service-worker shell, prefetched circuits).

A second table lists manifest hosts the run never contacted (coverage gaps shown, not hidden).

## 3. Part 2 — Source IP

All with the direct IP replaced by `203.0.113.7`.

1. **Echo (template method):** `api.ipify.org` through the tunnel and direct, per context. Expect: tunnel ≠ direct; deposit-context exit ≠ spend-context exit.
2. **Our services:** ASP and relayer log `(time, route, source IP)`; the relayer sets `trust proxy` for exactly the front-proxy hop so the logged IP is the client's, not the proxy's. The report prints the lines for the run window. Expect: only exit IPs; the deposit-context exit never appears on a relay request.
3. **Exit attribution:** each observed exit IP matched against `host_information.ip_address` of nodes with `declared_role.exit_ipr = true` in nym-api `GET /api/v1/nym-nodes/described`, fetched at run time. Results shown as attributed / unattributed / repeated. (Day 1: 4 of 4 attributed.)

## 4. Part 3 — Bypass check

### 4.1 Normal runs (all protections on)

| Layer | Method | Pass condition |
|---|---|---|
| App, Node | in-process guard on `globalThis.fetch`, the undici dispatcher, `net.connect`, `tls.connect`; `diagnostics_channel` `net.client.socket` subscribed before tunnel setup | guard log empty; no socket to a non-tunnel host after setup |
| App, browser | leak guard on `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon`; CSP `connect-src` limited to nym-api and gateways after install | guard log empty; zero CSP reports |
| Browser | NetLog, whole session from launch | destinations ⊆ {app origin at install, nym-api, entry gateway} |
| Packet | pcap, whole session, DNS included | only gateway `:9001` and nym-api after install; no port-53 traffic |
| Kernel | iptables OUTPUT default DROP; allowlist gateway and nym-api IPs; port 53 closed (hosts pre-resolved) | DROP counter = 0 |

### 4.2 Control runs (one per layer, outer layers relaxed)

A single planted leak cannot trip every layer at once: CSP blocks a request before any socket exists, and an iptables DROP happens before tcpdump sees the packet. So each layer gets its own control run:

| Control | Configuration | Planted leaks | Expected evidence |
|---|---|---|---|
| C1 guard | CSP report-only, iptables LOG+ACCEPT | `fetch`, `WebSocket` (browser); `fetch`, `net.connect` (Node) | guard log entries; canary host logs hits |
| C2 CSP | CSP enforce, guard off | `fetch`, `WebSocket`, `<img>` | CSP violation reports; no canary hit |
| C3 NetLog | CSP off, guard off, LOG+ACCEPT | `fetch`, `<img>`, WebRTC (UDP) | NetLog sockets to the canary; canary hits |
| C4 pcap | all app layers off, LOG+ACCEPT | `fetch`, WebRTC (UDP), Node raw TCP socket | packets to the canary in pcap |
| C5 kernel | all app layers off, DROP | same as C4 | DROP counter > 0; canary logs no hit |

The canary is our own endpoint that logs every hit. WebRTC/UDP is listed because neither the guard nor `connect-src` covers it; only the packet and kernel layers do.

Stated limits: Node diagnostics see TCP only and miss reused keep-alive sockets and worker threads; the browser guard cannot see requests the browser makes itself; the CLI outside the container has only the in-process guard.

## 5. Part 4 — Latency

For each flow: mixnet (H1/H2) vs direct (H3); median, p90, max, all raw values, failure count; cold (first request to a host) and warm separately.

| Measure | From → to |
|---|---|
| Tunnel setup (own line), with failure rate | `setupMixTunnel` → ready |
| F1 sync | start → balance shown |
| F3 deposit | submit → receipt |
| F5 private transfer | quote request → receipt |
| F8 relayed withdrawal | quote request → receipt |
| F2 first new head | subscribe → first head |
| RPC `eth_call` steady state | request → response |
| Context switch | teardown → spend context ready |

Proof generation is reported separately (local CPU, the same in both modes).

## 6. Output

- `evidence/routing/ROUTING-REPORT.md` and the same content on the site, in template order, plus "How to reproduce" (one command per harness).
- `evidence/routing/raw/<run-id>/`: route log, NetLog, pcap, guard and CSP logs, iptables counters, service IP logs, timings. Raw NetLog and pcap are scrubbed of the client IP and local details before publishing.
- `evidence.json` entries: `route` per run, `benchmark` per latency table.

## 7. What makes this report different from a self-reported one

- Route per request from the transport, confirmed by the servers that received the requests.
- Packet capture and kernel enforcement, with one control run per layer showing each layer catches what it is meant to catch.
- Two contexts with two verified exits, and a context switch that makes no clearnet request.
- Every number regenerates from raw captures with one command.
