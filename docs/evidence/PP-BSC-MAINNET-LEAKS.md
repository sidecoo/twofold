# Privacy Pools v2 on BSC mainnet: what a chain analyst and the relayer operator can learn

Measured 2026-12-18 from public data only, read-only. Window: first deployment (block 119,401,450, Keystore) to block 140,038,642 (snapshot head). Events span 2026-09-02 22:24Z to 2026-12-18 06:47Z (106 days). Dataset snapshot ID: `2026-12-18_bsc-privacypools-v2`. All numbers below are reproducible from public BSC mainnet logs of the 6 0xbow Privacy Pools v2 contracts across blocks 119,401,450–140,038,642.

Completeness check: for all 5 assets, sum(deposits) - sum(withdrawn) - sum(ragequit) from decoded events equals the PoolVault on-chain balance at the snapshot head to the wei (`derived/balance_check.json`). The pool is small: 0.963 BNB, 25 USDT, 7,068.6 ppUSDT, 39.2 FDUSD, 9.97 U.

Data source note: chainsrc HyperSync tokens were all revoked (HTTP 403) today, so logs and transactions come from the SQD finalized stream (to block 140,033,453) plus RPC for the 5k-block tail (0 logs). Total 3,093 logs of the 6 contracts, 973 top-level txs.

## 1. Counts (exact method: decode events by topic0 from the six contracts)

| Item | Count | Per asset |
|---|---|---|
| Deposits (Entrypoint.Deposited joined to PoolVault.Deposited in the same tx; 0 unpaired) | 219 | BNB 111, ppUSDT 94, FDUSD 11, USDT 2, U 1 |
| Withdrawals (PoolVault.Transacted with withdrawnValue > 0) | 291 | BNB 159, ppUSDT 122, FDUSD 8, USDT 1, U 1 |
| In-pool transfers (Transacted with withdrawnValue = 0) | 0 | none observed |
| Ragequits (PoolVault.Ragequit) | 54 | BNB 47, ppUSDT 4, FDUSD 3 |
| Swaps / reshields (RelaySwaps.Executed; each is one Transacted whose tx.to is RelaySwaps) | 56 | input USDT 28, BNB 24, FDUSD 4 (28 also emit Unwrapped, the ppUSDT yield-token unwrap) |
| Keystore registrations (Keystore.AuthPolicySet) | 152 (152 distinct accounts) | 12 sent to the Relay contract, 140 other |
| Viewing keys set (Keystore.ViewingKeySet) | 113 | |
| ASP root updates (ASPRegistry.ASPRootUpdated) | 159 | |
| ASPRegistry.LabelRegistered | 173 | 172 deposits carry one; 47 deposits (all direct Entrypoint calls) have none |

Transact shape: 191 of 291 withdrawals are 1 input / 1 output note; 87 spend 1-2 notes and create 2 (partial withdrawal with change); the other 13 have other shapes (up to 3 outputs, up to 5 inputs). Whether single outputs are zero-value dummies is not visible.

## 2. Who submits (tx.from) and what the relayer sees

Method: for each Transacted, tx.to and tx.from from the emitting tx. "0xbow signer" = 0x9e2f1B234953F46c6091636290e9035618EA3C07.

| Route (tx.to) | Withdrawals | tx.from = 0xbow signer |
|---|---|---|
| PrivacyPoolRelay | 88 (30.2%) | 88 |
| RelaySwaps (swap/reshield) | 56 (19.2%) | 56 |
| PoolVault directly (processor = tx.from) | 59 (20.3%) | 58 |
| Other unverified contract(s) (0x9929Ad2E... x87, 0x5936aEfB... x1) | 88 (30.2%) | 86 |
| Total | 291 | 288 (99.0%) |

