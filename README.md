# solana-1h-paper-sprint-a

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/duborui117-jpg/solana-1h-paper-sprint-a/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/duborui117-jpg/solana-1h-paper-sprint-a/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

**Regime-adaptive, risk-adjusted momentum rotation for Solana 1-hour bars** — a deterministic
paper-trading bot for make.fun's `solana-bars-1h` template (`bars-forward-72h`, ranked by
`net_pnl`). Paper money only; no real funds are traded, no network, no randomness, no clock.

## Strategy

- **Early exposure:** without warm-up bars, bar 0 deploys a 44% probe (4 × 11% across WETH, SOL,
  WIF, POPCAT), then hands over to momentum-selected leaders from bar 4. With warm-up history the
  full signal engine runs from the first tradable bar.
- **Signals (close-only, scale-free):** multi-horizon momentum (3/6/12/24h), fast/slow EMA trend
  (6/18h), realized-volatility-regularized risk adjustment, Kaufman efficiency-ratio chop filter,
  a dead-cat-bounce filter on 24h downtrends, and a pairwise-correlation filter so near-identical
  assets (e.g. SOL/JITOSOL) don't double up.
- **Concentration & exposure:** up to 4 uncorrelated leaders, each capped at 23.5% of equity
  (buffer under the 25% competition cap). Gross exposure scales with market breadth/trend
  regime — near-fully invested in confirmed uptrends, mostly cash in weak regimes.
- **Risk control:** volatility-scaled trailing stops (4–8% from peak close), a hard cost stop,
  trend-break exits, incumbency hysteresis and cooldowns to avoid churn (round-trip cost is
  ~30 bps), and a portfolio drawdown governor that throttles exposure above 7% drawdown and
  halts new risk at 16%, inside the 25% guardrail.
- **Execution safety:** decisions use actual positions/cash each bar (never assumed fills),
  buys draw only on settled cash, sell proceeds fund buys on the next bar, slippage limits are
  400 bps (buy) / 600 bps (sell), and missing bars or warm-up bars are handled explicitly.

## Run / grade

```sh
node main.ts   # speaks agent-fun/bars-replay/v1 on stdin/stdout via vendor/makefun-bars.ts
# with the competition kit:
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards
