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

describe('Twofold Privacy Pools v2 Web Wallet UI (v4 Wallet-First)', () => {
  it('boots directly into BSC Testnet Live Wallet with 0.0000 tBNB honest balance, 4 consumer flows, and NO Nym exit-IP top ribbon', () => {
    const container = mountApp();
    expect(container.textContent).toContain('Privacy Pools v2 Wallet — Private Payments, Swaps & Yield');
    expect(container.textContent).toContain('BSC Testnet Live (Chain 97)');
    expect(container.textContent).toContain('1-Click Free Testnet tBNB (Faucet)');
    expect(container.textContent).toContain('Shielded Pool Balance (Private)');
    // Honest initial live balance: 0.0000 tBNB (0 active notes), NEVER hardcoded 0.1500 tBNB I1 fork balance
    expect(container.textContent).toContain('0.0000 tBNB');
    expect(container.textContent).toContain('0 active note(s)');
    expect(container.textContent).not.toContain('0.1500 tBNB');
    expect(container.textContent).not.toContain('3 active note(s)');

    // No top Nym Transport / Exit IP ribbon on initial canvas; network privacy lives in closed optional <details> drawer
    expect(container.querySelector('.context-ribbon')).toBeNull();
    const drawer = container.querySelector('details.privacy-drawer') as HTMLDetailsElement | null;
    expect(drawer).toBeTruthy();
    expect(drawer!.open).toBe(false);
    expect(drawer!.querySelector('summary')?.textContent).toContain('Advanced Network Privacy');

    // Exactly 4 consolidated consumer wallet flow tabs
    const tabs = Array.from(container.querySelectorAll('[role="tab"]'));
    expect(tabs.map((t) => t.textContent?.trim())).toEqual([
      '1. Deposit & Shield',
      '2. Private Send & Stealth',
      '3. Swap & Yield',
      '4. Withdraw & Privacy Guard',
    ]);

    // Flow 2: Private Send & Stealth (0 spends in live mode + PR #10 proof-context protection)
    const sendTab = container.querySelector('#pp-tab-send') as HTMLButtonElement | null;
    expect(sendTab).toBeTruthy();
    act(() => {
      sendTab!.click();
    });
    expect(container.textContent).toContain('0 spends executed in this live session');
    const stealthBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('ERC-5564 Stealth Pay'),
    );
    expect(stealthBtn).toBeTruthy();
    act(() => {
      stealthBtn!.click();
    });
    expect(container.textContent).toContain('PR #10 (INTL-06(a)) Proof-Context Protection');

    // Flow 3: Swap & Yield (RelaySwaps + ppUSDT Aave v3 yield)
    const swapTab = container.querySelector('#pp-tab-swap') as HTMLButtonElement | null;
    expect(swapTab).toBeTruthy();
    act(() => {
      swapTab!.click();
    });
    expect(container.textContent).toContain('1:1 Simulated Testnet Liquidity (MockRouter)');
    expect(container.textContent).toContain('ppUSDT Aave v3 Yield (0xbow Mainnet)');
    expect(container.textContent).toContain('0x6C17bE9c864254CA4b2d36223f31AdE94B4d64c2');
  });

  it('shows 0xbow 3-Habit Privacy Guard, triggers Full-Withdrawal Warning at >=95% in Recorded Evidence mode, and offers 75% quick-action', () => {
    const container = mountApp();
    // Switch to Recorded Evidence mode to inspect the 3 recorded I1 notes (0.1500 tBNB)
    const forkBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Recorded Evidence',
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

    expect(container.textContent).toContain('0xbow 3-Habit Privacy Guard');
    expect(container.textContent).toContain('1. Timing Guard');
    expect(container.textContent).toContain('2. Non-Exact Amount Guard');
    expect(container.textContent).toContain('3. Relayer Gas Guard');
    expect(container.textContent).toContain('BSC Mainnet k_nom 242 → k_eff 17');

    const input = container.querySelector('#wd-amt') as HTMLInputElement | null;
    expect(input).toBeTruthy();

    // Set 0.15 (=100% of 0.15 shielded balance) using React's native input setter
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

  it('switches to Mainnet Read-Only mode and shows 0xbow empirical stats without browser mainnet signing', () => {
    const container = mountApp();
    const mainnetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Mainnet Read-Only (0xbow)'),
    );
    expect(mainnetBtn).toBeTruthy();
    act(() => {
      mainnetBtn!.click();
    });
    expect(container.textContent).toContain('99.0%');
    expect(container.textContent).toContain('219 / 291 / 54');
    expect(container.textContent).toContain('0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed');
    expect(container.textContent).toContain('Read-Only · 0 Browser Funds');
  });

  it('navigates to Receipt Auditor (/verify) and Mainnet & Privacy with 5 planted leak refusals', () => {
    const container = mountApp();

    const navTo = (label: string) => {
      const btn = Array.from(container.querySelectorAll('nav button')).find((b) =>
        b.textContent?.includes(label),
      );
      expect(btn, `nav button ${label}`).toBeTruthy();
      act(() => {
        btn!.click();
      });
    };

    navTo('Receipt Auditor (/verify)');
    expect(container.textContent).toContain('Selective-Disclosure Compliance Receipt Auditor (/verify)');
    expect(container.textContent).toContain('0xbow Compatible Schema');

    navTo('Mainnet & Privacy');
    expect(container.textContent).toContain('Zero-Leak Mirror & Egress Policy Self-Test');
    const fireBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Fire 5 Planted Targeted Leaks'),
    );
    expect(fireBtn).toBeTruthy();
    act(() => {
      fireBtn!.click();
    });
    expect(container.textContent).toContain('REFUSED (EgressRefused)');
    expect(container.textContent).toContain('Selective Visibility Matrix');
    expect(container.textContent).toContain('Verifiable Evidence Ledger');
  });

  it('rejects a self-forged compliance receipt whose commitment is absent from the trusted mirror (C1)', async () => {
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

    rootEl = document.createElement('div');
    document.body.appendChild(rootEl);
    reactRoot = createRoot(rootEl);
    await act(async () => {
      reactRoot!.render(<ReceiptAuditorPanel initialReceipt={forged} />);
      await new Promise((r) => setTimeout(r, 150));
    });

    expect(rootEl.textContent).toContain('REJECTED — Receipt failed cryptographic or inclusion verification');
    expect(rootEl.textContent).toContain('Commitment not found in mirrored PoolVault state tree');
  });

  it('renders /verify PR #10 (INTL-06(a)) Attack Lab, Mainnet Watch k_eff/ETHBEAT/PQAI cards with clickable BscScan links, and SDK 1.2.0 MAX_BATCH=10 planner', () => {
    const container = mountApp();

    // 1. Switch to Recorded Evidence to exercise SDK 1.2.0 MAX_BATCH = 10 planner on the 3 recorded I1 notes
    const forkBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.trim() === 'Recorded Evidence',
    );
    expect(forkBtn).toBeTruthy();
    act(() => {
      forkBtn!.click();
    });
    const wdTab = container.querySelector('#pp-tab-withdraw') as HTMLButtonElement | null;
    expect(wdTab).toBeTruthy();
    act(() => {
      wdTab!.click();
    });
    const batchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('MAX_BATCH=10'),
    );
    expect(batchBtn).toBeTruthy();
    act(() => {
      batchBtn!.click();
    });
    expect(container.textContent).toContain('relayBatch');
    expect(container.textContent).toContain('rootHistorySize=16');

    const navTo = (label: string) => {
      const btn = Array.from(container.querySelectorAll('nav button')).find((b) =>
        b.textContent?.includes(label),
      );
      expect(btn, `nav button ${label}`).toBeTruthy();
      act(() => {
        btn!.click();
      });
    };

    // 2. /verify PR #10 Interactive Attack Lab
    navTo('Receipt Auditor (/verify)');
    expect(container.textContent).toContain('Interactive Attack Lab: Malicious Relayer Swapping ERC-5564 Announcement');
    expect(container.textContent).toContain('ACCEPTED — FUNDS UNDISCOVERABLE');
    expect(container.textContent).toContain('PrivacyPoolRelay_AnnouncementNotBound');
    expect(container.textContent).toContain('0x81f4489C49a4A3A70223AfA1C36545BaC45884e5');
    expect(container.textContent).toContain('0xf545efcb604a50e63b2d73ba07dfdb088b4e80dbd2fe8b4400b7f6192a5b6436');

    const honestBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Honest Bound Stealth Relay'),
    );
    expect(honestBtn).toBeTruthy();
    act(() => {
      honestBtn!.click();
    });
    expect(container.textContent).toContain('VERIFIED & ANNOUNCED');

    // 3. Mainnet & Privacy Watch Panel (live BSC Mainnet proof clickable BscScan links, k_eff, ETHBEAT, 6 PQAI proxies)
    navTo('Mainnet & Privacy');
    expect(container.textContent).toContain('0x60eac2775abfbbed721cbd6fb338037c76c976a3c87a4059f47865875383c12f');
    expect(container.textContent).toContain('0x1bd8000063e890df73d5bf4660843a50ba97ba7c0808b96267851d5cd46907b1');
    const bscscanLinks = Array.from(container.querySelectorAll('a[href^="https://bscscan.com/tx/"]'));
    expect(bscscanLinks.length).toBeGreaterThanOrEqual(6);
    expect(container.textContent).toContain('k_nom 242 → k_eff 17');
    expect(container.textContent).toContain('ETHBEAT (2026-12-23)');
    expect(container.textContent).toContain('0xbow BSC Mainnet PQAI Second-Verifier Proxy Watch (6 Official Contracts)');
  });

  it('verifies live ASP leaves dynamically (any Chain-97 deposit label) and reflects live /rules batch interval', async () => {
    const liveLeafHex = '0x2095f4a53d18d2e2b58e8b69103f7a4be7d2a732f4830c0279325c618a21f135';
    const liveLeafDec = BigInt(liveLeafHex).toString(10);
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/rules')) {
        return new Response(
          JSON.stringify({
            batch: { mode: 'demo', intervalSeconds: 120, next: '2026-12-24T20:30:00.000Z', pendingCount: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.endsWith('/association-set/root')) {
        return new Response(JSON.stringify({ root: '810370357620325541266228865681034975719851586173641461535569268928427392451' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/association-set/leaves')) {
        return new Response(JSON.stringify({ leaves: [liveLeafDec] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url.endsWith('/health')) {
        return new Response(JSON.stringify({ status: 'ok', published: { leaves: 1 }, faucet: { enabled: true } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    try {
      const container = mountApp();
      await act(async () => {
        await new Promise((r) => setTimeout(r, 80));
      });
      expect(container.textContent).toContain('2-min testnet batch');
      expect(container.textContent).not.toContain('Hourly UTC batch');
      expect(container.textContent).toContain('APPROVED IN VERIFIED SET');
      expect(container.textContent).toContain(liveLeafDec);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
