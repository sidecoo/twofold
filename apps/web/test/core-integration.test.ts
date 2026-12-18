import { describe, expect, it } from 'vitest';
import {
  DEFAULT_STEALTH_META_URI,
  ExitIpCollisionError,
  InvalidPaymentRequestError,
  NATIVE_ASSET_ADDRESS,
  ShapeTracker,
  assertContextsDistinct,
  computeLocalYieldQuote,
  createDemoActiveNotes,
  createDemoSignedPaymentRequest,
  deriveStealthPaymentTarget,
  parseEther,
  parseStealthMetaUri,
  runLiveEgressPolicyProbes,
  selectNotesForSpend,
  verifyDemoPaymentRequest,
} from '../src/lib/core-bridge.ts';
import { FORK_E2E_SUMMARY } from '../src/data/captures.ts';

describe('@twofold/core browser bridge integration', () => {
  it('refuses all 5 planted targeted leaks in strict spend and deposit roles', () => {
    for (const role of ['spend', 'deposit', 'readonly'] as const) {
      const results = runLiveEgressPolicyProbes(role);
      expect(results).toHaveLength(5);
      for (const res of results) {
        expect(res.refused, `${role}:${res.id} should be refused`).toBe(true);
        expect(res.message.toLowerCase()).toContain('egress refused');
      }
    }
  });

  it('enforces exit IP separation between deposit and spend contexts', () => {
    expect(() => assertContextsDistinct('194.29.186.163', '38.45.82.85')).not.toThrow();
    expect(() => assertContextsDistinct('194.29.186.163', '194.29.186.163')).toThrow(ExitIpCollisionError);
  });

  it('computes exact local ERC-4626/PPRouter yield previews with zero upstream RPC calls', () => {
    const q = computeLocalYieldQuote('0.05', 10n);
    expect(q.upstreamAmountRpcCalls).toBe(0);
    expect(q.allowanceInterceptedLocally).toBe(true);
    expect(q.depositWei).toBe(parseEther('0.05'));
    expect(q.vettingFeeWei).toBeGreaterThan(0n);
    expect(q.sharesOut).toBeGreaterThan(0n);
    expect(q.redeemWorthWei).toBeLessThanOrEqual(q.netUnderlyingWei);
  });

  it('signs, verifies, and rejects tampered EIP-712 payment requests against local Keystore mirror', async () => {
    const signed = await createDemoSignedPaymentRequest({
      amountBnb: '0.01',
      memo: 'Audit invoice #99',
      expiresInMinutes: 30,
    });

    const verified = await verifyDemoPaymentRequest(signed);
    expect(verified.amount).toBe(parseEther('0.01'));
    expect(verified.memo).toBe('Audit invoice #99');
    expect(verified.recipient.toLowerCase()).toBe(signed.recipient.toLowerCase());

    await expect(
      verifyDemoPaymentRequest({ ...signed, memo: 'Audit invoice #99 [TAMPERED]' }),
    ).rejects.toThrow(InvalidPaymentRequestError);
  });

  it('derives fresh ERC-5564 one-time stealth addresses via CSPRNG', () => {
    const recipient = parseStealthMetaUri(DEFAULT_STEALTH_META_URI);
    const a = deriveStealthPaymentTarget(recipient);
    const b = deriveStealthPaymentTarget(recipient);
    expect(a.stealthAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(b.stealthAddress).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(a.stealthAddress.toLowerCase()).not.toBe(b.stealthAddress.toLowerCase());
  });

  it('applies G8 single-label note selection and tracks shape histogram accurately', () => {
    const notes = createDemoActiveNotes();
    const chosen = selectNotesForSpend(notes, NATIVE_ASSET_ADDRESS, parseEther('0.04'));
    expect(chosen).toHaveLength(1);
    const tracker = new ShapeTracker(FORK_E2E_SUMMARY.initialShapes);
    const hist = tracker.histogram();
    expect(hist.totalSpends).toBe(6);
    expect(hist.byShape['1x1']).toBe(4);
    expect(hist.byShape['1x2']).toBe(2);
    expect(hist.singleLabelShare).toBe(1);
  });
});
