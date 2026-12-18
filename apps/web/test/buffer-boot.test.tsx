import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureBrowserBufferPolyfill } from '../src/lib/buffer-polyfill.ts';
import { App } from '../src/App.tsx';
import {
  EgressRefused,
  armBrowserLeakGuard,
  createDemoSignedPaymentRequest,
  runLiveEgressPolicyProbes,
  verifyDemoPaymentRequest,
} from '../src/lib/core-bridge.ts';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let rootEl: HTMLDivElement | null = null;
let reactRoot: ReturnType<typeof createRoot> | null = null;
const originalNodeBuffer = globalThis.Buffer;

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
  (globalThis as unknown as { Buffer: typeof Buffer }).Buffer = originalNodeBuffer;
});

describe('P0 browser Buffer polyfill and RT-03 browser guard / UI honesty', () => {
  it('installs browser Buffer polyfill when globalThis.Buffer is deleted and boots App + crypto helpers cleanly', async () => {
    // Remove Node's globalThis.Buffer to simulate a real browser environment.
    delete (globalThis as unknown as { Buffer?: unknown }).Buffer;
    expect((globalThis as unknown as { Buffer?: unknown }).Buffer).toBeUndefined();

    const polyfilled = ensureBrowserBufferPolyfill();
    expect(polyfilled).toBeDefined();
    expect(globalThis.Buffer).toBe(polyfilled);
    expect(globalThis.Buffer).not.toBe(originalNodeBuffer);
    expect(globalThis.Buffer.from('twofold', 'utf8').toString('hex')).toBe('74776f666f6c64');

    // Mount App without ReferenceError using the browser Buffer polyfill.
    rootEl = document.createElement('div');
    document.body.appendChild(rootEl);
    reactRoot = createRoot(rootEl);
    act(() => {
      reactRoot!.render(<App />);
    });
    expect(rootEl.textContent).toContain('Dual-Context Network Isolation');

    // Exercise SDK + EIP-712 + EgressPolicy crypto paths with browser Buffer polyfill active.
    const signed = await createDemoSignedPaymentRequest({
      amountBnb: '0.01',
      memo: 'buffer-polyfill-check',
      expiresInMinutes: 10,
    });
    const verified = await verifyDemoPaymentRequest(signed);
    expect(verified.memo).toBe('buffer-polyfill-check');

    const probes = runLiveEgressPolicyProbes('spend');
    expect(probes.every((p) => p.refused)).toBe(true);
  });

  it('RT-03: arms & seals browser leak guard with allowSameOrigin: true, and logs honest UI state transitions', async () => {
    const violations: unknown[] = [];
    const guard = armBrowserLeakGuard((v) => violations.push(v));
    try {
      // Cross-origin port-9001 fetch and setupHost fetch MUST both fail once sealed.
      await expect(fetch('https://attacker.example:9001/exfil')).rejects.toThrow(EgressRefused);
      await expect(fetch('https://validator.nymtech.net/api/v1/nym-nodes/described')).rejects.toThrow(EgressRefused);
      expect(violations.length).toBeGreaterThanOrEqual(2);
    } finally {
      guard.uninstall();
    }

    rootEl = document.createElement('div');
    document.body.appendChild(rootEl);
    reactRoot = createRoot(rootEl);
    act(() => {
      reactRoot!.render(<App />);
    });
    const switchSpendBtn = Array.from(rootEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Switch to Spend Context'),
    );
    expect(switchSpendBtn).toBeTruthy();
    act(() => {
      switchSpendBtn!.click();
    });
    expect(rootEl.textContent).not.toContain('Tore down tunnel');
    expect(rootEl.textContent).not.toContain('wiped IndexedDB');
    expect(rootEl.textContent).toContain('Switched inspected console profile to "spend"');
  });
});
