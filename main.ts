// Strategy: Regime-Adaptive Risk-Adjusted Momentum & Trend Rotation (solana-bars-1h)
//
// Core thesis for an unseen 72-hour Solana 1H window (long-only, 10k USDC, 25% max weight/symbol,
// 10 bps fee + 5 bps slippage + constant-product impact, 1-bar latency, >=8 trades, <=25% max DD):
//
// 1. Early exposure without blind over-commitment:
//    Buy-and-hold is ~99% invested from bar 0. Sitting in cash for 12-24 bars lags irredeemably
//    in an early bull breakout, while going 100% into high-beta memes on bar 0 risks heavy loss
//    in an opening selloff.
//    - If warm-up bars provide >= 4 closes before trading opens, the full momentum/trend engine
//      runs immediately on the first tradable bar.
//    - Without warm-up, bar 0 deploys a balanced 12% initial probe (4 x 3%) across two liquid
//      majors and two higher-beta assets (WETH, SOL, WIF, POPCAT), then cleanly transitions to
//      momentum-selected leaders at bar 4 (without giving the bar-0 probe an incumbency bonus).
//
// 2. Scale-free close-only signals with Efficiency Ratio chop filter & regularized vol scaling:
//    All signals use dimensionless ratios (immune to per-symbol price_scale differences):
//    - Multi-horizon momentum blending 3h (15%), 6h (30%), 12h (32%), and 24h (23%) returns as
//      history becomes available.
//    - Fast EMA (6h) and Slow EMA (18h) trend filter seeded from each symbol's first close.
//    - Realized hourly volatility: RMS of 1h returns over up to 18 bars.
//    - Regularized volatility scaling: dividing by (vol + VOL_REG) with VOL_REG = 180 bps/hr
//      filters out noisy chop while allowing genuine high-beta Solana leaders to outrank slow majors.
//    - Kaufman Efficiency Ratio (ER = |net move| / sum(|bar moves|) over up to 12 bars) gates
//      out sideways whipsaw chop (ER < 0.28) on fresh entries.
//    - Macro dead-cat filter: when 24h history is available and r24 <= -2%, fresh entry requires
//      confirmed 12h reversal strength (r12 > +1.5% and EMA_fast > EMA_slow), filtering brief bear
//      bounces while still capturing true V-bottom recoveries.
//    - Dynamic pairwise return correlation filter (corr > 0.92) avoids doubling up on near-identical
//      assets (such as SOL and JITOSOL) when uncorrelated uptrending leaders are available.
//
// 3. Concentration, Schmitt-trigger regime exposure, and drawdown control:
//    - Holds up to 4 uncorrelated leaders, each capped at 23.5% of equity (150 bps buffer under
//      the 25% cap for bar k -> k+1 open drift), allowing up to 94% exposure in confirmed uptrends.
//    - Strict separation between entry regime (requires positive avg momentum & trend confirmation)
//      and exit regime (exits only on genuine bearish collapse, stops, or confirmed trend breaks),
//      eliminating boundary-oscillation whipsaw when a market pauses briefly.
//    - Portfolio drawdown governor linearly throttles gross exposure above 7% DD and halts new risk
//      at 16% DD, keeping drawdown safely inside the 25% competition guardrail.
//
// 4. Low-churn exits, proportional hysteresis, cooldown, and two-phase cash safety:
//    - Volatility-scaled trailing stops (4.0%-8.0% from peak close), a 5.5% hard cost stop, and
//      volatility-buffered trend-break exits protect capital without shaking out on normal dips.
//    - Proportional incumbency hysteresis (score * 1.40 + 0.35) prevents ping-ponging among rising
//      bull-market winners (avoiding ~30 bps fee + 1-bar cash drag per rotation) while still
//      rotating out laggards when a much stronger leader emerges.
//    - Two-phase cash safety: buys draw strictly from settled state.cash (with 0.5% reserve); when
//      a rebalance emits sells and cash is short, new buys wait one bar for proceeds to settle
//      rather than splitting into tiny stub orders. Slippage limits: 400 bps buy, 600 bps sell.
//
// Determinism: pure IEEE-754 arithmetic (+, -, *, /, Math.sqrt), universe-order tie-breaks, zero
// clock/random/env/network access.

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type BuyInput,
  type OrderInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

// ---------------------------------------------------------------------------
// Strategy Parameters (chosen for cross-regime robustness, not single-window fit)
// ---------------------------------------------------------------------------

/** Fast and slow EMA spans (in 1h bars) for trend direction and chop filtering. */
const EMA_FAST_SPAN = 6;
const EMA_SLOW_SPAN = 18;

/** Realized volatility lookback (1h returns) and regularization constants. */
const VOL_WINDOW = 18;
const VOL_FLOOR = 0.004; // 40 bps/hr floor
const VOL_REG = 0.025; // regularized vol scaling: damps noise while letting high-beta leaders win

/** Kaufman Efficiency Ratio lookback and minimum directional efficiency for entries. */
const ER_WINDOW = 12;
const MIN_BUY_ER = 0.22; // filters sideways chop in mixed/weak regimes

