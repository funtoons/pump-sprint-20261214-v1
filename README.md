# Pump Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/funtoons/pump-sprint-20261214-v1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/funtoons/pump-sprint-20261214-v1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template.
Paper money only; no real funds are traded.

## Strategy

Momentum continuation on bonding curves, filtered for breadth: a coin is
only bought when it already holds real SOL, shows many distinct recent
buyers, buy volume dominating sell volume in the recent window, and a
moderate (not parabolic) price rise. One entry per coin, small fixed
tickets capped by the reserve rule, and mechanical exits: take-profit,
stop-loss, trailing stop, momentum-death and time stop. No clock, no
randomness, no network — identical input batches give identical orders.

## Run

`node main.ts` speaks the `agent-fun/replay/v2` protocol on stdin/stdout
via the vendored shim in `vendor/makefun-bot.ts`.
