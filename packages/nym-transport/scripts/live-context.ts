// One live tunnel context in this process. Used by the live tests (one process = one Nym client).
// node scripts/live-context.ts '{"role":"deposit","chainId":97,"preferredGateway":"<ed25519 id>","gatewayHost":"x.y","out":"file.json"}'
import diagnosticsChannel from 'node:diagnostics_channel';
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { MemoryRouteLog, createEgressPolicy, createNymProvider, createTunnelContext, installNodeGuard } from '../src/index.ts';

const a = JSON.parse(process.argv[2] ?? '{}') as {
  role: 'deposit' | 'spend' | 'readonly'; chainId?: number; preferredGateway?: string; gatewayHost?: string; clientId?: string; out: string; extraHosts?: string[]; holdMs?: number;
};
const out: Record<string, unknown> = { role: a.role, pid: process.pid, startedAt: new Date().toISOString() };
const save = () => writeFileSync(a.out, JSON.stringify(out, null, 2));

// Every outer TCP connection of this process, seen from the socket layer (negative evidence for the report).
const sockets: { host?: string; port?: number }[] = [];
diagnosticsChannel.subscribe('net.client.socket', (m) => {
  const s = (m as { socket: import('node:net').Socket }).socket;
  s.once('connect', () => sockets.push({ host: s.remoteAddress, port: s.remotePort }));
});

const routeLog = new MemoryRouteLog();
const guard = installNodeGuard({ setupHosts: ['validator.nymtech.net', '*.nymtech.net'], tunnelHosts: a.gatewayHost ? [a.gatewayHost] : [] });
const ctx = createTunnelContext({
  role: a.role,
  clientId: a.clientId,
  preferredGateway: a.preferredGateway,
  routeLog,
  egress: createEgressPolicy({ mode: 'dapp', role: a.role, extraHosts: a.extraHosts }),
});
try {
  const t0 = performance.now();
  await ctx.ready();
  guard.seal();
  out.setupMs = Math.round(performance.now() - t0);
  out.clientId = ctx.clientId;
  out.tunnelId = ctx.id;
  save();
  out.exitIp = await ctx.exitIp();
  save();
  // a request that bypasses the tunnel must be refused
  const before = guard.violations.length;
  try { await fetch('https://api.ipify.org?format=json'); out.directFetch = 'LEAKED'; } catch (e) { out.directFetch = String((e as Error).name); }
  out.plantedLeakRecorded = guard.violations.length - before;
  guard.violations.splice(before); // the planted leak is not a finding
  if (a.chainId) {
    const p = createNymProvider({ chainId: a.chainId, context: ctx });
    const t1 = performance.now();
    const r: Record<string, unknown> = {};
    r.eth_chainId = await p.request({ method: 'eth_chainId' });
    r.eth_blockNumber = await p.request({ method: 'eth_blockNumber' });
    r.eth_getBalance = await p.request({ method: 'eth_getBalance', params: ['0x0000000000000000000000000000000000000001', 'latest'] });
    r.ms = Math.round(performance.now() - t1);
    out.provider = { chainId: a.chainId, ...r };
  }
  save();
  if (a.holdMs) await new Promise((r) => setTimeout(r, a.holdMs));
} catch (e) {
  out.error = String((e as Error)?.stack ?? e).slice(0, 800);
} finally {
  out.routeLog = routeLog.entries;
  out.outerSockets = sockets;
  out.guardViolations = guard.violations;
  out.finishedAt = new Date().toISOString();
  save();
  await ctx.close(true).catch(() => {});
  guard.uninstall();
  process.exit(0);
}
