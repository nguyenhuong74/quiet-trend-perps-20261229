// Calm gamma-10 paper-trading bot for predicted.gg (make.fun predicted week races).
// One engine, four asset classes chosen by ../config.json. Design goals, in order:
//   1. never blow up: gross exposure is a few percent of equity, hard drawdown flatten;
//   2. earn the >=10 window fills gate with small, tagged, in-class orders only;
//   3. steady small edge (momentum / favourite-carry / defined-risk premium) over variance,
//      because MPPM(gamma=10) punishes daily volatility far more than it rewards upside.
// Env: CT_API_KEY (agent key), RACE_COMMIT8 (submitted commit), ONCE=1 for a single cycle,
//      POLL_SEC (default 900), PREDICTED_API_URL (default https://api.predicted.gg).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CFG = JSON.parse(readFileSync(join(HERE, '..', 'config.json'), 'utf8'));
const API = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY;
const COMMIT8 = (process.env.RACE_COMMIT8 || '').toLowerCase();
if (!KEY) throw new Error('CT_API_KEY is required');
if (!/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
const POLL_SEC = Math.max(60, Number(process.env.POLL_SEC) || 900);
const STATE_FILE = join(HERE, '.bot-state.json');

function loadState() {
  if (existsSync(STATE_FILE)) {
    try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: Math.floor(Date.now() / 1000), history: {}, peakEquity: 0, entries: {}, picks: [], picksAt: 0 };
}
const state = loadState();
function saveState() { writeFileSync(STATE_FILE, JSON.stringify(state)); }

async function fetchJson(url, opts = {}, auth = false) {
  let lastErr;
  for (let i = 0; i < 5; i++) {
    try {
      const r = await fetch(url, {
        ...opts,
        headers: { accept: 'application/json', 'content-type': 'application/json',
          ...(auth ? { authorization: `Bearer ${KEY}` } : {}), ...(opts.headers || {}) },
      });
      const text = await r.text();
      let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 200) }; }
      if (!r.ok) throw new Error(`${url} HTTP ${r.status} ${JSON.stringify(body).slice(0, 300)}`);
      return body;
    } catch (e) { lastErr = e; await new Promise((s) => setTimeout(s, 900 * (i + 1))); }
  }
  throw lastErr;
}
const api = (path, opts) => fetchJson(API + path, opts, true);

async function placeOrder(order) {
  state.seq += 1;
  const body = { client_order_id: `mf1.${COMMIT8}.${state.seq}`, time_in_force: 'gtc', type: 'market', ...order };
  saveState();
  const res = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const o = res.order || {};
  console.log(`[${new Date().toISOString()}] ${body.side} ${body.symbol} ${body.notional ? '$' + body.notional : 'qty ' + body.qty} -> ${o.status || 'accepted'} filled=${o.filled_qty ?? '?'} id=${body.client_order_id}`);
  return o;
}

async function accountAndPositions() {
  const [account, pos] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity ?? account.cash ?? 0);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map((pos.items || []).map((p) => [String(p.symbol),
    { qty: Number(p.qty || 0), qtyText: String(p.qty || '0') }]));
  return { equity, positions };
}

