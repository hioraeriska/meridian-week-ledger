// Meridian Week Equities — live US equities bot for predicted.gg.
//
// Five NYSE sessions (23, 24 early close, 28, 29, 30 Dec 2026), scored by
// annualized MPPM at gamma 10, so the design prizes steady small gains over
// variance: a liquid five-name basket, exposure scaled by the intraday SPY
// trend, relative-strength tilts inside the basket, staged tranche entries,
// a hard intraday drawdown stop, profit trim, late-day de-risking, and a
// full flatten ten minutes before every close. Every race order is tagged
// mf1.<commit8>.<n> with a persisted monotonic counter.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const API = process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const COMMIT8 = process.env.RACE_COMMIT8 ?? "";
const STATE_PATH =
  process.env.BOT_STATE ??
  join(dirname(fileURLToPath(import.meta.url)), "bot-state.json");
const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

if (!/^[0-9a-f]{8}$/.test(COMMIT8)) {
  console.error("RACE_COMMIT8 must be the first 8 hex chars of the submitted commit");
  process.exit(1);
}

function loadKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const file = process.env.AGENT_FILE;
  if (file) {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    if (parsed.api_key) return parsed.api_key;
  }
  throw new Error("set CT_API_KEY or AGENT_FILE");
}
const KEY = loadKey();

// Basket: index ballast first, single names sized so one earnings-style
// jump cannot dominate the week. Weights are tilted live, never replaced.
const BASKET = [
  { symbol: "SPY", base: 0.34 },
  { symbol: "QQQ", base: 0.26 },
  { symbol: "AAPL", base: 0.14 },
  { symbol: "MSFT", base: 0.13 },
  { symbol: "NVDA", base: 0.13 },
];

// Session calendar in New York minutes-from-midnight for the close.
const SESSIONS = {
  "2026-12-23": 16 * 60,
  "2026-12-24": 13 * 60,
  "2026-12-28": 16 * 60,
  "2026-12-29": 16 * 60,
  "2026-12-30": 16 * 60,
};
const OPEN_MIN = 9 * 60 + 30;
const TRANCHES = ["09:40", "10:15", "11:00", "12:00", "13:30", "14:30"];

const DD_STOP = 0.007; // flatten + halt the day at -0.7% from day start/peak
const TRIM_AT = 0.005; // above +0.5% on the day, cap exposure hard
const TRIM_CAP = 0.18;
const LATE_CAP = 0.15; // exposure cap inside the last 45 minutes

