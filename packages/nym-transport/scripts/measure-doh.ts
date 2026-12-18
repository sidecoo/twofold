// LIVE measurement of tunnel setups with the default DoH resolver (Quad9, 9.9.9.9), real Nym mainnet.
// Runs N tunnel setups one after another, each in its own process (one Nym client per process), through
// scripts/live-context.ts: setup, exit IP via api.ipify.org, then eth_chainId / eth_blockNumber /
// eth_getBalance on BSC testnet. Every request after setup names a host, so it needs a DoH lookup
// through the tunnel: a broken resolver shows up as a failed first request.
// Usage: node scripts/measure-doh.ts [runs=10] [out=results/doh-quad9.json]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_DOH_ENDPOINTS } from '../src/backend.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const runs = Number(process.argv[2] ?? 10);
const out = resolve(root, process.argv[3] ?? 'results/doh-quad9.json');
const tmp = join(root, '.work', 'doh');
mkdirSync(tmp, { recursive: true });
mkdirSync(dirname(out), { recursive: true });

interface Run { n: number; startedAt: string; wallMs: number; setupMs?: number; exitIp?: string; firstRequestMs?: number; rpcMs?: number[]; ok: boolean; error?: string; failedAt?: string }

function child(n: number, timeoutMs = 600_000): Promise<Record<string, any>> {
  const file = join(tmp, `run-${n}.json`);
  rmSync(file, { force: true });
  return new Promise((resolveP) => {
    const p = spawn(process.execPath, ['scripts/live-context.ts', JSON.stringify({ role: 'readonly', chainId: 97, out: file })], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    const timer = setTimeout(() => p.kill(), timeoutMs);
    p.on('exit', () => {
      clearTimeout(timer);
      if (!existsSync(file)) return resolveP({ error: `no result file (child stderr: ${err.slice(0, 300)})` });
      resolveP(JSON.parse(readFileSync(file, 'utf8')));
    });
  });
}

const results: Run[] = [];
const save = () => writeFileSync(out, JSON.stringify({ dohEndpoints: DEFAULT_DOH_ENDPOINTS, runs: results, summary: summarize() }, null, 2) + '\n');
function summarize() {
  const ok = results.filter((r) => r.ok);
  const setups = ok.map((r) => r.setupMs!).sort((a, b) => a - b);
  const pct = (q: number) => (setups.length ? setups[Math.min(setups.length - 1, Math.floor(q * setups.length))] : null);
  return { attempted: results.length, succeeded: ok.length, failed: results.length - ok.length, setupMs: { min: setups[0] ?? null, median: pct(0.5), max: setups.at(-1) ?? null } };
}

for (let n = 1; n <= runs; n++) {
  const t0 = Date.now();
  const r = await child(n);
  const routeLog = (r.routeLog ?? []) as { kind: string; host: string; ms?: number; status?: number }[];
  const ipify = routeLog.find((e) => e.host === 'api.ipify.org');
  const run: Run = {
    n,
    startedAt: new Date(t0).toISOString(),
    wallMs: Date.now() - t0,
    setupMs: r.setupMs,
    exitIp: r.exitIp,
    firstRequestMs: ipify?.ms,
    rpcMs: routeLog.filter((e) => e.kind === 'rpc').map((e) => e.ms ?? -1),
    ok: Boolean(r.setupMs && r.exitIp && r.provider?.eth_blockNumber && !r.error),
  };
  if (!run.ok) {
    const firstLine = String(r.error ?? 'incomplete').split(/\r?\n/)[0] ?? 'incomplete';
    run.error = firstLine.replace(/file:\/\/\/[^\s)]+|[A-Za-z]:[\\/][^\s)]+/g, '<redacted-path>').slice(0, 200);
    run.failedAt = r.setupMs === undefined ? 'tunnel setup' : r.exitIp === undefined ? 'first request (exit echo)' : 'rpc';
  }
  results.push(run);
  save();
  console.log(`run ${n}: ${run.ok ? 'ok' : 'FAILED at ' + run.failedAt} setup ${run.setupMs ?? '-'} ms, first request ${run.firstRequestMs ?? '-'} ms, exit ${run.exitIp ?? '-'}`);
}
console.log(JSON.stringify(summarize()));
