// Merapi Momentum Desk v2 — predicted-crypto-week-02 entry.
//
// Modes:
//   node main.ts                    grader: copy PREDICTED.json to the output dir
//   node main.ts --live             live bot (orders only via the predicted helper)
//   node main.ts --live --dry-run   scan, print the pick + first-slice plan, send nothing
//
// v2 is a two-way "bongkar-pasang" (take apart / put back) cycle bot, built
// to chase rank 1 on daily-split MPPM instead of holding one position all day:
//
//   * Every cycle re-scans a liquid perp universe (BTC ETH SOL ZEC NEAR HYPE
//     XRP DOGE AVAX LINK) on public Hyperliquid data. The strongest momentum
//     wins in EITHER direction: long when the trend is up, short when it is
//     down. The 24h return sets the direction, and both the 4h and the 1h
//     candle trend must agree with it or the name is skipped. Score is
//     |24h return| * log(24h notional volume). Names that already moved more
//     than 25% in a day are skipped (mean-reversion / blow-off risk) and so
//     are moves under 0.4% (no edge worth the fees).
//   * Entry stacks 20 slices of 24.5% of equity (gross ~4.9x, every order
//     under the venue's 25%-of-equity order cap), at least 65 seconds apart
//     (venue rate limit is 3 orders/minute). Stacking is abandoned if price
//     moves more than 0.8% against the first slice.
//   * A cycle ends by closing EVERYTHING (bongkar) as soon as equity is
//     +2.5% from the cycle start, then cools down ~10 minutes, re-scans and
//     re-enters (pasang) — same coin/direction or flipped, whichever the
//     freshest trend says. At ~4.9x gross, +2.5% equity needs only about a
//     +0.51% coin move, so cycles are meant to turn over, not be held.
//   * Per-cycle trailing floors: after +1.5% the floor is +0.5%, after +2%
//     the floor is +1.2%; falling to the floor closes the cycle in profit.
//   * Per-cycle stop -2% equity closes the cycle as a failed cycle with a
//     longer 30-minute cooldown; two cycle stops in a row end the UTC day.
//   * At most 4 cycles per UTC day. Banking +10% total on the UTC day, or
//     losing -4% on the day, closes everything and sits in cash for the
//     rest of that UTC day. One bad day is what kills gamma-10 MPPM.
//   * A cycle that has not resolved in 5 hours is closed anyway and
//     re-scanned fresh (do not hold a stale thesis).
//   * Final day 2027-01-04 UTC: cycle target +2%, at most 2 cycles, and
//     everything is flattened from 21:30 UTC, ahead of the 21:54 UTC end.
//
// Every order (open and close) carries client_order_id "mf1.<commit8>.<n>",
// commit8 from --commit8 or RACE_COMMIT8; live mode refuses to trade unless
// it is exactly 8 hex chars, so no order ever goes out untagged. The counter
// and all cycle/day bookkeeping persist in a JSON state file outside the
// repo, so a restart resumes the same cycle instead of doubling it. Orders
// go only through the local predicted helper subprocess, which holds the
// credential; no key ever lives in this repo or in the bot's environment.

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// ------------------------------------------------------------------ tuning

const UNIVERSE: string[] = [
  "BTC", "ETH", "SOL", "ZEC", "NEAR", "HYPE", "XRP", "DOGE", "AVAX", "LINK",
];
const SLICE_FRACTION = 0.245; // per-order notional / equity (venue cap 0.25)
const MAX_SLICES = 20; // 20 x 24.5% = 4.9x gross
const ORDER_GAP_MS = 65_000; // >=65s between orders (rate limit 3/minute)
const TICK_MS = 60_000; // monitor cadence
const MIN_ABS_RETURN_24H = 0.004; // under 0.4% a day: no momentum edge
const MAX_ABS_RETURN_24H = 0.25; // over 25% a day: blow-off, mean reversion
const MIN_VOLUME_24H = 1_000_000; // require $1M+ of 24h notional volume
const TREND_CANDIDATES = 6; // candle-check at most this many ranked names
const ADVERSE_HALT = 0.008; // stop stacking if >0.8% against slice 1
const MAX_SLICE_FAILURES = 3; // then hold the partial stack, stop adding

const CYCLE_TARGET = 0.025; // close everything at +2.5% equity per cycle
const FINAL_DAY_CYCLE_TARGET = 0.02; // +2% on the final day
const CYCLE_STOP = -0.02; // close the cycle at -2% equity
const TRAIL1_PEAK = 0.015; // after +1.5% ...
const TRAIL1_FLOOR = 0.005; // ... the floor is +0.5%
const TRAIL2_PEAK = 0.02; // after +2% ...
const TRAIL2_FLOOR = 0.012; // ... the floor is +1.2%
const MAX_CYCLES_PER_DAY = 4;
const FINAL_DAY_MAX_CYCLES = 2;
const COOLDOWN_MS = 10 * 60_000; // between profitable / timed-out cycles
const STOP_COOLDOWN_MS = 30 * 60_000; // longer after a cycle stop
const MAX_CONSECUTIVE_STOPS = 2; // two cycle stops in a row end the day
const MAX_CYCLE_MS = 5 * 3600_000; // unresolved after 5h: close, re-scan
const DAILY_BANK = 0.1; // +10% total on the UTC day: cash the rest of it
const DAILY_STOP = -0.04; // -4% on the UTC day: cash the rest of it

const FINAL_DAY = "2027-01-04";
const FLAT_FROM_MS = Date.parse("2027-01-04T21:30:00Z");
const RACE_END_MS = Date.parse("2027-01-04T21:54:00Z");
const HL_INFO_URL = "https://api.hyperliquid.xyz/info";
const PAPER_EQUITY_FALLBACK = 100_000; // dry-run sizing if account is unreadable

const argv: string[] = process.argv.slice(2);
const DRY_RUN = argv.includes("--dry-run");
const LIVE = argv.includes("--live") || DRY_RUN;

function flagValue(flag: string): string | null {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

const COMMIT8: string = (flagValue("--commit8") || process.env.RACE_COMMIT8 || "").toLowerCase();
const COMMIT8_OK = /^[0-9a-f]{8}$/.test(COMMIT8);
const HELPER: string =
  process.env.PREDICTED_HELPER ||
  join(homedir(), "workspace/custom-connectors/custom.predicted/bin/predicted.py");
const STATE_FILE: string =
  process.env.STATE_FILE || join(homedir(), ".merapi-momentum-v2-state.json");

// ------------------------------------------------------------------ helpers

function log(msg: string): void {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pct(x: number): string {
  return `${x >= 0 ? "+" : ""}${(x * 100).toFixed(2)}%`;
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function isFinalDay(day: string): boolean {
  return day === FINAL_DAY;
}

function cycleTargetFor(day: string): number {
  return isFinalDay(day) ? FINAL_DAY_CYCLE_TARGET : CYCLE_TARGET;
}

function maxCyclesFor(day: string): number {
  return isFinalDay(day) ? FINAL_DAY_MAX_CYCLES : MAX_CYCLES_PER_DAY;
}

// --------------------------------------------------------------- grader mode
// No network, no key, no log file: copy the bind file if it exists, exit 0.

function graderMain(): void {
  const botDir = process.env.MAKEFUN_BOT_DIR || ".";
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
  const src = join(botDir, "PREDICTED.json");
  mkdirSync(outDir, { recursive: true });
  if (!existsSync(src)) {
    log(`no PREDICTED.json in ${botDir}; nothing to copy`);
    return;
  }
  copyFileSync(src, join(outDir, "PREDICTED.json"));
  log(`copied PREDICTED.json -> ${join(outDir, "PREDICTED.json")}`);
}

// --------------------------------------------------------------------- state
// Persisted after every mutation so a restart never double-stacks a cycle,
// re-counts a finished cycle, or reuses an order counter value.

interface State {
  counter: number; // last <n> used in mf1.<commit8>.<n>
  day: string; // UTC day the daily fields belong to
  dayStartEquity: number;
  cyclesDone: number; // cycles closed today (target, trailing, stop, timeout)
  consecutiveStops: number;
  doneDay: string; // UTC day already banked/stopped: cash for the rest of it
  cooldownUntil: number; // epoch ms; no new cycle before this
  inCycle: boolean;
  symbol: string; // base, e.g. "SOL"
  side: string; // "buy" long / "sell" short
  cycleStartEquity: number;
  cycleStartAt: number; // epoch ms
  cyclePeakPct: number; // best cycle equity pct seen (drives trailing floor)
  firstPrice: number; // mark at slice 1 (adverse-halt reference)
  slicesPlaced: number;
  stackingDone: boolean;
  sliceFailures: number;
  closingReason: string; // set while a close is in flight / to be resumed
  lastOrderAt: number; // epoch ms of the last order sent
}

function blankState(): State {
  return {
    counter: 0,
    day: "",
    dayStartEquity: 0,
    cyclesDone: 0,
    consecutiveStops: 0,
    doneDay: "",
    cooldownUntil: 0,
    inCycle: false,
    symbol: "",
    side: "",
    cycleStartEquity: 0,
    cycleStartAt: 0,
    cyclePeakPct: 0,
    firstPrice: 0,
    slicesPlaced: 0,
    stackingDone: false,
    sliceFailures: 0,
    closingReason: "",
    lastOrderAt: 0,
  };
}

function loadState(): State {
  try {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf8")) as Partial<State>;
    return { ...blankState(), ...raw };
  } catch {
    return blankState();
  }
}

function saveState(state: State): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + "\n");
}

function clearCycle(state: State): void {
  state.inCycle = false;
  state.symbol = "";
  state.side = "";
  state.cycleStartEquity = 0;
  state.cycleStartAt = 0;
  state.cyclePeakPct = 0;
  state.firstPrice = 0;
  state.slicesPlaced = 0;
  state.stackingDone = false;
  state.sliceFailures = 0;
  state.closingReason = "";
}

// ------------------------------------------------------------ predicted helper
// The helper prints [httpStatus, body] as JSON; post-order reads the order
// JSON from stdin. notional/qty are decimal strings.

interface HelperReply {
  status: number;
  body: Record<string, unknown>;
}

function callHelper(command: string, payload?: Record<string, unknown>): HelperReply {
  const res = spawnSync("python3", [HELPER, command], {
    input: payload ? JSON.stringify(payload) : "",
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.error) throw new Error(`helper ${command} did not run: ${res.error.message}`);
  const text = (res.stdout || "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`helper ${command} returned unparseable output: ${text.slice(0, 200)}`);
  }
  const pair = parsed as [number, Record<string, unknown>];
  return { status: Number(pair[0]), body: pair[1] ?? {} };
}

function fetchEquity(): number {
  const { status, body } = callHelper("account");
  if (status !== 200) {
    throw new Error(`account status ${status}: ${JSON.stringify(body).slice(0, 200)}`);
  }
  const equity = Number(body["equity"]);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`bad equity in account reply: ${String(body["equity"])}`);
  }
  return equity;
}

interface Position {
  symbol: string; // full venue symbol, e.g. "SOL-PERP.HYPERLIQUID"
  long: boolean;
  qty: number; // absolute base quantity, 0 if the payload does not say
  notional: number; // absolute USD value, 0 if the payload does not say
}

function firstNumber(obj: Record<string, unknown>, names: string[]): number {
  for (const name of names) {
    const v = Number(obj[name]);
    if (Number.isFinite(v) && v !== 0) return v;
  }
  return 0;
}

function fetchPositions(): Position[] {
  const { status, body } = callHelper("positions");
  if (status !== 200) throw new Error(`positions status ${status}`);
  const items = Array.isArray(body["items"]) ? (body["items"] as Record<string, unknown>[]) : [];
  const out: Position[] = [];
  for (const item of items) {
    const symbol = String(item["symbol"] ?? "");
    if (!symbol) continue;
    const qtySigned = firstNumber(item, ["qty", "quantity", "size", "position_qty", "amount"]);
    const sideText = String(item["side"] ?? item["direction"] ?? "").toLowerCase();
    out.push({
      symbol,
      long: qtySigned !== 0 ? qtySigned > 0 : sideText !== "short" && sideText !== "sell",
      qty: Math.abs(qtySigned),
      notional: Math.abs(
        firstNumber(item, ["notional", "market_value", "net_market_value", "value", "position_value"]),
      ),
    });
  }
  return out;
}

// A position worth less than this is dust, not a position to keep closing.
function isDust(pos: Position, equity: number, markets: Map<string, Market>): boolean {
  const mark = markets.get(pos.symbol.split("-")[0])?.markPx ?? 0;
  const value = pos.notional > 0 ? pos.notional : pos.qty > 0 && mark > 0 ? pos.qty * mark : -1;
  return value >= 0 && value < Math.max(10, equity * 0.0001);
}

// ------------------------------------------------------------- market scanning