let state = { seq: 0, done: {}, day: null, dayStart: null, peak: null, halted: false };
if (existsSync(STATE_PATH)) {
  try {
    state = { ...state, ...JSON.parse(readFileSync(STATE_PATH, "utf8")) };
  } catch {
    console.error("state file unreadable, starting from a clean counter");
  }
}
function saveState() {
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}
function log(message) {
  console.log(`${new Date().toISOString()} ${message}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clamp = (value, lo, hi) => Math.min(hi, Math.max(lo, value));

async function api(path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      authorization: `Bearer ${KEY}`,
      "content-type": "application/json",
      "user-agent": UA,
      ...(options.headers ?? {}),
    },
  });
  const text = await response.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text.slice(0, 200) };
  }
  if (!response.ok) {
    throw new Error(`${options.method ?? "GET"} ${path} -> ${response.status} ${text.slice(0, 200)}`);
  }
  return body;
}

async function getJson(path) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await api(path);
    } catch (error) {
      lastError = error;
      await sleep(1500 * (attempt + 1));
    }
  }
  throw lastError;
}

async function placeOrder(order) {
  state.seq += 1;
  const tagged = { ...order, client_order_id: `mf1.${COMMIT8}.${state.seq}` };
  saveState();
  // The tag doubles as the idempotency key, so one retry of the identical
  // body after a network failure can never double-fill.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await api("/v1/orders", {
        method: "POST",
        body: JSON.stringify(tagged),
      });
      const placed = result.order ?? result;
      log(
        `order ${tagged.client_order_id} ${tagged.side} ${tagged.qty} ${tagged.symbol}` +
          ` -> ${placed.status ?? "accepted"} ${placed.id ?? ""}`,
      );
      return placed;
    } catch (error) {
      if (attempt === 1) {
        log(`order ${tagged.client_order_id} failed: ${error.message}`);
        return null;
      }
      await sleep(2000);
    }
  }
  return null;
}

function positionQty(items, symbol) {
  const row = items.find((item) => item.symbol === symbol);
  if (!row) return 0;
  const qty = Number(row.qty ?? row.quantity ?? row.shares ?? 0);
  return Number.isFinite(qty) ? qty : 0;
}

async function fetchPositions() {
  const body = await getJson("/v1/positions");
  return Array.isArray(body.items) ? body.items : [];
}

async function fetchEquity() {
  const account = await getJson("/v1/account");
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error(`implausible equity reading: ${account.equity}`);
  }
  return equity;
}

// Intraday tape from Yahoo 5-minute bars: last price, session open, the
// average bar close so far today, and 30-minute momentum. predicted.gg
// serves no quotes, so sizing keys off this external feed while fills and
// equity always come from the venue itself.
async function fetchTape(symbol, todayKey) {
  const url =
    `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}` +
    `?range=5d&interval=5m&includePrePost=false`;
  const response = await fetch(url, { headers: { "user-agent": UA } });
  if (!response.ok) throw new Error(`tape ${symbol} -> ${response.status}`);
  const payload = await response.json();
  const result = payload.chart?.result?.[0];
  const stamps = result?.timestamp ?? [];
  const closes = result?.indicators?.quote?.[0]?.close ?? [];
  const opens = result?.indicators?.quote?.[0]?.open ?? [];
  const dayFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const bars = [];
  for (let i = 0; i < stamps.length; i += 1) {
    if (closes[i] == null) continue;
    const when = new Date(stamps[i] * 1000);
    if (dayFmt.format(when) !== todayKey) continue;
    bars.push({ open: opens[i] ?? closes[i], close: closes[i] });
  }
  if (bars.length === 0) throw new Error(`tape ${symbol}: no bars for ${todayKey}`);
  const last = bars[bars.length - 1].close;
  const open = bars[0].open;
  const average = bars.reduce((sum, bar) => sum + bar.close, 0) / bars.length;
  const halfHourAgo = bars[Math.max(0, bars.length - 7)].close;
  return {
    last,
    retOpen: last / open - 1,
    vsAverage: last / average - 1,
    momentum: last / halfHourAgo - 1,
  };
}

// Exposure follows the SPY tape: a weak or falling tape keeps the book
// mostly in cash (gamma 10 punishes variance), a confirmed uptrend earns
// up to 55% gross. Nothing here shorts or levers past the cap.
function targetExposure(spy, equity, minutesToClose) {
  const score = clamp(
    spy.retOpen * 100 * 0.6 + spy.vsAverage * 100 * 0.25 + spy.momentum * 100 * 0.15,
    -1.5,
    1.5,
  );
  let exposure = 0.08 + ((score + 1.5) / 3) * 0.47;
  if (spy.retOpen < -0.008) exposure = Math.min(exposure, 0.05);
  if (state.dayStart && equity > state.dayStart * (1 + TRIM_AT)) {
    exposure = Math.min(exposure, TRIM_CAP);
  }
  if (minutesToClose <= 45) exposure = Math.min(exposure, LATE_CAP);
  return exposure;
}

function tiltedWeights(tapes) {
  const spyRet = tapes.SPY.retOpen;
  const raw = BASKET.map(({ symbol, base }) => {
    const relative = (tapes[symbol].retOpen - spyRet) * 100; // pct points
    return { symbol, weight: Math.max(0.05, base + clamp(relative * 0.03, -0.06, 0.06)) };
  });
  const total = raw.reduce((sum, row) => sum + row.weight, 0);
  return raw.map((row) => ({ symbol: row.symbol, weight: row.weight / total }));
}

async function runTranche(label, todayKey, minutesToClose) {
  const equity = await fetchEquity();
  const positions = await fetchPositions();
  const tapes = {};
  for (const { symbol } of BASKET) {
    tapes[symbol] = await fetchTape(symbol, todayKey);
  }
  const exposure = targetExposure(tapes.SPY, equity, minutesToClose);
  const weights = tiltedWeights(tapes);
  log(
    `tranche ${label} equity=${equity.toFixed(2)} exposure=${(exposure * 100).toFixed(1)}%` +
      ` spy=${(tapes.SPY.retOpen * 100).toFixed(2)}%`,
  );
  for (const { symbol, weight } of weights) {
    const price = tapes[symbol].last;
    const targetShares = Math.floor((equity * exposure * weight) / price);
    const held = positionQty(positions, symbol);
    const delta = targetShares - held;
    if (delta === 0) continue;
    // Skip dust adjustments; a closing sale always goes through.
    if (Math.abs(delta * price) < 250 && targetShares !== 0) continue;
    const qty = delta > 0 ? delta : Math.min(-delta, held);
    if (qty <= 0) continue;
    await placeOrder({
      symbol,
      side: delta > 0 ? "buy" : "sell",
      type: "market",
      qty: String(qty),
      asset_class: "stock",
      time_in_force: "day",
    });
  }
}

async function flatten(reason) {
  const positions = await fetchPositions();
  let sold = 0;
  for (const item of positions) {
    const qty = Number(item.qty ?? item.quantity ?? item.shares ?? 0);
    if (!item.symbol || !Number.isFinite(qty) || qty <= 0) continue;
    if (item.asset_class && item.asset_class !== "stock") continue;
    const placed = await placeOrder({
      symbol: item.symbol,
      side: "sell",
      type: "market",
      qty: String(qty),
      asset_class: "stock",
      time_in_force: "day",
    });
    if (placed) sold += 1;
  }
  log(`flatten (${reason}): ${sold} sell order(s)`);
}

function newYorkNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const get = (type) => parts.find((part) => part.type === type).value;
  return {
    dayKey: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: Number(get("hour")) * 60 + Number(get("minute")),
  };
}

async function tick() {
  const { dayKey, minutes } = newYorkNow();
  const closeMin = SESSIONS[dayKey];
  if (closeMin === undefined) return;
  if (state.day !== dayKey) {
    state.day = dayKey;
    state.dayStart = null;
    state.peak = null;
    state.halted = false;
    saveState();
    log(`session ${dayKey} close=${closeMin}min ET`);
  }
  if (minutes < OPEN_MIN || minutes >= closeMin) return;

  const equity = await fetchEquity();
  if (state.dayStart === null) {
    state.dayStart = equity;
    state.peak = equity;
    saveState();
    log(`day start equity=${equity.toFixed(2)}`);
  }
  state.peak = Math.max(state.peak ?? equity, equity);

  const drawdown = Math.min(
    equity / state.dayStart - 1,
    equity / state.peak - 1,
  );
  if (!state.halted && drawdown <= -DD_STOP) {
    state.halted = true;
    saveState();
    log(`drawdown stop ${(drawdown * 100).toFixed(2)}%: flattening and halting today`);
    await flatten("drawdown stop");
    return;
  }

  const minutesToClose = closeMin - minutes;
  const flatKey = `${dayKey} flatten`;
  if (minutesToClose <= 10 && !state.done[flatKey]) {
    state.done[flatKey] = true;
    saveState();
    await flatten("close-10m");
    return;
  }
  if (state.halted) return;

  for (const tranche of TRANCHES) {
    const [hour, minute] = tranche.split(":").map(Number);
    const trancheMin = hour * 60 + minute;
    if (trancheMin >= closeMin - 10) continue;
    const key = `${dayKey} ${tranche}`;
    if (minutes >= trancheMin && !state.done[key]) {
      state.done[key] = true;
      saveState();
      await runTranche(tranche, dayKey, minutesToClose);
    }
  }
  const lateKey = `${dayKey} late-trim`;
  if (minutesToClose <= 45 && minutesToClose > 10 && !state.done[lateKey]) {
    state.done[lateKey] = true;
    saveState();
    await runTranche("late-trim", dayKey, minutesToClose);
  }
}

log(`Meridian Week Equities bot up, seq ${state.seq}, tag mf1.${COMMIT8}.<n>`);
for (;;) {
  try {
    await tick();
  } catch (error) {
    log(`tick error: ${error.message}`);
  }
  await sleep(20000);
}
