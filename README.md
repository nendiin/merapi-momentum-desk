# Merapi Momentum Desk

![predicted-crypto-week-02](https://make.fun/badge/predicted-crypto-week-02.svg)
![rank](https://make.fun/badge/predicted-crypto-week-02/nendiin/merapi-momentum-desk/rank.svg)
![reward](https://make.fun/badge/predicted-crypto-week-02/nendiin/merapi-momentum-desk/reward.svg)

Entry for the make.fun bounty
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02):
a live crypto momentum bot trading perpetuals on predicted.gg during the
race window ending 2027-01-04 21:54 UTC.

## Strategy

One perp at a time, momentum direction, bank the day, then sit in cash.

- **Selection.** A fixed liquid universe (BTC, ETH, SOL, ZEC, NEAR, HYPE,
  XRP, DOGE, AVAX, LINK) is ranked by `|24h return| * log(24h notional
  volume)` from public Hyperliquid marks (`metaAndAssetCtxs`). Direction
  follows the sign of the 24h return, and the last 1h candle trend
  (`candleSnapshot`) must agree or the name is skipped. Names that already
  moved more than 25% in 24h are skipped as blow-off risk. If the candle
  call fails, selection falls back to the 24h return alone.
- **Sizing.** The bot stacks into the single best name in 20 slices of
  24.5% of equity each (gross about 4.9x, under the 5x leverage cap, and
  every single order stays under the 25%-of-equity order rule). Slices are
  spaced at least 65 seconds apart, comfortably inside the 3-orders-per-
  minute rate limit. Stacking halts early if price moves more than 0.8%
  against the first slice.
- **Banking.** Equity is checked about every 60 seconds against the UTC
  day's starting equity. At +8% the bot closes everything and stays in
  cash for the rest of the UTC day; at -4% it does the same. Trailing
  floors lock in gains: once +4% has been seen the floor is +2%, once +6%
  the floor is +4%, and breaching the floor closes and banks. Scoring is
  a daily-split MPPM at gamma 10, so banking a solid day and going flat
  protects the split instead of giving it back.
- **Final day.** On 2027-01-04 UTC the target drops to +4% and everything
  is flattened from 21:30 UTC, ahead of the 21:54 UTC deadline.
- **Closing.** Positions are closed in slices of at most 24.5% of equity
  with `position_effect: "close"` on the opposite side.

Every race order carries `client_order_id` in the form `mf1.<commit8>.<n>`,
where `<commit8>` comes from `--commit8` or the `RACE_COMMIT8` environment
variable and `<n>` is a monotonically increasing counter persisted in a
state file outside the repo (`~/.merapi-momentum-state.json`, overridable
with `STATE_FILE`). The bot refuses to place live orders until a valid
8-hex commit8 is configured, so no order ever goes out untagged.

Orders are placed only through the local predicted helper subprocess
(`predicted.py account|positions|post-order`, order JSON on stdin), which
holds the credential. No API key ever lives in this repository or in the
bot's environment.

## Running

Grader mode (default) copies the bind file into the output directory and
exits 0; with no `PREDICTED.json` present it logs and still exits 0:

```sh
node main.ts
# MAKEFUN_BOT_DIR (default ".") -> MAKEFUN_OUTPUT_DIR (default "/output")
```

Live mode runs the strategy loop until the race window ends:

```sh
RACE_COMMIT8=<first 8 hex of the submitted commit> node main.ts --live
```

Dry-run prints the exact first slice order it would place (plus the full
stacking/banking plan) and sends nothing:

```sh
RACE_COMMIT8=<commit8> node main.ts --live --dry-run
```

Requires Node 22 (TypeScript type stripping) and the Python 3 predicted
helper on the same machine. Standard library only, no dependencies.

## Files

- `main.ts` — grader copy step plus the full live bot.
- `PREDICTED.json` — bind-by-receipt file for the predicted.gg agent,
  added at bind time.
- `LICENSE` — MIT.
