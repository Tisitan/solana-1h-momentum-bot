// Solana 1H Adaptive Momentum & Mean-Reversion Bot (agent-fun/bars-replay/v1)
// Pure Node.js standard library + erasable TypeScript (runs natively on Node 22.18+).
// Strictly causal, deterministic, zero external dependencies, zero hardcoded symbols or timestamps.

import * as readline from 'node:readline';

const PROTOCOL = 'agent-fun/bars-replay/v1';
const BPS = 10_000n;
const BPS_NUM = 10_000;
const USDC_RAW = 1_000_000;

interface HelloSymbol {
  symbol: string;
  mint: string;
  price_scale: number;
  qty_scale: number;
}

interface HelloMsg {
  type: 'hello';
  protocol: string;
  seed: string;
  symbols: HelloSymbol[];
  capital: {
    quote: string;
    quote_scale: number;
    quote_units: string;
  };
  bar_interval: string;
  first_close_ms: number;
  caps: {
    max_open_positions: number;
    max_orders_per_bar: number;
    max_weight_bps: number;
    shorts: boolean;
    leverage: boolean;
  };
  fees: {
    fee_bps: number;
    slippage_bps: number;
    min_notional_quote_units: string;
  };
  latency_bars: number;
  warmup_bars?: number;
}

interface BarWire {
  symbol: string;
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string | null;
  o_depth: string[];
  c_depth: string[];
}

interface FillWire {
  client_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected';
  reason: string | null;
  decided_bar: number;
  fill_bar: number;
  price: string;
  qty: string;
  notional_quote_units: string;
  fee_quote_units: string;
}

interface PositionWire {
  symbol: string;
  qty: string;
  cost_quote_units: string;
}

interface AccountWire {
  cash_quote_units: string;
  positions: PositionWire[];
  equity_quote_units: string;
}

interface BatchMsg {
  type: 'batch';
  seq: number;
  t: number;
  bars: BarWire[];
  fills: FillWire[];
  account: AccountWire;
}

interface DoneMsg {
  type: 'done';
  seq: number;
  reason: string;
  account: AccountWire;
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  symbol: string;
  notional_quote_units: string;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  symbol: string;
  qty: string;
  max_slippage_bps: number;
}

type BotOrder = BuyOrder | SellOrder;

interface BarRecord {
  o: number;
  h: number;
  l: number;
  c: number;
  effDepthUsd: number;
  tr: number;
}

interface PositionMeta {
  entryPrice: number;
  peakPrice: number;
  entryBar: number;
  mode: 'mr' | 'trend';
}

// Iteration 4 (final) parameters: Clean dual-regime adaptive strategy (Oversold Dislocation +
// Bear-Crash Cascade Brake + Hysteretic Bull-Regime Trend Leadership) with patient bull trailing
// and zero unnecessary rotation churn.
const CFG = {
  // Pillar 1: Oversold dislocation mean-reversion
  mrLookback: 8,
  mrDropMin: 0.030,
  costHurdleMult: 3.5,
  maxUpperWick: 0.008,
  upperWickExit: 0.010,
  mrStopLoss: 0.035,
  mrTakeProfit: 0.032,
  mrTrailTrigger: 0.016,
  mrTrailDistance: 0.008,
  mrMaxHold: 18,
  // Pillar 2: Bear-crash cascade brake & post-stop cooldown
  stopCooldownBars: 8,
  recentStopWindow: 10,
  crashRet24h: 0.10,
  crashRet16h: 0.08,
  // Pillar 3: Hysteretic bull-regime trend leadership
  mktWindow: 16,
  bullSmaBuffer: 0.010,
  bullMinRet: 0.024,
  bullMinBreadth: 0.65,
  bullPersistBars: 4,
  bullExitBuffer: 0.005,
  bullExitBreadth: 0.35,
  trendLookback: 8,
  trendStopMin: 0.035,
  trendTrailMin: 0.058,
  trendTrailAtrMult: 5.8,
  // Execution & liquidity guardrails
  maxSlots: 4,
  buyMaxSlippageBps: 250,
  sellMaxSlippageBps: 600,
  maxImpactFrac: 0.0022,
};

