// Steady Crypto Compass
// ---------------------
// A seven-day crypto perpetuals strategy for predicted.gg, scored by
// annualized MPPM with gamma = 10 over UTC calendar-day splits. That metric
// charges roughly five times the daily variance against the mean, so the
// design goal is a smooth equity curve rather than a big directional bet:
// eight coins, small per-coin ceilings, a tight gross budget, and brakes
// that cut exposure after drawdowns or after a day that is already won.
//
// Each coin gets a score from three views of its hourly Hyperliquid candles:
// the gap between fast and slow exponential averages, the one-day drift, and
// the three-day drift. Every view is divided by recent realized volatility
// so a quiet coin and a wild coin are compared in sigma units. Two guards
// sit on top: a vertical six-hour move dampens the score instead of being
// chased, and hourly funding nudges the book away from the crowded side
// that pays to hold its position.
//
// Sizing multiplies the score by a per-coin ceiling and a volatility
// scaler, then the whole book is shrunk pro-rata until gross and net
// exposure fit their budgets. Exposure also tapers linearly over the last
// twelve hours and reaches zero before the deadline reading, so the final
// partial split is not decided by an overnight coin flip.
//
// Orders are market orders tagged mf1.<commit8>.<n>. A rebalance band and a
// minimum ticket keep fees from eating the edge, while the initial book and
// weekly drift still clear the ten-fill gate comfortably.
//
// Required environment: CT_API_KEY (predicted.gg agent key) and
// RACE_COMMIT8 (first eight hex chars of the submitted commit). Optional:
// PREDICTED_API_URL, POLL_SEC, ONCE=1, DRY_RUN=1, STATE_FILE.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const VENUE = (process.env.PREDICTED_API_URL ?? 'https://api.predicted.gg').replace(/\/+$/, '');
const CANDLES = 'https://api.hyperliquid.xyz/info';
const RACE_END_MS = Date.parse('2027-01-04T21:54:00Z');
const TAPER_FROM_MS = Date.parse('2027-01-04T09:54:00Z');
const FLAT_BY_MS = Date.parse('2027-01-04T21:00:00Z');

// [coin, ceiling as equity fraction, quantity step, minimum quantity]
// Steps and minimums mirror the venue instrument list for crypto perps.
const COINS = [
  ['BTC', 0.050, 0.00001, 0.00001],
  ['ETH', 0.045, 0.0001, 0.0001],
  ['SOL', 0.035, 0.01, 0.01],
  ['HYPE', 0.030, 0.01, 0.01],
  ['ZEC', 0.020, 0.01, 0.01],
  ['XRP', 0.015, 1, 1],
  ['NEAR', 0.015, 0.1, 0.1],
  ['DOGE', 0.015, 1, 1],
];
const GROSS_BUDGET = 0.16;
const NET_BUDGET = 0.12;
const BAND = 0.005;
const SMALLEST_TICKET_USD = 300;
const DAILY_ORDER_LIMIT = 48;

const key = (process.env.CT_API_KEY ?? '').trim();
const tag = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
if (!key) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(tag)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
const simulate = process.env.DRY_RUN === '1';
const statePath = resolve(process.env.STATE_FILE ?? './bot-state.json');

function readState() {
  if (existsSync(statePath)) {
    try { return JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* start fresh below */ }
  }
  // Seeding the counter with epoch seconds keeps order ids unique across restarts.
  return { counter: Math.floor(Date.now() / 1000), peak: 0, day: '', dayOpen: 0, sentToday: 0, pausedUntil: 0 };
}
function writeState(state) { writeFileSync(statePath, JSON.stringify(state, null, 2)); }

