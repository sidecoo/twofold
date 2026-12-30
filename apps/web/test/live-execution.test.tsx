import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_ASSET_ADDRESS, NoteStatus, type Address, type Hash, type Hex, type Note } from '@0xbow/privacy-pools-v2-sdk';
import { parseEther } from 'viem';
import { App } from '../src/App.tsx';
import type { BrowserLiveSession, LiveSessionFactory } from '../src/lib/live-session.ts';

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

describe('End-to-End Frontend Live Execution (Deposit -> liveNotes.length > 0 -> Transfer -> Withdraw)', () => {
  it('invokes BrowserLiveSession.depositNative, updates liveNotes.length > 0 and shielded balance > 0, then executes live transfer and withdrawal', async () => {
    const depTxHash = '0x1111111111111111111111111111111111111111111111111111111111111111' as Hash;
    const xferTxHash = '0x2222222222222222222222222222222222222222222222222222222222222222' as Hash;
    const wdTxHash = '0x3333333333333333333333333333333333333333333333333333333333333333' as Hash;
    const labelHex = '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174' as Hex;

    const depositNote: Note = {
      commitment: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Hex,
      label: labelHex,
      value: parseEther('0.0015').toString(),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note;

    const changeNoteAfterTransfer: Note = {
      commitment: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Hex,
      label: labelHex,
      value: parseEther('0.0005').toString(),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note;

    const depositNativeSpy = vi.fn(async (amountWei: bigint) => ({
      txHash: depTxHash,
      commitment: depositNote.commitment as Hash,
      label: labelHex,
      value: amountWei,
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      keystoreTxHashes: [],
      notes: [depositNote],
      explorerUrl: `https://testnet.bscscan.com/tx/${depTxHash}`,
    }));

    const transferSpy = vi.fn(async ({ amountWei }: { to: Address; amountWei: bigint }) => ({
      txHash: xferTxHash,
      amount: amountWei,
      relayerFee: '21000',
      shape: {
        at: '2026-12-30T06:40:00.000Z',
        kind: 'transfer' as const,
        inputs: 1,
        outputs: 2,
        shape: '1x2',
        distinctLabels: 1,
        txHash: xferTxHash,
      },
      recipientCommitments: ['0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' as Hash],
      notes: [changeNoteAfterTransfer],
      explorerUrl: `https://testnet.bscscan.com/tx/${xferTxHash}`,
    }));

    const withdrawSpy = vi.fn(async ({ recipient, amountWei }: { recipient: Address; amountWei: bigint }) => ({
      txHash: wdTxHash,
      recipient,
      amount: amountWei,
      relayerFee: '21000',
      shape: {
        at: '2026-12-30T06:41:00.000Z',
        kind: 'cold-register-withdraw' as const,
        inputs: 1,
        outputs: 1,
        shape: '1x1',
        distinctLabels: 1,
        txHash: wdTxHash,
      },
      notes: [],
      explorerUrl: `https://testnet.bscscan.com/tx/${wdTxHash}`,
    }));

    const fakeFactory: LiveSessionFactory = () =>
      ({
        depositNative: depositNativeSpy,
        transfer: transferSpy,
        withdraw: withdrawSpy,
        syncNotes: vi.fn(async () => [depositNote]),
        getEgressStats: () => ({
          totalRequests: 7,
          targetedPoolReads: 0,
          depositContextRequests: 3,
          spendContextRequests: 4,
          byHost: { 'twofold-asp.sidecoo.com': 3, 'bsc-testnet-rpc.publicnode.com': 4 },
        }),
        close: vi.fn(async () => {}),
      }) as unknown as BrowserLiveSession;

    // Stub background ASP/Relayer/RPC fetches so test stays offline & deterministic
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'ok', leaves: [], batch: { intervalSeconds: 120 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    try {
      rootEl = document.createElement('div');
      document.body.appendChild(rootEl);
      reactRoot = createRoot(rootEl);
      act(() => {
        reactRoot!.render(<App sessionFactory={fakeFactory} />);
      });

      // Initially 0.0000 tBNB and 0 active notes
      expect(rootEl.querySelector('[data-testid="shielded-balance"]')?.textContent).toBe('0.0000 tBNB');
      expect(rootEl.querySelector('[data-testid="active-notes-count"]')?.textContent).toContain('0 active note(s)');

      // 1. Submit Deposit (0.0015 tBNB) -> MUST invoke real depositNative and update liveNotes.length > 0!
      const shieldBtn = Array.from(rootEl.querySelectorAll('button[type="submit"]')).find((b) =>
        b.textContent?.includes('Shield Native tBNB into Pool'),
      ) as HTMLButtonElement | undefined;
      expect(shieldBtn).toBeTruthy();

      await act(async () => {
        shieldBtn!.click();
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(depositNativeSpy).toHaveBeenCalledTimes(1);
      expect(depositNativeSpy).toHaveBeenCalledWith(parseEther('0.0015'));
      expect(rootEl.querySelector('[data-testid="shielded-balance"]')?.textContent).toBe('0.0015 tBNB');
      expect(rootEl.querySelector('[data-testid="active-notes-count"]')?.textContent).toContain('1 active note(s)');
      expect(rootEl.textContent).toContain(depTxHash);

      // 2. Switch to Flow 2 Private Send and execute real live transfer (0.001 tBNB)
      const sendTab = rootEl.querySelector('#pp-tab-send') as HTMLButtonElement;
      act(() => {
        sendTab.click();
      });
      const transferBtn = Array.from(rootEl.querySelectorAll('button[type="submit"]')).find((b) =>
        b.textContent?.includes('Send Private Transfer via Relayer'),
      ) as HTMLButtonElement | undefined;
      expect(transferBtn).toBeTruthy();

      await act(async () => {
        transferBtn!.click();
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(transferSpy).toHaveBeenCalledTimes(1);
      expect(rootEl.textContent).toContain(xferTxHash);
      expect(rootEl.querySelector('[data-testid="shielded-balance"]')?.textContent).toBe('0.0005 tBNB');

      // 3. Switch to Flow 4 Withdraw and execute real cold register-and-withdrawal (0.0003 tBNB < 95%)
      const wdTab = rootEl.querySelector('#pp-tab-withdraw') as HTMLButtonElement;
      act(() => {
        wdTab.click();
      });
      const wdInput = rootEl.querySelector('#wd-amt') as HTMLInputElement;
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        nativeSetter.call(wdInput, '0.0003');
        wdInput.dispatchEvent(new Event('input', { bubbles: true }));
        wdInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const wdBtn = Array.from(rootEl.querySelectorAll('button[type="submit"]')).find((b) =>
        b.textContent?.includes('Execute Cold Register & Withdraw'),
      ) as HTMLButtonElement | undefined;
      expect(wdBtn).toBeTruthy();

      await act(async () => {
        wdBtn!.click();
        await new Promise((r) => setTimeout(r, 30));
      });

      expect(withdrawSpy).toHaveBeenCalledTimes(1);
      expect(rootEl.textContent).toContain(wdTxHash);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
