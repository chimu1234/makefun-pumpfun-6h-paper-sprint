# Whale Rider — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/chimu1234/makefun-pumpfun-6h-paper-sprint/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/chimu1234/makefun-pumpfun-6h-paper-sprint/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) (free entry, top 10 paid). It trades 10 SOL of paper money on a 6-hour pump.fun bonding-curve replay, scored by net PnL. Paper money only; no real funds traded.

## How it works

Measured on the kit's 24-hour dev window (1,222 coins), almost every simple rule loses: early momentum fades (the 2-slot latency buys the top of the spike), dip-buying mean-reverts down, and holding strong coins bleeds. The one structural edge is **explosive early buying**: a coin that takes ≥ 25 SOL of buys in its first 5 slots migrates (completes) 58% of the time, against 2.9% for coins in general — migration needs ~85 SOL of real reserves and such a coin is already a third of the way there with momentum. Those coins spike +50–100% before they fade, so the bot buys them big and banks the spike instead of holding for a round number.

Two tiers, one shot per coin, at most 5 open positions:

| Tier | Entry (within 5 slots of creation) | Stake | Exit |
| --- | --- | --- | --- |
| **Whale** | cumulative buys ≥ 25 SOL, real SOL ≥ 10, ≥ 5 distinct non-creator buyers | up to 0.50 SOL (1%-of-reserve cap binds first) | +60% take-profit, −3% stop, trailing stop (arms +5%, exits on a −15% pullback from the peak), or 50,000 slots |
| **Mid** | cumulative buys ≥ 12 SOL, real SOL ≥ 5, ≥ 2 distinct non-creator buyers | up to 0.03 SOL | +30% / −3%, same trailing stop, or 20,000 slots |

The mid tier exists so the run clears the 20-coin guardrail even in a quiet 6-hour window; its own edge is near zero and it is kept small on purpose. Every round trip buys at least 0.01 SOL (the guardrail minimum). A coin whose creator sells before entry is skipped, and a position is never re-entered.

The trailing stop is the point: without it the same entries score near zero on the dev window; with it the result is positive across every failed-transaction seed tested.

Two refinements over the first version, both measured on the kit's offline simulator over 8 failed-transaction seeds and confirmed on the official grader: (1) a **−3% stop** instead of −20% — entries buy the top of the spike (the 2-slot latency), so a coin that dips 3% right after entry is fading, not consolidating; cutting it frees the position slot for the next whale. (2) a **≥5 distinct buyers** filter on whale entries — a spike driven by one wallet is usually a single whale, not breadth. Laddered partial exits were tested and rejected: selling half at +25% scores far below the single +60% target, because the profit lives in the +25% → +60% leg.

## Backtest results (dev window, kit's local grader)

Official `grade-local` (process driver), dev window:

- **Net PnL +0.782 SOL** (return +7.8%), 90% interval −0.30 … +1.74 SOL
- 264 fills over **132 coins**, 132 round trips, win rate 23%, max drawdown 4.2%
- Guardrails met: 132 coins hold a round trip of at least 0.01 SOL, drawdown OK
- Fees: 0.189 SOL curve + 0.029 SOL tx; at 2× fees net PnL +0.556 SOL
- Top 3 coins made 55% of the gains, but without them net PnL is still +0.03 SOL (the first version was −0.59 SOL without its top 3)
- L1 regrade reproduced byte for byte (deterministic); identical score from a read-only copy of the code directory

The same strategy in the kit's offline simulator scores mean +1.02 SOL across 8 failed-transaction seeds (worst seed +0.85), always positive, with drawdown under 5% — and +0.48 SOL even excluding the two best round trips.

## Layout

- `main.ts` — entrypoint: the grader runs `node /bot/main.ts`
- `strategy.ts` — the strategy (this is the bot; everything else is the kit's SDK)
- `vendor/makefun-bot.ts` — the kit's `sdk/ts/makefun-bot.ts`, vendored byte for byte
- `tests/strategy.test.ts` — unit tests (`node --test tests/strategy.test.ts`): entries, exits, one-shot rule, determinism
- `.makefun/owner.json` — claim file naming the payout wallet

## Rules of the run

- Deterministic: no clock, no environment, no randomness — every decision is a pure function of the batches the harness sends, so the two graded executions produce byte-identical action logs.
- Writes nothing at runtime: the bot only answers on stdout. It runs unchanged with the code directory mounted read-only (verified: identical PnL from a read-only copy).
- No network at grade time; everything the bot runs is in this repository.
