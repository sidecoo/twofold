// Day-1 probe: which BSC testnet endpoints accept Nym exits, mixnet vs direct latency,
// and whether MixWebSocket can subscribe to newHeads. Writes JSON to stdout file given as argv[2].
// Usage: node probe.mjs out.json
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setupMixTunnel, mixFetch, getTunnelState } from '@nymproject/mix-fetch';
import { MixWebSocket } from '@nymproject/mix-websocket';

const OUT = process.argv[2] ?? 'probe-result.json';
const RUNS = Number(process.env.RUNS ?? 3);

const RPCS = [
  'https://bsc-testnet-rpc.publicnode.com',
  'https://97.rpc.thirdweb.com',
  'https://bsc-testnet.drpc.org',
  'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  'https://data-seed-prebsc-2-s1.bnbchain.org:8545',
  'https://api.zan.top/bsc-testnet',
];
const WSS = ['wss://bsc-testnet-rpc.publicnode.com', 'wss://bsc-testnet.drpc.org'];
const ECHO = 'https://api.ipify.org?format=json';

const result = { startedAt: new Date().toISOString(), node: process.version, setup: {}, echo: {}, rpc: [], ws: [] };
const save = () => writeFileSync(OUT, JSON.stringify(result, null, 2));

const rpcBody = (method, params = []) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });

async function timed(fn) {
  const t0 = performance.now();
  try {
    const value = await fn();
    return { ok: true, ms: Math.round(performance.now() - t0), value };
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), error: String(e?.message ?? e).slice(0, 300) };
  }
}

async function rpcCall(fetchFn, url, method, params) {
  const res = await fetchFn(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: rpcBody(method, params) });
  const text = await res.text();
  return { status: res.status, body: text.slice(0, 200) };
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

async function main() {
  // 1. tunnel setup
  const setup = await timed(() => setupMixTunnel({ connectTimeoutMs: Number(process.env.CONNECT_MS ?? 300_000), iprAttemptTimeoutMs: Number(process.env.IPR_MS ?? 30_000), iprMaxAttempts: Number(process.env.IPR_N ?? 10), preferredGateway: process.env.GATEWAY || undefined, preferredIpr: process.env.IPR || undefined }));
  result.setup = { ...setup, state: await getTunnelState().catch((e) => String(e)) };
  save();
  if (!setup.ok) throw new Error('tunnel setup failed: ' + setup.error);

  // 2. source IP: same echo service, mixnet vs direct (direct IP redacted to a doc address before publishing)
  const viaMix = await timed(async () => (await mixFetch(ECHO)).json());
  const direct = await timed(async () => (await fetch(ECHO)).json());
  result.echo = {
    service: ECHO,
    mixnet: viaMix,
    direct: { ...direct, value: direct.ok ? { ip: '<redacted-direct-ip>' } : undefined },
    differs: viaMix.ok && direct.ok ? viaMix.value.ip !== direct.value.ip : null,
  };
  save();

  // 3. RPC endpoints through mixnet and direct
  const latest = await rpcCall(fetch, RPCS[0], 'eth_blockNumber');
  const head = parseInt(JSON.parse(latest.body).result, 16);
  const logsParams = [{ fromBlock: '0x' + (head - 500).toString(16), toBlock: '0x' + head.toString(16), address: '0x55649E01B5Df198D18D95b5cc5051630cfD45564' }];
  for (const url of RPCS) {
    const entry = { url, mixnet: {}, direct: {} };
    for (const [label, fn] of [['mixnet', mixFetch], ['direct', fetch]]) {
      const first = await timed(() => rpcCall(fn, url, 'eth_chainId'));
      const later = [];
      for (let i = 0; i < RUNS; i++) later.push(await timed(() => rpcCall(fn, url, 'eth_blockNumber')));
      const logs = await timed(() => rpcCall(fn, url, 'eth_getLogs', logsParams));
      entry[label] = {
        firstRequest: first,
        blockNumber: later,
        blockNumberMedianMs: median(later.filter((r) => r.ok && r.value.status === 200).map((r) => r.ms)),
        getLogs500: logs,
      };
      save();
    }
    result.rpc.push(entry);
    save();
  }

  // 4. MixWebSocket newHeads
  for (const url of WSS) {
    const entry = { url, heads: 0 };
    const t0 = performance.now();
    try {
      const ws = new MixWebSocket(url);
      ws.addEventListener('message', (ev) => {
        const data = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data);
        if (data.includes('"eth_subscription"')) {
          entry.heads++;
          if (entry.heads === 1) entry.firstHeadMs = Math.round(performance.now() - t0);
        } else entry.subscribeReply = data.slice(0, 160);
      });
      ws.addEventListener('error', (ev) => (entry.error = String(ev?.message ?? ev?.data ?? 'error')));
      await Promise.race([ws.opened(), new Promise((_, rej) => setTimeout(() => rej(new Error('open timeout 45s')), 45_000))]);
      entry.openMs = Math.round(performance.now() - t0);
      entry.readyState = ws.readyState;
      await ws.send(rpcBody('eth_subscribe', ['newHeads']));
      await new Promise((r) => setTimeout(r, 30_000));
      entry.windowMs = 30_000;
      await ws.close().catch(() => {});
    } catch (e) {
      entry.error = String(e?.message ?? e).slice(0, 300);
    }
    result.ws.push(entry);
    save();
  }
  result.finishedAt = new Date().toISOString();
  save();
}

main()
  .catch((e) => {
    result.fatal = String(e?.message ?? e);
    save();
  })
  .finally(() => process.exit(0));
