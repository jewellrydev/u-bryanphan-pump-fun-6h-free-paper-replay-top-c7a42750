// Local replay simulator + parameter sweep for Second Tide.
// Reads the kit dataset (ndjson.gz parts), groups events into slot batches,
// drives the real BotState shim, and fills orders after 2 slots of latency
// against constant-product reserves with protocol+creator fees, tx fees and
// a seeded 2% failed-tx rate. feeMult=2 doubles every fee (expectancy test).
// Usage: node tools/sim.ts [feeMult] [slice]   slice: all|0|1|2|3 (6h quarters)
//        node tools/sim.ts sweep               parameter plateau sweep @2x
import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BotState } from '../vendor/makefun-bot.ts';
import type { Batch, Fill, Hello } from '../vendor/makefun-bot.ts';
import { P, SecondTide } from '../strategy.ts';

const KIT = process.env.KIT ?? `${process.env.HOME}/.makefun/k-u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750-kit`;

interface Ev { [k: string]: unknown; event: string; mint: string; slot: number }
let cache: Ev[] | null = null;
function loadEvents(): Ev[] {
  if (cache) return cache;
  const dir = `${KIT}/dataset/events`;
  const evs: Ev[] = [];
  for (const f of readdirSync(dir).sort()) {
    if (!f.endsWith('.gz')) continue;
    const text = gunzipSync(readFileSync(`${dir}/${f}`)).toString('utf8');
    for (const line of text.split('\n')) if (line) evs.push(JSON.parse(line));
  }
  evs.sort((a, b) => a.slot - b.slot);
  cache = evs;
  return evs;
}

export interface Result {
  pnl: number; fills: number; distinct: number; roundTrips: number;
  maxDD: number; finalCash: number; openAtEnd: number;
}

