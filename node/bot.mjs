// Steady Crypto Compass — live bot for predicted-crypto-week-02.
//
// Objective: maximize annualized MPPM(gamma=10) over UTC calendar-day splits
// (365 periods/year), ties broken by lower max drawdown; paid places require
// MPPM > 0 (beating cash par). Gamma 10 punishes variance hard (roughly a
// (gamma/2)*sigma^2 drag), so this bot trades small, diversified and steady
// instead of swinging for raw profit: eight Hyperliquid perpetuals, per-symbol
// caps of 2.5-7% of equity, a 22% gross cap, a 16% net cap, volatility
// scaling, drawdown brakes, a good-day lock-in, and a linear de-risk into the
// deadline so the last partial split carries no avoidable variance.
//
// Signal per symbol (hourly candles from Hyperliquid's public API, no key):
//   * EMA12 vs EMA48 trend, normalized by realized volatility
//   * 24h and 72h momentum, z-scored by realized volatility
//   * a blowoff guard that fades chasing a >2.5-sigma 6h move
//   * a small funding tilt (avoid paying crowded-side funding)
// Long and short are both taken; predicted.gg caps leverage at 5x and one
// liquidation floors the score, so gross exposure stays far below 1x equity.
//
// Orders: market orders on predicted.gg, asset_class "crypto", perpetuals
// only, every race order tagged client_order_id "mf1.<commit8>.<n>".
// The rebalance band keeps turnover (and fees) low while still producing the
// >=10 window fills the race requires.
//
// Environment (never commit keys):
//   CT_API_KEY    predicted.gg agent API key (required)
//   RACE_COMMIT8  first 8 hex chars of the submitted commit SHA (required)
//   PREDICTED_API_URL  default https://api.predicted.gg
//   POLL_SEC      seconds between cycles (default 300)
//   ONCE=1        single cycle, then exit (dry checks)
//   DRY_RUN=1     compute and log targets, place no orders
//   STATE_FILE    persistent state path (default ./bot-state.json)

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL = 'https://api.hyperliquid.xyz/info';
const DEADLINE = Date.parse('2027-01-04T21:54:00Z');
const DERISK_START = Date.parse('2027-01-04T09:54:00Z');
const FLAT_AT = Date.parse('2027-01-04T21:00:00Z');

// coin -> { cap: max |weight| as equity fraction, qtyStep, minQty }
// Symbols/min-qty verified against GET /v1/instruments?asset_class=crypto.
const UNIVERSE = {
  BTC:  { cap: 0.070, qtyStep: 0.00001, minQty: 0.00001 },
  ETH:  { cap: 0.060, qtyStep: 0.0001,  minQty: 0.0001 },
  SOL:  { cap: 0.050, qtyStep: 0.01,    minQty: 0.01 },
  HYPE: { cap: 0.040, qtyStep: 0.01,    minQty: 0.01 },
  ZEC:  { cap: 0.030, qtyStep: 0.01,    minQty: 0.01 },
  XRP:  { cap: 0.025, qtyStep: 1,       minQty: 1 },
  NEAR: { cap: 0.025, qtyStep: 0.1,     minQty: 0.1 },
  DOGE: { cap: 0.025, qtyStep: 1,       minQty: 1 },
};
const GROSS_CAP = 0.22;
const NET_CAP = 0.16;
const BAND_FRAC = 0.005;      // rebalance only past 0.5% of equity
const MIN_NOTIONAL = 300;     // USD; below this a fill is not worth the fee
const MAX_ORDERS_PER_DAY = 48;

const apiKey = process.env.CT_API_KEY?.trim();
const commit8 = (process.env.RACE_COMMIT8 || '').trim().toLowerCase();
if (!apiKey) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
const dryRun = process.env.DRY_RUN === '1';
const stateFile = resolve(process.env.STATE_FILE || './bot-state.json');

function loadState() {
  if (existsSync(stateFile)) {
    try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* fall through */ }
  }
  // seq starts at epoch seconds so a restart never reuses a client_order_id.
  return { seq: Math.floor(Date.now() / 1000), peakEquity: 0, dayKey: '', dayStartEquity: 0, ordersToday: 0, haltUntil: 0 };
}
function saveState(s) { writeFileSync(stateFile, JSON.stringify(s, null, 2)); }