async function venueJson(path, init = {}) {
  const reply = await fetch(VENUE + path, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${key}` },
  });
  const text = await reply.text();
  if (!reply.ok) throw new Error(`venue ${reply.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

async function hlJson(payload) {
  const reply = await fetch(CANDLES, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!reply.ok) throw new Error(`hyperliquid ${reply.status}`);
  return reply.json();
}

const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const average = (values) => values.reduce((sum, v) => sum + v, 0) / values.length;
function dispersion(values) {
  const centre = average(values);
  return Math.sqrt(average(values.map((v) => (v - centre) ** 2)));
}
function smoothed(values, span) {
  const weight = 2 / (span + 1);
  let level = values[0];
  for (const v of values.slice(1)) level = v * weight + level * (1 - weight);
  return level;
}

// Score in [-1, 1] plus a daily volatility estimate, from hourly closes.
function assess(closes, fundingPerHour) {
  if (closes.length < 80) return { score: 0, dailyVol: 0.03 };
  const hourlyReturns = [];
  for (let i = 1; i < closes.length; i++) hourlyReturns.push(Math.log(closes[i] / closes[i - 1]));
  const hourlyVol = Math.max(dispersion(hourlyReturns.slice(-72)), 1e-4);
  const dailyVol = hourlyVol * Math.sqrt(24);
  const latest = closes[closes.length - 1];
  const recent = closes.slice(-96);

  const trendGap = (smoothed(recent, 12) - smoothed(recent, 48)) / latest;
  const trendView = Math.tanh(trendGap / (1.2 * dailyVol));
  const dayView = Math.tanh(Math.log(latest / closes[closes.length - 25]) / dailyVol);
  const threeDayView = Math.tanh(Math.log(latest / closes[closes.length - 73]) / (dailyVol * Math.sqrt(3)));
  let blended = 0.5 * trendView + 0.3 * dayView + 0.2 * threeDayView;

  const sixHourZ = Math.log(latest / closes[closes.length - 7]) / (hourlyVol * Math.sqrt(6));
  if (Math.abs(sixHourZ) > 2.5) blended *= 0.35;
  else if (Math.abs(sixHourZ) > 1.8) blended *= 0.65;

  // Funding at the usual cap is about 11% a year on notional; lean against paying it.
  blended -= clamp(fundingPerHour / 0.0000125, -1, 1) * 0.15;

  // Raw blends cluster near 0.2; stretching maps a typical reading to a
  // useful share of the ceiling while the ceilings still bind.
  return { score: Math.tanh(1.7 * blended), dailyVol };
}

function floorToStep(quantity, step) {
  const units = Math.floor(quantity / step + 1e-9);
  const places = Math.max(0, -Math.floor(Math.log10(step)));
  return Number((units * step).toFixed(places));
}

async function runCycle(state) {
  const now = Date.now();
  const [account, held, mids, metaAndCtx] = await Promise.all([
    venueJson('/v1/account'),
    venueJson('/v1/positions'),
    hlJson({ type: 'allMids' }),
    hlJson({ type: 'metaAndAssetCtxs' }),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error(`bad equity ${account.equity}`);

  const fundingByCoin = {};
  const [meta, contexts] = metaAndCtx;
  meta.universe.forEach((entry, index) => { fundingByCoin[entry.name] = Number(contexts[index]?.funding ?? 0); });

  const heldBySymbol = new Map();
  for (const position of held.items ?? []) {
    heldBySymbol.set(String(position.symbol), Number(position.qty));
  }

  state.peak = Math.max(state.peak, equity);
  const today = new Date(now).toISOString().slice(0, 10);
  if (state.day !== today) {
    state.day = today;
    state.dayOpen = equity;
    state.sentToday = 0;
  }
  const drawdown = state.peak > 0 ? 1 - equity / state.peak : 0;
  const dayChange = state.dayOpen > 0 ? equity / state.dayOpen - 1 : 0;

  let throttle = 1;
  if (drawdown > 0.04 && now > state.pausedUntil) {
    state.pausedUntil = now + 12 * 3600_000;
    console.log(`[${new Date(now).toISOString()}] drawdown ${(drawdown * 100).toFixed(2)}% past 4%: flat for 12h`);
  }
  if (now < state.pausedUntil) throttle = 0;
  else if (drawdown > 0.025) throttle = 0.5;
  if (dayChange < -0.015) throttle = Math.min(throttle, 0.5);
  if (dayChange > 0.02) throttle = Math.min(throttle, 0.5);
  else if (dayChange > 0.012) throttle = Math.min(throttle, 0.75);

  let taper = 1;
  if (now >= FLAT_BY_MS) taper = 0;
  else if (now > TAPER_FROM_MS) taper = 1 - (now - TAPER_FROM_MS) / (FLAT_BY_MS - TAPER_FROM_MS);

  const wanted = new Map();
  for (const [coin, ceiling] of COINS) {
    const candles = await hlJson({
      type: 'candleSnapshot',
      req: { coin, interval: '1h', startTime: now - 10 * 24 * 3600_000, endTime: now },
    });
    const closes = (candles ?? []).map((candle) => Number(candle.c)).filter((price) => price > 0);
    const { score, dailyVol } = assess(closes, fundingByCoin[coin] ?? 0);
    const volScaler = clamp(0.025 / dailyVol, 0.45, 1.25);
    wanted.set(coin, {
      weight: ceiling * score * volScaler * throttle * taper,
      price: Number(mids[coin]),
    });
  }

  const gross = [...wanted.values()].reduce((sum, w) => sum + Math.abs(w.weight), 0);
  if (gross > GROSS_BUDGET) for (const w of wanted.values()) w.weight *= GROSS_BUDGET / gross;
  const net = [...wanted.values()].reduce((sum, w) => sum + w.weight, 0);
  if (Math.abs(net) > NET_BUDGET) for (const w of wanted.values()) w.weight *= NET_BUDGET / Math.abs(net);

  const summary = [...wanted.entries()].map(([coin, w]) => `${coin}:${(w.weight * 100).toFixed(1)}%`).join(' ');
  console.log(`[${new Date(now).toISOString()}] equity=${equity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% day=${(dayChange * 100).toFixed(2)}% throttle=${throttle} taper=${taper.toFixed(2)} ${summary}`);

  for (const [coin, , step, minimum] of COINS) {
    const symbol = `${coin}-PERP.HYPERLIQUID`;
    const target = wanted.get(coin);
    if (!Number.isFinite(target.price) || target.price <= 0) continue;
    const heldQty = heldBySymbol.get(symbol) ?? 0;
    const heldUsd = heldQty * target.price;
    const targetUsd = target.weight * equity;
    const gapUsd = targetUsd - heldUsd;
    const closingOut = targetUsd === 0 && heldQty !== 0;
    const bandUsd = Math.max(BAND * equity, 0.3 * Math.abs(targetUsd));
    if (!closingOut && Math.abs(gapUsd) < bandUsd) continue;
    if (!closingOut && Math.abs(gapUsd) < SMALLEST_TICKET_USD) continue;
    if (!closingOut && state.sentToday >= DAILY_ORDER_LIMIT) {
      console.log(`  ${coin}: daily order limit reached`);
      continue;
    }

    const flipping = heldQty !== 0
      && Math.sign(targetUsd) !== Math.sign(heldUsd)
      && Math.abs(gapUsd) >= Math.abs(heldUsd);
    let quantity;
    let quantityText;
    if (closingOut || flipping) {
      // Close the exact held amount first; a flip reopens on a later cycle.
      quantity = Math.abs(heldQty);
      quantityText = String(quantity);
    } else {
      quantity = floorToStep(Math.abs(gapUsd) / target.price, step);
      quantityText = String(quantity);
    }
    if (quantity < minimum) continue;

    state.counter += 1;
    const orderId = `mf1.${tag}.${state.counter}`;
    const side = gapUsd > 0 ? 'buy' : 'sell';
    if (simulate) {
      console.log(`  DRY ${side} ${quantityText} ${symbol} (~$${(quantity * target.price).toFixed(0)}) id=${orderId}`);
      continue;
    }
    try {
      const accepted = await venueJson('/v1/orders', {
        method: 'POST',
        body: JSON.stringify({
          client_order_id: orderId,
          symbol,
          asset_class: 'crypto',
          side,
          type: 'market',
          qty: quantityText,
          time_in_force: 'gtc',
        }),
      });
      state.sentToday += 1;
      const order = accepted.order ?? {};
      console.log(`  ${side} ${quantityText} ${symbol} (~$${(quantity * target.price).toFixed(0)}) id=${orderId} status=${order.status} filled=${order.filled_qty} fees=${order.fees}`);
    } catch (error) {
      console.error(`  ${coin} order refused: ${error.message}`);
    }
    writeState(state);
  }
  writeState(state);
}

async function main() {
  const state = readState();
  const pauseSeconds = Math.max(60, Number(process.env.POLL_SEC) || 300);
  console.log(`Steady Crypto Compass: tag=${tag} poll=${pauseSeconds}s dry=${simulate} ends=${new Date(RACE_END_MS).toISOString()}`);
  for (;;) {
    try {
      await runCycle(state);
    } catch (error) {
      console.error(`[${new Date().toISOString()}] cycle failed: ${error.message}`);
    }
    if (process.env.ONCE === '1') break;
    if (Date.now() > RACE_END_MS + 3600_000) {
      console.log('race window over, exiting');
      break;
    }
    await new Promise((wake) => setTimeout(wake, pauseSeconds * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exit(1); });
}

export { assess, floorToStep, COINS };