interface Market {
  base: string;
  markPx: number;
  return24h: number;
  volume24h: number;
  score: number; // |return24h| * log(volume24h)
}

async function hlInfo(payload: Record<string, unknown>): Promise<unknown> {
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
  const data = (await hlInfo({ type: "metaAndAssetCtxs" })) as [
    { universe: { name: string }[] },
    Record<string, string>[],
  ];
  const out = new Map<string, Market>();
  const universe = data[0].universe;
  const ctxs = data[1];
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

// Trend return over the last one-to-two candles of the given interval:
// latest close versus the open of the candle before it. Using two candles
// keeps the sign from flipping on a just-opened, barely-moved candle.
// Returns null when the candle call fails or the data is unusable; the
// caller treats null as "not confirmed" and skips the name, because the
// 4h + 1h confirmation is mandatory in v2 (no 24h-only fallback).
async function candleTrend(base: string, interval: string, windowMs: number): Promise<number | null> {
  try {
    const now = Date.now();
    const candles = (await hlInfo({
      type: "candleSnapshot",
      req: { coin: base, interval, startTime: now - windowMs, endTime: now },
    })) as Record<string, string>[];
    if (!Array.isArray(candles) || candles.length === 0) return null;
    const last = candles[candles.length - 1];
    const anchor = candles.length >= 2 ? candles[candles.length - 2] : last;
    const open = Number(anchor["o"]);
    const close = Number(last["c"]);
    if (!(open > 0) || !(close > 0)) return null;
    return close / open - 1;
  } catch (err) {
    log(`candleSnapshot ${base} ${interval} failed (${String(err)}); trend unconfirmed`);
    return null;
  }
}

interface Pick {
  market: Market;
  side: string; // "buy" long / "sell" short
  trend4h: number;
  trend1h: number;
}

function rankedCandidates(markets: Map<string, Market>): Market[] {
  return [...markets.values()]
    .filter(
      (m) =>
        Math.abs(m.return24h) >= MIN_ABS_RETURN_24H &&
        Math.abs(m.return24h) <= MAX_ABS_RETURN_24H &&
        m.volume24h >= MIN_VOLUME_24H,
    )
    .sort((a, b) => b.score - a.score);
}

// Strongest momentum in either direction whose 4h AND 1h trends agree with
// the 24h direction. Null when nothing qualifies: stay in cash, re-scan.
async function scanPick(markets: Map<string, Market>): Promise<Pick | null> {
  const ranked = rankedCandidates(markets).slice(0, TREND_CANDIDATES);
  for (const market of ranked) {
    const direction = Math.sign(market.return24h);
    const trend4h = await candleTrend(market.base, "4h", 9 * 3600_000);
    if (trend4h === null || Math.sign(trend4h) !== direction) {
      log(
        `skip ${market.base}: 24h ${pct(market.return24h)} but 4h trend ` +
          `${trend4h === null ? "unconfirmed" : pct(trend4h)}`,
      );
      continue;
    }
    const trend1h = await candleTrend(market.base, "1h", 3 * 3600_000);
    if (trend1h === null || Math.sign(trend1h) !== direction) {
      log(
        `skip ${market.base}: 24h ${pct(market.return24h)} 4h ${pct(trend4h)} ` +
          `but 1h trend ${trend1h === null ? "unconfirmed" : pct(trend1h)}`,
      );
      continue;
    }
    return { market, side: direction > 0 ? "buy" : "sell", trend4h, trend1h };
  }
  return null;
}

// --------------------------------------------------------------------- orders

function orderTag(state: State): string {
  state.counter += 1;
  saveState(state); // burn the number before sending: never reuse after a crash
  return `mf1.${COMMIT8}.${state.counter}`;
}

// Send one market slice, honouring the >=65s gap. True when accepted (2xx).
async function sendSlice(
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
    client_order_id: orderTag(state),
  };
  const wait = state.lastOrderAt + ORDER_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  state.lastOrderAt = Date.now();
  saveState(state);
  const { status, body } = callHelper("post-order", order);
  log(`post-order ${JSON.stringify(order)} -> ${status} ${JSON.stringify(body).slice(0, 300)}`);
  return status >= 200 && status < 300;
}

