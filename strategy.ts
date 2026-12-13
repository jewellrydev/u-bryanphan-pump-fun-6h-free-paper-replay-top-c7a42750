// Second Tide — Pump.fun paper replay bot.
// Hello, batch, orders, slot: on every batch we read this slot's events, keep a
// rolling crowd window per mint, and return orders for that slot only.
// Idea: qualify a dense crowd, probe small, upgrade only proven flow, then
// ladder many small dip rungs under a rising peak while harvesting strength
// in slices. Pace probes keep the 20 distinct round-trip guardrail alive in
// a quiet final window. Deterministic: no clock, no randomness.
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export const P = {
  win: 70,            // crowd window, slots
  minBuys: 26,
  minBuyers: 23,
  minNet: 10,        // SOL net flow in window
  maxSellShare: 0.14, // sell SOL / gross SOL
  maxWhale: 0.28,     // largest buyer share of buy SOL
  maxRunup: 2.1,      // price vs first seen
  rsolMin: 5,
  rsolMax: 60,
  probe: 0.045,       // SOL
  upgrade: 0.16,      // SOL add once flow proves (price not below entry, or crowd persists)
  rung: 0.075,        // SOL per dip rung
  rungDip: 0.085,     // each rung this far below last rung/peak reference
  maxRungs: 7,
  capFrac: 0.92,      // fraction of 1%-reserve order cap we may spend
  stop: 0.91,         // vs average cost price
  trailArm: 1.25,     // peak multiple of avg cost that arms trailing exit
  trailKeep: 0.68,    // exit if price falls to this fraction of peak
  harvestHalf: 45,    // real SOL reserve: sell half
  harvestAll: 73,     // real SOL reserve: sell all
  maxHold: 1500,      // slots
  stagSlots: 1800,
  deadSlots: 120,     // no buys for this long + below peak => exit
  paceProbe: 0.016,
  paceTarget: 26,
  pacePer: 900,      // one distinct round trip per this many slots
  tp1: 1.22, tp2: 1.48, tp3: 1.85, // partial take-profit multiples of avg cost
  tpFrac: 0.18,
  cooldown: 0,
  upMult: 1, probeCutSlots: 120, probeCutMult: 1, upCrowdMult: 0.97,
  looseBuys: 16, looseBuyers: 11, looseNet: 3,
  maxVsPeak: 1, minVsPeak: 0, maxAge: 4000, accelMin: 0, minNetPerBuyer: 0, maxNetPerBuyer: 99,
};

interface Tick { slot: number; buy: boolean; sol: number; user: string }
interface Mint {
  ticks: Tick[]; creator: string; firstPrice: number; peak: number;
  lastBuySlot: number; lastSlot: number; price: number; rsol: number;
  born: number; done: boolean; cSlot: number; cVal: ReturnType<SecondTide['crowdRaw']> | null;
}
interface Pos {
  entrySlot: number; peak: number; rungs: number; upgraded: boolean;
  lastRungPrice: number; harvestedHalf: boolean; tpDone: number;
  probePrice: number; spent: number;
}

const SOL = 1e9;

export class SecondTide {
  mints = new Map<string, Mint>();
  pos = new Map<string, Pos>();
  exitedAt = new Map<string, number>();
  roundTrips = new Set<string>();
  boughtEver = new Set<string>();
  firstSlot = -1;
  lastPaceSlot = -1e9;

