// Runs browser/index.html in headless Chrome with a NetLog, then lists every destination the browser opened a socket to.
import { chromium } from 'playwright-core';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const NETLOG = resolve(process.argv[2] ?? 'results/browser-netlog.json');
const OUT = process.argv[3] ?? 'results/browser-probe.json';
const browser = await chromium.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true, args: [`--log-net-log=${NETLOG}`, '--net-log-capture-mode=Default'] });
const page = await browser.newPage();
page.on('console', (m) => { if (m.type() === 'error') console.error('[page]', m.text()); });
page.on('response', (r) => { if (r.status() >= 400) console.error('[404]', r.url()); });
await page.goto('http://127.0.0.1:8711/browser/index.html');
await page.waitForFunction(() => window.__result?.done === true, null, { timeout: 600000 }).catch((e) => console.error('timeout', e.message));
const result = await page.evaluate(() => window.__result);
console.log('page result', JSON.stringify(result));
await browser.close();
// Parse NetLog: socket connects and URL requests with their start times
const nl = JSON.parse(readFileSync(NETLOG, 'utf8').replace(/,\s*\]\s*}\s*$/, ']}').replace(/,\s*$/, ''));
const types = Object.fromEntries(Object.entries(nl.constants.logEventTypes).map(([k, v]) => [v, k]));
const t0 = Number(nl.constants.timeTickOffset);
const dests = {};
for (const ev of nl.events) {
  const type = types[ev.type];
  const p = ev.params ?? {};
  let host = null;
  if (type === 'TCP_CONNECT_ATTEMPT' && p.address) host = 'tcp ' + p.address;
  if (type === 'URL_REQUEST_START_JOB' && p.url) { const u = new URL(p.url); host = 'url ' + u.protocol + '//' + u.host; }
  if (type === 'WEBSOCKET_SEND_HANDSHAKE_REQUEST' || (type === 'HTTP_TRANSACTION_SEND_REQUEST_HEADERS' && p.line)) host = host ?? null;
  if (!host) continue;
  const at = t0 + Number(ev.time);
  dests[host] = dests[host] ?? { first: at, count: 0 };
  dests[host].count++;
}
result.netlog = Object.entries(dests).map(([h, v]) => ({ dest: h, count: v.count, firstMsAfterReady: result.tReady ? v.first - result.tReady : null })).sort((a, b) => a.firstMsAfterReady - b.firstMsAfterReady);
writeFileSync(OUT, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 1).slice(0, 4000));