// Close every open position in slices of at most 24.5% of equity.
// Returns true only when the venue then reports flat (dust aside), so the
// caller can count the cycle exactly once and only after it really ended.
async function closeEverything(
  state: State,
  equity: number,
  markets: Map<string, Market>,
): Promise<boolean> {
  const sliceCap = SLICE_FRACTION * equity;
  for (const pos of fetchPositions()) {
    if (isDust(pos, equity, markets)) continue;
    const mark = markets.get(pos.symbol.split("-")[0])?.markPx ?? 0;
    let remaining =
      pos.notional > 0 ? pos.notional : pos.qty > 0 && mark > 0 ? pos.qty * mark : 0;
    if (remaining <= 0) {
      // Size not in the payload: bound it by what this cycle stacked.
      remaining = Math.max(state.slicesPlaced, 1) * sliceCap;
      log(`close ${pos.symbol}: size unknown, assuming notional ${remaining.toFixed(2)}`);
    }
    const closeSide = pos.long ? "sell" : "buy";
    while (remaining > 0.01) {
      const slice = Math.min(sliceCap, remaining);
      const ok = await sendSlice(state, pos.symbol, closeSide, "close", slice);
      if (!ok) {
        log(`close ${pos.symbol}: slice rejected; will resume closing next tick`);
        return false;
      }
      remaining -= slice;
    }
    log(`close ${pos.symbol}: slices sent`);
  }
  const left = fetchPositions().filter((p) => !isDust(p, equity, markets));
  if (left.length > 0) {
    log(`close: still holding ${left.map((p) => p.symbol).join(", ")}; will resume next tick`);
    return false;
  }
  return true;
}

// ------------------------------------------------------------- cycle bookkeeping

// Finish a cycle whose close is confirmed flat: count it once, set the
// cooldown, and end the day when the cycle budget or stop streak says so.
function finishCycle(state: State, day: string, reason: string, cyclePct: number): void {
  state.cyclesDone += 1;
  if (reason === "cycle-stop") {
    state.consecutiveStops += 1;
  } else if (cyclePct > 0) {
    state.consecutiveStops = 0;
  }
  const cooldown = reason === "cycle-stop" ? STOP_COOLDOWN_MS : COOLDOWN_MS;
  state.cooldownUntil = Date.now() + cooldown;
  log(
    `cycle ${state.cyclesDone}/${maxCyclesFor(day)} closed (${reason}) at ${pct(cyclePct)}; ` +
      `consecutive stops ${state.consecutiveStops}, cooldown ${cooldown / 60_000} min`,
  );
  clearCycle(state);
  if (state.cyclesDone >= maxCyclesFor(day) || state.consecutiveStops >= MAX_CONSECUTIVE_STOPS) {
    state.doneDay = day;
    log(`day ${day} finished (cycles ${state.cyclesDone}, stops ${state.consecutiveStops}); cash`);
  }
  saveState(state);
}

// Close the current cycle (or resume an interrupted close) and, once flat,
// finish its bookkeeping. Returns false while the close is still pending.
async function closeCycle(
  state: State,
  day: string,
  equity: number,
  markets: Map<string, Market>,
  reason: string,
): Promise<boolean> {
  if (state.closingReason !== reason) {
    state.closingReason = reason;
    state.stackingDone = true;
    saveState(state);
  }
  const flat = await closeEverything(state, equity, markets);
  if (!flat) return false;
  let cyclePct = state.cycleStartEquity > 0 ? equity / state.cycleStartEquity - 1 : 0;
  try {
    const after = fetchEquity();
    if (state.cycleStartEquity > 0) cyclePct = after / state.cycleStartEquity - 1;
  } catch (err) {
    log(`equity re-read after close failed (${String(err)}); using pre-close equity`);
  }
  finishCycle(state, day, reason, cyclePct);
  return true;
}

function trailingFloor(peakPct: number): number | null {
  if (peakPct >= TRAIL2_PEAK) return TRAIL2_FLOOR;
  if (peakPct >= TRAIL1_PEAK) return TRAIL1_FLOOR;
  return null;
}

// --------------------------------------------------------------------- dry run
// Scan and print the pick plus the first-slice plan. Sends no order and
// writes no state; equity is read for sizing when available.