export function run(feeMult = 1, slice = -1, quarters = 4): Result {
  const all = loadEvents();
  const first = all[0].slot, last = all[all.length - 1].slot;
  const span = (last - first) / quarters;
  const lo = slice < 0 ? first : first + slice * span;
  const hi = slice < 0 ? last + 1 : first + (slice + 1) * span;
  const evs = all.filter((e) => e.slot >= lo && e.slot < hi);

  const hello: Hello = {
    type: 'hello', protocol: 'agent-fun/replay/v2', seed: '12345',
    universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 1, residue: 0 } },
    capital: { lamports: '10000000000' },
    caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
    latency_slots: 2,
    fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
  };
  const state = new BotState(hello);
  const strat = new SecondTide();
  let cash = 10; // SOL
  const holdings = new Map<string, { tokens: number; cost: number }>();
  const reserves = new Map<string, { vq: number; vt: number; rq: number; complete: boolean }>();
  interface Pend { id: string; mint: string; side: string; amt: number; decided: number; slip: number; refPrice: number }
  const pending: Pend[] = [];
  let fills = 0;
  const distinct = new Set<string>(), bought = new Set<string>(), rt = new Set<string>();
  let peakEq = 10, maxDD = 0, seq = 0, oid = 0;
  let rng = 987654321;
  const rand = () => { rng = (rng * 1103515245 + 12345) & 0x7fffffff; return rng / 0x7fffffff; };
  const feeRate = 0.0125 * feeMult;
  const txFee = 0.000105 * feeMult;

  const equity = () => {
    let eq = cash;
    for (const [mint, h] of holdings) {
      const r = reserves.get(mint);
      if (r && r.vt > 0) eq += (h.tokens * (r.vq / r.vt)) / 1e9 * (1 - feeRate);
    }
    return eq;
  };

  let i = 0;
  while (i < evs.length) {
    const slot = evs[i].slot;
    const batchEvs: Ev[] = [];
    while (i < evs.length && evs[i].slot === slot) batchEvs.push(evs[i++]);
    // update reserves from chain events
    for (const e of batchEvs) {
      if (e.event === 'CreateEvent') {
        reserves.set(e.mint, { vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: 0, complete: false });
      } else if (e.event === 'TradeEvent') {
        reserves.set(e.mint, { vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves), complete: reserves.get(e.mint)?.complete ?? false });
      } else if (e.event === 'CompleteEvent') {
        const r = reserves.get(e.mint); if (r) r.complete = true;
        const h = holdings.get(e.mint);
        if (h && r && r.vt > 0) { cash += (h.tokens * (r.vq / r.vt)) / 1e9 * (1 - feeRate) - txFee; holdings.delete(e.mint); fills++; }
      }
    }
    // resolve pending orders whose latency elapsed
    const fillRecs: Fill[] = [];
    for (let j = pending.length - 1; j >= 0; j--) {
      const p = pending[j];
      if (slot < p.decided + 2) continue;
      pending.splice(j, 1);
      const r = reserves.get(p.mint);
      const mk = (status: Fill['status'], q: number, t: number, reason: Fill['reason'] = null): Fill => ({
        client_id: p.id, mint: p.mint, side: p.side as Fill['side'], status, reason,
        decided_slot: p.decided, slot, quote_lamports: String(Math.floor(q * 1e9)),
        token_amount: String(Math.floor(t)), fee_lamports: '0',
        tx_fee_lamports: String(Math.floor(txFee * 1e9)), fee_fallback: false,
      });
      if (rand() < 0.02) { cash -= txFee; fillRecs.push(mk('failed', 0, 0)); continue; }
      if (!r || r.complete || r.vt <= 0) { fillRecs.push(mk('rejected', 0, 0, 'token_complete')); continue; }
      const price = r.vq / r.vt;
      if (p.side === 'buy') {
        if (price > p.refPrice * (1 + p.slip / 10000)) { fillRecs.push(mk('rejected', 0, 0, 'max_slippage')); continue; }
        const openCount = new Set([...holdings.keys(), ...pending.filter((x) => x.side === 'buy').map((x) => x.mint)]).size;
        if (!holdings.has(p.mint) && openCount > 5) { fillRecs.push(mk('rejected', 0, 0, 'max_open_positions')); continue; }
        const amt = Math.min(p.amt, cash - txFee);
        if (amt < 0.001) { fillRecs.push(mk('rejected', 0, 0, 'insufficient_cash')); continue; }
        const net = amt * (1 - feeRate) * 1e9; // lamports into curve
        const tokens = r.vt - (r.vq * r.vt) / (r.vq + net);
        r.vq += net; r.vt -= tokens; r.rq += net;
        cash -= amt + txFee;
        const h = holdings.get(p.mint) ?? { tokens: 0, cost: 0 };
        h.tokens += tokens; h.cost += amt + txFee;
        holdings.set(p.mint, h);
        fills++; distinct.add(p.mint);
        if (amt >= 0.01) bought.add(p.mint);
        fillRecs.push(mk('filled', amt, tokens));
      } else {
        const h = holdings.get(p.mint);
        if (!h || h.tokens <= 0) { fillRecs.push(mk('rejected', 0, 0, 'insufficient_tokens')); continue; }
        if (price < p.refPrice * (1 - p.slip / 10000)) { fillRecs.push(mk('rejected', 0, 0, 'max_slippage')); continue; }
        const tokens = Math.min(p.amt, h.tokens);
        const gross = (r.vq - (r.vq * r.vt) / (r.vt + tokens)) / 1e9;
        const net = gross * (1 - feeRate);
        r.vq -= gross * 1e9; r.vt += tokens; r.rq = Math.max(0, r.rq - gross * 1e9);
        cash += net - txFee;
        const frac = tokens / h.tokens;
        h.cost *= 1 - frac; h.tokens -= tokens;
        if (h.tokens <= 1) holdings.delete(p.mint);
        fills++; distinct.add(p.mint);
        if (bought.has(p.mint)) rt.add(p.mint);
        fillRecs.push(mk('filled', net, tokens));
      }
    }
    const batch: Batch = {
      type: 'batch', seq: seq++, slot, events: batchEvs as never, marks: [], fills: fillRecs,
      account: {
        cash_lamports: String(Math.floor(cash * 1e9)),
        positions: [...holdings].map(([mint, h]) => ({ mint, token_amount: String(Math.floor(h.tokens)), cost_lamports: String(Math.floor(h.cost * 1e9)) })),
      },
    };
    state.applyBatch(batch);
    const orders = strat.onBatch(state, batch);
    const wire = state.toOrders(orders);
    state.recordOrders(wire);
    for (const o of wire) {
      const c = state.curves.get(o.mint);
      const refPrice = c && c.virtual_token_reserves > 0n ? Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves) : 0;
      pending.push({
        id: o.client_id, mint: o.mint, side: o.side, decided: slot,
        amt: o.side === 'buy' ? Number(o.quote_lamports) / 1e9 : Number(o.token_amount),
        slip: o.max_slippage_bps, refPrice,
      });
      void oid;
    }
    if (seq % 20 === 0) {
      const eq = equity();
      if (eq > peakEq) peakEq = eq;
      const dd = peakEq > 0 ? (peakEq - eq) / peakEq : 0;
      if (dd > maxDD) maxDD = dd;
    }
  }
  // flatten at end
  const openAtEnd = holdings.size;
  for (const [mint, h] of holdings) {
    const r = reserves.get(mint);
    if (r && r.vt > 0) { cash += (h.tokens * (r.vq / r.vt)) / 1e9 * (1 - feeRate) - txFee; if (bought.has(mint)) rt.add(mint); }
  }
  return { pnl: cash - 10, fills, distinct: distinct.size, roundTrips: rt.size, maxDD, finalCash: cash, openAtEnd };
}

