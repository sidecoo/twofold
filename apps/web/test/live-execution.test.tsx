import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NATIVE_ASSET_ADDRESS, NoteStatus, type Address, type Hash, type Hex, type ICircuitArtifacts, type IGroth16Prover, type Note } from '@0xbow/privacy-pools-v2-sdk';
import { parseEther } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { App } from '../src/App.tsx';
import { CHAIN97_REGISTERED_RECIPIENT, DEFAULT_TESTNET_PROFILE, computeApprovalLeaf } from '../src/lib/core-bridge.ts';
import { BrowserLiveSession, type LiveSessionFactory } from '../src/lib/live-session.ts';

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

describe('Frontend Live Execution, Default Registered Flows (P0-5), Poseidon ASP Check (W5) & Retry Cache (W7)', () => {
  it('P0-5: defaults Flow 2 to registered Chain-97 Bob and Flow 4 to Standard Relayed Withdraw (cold=false) after deposit', async () => {
    const depTxHash = '0x1111111111111111111111111111111111111111111111111111111111111111' as Hash;
    const xferTxHash = '0x2222222222222222222222222222222222222222222222222222222222222222' as Hash;
    const wdTxHash = '0x3333333333333333333333333333333333333333333333333333333333333333' as Hash;
    const labelHex = '0x1f529bedcc8fac70742c2679ed70778674f57a7d4a7ef70b7a21c776a85ee174' as Hex;
    const computedAspLeaf = (await computeApprovalLeaf(labelHex)).toString(10);

    const depositNote: Note = {
      commitment: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' as Hex,
      label: labelHex,
      value: parseEther('0.004').toString(),
      tokenId: NATIVE_ASSET_ADDRESS as Address,
      status: NoteStatus.ACTIVE,
    } as unknown as Note;

    const changeNoteAfterTransfer: Note = {
      commitment: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' as Hex,
      label: labelHex,
      value: parseEther('0.001').toString(),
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
      relayerFee: '99000000021000',
      shape: {
        at: '2026-12-31T00:00:00.000Z',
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

    const withdrawSpy = vi.fn(async ({ recipient, amountWei }: { recipient: Address; amountWei: bigint; cold?: boolean }) => ({
      txHash: wdTxHash,
      recipient,
      amount: amountWei,
      relayerFee: '123000000000000',
      shape: {
        at: '2026-12-31T00:01:00.000Z',
        kind: 'withdraw' as const,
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

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x0' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (u.includes('/association-set/leaves')) {
        // ASP returns Poseidon([label]), NOT raw label!
        return new Response(JSON.stringify({ leaves: [computedAspLeaf] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ status: 'ok', leaves: [computedAspLeaf], batch: { intervalSeconds: 120 } }), {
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

      expect(rootEl.querySelector('[data-testid="shielded-balance"]')?.textContent).toBe('0.0000 tBNB');

      // 1. Submit Deposit (default 0.004 tBNB)
      const shieldBtn = Array.from(rootEl.querySelectorAll('button[type="submit"]')).find((b) =>
        b.textContent?.includes('Shield Native tBNB into Pool'),
      ) as HTMLButtonElement | undefined;
      expect(shieldBtn).toBeTruthy();

      await act(async () => {
        shieldBtn!.click();
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(depositNativeSpy).toHaveBeenCalledWith(parseEther('0.004'));
      expect(rootEl.querySelector('[data-testid="shielded-balance"]')?.textContent).toBe('0.0040 tBNB');

      // W5: Raw deposit label auto-populated into #asp-label matches Poseidon([label]) in live ASP leaves -> APPROVED!
      const aspBtn = Array.from(rootEl.querySelectorAll('button[type="submit"]')).find((b) =>
        b.textContent?.includes('Check Local LeanIMT Membership'),
      ) as HTMLButtonElement | undefined;
      expect(aspBtn).toBeTruthy();
      await act(async () => {
        aspBtn!.click();
        await new Promise((r) => setTimeout(r, 50));
      });
      expect(rootEl.textContent).toContain('APPROVED IN VERIFIED SET');

      // 2. Switch to Flow 2 Private Send -> recipient defaults to Keystore-registered Chain-97 Bob!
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
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(transferSpy).toHaveBeenCalledTimes(1);
      expect(transferSpy.mock.calls[0]![0].to).toBe(CHAIN97_REGISTERED_RECIPIENT);
      expect(rootEl.querySelector('[data-testid="shielded-balance"]')?.textContent).toBe('0.0010 tBNB');

      // 3. Switch to Flow 4 Withdraw -> defaults to Standard Relayed Withdrawal (cold: false)!
      const wdTab = rootEl.querySelector('#pp-tab-withdraw') as HTMLButtonElement;
      act(() => {
        wdTab.click();
      });
      const wdInput = rootEl.querySelector('#wd-amt') as HTMLInputElement;
      const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      act(() => {
        nativeSetter.call(wdInput, '0.0005');
        wdInput.dispatchEvent(new Event('input', { bubbles: true }));
        wdInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      const wdBtn = Array.from(rootEl.querySelectorAll('button[type="submit"]')).find((b) =>
        b.textContent?.includes('Execute Relayed Withdrawal'),
      ) as HTMLButtonElement | undefined;
      expect(wdBtn).toBeTruthy();

      await act(async () => {
        wdBtn!.click();
        await new Promise((r) => setTimeout(r, 40));
      });

      expect(withdrawSpy).toHaveBeenCalledTimes(1);
      expect(withdrawSpy.mock.calls[0]![0].cold).toBe(false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('W7: real BrowserLiveSession clears cached init promises on failure so users can retry after rejecting signature', async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    let attempts = 0;
    const signer = {
      address: account.address,
      async signTypedData(params: Parameters<typeof account.signTypedData>[0]) {
        attempts += 1;
        if (attempts === 1) {
          throw new Error('User rejected the request.');
        }
        return account.signTypedData(params);
      },
    };

    const session = new BrowserLiveSession({
      profile: { ...DEFAULT_TESTNET_PROFILE, seedFromSnapshot: false },
      signer: signer as never,
      prover: {} as IGroth16Prover,
      artifacts: {} as ICircuitArtifacts,
      fetchFn: (async () =>
        new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x61' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch,
    });

    // First attempt fails (user rejected MetaMask signature)
    await expect(session.getDepositWallet()).rejects.toThrow('User rejected the request.');
    expect(attempts).toBe(1);

    // Second attempt retries cleanly instead of returning the stuck rejected promise!
    const wallet = await session.getDepositWallet();
    expect(attempts).toBe(2);
    expect(wallet.address?.toLowerCase()).toBe(account.address.toLowerCase());
    await session.close();
  });
});
