// @vitest-environment node
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const webDir = resolve(__dirname, '..');
const repoRoot = resolve(webDir, '../..');
const distDir = join(webDir, 'dist');

const FORBIDDEN_EXTERNAL_PATTERNS: ReadonlyArray<{ name: string; regex: RegExp }> = [
  { name: 'Google Fonts CSS', regex: /fonts\.googleapis\.com/i },
  { name: 'Google Fonts static', regex: /fonts\.gstatic\.com/i },
  { name: 'jsDelivr CDN', regex: /cdn\.jsdelivr\.net/i },
  { name: 'unpkg CDN', regex: /unpkg\.com/i },
  { name: 'cdnjs CDN', regex: /cdnjs\.cloudflare\.com/i },
  { name: 'esm.sh CDN', regex: /esm\.sh/i },
  { name: 'Google Analytics / Tag Manager', regex: /google-analytics\.com|googletagmanager\.com/i },
  { name: 'FontAwesome CDN', regex: /kit\.fontawesome\.com/i },
  { name: 'External HTML script tag', regex: /<script[^>]+src\s*=\s*["']https?:\/\//i },
  { name: 'External HTML stylesheet link', regex: /<link[^>]+href\s*=\s*["']https?:\/\//i },
  { name: 'External CSS @import', regex: /@import\s+(?:url\()?["']?https?:\/\//i },
];

function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

describe('Zero-external-asset, CSP, evidence.json, and ROUTING-REPORT audit', () => {
  it('enforces strict CSP and dark color-scheme meta in apps/web/index.html', () => {
    const html = readFileSync(join(webDir, 'index.html'), 'utf8');
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("default-src 'self'");
    expect(html).toContain("style-src 'self'");
    expect(html).not.toContain("'unsafe-inline'");
    expect(html).toContain("font-src 'self'");
    expect(html).toContain("object-src 'none'");
    expect(html).toContain("base-uri 'none'");
    expect(html).toContain('wss://*:9001');
    expect(html).toContain('https://twofold-asp.sidecoo.com');
    expect(html).toContain('https://twofold-relay.sidecoo.com');
    expect(html).toContain('https://bsc-rpc.publicnode.com');
    expect(html).toContain('https://api-v2.0xbow.io');
    expect(html).toContain('https://v2.fastrelay.xyz');
    expect(html).not.toContain('boowenchen');
    expect(html).toContain('<meta name="color-scheme" content="dark" />');
    expect(html).toContain('<meta name="referrer" content="no-referrer" />');
  });

  it('ships Cloudflare Pages companion security headers in public/_headers', () => {
    const headers = readFileSync(join(webDir, 'public/_headers'), 'utf8');
    expect(headers).toContain("frame-ancestors 'none'");
    expect(headers).toContain('X-Content-Type-Options: nosniff');
    expect(headers).toContain('X-Frame-Options: DENY');
    expect(headers).toContain('X-DNS-Prefetch-Control: off');
    expect(headers).toContain('wss://*:9001');
    expect(headers).toContain('https://api-v2.0xbow.io');
    expect(headers).toContain('https://v2.fastrelay.xyz');
    expect(headers).toContain('Referrer-Policy: no-referrer');
    expect(headers).toContain('Permissions-Policy:');
  });

  it('has zero forbidden external CDN/font/script URLs in built dist/ assets', () => {
    expect(existsSync(distDir), 'Run npm run build before running static dist audit').toBe(true);
    const files = walkFiles(distDir).filter((f) => /\.(html|css|js|mjs)$/i.test(f));
    expect(files.length).toBeGreaterThanOrEqual(3);

    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      for (const rule of FORBIDDEN_EXTERNAL_PATTERNS) {
        expect(rule.regex.test(content), `${rule.name} found in ${file}`).toBe(false);
      }
    }

    const builtHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
    expect(builtHtml).toContain('http-equiv="Content-Security-Policy"');
    expect(builtHtml).not.toMatch(/style\s*=\s*["']/i);
  });

  it('RT-13 & P0: built dist/, evidence.json, and doh-quad9.json contain zero local filesystem paths and entry loads Buffer polyfill before bootstrap', () => {
    expect(existsSync(distDir), 'Run npm run build before running static dist audit').toBe(true);
    const files = walkFiles(distDir).filter((f) => /\.(html|css|js|mjs|json)$/i.test(f));
    const privatePathPattern = /file:\/\/\/|(?:^|[^a-zA-Z0-9+.-])[CD]:[\\/]|C:[\\/]Users|D:[\\/]AI|CryptoH|boowenchen/i;
    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      expect(privatePathPattern.test(content), `Local private path leaked into built asset ${file}`).toBe(false);
    }

    const evidenceRaw = readFileSync(join(repoRoot, 'evidence.json'), 'utf8');
    expect(privatePathPattern.test(evidenceRaw), 'Local private path leaked into evidence.json').toBe(false);

    const dohRaw = readFileSync(join(repoRoot, 'packages/nym-transport/results/doh-quad9.json'), 'utf8');
    expect(privatePathPattern.test(dohRaw), 'Local private path leaked into doh-quad9.json').toBe(false);

    // Confirm dist entry chunk installs Buffer polyfill BEFORE dynamically loading bootstrap/vendor-crypto.
    // Specifically: index-*.js MUST NOT statically import vendor-crypto (only vendor-polyfills).
    const builtHtml = readFileSync(join(distDir, 'index.html'), 'utf8');
    const entryMatch = /src="(\/assets\/index-[^"]+\.js)"/.exec(builtHtml);
    expect(entryMatch, 'Expected built entry script in dist/index.html').toBeTruthy();
    const entryJs = readFileSync(join(distDir, entryMatch![1]!.replace(/^\//, '')), 'utf8');
    expect(entryJs).not.toMatch(/\bimport\b[^;]*vendor-crypto/);
    expect(entryJs).toContain('vendor-polyfills');
  });

  it('validates root evidence.json schema, live chain-97 & 17 I1 fork txs, and verifies every file-path ref exists', () => {
    const raw = readFileSync(join(repoRoot, 'evidence.json'), 'utf8');
    const items = JSON.parse(raw) as Array<{
      kind: string;
      chain?: string;
      ref: string;
      what: string;
      at: string;
    }>;
    expect(Array.isArray(items)).toBe(true);
    expect(items.length).toBeGreaterThanOrEqual(40);

    const validKinds = new Set(['tx', 'test', 'audit', 'benchmark', 'proof', 'route']);
    let liveTxCount = 0;
    let forkTxCount = 0;

    for (const item of items) {
      expect(validKinds.has(item.kind), `invalid kind ${item.kind}`).toBe(true);
      expect(typeof item.ref).toBe('string');
      expect(item.ref.length).toBeGreaterThan(0);
      expect(typeof item.what).toBe('string');
      expect(item.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

      if (item.kind === 'tx') {
        expect(item.ref).toMatch(/^0x[0-9a-fA-F]{64}$/);
        if (item.chain === 'bsc-testnet') liveTxCount += 1;
        else if (item.chain === 'bsc-testnet-fork') forkTxCount += 1;
      } else if (!/^https?:\/\//i.test(item.ref)) {
        const resolved = join(repoRoot, item.ref);
        expect(existsSync(resolved), `Missing evidence ref file: ${item.ref}`).toBe(true);
      }
    }

    expect(liveTxCount).toBeGreaterThanOrEqual(11);
    expect(forkTxCount).toBe(17);
  });

  it('validates docs/ROUTING-REPORT.md covers all 4 Nym sections with RFC 5737 redaction', () => {
    const report = readFileSync(join(repoRoot, 'docs/ROUTING-REPORT.md'), 'utf8');
    expect(report).toContain('## Part 1 — Outbound Flows');
    expect(report).toContain('## Part 2 — Source IP Verification');
    expect(report).toContain('## Part 3 — Bypass Checks & Leak Prevention');
    expect(report).toContain('## Part 4 — Latency & Quad9 DoH Measurements');
    expect(report).toContain('203.0.113.7');
    expect(report).toContain('1,054');
    expect(report).toContain('ppWETH.allowance');
    expect(report).not.toMatch(/Co-Authored-By:/i);
  });
});