  priceOf(c: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
    if (c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot < 0) this.firstSlot = slot;
    const orders: OrderInput[] = [];
    const touched = new Set<string>();
    const creatorSold = new Set<string>();

    // fills: learn round trips (a filled sell after a filled buy)
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(f.quote_lamports) >= 0.01 * SOL) this.boughtEver.add(f.mint);
      if (f.side === 'sell' && this.boughtEver.has(f.mint)) this.roundTrips.add(f.mint);
    }

    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.mints.has(e.mint)) this.mints.set(e.mint, {
          ticks: [], creator: e.creator, firstPrice: 0, peak: 0,
          lastBuySlot: slot, lastSlot: slot, price: 0, rsol: 0, born: slot, done: false, cSlot: -1, cVal: null,
        });
      } else if (e.event === 'TradeEvent') {
        let m = this.mints.get(e.mint);
        if (!m) {
          m = { ticks: [], creator: e.creator, firstPrice: 0, peak: 0, lastBuySlot: slot, lastSlot: slot, price: 0, rsol: 0, born: slot, done: false, cSlot: -1, cVal: null };
          this.mints.set(e.mint, m);
        }
        const vt = Number(e.virtual_token_reserves), vq = Number(e.virtual_quote_reserves);
        m.price = vt > 0 ? vq / vt : 0;
        if (m.firstPrice === 0 && m.price > 0) m.firstPrice = m.price;
        if (m.price > m.peak) m.peak = m.price;
        m.rsol = Number(e.real_quote_reserves) / SOL;
        m.lastSlot = slot;
        const sol = Number(e.quote_amount) / SOL;
        m.ticks.push({ slot, buy: e.is_buy, sol, user: e.user });
        if (e.is_buy) m.lastBuySlot = slot;
        else if (e.user === m.creator && sol > 0.05) creatorSold.add(e.mint);
        touched.add(e.mint);
      } else {
        const m = this.mints.get(e.mint);
        if (m) m.done = true;
      }
    }
    // prune stale windows lazily for touched mints; drop ancient mints
    for (const id of touched) {
      const m = this.mints.get(id)!;
      const cut = slot - P.win;
      let i = 0;
      while (i < m.ticks.length && m.ticks[i].slot < cut) i++;
      if (i > 0) m.ticks.splice(0, i);
    }
    if (slot % 2000 < 2 && this.mints.size > 4000) {
      for (const [id, m] of this.mints) {
        if (slot - m.lastSlot > 6000 && !state.positions.has(id)) this.mints.delete(id);
      }
    }

    const pendingBuy = new Set<string>(), pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      (p.order.side === 'buy' ? pendingBuy : pendingSell).add(p.order.mint);
    }
    const cash = Number(state.freeCashLamports()) / SOL;
    let budget = Math.max(0, cash - 0.05);
    const buy = (mint: string, sol: number, slip = 1800): boolean => {
      const cap = Number(state.maxBuyLamports(mint)) / SOL * P.capFrac;
      const amt = Math.min(sol, cap, budget);
      if (amt < 0.011 || orders.length >= 15) return false;
      orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amt * SOL)), max_slippage_bps: slip });
      budget -= amt;
      return true;
    };
    const sell = (mint: string, frac: number): boolean => {
      const h = state.positions.get(mint);
      if (!h || pendingSell.has(mint) || orders.length >= 15) return false;
      const amt = frac >= 1 ? h.token_amount : (h.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
      if (amt <= 0n) return false;
      orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: 2500 });
      pendingSell.add(mint);
      return true;
    };

    // ---- manage open positions ----
    for (const [mint, h] of state.positions) {
      const m = this.mints.get(mint);
      const curve = state.curves.get(mint);
      if (!m || !curve || curve.complete) continue;
      const price = this.priceOf(curve) || m.price;
      if (price <= 0) continue;
      let ps = this.pos.get(mint);
      if (!ps) {
        ps = { entrySlot: slot, peak: price, rungs: 0, upgraded: false, lastRungPrice: price, harvestedHalf: false, tpDone: 0, probePrice: price, spent: 0 };
        this.pos.set(mint, ps);
      }
      if (price > ps.peak) ps.peak = price;
      // lamports per raw token unit — same units as price (virtual quote / virtual token)
      const avgPrice = Number(h.cost_lamports) / Math.max(1, Number(h.token_amount));
      const mult = avgPrice > 0 ? price / avgPrice : 1;
      const held = slot - ps.entrySlot;
      const rsol = Number(curve.real_quote_reserves) / SOL;

      let exit = false;
      if (creatorSold.has(mint) && mult < 1.6) exit = true;
      else if (rsol >= P.harvestAll) exit = true;
      else if (mult <= P.stop && held > 30) exit = true;
      else if (ps.peak / Math.max(avgPrice, 1e-30) >= P.trailArm && price <= ps.peak * P.trailKeep) exit = true;
      else if (held >= P.maxHold) exit = true;
      else if (slot - m.lastBuySlot >= P.deadSlots && price < ps.peak * 0.92 && mult < 1.15) exit = true;
      else if (held >= P.stagSlots && mult < 1.04 && slot - m.lastBuySlot >= 120) exit = true;

      if (exit) {
        if (sell(mint, 1)) { this.exitedAt.set(mint, slot); this.pos.delete(mint); }
        continue;
      }
      if (pendingSell.has(mint) || pendingBuy.has(mint)) continue;

      // harvest into graduation strength
      if (rsol >= P.harvestHalf && !ps.harvestedHalf) {
        if (sell(mint, 0.5)) ps.harvestedHalf = true;
        continue;
      }
      // partial take-profits recycle capital and bank the tide
      const tps = [P.tp1, P.tp2, P.tp3];
      if (ps.tpDone < 3 && mult >= tps[ps.tpDone]) {
        if (sell(mint, P.tpFrac)) { ps.tpDone++; ps.lastRungPrice = price; }
        continue;
      }
      // upgrade a proven probe: price up or crowd still dense
      if (!ps.upgraded && held >= 12) {
        const s = this.crowd(m, slot);
        if (mult >= P.upMult || (s.ok && mult >= P.upCrowdMult)) {
          if (buy(mint, P.upgrade)) { ps.upgraded = true; ps.lastRungPrice = price; ps.spent += P.upgrade; }
          continue;
        }
        if (held >= P.probeCutSlots && mult < P.probeCutMult) { // unproven probe: cut it, free the slot
          if (sell(mint, 1)) { this.exitedAt.set(mint, slot); this.pos.delete(mint); }
          continue;
        }
      }
      // dip rungs: small, many, only while the crowd has not fled
      if (ps.upgraded && ps.rungs < P.maxRungs) {
        const ref = Math.min(ps.peak, ps.lastRungPrice / (1 - P.rungDip));
        const trigger = ps.lastRungPrice * (1 - P.rungDip);
        if (price <= trigger && price >= ps.peak * 0.45 && rsol >= 3.5) {
          const s = this.crowd(m, slot);
          if (s.sellShare <= 0.45 && slot - m.lastBuySlot <= 90) {
            if (buy(mint, P.rung * (1 + ps.rungs * 0.12))) {
              ps.rungs++; ps.lastRungPrice = price; ps.spent += P.rung;
              void ref;
            }
          }
        } else if (price > ps.lastRungPrice * 1.18) {
          ps.lastRungPrice = price; // re-arm ladder under a fresh peak
          if (ps.rungs > 0) ps.rungs = Math.max(0, ps.rungs - 1);
        }
      }
    }
    // forget positions the account no longer holds
    for (const mint of [...this.pos.keys()]) {
      if (!state.positions.has(mint) && !pendingBuy.has(mint)) this.pos.delete(mint);
    }

    // ---- new entries ----
    const committed = state.committedPositionCount();
    const elapsed = slot - this.firstSlot;
    const paceNeed = Math.min(P.paceTarget, Math.floor(elapsed / P.pacePer));
    const behindPace = this.roundTrips.size + committed < paceNeed;
    let slotsFree = Math.max(0, state.hello.caps.max_open_positions - committed);

    if (slotsFree > 0 && budget > 0.03) {
      const cands: { mint: string; score: number; ok: boolean }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingBuy.has(mint)) continue;
        const m = this.mints.get(mint)!;
        if (m.done || m.price <= 0) continue;
        if (slot - (this.exitedAt.get(mint) ?? -1e9) < P.cooldown) continue;
        const s = this.crowd(m, slot);
        const runup = m.firstPrice > 0 ? m.price / m.firstPrice : 99;
        const ok = s.buys >= P.minBuys && s.buyers >= P.minBuyers && s.net >= P.minNet &&
          s.sellShare <= P.maxSellShare && s.whale <= P.maxWhale &&
          runup <= P.maxRunup && m.rsol >= P.rsolMin && m.rsol <= P.rsolMax &&
          slot - m.born <= P.maxAge && m.price <= m.peak * P.maxVsPeak && m.price >= m.peak * P.minVsPeak &&
          s.accel >= P.accelMin && s.net / Math.max(1, s.buyers) >= P.minNetPerBuyer && s.net / Math.max(1, s.buyers) <= P.maxNetPerBuyer;
        const loose = s.buys >= P.looseBuys && s.buyers >= P.looseBuyers && s.net >= P.looseNet &&
          s.sellShare <= 0.4 && m.rsol >= 3 && m.rsol <= 55 && runup <= 2.6;
        if (ok || (behindPace && loose)) {
          cands.push({ mint, ok, score: s.net * Math.sqrt(s.buyers) / (1 + s.sellShare * 3) });
        }
      }
      cands.sort((a, b) => Number(b.ok) - Number(a.ok) || b.score - a.score);
      for (const c of cands) {
        if (slotsFree <= 0 || budget <= 0.03) break;
        const size = c.ok ? P.probe : P.paceProbe;
        if (!c.ok && slot - this.lastPaceSlot < 250) continue;
        if (buy(c.mint, size)) {
          slotsFree--;
          if (!c.ok) this.lastPaceSlot = slot;
          this.pos.set(c.mint, {
            entrySlot: slot, peak: this.mints.get(c.mint)!.price, rungs: 0,
            upgraded: false, lastRungPrice: this.mints.get(c.mint)!.price,
            harvestedHalf: false, tpDone: 0, probePrice: this.mints.get(c.mint)!.price, spent: size,
          });
        }
      }
    }
    return orders;
  }

  crowd(m: Mint, slot: number) {
    if (m.cSlot === slot && m.cVal) return m.cVal;
    const v = this.crowdRaw(m, slot);
    m.cSlot = slot; m.cVal = v;
    return v;
  }
  crowdRaw(m: Mint, slot: number) {
    let buys = 0, buySol = 0, sellSol = 0, whale = 0, recent = 0;
    const buyers = new Set<string>();
    const perUser = new Map<string, number>();
    for (const t of m.ticks) {
      if (t.slot < slot - P.win) continue;
      if (t.buy) {
        buys++; buySol += t.sol; buyers.add(t.user); if (t.slot >= slot - 10) recent++;
        const v = (perUser.get(t.user) ?? 0) + t.sol;
        perUser.set(t.user, v);
        if (v > whale) whale = v;
      } else sellSol += t.sol;
    }
    const gross = buySol + sellSol;
    return {
      buys, buyers: buyers.size, net: buySol - sellSol,
      sellShare: gross > 0 ? sellSol / gross : 1,
      whale: buySol > 0 ? whale / buySol : 1,
      ok: buys >= P.minBuys && buyers.size >= P.minBuyers && buySol - sellSol >= P.minNet,
      accel: buys > 0 ? recent / buys : 0,
    };
  }
}

export function makeStrategy() {
  const s = new SecondTide();
  return { onBatch: (state: BotState, batch: Batch) => s.onBatch(state, batch) };
}