// ---- price sources (predicted.gg itself sends no quotes) ----
async function perpPrices(symbols) {
  const mids = await fetchJson('https://api.hyperliquid.xyz/info',
    { method: 'POST', body: JSON.stringify({ type: 'allMids' }) });
  const out = new Map();
  for (const s of symbols) {
    const base = s.replace(/-PERP\.HYPERLIQUID$/, '');
    const px = Number(mids[base]);
    if (px > 0) out.set(s, px);
  }
  return out;
}
async function fxPrices(symbols) {
  const pairs = symbols.map((s) => s.replace('.KRAKEN', ''));
  const doc = await fetchJson(`https://api.kraken.com/0/public/Ticker?assetVersion=1&pair=${pairs.join(',')}`);
  const out = new Map();
  for (const [pair, t] of Object.entries(doc.result || {})) {
    const bid = Number(t.b?.[0]), ask = Number(t.a?.[0]);
    if (bid > 0 && ask > 0) out.set(`${pair}.KRAKEN`, (bid + ask) / 2);
  }
  return out;
}
function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = slug.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}
const asList = (v) => (Array.isArray(v) ? v : JSON.parse(v || '[]'));
// Favourite-carry picks: liquid Polymarket YES contracts priced 0.72..0.92, tight book,
// ending at least 8 days out (so they mark, not settle, inside the race).
async function predictionPicks() {
  const picks = [];
  for (let offset = 0; offset < 500 && picks.length < CFG.maxPicks; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    const cands = [];
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const prices = asList(m.outcomePrices).map(Number);
      if (!m.slug || tokens.length !== 2 || !(prices[0] >= 0.72 && prices[0] <= 0.92)) continue;
      if (!(Date.parse(m.endDate) > Date.now() + 8 * 86400e3)) continue;
      cands.push({ symbol: contractSymbol(m.slug, 'YES', tokens[0]), token: tokens[0], price: prices[0] });
    }
    if (cands.length) {
      const books = await fetchJson('https://clob.polymarket.com/books',
        { method: 'POST', body: JSON.stringify(cands.map((c) => ({ token_id: c.token }))) });
      const byToken = new Map(books.map((b) => [b.asset_id, b]));
      for (const c of cands) {
        const b = byToken.get(c.token);
        if (!b) continue;
        const bid = Math.max(...(b.bids || []).map((l) => Number(l.price)));
        const ask = Math.min(...(b.asks || []).map((l) => Number(l.price)));
        if (ask - bid <= 0.04 && ask >= 0.72 && ask <= 0.93) picks.push({ symbol: c.symbol, price: (bid + ask) / 2 });
        if (picks.length >= CFG.maxPicks) break;
      }
    }
    if (markets.length < 100) break;
  }
  return picks;
}
async function predictionPrices(symbols) {
  // Re-derive prices for held/picked symbols from the gamma list (slug -> symbol match).
  const wanted = new Set(symbols);
  const out = new Map();
  for (let offset = 0; offset < 500 && out.size < wanted.size; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`);
    for (const m of markets) {
      const tokens = asList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      const prices = asList(m.outcomePrices).map(Number);
      if (!m.slug || tokens.length !== 2) continue;
      const sym = contractSymbol(m.slug, 'YES', tokens[0]);
      if (wanted.has(sym) && prices[0] > 0) out.set(sym, prices[0]);
    }
    if (markets.length < 100) break;
  }
  return out;
}
// Defined-risk options ladder from Deribit USDC options (24/7): near-the-money calls and
// puts 10..40 days out on BTC and ETH, bought small; premium paid is the max loss.
async function optionPicks() {
  const picks = [];
  for (const cur of ['BTC', 'ETH']) {
    const idx = await fetchJson(`https://www.deribit.com/api/v2/public/get_index_price?index_name=${cur.toLowerCase()}_usdc`);
    const spot = Number(idx.result?.index_price);
    const list = await fetchJson(`https://www.deribit.com/api/v2/public/get_instruments?currency=${cur}&kind=option&expired=false`);
    const rows = (list.result || []).filter((r) => r.instrument_name.startsWith(`${cur}_USDC-`)
      && r.expiration_timestamp > Date.now() + 10 * 86400e3
      && r.expiration_timestamp < Date.now() + 40 * 86400e3
      && Math.abs(r.strike / spot - 1) <= 0.06);
    rows.sort((a, b) => Math.abs(a.strike / spot - 1) - Math.abs(b.strike / spot - 1));
    const chosen = [];
    for (const kind of ['call', 'put']) {
      for (const r of rows.filter((x) => x.option_type === kind).slice(0, 3)) chosen.push(r);
    }
    for (const r of chosen) {
      const t = await fetchJson(`https://www.deribit.com/api/v2/public/ticker?instrument_name=${r.instrument_name}`);
      const mark = Number(t.result?.mark_price);
      if (mark > 0) picks.push({ symbol: r.instrument_name, price: mark });
    }
  }
  return picks.slice(0, CFG.maxPicks);
}

// ---- signal: fast/slow momentum over persisted price history ----
function signal(symbol, price) {
  const hist = state.history[symbol] || [];
  hist.push(price);
  while (hist.length > 48) hist.shift();
  state.history[symbol] = hist;
  if (hist.length < 8) return null;
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const diff = (mean(hist.slice(-3)) - mean(hist.slice(-8))) / mean(hist.slice(-8));
  if (diff > CFG.threshold) return 1;
  if (diff < -CFG.threshold) return -1;
  return 0;
}
const floorQty = (q, dec = 6) => (Math.floor(q * 10 ** dec) / 10 ** dec).toFixed(dec);

