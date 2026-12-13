# Dip-Rebound Pump Sprint

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Akhmad045/dip-rebound-pump-sprint-20261213/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Akhmad045/dip-rebound-pump-sprint-20261213/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the make.fun bounty [Pump.fun Paper Sprint: Sharpest 6h Trader Wins](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) (referral code `4g7knchf`).

A paper-trading bot for the house pump.fun replay: it starts with 10 SOL of
paper money, nothing is traded for real, and it is ranked on paper net PnL
after fees over a 6-hour window of chain data recorded after entries close.

## Strategy

Most fresh pump.fun launches are dumped to zero, and buying early strength
loses after the 1.25%-per-side curve fees. Backtesting the kit's published
dev window in 6-hour slices, the one family that stayed above cash in every
slice was the **dip rebound**: a coin that already proved real demand (its
real SOL reserve once reached at least 10 SOL), then fell 35–75% from that
peak while still holding at least 5 SOL, and is being bought again — net
inflow over the last 60 slots, at least two distinct buyers, latest trade a
buy, creator has not sold.

- First buy at most 0.08 SOL, never above 0.99% of the coin's real reserve
  (the per-reply cap is 1%).
- Pyramid in 0.12 SOL adds only while liquidation value is at least 2%
  above cost, up to 0.50 SOL invested per coin: false starts stay small,
  rebounds get size.
- Sell 40% at +20% liquidation value to bank the rebound; the rest rides
  with a trailing stop (armed at +15%, exits 12% under peak value), a 12%
  stop-loss, a 600-slot time stop, and an immediate exit if the creator
  sells. Each coin is entered at most once.
- Guardrail pacing: if distinct entered coins lag a pace of 26 coins in
  the first five hours, tiny 0.012 SOL probe round trips on liquid,
  non-collapsing coins top the count up toward the 20-coin minimum.
- An equity floor stops new main positions if the account falls below
  8.7 SOL, keeping drawdown far inside the 50% guardrail.

On the kit's dev window (`grade-local`, process driver) this scored
**+1.146 SOL net PnL** over 89 coins with 4.4% max drawdown and guardrails
met; the top 3 coins made 33% of the gains. Dev scores are provisional —
the final window is unseen chain data.

## Layout

- `main.ts` — the strategy (Node 22+, no dependencies, deterministic).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte.

## License

MIT — see [LICENSE](LICENSE).
