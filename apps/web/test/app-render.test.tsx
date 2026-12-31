import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { ReceiptAuditorPanel } from '../src/components/ReceiptAuditorPanel.tsx';
import { exportPaymentReceipt, NATIVE_ASSET_ADDRESS } from '../src/lib/core-bridge.ts';

// Enable React 19 act environment for jsdom
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let rootEl: HTMLDivElement | null = null;
let reactRoot: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  if (reactRoot) {
    act(() => {
      reactRoot!.unmount();
    });
    reactRoot = null;
  }
  if (rootEl) {
    rootEl.remove();
    rootEl = null;
  }
});

function mountApp(): HTMLDivElement {
  rootEl = document.createElement('div');
  document.body.appendChild(rootEl);
  reactRoot = createRoot(rootEl);
  act(() => {
    reactRoot!.render(<App />);
  });
  return rootEl;
}

describe('Twofold Privacy Pools v2 Web Wallet UI (v6 Champion UX)', () => {
  it('boots with 15-second consumer Hero, 1-Click Alice -> Bob flow, Judge Proof Map, simplified Pay | Swap & Earn | Verify nav, and honest 0.0000 tBNB initial balance', () => {
    const container = mountApp();
    expect(container.textContent).toContain('Private payments on BNB Chain. Prove only what you choose.');
    expect(container.textContent).toContain('Send a Private Payment (Alice → Bob)');
    expect(container.textContent).toContain('For Privacy Pools Judges (30-Second Proof Map · 5 Official Weights)');
    expect(container.textContent).toContain('1-Click: Private Salary Payout');
    expect(container.textContent).toContain('1-Click: Spend ppUSDT Yield');
    expect(container.textContent).toContain('1-Click Free Testnet tBNB (0.005 tBNB)');

    // Honest initial live balance: 0.0000 tBNB (0 active notes), NEVER hardcoded 0.1500 tBNB I1 fork balance
    expect(container.textContent).toContain('0.0000 tBNB');
    expect(container.textContent).toContain('0 active note(s)');
    expect(container.textContent).not.toContain('0.1500 tBNB');

    // Primary nav includes simplified Pay | Swap & Earn | Verify
    const navLabels = Array.from(container.querySelectorAll('nav button')).map((b) => b.textContent?.trim());
    expect(navLabels).toEqual(['Pay', 'Swap & Earn', 'Verify', 'Mainnet & Proofs']);

    // Default deposit input matches 0.004 tBNB (aligned with 0.005 tBNB faucet drip and 500 bps relay fee cap)
    const depInput = container.querySelector('#dep-amt') as HTMLInputElement | null;
    expect(depInput?.value).toBe('0.004');

    // Collapsed Network Privacy drawer (no top Nym exit-IP ribbon)
    expect(container.querySelector('.context-ribbon')).toBeNull();
    const drawer = container.querySelector('details.privacy-drawer') as HTMLDetailsElement | null;
    expect(drawer).toBeTruthy();
    expect(drawer!.open).toBe(false);

    // Swap & Earn nav jumps directly to Swap & Yield tab with Guard #5 warning
    const swapNav = Array.from(container.querySelectorAll('nav button')).find((b) => b.textContent?.trim() === 'Swap & Earn');
    act(() => {
      swapNav!.click();
    });
    expect(container.textContent).toContain('ppUSDT Aave v3 Yield (0xbow Mainnet)');
    expect(container.textContent).toContain('Guard #5 — ppUSDT Exact-Interest Fingerprint Warning');
  });

  it('supports opt-in BSC Mainnet (0xbow Live) mode in the browser with MetaMask connect and <= 0.05 BNB soft cap prompt', () => {
    const container = mountApp();
    const mainnetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('BSC Mainnet (0xbow Live)'),
    );
    expect(mainnetBtn).toBeTruthy();
    act(() => {
      mainnetBtn!.click();
    });
    expect(container.textContent).toContain('BSC Mainnet (0xbow Live · Chain 56)');
    expect(container.textContent).toContain('Connect MetaMask (BSC Mainnet · 0xbow Live)');
    expect(container.textContent).toContain('0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed');
    expect(container.textContent).toContain('83 in-pool transfers');

    // Raising mainnet deposit above 0.05 BNB displays the safety confirmation prompt
    const depInput = container.querySelector('#dep-amt') as HTMLInputElement | null;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      nativeSetter.call(depInput!, '0.1');
      depInput!.dispatchEvent(new Event('input', { bubbles: true }));
      depInput!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('Mainnet Small-Amount Safety Prompt');
  });

  it('shows 5-Guard Privacy Shield, triggers Full-Withdrawal Warning at >=95% in footer Recorded Evidence mode, and offers 75% quick-action', () => {
    const container = mountApp();
    const forkBtn = Array.from(container.querySelectorAll('footer button')).find((b) =>
      b.textContent?.includes('Inspect Recorded Evidence'),
    );
    expect(forkBtn).toBeTruthy();
    act(() => {
      forkBtn!.click();
    });
    expect(container.textContent).toContain('0.1500 tBNB');
    expect(container.textContent).toContain('3 recorded I1 note(s)');

    const wdTab = container.querySelector('#pp-tab-withdraw') as HTMLButtonElement | null;
    expect(wdTab).toBeTruthy();
    act(() => {
      wdTab!.click();
    });

    expect(container.textContent).toContain('5-Guard Privacy Shield');
    expect(container.textContent).toContain('1. Timing Guard');
    expect(container.textContent).toContain('2. Non-Exact Amount Guard');
    expect(container.textContent).toContain('k_nom 259 → k_eff 17');

    const input = container.querySelector('#wd-amt') as HTMLInputElement | null;
    const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      nativeSetter.call(input!, '0.15');
      input!.dispatchEvent(new Event('input', { bubbles: true }));
      input!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(container.textContent).toContain('Full-Withdrawal Privacy Warning');

    const btn75 = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Withdraw 75% Instead'),
    );
    expect(btn75).toBeTruthy();
    act(() => {
      btn75!.click();
    });
    expect(input!.value).toBe('0.1125');
    expect(container.textContent).not.toContain('Full-Withdrawal Privacy Warning');
  });

  it('rejects a self-forged compliance receipt in live /verify mode without injecting synthetic commitments (C1 / H3)', async () => {
    const forged = await exportPaymentReceipt({
      chainId: 97,
      poolAddress: '0x30fe0EfCE7931Fb3725F136F280a9833aB880661',
      tokenId: NATIVE_ASSET_ADDRESS,
      toRecipientWallet: '0x90C6f39A9e1d2A9F275282f227848B1173bA0294',
      valueWei: 123_000_000_000_000_000n,
      amountFormatted: '0.123 tBNB',
      txHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      label: '0x1111111111111111111111111111111111111111111111111111111111111111',
      noteSecret: '0x2222222222222222222222222222222222222222222222222222222222222222',
      memo: 'Forged offline receipt',
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (method === 'POST') {
        const rawBody = init?.body ? String(init.body) : input instanceof Request ? await input.clone().text() : '{}';
        const body = JSON.parse(rawBody) as { id?: number; method?: string };
        const result = body.method === 'eth_blockNumber' ? '0x90013c0' : [];
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({ snapshotBlockNumber: '151000000', deposits: [], transacts: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      rootEl = document.createElement('div');
      document.body.appendChild(rootEl);
      reactRoot = createRoot(rootEl);
      act(() => {
        reactRoot!.render(<ReceiptAuditorPanel initialReceipt={forged} liveMode={true} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 200));
      });

      expect(rootEl.textContent).toContain('REJECTED — Receipt failed cryptographic or inclusion verification');
      expect(rootEl.textContent).toContain('Commitment not found in mirrored PoolVault state tree');
      // Error validation banner should not render statically when textarea is non-empty
      expect(rootEl.textContent).not.toContain('Paste a valid JSON compliance receipt.');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('P0-4: verifies a freshly mined receipt immediately (4/4 PASS) via bulk public tail sync beyond snapshotBlockNumber with 0 targeted RPC', async () => {
    const freshReceipt = await exportPaymentReceipt({
      chainId: 97,
      poolAddress: '0x30fe0EfCE7931Fb3725F136F280a9833aB880661',
      tokenId: NATIVE_ASSET_ADDRESS,
      toRecipientWallet: '0x90C6f39A9e1d2A9F275282f227848B1173bA0294',
      valueWei: 3_000_000_000_000_000n,
      amountFormatted: '0.003 tBNB',
      txHash: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      label: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
      noteSecret: '0x9999999999999999999999999999999999999999999999999999999999999999',
      memo: 'Fresh Chain-97 post-snapshot receipt',
    });

    const { encodeAbiParameters, toEventSelector } = await import('viem');
    const depositedTopic0 = toEventSelector(
      'event Deposited(uint256 outputCommitment, address indexed asset, uint256 depositedValue, address indexed caller)',
    );
    const commitmentBig = BigInt(freshReceipt.note.commitment);
    const depositedData = encodeAbiParameters(
      [{ type: 'uint256' }, { type: 'uint256' }],
      [commitmentBig, 3_000_000_000_000_000n],
    );
    const seenRpcMethods: string[] = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (method === 'POST') {
        const rawBody = init?.body ? String(init.body) : input instanceof Request ? await input.clone().text() : '{}';
        const body = JSON.parse(rawBody) as { id?: number; method?: string; params?: Array<{ topics?: string[] }> };
        if (body.method) seenRpcMethods.push(body.method);
        if (body.method === 'eth_blockNumber') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: '0x90013f2' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.method === 'eth_getLogs') {
          const rawT0 = body.params?.[0]?.topics?.[0];
          const t0 = Array.isArray(rawT0) ? String(rawT0[0] ?? '') : String(rawT0 ?? '');
          const isChain97Dep = url.includes('testnet') && t0.toLowerCase() === depositedTopic0.toLowerCase();
          const result = isChain97Dep
            ? [
                {
                  address: '0x30fe0EfCE7931Fb3725F136F280a9833aB880661',
                  topics: [
                    depositedTopic0,
                    '0x000000000000000000000000eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
                    '0x000000000000000000000000c44552568173265c7c85c7dfd92a6128885cfbb0',
                  ],
                  data: depositedData,
                  blockNumber: '0x90013e0',
                  transactionHash: freshReceipt.payment.txHash,
                  transactionIndex: '0x0',
                  blockHash: '0x' + 'aa'.repeat(32),
                  logIndex: '0x0',
                  removed: false,
                },
              ]
            : [];
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (body.method === 'eth_getBlockByNumber') {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: body.id ?? 1,
              result: {
                number: '0x90013e0',
                hash: '0x' + 'aa'.repeat(32),
                parentHash: '0x' + '00'.repeat(32),
                timestamp: '0x69546000',
                nonce: '0x0000000000000000',
                sha3Uncles: '0x' + '00'.repeat(32),
                logsBloom: '0x' + '00'.repeat(256),
                transactionsRoot: '0x' + '00'.repeat(32),
                stateRoot: '0x' + '00'.repeat(32),
                receiptsRoot: '0x' + '00'.repeat(32),
                miner: '0x' + '00'.repeat(20),
                difficulty: '0x0',
                extraData: '0x',
                size: '0x1',
                gasLimit: '0x1',
                gasUsed: '0x1',
                transactions: [],
                uncles: [],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      // Snapshot stopped 50 blocks earlier (does NOT contain freshReceipt yet)
      return new Response(
        JSON.stringify({ snapshotBlockNumber: '151000000', deposits: [], transacts: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      rootEl = document.createElement('div');
      document.body.appendChild(rootEl);
      reactRoot = createRoot(rootEl);
      act(() => {
        reactRoot!.render(<ReceiptAuditorPanel initialReceipt={freshReceipt} liveMode={true} />);
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 250));
      });

      expect(rootEl.textContent).toContain('VERIFIED ON-CHAIN');
      expect(rootEl.textContent).toContain('+1 tail');
      expect(seenRpcMethods).not.toContain('eth_call'); // 0 targeted PoolVault.commitments(c) RPC calls!
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('renders /verify PR #10 Attack Lab, Mainnet & Proofs (83 in-pool transfers, clickable BscScan links, 5 planted leak refusals), and live ASP label checks', async () => {
    const liveLeafHex = '0x2095f4a53d18d2e2b58e8b69103f7a4be7d2a732f4830c0279325c618a21f135';
    const liveLeafDec = BigInt(liveLeafHex).toString(10);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/rules')) {
        return new Response(
          JSON.stringify({
            batch: {
              mode: 'demo',
              intervalSeconds: 120,
              label: 'Testnet fast batches (2 min)',
              next: '2026-12-30T07:00:00.000Z',
              pendingCount: 0,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/association-set/root')) {
        return new Response(
          JSON.stringify({ root: '810370357620325541266228865681034975719851586173641461535569268928427392451' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/association-set/leaves')) {
        return new Response(JSON.stringify({ leaves: [liveLeafDec] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({ status: 'ok', published: { leaves: 1 }, faucet: { enabled: true, dripWei: '5000000000000000' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    try {
      const container = mountApp();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(container.textContent).toContain('Testnet fast batches (2 min)');
      expect(container.textContent).toContain('APPROVED IN VERIFIED SET');
      expect(container.textContent).toContain(liveLeafDec);

      const navTo = (label: string) => {
        const btn = Array.from(container.querySelectorAll('nav button')).find((b) =>
          b.textContent?.trim() === label,
        );
        expect(btn, `nav button ${label}`).toBeTruthy();
        act(() => {
          btn!.click();
        });
      };

      navTo('Verify');
      expect(container.textContent).toContain('Interactive Attack Lab: Malicious Relayer Swapping ERC-5564 Announcement');
      expect(container.textContent).toContain('PrivacyPoolRelay_AnnouncementNotBound');
      expect(container.textContent).toContain('Sourcify exact_match');

      navTo('Mainnet & Proofs');
      expect(container.textContent).toContain('83 relayed in-pool transfers');
      expect(container.textContent).toContain('Refresh Live Mainnet Snapshot (0 RPC)');
      const bscscanLinks = Array.from(container.querySelectorAll('a[href^="https://bscscan.com/tx/"]'));
      expect(bscscanLinks.length).toBeGreaterThanOrEqual(6);

      const fireBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Fire 5 Planted Targeted Leaks'),
      );
      expect(fireBtn).toBeTruthy();
      act(() => {
        fireBtn!.click();
      });
      expect(container.textContent).toContain('REFUSED (EgressRefused)');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