/** Pairwise return correlation threshold to avoid holding near-duplicate assets (e.g., SOL/JITOSOL). */
const MAX_PAIR_CORR = 0.92;

/** First tradable bar for full momentum engine when starting without warm-up. */
const FIRST_MOMENTUM_BAR = 4;
/** Periodic rebalance cadence in bars. */
const REBAL_EVERY = 8;

/** Portfolio concentration and safety buffers. */
const MAX_HOLDINGS = 4; // 4 x 23.5% = 94% max gross exposure
const MAX_SYM_WEIGHT_BPS = 2350; // 150 bps buffer under 2500 bps max_weight_bps
const CASH_KEEP_BPS = 50; // retain 0.5% of settled cash as rounding buffer

/** Initial bar-0 probe when no warm-up history is supplied (2 majors + 2 liquid alts). */
const PROBE_PREFERENCE = ['WETH', 'SOL', 'WIF', 'POPCAT'] as const;
const PROBE_SLOTS = 4;
const PROBE_WEIGHT_EACH = 0.03; // 4 x 3% = 12% initial exposure for first 4 bars (lead-tuned: 44% probe lost ~1pp in dev downtrend)

/** Entry, hysteresis, hold, and deadband thresholds. */
const MIN_BUY_MOM_FLOOR = 0.015; // >= 150 bps minimum blended momentum (lead-tuned stricter entry)
const MIN_BUY_MOM_VOL_MULT = 0.70; // volatility-scaled entry hurdle
const MIN_BUY_SCORE = 0.45; // minimum composite score for fresh entry
const KEEP_SCORE_MULT = 1.22; // proportional hysteresis: avoids noise churn without locking in laggards
const KEEP_SCORE_ADD = 0.22; // additive hysteresis floor
const MIN_HOLD_ROTATE = 6; // minimum bars held before pure relative-rank rotation out
const MIN_HOLD_TREND_EXIT = 4; // minimum bars held before trend-break exit
const EXIT_COOLDOWN_BARS = 5; // cooldown after full exit before re-entering same symbol
const TOPUP_DEADBAND = 0.05; // ignore add-ons smaller than 5% of equity
const MIN_NEW_BUY_WEIGHT = 0.04; // minimum normal new position size (4% of equity)

/** Stop-loss parameters. */
const TRAIL_VOL_MULT = 4.8; // trailing stop = clamp(4.8 * vol, 4.0%, 8.0%)
const TRAIL_MIN_PCT = 0.040;
const TRAIL_MAX_PCT = 0.080;
const HARD_COST_STOP_PCT = 0.040; // -4.0% hard stop from entry cost (accounts for 1-bar fill latency)
const FAILED_BREAKOUT_LOSS_PCT = 0.022; // fast cut if entry breaks below both EMAs down >2.2%

/** Portfolio drawdown governor (guards well inside the 25% competition max drawdown). */
const DD_THROTTLE_START = 0.07; // linearly scale down exposure above 7% DD
const DD_HALT_LEVEL = 0.16; // halt new risk at 16% DD

/** Slippage guards (bps from latest close; dev max close-to-open gap is ~130 bps). */
const BUY_SLIPPAGE_BPS = 400;
const SELL_SLIPPAGE_BPS = 600;

/** Competition minimum executed trades guardrail. */
const MIN_TRADES_TARGET = 8;

// ---------------------------------------------------------------------------
// Internal Types & Strategy State
// ---------------------------------------------------------------------------

interface SymbolSeries {
  closes: number[];
  emaFast: number | null;
  emaSlow: number | null;
  lastSeq: number;
}

interface PositionMeta {
  entrySeq: number;
  peakClose: number;
  entryCost: bigint;
  isProbe: boolean;
  isTactical: boolean;
}

interface SymbolSignal {
  symbol: string;
  close: number;
  r1: number | null;
  r3: number | null;
  r6: number | null;
  r12: number | null;
  r24: number | null;
  mom: number;
  vol: number;
  er: number;
  emaFast: number;
  emaSlow: number;
  emaGap: number;
  riskAdjMom: number;
  score: number;
  inUptrend: boolean;
  freshBar: boolean;
}

