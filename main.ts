// Merapi Momentum Desk — predicted-crypto-week-02 entry.
//
// Two modes:
//   node main.ts                  grader mode: copy PREDICTED.json to the output dir
//   node main.ts --live           live momentum bot (orders via the predicted helper)
//   node main.ts --live --dry-run print the planned first slice, place nothing
//
// Strategy (one perp, momentum, bank daily, then cash):
//   * Rank a fixed liquid universe by |24h return| * log(24h notional volume)
//     using public Hyperliquid marks; direction follows the 24h return and the
//     last 1h candle trend must agree. Moves beyond +/-25% in 24h are skipped
//     as blow-off risk.
//   * Stack into the single best name in 20 slices of 24.5% of equity each
//     (gross ~4.9x, under the 5x cap; every order stays under the 25% rule),
//     at least 65 seconds apart. Stacking stops if price moves more than
//     0.8% against the first slice.
//   * Bank the day: +8% equity on the UTC day closes everything and the bot
//     sits in cash until the next UTC day. -4% does the same. Trailing floors
//     lock gains: once +4% was seen the floor is +2%, once +6% the floor is
//     +4%; breaching the floor closes and banks.
//   * Final day (2027-01-04 UTC): target drops to +4% and everything is
//     flattened from 21:30 UTC, ahead of the 21:54 UTC deadline.
//
// Orders go only through the local predicted helper subprocess, which holds
// the credential; no key ever lives in this repo or its environment. Every
// race order is tagged client_order_id "mf1.<commit8>.<n>" with a persistent
// counter in a state file outside the repo.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ---------------------------------------------------------------- constants

const UNIVERSE: string[] = [
  "BTC", "ETH", "SOL", "ZEC", "NEAR", "HYPE", "XRP", "DOGE", "AVAX", "LINK",
];
const SLICE_FRACTION = 0.245; // per-order notional / equity (rule cap: 0.25)
const MAX_SLICES = 20; // 20 * 24.5% = 4.9x gross, under the 5x leverage cap
const ORDER_GAP_MS = 65_000; // >=65s between orders (rate limit is 3/minute)
const MONITOR_MS = 60_000; // equity / price check cadence
const MAX_ABS_RETURN_24H = 0.25; // skip blow-off moves
const MIN_ABS_RETURN_24H = 0.004; // below 0.4% there is no momentum edge; stay cash
const MIN_VOLUME_24H = 1_000_000; // require at least $1M of 24h notional volume
const ADVERSE_STOP = 0.008; // stop stacking if price is >0.8% against slice 1
const DAILY_TARGET = 0.08; // bank the day at +8%
const FINAL_DAY_TARGET = 0.04; // bank the final day at +4%
const DAILY_STOP = -0.04; // close and sit in cash at -4%
const FINAL_DAY = "2027-01-04";
const FLAT_FROM_UTC = "2027-01-04T21:30:00Z";
const RACE_END_UTC = "2027-01-04T21:54:00Z";
const HL_INFO_URL = "https://api.hyperliquid.xyz/info";

const argv: string[] = process.argv.slice(2);
const LIVE = argv.includes("--live");
const DRY_RUN = argv.includes("--dry-run");