async function dryRunMain(): Promise<void> {
  if (!COMMIT8_OK) {
    log("dry-run: no valid 8-hex commit8 set; the printed tag uses a placeholder");
  }
  const markets = await fetchMarkets();
  const ranked = rankedCandidates(markets);
  log(
    `scan: ${markets.size} universe names, ${ranked.length} pass ` +
      `|24h| in [${MIN_ABS_RETURN_24H * 100}%, ${MAX_ABS_RETURN_24H * 100}%] and volume filter`,
  );
  for (const m of ranked.slice(0, TREND_CANDIDATES)) {
    log(
      `  candidate ${m.base} 24h ${pct(m.return24h)} vol $${(m.volume24h / 1e6).toFixed(1)}M ` +
        `mark ${m.markPx} score ${m.score.toFixed(4)} -> ${m.return24h >= 0 ? "long" : "short"}`,
    );
  }
  const pick = await scanPick(markets);
  if (!pick) {
    log("DRY-RUN: no name passes 24h + 4h + 1h trend confirmation; would stay in cash and re-scan");
    return;
  }
  let equity = PAPER_EQUITY_FALLBACK;
  try {
    equity = fetchEquity();
  } catch (err) {
    log(`dry-run: account unreadable (${String(err)}); sizing on paper ${equity}`);
  }
  const day = utcDay(new Date());
  const firstSlice = {
    symbol: `${pick.market.base}-PERP.HYPERLIQUID`,
    asset_class: "crypto",
    side: pick.side,
    type: "market",
    time_in_force: "day",
    notional: (SLICE_FRACTION * equity).toFixed(2),
    position_effect: "open",
    client_order_id: `mf1.${COMMIT8_OK ? COMMIT8 : "dryrun00"}.<n>`,
  };
  log(
    `DRY-RUN pick ${pick.market.base} ${pick.side === "buy" ? "LONG" : "SHORT"} ` +
      `24h ${pct(pick.market.return24h)} 4h ${pct(pick.trend4h)} 1h ${pct(pick.trend1h)} ` +
      `vol $${(pick.market.volume24h / 1e6).toFixed(1)}M mark ${pick.market.markPx} ` +
      `score ${pick.market.score.toFixed(4)}`,
  );
  log(`DRY-RUN first slice would post-order ${JSON.stringify(firstSlice)} (nothing sent)`);
  log(
    `DRY-RUN plan: stack ${MAX_SLICES} slices x ${(SLICE_FRACTION * 100).toFixed(1)}% of equity ` +
      `${equity.toFixed(2)} (gross ~${(MAX_SLICES * SLICE_FRACTION).toFixed(1)}x), >=65s apart, ` +
      `halt stacking if >0.8% adverse; close all at cycle ${pct(cycleTargetFor(day))}, ` +
      `trailing floors +0.5% after +1.5% / +1.2% after +2%, cycle stop -2%; ` +
      `cooldown 10 min (30 min after a stop), max ${maxCyclesFor(day)} cycles today, ` +
      `bank day at +10%, stop day at -4%, two cycle stops end the day; ` +
      `flat from 2027-01-04 21:30 UTC`,
  );
}

// --------------------------------------------------------------------- live loop

