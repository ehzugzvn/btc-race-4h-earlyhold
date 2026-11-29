[![make.fun](https://make.fun/badge/btc-race-4h-20261129-1500.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![rank](https://make.fun/badge/btc-race-4h-20261129-1500/ehzugzvn/btc-race-4h-earlyhold/rank.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)
[![reward](https://make.fun/badge/btc-race-4h-20261129-1500/ehzugzvn/btc-race-4h-earlyhold/reward.svg)](https://make.fun/bounty/btc-race-4h-20261129-1500)

# EARLY HOLD — BTC scalp race bot

Entry for [BTC scalp race on 1-minute bars](https://make.fun/bounty/btc-race-4h-20261129-1500)
(`btc-race-4h-20261129-1500`), a 4-hour live race on 1-minute cbBTC/USDC bars.

## Strategy

High-beta: buy early and hold.

- **Core entry:** once 60 bars of history exist, if the 60-bar return is
  above −20 bps, buy 100% of cash in ten $100 legs. In a rising window this
  fires near the start, so the bot rides the whole move.
- **Core exit:** a 2.5% trailing stop from the peak sells everything in five
  legs and latches `done` — no re-entry after the brake fires. Otherwise the
  position is held to the end-of-window flatten.
- **Dip scalps (before the core entry):** a 1-bar drop of more than 4 bps
  buys $100; the scalp exits on a +6 bps bounce, +12 bps from entry,
  −20 bps from entry, or after 6 bars held. A 3-bar cooldown follows each
  dip exit.

All decisions use integer math on raw closes (price_scale 5); no clock, no
randomness, no environment reads — two runs on the same bars produce
identical orders. `max_slippage_bps = 200` on every order.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only)
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's bars-replay shim
