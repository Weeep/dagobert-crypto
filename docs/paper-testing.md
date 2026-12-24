# Paper Test
Paper Test uses real public Binance Spot prices but simulated USDC, simulated
fills, and its own database tables. It cannot place Binance orders and does not
read Binance credentials. It does not write to the legacy Transactions page.

## Run
1. Apply the repository's Prisma migrations to the intended development or
   staging database (`npx prisma migrate deploy` in that environment).
2. Start the regular Dagobert web app and run `npm run paper:worker` as a
   separately supervised process with the same `DATABASE_URL`. Do not run
   the worker on an ephemeral request. `npm run paper:worker -- --once`
   processes one pass and exits.
3. Add a Spot USDC pair in Config, save a strategy in the strategy builder,
   then go to **Test → Paper test → New**. Set a name, tracked pair, virtual
   balance and fee-inclusive spend per trade, maximum open positions, strategy
   version, and interval. Create and activate the test.

The worker uses only public book quotes and closed candles. It snapshots the
strategy on creation, uses the observed ask for buys and bid for sales, and
applies a 0.1% simulated fee and 0.1% adverse slippage by default. Displayed
unrealized P&L is marked at the latest observed bid before the exit cost.
Results reflect price sampling and the simulated fill model, not guaranteed
exchange fills. A temporary data gap blocks entries. Absolute stop, target
and time exits still work if candles are unavailable but the public quote is
fresh. When quotes are unavailable, exits wait for a fresh observation.

Deactivate prevents new buys. An open lot is still managed by its strategy,
and the test becomes inactive after the last lot closes. Archive keeps the
configuration and trade history, and cannot abandon an open lot.

## Fixed-price breakout and retest
Choose the **Breakout + retest** template in the strategy editor. Set the
entry band, a stop, take-profit and local entry/exit cutoffs and timezone.
Only a closed candle can signal a break. A separate closed candle must retest
from above and close above the level. A buy signal requires the observed ask to be inside the band. The simulated
market fill can be worse by the configured slippage; the band is a quote filter,
not a limit-order price guarantee. Closed candles before activation cannot arm
a test. Time-of-day rules reset for each session; an overdue open lot closes
on the first fresh quote. This fixed-price template uses live quotes and is
paper-only for now: the existing candle-open backtest rejects it explicitly
rather than inventing intrabar fills. Ordinary indicator strategies still
support backtesting.

## Using it from the Dot
After deploying the feature branch to a reachable environment and starting
the worker, the owner can sign in privately in the Dot browser. The Dot
can then use the same authenticated UI as the owner: save the strategy,
create and activate the paper test, and check its status on the test detail
page. No Binance credential or live order access is needed for this flow.
A strategy or paper test is not created by this branch on deployment.

## Dynamic breakout and retest (ATR)

Select **Dynamic breakout and retest (ATR)** in the strategy builder. It is
usable in Paper Test and historical Backtest. The fixed-price template stays
available unchanged.

- The breakout level is the maximum high of the prior N closed candles,
  excluding the breakout candle. Default N is 96 (24 hours on 15m). The
  evaluated candle must close strictly above that level.
- The rolling ATR is the arithmetic mean of the last M true ranges (default
  14), including the breakout candle. Each true range is the greatest of
  high − low, |high − prior close|, and |low − prior close|. The level and ATR
  are frozen at breakout. Gaps or missing warm-up candles cannot create a setup.
- A separate later candle must open at or above the level, touch or cross it
  with its low, and close above it. A close below the level, a reached target,
  or expiry invalidates the setup. The template enters at most once per breakout.
- Entry ranges from the breakout level to level + entry × ATR. The stop is
  level − stop × ATR; the target is level + target × ATR. Defaults are 0.25×,
  1× and 2×, respectively. They are starting parameters, not tuned values.
  Each paper position retains its own frozen stop and target after restart.
- Paper Test checks the live ask to enter and bid to exit. Historical Backtest
  does not have historical bid/ask: it checks the next candle open against the
  entry band and cancels that order if the open is outside the band. Backtest
  exits are evaluated on closed-candle prices and fill at the next open; it
  does not infer the order of intrabar stop/target hits. Fees and modeled
  slippage still apply.
