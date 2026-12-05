// BTC Ledger bot: "Trend rider with drawdown guard".
//
// Trades ETH, SOL and RAY against BTC on 15-minute candles. The score is the
// final BTC times (1 - worst drawdown), so the bot only rides real multi-hour
// trends, exits on breakdowns, and never lets a drawdown run.
//
// Idea, per asset (all prices converted with Number() from the pBTC strings):
//   - Trend: fast MA (8 closes = 2h) above slow MA (24 closes = 6h), AND the
//     fast MA itself rising at least 1% over the last 6h. The slope filter is
//     what keeps the bot out of flat chop, where every trend system bleeds
//     fees; the fast MA reacts a day-part sooner than the slow one, so the
//     bot still catches a rally while it runs.
//   - Enter long on a Donchian breakout: the close above the highest close
//     of the last 24 closes, with the trend and slope filters green.
//   - Exit everything on a trend break (close 3% under the slow MA, or under
//     the 48-close low), on a 4% stop below the fill price, on an 8%
//     take-profit above the fill price, or on a 3.5% pullback from the
//     position's best close (trailing stop).
//   - Risk: at most 20% of total holdings per entry, at most 75% invested
//     overall (three 20% positions fit), no new buys once the equity has
//     drawn down 5% from its peak, and a full exit if the equity drawdown
//     ever passes 8%.
//   - Participation fallback: an entry needs at least one filled trade to
//     rank at all, so if nothing has filled by step 216 the bot buys 20% of
//     the asset with the best 48-step return once, and manages it like any
//     other position. Cheap insurance for a flat or falling window.
//   - Orders fill at the next candle's open, so the bot mirrors the ledger:
//     it tracks its BTC balance, each position's quantity, and the one order
//     waiting to fill per asset, and only issues an order the replay would
//     accept (enough BTC for a buy, a position to sell).
//
// One file, no imports, erasable TypeScript (Node 22 runs it as it is).
// Deterministic: no randomness, no clocks, no network. Every line read is
// answered before the next is read; an unreadable line is answered hold.

const STEP_MS = 15 * 60_000;
const START_BTC = 1_000_000_000_000; // 1 BTC in pBTC
const QTY_PER_UNIT = 1_000_000_000_000; // quantity is counted in 1e-12 units
const FEE_NUM = 9970; // afterFee(x) = floor(x * 9970 / 10000)
const FEE_DEN = 10000;

// --- strategy parameters (tuned on the kit's dev window, kept on a plateau) ---
const FAST_N = 8; // 2h moving average
const SLOW_N = 24; // 6h moving average
const DON_N = 24; // Donchian breakout window (6h)
const DON_EXIT_N = 48; // Donchian exit window (12h low)
const SLOPE_N = 24; // fast-MA slope lookback (6h)
const SLOPE_MIN = 1.01; // fast MA must rise 1% over the slope window
const BUY_PCT = 20; // percent of total holdings per entry
const MAX_EXPOSURE = 0.75; // cap on invested share of total holdings
const EXIT_BELOW_SLOW = 0.97; // trend break: close under slow MA by 3%
const STOP_LOSS = 0.96; // exit 4% below the fill price
const TAKE_PROFIT = 1.08; // exit 8% above the fill price
const TRAIL = 0.965; // exit on a 3.5% pullback from the position's best close
const DD_GUARD = 0.05; // block new buys past a 5% equity drawdown
const DD_STOP = 0.08; // sell everything past an 8% equity drawdown
const COOLDOWN = 4; // steps after a sell before re-buying the same asset
const FALLBACK_STEP = 216; // from here, buy once if nothing has filled yet
const FALLBACK_LAST = 280; // last step a fallback buy may be decided on
const FALLBACK_PCT = 20; // fallback size, percent of total holdings
const FALLBACK_N = 48; // fallback momentum lookback (12h return)

const HOLD = '{"action":"hold"}\n';

interface Pending {
  side: 'buy' | 'sell';
  t: number;
  spend: number; // pBTC reserved by a waiting buy (0 for a sell)
}

interface AssetState {
  closes: number[]; // recent closes, oldest first, pBTC as Number
  latest: number; // latest close seen
  qty: number; // 1e-12 units held
  entry: number; // fill price of the open position (0 when flat)
  peakClose: number; // best close since entry (0 when flat)
  pending: Pending | null;
  lastSellStep: number;
}

const assets = new Map<string, AssetState>();
let btc = START_BTC;
let t0 = -1;
let peak = START_BTC;
let filledTrades = 0;

function stateFor(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], latest: 0, qty: 0, entry: 0, peakClose: 0, pending: null, lastSellStep: -1e9 };
    assets.set(asset, s);
  }
  return s;
}

function mean(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

function maxOf(xs: number[]): number {
  let m = -Infinity;
  for (const x of xs) if (x > m) m = x;
  return m;
}

function minOf(xs: number[]): number {
  let m = Infinity;
  for (const x of xs) if (x < m) m = x;
  return m;
}

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): number {
  let e = btc;
  for (const s of assets.values()) {
    if (s.qty > 0 && s.latest > 0) e += (s.qty * s.latest) / QTY_PER_UNIT;
  }
  return e;
}