interface MarketRegime {
  targetGross: number;
  maxSlots: number;
  isBearCollapse: boolean;
  isBroadBull: boolean;
  confirmedBullCount: number;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function abs(x: number): number {
  return x < 0 ? -x : x;
}

function createStrategy() {
  const seriesMap = new Map<string, SymbolSeries>();
  const posMeta = new Map<string, PositionMeta>();
  const lastExitSeq = new Map<string, number>();
  const pendingProbeSymbols = new Set<string>();
  const pendingTacticalSymbols = new Set<string>();
  let filledTrades = 0;
  let peakEquity = 0n;
  let probeSent = false;
  let pendingDeploy = false;

  function ensureSeries(symbol: string): SymbolSeries {
    let s = seriesMap.get(symbol);
    if (s === undefined) {
      s = { closes: [], emaFast: null, emaSlow: null, lastSeq: -1 };
      seriesMap.set(symbol, s);
    }
    return s;
  }

  function updateSeries(bar: Bar, seq: number): void {
    const s = ensureSeries(bar.symbol);
    const c = Number(bar.c);
    if (!(c > 0)) return;
    s.closes.push(c);
    s.lastSeq = seq;
    if (s.emaFast === null || s.emaSlow === null) {
      s.emaFast = c;
      s.emaSlow = c;
    } else {
      const aFast = 2 / (EMA_FAST_SPAN + 1);
      const aSlow = 2 / (EMA_SLOW_SPAN + 1);
      s.emaFast = s.emaFast + aFast * (c - s.emaFast);
      s.emaSlow = s.emaSlow + aSlow * (c - s.emaSlow);
    }
  }

  function returnCorrelation(symA: string, symB: string): number {
    const a = seriesMap.get(symA)?.closes;
    const b = seriesMap.get(symB)?.closes;
    if (a === undefined || b === undefined) return 0;
    const m = Math.min(a.length, b.length) - 1;
    const len = Math.min(m, VOL_WINDOW);
    if (len < 5) return 0;
    const aOff = a.length - 1 - len;
    const bOff = b.length - 1 - len;
    let sumA = 0;
    let sumB = 0;
    const ra: number[] = [];
    const rb: number[] = [];
    for (let i = 0; i < len; i++) {
      const x = (a[aOff + i + 1]! - a[aOff + i]!) / a[aOff + i]!;
      const y = (b[bOff + i + 1]! - b[bOff + i]!) / b[bOff + i]!;
      ra.push(x);
      rb.push(y);
      sumA += x;
      sumB += y;
    }
    const meanA = sumA / len;
    const meanB = sumB / len;
    let cov = 0;
    let varA = 0;
    let varB = 0;
    for (let i = 0; i < len; i++) {
      const dx = ra[i]! - meanA;
      const dy = rb[i]! - meanB;
      cov += dx * dy;
      varA += dx * dx;
      varB += dy * dy;
    }
    const denom = Math.sqrt(varA * varB);
    return denom > 1e-12 ? cov / denom : 0;
  }

  function reconcilePositions(state: BarsState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        filledTrades++;
        if (f.side === 'sell' && !state.positions.has(f.symbol)) {
          lastExitSeq.set(f.symbol, batch.seq);
        }
      }
    }

    for (const sym of [...posMeta.keys()]) {
      if (!state.positions.has(sym)) posMeta.delete(sym);
    }