function fmt(tag: string, r: Result) {
  console.log(`${tag}: pnl=${r.pnl >= 0 ? '+' : ''}${r.pnl.toFixed(4)} SOL fills=${r.fills} distinct=${r.distinct} rt=${r.roundTrips} maxDD=${(r.maxDD * 100).toFixed(2)}% openEnd=${r.openAtEnd}`);
}

const mode = process.argv[2] ?? 'all';
if (mode === 'greedy') {
  // coordinate ascent on 1x full-window PnL with a slice-robustness penalty
  const grids: [string, number[]][] = [
    ['win', [24, 32, 42, 55, 70]],
    ['minBuys', [18, 26, 34, 46, 55]],
    ['minBuyers', [16, 20, 23, 28, 34]],
    ['minNet', [2.5, 4.5, 7, 10, 14]],
    ['maxSellShare', [0.14, 0.2, 0.26, 0.34]],
    ['maxWhale', [0.28, 0.36, 0.42, 0.55]],
    ['maxRunup', [1.35, 1.55, 1.7, 1.9, 2.1]],
    ['rsolMin', [2.5, 5, 8, 12]],
    ['rsolMax', [24, 32, 42, 60]],
    ['probe', [0.02, 0.03, 0.045, 0.06]],
    ['upgrade', [0.05, 0.08, 0.11, 0.16]],
    ['upMult', [1.0, 1.04, 1.07, 1.12]],
    ['probeCutSlots', [120, 250, 500, 900]],
    ['probeCutMult', [0.94, 0.98, 1.0, 1.03]],
    ['rung', [0.025, 0.04, 0.055, 0.075]],
    ['rungDip', [0.06, 0.085, 0.11, 0.15]],
    ['maxRungs', [3, 5, 7, 10]],
    ['stop', [0.8, 0.85, 0.88, 0.91, 0.94]],
    ['trailArm', [1.25, 1.4, 1.55, 1.8]],
    ['trailKeep', [0.68, 0.76, 0.82, 0.88]],
    ['harvestHalf', [45, 55, 62, 70]],
    ['maxHold', [1500, 3000, 5000, 7000]],
    ['stagSlots', [400, 900, 1800]],
    ['deadSlots', [120, 220, 320, 500]],
    ['tp1', [1.12, 1.22, 1.35]],
    ['tpFrac', [0.18, 0.28, 0.4, 0.55]],
    ['cooldown', [0, 200, 400, 1000]],
    ['looseBuys', [6, 10, 16, 24, 32]],
    ['looseBuyers', [5, 8, 11, 16, 22]],
    ['looseNet', [0.4, 0.9, 1.6, 3.0]],
    ['paceTarget', [26, 40, 60, 90]],
    ['pacePer', [500, 900, 1400, 2200, 4000]],
    ['maxVsPeak', [0.85, 0.92, 0.97, 1.0]],
    ['minVsPeak', [0, 0.45, 0.6, 0.75]],
    ['maxAge', [300, 700, 1500, 4000]],
    ['accelMin', [0, 0.25, 0.4, 0.55]],
    ['minNetPerBuyer', [0, 0.08, 0.15, 0.25]],
    ['maxNetPerBuyer', [0.35, 0.6, 1.0, 99]],
    ['paceProbe', [0.012, 0.016, 0.025]],
  ];
  const score = () => {
    const full = run(1);
    const slices = [0, 1, 2, 3].map((s) => run(1, s));
    const minRt = Math.min(...slices.map((r) => r.roundTrips));
    const obj = slices.reduce((a,r)=>a+r.pnl,0)/4 + 0.6 * Math.min(...slices.map((r) => r.pnl)) + 0.25 * full.pnl - (minRt < 20 ? 0.5 : 0);
    return { obj, full, slices };
  };
  let best = score();
  console.log(`start obj=${best.obj.toFixed(4)} pnl=${best.full.pnl.toFixed(4)} fills=${best.full.fills} rt=${best.full.roundTrips}`);
  for (let round = 0; round < 2; round++) {
    for (const [key, vals] of grids) {
      let cur = (P as Record<string, number>)[key];
      for (const v of vals) {
        if (v === cur) continue;
        (P as Record<string, number>)[key] = v;
        const s = score();
        if (s.obj > best.obj + 0.005) {
          best = s; cur = v;
          console.log(`r${round} ${key}=${v} obj=${s.obj.toFixed(4)} pnl=${s.full.pnl.toFixed(4)} fills=${s.full.fills} rt=${s.full.roundTrips} slices=${s.slices.map((x) => x.pnl.toFixed(3)).join('/')}`);
        } else (P as Record<string, number>)[key] = cur;
      }
    }
    console.log(`round ${round} done obj=${best.obj.toFixed(4)} P=${JSON.stringify(P)}`);
  }
  fmt('greedy full @1x', run(1)); fmt('greedy full @2x', run(2));
  for (let s = 0; s < 4; s++) { fmt(`greedy slice${s} @1x`, run(1, s)); fmt(`greedy slice${s} @2x`, run(2, s)); }
  console.log('FINAL P', JSON.stringify(P));
} else
if (mode === 'sweep') {
  const base = { ...P };
  const grids: [string, number[]][] = [
    ['minBuys', [26, 30, 34, 40, 46]],
    ['minNet', [3, 4.5, 6, 8]],
    ['probe', [0.03, 0.045, 0.06]],
    ['upgrade', [0.07, 0.11, 0.15]],
    ['rung', [0.035, 0.055, 0.08]],
    ['rungDip', [0.06, 0.085, 0.12]],
    ['maxRungs', [4, 7, 10]],
    ['stop', [0.78, 0.83, 0.88]],
    ['trailKeep', [0.65, 0.72, 0.8]],
    ['maxRunup', [1.7, 2.1, 2.6]],
    ['rsolMax', [30, 42, 60]],
    ['tpFrac', [0.18, 0.28, 0.4]],
  ];
  fmt('base @1x', run(1));
  fmt('base @2x', run(2));
  for (let s = 0; s < 4; s++) fmt(`base @2x slice${s}`, run(2, s));
  for (const [key, vals] of grids) {
    for (const v of vals) {
      Object.assign(P, base); (P as Record<string, number>)[key] = v;
      const r = run(2);
      const slices = [0, 1, 2, 3].map((s) => run(2, s).pnl);
      console.log(`${key}=${v}: @2x pnl=${r.pnl.toFixed(4)} fills=${r.fills} rt=${r.roundTrips} slices=${slices.map((x) => x.toFixed(3)).join('/')}`);
    }
  }
  Object.assign(P, base);
} else {
  const feeMult = Number(process.argv[2] ?? 1);
  fmt(`full @${feeMult}x`, run(feeMult));
  for (let s = 0; s < 4; s++) fmt(`slice${s} @${feeMult}x`, run(feeMult, s));
}