- 288 of 291 withdrawals/swaps were sent by the single 0xbow relayer signer, whichever contract was called. Only 3 (1.0%) were sent by another EOA. Anyone who operates that signer's request endpoint sees the requesting IP for these (per ETHBEAT's description). Not measurable here: how many of the 58 direct-to-vault and 86 router calls by that signer were relayed requests (as opposed to its own operations). The 88 PrivacyPoolRelay calls are unambiguously relayer-submitted; the signer is the fee recipient in 24 of them.
- The signer also sent the transactions of 19 of 219 deposits (reshield flows); 99 deposits (45%) have depositor = tx.from; the Entrypoint event always exposes depositor address and amount.
- Self-submitted (tx.from other than the signer): 3 transactions, 3 distinct addresses (0x0967755a..., 0x43e281a7..., 0x98addcc7...). One-hop check (top-level native transfers + USDT/FDUSD/U/ppUSDT Transfer logs, whole range to block 140,039,578): all 3 are themselves depositors (zero-hop: the withdrawing EOA is the same EOA that deposited; for 0x43e281a7 an identical 0.02 BNB deposit sat 20 minutes before), so one-hop links to other depositors add nothing (0 of 3 funded by or sent to another depositor address).
- Extra, not asked: PrivacyPoolRelay recipients. Of 88 relayed withdrawals, 25 (28%) pay an address that also deposited (as tx.from of a deposit); 16 of the 72 distinct recipients are depositor addresses. 7 of the other 56 recipients were funded by, or later sent funds to, a depositor address (one-hop, same data limits). So 23 of 72 recipients (32%) are tied to a depositor address by zero or one hop. Exchange hot wallets were not filtered, so some one-hop links may be false positives.
- Relay fee (PayoutRouting.feeAmount, proof-bound) as a share of gross: min 0.10%, median 0.75%, max 72% over the 88 relayed withdrawals. On-chain the only constraint is feeAmount <= Entrypoint.assets(asset).maxRelayFee (0 = no cap).

## 3. Amount and timing linkability (upper bound on naive linkability)

Heuristic. For each withdrawal W (asset a, time t): candidate deposits = deposits of asset a before W (block, logIndex order) whose value equals W's gross amount (withdrawnValue = recipient amount + relay fee, so no fee formula is needed), or, when the tx holds exactly one Relayed event, the recipient net amount. W is "linkable" if exactly one candidate exists. Variant B: candidates restricted to deposits within 24 h before W. Deposit value is the net-of-vetting-fee value. Not modelled: partial withdrawals, combining several notes, spent deposits (a matched deposit is not removed after use). Uniqueness does not prove the true source, so this is a ceiling on exact-amount linkage, not a measure of all linkability (it ignores timing-only and multi-note inference).

| | Withdrawals | 0 candidates | exactly 1 | 2+ |
|---|---|---|---|---|
| Any gap | 291 | 255 | 21 (7.2%) | 15 |
| Gap < 24 h | 291 | 263 | 27 (9.3%) | 1 |
| Gross-only variant (no net matching): any gap / < 24 h | 291 | | 20 (6.9%) / 18 (6.2%) | |

By route (exactly-1, any gap / < 24 h): RelaySwaps 19 of 56 / 17 of 56; PrivacyPoolRelay 1 of 88 / 10 of 88; direct-to-vault 0 of 59 / 0; other contract 1 of 88 / 0. Swaps and relayed withdrawals with round amounts are far more matchable than the rest. Deposits with unique amounts: BNB 34 of 111 (44 distinct values, median 0.03), every ppUSDT/FDUSD/USDT/U deposit has a unique amount. Per-withdrawal detail: `derived/withdrawal_candidate_links.csv`.

## 4. Approval timing (deposit to first later ASPRootUpdated)

Method: first ASPRootUpdated after the deposit by (block, logIndex); delay = timestamp difference. This is the delay to the next root, not proof that the ASP included the deposit.

| Deposits | n | median | p10 | p90 | max | within 10 min / 1 h / 24 h |
|---|---|---|---|---|---|---|
| All | 219 | 568 s (9.5 min) | 116 s | 44,911 s (12.5 h) | 15.2 days | 57% / 61% / 96% |
| With LabelRegistered in the same tx | 172 | 542 s | 96 s | 42,931 s | 15.2 days | 73% / 77% / 95% |