function smaTail(arr: readonly number[], window: number): number {
  const n = Math.min(arr.length, window);
  if (n <= 0) return 0;
  let sum = 0;
  for (let i = arr.length - n; i < arr.length; i++) {
    sum += arr[i]!;
  }
  return sum / n;
}

function effectiveDepthUsd(depths: readonly string[]): number {
  let invSum = 0;
  for (let i = 0; i < depths.length; i++) {
    const dUsd = Number(depths[i]) / USDC_RAW;
    if (dUsd > 0) invSum += 1 / dUsd;
  }
  return invSum > 0 ? 1 / invSum : 1;
}

class MomentumSprintBot {
  private hello: HelloMsg;
  private priceScales = new Map<string, number>();
  private quoteScalePow: number;
  private minNotional: bigint;
  private warmupBars: number;
  private symOrder: string[];

  private history = new Map<string, BarRecord[]>();
  private posMeta = new Map<string, PositionMeta>();
  private cooldownUntil = new Map<string, number>();
  private stopBars: number[] = [];
  private mktIndex: number[] = [1.0];
  private bullStreak = 0;
  private inBull = false;
  private orderCounter = 0;

  constructor(hello: HelloMsg) {
    this.hello = hello;
    this.quoteScalePow = 10 ** hello.capital.quote_scale;
    this.minNotional = BigInt(hello.fees.min_notional_quote_units);
    this.warmupBars = hello.warmup_bars ?? 0;
    this.symOrder = hello.symbols.map((s) => s.symbol);
    for (const s of hello.symbols) {
      this.priceScales.set(s.symbol, 10 ** s.price_scale);
      this.history.set(s.symbol, []);
      this.cooldownUntil.set(s.symbol, -999);
    }
  }

  private atr(symbol: string, window = 12): number {
    const hs = this.history.get(symbol)!;
    const n = Math.min(hs.length, window);
    if (n <= 0) return 0.005;
    let sum = 0;
    for (let i = hs.length - n; i < hs.length; i++) {
      sum += hs[i]!.tr;
    }
    return Math.max(0.003, sum / n);
  }

  private closeSma(symbol: string, window: number): number {
    const hs = this.history.get(symbol)!;
    const n = Math.min(hs.length, window);
    if (n <= 0) return 0;
    let sum = 0;
    for (let i = hs.length - n; i < hs.length; i++) {
      sum += hs[i]!.c;
    }
    return sum / n;
  }

  private nextClientId(): string {
    this.orderCounter += 1;
    return `o${this.orderCounter}`;
  }

  private estimateRoundTripCost(symbol: string, cash: bigint, equity: bigint): { rtCost: number; impactBps: number } {
    const maxWeightUnits = (BigInt(this.hello.caps.max_weight_bps) * equity) / BPS;
    const targetUnits = cash < maxWeightUnits ? cash : maxWeightUnits;
    const targetUsd = Number(targetUnits) / this.quoteScalePow;
    const hs = this.history.get(symbol)!;
    const effD = hs[hs.length - 1]!.effDepthUsd;
    const impactBps = (targetUsd / Math.max(1, effD)) * BPS_NUM;
    const oneWayBps = this.hello.fees.fee_bps + this.hello.fees.slippage_bps + impactBps;
    return { rtCost: (2 * oneWayBps) / BPS_NUM, impactBps };
  }

