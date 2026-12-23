import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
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

describe('Twofold Privacy Pools v2 Web Wallet UI', () => {
  it('defaults to Privacy Pools v2 Wallet with Dual Balance Strip, Yield Math, and Private Swap tab', () => {
    const container = mountApp();
    expect(container.textContent).toContain('Privacy Pools v2 Wallet — Private Payments, Swaps & Yield');
    expect(container.textContent).toContain('Shielded Pool Balance');
    expect(container.textContent).toContain('Local ERC-4626 / PPRouter Math');
    expect(container.textContent).toContain('Recorded Fork Evidence');

    // Open Private Swap tab
    const swapTab = container.querySelector('#pp-tab-swap') as HTMLButtonElement | null;
    expect(swapTab).toBeTruthy();
    act(() => {
      swapTab!.click();
    });
    expect(container.textContent).toContain('1:1 Simulated Testnet Liquidity (MockRouter)');
    expect(container.textContent).toContain('SwapLocalRpcInteractor');
  });

  it('triggers Full-Withdrawal Privacy Warning at >=95% balance and offers 75% quick-action', () => {
    const container = mountApp();
    const wdTab = container.querySelector('#pp-tab-withdraw') as HTMLButtonElement | null;
    expect(wdTab).toBeTruthy();
    act(() => {
      wdTab!.click();
    });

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

  it('switches to BNB Mainnet Read-Only mode and shows 0xbow empirical stats', () => {
    const container = mountApp();
    const mainnetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('BNB Mainnet Read-Only (0xbow)'),
    );
    act(() => {
      mainnetBtn!.click();
    });
    expect(container.textContent).toContain('99.0%');
    expect(container.textContent).toContain('219 / 291 / 54');
    expect(container.textContent).toContain('0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed');
  });

  it('navigates to Receipt Auditor (/verify) and Privacy & Evidence with 5 planted leak refusals', () => {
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

    navTo('Privacy & Evidence');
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

  it('renders /verify PR #10 (INTL-06(a)) Attack Lab, Mainnet Watch k_eff/ETHBEAT/PQAI cards, and SDK 1.2.0 MAX_BATCH=10 planner', () => {
    const container = mountApp();

    // 1. Withdraw tab SDK 1.2.0 MAX_BATCH = 10 planner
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

    // 3. Privacy & Evidence MainnetWatchPanel (live BSC Mainnet proof, k_eff, ETHBEAT, 6 PQAI proxies)
    navTo('Privacy & Evidence');
    expect(container.textContent).toContain('0x60eac2775abfbbed721cbd6fb338037c76c976a3c87a4059f47865875383c12f');
    expect(container.textContent).toContain('0x1bd8000063e890df73d5bf4660843a50ba97ba7c0808b96267851d5cd46907b1');
    expect(container.textContent).toContain('k_nom 242 → k_eff 17');
    expect(container.textContent).toContain('ETHBEAT (2026-12-23)');
    expect(container.textContent).toContain('0xbow BSC Mainnet PQAI Second-Verifier Proxy Watch (6 Official Contracts)');
  });
});
