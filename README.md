# Merapi Momentum Desk

![predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)
![rank](https://make.fun/badge/predicted-crypto-week-02/nendiin/merapi-momentum-desk/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-week-02/nendiin/merapi-momentum-desk/reward.svg)

Entry for the make.fun bounty
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02):
a live crypto momentum bot trading perpetuals on predicted.gg during the
race window ending 2027-01-04 21:54 UTC.

## Strategy (v2: two-way bongkar-pasang cycles)

Version 2 does not hold one position all day. It trades in short cycles —
*bongkar* (close everything, take the profit) then *pasang* (re-scan and
enter again) — in whichever direction the strongest momentum points, long
or short. Scoring is a daily-split MPPM at gamma 10, so the design goal is
a solid positive UTC day, banked, with no big down day.

- **Selection, re-scanned every cycle.** A fixed liquid universe (BTC, ETH,
  SOL, ZEC, NEAR, HYPE, XRP, DOGE, AVAX, LINK) is ranked by
  `|24h return| * log(24h notional volume)` from public Hyperliquid marks
  (`metaAndAssetCtxs`). Direction follows the sign of the 24h return —
  long on an uptrend, short on a downtrend — and both the 4h and the 1h
  candle trend (`candleSnapshot`, latest close vs the previous candle's
  open) must agree with that direction or the name is skipped; there is no
  24h-only fallback. Names that already moved more than 25% in a day are
  skipped as blow-off / mean-reversion risk, moves under 0.4% are skipped
  as no-edge, and at least $1M of 24h notional volume is required. If
  nothing qualifies, the bot stays in cash and re-scans.
- **Sizing.** Each cycle stacks into the single best name in 20 slices of
  24.5% of equity (gross about 4.9x, under the 5x leverage cap, and every
  order under the venue's 25%-of-equity order rule), at least 65 seconds
  apart, inside the 3-orders-per-minute rate limit. Stacking is abandoned
  if price moves more than 0.8% against the first slice, or after three
  rejected slices; the partial stack is then held under the same exits.
- **Cycle exits (bongkar).** Equity is checked about every 60 seconds
  against the cycle's starting equity:
  - target **+2.5%** — close everything (about a +0.51% coin move at 4.9x);
  - trailing floors — after +1.5% the floor is +0.5%, after +2% the floor
    is +1.2%; falling to the floor closes the cycle in profit;
  - stop **-2%** — close everything, count a failed cycle;
  - timeout — a cycle unresolved after 5 hours is closed and re-scanned
    fresh rather than held on a stale thesis.
- **Re-entry (pasang).** After a close the bot cools down 10 minutes
  (30 minutes after a cycle stop), re-scans the whole universe, and enters
  again — the same coin and direction, or flipped, whichever the freshest
  24h/4h/1h trend says.
- **Day budget.** At most **4 cycles per UTC day**. Banking **+10%** total
  on the UTC day (four clean +2.5% cycles) or losing **-4%** on the day
  closes everything and sits in cash for the rest of that UTC day. Two
  cycle stops in a row also end the day. Protecting the daily split beats
  squeezing out one more cycle.
- **Final day.** On 2027-01-04 UTC the cycle target drops to +2%, at most
  2 cycles are allowed, and everything is flattened from 21:30 UTC, ahead
  of the 21:54 UTC deadline. No position is held past the window.
- **Closing.** Positions are closed in slices of at most 24.5% of equity
  with `position_effect: "close"` on the opposite side, at the same
  >=65-second spacing, and a cycle is only counted once the venue reports
  flat. An interrupted close is resumed after a restart, and an existing
  position found at cycle start (restart, hand-over) is adopted as the
  current cycle instead of being stacked on top of.

Every race order, open and close, carries `client_order_id` in the form
`mf1.<commit8>.<n>`, where `<commit8>` comes from `--commit8` or the
`RACE_COMMIT8` environment variable and `<n>` is a monotonically
increasing counter. Live mode refuses to trade unless commit8 is exactly
8 hex chars, so no order ever goes out untagged. The counter, the UTC
day, cycles completed, daily PnL reference, cooldown and the open cycle
persist in a JSON state file outside the repo
(`~/.merapi-momentum-v2-state.json`, overridable with `STATE_FILE`), so a
restart resumes instead of doubling. `DAY_START_EQUITY` can seed the true
day-start equity when the bot takes over mid-day.

Orders are placed only through the local predicted helper subprocess
(`predicted.py account|positions|post-order`, order JSON on stdin), which
holds the credential. No API key ever lives in this repository or in the
bot's environment.

## Running

Grader mode (default) copies the bind file into the output directory and
exits 0; with no `PREDICTED.json` present it logs and still exits 0. It
uses no network and no key, and writes no log file:

```sh
node main.ts
# MAKEFUN_BOT_DIR (default ".") -> MAKEFUN_OUTPUT_DIR (default "/output")
```

Live mode runs the cycle loop until the race window ends:

```sh
RACE_COMMIT8=<first 8 hex of the submitted commit> node main.ts --live
```

Dry-run scans, prints the pick (24h/4h/1h trends and score) and the exact
first slice order it would place, plus the full cycle plan, and sends
nothing and writes no state:

```sh
node main.ts --live --dry-run
```

Requires Node 22+ (TypeScript type stripping) and the Python 3 predicted
helper on the same machine. Standard library only, no dependencies.

## Files

- `main.ts` — grader copy step plus the full v2 live cycle bot.
- `PREDICTED.json` — bind-by-receipt file for the predicted.gg agent,
  added at bind time.
- `LICENSE` — MIT.
