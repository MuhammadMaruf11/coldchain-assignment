import { haversineKm } from './util';

export type Strategy = 'BALANCED' | 'FASTEST' | 'FEWEST_SPLITS';

export interface Cargo {
  allocationId: number; bookingId: string; customer: string; fromZoneId: number; pallets: number;
  tempClass: string; priority: string; destination: string; deadline: Date;
}
export interface Candidate {
  zoneId: number; truckId: string; plate: string; tempClass: string; free: number; capacity: number;
  lat: number; lng: number; destination: string;
}
export interface Move {
  allocationId: number; bookingId: string; customer: string; fromZoneId: number; toZoneId: number;
  toTruckId: string; pallets: number; etaMinutes: number;
}
export interface Unresolved { allocationId: number; bookingId: string; pallets: number; reason: string }
export interface Proposal { moves: Move[]; unresolved: Unresolved[]; rationale: string[]; score: number; planner: string }

export const AVG_SPEED_KMH = 50;
export const HANDLING_MIN = 15;

export const travelMinutes = (from: { lat: number; lng: number }, to: { lat: number; lng: number }) =>
  Math.round((haversineKm(from, to) / AVG_SPEED_KMH) * 60) + HANDLING_MIN;

const WEIGHTS: Record<Strategy, { time: number; split: number; fit: number }> = {
  FASTEST: { time: 3, split: 0.5, fit: 0.2 },
  FEWEST_SPLITS: { time: 0.5, split: 3, fit: 0.5 },
  BALANCED: { time: 1.5, split: 1.5, fit: 0.5 },
};

/** Optional hook: an LLM may re-order ALREADY-FEASIBLE candidates. It can never add one. */
export type Ranker = (item: Cargo, feasible: { zoneId: number; truckId: string; etaMinutes: number; free: number }[]) => Promise<number[] | null>;

/**
 * Local, deterministic, explainable rescue planner (no API key, no network).
 *  - Hard constraints (temperature class, destination, free capacity, arrival-before-spoilage) FILTER candidates.
 *  - Soft weights (strategy) only RANK candidates that already passed the filters.
 *  - Medical cargo and earliest spoilage deadlines are planned first and get first pick of scarce capacity.
 * The proposal is re-validated under row locks at approval time (incidents.ts), so a stale or wrong
 * suggestion — from this heuristic or from an LLM — can never move cargo unsafely.
 */
export async function planRescue(args: {
  cargo: Cargo[]; candidates: Candidate[]; from: { lat: number; lng: number }; now: Date; strategy: Strategy; ranker?: Ranker | null;
}): Promise<Proposal> {
  const { candidates, from, now, strategy, ranker } = args;
  const w = WEIGHTS[strategy];
  const free = new Map(candidates.map((c) => [c.zoneId, c.free]));
  const cargo = [...args.cargo].sort((a, b) => Number(b.priority === 'HIGH_VALUE_MEDICAL') - Number(a.priority === 'HIGH_VALUE_MEDICAL') || a.deadline.getTime() - b.deadline.getTime() || a.allocationId - b.allocationId);

  const moves: Move[] = [];
  const unresolved: Unresolved[] = [];
  const rationale: string[] = [];
  let aiUsed = false;
  let ratioSum = 0;

  for (const item of cargo) {
    let remaining = item.pallets;
    const slack = (item.deadline.getTime() - now.getTime()) / 60_000;
    while (remaining > 0) {
      const compatible = candidates.filter((c) => c.tempClass === item.tempClass && c.destination === item.destination);
      const withCapacity = compatible.filter((c) => (free.get(c.zoneId) ?? 0) > 0);
      const feasible = withCapacity
        .map((c) => ({ c, eta: travelMinutes(from, c), f: free.get(c.zoneId) ?? 0 }))
        .filter((x) => x.eta <= slack);
      if (feasible.length === 0) {
        const sameLane = candidates.filter((c) => c.destination === item.destination);
        const reason = sameLane.length === 0 ? 'NO_ACTIVE_TRUCK_ON_LANE' : compatible.length === 0 ? 'NO_COMPATIBLE_TEMPERATURE_ZONE' : withCapacity.length === 0 ? 'NO_SPARE_CAPACITY' : 'SPOILAGE_WINDOW_TOO_TIGHT';
        unresolved.push({ allocationId: item.allocationId, bookingId: item.bookingId, pallets: remaining, reason });
        rationale.push(`${item.bookingId} (${remaining} pal): UNRESOLVED — ${reason}`);
        break;
      }
      const scored = feasible
        .map((x) => ({
          ...x,
          score: w.time * (x.eta / Math.max(slack, 1)) + w.split * (x.f < remaining ? 1 : 0) + w.fit * ((x.f - Math.min(x.f, remaining)) / x.c.capacity),
        }))
        .sort((a, b) => a.score - b.score || a.c.zoneId - b.c.zoneId);

      let pick = scored[0];
      if (ranker) {
        try {
          const order = await ranker(item, scored.map((s) => ({ zoneId: s.c.zoneId, truckId: s.c.truckId, etaMinutes: s.eta, free: s.f })));
          const chosen = order?.map((id) => scored.find((s) => s.c.zoneId === id)).find(Boolean);
          if (chosen) { if (chosen.c.zoneId !== pick.c.zoneId) aiUsed = true; pick = chosen; }
        } catch { /* LLM unavailable -> deterministic choice stands */ }
      }

      const take = Math.min(remaining, pick.f);
      moves.push({
        allocationId: item.allocationId, bookingId: item.bookingId, customer: item.customer, fromZoneId: item.fromZoneId,
        toZoneId: pick.c.zoneId, toTruckId: pick.c.truckId, pallets: take, etaMinutes: pick.eta,
      });
      free.set(pick.c.zoneId, pick.f - take);
      remaining -= take;
      ratioSum += pick.eta / Math.max(slack, 1);
      rationale.push(`${item.bookingId} [${item.priority}] ${take}/${item.pallets} pal -> ${pick.c.truckId} ${item.tempClass} (ETA ${pick.eta}m, slack ${Math.round(slack)}m)`);
    }
  }

  const total = args.cargo.reduce((s, c) => s + c.pallets, 0);
  const moved = moves.reduce((s, m) => s + m.pallets, 0);
  const score = total === 0 ? 100 : Math.round(((moved / total) * 100 - (moves.length ? (ratioSum / moves.length) * 10 : 0)) * 10) / 10;
  return { moves, unresolved, rationale, score, planner: aiUsed ? 'local-heuristic+ollama' : ranker ? 'local-heuristic (ollama consulted)' : 'local-heuristic' };
}

/** Optional local LLM (e.g. Ollama) as a *ranking advisor*. Enabled only if OLLAMA_URL is set. */
export function makeOllamaRanker(): Ranker | null {
  const url = process.env.OLLAMA_URL;
  if (!url) return null;
  const model = process.env.OLLAMA_MODEL ?? 'llama3.2';
  return async (item, feasible) => {
    const prompt = `You assist a cold-chain dispatcher. Cargo ${item.bookingId} (${item.priority}, ${item.pallets} pallets, ${item.tempClass}). ` +
      `Candidate zones (JSON): ${JSON.stringify(feasible)}. Reply ONLY with a JSON array of zoneId values, best first.`;
    const res = await fetch(`${url}/api/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ model, prompt, stream: false, format: 'json' }),
    });
    const data: any = await res.json();
    const parsed = JSON.parse(data.response);
    const arr = Array.isArray(parsed) ? parsed : parsed?.zoneIds ?? parsed?.order;
    return Array.isArray(arr) ? arr.map(Number).filter(Number.isFinite) : null;
  };
}
