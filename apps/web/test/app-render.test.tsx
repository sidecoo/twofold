import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from '../src/App.tsx';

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

describe('Twofold Web Console UI', () => {
  it('renders dual-context console, switches Deposit <-> Spend, and triggers collision guard', () => {
    const container = mountApp();
    expect(container.textContent).toContain('Dual-Context Network Isolation');
    expect(container.textContent).toContain('Recorded Fork Evidence');
    expect(container.textContent).toContain('1,054');
    expect(container.textContent).toContain('0x30fe0EfCE7931Fb3725F136F280a9833aB880661');
    expect(container.textContent).toContain('0xc44552568173265c7c85c7DFD92a6128885CFBB0');
    expect(container.textContent).toContain('0x46efd345…19f883');

    const switchSpendBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Switch to Spend Context'),
    );
    expect(switchSpendBtn).toBeTruthy();
    act(() => {
      switchSpendBtn!.click();
    });
    expect(container.textContent).toContain('Spend Context Active');

    const collideBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Simulate Exit IP Collision'),
    );
    act(() => {
      collideBtn!.click();
    });
    expect(container.textContent).toContain('exit IP');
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

  it('navigates across Privacy Pools v2, Nym Routing Audit, and Visibility & Evidence sections', () => {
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

    navTo('Privacy Pools v2');
    expect(container.textContent).toContain('Privacy Pools v2 Operations Console');
    expect(container.textContent).toContain('Local ERC-4626 / PPRouter Math');

    navTo('Nym Routing & Mirror Audit');
    expect(container.textContent).toContain('SDK Default Wiring vs Twofold Local Chain Mirror');
    const bypassTab = container.querySelector('#rr-tab-bypass') as HTMLButtonElement | null;
    expect(bypassTab).toBeTruthy();
    act(() => {
      bypassTab!.click();
    });
    const fireBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Fire 5 Planted Targeted Leaks'),
    );
    act(() => {
      fireBtn!.click();
    });
    expect(container.textContent).toContain('REFUSED (EgressRefused)');

    navTo('Visibility & Evidence');
    expect(container.textContent).toContain('Selective Visibility Matrix');
    expect(container.textContent).toContain('Verifiable Evidence Ledger');
    expect(container.textContent).toContain('User IP address');
  });
});
