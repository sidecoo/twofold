// LIVE: runs scripts/browser-verify.mjs (headless Chrome + NetLog, real Nym mixnet) and checks its findings.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

describe('browser build', () => {
  it('keeps a stable store for the default clientId; two contexts get their own; close(true) wipes', async () => {
    await new Promise<void>((res, rej) => {
      const p = spawn(process.execPath, ['scripts/browser-verify.mjs'], { cwd: root, windowsHide: true, stdio: 'ignore' });
      p.on('exit', (c) => (c === 0 ? res() : rej(new Error('browser-verify exited ' + c))));
    });
    const r = JSON.parse(readFileSync(join(root, 'results/l1-browser-verify.json'), 'utf8'));
    expect(r.fatal).toBeUndefined();
    const { deposit, spend } = r.V2;
    expect(deposit.clientId).not.toBe(spend.clientId);
    expect(deposit.ip).not.toBe(spend.ip);
    expect(Object.keys(deposit.stores)).not.toEqual(Object.keys(spend.stores));
    expect(r.V3.deposit.dbsAfterWipe.filter((n: string) => n.includes(deposit.clientId))).toEqual([]);
  });
});