function argValue(flag: string): string | null {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

const COMMIT8: string = (argValue("--commit8") || process.env.RACE_COMMIT8 || "").toLowerCase();
const HELPER: string =
  process.env.PREDICTED_HELPER ||
  join(homedir(), "workspace/custom-connectors/custom.predicted/bin/predicted.py");
const STATE_FILE: string =
  process.env.STATE_FILE || join(homedir(), ".merapi-momentum-state.json");

// ------------------------------------------------------------------- logging

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --------------------------------------------------------------- grader mode

function graderMain(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR || ".";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const src = join(botDir, "PREDICTED.json");
  mkdirSync(outDir, { recursive: true });
  if (!existsSync(src)) {
    // No bind file yet (bind happens in a later step): exit cleanly, write
    // nothing, never crash the sandbox run.
    log(`no PREDICTED.json in ${botDir}; nothing to copy`);
    return;
  }
  copyFileSync(src, join(outDir, "PREDICTED.json"));
  log(`copied PREDICTED.json -> ${join(outDir, "PREDICTED.json")}`);
}

// --------------------------------------------------------------------- state

interface State {
  counter: number; // monotonically increasing order counter <n>
  day: string; // UTC day the fields below belong to
  dayStartEquity: number;
  peakPct: number; // best intraday equity pct seen today
  doneDay: string; // UTC day already banked/stopped (cash the rest of it)
  symbol: string; // chosen base, e.g. "SOL"
  side: string; // "buy" (long) or "sell" (short)
  firstPrice: number; // mark at slice 1
  slicesPlaced: number;
  stackingDone: boolean;
  lastOrderAt: number; // epoch ms of the last order sent
}

function freshState(): State {
  return {
    counter: 0,
    day: "",
    dayStartEquity: 0,
    peakPct: 0,
    doneDay: "",
    symbol: "",
    side: "",
    firstPrice: 0,
    slicesPlaced: 0,
    stackingDone: false,
    lastOrderAt: 0,
  };
}

function loadState(): State {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as Partial<State>;
    return { ...freshState(), ...raw };
  } catch {
    return freshState();
  }
}

function saveState(state: State): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

// ------------------------------------------------------------ helper access
// The helper prints [httpStatus, body] as JSON. post-order reads the order
// JSON from stdin; notional/qty are decimal strings.

interface HelperResult {
  status: number;
  body: Record<string, unknown>;
}