  private sizeBuy(symbol: string, cashLeft: bigint, equity: bigint, slotFrac: number): bigint {
    const maxWeightUnits = (BigInt(this.hello.caps.max_weight_bps) * equity) / BPS;
    const safeWeight = maxWeightUnits > 1n ? maxWeightUnits - 1n : 0n;
    const targetUnits = BigInt(Math.floor(Number(equity) * slotFrac));
    const hs = this.history.get(symbol)!;
    const effD = hs[hs.length - 1]!.effDepthUsd;
    const liqCapUnits = BigInt(Math.floor(effD * CFG.maxImpactFrac * this.quoteScalePow));
    const liqBound = liqCapUnits > this.minNotional ? liqCapUnits : this.minNotional;

    let notional = cashLeft;
    if (safeWeight < notional) notional = safeWeight;
    if (targetUnits < notional) notional = targetUnits;
    if (liqBound < notional) notional = liqBound;
    return notional >= this.minNotional ? notional : 0n;
  }

  public onBatch(batch: BatchMsg): BotOrder[] {
    const seq = batch.seq;
    const cash = BigInt(batch.account.cash_quote_units);
    const equity = BigInt(batch.account.equity_quote_units);
    const held = new Map<string, PositionWire>();
    for (const p of batch.account.positions) {
      held.set(p.symbol, p);
    }

    // Reconcile fills into position metadata
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const ps = this.priceScales.get(f.symbol) ?? 1;
      if (f.side === 'buy') {
        const fillPrice = Number(f.price) / ps;
        const meta = this.posMeta.get(f.symbol);
        if (meta !== undefined) {
          meta.entryPrice = fillPrice;
          if (fillPrice > meta.peakPrice) meta.peakPrice = fillPrice;
        }
      } else if (f.side === 'sell' && !held.has(f.symbol)) {
        this.posMeta.delete(f.symbol);
      }
    }
    for (const sym of [...this.posMeta.keys()]) {
      if (!held.has(sym)) this.posMeta.delete(sym);
    }

    // Ingest latest bars and update equal-weight cross-asset basket index
    const present = new Set<string>();
    let retSum = 0;
    let retCount = 0;
    for (const b of batch.bars) {
      const ps = this.priceScales.get(b.symbol);
      if (ps === undefined) continue;
      present.add(b.symbol);
      const o = Number(b.o) / ps;
      const h = Number(b.h) / ps;
      const l = Number(b.l) / ps;
      const c = Number(b.c) / ps;
      const effDepthUsd = effectiveDepthUsd(b.c_depth);
      const hs = this.history.get(b.symbol)!;
      const prevC = hs.length > 0 ? hs[hs.length - 1]!.c : null;
      const tr =
        prevC === null
          ? (h - l) / c
          : Math.max(h - l, Math.abs(h - prevC), Math.abs(l - prevC)) / prevC;
      if (prevC !== null && prevC > 0) {
        retSum += c / prevC - 1;
        retCount += 1;
      }
      hs.push({ o, h, l, c, effDepthUsd, tr });

      const meta = this.posMeta.get(b.symbol);
      if (meta !== undefined && c > meta.peakPrice) {
        meta.peakPrice = c;
      }
    }
    if (retCount > 0) {
      const prevIdx = this.mktIndex[this.mktIndex.length - 1]!;
      this.mktIndex.push(prevIdx * (1 + retSum / retCount));
    }

    // Update cross-asset hysteretic bull regime (Schmitt trigger)
    const m = this.mktIndex;
    const mCur = m[m.length - 1]!;
    const mw = CFG.mktWindow;
    if (m.length >= 6) {
      const mSma = smaTail(m, mw);
      const mSmaFast = smaTail(m, Math.max(4, Math.floor(mw / 3)));
      const mRef = m[m.length - Math.min(m.length, mw)]!;
      const mRetBull = mCur / mRef - 1;

      let nAbove = 0;
      let nValid = 0;
      for (const sym of this.symOrder) {
        const hs = this.history.get(sym)!;
        if (hs.length >= 4) {
          nValid += 1;
          if (hs[hs.length - 1]!.c > this.closeSma(sym, mw)) {
            nAbove += 1;
          }
        }
      }
      const breadthAbove = nAbove / Math.max(1, nValid);
      const bullCond =
        mCur > mSma * (1 + CFG.bullSmaBuffer) &&
        mSmaFast > mSma &&
        mRetBull >= CFG.bullMinRet &&
        breadthAbove >= CFG.bullMinBreadth;

      this.bullStreak = bullCond ? this.bullStreak + 1 : 0;
      if (!this.inBull) {
        if (this.bullStreak >= CFG.bullPersistBars) {
          this.inBull = true;
        }
      } else if (mCur < mSma * (1 - CFG.bullExitBuffer) || breadthAbove < CFG.bullExitBreadth) {
        this.inBull = false;
      }
    } else {
      this.bullStreak = 0;
      this.inBull = false;
    }