function waitingBuySpend(): number {
  let s = 0;
  for (const a of assets.values()) if (a.pending !== null && a.pending.side === 'buy') s += a.pending.spend;
  return s;
}

function investedShare(e: number): number {
  let inv = 0;
  for (const s of assets.values()) {
    if (s.qty > 0 && s.latest > 0) inv += (s.qty * s.latest) / QTY_PER_UNIT;
  }
  return e > 0 ? inv / e : 0;
}

/** 48-step return of an asset from its stored closes, or -Infinity. */
function momentum48(s: AssetState): number {
  if (s.closes.length < FALLBACK_N + 1) return -Infinity;
  const now = s.closes[s.closes.length - 1];
  const ago = s.closes[s.closes.length - 1 - FALLBACK_N];
  if (!(ago > 0)) return -Infinity;
  return now / ago - 1;
}

function sellAll(s: AssetState, t: number, step: number): string {
  s.pending = { side: 'sell', t, spend: 0 };
  s.lastSellStep = step;
  return '{"action":"sell","pct":100}\n';
}

function tryBuy(s: AssetState, t: number, e: number, pct: number): string | null {
  if (investedShare(e) + pct / 100 > MAX_EXPOSURE) return null;
  const spend = Math.floor((e * pct) / 100);
  if (spend > btc - waitingBuySpend()) return null; // replay would reject it
  s.pending = { side: 'buy', t, spend };
  return `{"action":"buy","pct":${pct}}\n`;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; high?: unknown; low?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const o = Number(open);
  const k = Number(close);
  if (!(o > 0) || !(k > 0)) return HOLD;
  const step = t0 < 0 ? 0 : Math.round(((t as number) - t0) / STEP_MS);
  if (t0 < 0) t0 = t as number;
  const s = stateFor(asset as string);

  // The order decided on this asset's previous line filled at this candle's
  // open when this is the very next step; a later line means it was rejected
  // (no candle) and nothing changed.
  if (s.pending !== null) {
    if ((t as number) === s.pending.t + STEP_MS) {
      if (s.pending.side === 'buy') {
        const q = Math.floor((Math.floor((s.pending.spend * FEE_NUM) / FEE_DEN) * QTY_PER_UNIT) / o);
        if (q > 0) {
          btc -= s.pending.spend;
          s.qty += q;
          s.entry = o;
          s.peakClose = o;
          filledTrades += 1;
        }
      } else {
        const gross = (s.qty * o) / QTY_PER_UNIT;
        btc += Math.floor((gross * FEE_NUM) / FEE_DEN);
        s.qty = 0;
        s.entry = 0;
        s.peakClose = 0;
        filledTrades += 1;
      }
    }
    s.pending = null;
  }

  s.latest = k;
  s.closes.push(k);
  if (s.closes.length > SLOW_N + SLOPE_N + 1) s.closes.shift();
  if (s.qty > 0 && k > s.peakClose) s.peakClose = k;

  const e = equity();
  if (e > peak) peak = e;
  const dd = peak > 0 ? 1 - e / peak : 0;

  // --- exit: holding a position ---
  if (s.qty > 0) {
    const hist = s.closes;
    const slow = hist.length >= SLOW_N ? mean(hist.slice(-SLOW_N)) : 0;
    const donLow = hist.length > 1 ? minOf(hist.slice(0, -1).slice(-DON_EXIT_N)) : 0;
    if (dd > DD_STOP) return sellAll(s, t as number, step);
    if (k > s.entry * TAKE_PROFIT) return sellAll(s, t as number, step);
    if (k < s.entry * STOP_LOSS) return sellAll(s, t as number, step);
    if (s.peakClose > 0 && k < s.peakClose * TRAIL) return sellAll(s, t as number, step);
    if (slow > 0 && (k < slow * EXIT_BELOW_SLOW || (donLow > 0 && k < donLow))) {
      return sellAll(s, t as number, step);
    }
    return HOLD;
  }

  // --- entry: flat ---
  if (dd > DD_GUARD) return HOLD;
  if (step - s.lastSellStep < COOLDOWN) return HOLD;
  const hist = s.closes;
  if (hist.length >= FAST_N + SLOPE_N) {
    const fast = mean(hist.slice(-FAST_N));
    const slow = mean(hist.slice(-SLOW_N));
    const fastAgo = mean(hist.slice(-FAST_N - SLOPE_N, -SLOPE_N));
    const donHigh = maxOf(hist.slice(0, -1).slice(-DON_N));
    if (fast > slow && k > slow && fast > fastAgo * SLOPE_MIN && donHigh > 0 && k > donHigh) {
      const b = tryBuy(s, t as number, e, BUY_PCT);
      if (b !== null) return b;
    }
  }

  // --- participation fallback: no filled trade yet, late in the window ---
  if (filledTrades === 0 && step >= FALLBACK_STEP && step <= FALLBACK_LAST) {
    let best = -Infinity;
    for (const a of assets.values()) best = Math.max(best, momentum48(a));
    if (best > -Infinity && momentum48(s) >= best) {
      const b = tryBuy(s, t as number, e, FALLBACK_PCT);
      if (b !== null) return b;
    }
  }
  return HOLD;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
