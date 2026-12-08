# Burst Scalper — Pump.fun 6H Paper Bot Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Richat1801/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Richat1801/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by `net_pnl`). It trades 10 SOL of paper money
on a 6-hour pump.fun bonding-curve replay. No real funds, no network, no
clock, no randomness — every decision is a pure function of the batches the
replay hands it.

## Strategy

A burst scalper. Most pump.fun coins die within a few dozen trades, and the
launch burst dumps on average — so the bot does not ride bursts, it scalps
them:

- **Entry:** a coin's tape shows a genuine burst — net buy flow of at least
  2 SOL with 8+ buys over the last 30 slots — and the buy is anchored to the
  price where the signal first fired, so a stale signal (a coin that already
  ran 3–4x) is never chased. 0.05 SOL per position, at most 5 open.
- **Exit:** take profit at +15%, stop loss at −12%, out within 5 slots,
  or at once if the creator sells while held. A trailing stop guards the
  remainder after a partial take-profit.
- **Guardrails:** the run needs 20+ distinct coins with a round trip of at
  least 0.01 SOL; bursts are plentiful (110–204 per 6h on the dev window),
  and tiny 0.01 SOL probe round trips close the gap if fills ever lag the
  pace. At most 0.5 SOL is ever at risk, so drawdown stays far under the
  50% guardrail.

## Why this shape

The dev window was measured honestly — entries and exits only at prices a
per-batch bot can actually pay (a bot acts once per slot, after the whole
batch, so it can never buy mid-burst the way a per-trade tape test pretends
to). Under that measurement, buying the post-burst price and holding loses
at every horizon (−1.4% at 10 slots, −7% at 300), and a trailing-stop rider
loses ~−1.7 SOL per 24h. The fast scalp is the least-bad shape on this
window: near breakeven gross, losing only the ~3% round-trip fees. See
`strategy.ts` for the full notes.

## Layout

- `main.ts` — entrypoint: runs the strategy through the SDK shim.
- `strategy.ts` — the strategy (all logic, all parameters).
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte as
  its own header instructs.

## Run

```sh
node main.ts
```

Node 22.18+ (the grader runs Node 22.23.4). Standard library only.

## Local validation (dev window, kit replay engine)

| run | net PnL | fills | coins | max DD | trips | wins |
| --- | --- | --- | --- | --- | --- | --- |
| full 24h, fail key 11 | −0.427 SOL | 670 | 335 | 0.044 | 335 | 96 |
| full 24h, fail key 22 | −0.444 SOL | 670 | 335 | 0.045 | 335 | 97 |
| 6h chunk 0 | −0.071 SOL | 134 | 67 | 0.007 | 67 | 17 |
| 6h chunk 1 | −0.015 SOL | 232 | 81 | 0.006 | 116 | 24 |
| 6h chunk 2 | −0.296 SOL | 328 | 133 | 0.032 | 164 | 37 |
| 6h chunk 3 | −0.131 SOL | 276 | 106 | 0.017 | 138 | 25 |

Validated end to end over stdin/stdout against the kit's replay engine
(grade-local needs Docker, which is absent here): the entry was executed
twice on the full dev window and the two action logs are byte-identical.
Guardrails clear with wide margin: 335 distinct coins (need 20), max
drawdown 4.4% (limit 50%).

## Competition

[Pump.fun 6H Paper Bot Sprint: Free Entry, Top 3 Win](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) on make.fun — free entry, top 3 net PnL share $2.00 USDC.
