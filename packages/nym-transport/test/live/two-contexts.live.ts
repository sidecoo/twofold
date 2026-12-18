// LIVE: real Nym mainnet mixnet (free). Two contexts in two processes, run at the same time.
// Shows: different clientId, different entry gateway, different exit IP; the provider answers
// eth_chainId, eth_blockNumber, eth_getBalance on BSC testnet (97) and opBNB testnet (5611).
// Run: npm run test:live
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const results = join(root, 'results');
mkdirSync(results, { recursive: true });

interface Gw { id: string; host: string; ips: string[] }
async function entryGateways(): Promise<Gw[]> {
  const res = await fetch('https://validator.nymtech.net/api/v1/nym-nodes/described');
  const body = (await res.json()) as { data: { description: any }[] };
  return body.data
    .map((n) => n.description)
    .filter((d) => d.declared_role?.entry && d.mixnet_websockets?.wss_port === 9001 && d.host_information?.hostname)
    .map((d) => ({ id: d.host_information.keys.ed25519 as string, host: d.host_information.hostname as string, ips: d.host_information.ip_address as string[] }));
}

function child(opts: Record<string, unknown>, timeoutMs = 600_000): Promise<Record<string, any>> {
  const out = join(results, `live-${opts.role}.json`);
  return new Promise((resolveP, reject) => {
    const p = spawn(process.execPath, ['scripts/live-context.ts', JSON.stringify({ ...opts, out })], { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => { p.kill(); reject(new Error(`child ${opts.role} timed out`)); }, timeoutMs);
    p.on('exit', () => {
      clearTimeout(timer);
      if (!existsSync(out)) return reject(new Error(`no result file: ${err.slice(0, 500)}`));
      resolveP(JSON.parse(readFileSync(out, 'utf8')));
    });
  });
}

/** One retry: day 1 saw an occasional gateway that never answered. */
async function runWithRetry(make: () => Record<string, unknown>) {
  let r = await child(make());
  if (r.error || !r.exitIp) r = await child(make());
  return r;
}

describe('two live contexts', () => {
  it('differ in clientId, gateway and exit IP, and the provider works on 97 and opBNB testnet', async () => {
    const gws = (await entryGateways()).sort(() => Math.random() - 0.5);
    expect(gws.length).toBeGreaterThan(10);
    const pick = (skip: number) => gws[skip]!;
    const [a, b] = await Promise.all([
      runWithRetry(() => ({ role: 'deposit', chainId: 97, preferredGateway: pick(0).id, gatewayHost: pick(0).host })),
      runWithRetry(() => ({ role: 'spend', chainId: 5611, preferredGateway: pick(1).id, gatewayHost: pick(1).host })),
    ]);
    writeFileSync(join(results, 'live-two-contexts.json'), JSON.stringify({ gateways: [pick(0), pick(1)], a, b }, null, 2));

    for (const r of [a, b]) {
      expect(r.error, String(r.error)).toBeUndefined();
      expect(r.exitIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      expect(r.directFetch).toBe('EgressRefused');
      expect(r.plantedLeakRecorded).toBe(1); // the sealed guard stops a request that bypasses the tunnel
      expect(r.guardViolations).toEqual([]);
      expect(r.provider.eth_blockNumber).toMatch(/^0x[0-9a-f]+$/);
      expect(r.provider.eth_getBalance).toMatch(/^0x[0-9a-f]+$/);
      const rpc = (r.routeLog as any[]).filter((e) => e.kind === 'rpc');
      expect(rpc.map((e) => e.rpcMethod)).toEqual(['eth_chainId', 'eth_blockNumber', 'eth_getBalance']);
      expect(JSON.stringify(r.routeLog)).not.toMatch(/0x0000000000000000000000000000000000000001/);
    }
    expect(a.provider.eth_chainId).toBe('0x61');
    expect(b.provider.eth_chainId).toBe('0x15eb');
    expect(a.clientId).not.toBe(b.clientId);
    expect(a.exitIp).not.toBe(b.exitIp);
    const gwOf = (r: any, g: Gw) => (r.outerSockets as { host: string; port: number }[]).some((s) => s.port === 9001 && g.ips.includes(s.host));
    expect(gwOf(a, pick(0))).toBe(true);
    expect(gwOf(b, pick(1))).toBe(true);
    expect(gwOf(a, pick(1))).toBe(false);
    expect(gwOf(b, pick(0))).toBe(false);
  });
});
