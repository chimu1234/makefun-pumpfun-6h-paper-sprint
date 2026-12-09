# Whale Rider — Pump.fun 6H Paper Sprint (TP 1.31 build)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/chimu1234/makefun-pumpfun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/chimu1234/makefun-pumpfun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) (free entry, top 10 paid). It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, scored by net PnL. Paper money only; no real funds traded.

## How it works

Measured on the kit's 24-hour dev window (1,222 coins), almost every simple rule loses: early momentum fades (the 2-slot latency buys the top of the spike), dip-buying mean-reverts down, and holding strong coins bleeds. The one structural edge is **explosive early buying**: a coin that takes ≥ 25 SOL of buys in its first 5 slots migrates (completes) 58% of the time, against 2.9% for coins in general — migration needs ~85 SOL of real reserves and such a coin is already a third of the way there with momentum. From the price at the entry fill, those coins run a median +46% before they fade (75% clear +20%, 21% double), while the price at completion is on median exactly the entry price — so the money is in the spike, not in holding to migration.

v2 pyramids into that spike instead of taking one shot at it:

| Tier | Entry (within 5 slots of creation) | Size | Exit |
| --- | --- | --- | --- |
| **Whale** | cumulative buys ≥ 25 SOL, real SOL ≥ 10, ≥ 5 distinct non-creator buyers | first buy at the 1%-of-reserve cap (~0.25–0.30 SOL), then 0.2 SOL adds while the position is up ≥ 10%, price ≥ last buy, net flow ≥ 0 — up to 2 SOL/coin, 6 SOL deployed | +131% take-profit, −3% stop, trailing stop (arms +5%, exits on a −30% pullback from the peak), profit-floor lock (once +50%, never exit below +25%), or 2,000 slots |
| **Mid** | cumulative buys ≥ 12 SOL, real SOL ≥ 5, ≥ 2 distinct non-creator buyers | 0.03 SOL, one shot (adds tested and rejected) | +30% / −3%, same trailing stop and floor, or 20,000 slots |

The mid tier exists so the run clears the 20-coin guardrail even in a quiet 6-hour window; its own edge is small. Every round trip buys at least 0.01 SOL (the guardrail minimum). A coin whose creator sells before entry is skipped, and a position is never re-entered.

Three things the data forced, all measured on the kit's offline simulator over 8 failed-transaction seeds and confirmed on the official grader:

1. **The −3% stop is load-bearing in both directions.** Entries buy the top of the spike (the 2-slot latency), so a coin that dips 3% right after entry is fading, not consolidating. −2% collapses the score (mean +0.18) and −5% halves it (+1.86); −3% sits just above the per-slot noise floor.
2. **Adds only work on proven runners.** Adding into every uptick (no gate) scores +1.00; gating adds on the position being up ≥ 10% scores +4.54. The gate is what keeps the pyramid from chasing spike tops: a position that never runs +10% never gets a second SOL.
3. **The first buy must be big.** A 0.05 SOL first buy with adds scores +1.00; buying the 1% cap (~0.30 SOL) first scores +4.54. The spike's first slots are where the money is — delaying entry by even 1 slot halves the score, and 2 slots kills it.

Tested and rejected (all measured on the official grader unless noted): holding to completion (+0.25, drawdown 45%), bigger stakes of 3–5 SOL/coin, pyramiding the mid tier, laddered partial exits, tight trailing stops (5–10%), fade exits, the house momentum pilot's mature-coin entry (it scores −9.39 SOL on this window on its own), wider stops (−10%/−20%), and take-profit +135% (+1.568 SOL, drawdown 28.5% — a knife edge; see below).

## Backtest results (dev window, kit's local grader)

Official `grade-local` (process driver), dev window, commit `8456ad6` (TP 1.31):

- **Net PnL +6.193 SOL** (return +61.9%), 90% interval −1.54 … +14.87 SOL
- 315 fills over **132 coins**, 132 round trips, win rate 20.5%, max drawdown 13.0%
- Guardrails met: 132 coins hold a round trip of at least 0.01 SOL, drawdown OK (limit 50%)
- Fees: 0.510 SOL curve + 0.034 SOL tx; at 2× fees net PnL +5.586 SOL
- Top 3 coins made 87% of the gains; without them net PnL is −1.64 SOL (the score is concentrated — see the stress test below)
- L1 regrade reproduced byte for byte (deterministic); identical score from a read-only copy of the code directory

v2 for comparison: +3.911 SOL grade-local (TP +100%, no max hold). v3 changes: TP +100% → +128%, max hold 50,000 → 2,000 slots. This entry runs TP +131%: +6.193 SOL grade-local, a tie with v3's +6.192 within a single fill. The take-profit curve is a knife edge — TP 1.28 and 1.30 score identically (+6.192), TP 1.32 scores +6.011, TP 1.33 collapses to +1.756 (drawdown 28.1%) and TP 1.35 to +1.568, because one winner's peak sits just above +130% and it dumps right after; 1.28 was picked over 1.30 for headroom from that cliff. A first v3 candidate (TP +135% with a +2% add step) scored +6.991 on the kit's offline simulator but only +2.110 on the official grader — the simulator is not a reliable screen for take-profit changes, so every number above was confirmed on `grade-local`, not the simulator.

The same strategy in the kit's offline simulator scores mean +6.733 SOL across 8 failed-transaction seeds (worst seed +6.354) — the simulator roughly tracks the official grader for this variant, unlike the +135% candidate.

## Layout

- `main.ts` — entrypoint: the grader runs `node /bot/main.ts`
- `strategy.ts` — the strategy (this is the bot; everything else is the kit's SDK)
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte
- `tests/strategy.test.ts` — unit tests (`node --test tests/strategy.test.ts`): entries, exits, one-shot rule, determinism, pyramid adds, profit-floor lock
- `.makefun/owner.json` — claim file naming the payout wallet

## Rules of the run

- Deterministic: no clock, no environment, no randomness — every decision is a pure function of the batches the harness sends, so the two graded executions produce byte-identical action logs.
- Writes nothing at runtime: the bot only answers on stdout. It runs unchanged with the code directory mounted read-only (verified: identical PnL from a read-only copy).
- No network at grade time; everything the bot runs is in this repository.
