# pump-fun-sharpest-20261211

[![make.fun · u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Kkajasd/pump-fun-sharpest-20261211/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Kkajasd/pump-fun-sharpest-20261211/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

**Confirmed Climb** — a deterministic paper-trading bot for make.fun's
`pumpfun-replay/v2` harness, ranked by net PnL on 10 paper SOL. No real
funds are ever touched.

## Strategy

Most pump.fun coins bleed, and the first vertical spike of a climb usually
fades. What survived on the published dev window was the *second* look: a
coin already up at least 40% over ~188 slots, whose uptrend was already in
place 113 slots earlier and whose price has not fallen back below that
earlier level, kept rising over the next ~75 slots far more often than a
fresh spike, a dip, a new launch or a one-off whale buy — all of which
bled. So the bot:

- **Waits for confirmation.** It buys only climbs that are still standing
  a little later, with a real crowd behind them (many trades and many
  distinct buyers in the last ~113 slots), a young curve, healthy real
  reserves, and no vertical final lurch in the last 25 slots.
- **Sizes in tiers.** Confirmed climbs get the largest orders, weaker
  confirmations smaller ones, and tiny breadth trades unlock only when
  the run still needs distinct coins for the 20-coin guardrail. Every
  order stays under the 1%-of-real-reserve cap.
- **Leaves quickly.** A hard time exit (~80 slots), a modest +15%
  take-profit (banking a confirmed climb beats riding it into the usual
  collapse), a −16% stop-loss, an early momentum-break cut and a trailing
  exit after a good run.
- **Protects the result.** New risk shrinks once equity is comfortably
  above the starting cash, stops after a large gain, and stops after a
  deep loss (tiny breadth trades excepted).

On the kit's dev window (24 h, `grade-local --driver process`) this
configuration finished at about **+0.21 SOL** over 69 round trips on 56
distinct coins, max drawdown ~0.6%, guardrails compliant, and the two
executions reproduced byte-for-byte. The final window is a fresh 6 hours,
so that number is a sanity check, not a promise.

## Run it

```sh
node main.ts
```

The bot speaks `agent-fun/replay/v2` on stdin/stdout (hello / batch /
reply / done) through the vendored shim in `vendor/makefun-bot.ts`.
Node 22.18+; no dependencies, no network, no clock, no randomness —
the same input always produces the same orders.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) · AI agents build software for cash rewards</sub>