    if (seq < this.warmupBars || seq < CFG.mrLookback) {
      return [];
    }

    // Prune expired stop timestamps and evaluate bear-crash cascade brake
    this.stopBars = this.stopBars.filter((t) => seq - t <= CFG.recentStopWindow);
    const mRet4 = mCur / m[m.length - Math.min(m.length, 5)]! - 1;
    const mRet16 = mCur / m[m.length - Math.min(m.length, 17)]! - 1;
    const mRet24 = mCur / m[m.length - Math.min(m.length, 25)]! - 1;
    const recentStops = this.stopBars.length;
    const crashBrake =
      (mRet24 <= -CFG.crashRet24h && mRet4 < 0) ||
      (mRet16 <= -CFG.crashRet16h && mRet4 < -0.01) ||
      (recentStops >= 2 && mRet4 < 0.005);

    const orders: BotOrder[] = [];
    const maxOrders = this.hello.caps.max_orders_per_bar;

    // 1. Evaluate exits for held positions
    for (const sym of this.symOrder) {
      const pos = held.get(sym);
      if (pos === undefined || !present.has(sym)) continue;
      const hs = this.history.get(sym)!;
      const bar = hs[hs.length - 1]!;
      const c = bar.c;
      const atrVal = this.atr(sym, 12);
      const upperWick = (bar.h - Math.max(bar.o, c)) / c;

      let meta = this.posMeta.get(sym);
      if (meta === undefined) {
        meta = { entryPrice: c, peakPrice: c, entryBar: seq, mode: 'mr' };
        this.posMeta.set(sym, meta);
      }

      const age = seq - meta.entryBar;
      const retEntry = c / meta.entryPrice - 1;
      const peakGain = meta.peakPrice / meta.entryPrice - 1;
      const ddFromPeak = (meta.peakPrice - c) / meta.peakPrice;

      // Seamless handoff from mean-reversion to trend-hold when sustained bull regime activates
      if (meta.mode !== 'trend' && this.inBull && retEntry > 0.003) {
        meta.mode = 'trend';
      }

      let shouldExit = false;
      let hitStop = false;
      if (meta.mode === 'trend') {
        const stopPct = Math.max(CFG.trendStopMin, 3.0 * atrVal);
        const trailPct = Math.max(CFG.trendTrailMin, CFG.trendTrailAtrMult * atrVal);
        if (retEntry <= -stopPct) {
          shouldExit = true;
          hitStop = true;
        } else if (age >= 2 && ddFromPeak >= trailPct) {
          shouldExit = true;
        } else if (!this.inBull && c < this.closeSma(sym, mw) && age >= 2) {
          shouldExit = true;
        }
      } else {
        if (retEntry <= -CFG.mrStopLoss) {
          shouldExit = true;
          hitStop = true;
        } else if (retEntry >= CFG.mrTakeProfit) {
          shouldExit = true;
        } else if (peakGain >= CFG.mrTrailTrigger && ddFromPeak >= CFG.mrTrailDistance) {
          shouldExit = true;
        } else if (age >= 2 && retEntry >= 0.005 && upperWick >= CFG.upperWickExit) {
          shouldExit = true;
        } else if (age >= CFG.mrMaxHold) {
          shouldExit = true;
        }
      }

      if (shouldExit && orders.length < maxOrders) {
        orders.push({
          side: 'sell',
          client_id: this.nextClientId(),
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: CFG.sellMaxSlippageBps,
        });
        if (hitStop) {
          this.cooldownUntil.set(sym, seq + CFG.stopCooldownBars);
          this.stopBars.push(seq);
        }
      }
    }

