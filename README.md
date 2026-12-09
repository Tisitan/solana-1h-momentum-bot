# Solana 1H Adaptive Momentum & Risk-Control Bot

[![Solana 1H Momentum Sprint (Dec 06)](https://make.fun/badge/u-bryanphan-solana-1h-momentum-0b8965d7.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7)
[![Rank](https://make.fun/badge/u-bryanphan-solana-1h-momentum-0b8965d7/Tisitan/solana-1h-momentum-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7)
[![Reward](https://make.fun/badge/u-bryanphan-solana-1h-momentum-0b8965d7/Tisitan/solana-1h-momentum-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7)

Entry for [Solana 1H Momentum Sprint (Dec 06)](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7) (`u-bryanphan-solana-1h-momentum-0b8965d7`) on [make.fun](https://make.fun/bounty/u-bryanphan-solana-1h-momentum-0b8965d7).

## Overview

`main.ts` is a zero-dependency, strictly causal, deterministic multi-asset 1H paper-trading bot built exclusively on the Node.js standard library (`node:readline`, erasable TypeScript running natively on Node 22.18+). It speaks the `agent-fun/bars-replay/v1` lockstep line protocol with zero hardcoded asset names, timestamps, or external packages.

## Strategy & Risk Architecture

The strategy combines three orthogonal, low-parameter pillars engineered to generalize across unseen 72-hour market regimes (bear selloffs, choppy sideways consolidations, V-shaped reversals, high-volatility regimes, and sustained bull trends):

1. **Oversold Dislocation Mean-Reversion (Non-Bull / Pullback Alpha)**
   - Identifies sharp 8-hour dislocations exceeding both an absolute move threshold (`3.0%`) and a dynamic round-trip cost hurdle (`3.5x` estimated round-trip fee + slippage + live AMM pool impact from `c_depth`).
   - Filters out buyer-exhaustion traps via an upper-wick rejection cap (`(high - max(open, close)) / close <= 0.8%`), a microstructure feature empirically consistent across disjoint halves of the dev dataset.
   - Manages positions with asymmetric exits: hard stop-loss (`-3.5%`), take-profit (`+3.2%`), profit-lock trailing stop (`+1.6%` trigger / `0.8%` trail), upper-wick exhaustion exit while profitable, and an 18-hour time stop.

2. **Bear-Crash Cascade Brake & Post-Stop Cooldown (Drawdown Protection)**
   - Places any stopped-out symbol on an 8-bar cooldown to eliminate repeated knife-catching in persistent downtrends.
   - Tracks an equal-weight cross-asset basket index and pauses new mean-reversion entries when a sustained market waterfall is detected (24h drop `<= -10%` or 16h drop `<= -8%` with negative 4h drift, or `>= 2` recent portfolio stop-outs while 4h basket return remains weak).

3. **Hysteretic Bull-Regime Trend Leadership (Bull & V-Reversal Capture)**
   - Activates bull mode via a Schmitt trigger requiring 4 consecutive bars of broad cross-asset uptrend (basket `> 1.0%` above 16h SMA, fast SMA above slow SMA, 16h basket return `>= +2.4%`, and `>= 65%` asset breadth above SMA), preventing false triggers on bear-market dead-cat bounces.
   - Stays in bull mode through normal consolidations until trend genuinely breaks (basket `< 0.5%` below SMA or breadth `< 35%`).
   - Seamlessly upgrades profitable mean-reversion positions into trend holds, concentrates up to 4 slots (`25%` max weight each) into top momentum/active-beta leaders, and rides trends with a wide volatility-scaled trailing stop (`max(5.8%, 5.8 * ATR)`).

4. **Liquidity-Aware & Protocol-Safe Execution**
   - Computes live effective constant-product pool depth across hops from `c_depth` and caps order notional so estimated price impact stays within `22 bps`, while strictly respecting `max_weight_bps`, `max_open_positions`, `max_orders_per_bar`, `min_notional_quote_units`, and `warmup_bars`.
   - Uses bounded slippage caps (`250 bps` on entries to avoid chasing adverse opening gaps; `600 bps` on exits to guarantee timely risk-off execution).

## Validation Summary (Official Dev Kit & Out-of-Sample Stress Tests)

| Metric / Stress Test | Result | Benchmark / Target |
| --- | --- | --- |
| **Official Dev Net PnL (136h)** | **+$737.62 (+7.38%)** | Buy-and-Hold: -$869.34 (-8.69%) |
| **Official Dev 2x Fees Net PnL** | **+$657.59 (+6.58%)** | Strongly positive under 2x fees |
| **Official Max Drawdown** | **3.37%** | Cap: <= 25.00% |
| **Official Sharpe (per bar)** | **+0.1245** | Positive risk-adjusted return |
| **Official Trades / Assets** | **30 trades / 6 assets** | Cap: >= 8 trades (100% traded assets profitable) |
| **Official 90% Bootstrap CI** | **[+$309.63, +$1,193.29]** | Strictly > $0 |
| **Disjoint Halves (H1 / H2)** | **+6.67% / +0.76%** | Positive in both halves (even at 2x fees) |
| **Best-Trade Exclusion (`ExTop1`)** | **+$604.78 (+6.05%)** | No single-trade dependence |
| **±20% Simultaneous Parameter Jitter (60 trials)** | **95.0% positive (90.0% at 2x fees)** | Mean +4.04%, Median +4.57%, Worst DD 4.14% |
| **2% Random Missing-Bar Gap Test** | **+6.90% (2x fees: +6.16%)** | DD 3.37%, zero errors |
| **Double-Run Determinism (`grade-local`)** | **PASS (byte-identical action log)** | Runtime ~87 ms |

## Running Locally

```bash
node main.ts
```

To grade against the official competition kit:

```bash
node /path/to/kit/cli/makefun.mjs grade-local --kit /path/to/kit --bot . --driver docker
```

## License

Released under the [MIT License](LICENSE).