    for (const [sym, pos] of state.positions) {
      const closeBig = state.close(sym);
      const c = closeBig !== null ? Number(closeBig) : 0;
      const existing = posMeta.get(sym);
      if (existing === undefined) {
        posMeta.set(sym, {
          entrySeq: batch.seq,
          peakClose: c,
          entryCost: pos.cost,
          isProbe: pendingProbeSymbols.has(sym),
          isTactical: pendingTacticalSymbols.has(sym),
        });
      } else {
        if (c > existing.peakClose) existing.peakClose = c;
        if (pos.cost > existing.entryCost) existing.entryCost = pos.cost;
      }
    }
    pendingProbeSymbols.clear();
    pendingTacticalSymbols.clear();
  }

  function computeSignals(state: BarsState, seq: number): Map<string, SymbolSignal> {
    const prelim: {
      symbol: string;
      close: number;
      r1: number | null;
      r3: number | null;
      r6: number | null;
      r12: number | null;
      r24: number | null;
      mom: number;
      vol: number;
      er: number;
      emaFast: number;
      emaSlow: number;
      emaGap: number;
      freshBar: boolean;
    }[] = [];

    for (const { symbol } of state.hello.symbols) {
      const s = seriesMap.get(symbol);
      if (s === undefined || s.closes.length < 4 || s.emaFast === null || s.emaSlow === null) continue;
      const cs = s.closes;
      const n = cs.length;
      const c = cs[n - 1]!;
      const r1 = n >= 2 ? (c - cs[n - 2]!) / cs[n - 2]! : null;
      const r3 = n >= 4 ? (c - cs[n - 4]!) / cs[n - 4]! : null;
      const r6 = n >= 7 ? (c - cs[n - 7]!) / cs[n - 7]! : null;
      const r12 = n >= 13 ? (c - cs[n - 13]!) / cs[n - 13]! : null;
      const r24 = n >= 25 ? (c - cs[n - 25]!) / cs[n - 25]! : null;

      let momSum = 0;
      let wSum = 0;
      if (r3 !== null) {
        momSum += 0.15 * r3;
        wSum += 0.15;
      }
      if (r6 !== null) {
        momSum += 0.30 * r6;
        wSum += 0.30;
      }
      if (r12 !== null) {
        momSum += 0.32 * r12;
        wSum += 0.32;
      }
      if (r24 !== null) {
        momSum += 0.23 * r24;
        wSum += 0.23;
      }
      if (wSum === 0) continue;
      const mom = momSum / wSum;

      // Realized hourly volatility: RMS of 1-bar returns over up to VOL_WINDOW bars.
      const volStart = Math.max(1, n - VOL_WINDOW);
      let sqSum = 0;
      let cnt = 0;
      for (let i = volStart; i < n; i++) {
        const prev = cs[i - 1]!;
        if (prev > 0) {
          const ret = (cs[i]! - prev) / prev;
          sqSum += ret * ret;
          cnt++;
        }
      }
      const vol = cnt > 0 ? Math.max(VOL_FLOOR, Math.sqrt(sqSum / cnt)) : VOL_FLOOR;

      // Kaufman Efficiency Ratio over up to ER_WINDOW bars (1.0 = straight trend, ~0 = chop).
      const erLen = Math.min(n - 1, ER_WINDOW);
      const erStart = n - 1 - erLen;
      let pathLen = 0;
      for (let i = erStart + 1; i < n; i++) {
        pathLen += abs(cs[i]! - cs[i - 1]!);
      }
      const netMove = abs(c - cs[erStart]!);
      const er = pathLen > 0 ? netMove / pathLen : 0;

      const emaGap = (c - s.emaSlow) / s.emaSlow;

      prelim.push({
        symbol,
        close: c,
        r1,
        r3,
        r6,
        r12,
        r24,
        mom,
        vol,
        er,
        emaFast: s.emaFast,
        emaSlow: s.emaSlow,
        emaGap,
        freshBar: s.lastSeq === seq,
      });
    }

    const out = new Map<string, SymbolSignal>();
    if (prelim.length === 0) return out;

    const meanMom = prelim.reduce((acc, p) => acc + p.mom, 0) / prelim.length;

    for (const p of prelim) {
      const denom = p.vol + VOL_REG;
      const riskAdjMom = p.mom / denom;
      const trendScore = p.emaGap / denom;
      const relScore = (p.mom - meanMom) / denom;
      let score = 0.55 * riskAdjMom + 0.20 * trendScore + 0.25 * relScore;

      // Penalize extreme single-bar parabolic spikes (> 4.5x hourly vol).
      if (p.r1 !== null && p.r1 > 4.5 * p.vol) {
        score -= 0.25 * (p.r1 / p.vol - 4.5);
      }

      const momHurdle = Math.max(MIN_BUY_MOM_FLOOR, MIN_BUY_MOM_VOL_MULT * p.vol);
      const efficiencyOk = p.er >= MIN_BUY_ER || p.mom > 1.8 * p.vol;
      // Require 12h positive confirmation once available (filters 5h sine-wave chop & bear bounces).
      const mediumOk = p.r12 === null || p.r12 > 0.003;
      const macroOk =
        p.r24 === null ||
        p.r24 > -0.02 ||
        (p.r12 !== null && p.r12 > 0.015 && p.emaFast > p.emaSlow);

      const inUptrend =
        p.close > p.emaSlow &&
        p.mom > momHurdle &&
        p.emaFast >= p.emaSlow * 0.998 &&
        efficiencyOk &&
        mediumOk &&
        macroOk;

      out.set(p.symbol, {
        symbol: p.symbol,
        close: p.close,
        r1: p.r1,
        r3: p.r3,
        r6: p.r6,
        r12: p.r12,
        r24: p.r24,
        mom: p.mom,
        vol: p.vol,
        er: p.er,
        emaFast: p.emaFast,
        emaSlow: p.emaSlow,
        emaGap: p.emaGap,
        riskAdjMom,
        score,
        inUptrend,
        freshBar: p.freshBar,
      });
    }
    return out;
  }

  function computeRegime(
    signals: Map<string, SymbolSignal>,
    drawdown: number,
    maxSymWeight: number,
  ): MarketRegime {
    if (signals.size === 0) {
      return { targetGross: 0, maxSlots: 0, isBearCollapse: false, isBroadBull: false, confirmedBullCount: 0 };
    }
    let trendUp = 0;
    let fastAboveSlow = 0;
    let uptrendCount = 0;
    let confirmedBullCount = 0;
    let momSum = 0;
    let hasStandout = false;

    for (const sig of signals.values()) {
      if (sig.close > sig.emaSlow && sig.mom > 0) trendUp++;
      if (sig.emaFast > sig.emaSlow) fastAboveSlow++;
      if (sig.inUptrend) {
        uptrendCount++;
        if (sig.emaFast > sig.emaSlow) confirmedBullCount++;
      }
      momSum += sig.mom;
      if (sig.inUptrend && sig.mom > 0.018 && sig.er >= 0.34 && sig.close > sig.emaFast) {
        hasStandout = true;
      }
    }

    const n = signals.size;
    const breadth = 0.50 * (trendUp / n) + 0.25 * (fastAboveSlow / n) + 0.25 * (uptrendCount / n);
    const avgMom = momSum / n;

    // Bear collapse trigger (Schmitt-trigger exit threshold: genuinely bearish, NOT a mild pause).
    const isBearCollapse =
      drawdown >= DD_HALT_LEVEL ||
      (avgMom < -0.003 && trendUp / n <= 0.20);
    const isBroadBull = breadth >= 0.58 && avgMom > 0.003;

    // Entry gross exposure & slot count: full 4-slot conviction in constructive/bull markets.
    let perSlotW: number;
    let maxSlots: number;
    if ((confirmedBullCount >= 3 || breadth >= 0.52) && avgMom > 0.002) {
      perSlotW = maxSymWeight; // 4 x 23.5% = 94% in strong/broad uptrends
      maxSlots = MAX_HOLDINGS;
    } else if (uptrendCount >= 2 && avgMom > 0) {
      perSlotW = maxSymWeight; // full conviction in qualifying leaders (captures dispersed rallies)
      maxSlots = Math.min(MAX_HOLDINGS, uptrendCount);
    } else if (breadth >= 0.28 && uptrendCount >= 1 && avgMom > 0) {
      perSlotW = maxSymWeight * 0.85;
      maxSlots = Math.min(2, uptrendCount);
    } else if (hasStandout) {
      perSlotW = maxSymWeight * 0.75;
      maxSlots = 1;
    } else {
      perSlotW = 0;
      maxSlots = 0;
    }

    const baseGross = Math.min(MAX_HOLDINGS * maxSymWeight, maxSlots * perSlotW);

    let ddMult = 1.0;
    if (drawdown >= DD_HALT_LEVEL) {
      ddMult = 0.0;
    } else if (drawdown > DD_THROTTLE_START) {
      ddMult = 1.0 - ((drawdown - DD_THROTTLE_START) / (DD_HALT_LEVEL - DD_THROTTLE_START)) * 0.75;
    }

    const targetGross = baseGross * ddMult;
    return {
      targetGross: targetGross <= 0.01 ? 0 : targetGross,
      maxSlots: targetGross <= 0.01 ? 0 : maxSlots,
      isBearCollapse,
      isBroadBull,
      confirmedBullCount,
    };
  }

  function initialProbeOrders(state: BarsState): BuyInput[] {
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const pricedSet = new Set(
      state.hello.symbols.map((s) => s.symbol).filter((sym) => state.close(sym) !== null),
    );
    if (pricedSet.size === 0) return [];

    const chosen: string[] = [];
    for (const sym of PROBE_PREFERENCE) {
      if (pricedSet.has(sym) && chosen.length < PROBE_SLOTS) chosen.push(sym);
    }
    for (const { symbol } of state.hello.symbols) {
      if (pricedSet.has(symbol) && !chosen.includes(symbol) && chosen.length < PROBE_SLOTS) {
        chosen.push(symbol);
      }
    }

    const maxSlots = Math.min(chosen.length, caps.max_open_positions, caps.max_orders_per_bar);
    const targets = chosen.slice(0, maxSlots);
    if (targets.length === 0) return [];

    const maxSymBps = Math.min(MAX_SYM_WEIGHT_BPS, Math.max(100, caps.max_weight_bps - 150));
    const perSlotBps = Math.min(Math.floor(PROBE_WEIGHT_EACH * 10_000), maxSymBps);
    const desiredEach = (state.equity * BigInt(perSlotBps)) / BPS;
    let spendable = (state.cash * (BPS - BigInt(CASH_KEEP_BPS))) / BPS;

    const buys: BuyInput[] = [];
    for (const symbol of targets) {
      const slice = desiredEach < spendable ? desiredEach : spendable;
      if (slice < minNotional) break;
      buys.push({
        side: 'buy',
        symbol,
        notional_quote_units: slice,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pendingProbeSymbols.add(symbol);
      spendable -= slice;
    }
    return buys;
  }

  function allocateWeights(
    selected: { symbol: string; score: number }[],
    targetGross: number,
    maxWeight: number,
  ): Map<string, number> {
    const weights = new Map<string, number>();
    if (selected.length === 0 || targetGross <= 0) return weights;

    const totalCap = Math.min(targetGross, selected.length * maxWeight);
    const raw = selected.map((x) => ({
      symbol: x.symbol,
      w: 1.0 + 0.45 * clamp(x.score, 0, 3.0),
    }));

    const fixed = new Set<string>();
    let remainingBudget = totalCap;
    for (let iter = 0; iter < selected.length + 1; iter++) {
      let freeRawSum = 0;
      for (const r of raw) {
        if (!fixed.has(r.symbol)) freeRawSum += r.w;
      }
      if (freeRawSum <= 0 || remainingBudget <= 1e-9) break;
      let cappedAny = false;
      for (const r of raw) {
        if (fixed.has(r.symbol)) continue;
        const prop = (r.w / freeRawSum) * remainingBudget;
        if (prop > maxWeight) {
          weights.set(r.symbol, maxWeight);
          fixed.add(r.symbol);
          remainingBudget -= maxWeight;
          cappedAny = true;
        }
      }
      if (!cappedAny) {
        for (const r of raw) {
          if (!fixed.has(r.symbol)) {
            weights.set(r.symbol, (r.w / freeRawSum) * remainingBudget);
          }
        }
        break;
      }
    }
    return weights;
  }

  return {
    onHello(state: BarsState): void {
      peakEquity = state.equity;
    },

    onBatch(state: BarsState, batch: Batch): OrderInput[] {
      for (const bar of batch.bars) updateSeries(bar, batch.seq);
      reconcilePositions(state, batch);

      if (state.warmingUp) return [];

      if (state.equity > peakEquity) peakEquity = state.equity;
      const drawdown =
        peakEquity > 0n ? Number(peakEquity - state.equity) / Number(peakEquity) : 0;

      const tradableBar = batch.seq - state.warmupBars;
      const { caps, fees } = state.hello;
      const minNotional = BigInt(fees.min_notional_quote_units);
      const maxSymBps = Math.min(MAX_SYM_WEIGHT_BPS, Math.max(100, caps.max_weight_bps - 150));
      const maxSymWeight = maxSymBps / 10_000;

      const signals = computeSignals(state, batch.seq);
      const haveWarmHistory = signals.size >= Math.min(4, state.hello.symbols.length);

      // 1. Early exposure when starting without warm-up history.
      if (!haveWarmHistory) {
        if (!probeSent) {
          const probe = initialProbeOrders(state);
          if (probe.length > 0) {
            probeSent = true;
            return probe;
          }
        }
        const earlySells: SellInput[] = [];
        for (const [sym, pos] of state.positions) {
          const meta = posMeta.get(sym);
          if (meta === undefined || state.close(sym) === null) continue;
          const val = state.value(sym, pos.qty);
          if (meta.entryCost > 0n && Number(val) < Number(meta.entryCost) * (1 - HARD_COST_STOP_PCT)) {
            earlySells.push({
              side: 'sell',
              symbol: sym,
              qty: pos.qty,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
          }
        }
        return earlySells.slice(0, caps.max_orders_per_bar);
      }

      // 2. Market regime evaluation (separate entry thresholds vs bear-collapse exit threshold).
      const regime = computeRegime(signals, drawdown, maxSymWeight);
      const { targetGross, maxSlots, isBearCollapse, isBroadBull, confirmedBullCount } = regime;

      let investedUnits = 0n;
      for (const [sym, pos] of state.positions) {
        investedUnits += state.value(sym, pos.qty);
      }
      const currentInvested = state.equity > 0n ? Number(investedUnits) / Number(state.equity) : 0;

      // 3. Urgent Exits (checked every bar).
      const mustSell = new Set<string>();
      for (const [sym, pos] of state.positions) {
        const meta = posMeta.get(sym);
        const sig = signals.get(sym);
        const closeBig = state.close(sym);
        if (meta === undefined || closeBig === null) continue;

        const c = Number(closeBig);
        const val = state.value(sym, pos.qty);
        const barsHeld = batch.seq - meta.entrySeq;

        // (a) Hard cost stop
        if (meta.entryCost > 0n && Number(val) <= Number(meta.entryCost) * (1 - HARD_COST_STOP_PCT)) {
          mustSell.add(sym);
          continue;
        }

        // (b) Tactical probe exit (min-trades safety net only)
        if (meta.isTactical && (barsHeld >= 3 || (sig !== undefined && c <= meta.peakClose * 0.982))) {
          mustSell.add(sym);
          continue;
        }

        if (sig === undefined) continue;

        // (c) Volatility-scaled trailing stop from peak close since entry
        const trailPct = clamp(TRAIL_VOL_MULT * sig.vol, TRAIL_MIN_PCT, TRAIL_MAX_PCT);
        if (meta.peakClose > 0 && c <= meta.peakClose * (1 - trailPct)) {
          mustSell.add(sym);
          continue;
        }

        // (d) Sharp single-bar crash or failed breakout below both EMAs while underwater
        if (sig.r1 !== null && sig.r1 < -2.6 * sig.vol && sig.close < sig.emaSlow && sig.mom < -0.003) {
          mustSell.add(sym);
          continue;
        }
        if (
          meta.entryCost > 0n &&
          Number(val) <= Number(meta.entryCost) * (1 - FAILED_BREAKOUT_LOSS_PCT) &&
          sig.close < sig.emaSlow &&
          sig.close < sig.emaFast &&
          (sig.r6 ?? sig.mom) < -0.004
        ) {
          mustSell.add(sym);
          continue;
        }

        // (e) Confirmed volatility-buffered trend break (after MIN_HOLD_TREND_EXIT bars)
        if (barsHeld >= MIN_HOLD_TREND_EXIT) {
          const breakLevel = sig.emaSlow * (1 - 0.80 * sig.vol);
          if (sig.close < breakLevel && sig.mom < -0.003) {
            mustSell.add(sym);
            continue;
          }
        }

        // (f) Genuine market-wide bear collapse or drawdown halt (never fires on a mild pause)
        if (
          isBearCollapse &&
          (drawdown >= DD_HALT_LEVEL || !sig.inUptrend || sig.mom < 0.015)
        ) {
          mustSell.add(sym);
          continue;
        }
      }

      // 4. Rebalance / Deployment scheduling.
      const isInitialTransition = state.warmupBars === 0 && tradableBar === FIRST_MOMENTUM_BAR;
      const isWarmupFirstBar = state.warmupBars > 0 && tradableBar === 0;
      const isPeriodicRebal =
        tradableBar >= FIRST_MOMENTUM_BAR &&
        (tradableBar - FIRST_MOMENTUM_BAR) % REBAL_EVERY === 0;

      // Fast off-cycle entry when shifting from mostly cash into a broad EMA-confirmed bull.
      const isRegimeFlipEntry =
        currentInvested < 0.25 && targetGross >= 0.70 && confirmedBullCount >= 3;

      const doRebalance =
        isInitialTransition ||
        isWarmupFirstBar ||
        isPeriodicRebal ||
        pendingDeploy ||
        isRegimeFlipEntry;

      if (pendingDeploy) pendingDeploy = false;

      const sells: SellInput[] = [];
      const soldSet = new Set<string>();
      const buys: BuyInput[] = [];

      // Emit urgent exits first.
      for (const { symbol } of state.hello.symbols) {
        if (!mustSell.has(symbol)) continue;
        const pos = state.positions.get(symbol);
        if (pos === undefined || pos.qty <= 0n) continue;
        sells.push({
          side: 'sell',
          symbol,
          qty: pos.qty,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        soldSet.add(symbol);
      }

      if (doRebalance) {
        const candidates: { symbol: string; adjScore: number; rawScore: number }[] = [];
        for (const { symbol } of state.hello.symbols) {
          if (soldSet.has(symbol)) continue;
          const sig = signals.get(symbol);
          if (sig === undefined) continue;
          const isHeld = state.positions.has(symbol);
          const meta = posMeta.get(symbol);
          const isPlaceholderProbe = meta?.isProbe === true;

          if (isHeld && !isInitialTransition && !isPlaceholderProbe) {
            const healthyKeep = sig.close > sig.emaSlow * (1 - 0.5 * sig.vol) && sig.mom > -0.002;
            if (healthyKeep) {
              const adj =
                sig.score > 0
                  ? sig.score * KEEP_SCORE_MULT + KEEP_SCORE_ADD
                  : sig.score + KEEP_SCORE_ADD;
              candidates.push({ symbol, adjScore: adj, rawScore: sig.score });
            }
          } else {
            const exitBar = lastExitSeq.get(symbol);
            const inCooldown =
              !isHeld && exitBar !== undefined && batch.seq - exitBar < EXIT_COOLDOWN_BARS;
            // In a confirmed broad bull, allow any positive-trend leader to fill all 4 slots
            // (so volatile bull leaders aren't left out due to a brief Efficiency Ratio dip).
            const broadBullEligible =
              isBroadBull && sig.close > sig.emaSlow && sig.mom > 0.003 && sig.score > 0.15;
            if (
              !inCooldown &&
              sig.freshBar &&
              ((sig.inUptrend && sig.score >= MIN_BUY_SCORE) || broadBullEligible)
            ) {
              candidates.push({ symbol, adjScore: sig.score, rawScore: sig.score });
            }
          }
        }

        // Stable descending sort by adjScore (universe order breaks ties deterministically).
        candidates.sort((a, b) => (b.adjScore > a.adjScore ? 1 : b.adjScore < a.adjScore ? -1 : 0));

        // Respect existing healthy holdings even if new-entry targetGross temporarily pauses (Schmitt trigger).
        const heldHealthyCount = candidates.filter((c) => {
          const m = posMeta.get(c.symbol);
          return state.positions.has(c.symbol) && !isInitialTransition && m?.isProbe !== true;
        }).length;
        const effectiveSlots = Math.min(
          MAX_HOLDINGS,
          caps.max_open_positions,
          Math.max(maxSlots, isBearCollapse ? 0 : heldHealthyCount),
        );

        // Select top uncorrelated leaders first, then backfill correlated names only if slots remain.
        const selected: { symbol: string; adjScore: number; rawScore: number }[] = [];
        const deferred: { symbol: string; adjScore: number; rawScore: number }[] = [];
        for (const cand of candidates) {
          if (selected.length >= effectiveSlots) break;
          let tooCorrelated = false;
          for (const picked of selected) {
            if (returnCorrelation(cand.symbol, picked.symbol) > MAX_PAIR_CORR) {
              tooCorrelated = true;
              break;
            }
          }
          if (tooCorrelated) deferred.push(cand);
          else selected.push(cand);
        }
        for (const cand of deferred) {
          if (selected.length >= effectiveSlots) break;
          selected.push(cand);
        }

        const selectedSet = new Set(selected.map((x) => x.symbol));

        // Promote any bar-0 probe that earned selection on merit to a normal holding.
        for (const item of selected) {
          const meta = posMeta.get(item.symbol);
          if (meta !== undefined && meta.isProbe) meta.isProbe = false;
        }

        // Rotate out unselected holdings (protecting healthy momentum holdings under MIN_HOLD_ROTATE).
        for (const [sym, pos] of state.positions) {
          if (soldSet.has(sym) || selectedSet.has(sym)) continue;
          const meta = posMeta.get(sym);
          const sig = signals.get(sym);
          const barsHeld = meta !== undefined ? batch.seq - meta.entrySeq : MIN_HOLD_ROTATE;
          const canProtect =
            !isInitialTransition &&
            !isBearCollapse &&
            meta?.isProbe !== true &&
            barsHeld < MIN_HOLD_ROTATE &&
            sig !== undefined &&
            sig.close > sig.emaSlow;
          if (canProtect) {
            selectedSet.add(sym);
            selected.push({ symbol: sym, adjScore: sig.score + KEEP_SCORE_ADD, rawScore: sig.score });
          } else if (pos.qty > 0n) {
            sells.push({
              side: 'sell',
              symbol: sym,
              qty: pos.qty,
              max_slippage_bps: SELL_SLIPPAGE_BPS,
            });
            soldSet.add(sym);
          }
        }

        const targetWeights = allocateWeights(
          selected.map((x) => ({ symbol: x.symbol, score: x.rawScore })),
          targetGross,
          maxSymWeight,
        );

        let spendableCash = (state.cash * (BPS - BigInt(CASH_KEEP_BPS))) / BPS;
        let openSlotsRoom = caps.max_open_positions - state.positions.size;
        const maxOrdersForBuys = Math.max(0, caps.max_orders_per_bar - sells.length);
        let unfundedNeed = false;

        for (const item of selected) {
          if (buys.length >= maxOrdersForBuys) break;
          const sym = item.symbol;
          if (soldSet.has(sym)) continue;
          if (state.close(sym) === null) continue;

          const targetW = targetWeights.get(sym) ?? 0;
          if (targetW <= 0) continue;

          const held = state.positions.get(sym);
          const isNew = held === undefined;
          if (isNew && openSlotsRoom <= 0) continue;

          const curVal = held !== undefined ? state.value(sym, held.qty) : 0n;
          const targetUnits = BigInt(Math.floor(Number(state.equity) * targetW));
          const maxCapUnits = (state.equity * BigInt(maxSymBps)) / BPS;
          const capRoom = maxCapUnits > curVal ? maxCapUnits - curVal : 0n;
          let need = targetUnits > curVal ? targetUnits - curVal : 0n;
          if (need > capRoom) need = capRoom;

          const minOrderWeight = isNew ? MIN_NEW_BUY_WEIGHT : TOPUP_DEADBAND;
          const minDesired = BigInt(Math.floor(Number(state.equity) * minOrderWeight));
          if (need < minDesired || need < minNotional) continue;

          if (need > spendableCash) {
            unfundedNeed = true;
            if (sells.length > 0 && spendableCash * 10n < need * 6n) continue;
            need = spendableCash;
          }
          if (need < minNotional) continue;

          buys.push({
            side: 'buy',
            symbol: sym,
            notional_quote_units: need,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          });
          spendableCash -= need;
          if (isNew) openSlotsRoom--;
        }

        if (sells.length > 0 && (unfundedNeed || targetGross > currentInvested - 0.05)) {
          pendingDeploy = true;
        }
      } else if (sells.length > 0 && targetGross > 0.25) {
        pendingDeploy = true;
      }

      // 5. Min-Trades Guardrail Safety Net (ensures >= 8 executed trades even in extreme 1-way regimes).
      const tradesNeeded = MIN_TRADES_TARGET - filledTrades;
      if (
        tradesNeeded > 0 &&
        tradableBar >= 34 &&
        sells.length === 0 &&
        buys.length === 0 &&
        tradableBar % 5 === 0
      ) {
        if (state.positions.size > 0) {
          let bestSym: string | null = null;
          let bestVal = 0n;
          for (const [sym, pos] of state.positions) {
            const v = state.value(sym, pos.qty);
            if (v > bestVal) {
              bestVal = v;
              bestSym = sym;
            }
          }
          if (bestSym !== null) {
            const pos = state.positions.get(bestSym)!;
            const trimQty = (pos.qty * 12n) / 100n;
            const trimVal = state.value(bestSym, trimQty);
            if (trimQty > 0n && trimVal >= minNotional * 2n) {
              sells.push({
                side: 'sell',
                symbol: bestSym,
                qty: trimQty,
                max_slippage_bps: SELL_SLIPPAGE_BPS,
              });
            }
          }
        } else if (drawdown < DD_HALT_LEVEL) {
          let bestSig: SymbolSignal | null = null;
          for (const sig of signals.values()) {
            if (!sig.freshBar) continue;
            if ((sig.r3 ?? 0) > 0.0005 && (bestSig === null || sig.score > bestSig.score)) {
              bestSig = sig;
            }
          }
          if (bestSig !== null) {
            const probeUnits = (state.equity * 500n) / BPS;
            const spendable = (state.cash * (BPS - BigInt(CASH_KEEP_BPS))) / BPS;
            const notional = probeUnits < spendable ? probeUnits : spendable;
            if (notional >= minNotional) {
              buys.push({
                side: 'buy',
                symbol: bestSig.symbol,
                notional_quote_units: notional,
                max_slippage_bps: BUY_SLIPPAGE_BPS,
              });
              pendingTacticalSymbols.add(bestSig.symbol);
            }
          }
        }
      }

      return [...sells, ...buys].slice(0, caps.max_orders_per_bar);
    },
  };
}

await runBars(createStrategy());
