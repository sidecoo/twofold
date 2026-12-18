// Browser-side facts for docs/verify/L1-TRANSPORT.md, in headless Chrome with a NetLog.
//   V1 default clientId and IndexedDB persistence (same profile, two page loads)
//   V2 two contexts at once (two incognito browser contexts): own clientId, own IndexedDB store, exit IP, gateway
//   V3 close(true) removes this context's store
// Usage: node scripts/browser-verify.mjs [out.json]    (live: real Nym mixnet, takes several minutes)
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import http from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(process.argv[2] ?? join(root, 'results/l1-browser-verify.json'));
const work = join(root, '.work/browser');
mkdirSync(work, { recursive: true });
mkdirSync(dirname(OUT), { recursive: true });

// The page checks the transport, not the SDK: stand in small error classes for the SDK import (the web app bundles the real SDK).
const sdkStub = { name: 'sdk-stub', setup(b) {
  b.onResolve({ filter: /^@0xbow\/privacy-pools-v2-sdk$/ }, () => ({ path: 'sdk-stub', namespace: 'stub' }));
  b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: 'export class HTTPRequestFailed extends Error {} export class HTTPResponseError extends Error { constructor(s, t, b) { super(t); this.status = s; this.body = b; } }' }));
} };
await build({ plugins: [sdkStub], entryPoints: [join(root, 'scripts/browser-entry.ts')], bundle: true, format: 'esm', platform: 'browser', outfile: join(work, 'bundle.js'), logLevel: 'error', conditions: ['browser'] });
writeFileSync(join(work, 'index.html'), `<!doctype html><meta charset="utf-8"><title>l1 verify</title><script type="module">
import * as tf from './bundle.js';
window.tf = tf;
const names = async () => (await indexedDB.databases()).map((d) => d.name).filter(Boolean).sort();
const storeInfo = async (name) => new Promise((res) => { const r = indexedDB.open(name); r.onerror = () => res({ error: String(r.error) }); r.onsuccess = () => { const db = r.result; const stores = [...db.objectStoreNames]; const out = { version: db.version, stores: {} }; if (!stores.length) { db.close(); return res(out); } const tx = db.transaction(stores); let left = stores.length; for (const s of stores) { const c = tx.objectStore(s).count(); c.onsuccess = () => { out.stores[s] = c.result; if (--left === 0) { db.close(); res(out); } }; c.onerror = () => { out.stores[s] = 'err'; if (--left === 0) { db.close(); res(out); } }; } }; });
window.scenario = async (kind, o) => {
  const r = { kind, opts: o, t0: Date.now() };
  r.dbsBefore = await names();
  if (kind === 'raw') {
    const t = performance.now();
    await tf.setupMixTunnel({ connectTimeoutMs: 300000, iprAttemptTimeoutMs: 30000, iprMaxAttempts: 10, ...(o.setup ?? {}) });
    r.setupMs = Math.round(performance.now() - t);
    r.dbsAfter = await names();
    r.ip = (await (await tf.mixFetch('https://api.ipify.org?format=json')).json()).ip;
  } else {
    const log = new tf.MemoryRouteLog();
    const ctx = tf.createTunnelContext({ role: o.role, clientId: o.clientId, preferredGateway: o.preferredGateway, routeLog: log, egress: tf.createEgressPolicy({ role: o.role }) });
    window.ctx = ctx;
    const t = performance.now();
    await ctx.ready();
    r.setupMs = Math.round(performance.now() - t);
    r.clientId = ctx.clientId; r.tunnelId = ctx.id;
    r.dbsAfter = await names();
    r.stores = {}; for (const n of r.dbsAfter.filter((n) => !r.dbsBefore.includes(n))) r.stores[n] = await storeInfo(n);
    r.ip = await ctx.exitIp();
    r.routeLog = log.entries;
    if (o.wipe) { await ctx.close(true); r.dbsAfterWipe = await names(); }
  }
  r.done = true;
  return r;
};
</script>`);
const server = http.createServer((req, res) => {
  const f = req.url === '/' ? 'index.html' : req.url.slice(1);
  try { const b = readFileSync(join(work, f)); res.setHeader('content-type', f.endsWith('.js') ? 'text/javascript' : 'text/html'); res.end(b); } catch { res.statusCode = 404; res.end(); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;

function netlogDests(file) {
  const nl = JSON.parse(readFileSync(file, 'utf8').replace(/,\s*\]\s*}\s*$/, ']}').replace(/,\s*$/, ''));
  const types = Object.fromEntries(Object.entries(nl.constants.logEventTypes).map(([k, v]) => [v, k]));
  const dests = {};
  for (const ev of nl.events) {
    const t = types[ev.type], p = ev.params ?? {};
    let h = null;
    if (t === 'TCP_CONNECT_ATTEMPT' && p.address) h = 'tcp ' + p.address;
    if (t === 'URL_REQUEST_START_JOB' && p.url) { const u = new URL(p.url); h = 'url ' + u.protocol + '//' + u.host; }
    if (h) dests[h] = (dests[h] ?? 0) + 1;
  }
  return dests;
}
const gatewaysOf = (d) => Object.keys(d).filter((k) => /:9001$/.test(k));

async function launch(profileDir, tag) {
  const netlog = join(work, `netlog-${tag}.json`);
  const args = [`--log-net-log=${netlog}`, '--net-log-capture-mode=Default'];
  const opts = { executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args };
  const ctx = profileDir ? await chromium.launchPersistentContext(profileDir, opts) : null;
  const browser = ctx ? null : await chromium.launch(opts);
  return { browser, ctx, netlog, close: async () => { await (ctx ?? browser).close(); } };
}
async function run(page, kind, o) {
  await page.goto(base);
  await page.waitForFunction(() => !!window.scenario);
  return page.evaluate(([k, a]) => window.scenario(k, a), [kind, o]);
}

const result = { startedAt: new Date().toISOString(), chrome: 'headless, system Chrome', V1: {}, V2: {}, V3: {} };
const save = () => writeFileSync(OUT, JSON.stringify(result, null, 2));
try {
  // V1: default clientId (no clientId passed), same profile, two loads
  const prof = mkdtempSync(join(tmpdir(), 'l1-prof-'));
  result.V1.runs = [];
  for (const n of [1, 2]) {
    const b = await launch(prof, 'v1-' + n);
    const page = b.ctx.pages()[0] ?? (await b.ctx.newPage());
    const r = await run(page, 'raw', {});
    await b.close();
    r.gateways = gatewaysOf(netlogDests(b.netlog));
    result.V1.runs.push(r); save();
  }
  rmSync(prof, { recursive: true, force: true });

  // V2 + V3: two contexts at once in two incognito browser contexts of one Chrome
  const b = await launch(null, 'v2');
  const mk = async () => { const c = await b.browser.newContext(); return c.newPage(); };
  const [pa, pb] = [await mk(), await mk()];
  const [ra, rb] = await Promise.all([run(pa, 'ctx', { role: 'deposit' }), run(pb, 'ctx', { role: 'spend' })]);
  result.V2 = { deposit: ra, spend: rb };
  save();
  // V3: wipe in each page
  for (const [p, k] of [[pa, 'deposit'], [pb, 'spend']]) {
    await p.evaluate(async () => { await window.ctx.close(true); });
    result.V3[k] = { dbsAfterWipe: await p.evaluate(async () => (await indexedDB.databases()).map((d) => d.name)) };
  }
  await b.close();
  result.V2.gatewaysSeen = gatewaysOf(netlogDests(b.netlog));
  result.finishedAt = new Date().toISOString();
  save();
} catch (e) {
  result.fatal = String(e?.stack ?? e).slice(0, 1500);
  save();
} finally {
  server.close();
  console.log(JSON.stringify(result, null, 1).slice(0, 6000));
  process.exit(0);
}