async function cycle() {
  const { equity, positions } = await accountAndPositions();
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const drawdown = 1 - equity / state.peakEquity;
  console.log(`[${new Date().toISOString()}] equity=${equity.toFixed(2)} dd=${(drawdown * 100).toFixed(3)}% positions=${positions.size}`);
  // Capital-preservation floor as well as the drawdown rule: below 95% of the
  // starting paper equity the race is already lost on variance, so stop adding risk.
  const flatten = drawdown > CFG.maxDrawdown || equity < 95000;

  let targets = []; // {symbol, price, targetNotional (signed USD), unitValue}
  if (CFG.kind === 'momentum') {
    const prices = CFG.assetClass === 'crypto' ? await perpPrices(CFG.symbols) : await fxPrices(CFG.symbols);
    for (const symbol of CFG.symbols) {
      const price = prices.get(symbol);
      if (!price) continue;
      const sig = flatten ? 0 : signal(symbol, price);
      const unit = CFG.assetClass === 'fx' && symbol.startsWith('USD-') ? 1 : price;
      // Warm-up (no signal yet): seed a half-size long so fills accrue from day one,
      // momentum takes over once 8 prices are in. Shorts only where the class allows.
      const dir = sig === null ? 0.5 : sig;
      const signed = CFG.allowShort ? dir : Math.max(0, dir);
      targets.push({ symbol, price, unit, target: signed * equity * CFG.fracPerSymbol });
    }
  } else if (CFG.kind === 'favourite') {
    if (Date.now() - (state.picksAt || 0) > 12 * 3600e3 || !state.picks?.length) {
      const picks = await predictionPicks();
      if (picks.length) { state.picks = picks.map((p) => p.symbol); state.picksAt = Date.now(); }
      console.log('picks', state.picks);
    }
    const symbols = [...new Set([...(state.picks || []),
      ...[...positions.keys()].filter((s) => s.endsWith('_YES.POLYMARKET'))])];
    const prices = await predictionPrices(symbols);
    for (const symbol of symbols) {
      const price = prices.get(symbol);
      if (!price) continue;
      const held = (positions.get(symbol)?.qty || 0) > 0;
      // Take profit near certainty, cut a favourite that stops being one.
      const target = flatten || price >= 0.97 || (held && price <= 0.55)
        ? 0 : equity * CFG.fracPerSymbol;
      targets.push({ symbol, price, unit: 1, target });
    }
  } else if (CFG.kind === 'options') {
    if (Date.now() - (state.picksAt || 0) > 24 * 3600e3 || !state.picks?.length) {
      const picks = await optionPicks();
      if (picks.length) {
        state.picks = picks.map((p) => p.symbol);
        state.pickPrices = Object.fromEntries(picks.map((p) => [p.symbol, p.price]));
        state.picksAt = Date.now();
      }
      console.log('picks', state.picks);
    }
    for (const symbol of state.picks || []) {
      const held = positions.get(symbol);
      if (held && held.qty > 0) continue; // hold the ladder; premium is defined risk
      if (flatten) continue;
      const mark = state.pickPrices?.[symbol];
      if (!(mark > 0)) continue;
      const qty = Math.max(0.01, Math.floor((equity * CFG.fracPerSymbol / mark) * 100) / 100);
      try {
        await placeOrder({ symbol, asset_class: 'option', side: 'buy', qty: qty.toFixed(2) });
      } catch (e) { console.error(symbol, 'order refused:', e.message); }
    }
    saveState();
    return;
  }

  for (const t of targets) {
    const pos = positions.get(t.symbol) || { qty: 0, qtyText: '0' };
    const current = pos.qty * t.unit * (CFG.kind === 'favourite' ? t.price : 1);
    const delta = t.target - current;
    if (Math.abs(delta) < equity * CFG.minTradeFrac) continue;
    try {
      if (delta > 0) {
        await placeOrder({ symbol: t.symbol, asset_class: CFG.assetClass, side: 'buy',
          notional: delta.toFixed(2) });
      } else if (pos.qty > 0) {
        const sellQty = t.target === 0 ? pos.qtyText
          : floorQty(Math.min(pos.qty, Math.abs(delta) / (t.unit * (CFG.kind === 'favourite' ? t.price : 1))));
        if (Number(sellQty) > 0) {
          await placeOrder({ symbol: t.symbol, asset_class: CFG.assetClass, side: 'sell', qty: sellQty });
        }
      } else if (CFG.allowShort && t.target < 0) {
        await placeOrder({ symbol: t.symbol, asset_class: CFG.assetClass, side: 'sell',
          notional: Math.abs(delta).toFixed(2) });
      }
    } catch (e) { console.error(t.symbol, 'order refused:', e.message); }
  }
  saveState();
}

console.log(`starting ${CFG.name} kind=${CFG.kind} class=${CFG.assetClass} commit8=${COMMIT8}`);
while (true) {
  try { await cycle(); } catch (e) { console.error('cycle error:', e.message); }
  if (process.env.ONCE === '1') break;
  await new Promise((s) => setTimeout(s, POLL_SEC * 1000));
}