async function venue(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`venue HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hyperliquid(body) {
  const res = await fetch(HL, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  return res.json();
}

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
function stdev(xs) {
  const m = mean(xs);
  return Math.sqrt(mean(xs.map((x) => (x - m) ** 2)));
}
function ema(xs, span) {
  const k = 2 / (span + 1);
  let e = xs[0];
  for (const x of xs.slice(1)) e = x * k + e * (1 - k);
  return e;
}

/** Signal in [-1, 1] plus daily volatility estimate for one coin. */
function signalFor(closes, fundingHourly) {
  if (closes.length < 80) return { signal: 0, dailyVol: 0.03 };
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const hourlyVol = Math.max(stdev(rets.slice(-72)), 1e-4);
  const dailyVol = hourlyVol * Math.sqrt(24);
  const last = closes[closes.length - 1];

  const trend = (ema(closes.slice(-96), 12) - ema(closes.slice(-96), 48)) / last;
  const trendScore = Math.tanh(trend / (1.2 * dailyVol));
  const mom24 = Math.log(last / closes[closes.length - 25]) / (dailyVol || 1);
  const mom72 = Math.log(last / closes[closes.length - 73]) / (dailyVol * Math.sqrt(3) || 1);
  let score = 0.5 * trendScore + 0.3 * Math.tanh(mom24) + 0.2 * Math.tanh(mom72);

  // Blowoff guard: do not chase a vertical 6h move; fade the signal instead.
  const move6 = Math.log(last / closes[closes.length - 7]);
  const z6 = move6 / (hourlyVol * Math.sqrt(6));
  if (Math.abs(z6) > 2.5) score *= 0.35;
  else if (Math.abs(z6) > 1.8) score *= 0.65;

  // Funding tilt: positive funding means longs pay shorts every hour.
  // 0.00125%/h (the usual cap) annualizes to ~11%/yr on notional; nudge
  // against the paying side, scaled so the cap funding moves score by 0.15.
  score -= clamp(fundingHourly / 0.0000125, -1, 1) * 0.15;

  // Saturate: raw scores cluster near 0.2, which would leave the book nearly
  // flat and short of the 10-fill gate; tanh(1.7x) maps a typical score to a
  // meaningful fraction of the per-symbol cap while keeping caps binding.
  return { signal: Math.tanh(1.7 * score), dailyVol };
}

function roundQty(qty, step) {
  const units = Math.floor(qty / step + 1e-9);
  const decimals = Math.max(0, -Math.floor(Math.log10(step)));
  return Number((units * step).toFixed(decimals));
}

async function cycle(state) {
  const now = Date.now();
  const [account, posList, mids, metaCtx] = await Promise.all([
    venue('/v1/account'),
    venue('/v1/positions'),
    hyperliquid({ type: 'allMids' }),
    hyperliquid({ type: 'metaAndAssetCtxs' }),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${account.equity}`);

  const funding = {};
  const [meta, ctxs] = metaCtx;
  meta.universe.forEach((u, i) => { funding[u.name] = Number(ctxs[i]?.funding ?? 0); });

  const positions = new Map();
  for (const p of posList.items ?? []) {
    positions.set(String(p.symbol), { qty: Number(p.qty), qtyText: String(p.qty) });
  }

  // Risk bookkeeping: peak drawdown and UTC-day loss brakes.
  state.peakEquity = Math.max(state.peakEquity, equity);
  const dayKey = new Date(now).toISOString().slice(0, 10);
  if (state.dayKey !== dayKey) {
    state.dayKey = dayKey;
    state.dayStartEquity = equity;
    state.ordersToday = 0;
  }
  const drawdown = state.peakEquity > 0 ? 1 - equity / state.peakEquity : 0;
  const dayLoss = state.dayStartEquity > 0 ? 1 - equity / state.dayStartEquity : 0;
  const dayGain = state.dayStartEquity > 0 ? equity / state.dayStartEquity - 1 : 0;
  let riskScale = 1;
  if (drawdown > 0.04 && now > state.haltUntil) {
    state.haltUntil = now + 12 * 3600_000;
    console.log(`[${new Date(now).toISOString()}] drawdown ${(drawdown * 100).toFixed(2)}% > 4%: halting 12h, going flat`);
  }
  if (now < state.haltUntil) riskScale = 0;
  else if (drawdown > 0.025) riskScale = 0.5;
  if (dayLoss > 0.015) riskScale = Math.min(riskScale, 0.5);
  // Good-day lock-in: after a strong UTC day, trim risk so the split that is
  // already won is not handed back to variance (MPPM gamma=10 rewards this).
  if (dayGain > 0.02) riskScale = Math.min(riskScale, 0.5);
  else if (dayGain > 0.012) riskScale = Math.min(riskScale, 0.75);

  // Deadline de-risk: scale targets linearly to zero into the final reading.
  let timeScale = 1;
  if (now >= FLAT_AT) timeScale = 0;
  else if (now > DERISK_START) timeScale = 1 - (now - DERISK_START) / (FLAT_AT - DERISK_START);

  // Targets per coin.
  const targets = {};
  const end = now;
  const start = now - 10 * 24 * 3600_000;
  for (const [coin, cfg] of Object.entries(UNIVERSE)) {
    const candles = await hyperliquid({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime: start, endTime: end },
    });
    const closes = (candles ?? []).map((c) => Number(c.c)).filter((x) => x > 0);
    const { signal, dailyVol } = signalFor(closes, funding[coin] ?? 0);
    const volScale = clamp(0.025 / dailyVol, 0.45, 1.25);
    targets[coin] = {
      weight: cfg.cap * signal * volScale * riskScale * timeScale,
      signal, dailyVol, price: Number(mids[coin]),
    };
  }
  // Portfolio caps: gross then net, scaled pro-rata.
  const gross = Object.values(targets).reduce((a, t) => a + Math.abs(t.weight), 0);
  if (gross > GROSS_CAP) for (const t of Object.values(targets)) t.weight *= GROSS_CAP / gross;
  const net = Object.values(targets).reduce((a, t) => a + t.weight, 0);
  if (Math.abs(net) > NET_CAP) for (const t of Object.values(targets)) t.weight *= NET_CAP / Math.abs(net);

  console.log(
    `[${new Date(now).toISOString()}] equity=${equity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% ` +
    `day=${(dayGain * 100).toFixed(2)}% risk=${riskScale} time=${timeScale.toFixed(2)} ` +
    Object.entries(targets).map(([c, t]) => `${c}:${(t.weight * 100).toFixed(1)}%`).join(' '),
  );

  for (const [coin, cfg] of Object.entries(UNIVERSE)) {
    const symbol = `${coin}-PERP.HYPERLIQUID`;
    const t = targets[coin];
    if (!Number.isFinite(t.price) || t.price <= 0) continue;
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentNotional = pos.qty * t.price;
    const targetNotional = t.weight * equity;
    const delta = targetNotional - currentNotional;
    const band = Math.max(BAND_FRAC * equity, 0.3 * Math.abs(targetNotional));
    const closing = targetNotional === 0 && pos.qty !== 0;
    if (!closing && Math.abs(delta) < band) continue;
    if (!closing && Math.abs(delta) < MIN_NOTIONAL) continue;
    if (state.ordersToday >= MAX_ORDERS_PER_DAY && !closing) {
      console.log(`  ${coin}: daily order cap reached, skipping`);
      continue;
    }

    const side = delta > 0 ? 'buy' : 'sell';
    let qty;
    if (closing || (pos.qty !== 0 && Math.sign(targetNotional) !== Math.sign(currentNotional) && Math.abs(delta) >= Math.abs(currentNotional))) {
      // Full close first (exact held qty); a flip re-opens next cycle.
      qty = Math.abs(pos.qty);
      if (qty < cfg.minQty) continue;
    } else {
      qty = roundQty(Math.abs(delta) / t.price, cfg.qtyStep);
      if (qty < cfg.minQty) continue;
    }
    const qtyText = closing || qty === Math.abs(pos.qty) ? String(Math.abs(pos.qty)) : String(qty);

    state.seq += 1;
    const clientOrderId = `mf1.${commit8}.${state.seq}`;
    const order = {
      client_order_id: clientOrderId,
      symbol,
      asset_class: 'crypto',
      side,
      type: 'market',
      qty: qtyText,
      time_in_force: 'gtc',
    };
    if (dryRun) {
      console.log(`  DRY ${side} ${qtyText} ${symbol} (~$${(qty * t.price).toFixed(0)}) id=${clientOrderId}`);
      continue;
    }
    try {
      const accepted = await venue('/v1/orders', { method: 'POST', body: JSON.stringify(order) });
      state.ordersToday += 1;
      const o = accepted.order ?? {};
      console.log(
        `  ${side} ${qtyText} ${symbol} (~$${(qty * t.price).toFixed(0)}) id=${clientOrderId} ` +
        `status=${o.status} filled=${o.filled_qty} fees=${o.fees}`,
      );
    } catch (err) {
      console.error(`  ${coin} order refused: ${err.message}`);
    }
    saveState(state);
  }
  saveState(state);
}

async function main() {
  const state = loadState();
  const pollSec = Math.max(60, Number(process.env.POLL_SEC) || 300);
  console.log(`Steady Crypto Compass starting: commit8=${commit8} poll=${pollSec}s dry=${dryRun} deadline=${new Date(DEADLINE).toISOString()}`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    if (Date.now() > DEADLINE + 3600_000) {
      console.log('race window over, exiting');
      break;
    }
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}

export { signalFor, roundQty, UNIVERSE };
