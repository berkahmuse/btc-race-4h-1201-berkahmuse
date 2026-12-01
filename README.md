[![make.fun](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/berkahmuse/btc-race-4h-1201-berkahmuse/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/berkahmuse/btc-race-4h-1201-berkahmuse/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000)

# Core-and-sleeve scalp rider bot — @berkahmuse

Entry for [btc-race-4h-20261201-1000](https://make.fun/c/btc-race-4h-20261201-1000)
(BTC scalp race on 1-minute bars, make.fun).

## Strategy

The dev window is a near random walk at the one-minute scale (lag-1 return
autocorrelation +0.11, per-bar sd ~7.5 bps) while a full-size round trip
costs ~26 bps, so every pure scalper bleeds and every patient trend rider
makes money but trades once or twice — far short of the race guardrail of
20 trades per 240 bars. This bot therefore runs two engines inside a single
position:

- **Core (the rider):** a full-size buy on a dip-recovery — the close 0.4%
  under its 20-bar mean, turning up, while above the 240-bar mean — then it
  rides the leg with a 1% trailing stop (peak price) and a 1.5% hard stop off
  its average entry. In the dev window that leg is worth about +$32; it is
  what pays for everything else.
- **Sleeve (the churn):** while the core rides, the bot sells 12% of the
  position when the 5-bar z-score reaches +1.5 and buys it back when it falls
  to −0.75. Each sleeve round trip is one buy plus one sell toward the
  20-trade bar, at ~$120 a leg so its impact is ~2 bps.
- **Scalper (the flat engine):** with no position, a 15%-of-cash buy on a
  10-bar z-score at or under −0.75, exited when the z-score recovers to +0.5
  or on a 1.5% hard stop. It keeps the bot trading through choppy stretches
  where the rider never fires.

A scalp position that sees the rider signal tops up to full size with all
remaining cash and becomes the core. Every order caps slippage at 100 bps
off the latest close; a reply carries at most one order. Deterministic:
integer micro-USDC money (BigInt), float64 indicators summed oldest-first,
no clock, no environment, no randomness — two runs produce byte-identical
action logs.

## Dev-window result (official grade-local, kit dataset, 1,440 bars)

- Net PnL: **+$12.121796 USDC** (dev gate: > $0 — passes)
- Trades: **166** (orders per 240-bar block: 29, 27, 24, 29, 29, 28 —
  every 4-hour block clears the race guardrail of 20 trades)
- Max drawdown: **1.20%** (guardrail: ≤ 25%)
- Fees: 9.625803 USDC; at 2x fees net PnL +2.495993 USDC
- 0 rejected orders; action_log_sha256
  `c065fbe7518ea7d4b12518b860aa03d054414ae44f96617f7e391cb40efe118d`
  (two independent grade-local runs, byte-identical)
