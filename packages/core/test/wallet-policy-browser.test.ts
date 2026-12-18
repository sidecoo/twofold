import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MemoryRouteLog,
  createDirectTestBackend,
  createTunnelContext,
  type NymTunnelContext,
} from '../../nym-transport/src/index.browser.ts';
import {
  BSC_MAINNET_READONLY_PROFILE,
  ContextRoleError,
  EPOCH_BLOCKS,
  ExitIpCollisionError,
  ReadOnlyWalletError,
  createProfileEgressPolicy,
  createTwofoldWallet,
} from '../src/index.ts';

const opened: NymTunnelContext[] = [];
afterEach(async () => {
  for (const c of opened.splice(0)) await c.close(false);
});

describe('browser-compatibility & wallet role/profile boundaries', () => {
  it('packages/core/src contains zero node:* built-in imports', () => {
    const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');
    const files = readdirSync(srcDir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const content = readFileSync(join(srcDir, file), 'utf8');
      expect(content, `${file} must not import Node built-ins`).not.toMatch(/from\s+['"]node:|import\(\s*['"]node:/);
    }
  });

  it('EPOCH_BLOCKS is fixed at 10_000n across profiles', () => {
    expect(EPOCH_BLOCKS).toBe(10_000n);
    expect(BSC_MAINNET_READONLY_PROFILE.epochBlocks).toBe(10_000n);
    expect(BSC_MAINNET_READONLY_PROFILE.readOnly).toBe(true);
    expect(BSC_MAINNET_READONLY_PROFILE.chainId).toBe(56);
  });

  it('bsc-mainnet-readonly refuses all fund-moving operations and verifies exit IP isolation', async () => {
    const routeLog = new MemoryRouteLog();
    const backend = createDirectTestBackend({ simulatedExitIp: '203.0.113.7' });
    const policy = createProfileEgressPolicy(BSC_MAINNET_READONLY_PROFILE, 'readonly');
    const ctx = createTunnelContext({ role: 'readonly', routeLog, egress: policy, backend });
    opened.push(ctx);

    const wallet = await createTwofoldWallet({
      profile: BSC_MAINNET_READONLY_PROFILE,
      role: 'readonly',
      context: ctx,
    });

    await expect(wallet.deposit({ amount: 1n })).rejects.toBeInstanceOf(ReadOnlyWalletError);
    await expect(wallet.withdraw({ recipient: '0x000000000000000000000000000000000000dEaD', amount: 1n })).rejects.toBeInstanceOf(
      ReadOnlyWalletError,
    );
    await expect(wallet.ragequit({ commitment: ('0x' + '01'.repeat(32)) as `0x${string}` })).rejects.toBeInstanceOf(
      ReadOnlyWalletError,
    );

    // Exit IP check passes when different, refuses when equal to the other context
    expect(await wallet.verifyExitDiffersFrom('198.51.100.1', 'deposit')).toBe('203.0.113.7');
    await expect(wallet.verifyExitDiffersFrom('203.0.113.7', 'deposit')).rejects.toBeInstanceOf(ExitIpCollisionError);
  });

  it('rejects creating a wallet whose role does not match its TunnelContext role', async () => {
    const ctx = createTunnelContext({
      role: 'deposit',
      routeLog: new MemoryRouteLog(),
      egress: createProfileEgressPolicy(BSC_MAINNET_READONLY_PROFILE, 'deposit'),
      backend: createDirectTestBackend({ simulatedExitIp: '203.0.113.8' }),
    });
    opened.push(ctx);

    await expect(
      createTwofoldWallet({
        profile: BSC_MAINNET_READONLY_PROFILE,
        role: 'readonly',
        context: ctx,
      }),
    ).rejects.toBeInstanceOf(ContextRoleError);
  });
});
