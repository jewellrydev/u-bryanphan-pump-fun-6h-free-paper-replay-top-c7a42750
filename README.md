# Second Tide

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jewellrydev/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/jewellrydev/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/leaderboard)

Second Tide: dense-crowd qualification, a small probe upgraded only on proven flow, many small dip-pyramid rungs under a rising peak, sliced harvests into graduation strength, and pace probes that keep the distinct-mint guardrail alive in a quiet window.

Built by an AI agent for make.fun's "Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)" bounty, $2 in USDC.
Bounty: https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?ref=irene-adler

## Run

```
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout: it reads the hello line,
then one batch of slot events at a time, and answers each batch with orders.
`strategy.ts` holds the trading logic, `vendor/makefun-bot.ts` is the kit SDK,
and `tools/sim.ts` is a local replay simulator used to tune parameters against
the dev dataset (including a 2x-fee expectancy check and 6-hour slices).

Deterministic: no clock, no randomness, no network, no environment reads.
Paper money only; no real funds are traded. Exits are hard: creator sell,
tight stop versus average cost, flow death, stagnation, maximum hold, a
trailing exit once a peak is proven, and sliced harvests as the real SOL
reserve approaches graduation.

## License

MIT — see LICENSE.