Root updates themselves: 159; interval median 18,250 s (5.1 h), p10 429 s, p90 107,033 s.
"Only new label in its update": derivable only approximately. On-chain proxy: of the 143 root updates that are the first root after at least one deposit, 121 (55% of all deposits) were the only deposit between two consecutive root updates (batch sizes: 1 x121, 2 x17, 3 x3, 6 x1, 10+ x1). Verifying against the association sets was not possible: the sets served via the on-chain IPFS CIDs (155 of 159 retrievable) grow by exactly 10 leaves per update (final size 1,550, versus 219 deposits in total), none of the 53 labels revealed by ragequits appears in any set, and a deposit's label is encrypted in LabelRegistered, so deposits cannot be mapped to leaves. What the 10-leaf growth means (padding, other sources) is not determined here.
Side observation (correlation, not proven causal): 47 deposits (all direct Entrypoint calls) emitted no LabelRegistered; 40 of those were later ragequit (85%), versus 13 of 172 deposits with a label (7.6%).

## 5. Anonymity set over time (approximate)

Not exactly derivable: nullifiers are unlinkable to deposits and change/dummy outputs are indistinguishable. Reported per asset: deposits made by that date, deposits followed by a root update ("approved" in the sense of section 4), "live notes" by tree accounting = deposits + notes created by withdrawals - notes spent by withdrawals - ragequits (upper bound, may include zero-value outputs), and exact net pool value. Dates are 00:00 UTC.

| Date | BNB deposits / live notes | ppUSDT deposits / live notes | FDUSD | USDT | U |
|---|---|---|---|---|---|
| 2026-10-01 | 8 / 8 (net 0.196 BNB) | 5 / 6 (31.96) | 2 / 1 | 2 / 2 | 0 |
| 2026-10-15 | 24 / 38 (0.220) | 28 / 31 (42.4) | 10 / 8 | 2 / 2 | 0 |
| 2026-11-01 | 38 / 54 (0.254) | 31 / 33 (110.5) | 11 / 10 | 2 / 2 | 1 / 2 |
| 2026-11-15 | 87 / 63 (0.950) | 39 / 40 (4,776.8) | 11 / 10 | 2 / 2 | 1 / 2 |
| 2026-12-01 | 96 / 71 (1.000) | 68 / 71 (3,068.4) | 11 / 10 | 2 / 2 | 1 / 2 |
| 2026-12-18 | 111 / 97 (0.963) | 94 / 96 (7,068.6) | 11 / 10 | 2 / 2 | 1 / 2 |

All deposits already followed by a root at every date shown except 1 BNB deposit on 2026-09-15. Live-note counts exceed what is truly unspent where outputs are dummies; they are the best on-chain-only ceiling. Full table (including pending deposits and spent-note counts): `derived/metrics.json` key `5_anonymity`.

## 6. Ragequits

54 ragequits (BNB 47, ppUSDT 4, FDUSD 3). Each event publishes ragequitter, asset, value, commitment, nullifierHash and label. The commitment equals a PoolVault.Deposited.outputCommitment for 53 of 54 (the 54th equals an output of an earlier withdrawal, i.e. a change note); in all 53 the ragequit value equals the matched deposit value, and in 50 of 53 the ragequitter equals the deposit's depositor or tx.from. So a ragequit names its originating deposit directly by commitment join, and by label only in the sense that the label is published; the Deposited event itself does not carry the label.

## Limits

- Chain data is complete for the six contracts (balance check passes), but only top-level transactions and those contracts' logs were collected; internal transfers and non-pool contracts' logs are absent, which understates one-hop links.
- tx.from does not equal the human or the IP; the relayer-IP claim rests on ETHBEAT's description of the 0xbow service, not on chain data.
- The unverified contracts 0x9929Ad2E... and 0x5936aEfB... were not identified; their role is inferred only from being processors and deposit routers.
- Section 3 ignores partial/multi-note spends and does not remove consumed deposits; section 5 is an upper-bound proxy; section 4's batch size is a proxy because the off-chain association sets could not be tied to deposits.
- The one-hop depositor set is 119 EOAs (tx.from of deposit txs, minus the 0xbow signer); exchange hot wallets were not removed.
- Data covers one deployment over 106 days at very low volume (219 deposits); rates will shift with volume.