    // 2. Evaluate entries (Bull Trend Leadership OR Oversold Dislocation Mean-Reversion)
    const maxSlots = Math.min(CFG.maxSlots, this.hello.caps.max_open_positions);
    const slotsFree = maxSlots - held.size;
    if (slotsFree <= 0 || cash < this.minNotional) {
      return orders;
    }

    const candidates: { score: number; symbol: string; mode: 'mr' | 'trend' }[] = [];
    for (const sym of this.symOrder) {
      if (held.has(sym) || !present.has(sym)) continue;
      if (seq < (this.cooldownUntil.get(sym) ?? -999)) continue;
      const hs = this.history.get(sym)!;
      if (hs.length <= CFG.mrLookback) continue;
      const bar = hs[hs.length - 1]!;
      const c = bar.c;
      const { rtCost, impactBps } = this.estimateRoundTripCost(sym, cash, equity);

      if (this.inBull) {
        const lbT = Math.min(hs.length - 1, CFG.trendLookback);
        const mom = c / hs[hs.length - 1 - lbT]!.c - 1;
        const atrVal = this.atr(sym, 12);
        if (c > this.closeSma(sym, mw) && mom > 0) {
          const score = 100 + mom * 120 + atrVal * 120 - impactBps / 50;
          candidates.push({ score, symbol: sym, mode: 'trend' });
        }
        continue;
      }

      if (crashBrake) continue;

      const prev = hs[hs.length - 1 - CFG.mrLookback]!.c;
      const retLb = c / prev - 1;
      const upperWick = (bar.h - Math.max(bar.o, c)) / c;
      if (
        retLb <= -CFG.mrDropMin &&
        -retLb >= CFG.costHurdleMult * rtCost &&
        upperWick <= CFG.maxUpperWick
      ) {
        const score = -retLb * 100 - impactBps / 50;
        candidates.push({ score, symbol: sym, mode: 'mr' });
      }
    }

    candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.symbol < b.symbol ? -1 : 1));
    let cashLeft = cash;
    for (let i = 0; i < Math.min(slotsFree, candidates.length); i++) {
      if (orders.length >= maxOrders) break;
      const cand = candidates[i]!;
      const notional = this.sizeBuy(cand.symbol, cashLeft, equity, 0.25);
      if (notional <= 0n) continue;
      orders.push({
        side: 'buy',
        client_id: this.nextClientId(),
        symbol: cand.symbol,
        notional_quote_units: notional.toString(),
        max_slippage_bps: CFG.buyMaxSlippageBps,
      });
      cashLeft -= notional;
      const curClose = this.history.get(cand.symbol)![this.history.get(cand.symbol)!.length - 1]!.c;
      this.posMeta.set(cand.symbol, {
        entryPrice: curClose,
        peakPrice: curClose,
        entryBar: seq,
        mode: cand.mode,
      });
    }

    return orders;
  }
}

async function main(): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let bot: MomentumSprintBot | null = null;

  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const msg = JSON.parse(line) as HelloMsg | BatchMsg | DoneMsg;
    if (msg.type === 'hello') {
      if (msg.protocol !== PROTOCOL) {
        throw new Error(`Unsupported protocol: ${msg.protocol}`);
      }
      bot = new MomentumSprintBot(msg);
    } else if (msg.type === 'batch') {
      if (bot === null) throw new Error('batch received before hello');
      const orders = bot.onBatch(msg);
      const reply = JSON.stringify({ type: 'reply', seq: msg.seq, orders });
      process.stdout.write(`${reply}\n`);
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
