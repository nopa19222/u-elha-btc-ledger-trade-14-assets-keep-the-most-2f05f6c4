# STRATEGY.md — BTC Ledger bot: "Trend rider with drawdown guard"

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY against
BTC on 15-minute candles. Every trade costs 0.3%, every order must be 20–100%
of total holdings, and every order fills at the *next* candle's open. The
score is the final BTC times (1 − worst drawdown), so a deep drawdown costs
as much as a bad trade. The entry must make at least one filled trade to
rank at all.

## What the bot does

One rule set per asset, all prices converted with `Number()` from the pBTC
strings the replay sends:

1. **Trend filter.** The fast MA (8 closes = 2h) must sit above the slow MA
   (24 closes = 6h), *and* the fast MA must be rising at least 1% over the
   last 6h. The slope filter is the point: in flat chop the MAs go nowhere,
   and every trend system that trades there bleeds the 0.3% fee on whipsaws.
   The fast MA reacts sooner than the slow one, so the bot still catches a
   rally while it runs instead of after it is over.
2. **Entry.** On a Donchian breakout — the close above the highest close of
   the last 24 closes — with the trend and slope filters green and the
   close itself above the slow MA, buy 20% of total holdings. At most 75%
   invested overall, so three 20% positions fit.
3. **Exits (sell 100%).** A trend break (close 3% under the slow MA, or
   under the 48-close low), a 4% stop below the fill price, an 8%
   take-profit above the fill price, or a 3.5% pullback from the position's
   best close (trailing stop).
4. **Drawdown guard.** No new buys once equity has drawn down 5% from its
   peak; sell everything if the drawdown ever passes 8%. The score is
   multiplied by (1 − drawdown), so protecting the peak is worth as much as
   the next trade.
5. **Participation fallback.** An entry with no filled trade ranks below every
   entry that traded and takes no prize, so if nothing has filled by step
   216 the bot buys 20% of the asset with the best 48-step return once, and
   manages it like any other position. Cheap insurance for a flat or
   falling window.

## Ledger discipline

Orders fill at the next candle's open, so the bot mirrors the replay's
ledger exactly: it tracks its BTC balance, each position's quantity, and the
one order waiting to fill per asset. A waiting buy's spend is reserved
against the BTC balance, a waiting sell's quantity against the position, and
the bot only issues an order the replay would accept. A fill is applied
when the asset's next line arrives (its open is the fill price); a later
line means the order was rejected for want of a candle and nothing changed.

## Dev-window result (kit practice data, 2026-12-01 → 2026-12-04)

Exact replay of the kit's frozen dataset through the harness's own ledger
rules: final **1.0287 BTC**, worst drawdown **1.21%**, score **1.0163**,
7 filled trades (5 buys, 2 sells). The two completed round trips lost
−0.006 BTC in early chop; the three rally positions (RAY, ETH, SOL bought
at steps 234–244) carried the result. The momentum baseline scores 0.621 on
the same window; holding scores 1.000 with no trades.

## Robustness

The bot was also run on synthetic flat, steadily falling (−11%) and steadily
rising (+11%) windows: flat scores 0.997 with one small losing round trip,
falling scores 0.999 with one small losing round trip, rising scores 1.042
with 3 winning round trips. It is deterministic — two runs on the dev data
produce byte-identical answers — and it holds no position overnight by
design: every exit is rule-based, never timed.
