import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parseCliArgs } from '../src/args.ts';
import { runCli } from '../src/runner.ts';
import { appendShapeRecord, loadLastExits, saveLastExit } from '../src/state.ts';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsxCli = resolve(cliRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const mainTs = resolve(cliRoot, 'src', 'main.ts');
const tmpDirs: string[] = [];

function spawnAsync(
  command: string,
  args: readonly string[],
  opts: { cwd: string },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, [...args], {
      cwd: opts.cwd,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c) => {
      stdout += String(c);
    });
    child.stderr?.on('data', (c) => {
      stderr += String(c);
    });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ status: code, stdout, stderr }));
  });
}

function mkTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'twofold-cli-test-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('CLI argument parser', () => {
  it('parses context, action, key-value flags and boolean flags', () => {
    const p = parseCliArgs([
      'spend',
      'withdraw',
      '--to',
      '0x000000000000000000000000000000000000dEaD',
      '--amount=0.02',
      '--test-direct',
    ]);
    expect(p.role).toBe('spend');
    expect(p.action).toBe('withdraw');
    expect(p.flags.to).toBe('0x000000000000000000000000000000000000dEaD');
    expect(p.flags.amount).toBe('0.02');
    expect(p.flags['test-direct']).toBe(true);
    expect(p.help).toBe(false);
  });
});

describe('CLI offline histogram and context exit-IP isolation', () => {
  it('prints shape histogram without touching the network', async () => {
    const dir = mkTmp();
    appendShapeRecord(dir, {
      at: '2026-12-18T11:00:00.000Z',
      kind: 'transfer',
      inputs: 1,
      outputs: 2,
      shape: '1x2',
      distinctLabels: 1,
    });
    appendShapeRecord(dir, {
      at: '2026-12-18T11:01:00.000Z',
      kind: 'withdraw',
      inputs: 1,
      outputs: 1,
      shape: '1x1',
      distinctLabels: 1,
    });

    const lines: string[] = [];
    const res = await runCli(['spend', 'histogram', '--state-dir', dir], {
      stdout: (l) => lines.push(l),
    });
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(lines.join('\n'));
    expect(parsed.totalSpends).toBe(2);
    expect(parsed.byShape).toEqual({ '1x2': 1, '1x1': 1 });
    expect(parsed.singleLabelShare).toBe(1);
  });

  it('refuses to proceed in a spend process when exit IP equals the last deposit context exit IP', async () => {
    const dir = mkTmp();
    const depFile = join(dir, 'dep.json');
    writeFileSync(
      depFile,
      JSON.stringify({
        chainId: 97,
        deploymentBlock: 1000,
        contracts: {
          poolVault: '0x4e824723d59eB8392B577dc5114da4ddB46D59Fe',
          entrypoint: '0x03Fd87856Ee08E65852182877f667586E392bF6B',
          keystore: '0xe00207ff03b227002fA45e2BB35A96C0e86A1D11',
          aspRegistry: '0x7cfc35B82FEe38726a1469FAd8766576F4Ce8AB2',
          privacyPoolRelay: '0xE3577ad752a752D910FDf157A483BCe0043E1729',
        },
      }),
    );

    // Record deposit context exit IP
    saveLastExit(dir, 'deposit', { ip: '198.51.100.77', tunnelId: 't-dep' });
    expect(loadLastExits(dir).deposit?.ip).toBe('198.51.100.77');

    // RT-12: even after a second deposit uses a different IP (198.51.100.88), the earlier IP (.77)
    // remains in rolling history and MUST still be refused for spend!
    saveLastExit(dir, 'deposit', { ip: '198.51.100.88', tunnelId: 't-dep-2' });
    expect(loadLastExits(dir).deposit?.ip).toBe('198.51.100.88');
    expect(loadLastExits(dir).history?.deposit?.map((h) => h.ip)).toEqual(['198.51.100.77', '198.51.100.88']);

    // Run spend context in a SEPARATE process with the OLDER deposit exit IP (.77) -> must fail closed!
    const routeLog = join(dir, 'route-spend.jsonl');
    const proc = await spawnAsync(
      process.execPath,
      [
        tsxCli,
        mainTs,
        'spend',
        'balance',
        '--deployment',
        depFile,
        '--rpc-url',
        'http://127.0.0.1:8549',
        '--asp-url',
        'http://127.0.0.1:3204',
        '--relayer-url',
        'http://127.0.0.1:3104',
        '--state-dir',
        dir,
        '--route-log',
        routeLog,
        '--test-direct',
        '--test-exit-ip',
        '198.51.100.77',
      ],
      { cwd: cliRoot },
    );

    expect(proc.status).toBe(1);
    expect(proc.stderr).toMatch(/exit IP collision/i);
    // Route log was written for the ipify echo check
    expect(existsSync(routeLog)).toBe(true);
    const entries = readFileSync(routeLog, 'utf8')
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
    expect(entries.some((e) => e.host === 'api.ipify.org' && e.ctx === 'spend')).toBe(true);
  }, 120_000);

  it('installs the Node egress guard at startup before anything else and blocks clearnet fetch', async () => {
    const dir = mkTmp();
    const probeFile = join(dir, 'probe-guard.mts');
    const transportEntry = pathToFileURL(
      resolve(cliRoot, '..', '..', 'packages', 'nym-transport', 'src', 'index.ts'),
    ).href;
    writeFileSync(
      probeFile,
      `import { installNodeGuard } from '${transportEntry}';
const g = installNodeGuard({ setupHosts: ['validator.nymtech.net'], tunnelPorts: [9001] });
g.seal();
try {
  await fetch('https://example.com/');
  process.exit(2);
} catch (e) {
  if (String(e).includes('EgressRefused') && g.violations.length === 1) process.exit(0);
  console.error(e);
  process.exit(3);
} finally {
  g.uninstall();
}
`,
    );
    const proc = await spawnAsync(process.execPath, [tsxCli, probeFile], {
      cwd: cliRoot,
    });
    expect(proc.status, proc.stderr).toBe(0);
  }, 120_000);
});
