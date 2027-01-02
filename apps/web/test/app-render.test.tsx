import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/App.tsx';
import { ReceiptAuditorPanel } from '../src/components/ReceiptAuditorPanel.tsx';
import { exportPaymentReceipt, NATIVE_ASSET_ADDRESS } from '../src/lib/core-bridge.ts';
import {
  clearLiveRelayerStatusCache,
  computeFaucetCapacity,
  fetchLiveFaucetCapacity,
  fetchLiveRelayerStatus,
  type LiveAspStatus,
} from '../src/lib/live-wallet.ts';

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
    expect(container.textContent).toContain('Two Views of One Live BSC Mainnet Payment');
    expect(container.textContent).toContain('What BscScan Sees (Public Observer)');
    expect(container.textContent).toContain('Selective-Disclosure Receipt (Auditor)');
    expect(container.textContent).toContain('0.0169 BNB');
    expect(container.textContent).toContain('Mainnet 5/5 · 0 targeted pool reads · Forge-a-proof lab');
    const judgeMap = container.querySelector('[data-testid="judge-proof-map"]') as HTMLDetailsElement | null;
    expect(judgeMap).toBeTruthy();
    expect(judgeMap!.open).toBe(false);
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
    expect(container.textContent).toContain('86 in-pool transfers');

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
    expect(container.textContent).toContain('k_nom 263 → k_eff 17');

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
      // Killer Move #1 Forge-a-Proof Lab + P1-7 Preloaded Real On-Chain Receipt
      expect(container.querySelector('[data-testid="forge-proof-lab"]')).toBeTruthy();
      expect(container.querySelector('[data-testid="forge-proof-disclaimer"]')?.textContent).toContain(
        'Simulated broken verifier & simulated co-signer on Chain 97 — not Aztec Oxide',
      );
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      const receiptArea = container.querySelector('#receipt-json') as HTMLTextAreaElement | null;
      expect(receiptArea?.value).toContain('0x666410b8b4f31abe2c64f4bbe08169a0f55d3395aa18b6a813746a727097ae3a');

      navTo('Mainnet & Proofs');
      expect(container.querySelector('[data-testid="mainnet-proofs-tabs"]')).toBeTruthy();
      expect(container.textContent).toContain('86 relayed in-pool transfers');
      expect(container.textContent).toContain('Refresh Live Mainnet Snapshot (0 RPC)');
      const bscscanLinks = Array.from(container.querySelectorAll('a[href^="https://bscscan.com/tx/"]'));
      expect(bscscanLinks.length).toBeGreaterThanOrEqual(10);

      const leakTab = container.querySelector('#proofs-tab-egress-visibility') as HTMLButtonElement | null;
      expect(leakTab).toBeTruthy();
      act(() => {
        leakTab!.click();
      });
      const fireBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Fire 5 Planted Targeted Leaks'),
      );
      expect(fireBtn).toBeTruthy();
      act(() => {
        fireBtn!.click();
      });
      expect(container.textContent).toContain('REFUSED (EgressRefused)');
      expect(container.textContent).toContain('Oxide TEE (Future v2)');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('v1.10.1 alignment: renders siriusthemaster PR #10 independent check & honest 2-PR attribution, 6x Local Points Estimator, 0-RPC Keystore recipient detection, Checked Payment Links, and Cold Claim public registration notice', async () => {
    const rpcCalls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        rpcCalls.push(String(init?.body ?? ''));
      }
      return new Response(JSON.stringify({ status: 'ok', leaves: [], batch: { intervalSeconds: 120 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      const container = mountApp();

      // 1. Hero / Proof Map shows honest siriusthemaster independent check & open PR labels + Chain-97 5/5 badge
      const pr10AuthorLink = container.querySelector(
        'a[href="https://github.com/0xbow-io/privacy-pools-v2-monorepo/pull/10#issuecomment-8217239039"]',
      );
      expect(pr10AuthorLink).toBeTruthy();
      expect(container.textContent).toContain('siriusthemaster');
      expect(container.textContent).toContain("Independently checked by PR #10's author");
      expect(container.textContent).toContain('2 Open 0xbow PRs + PR #10 Review');
      expect(container.textContent).not.toContain('3 Upstream 0xbow PRs');
      expect(container.textContent).not.toContain('Maintainer-Acknowledged');
      expect(container.textContent).toContain('25% v2 Features (5/5 BSC Mainnet · 5/5 Chain 97)');

      // 2. Local 6x Privacy Points Estimator is COLLAPSED by default with explicit Pre-Oxide warning
      const pointsDisclosure = container.querySelector('[data-testid="points-estimator-disclosure"]') as HTMLDetailsElement | null;
      expect(pointsDisclosure).toBeTruthy();
      expect(pointsDisclosure!.open).toBe(false);
      expect(pointsDisclosure!.textContent).toContain('Pre-Oxide: avoid parking long-term funds solely for points');
      expect(container.textContent).toContain('Local Formula Estimate');
      expect(container.textContent).toContain('0 External API Calls');
      expect(container.querySelector('[data-testid="points-total"]')?.textContent).toContain('180,000 pts');

      // 3. Flow 2: 0-RPC Keystore registration detection for registered vs unregistered recipient
      const sendTab = container.querySelector('#pp-tab-send') as HTMLButtonElement;
      act(() => {
        sendTab.click();
      });
      const detectBanner = () => container.querySelector('[data-testid="keystore-detect-banner"]')?.textContent ?? '';
      expect(detectBanner()).toContain('Registered in Local Keystore Mirror (0 RPC)');

      const recipInput = container.querySelector('#tx-recip') as HTMLInputElement;
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        nativeSetter.call(recipInput, '0x1111111111111111111111111111111111111111');
        recipInput.dispatchEvent(new Event('input', { bubbles: true }));
        recipInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(detectBanner()).toContain('Unregistered in Local Keystore Mirror (0 targeted RPC)');
      // Zero targeted Keystore eth_call emitted on typing an address
      expect(rpcCalls.filter((b) => b.includes('0x696f0061') || b.includes('0x03bb850a')).length).toBe(0);

      // 4. Flow 2 Invoice: Checked Payment Link generates #pay=...&chk=..., verifies locally, and flags damage
      const invoiceBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Signed Payment Request (EIP-712)'),
      );
      expect(invoiceBtn).toBeTruthy();
      act(() => {
        invoiceBtn!.click();
      });
      const signBtn = Array.from(container.querySelectorAll('button[type="submit"]')).find((b) =>
        b.textContent?.includes('1. Sign Checked Payment Link'),
      ) as HTMLButtonElement | undefined;
      expect(signBtn).toBeTruthy();
      await act(async () => {
        signBtn!.click();
        await new Promise((r) => setTimeout(r, 120));
      });
      expect(container.querySelector('[data-testid="payment-link-badge"]')?.textContent).toBe(
        'VERIFIED PAYMENT LINK',
      );
      const linkTextarea = container.querySelector('#checked-pay-link') as HTMLTextAreaElement;
      expect(linkTextarea.value).toContain('#pay=');
      expect(linkTextarea.value).toContain('&chk=');

      const damageBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Simulate Damaged Link'),
      );
      expect(damageBtn).toBeTruthy();
      await act(async () => {
        damageBtn!.click();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(container.querySelector('[data-testid="payment-link-badge"]')?.textContent).toBe(
        'TAMPERED PAYMENT LINK',
      );

      // 5. Flow 4 Cold Claim: explicit v1.10.1 Public Registration Boundary notice
      const wdTab = container.querySelector('#pp-tab-withdraw') as HTMLButtonElement;
      act(() => {
        wdTab.click();
      });
      const coldBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Cold register-and-withdrawal'),
      );
      expect(coldBtn).toBeTruthy();
      act(() => {
        coldBtn!.click();
      });
      const boundaryBox = container.querySelector('[data-testid="cold-registration-boundary"]');
      expect(boundaryBox).toBeTruthy();
      expect(boundaryBox!.textContent).toContain('v1.10.1 Public Registration Boundary');
      expect(boundaryBox!.textContent).toContain('Keystore.AuthPolicySet');
      expect(boundaryBox!.textContent).toContain('do not reuse it');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Dec 31 @0xbowio PQAI / Oxide readiness: renders v1-frozen vs v2-upgradeable panel, Oxide TEE dual-verifier defense, pre-Oxide balance guidance, anti-phishing links, and live EIP-1967 watch', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string; params?: [string, string, string] };
        if (body.method === 'eth_getStorageAt') {
          const addr = (body.params?.[0] ?? '').toLowerCase();
          const slotMap: Record<string, string> = {
            '0x0eb42804bf897662af851370eaeadcdbec1b97ed': '0x0000000000000000000000005f89cd5c3610c2ad870b1b33126d209fecdb69c7',
            '0xca1e072236d231130059eea6bfceb7f4e9a1f0c3': '0x000000000000000000000000ce641ed02c54b074be5d04ce345d1cedeaaf39ed',
            '0x259c0bea1d783c202509bd3b2688d23b8aef58b0': '0x000000000000000000000000046991310b099e86af239d3a4f3ab3e196f24ec7',
            '0x6e463391c79b7e1a88ef26e0b023f9a6c9938a71': '0x0000000000000000000000007b915008ffa267271e9e328430fe328ea02c5f04',
            '0x01a8fa4dbb60187ad8d3c3d08e7fb8c14198a461': '0x0000000000000000000000000000000000000000000000000000000000000000',
            '0xd0395c08dd8ea7671a7a65bdca8e473e8e8260a8': '0x0000000000000000000000000000000000000000000000000000000000000000',
          };
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: slotMap[addr] ?? '0x0' }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      return new Response(JSON.stringify({ status: 'ok', leaves: [], batch: { intervalSeconds: 120 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      const container = mountApp();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      const pqaiPanel = container.querySelector('[data-testid="pqai-oxide-panel"]');
      expect(pqaiPanel).toBeTruthy();
      expect(pqaiPanel!.textContent).toContain('BN254 / PQAI Security Posture & Privacy Pools v2 Oxide Readiness');
      expect(pqaiPanel!.textContent).toContain('Dec 31, 2026');
      expect(pqaiPanel!.textContent).toContain('Oxide (by Aztec Labs)');
      expect(pqaiPanel!.textContent).toContain('Client prep ready · TEE adapter pending');
      expect(pqaiPanel!.textContent).toContain('NOT post-quantum');
      expect(pqaiPanel!.querySelector('[data-testid="pqai-checked-at"]')?.textContent).toContain('Live checked');
      expect(pqaiPanel!.textContent).toContain('0xca1e…1F0C3');
      expect(pqaiPanel!.textContent).toContain('Minimize idle parked balances');
      expect(pqaiPanel!.textContent).toContain('Privacy History Unaffected');

      // Official anti-phishing & blog links present
      expect(
        pqaiPanel!.querySelector(
          'a[href="https://0xbow.io/blog/pqai-update-privacy-pools-v1-deposits-frozen-v2-migration-live"]',
        ),
      ).toBeTruthy();
      expect(pqaiPanel!.querySelector('a[href="https://privacypools.com"]')).toBeTruthy();
      expect(pqaiPanel!.querySelector('a[href="https://v1.privacypools.com"]')).toBeTruthy();

      // Clicking "Non-Custodial Withdraw / Ragequit Exit" switches to Flow 4 Withdraw tab
      const exitBtn = Array.from(pqaiPanel!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Non-Custodial Withdraw / Ragequit Exit'),
      );
      expect(exitBtn).toBeTruthy();
      act(() => {
        exitBtn!.click();
      });
      expect(container.querySelector('#pp-tab-withdraw')?.getAttribute('aria-selected')).toBe('true');

      // Clicking "Inspect 6-Contract EIP-1967 Watch" navigates directly to Mainnet & Proofs -> Oxide Watch tab
      const watchBtn = Array.from(pqaiPanel!.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Inspect 6-Contract EIP-1967 Watch'),
      );
      expect(watchBtn).toBeTruthy();
      act(() => {
        watchBtn!.click();
      });
      expect(container.textContent).toContain('0xbow BSC Mainnet PQAI / Oxide TEE Co-Verifier Proxy Watch');
      const liveCheckBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('Check Live Mainnet EIP-1967 Slots (0 Targeted RPC)'),
      );
      expect(liveCheckBtn).toBeTruthy();
      await act(async () => {
        liveCheckBtn!.click();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(container.textContent).toContain('live RPC check');
      expect(container.textContent).toContain('BN254 SINGLE-CURVE ACTIVE · OXIDE AUDIT PENDING');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('P1-5 & Killer Move #1: 1-Click Salary/Yield buttons smooth-scroll & focus target tab, and /verify Forge-a-Proof compares Pool A vs Pool B', async () => {
    const scrollSpy = vi.fn(() => Promise.resolve());
    const origScroll = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollSpy as unknown as typeof HTMLElement.prototype.scrollIntoView;

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string; params?: Array<{ to?: string }> };
        if (body.method === 'eth_call') {
          const to = (body.params?.[0]?.to ?? '').toLowerCase();
          if (to === '0x2afeaa322995ffa480000ff1f1e2168a2faa4007') {
            return new Response(
              JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: `0x${'0'.repeat(63)}1` }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            );
          }
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, error: { code: 3, message: 'execution reverted', data: '0x649997c3' } }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
      }
      return new Response(JSON.stringify({ status: 'ok', leaves: [], batch: { intervalSeconds: 120 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      const container = mountApp();
      const salaryBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('1-Click: Private Salary Payout'),
      );
      expect(salaryBtn).toBeTruthy();
      await act(async () => {
        salaryBtn!.click();
        await Promise.resolve();
      });
      expect(scrollSpy).toHaveBeenCalled();
      expect(container.querySelector('#pp-tab-withdraw')?.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement?.id).toBe('pp-tab-withdraw');

      const yieldBtn = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('1-Click: Spend ppUSDT Yield'),
      );
      expect(yieldBtn).toBeTruthy();
      await act(async () => {
        yieldBtn!.click();
        await Promise.resolve();
      });
      expect(container.querySelector('#pp-tab-swap')?.getAttribute('aria-selected')).toBe('true');
      expect(document.activeElement?.id).toBe('pp-tab-swap');

      // Navigate to /verify and execute live Forge-a-Proof dual-verifier comparison
      const verifyNav = Array.from(container.querySelectorAll('nav button')).find((b) => b.textContent?.trim() === 'Verify');
      act(() => {
        verifyNav!.click();
      });
      const forgeBtn = container.querySelector('[data-testid="forge-proof-btn"]') as HTMLButtonElement | null;
      expect(forgeBtn).toBeTruthy();
      await act(async () => {
        forgeBtn!.click();
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(container.textContent).toContain('LIVE CHAIN-97 EVM: DRAINED');
      expect(container.textContent).toContain('LIVE CHAIN-97 EVM: BLOCKED');
      expect(container.textContent).toContain('0x649997c3');
    } finally {
      HTMLElement.prototype.scrollIntoView = origScroll;
      globalThis.fetch = origFetch;
    }
  });

  it('P0-1: fetchLiveRelayerStatus caches /v1/details and retries HTTP 429 honoring retry-after-relay', async () => {
    clearLiveRelayerStatusCache();
    let calls = 0;
    const sleeps: number[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ statusCode: 429, message: 'ThrottlerException' }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after-relay': '2' },
        });
      }
      return new Response(
        JSON.stringify({
          relayerAddress: '0xf9fEB8c612428a989bd67E4ed19beca3D01DD51c',
          feeBPS: 10,
          flatFeeWei: '21000',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    try {
      const status1 = await fetchLiveRelayerStatus('https://twofold-relay.sidecoo.com', 97, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      expect(status1.online).toBe(true);
      expect(status1.feeBps).toBe(10);
      expect(calls).toBe(2);
      expect(sleeps).toEqual([2000]);

      // Second call uses cache (0 additional fetches)
      const status2 = await fetchLiveRelayerStatus('https://twofold-relay.sidecoo.com', 97);
      expect(status2.online).toBe(true);
      expect(calls).toBe(2);
    } finally {
      clearLiveRelayerStatusCache();
      globalThis.fetch = origFetch;
    }
  });

  it('Hero Dual-View Mainnet Receipt opens /verify and auto-verifies BSC Mainnet (Chain 56) receipt 4/4 ON-CHAIN with 0 targeted RPC', async () => {
    const mainnetCommitmentDec = BigInt(
      '0x1dfa5d4b0948c02059343ecc90d16eaf6b747cbaa6203251aebe101d54c3aac1',
    ).toString(10);
    const seenRpcMethods: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { id?: number; method?: string };
        if (body.method) seenRpcMethods.push(body.method);
        const result = body.method === 'eth_blockNumber' ? '0x8824e50' : [];
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.includes('/56/public/event-snapshot/payload')) {
        return new Response(
          JSON.stringify({
            snapshotBlockNumber: '142766159',
            deposits: [],
            transacts: [
              {
                outputCommitments: [mainnetCommitmentDec],
                blockTimestamp: '2027-01-01T14:12:58.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ snapshotBlockNumber: '151000000', deposits: [], transacts: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      const container = mountApp();
      const verifyBtn = container.querySelector('[data-testid="hero-verify-mainnet-btn"]') as HTMLButtonElement | null;
      expect(verifyBtn).toBeTruthy();
      act(() => {
        verifyBtn!.click();
      });
      await act(async () => {
        await new Promise((r) => setTimeout(r, 250));
      });

      expect(container.textContent).toContain('VERIFIED ON-CHAIN (4/4 · BSC MAINNET CHAIN 56)');
      expect(container.textContent).toContain('0.0169 BNB');
      expect(container.textContent).toContain('0x1dfa5d4b0948c02059343ecc90d16eaf6b747cbaa6203251aebe101d54c3aac1');
      expect(seenRpcMethods).not.toContain('eth_call');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Plain-English Hero renders 5 private capabilities above the fold, collapses Layer-2 Mainnet Dual-View, and displays live Chain-97 faucet capacity readout', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          id?: number;
          method?: string;
          params?: [string, string];
        };
        if (body.method === 'eth_getBalance') {
          const addr = (body.params?.[0] ?? '').toLowerCase();
          // Faucet: 0.057873 tBNB (~11 runs); Relayer: 0.018208 tBNB
          const hex =
            addr === '0x29ff2fcc35168871995a8d09e4a01bb1746a48c4'
              ? '0xcd9ae574074800'
              : '0x40b0e7d6209111';
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: hex }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id ?? 1, result: '0x0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            published: { leaves: 7 },
            faucet: {
              enabled: true,
              faucetAddress: '0x29Ff2FCc35168871995A8D09E4a01Bb1746A48c4',
              dripWei: '5000000000000000',
              dailyMaxWei: '200000000000000000',
              remainingDailyWei: '200000000000000000',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/rules')) {
        return new Response(
          JSON.stringify({ batch: { intervalSeconds: 120, label: 'Testnet fast batches (2 min)' } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/v1/details/evm/97')) {
        return new Response(
          JSON.stringify({
            relayerAddress: '0xf9fEB8c612428a989bd67E4ed19beca3D01DD51c',
            feeBPS: 10,
            flatFeeWei: '21000',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ leaves: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      clearLiveRelayerStatusCache();
      const container = mountApp();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 100));
      });

      const caps = container.querySelector('[data-testid="hero-capabilities"]');
      expect(caps).toBeTruthy();
      expect(caps!.textContent).toContain('1. Shielded Deposit');
      expect(caps!.textContent).toContain('2. Private In-Pool Transfer');
      expect(caps!.textContent).toContain('3. 0-Gas Cold Withdrawal');
      expect(caps!.textContent).toContain('4. Private Swap (RelaySwaps)');
      expect(caps!.textContent).toContain('5. Aave v3 Private Yield');

      // Dense dual-view receipt stays collapsed in Layer 2 by default
      const dualView = container.querySelector('[data-testid="hero-dual-view-mainnet"]') as HTMLDetailsElement | null;
      expect(dualView).toBeTruthy();
      expect(dualView!.open).toBe(false);

      // Live Chain-97 faucet capacity readout matches live balances (~11 sponsored runs)
      const capBadge = container.querySelector('[data-testid="faucet-capacity-badge"]');
      const capBalance = container.querySelector('[data-testid="faucet-balance-readout"]');
      expect(capBadge?.textContent).toContain('Live Testnet Faucet Ready · ~11 Sponsored Runs');
      expect(capBalance?.textContent).toContain('0.0579 tBNB');
      expect(capBalance?.textContent).toContain('0.0182 tBNB');
    } finally {
      clearLiveRelayerStatusCache();
      globalThis.fetch = origFetch;
    }
  });

  it('computeFaucetCapacity & fetchLiveFaucetCapacity fail closed on low, empty, disabled, and RPC-unavailable states', async () => {
    const onlineAsp: LiveAspStatus = {
      online: true,
      root: '0x1',
      leafCount: 7,
      leaves: [],
      pendingCount: 0,
      nextBatchAt: null,
      batchHoursUtc: [0, 6, 12, 18],
      batchIntervalSeconds: 120,
      batchLabel: 'Testnet fast batches (2 min)',
      faucetEnabled: true,
      faucetAddress: '0x29Ff2FCc35168871995A8D09E4a01Bb1746A48c4',
      faucetDripWei: '5000000000000000',
      faucetDailyMaxWei: '200000000000000000',
      faucetRemainingDailyWei: '200000000000000000',
    };

    const healthy = computeFaucetCapacity({
      aspStatus: onlineAsp,
      faucetBalanceWei: 57_873_393_800_000_000n,
      relayerBalanceWei: 18_208_164_870_454_289n,
    });
    expect(healthy.state).toBe('healthy');
    expect(healthy.supportedRuns).toBe(11);

    const low = computeFaucetCapacity({
      aspStatus: onlineAsp,
      faucetBalanceWei: 12_000_000_000_000_000n, // ~2 runs
      relayerBalanceWei: 10_000_000_000_000_000n,
    });
    expect(low.state).toBe('low');
    expect(low.supportedRuns).toBe(2);

    const empty = computeFaucetCapacity({
      aspStatus: onlineAsp,
      faucetBalanceWei: 4_000_000_000_000_000n, // below 0.0051 tBNB floor -> 0 runs!
      relayerBalanceWei: 10_000_000_000_000_000n,
    });
    expect(empty.state).toBe('empty');
    expect(empty.supportedRuns).toBe(0);
    expect(empty.notice).toContain('0 sponsored runs available');

    const disabled = computeFaucetCapacity({
      aspStatus: { ...onlineAsp, faucetEnabled: false },
      faucetBalanceWei: 100_000_000_000_000_000n,
      relayerBalanceWei: 10_000_000_000_000_000n,
    });
    expect(disabled.state).toBe('disabled');
    expect(disabled.supportedRuns).toBe(0);

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => {
      throw new Error('RPC network unreachable');
    }) as unknown as typeof fetch;
    try {
      const failed = await fetchLiveFaucetCapacity(onlineAsp, null, {
        rpcUrls: ['https://bsc-testnet-rpc.publicnode.com'],
      });
      expect(failed.state).toBe('rpc_unavailable');
      expect(failed.supportedRuns).toBeNull();
      expect(failed.notice).toContain('could not be verified');
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