async function liveMain(): Promise<void> {
  if (!COMMIT8_OK) {
    // Never trade untagged: exit so the operator sets the commit8 of the
    // submitted commit and restarts.
    log("refusing live orders: --commit8 / RACE_COMMIT8 is not exactly 8 hex chars");
    process.exitCode = 2;
    return;
  }
  const state = loadState();
  log(
    `live v2 start commit8=${COMMIT8} counter=${state.counter} day=${state.day || "-"} ` +
      `cyclesDone=${state.cyclesDone} inCycle=${state.inCycle} state=${STATE_FILE}`,
  );

  for (;;) {
    try {
      const now = new Date();
      const day = utcDay(now);
      if (now.getTime() >= RACE_END_MS) {
        log("race window over; exiting");
        return;
      }
      const equity = fetchEquity();
      const markets = await fetchMarkets();

      // New UTC day (or first start): reset the daily budget. A cycle left
      // open overnight keeps its own start equity; only the day resets.
      // DAY_START_EQUITY lets the operator seed the true day-start equity
      // when v2 takes over mid-day from an earlier bot.
      if (state.day !== day) {
        const seeded = Number(process.env.DAY_START_EQUITY || "");
        state.day = day;
        state.dayStartEquity = seeded > 0 ? seeded : equity;
        state.cyclesDone = 0;
        state.consecutiveStops = 0;
        if (state.doneDay !== day) state.doneDay = "";
        saveState(state);
        log(`new UTC day ${day}: day-start equity ${state.dayStartEquity.toFixed(2)}`);
      }
      const dayPct = equity / state.dayStartEquity - 1;
      const cyclePct =
        state.inCycle && state.cycleStartEquity > 0 ? equity / state.cycleStartEquity - 1 : 0;
      if (state.inCycle && cyclePct > state.cyclePeakPct) {
        state.cyclePeakPct = cyclePct;
        saveState(state);
      }
      log(
        `equity ${equity.toFixed(2)} day ${pct(dayPct)} cycles ${state.cyclesDone}/` +
          `${maxCyclesFor(day)} stops ${state.consecutiveStops} ` +
          (state.inCycle
            ? `cycle ${state.symbol} ${state.side === "buy" ? "long" : "short"} ${pct(cyclePct)} ` +
              `peak ${pct(state.cyclePeakPct)} slices ${state.slicesPlaced}/${MAX_SLICES}`
            : `flat${state.cooldownUntil > Date.now() ? " (cooldown)" : ""}`) +
          ` doneDay=${state.doneDay || "-"}`,
      );

      // Forced flat ahead of the deadline, whatever the cycle is doing.
      if (now.getTime() >= FLAT_FROM_MS) {
        log("2027-01-04 21:30 UTC reached: flattening everything");
        const flat = await closeEverything(state, equity, markets);
        if (flat) {
          clearCycle(state);
          state.doneDay = day;
          saveState(state);
          log("flat for the deadline; exiting");
          return;
        }
        await sleep(TICK_MS);
        continue;
      }

      // Resume an interrupted close before anything else.
      if (state.inCycle && state.closingReason) {
        await closeCycle(state, day, equity, markets, state.closingReason);
        await sleep(TICK_MS);
        continue;
      }

      // Daily bank / daily stop: close everything, cash the rest of the day.
      if (state.doneDay !== day && (dayPct >= DAILY_BANK || dayPct <= DAILY_STOP)) {
        log(
          `daily ${dayPct >= DAILY_BANK ? "bank" : "stop"} hit at ${pct(dayPct)} ` +
            `(bank +10%, stop -4%); closing everything`,
        );
        const flat = await closeEverything(state, equity, markets);
        if (flat) {
          if (state.inCycle) finishCycle(state, day, "daily-exit", cyclePct);
          state.doneDay = day;
          saveState(state);
          log(`cash for the rest of ${day}`);
        }
        await sleep(TICK_MS);
        continue;
      }
      if (state.doneDay === day) {
        await sleep(TICK_MS);
        continue;
      }

      // In a cycle: exits first, then stacking.
      if (state.inCycle) {
        const floor = trailingFloor(state.cyclePeakPct);
        const ageMs = Date.now() - state.cycleStartAt;
        let exitReason = "";
        if (cyclePct <= CYCLE_STOP) exitReason = "cycle-stop";
        else if (cyclePct >= cycleTargetFor(day)) exitReason = "cycle-target";
        else if (floor !== null && cyclePct <= floor) exitReason = "trailing-floor";
        else if (state.cycleStartAt > 0 && ageMs >= MAX_CYCLE_MS) exitReason = "cycle-timeout";
        if (exitReason) {
          log(
            `cycle exit (${exitReason}) at ${pct(cyclePct)} peak ${pct(state.cyclePeakPct)} ` +
              `floor ${floor === null ? "-" : pct(floor)} age ${(ageMs / 3600_000).toFixed(1)}h`,
          );
          await closeCycle(state, day, equity, markets, exitReason);
          await sleep(TICK_MS);
          continue;
        }

        // Stack the next slice unless price ran against slice 1.
        if (!state.stackingDone && state.slicesPlaced < MAX_SLICES) {
          const market = markets.get(state.symbol);
          if (market && state.slicesPlaced > 0 && state.firstPrice > 0) {
            const move = market.markPx / state.firstPrice - 1;
            const adverse = state.side === "buy" ? -move : move;
            if (adverse > ADVERSE_HALT) {
              state.stackingDone = true;
              saveState(state);
              log(
                `stacking halted: ${state.symbol} moved ${pct(move)} from slice 1 ` +
                  `(${state.firstPrice} -> ${market.markPx}); holding the partial stack`,
              );
            }
          }
          if (!state.stackingDone) {
            const notional = SLICE_FRACTION * equity;
            const ok = await sendSlice(
              state,
              `${state.symbol}-PERP.HYPERLIQUID`,
              state.side,
              "open",
              notional,
            );
            if (ok) {
              state.slicesPlaced += 1;
              state.sliceFailures = 0;
              if (state.slicesPlaced === 1 && market) state.firstPrice = market.markPx;
              if (state.slicesPlaced >= MAX_SLICES) state.stackingDone = true;
              saveState(state);
              log(
                `slice ${state.slicesPlaced}/${MAX_SLICES} placed, notional ${notional.toFixed(2)}`,
              );
            } else {
              state.sliceFailures += 1;
              if (state.sliceFailures >= MAX_SLICE_FAILURES) {
                state.stackingDone = true;
                log("stacking abandoned after repeated slice rejections; holding partial stack");
              } else {
                log(`slice rejected (${state.sliceFailures}/${MAX_SLICE_FAILURES}); retry next tick`);
              }
              saveState(state);
            }
          }
        }
        await sleep(TICK_MS);
        continue;
      }

      // Flat: respect the day budget and the cooldown, then re-scan.
      if (state.cyclesDone >= maxCyclesFor(day) || state.consecutiveStops >= MAX_CONSECUTIVE_STOPS) {
        state.doneDay = day;
        saveState(state);
        log(`day ${day} budget spent; cash`);
        await sleep(TICK_MS);
        continue;
      }
      if (state.cooldownUntil > Date.now()) {
        await sleep(TICK_MS);
        continue;
      }

      // Reconcile before opening anything: a position we did not record
      // (restart with lost state, or a hand-over from the v1 bot) is adopted
      // as the current cycle and never stacked on top of.
      const open = fetchPositions().filter((p) => !isDust(p, equity, markets));
      if (open.length > 0) {
        const pos = open[0];
        state.inCycle = true;
        state.symbol = pos.symbol.split("-")[0];
        state.side = pos.long ? "buy" : "sell";
        state.cycleStartEquity = state.dayStartEquity > 0 ? state.dayStartEquity : equity;
        state.cycleStartAt = Date.now();
        state.cyclePeakPct = Math.max(0, equity / state.cycleStartEquity - 1);
        state.firstPrice = markets.get(state.symbol)?.markPx ?? 0;
        state.slicesPlaced = MAX_SLICES;
        state.stackingDone = true;
        saveState(state);
        log(
          `adopted existing position ${pos.symbol} ${pos.long ? "long" : "short"} as current ` +
            `cycle (no stacking on top); cycle start equity ${state.cycleStartEquity.toFixed(2)}`,
        );
        await sleep(TICK_MS);
        continue;
      }

      const pick = await scanPick(markets);
      if (!pick) {
        log("no candidate passes 24h + 4h + 1h confirmation; cash, re-scan next tick");
        await sleep(TICK_MS);
        continue;
      }
      state.inCycle = true;
      state.symbol = pick.market.base;
      state.side = pick.side;
      state.cycleStartEquity = equity;
      state.cycleStartAt = Date.now();
      state.cyclePeakPct = 0;
      state.firstPrice = pick.market.markPx;
      state.slicesPlaced = 0;
      state.stackingDone = false;
      state.sliceFailures = 0;
      state.closingReason = "";
      saveState(state);
      log(
        `cycle ${state.cyclesDone + 1} pick ${state.symbol} ` +
          `${state.side === "buy" ? "LONG" : "SHORT"} 24h ${pct(pick.market.return24h)} ` +
          `4h ${pct(pick.trend4h)} 1h ${pct(pick.trend1h)} ` +
          `vol $${(pick.market.volume24h / 1e6).toFixed(1)}M mark ${pick.market.markPx} ` +
          `score ${pick.market.score.toFixed(4)}`,
      );
      // First slice goes out immediately through the stacking path on the
      // next iteration (no tick sleep), keeping one code path for slices.
      continue;
    } catch (err) {
      // Transient helper/market errors must never kill the bot mid-cycle.
      log(`iteration error (continuing): ${err instanceof Error ? err.message : String(err)}`);
    }
    await sleep(TICK_MS);
  }
}

// --------------------------------------------------------------------- main

if (DRY_RUN) {
  dryRunMain().catch((err) => {
    log(`dry-run failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
} else if (LIVE) {
  liveMain().catch((err) => {
    log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
} else {
  graderMain();
}