function helper(command: string, payload?: Record<string, unknown>): HelperResult {
  const res = spawnSync("python3", [HELPER, command], {
    input: payload ? JSON.stringify(payload) : "",
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.error) throw new Error(`helper ${command} failed to run: ${res.error.message}`);
  const text = (res.stdout || "").trim();
  try {
    const parsed = JSON.parse(text) as [number, Record<string, unknown>];
    return { status: parsed[0], body: parsed[1] ?? {} };
  } catch {
    throw new Error(`helper ${command} returned unparseable output: ${text.slice(0, 200)}`);
  }
}

function fetchEquity(): number {
  const { status, body } = helper("account");
  if (status !== 200) throw new Error(`account status ${status}: ${JSON.stringify(body).slice(0, 200)}`);
  const equity = Number(body["equity"]);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity: ${String(body["equity"])}`);
  return equity;
}

interface Position {
  symbol: string;
  long: boolean;
  qty: number; // absolute base quantity, 0 if unknown
  notional: number; // absolute USD value, 0 if unknown
}

function numField(obj: Record<string, unknown>, names: string[]): number {
  for (const name of names) {
    const v = Number(obj[name]);
    if (Number.isFinite(v) && v !== 0) return v;
  }
  return 0;
}

function fetchPositions(): Position[] {
  const { status, body } = helper("positions");
  if (status !== 200) throw new Error(`positions status ${status}`);
  const items = Array.isArray(body["items"]) ? (body["items"] as Record<string, unknown>[]) : [];
  return items.map((item) => {
    const qtySigned = numField(item, ["qty", "quantity", "size", "position_qty", "amount"]);
    const sideText = String(item["side"] ?? item["direction"] ?? "").toLowerCase();
    const long = qtySigned !== 0 ? qtySigned > 0 : sideText !== "short" && sideText !== "sell";
    return {
      symbol: String(item["symbol"] ?? ""),
      long,
      qty: Math.abs(qtySigned),
      notional: Math.abs(
        numField(item, ["notional", "market_value", "net_market_value", "value", "position_value"]),
      ),
    };
  }).filter((p) => p.symbol.length > 0);
}

// ------------------------------------------------------------- market data

interface Market {
  base: string;
  markPx: number;
  return24h: number;
  volume24h: number;
  score: number;
}

async function hlPost(payload: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(HL_INFO_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`hyperliquid info HTTP ${res.status}`);
  return res.json() as Promise<unknown>;
}

async function fetchMarkets(): Promise<Map<string, Market>> {
  const data = (await hlPost({ type: "metaAndAssetCtxs" })) as [
    { universe: { name: string }[] },
    Record<string, string>[],
  ];
  const universe = data[0].universe;
  const ctxs = data[1];
  const out = new Map<string, Market>();
  for (let i = 0; i < universe.length && i < ctxs.length; i++) {
    const base = universe[i].name;
    if (!UNIVERSE.includes(base)) continue;
    const markPx = Number(ctxs[i]["markPx"]);
    const prevDayPx = Number(ctxs[i]["prevDayPx"]);
    const volume24h = Number(ctxs[i]["dayNtlVlm"]);
    if (!(markPx > 0) || !(prevDayPx > 0) || !(volume24h > 0)) continue;
    const return24h = markPx / prevDayPx - 1;
    out.set(base, {
      base,
      markPx,
      return24h,
      volume24h,
      score: Math.abs(return24h) * Math.log(volume24h),
    });
  }
  return out;
}

// 1h trend sign from recent candles; null when the candle call fails, in
// which case selection falls back to the 24h return alone.
async function trend1h(base: string): Promise<number | null> {
  try {
    const now = Date.now();
    const candles = (await hlPost({
      type: "candleSnapshot",
      req: { coin: base, interval: "1h", startTime: now - 3 * 3600_000, endTime: now },
    })) as Record<string, string>[];
    if (!Array.isArray(candles) || candles.length === 0) return null;
    const last = candles[candles.length - 1];
    const open = Number(last["o"]);
    const close = Number(last["c"]);
    if (!(open > 0) || !(close > 0)) return null;
    return close / open - 1;
  } catch (err) {
    log(`candleSnapshot ${base} failed (${String(err)}); falling back to 24h return`);
    return null;
  }
}

interface Pick {
  market: Market;
  side: string; // "buy" long / "sell" short
}

async function pickCandidate(markets: Map<string, Market>): Promise<Pick | null> {
  const ranked = [...markets.values()]
    .filter(
      (m) =>
        Math.abs(m.return24h) <= MAX_ABS_RETURN_24H &&
        Math.abs(m.return24h) >= MIN_ABS_RETURN_24H &&
        m.volume24h >= MIN_VOLUME_24H,
    )
    .sort((a, b) => b.score - a.score);
  for (const market of ranked) {
    const side = market.return24h >= 0 ? "buy" : "sell";
    const trend = await trend1h(market.base);
    if (trend !== null && Math.sign(trend) !== Math.sign(market.return24h)) {
      log(
        `skip ${market.base}: 24h ${(market.return24h * 100).toFixed(2)}% but 1h trend ` +
          `${(trend * 100).toFixed(2)}% disagrees`,
      );
      continue;
    }
    return { market, side };
  }
  return null;
}

// ------------------------------------------------------------------- orders

function nextClientOrderId(state: State): string {
  state.counter += 1;
  saveState(state);
  return `mf1.${COMMIT8}.${state.counter}`;
}

async function respectOrderGap(state: State): Promise<void> {
  const wait = state.lastOrderAt + ORDER_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
}

// Place one market order slice. Returns true when the helper accepted it
// (HTTP 2xx). In dry-run, prints the exact order JSON and sends nothing.
async function placeSlice(
  state: State,
  symbol: string,
  side: string,
  effect: string,
  notional: number,
): Promise<boolean> {
  const order: Record<string, unknown> = {
    symbol,
    asset_class: "crypto",
    side,
    type: "market",
    time_in_force: "day",
    notional: notional.toFixed(2),
    position_effect: effect,
    client_order_id: DRY_RUN ? `mf1.${COMMIT8 || "dryrun00"}.${state.counter + 1}` : nextClientOrderId(state),
  };
  if (DRY_RUN) {
    log(`DRY-RUN would post-order ${JSON.stringify(order)}`);
    return true;
  }
  await respectOrderGap(state);
  state.lastOrderAt = Date.now();
  saveState(state);
  const { status, body } = helper("post-order", order);
  log(`post-order ${JSON.stringify(order)} -> ${status} ${JSON.stringify(body).slice(0, 300)}`);
  return status >= 200 && status < 300;
}

// Close every open position in slices of at most 24.5% of equity.
async function closeAll(state: State, equity: number, markets: Map<string, Market>): Promise<void> {
  const positions = fetchPositions();
  if (positions.length === 0) {
    log("closeAll: no open positions");
    return;
  }
  const sliceCap = SLICE_FRACTION * equity;
  for (const pos of positions) {
    const base = pos.symbol.split("-")[0];
    const mark = markets.get(base)?.markPx ?? 0;
    let remaining = pos.notional > 0 ? pos.notional : pos.qty > 0 && mark > 0 ? pos.qty * mark : 0;
    if (remaining <= 0) {
      // Size unknown from the positions payload: fall back to the gross we
      // stacked today, which bounds what we can be holding.
      remaining = Math.max(state.slicesPlaced, 1) * sliceCap;
      log(`closeAll ${pos.symbol}: size unknown, assuming notional ${remaining.toFixed(2)}`);
    }
    const closeSide = pos.long ? "sell" : "buy";
    while (remaining > 0.01) {
      const slice = Math.min(sliceCap, remaining);
      const ok = await placeSlice(state, pos.symbol, closeSide, "close", slice);
      if (!ok) {
        log(`closeAll ${pos.symbol}: slice rejected, will retry next monitor tick`);
        return;
      }
      remaining -= slice;
    }
    log(`closeAll ${pos.symbol}: flat`);
  }
}

// ---------------------------------------------------------------- live loop

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

async function liveMain(): Promise<void> {
  if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
    log(
      "WARNING: RACE_COMMIT8 / --commit8 is not 8 hex chars; live orders are " +
        "held until it is set so every order carries a valid mf1 tag.",
    );
    if (!DRY_RUN) {
      // Hold rather than trade untagged; re-check periodically is pointless
      // (env is fixed at start), so exit for the operator to fix and restart.
      process.exitCode = 2;
      return;
    }
  }
  const state = loadState();
  log(
    `live start commit8=${COMMIT8 || "(unset)"} dryRun=${DRY_RUN} ` +
      `counter=${state.counter} state=${STATE_FILE}`,
  );

  for (;;) {
    try {
      const now = new Date();
      const day = utcDay(now);
      if (now.getTime() >= Date.parse(RACE_END_UTC)) {
        log("race window over; exiting");
        return;
      }
      const equity = fetchEquity();
      const markets = await fetchMarkets();

      // New UTC day: reset the daily bank/stop bookkeeping.
      if (state.day !== day) {
        state.day = day;
        state.dayStartEquity = equity;
        state.peakPct = 0;
        state.symbol = "";
        state.side = "";
        state.firstPrice = 0;
        state.slicesPlaced = 0;
        state.stackingDone = false;
        saveState(state);
        log(`new UTC day ${day}: start equity ${equity.toFixed(2)}`);
      }
      const pct = equity / state.dayStartEquity - 1;
      if (pct > state.peakPct) {
        state.peakPct = pct;
        saveState(state);
      }
      const target = day === FINAL_DAY ? FINAL_DAY_TARGET : DAILY_TARGET;
      const floor = state.peakPct >= 0.06 ? 0.04 : state.peakPct >= 0.04 ? 0.02 : null;
      log(
        `equity ${equity.toFixed(2)} day ${(pct * 100).toFixed(2)}% peak ` +
          `${(state.peakPct * 100).toFixed(2)}% slices ${state.slicesPlaced}/${MAX_SLICES} ` +
          `${state.symbol || "-"} ${state.side || ""} doneDay=${state.doneDay || "-"}`,
      );

      // Final-day forced flat.
      if (now.getTime() >= Date.parse(FLAT_FROM_UTC)) {
        log("final day 21:30 UTC reached: flattening everything");
        await closeAll(state, equity, markets);
        state.doneDay = day;
        saveState(state);
        if (DRY_RUN) return;
        await sleep(MONITOR_MS);
        continue;
      }

      // Bank / stop / trailing-floor exits.
      const banked = pct >= target;
      const stopped = pct <= DAILY_STOP;
      const floored = floor !== null && pct <= floor && state.slicesPlaced > 0;
      if ((banked || stopped || floored) && state.doneDay !== day) {
        log(
          `exit trigger: ${banked ? "target" : stopped ? "stop" : "trailing floor"} ` +
            `at ${(pct * 100).toFixed(2)}% (target ${(target * 100).toFixed(0)}%, ` +
            `floor ${floor === null ? "-" : (floor * 100).toFixed(0) + "%"})`,
        );
        await closeAll(state, equity, markets);
        state.doneDay = day;
        state.stackingDone = true;
        saveState(state);
        log(`banked for ${day}; cash until next UTC day`);
        if (DRY_RUN) return;
        await sleep(MONITOR_MS);
        continue;
      }

      if (state.doneDay === day) {
        if (DRY_RUN) {
          log("DRY-RUN: already banked today, would stay in cash");
          return;
        }
        await sleep(MONITOR_MS);
        continue;
      }

      // Choose today's name once.
      if (!state.symbol) {
        const pick = await pickCandidate(markets);
        if (!pick) {
          log("no candidate passes momentum + 1h trend filters; staying in cash this tick");
          if (DRY_RUN) return;
          await sleep(MONITOR_MS);
          continue;
        }
        state.symbol = pick.market.base;
        state.side = pick.side;
        state.firstPrice = pick.market.markPx;
        saveState(state);
        log(
          `pick ${state.symbol} ${state.side === "buy" ? "long" : "short"} ` +
            `24h ${(pick.market.return24h * 100).toFixed(2)}% ` +
            `vol $${(pick.market.volume24h / 1e6).toFixed(1)}M mark ${pick.market.markPx}`,
        );
      }

      // Stack slices until MAX_SLICES or price runs against slice 1.
      if (!state.stackingDone && state.slicesPlaced < MAX_SLICES) {
        const market = markets.get(state.symbol);
        if (market && state.slicesPlaced > 0 && state.firstPrice > 0) {
          const move = market.markPx / state.firstPrice - 1;
          const adverse = state.side === "buy" ? -move : move;
          if (adverse > ADVERSE_STOP) {
            state.stackingDone = true;
            saveState(state);
            log(
              `stacking halted: ${state.symbol} moved ${(move * 100).toFixed(2)}% ` +
                `from slice 1 (${state.firstPrice} -> ${market.markPx})`,
            );
          }
        }
        if (!state.stackingDone) {
          const notional = SLICE_FRACTION * equity;
          const ok = await placeSlice(
            state,
            `${state.symbol}-PERP.HYPERLIQUID`,
            state.side,
            "open",
            notional,
          );
          if (ok) {
            state.slicesPlaced += 1;
            if (state.slicesPlaced === 1 && market) state.firstPrice = market.markPx;
            saveState(state);
            log(`slice ${state.slicesPlaced}/${MAX_SLICES} placed, notional ${notional.toFixed(2)}`);
          } else {
            log("slice rejected; retrying next tick");
          }
          if (DRY_RUN) {
            log(
              `DRY-RUN plan: ${MAX_SLICES} slices x ${(SLICE_FRACTION * 100).toFixed(1)}% ` +
                `of equity ${equity.toFixed(2)} into ${state.symbol}-PERP.HYPERLIQUID ` +
                `${state.side}, >=65s apart, bank +${(target * 100).toFixed(0)}%, stop -4%`,
            );
            return;
          }
        }
      } else if (DRY_RUN) {
        log("DRY-RUN: stacking already complete, would only monitor bank/stop levels");
        return;
      }
    } catch (err) {
      // Transient API/helper errors must never kill the bot.
      log(`iteration error (continuing): ${err instanceof Error ? err.message : String(err)}`);
      if (DRY_RUN) {
        process.exitCode = 1;
        return;
      }
    }
    await sleep(MONITOR_MS);
  }
}

// --------------------------------------------------------------------- main

if (LIVE || DRY_RUN) {
  liveMain().catch((err) => {
    log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
} else {
  graderMain();
}
