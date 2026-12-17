import { useCallback, useEffect, useRef, useState } from 'react';
import { api, newKey, ApiResult } from './api';

type Zone = { id: number; tempClass: 'FROZEN' | 'CHILLED'; capacity: number; booked: number; operational: boolean };
type Truck = { id: string; plate: string; origin: string; destination: string; status: string; lat: number; lng: number; eta_minutes: number; zones: Zone[] };
type Move = { allocationId: number; bookingId: string; toTruckId: string; pallets: number; etaMinutes: number };
type Plan = { id: number; strategy: string; planner: string; status: string; moves: Move[]; unresolved: { bookingId: string; pallets: number; reason: string }[]; rationale: string[]; score: number; version: number; decided_by: string | null };
type Incident = { id: number; truck_id: string; type: string; status: string; created_at: string; plans: Plan[] };
type Booking = { id: string; customer: string; temp_class: string; pallets: number; priority: string; status: string; legs: { truckId: string; pallets: number; status: string }[] };
type State = { trucks: Truck[]; bookings: Booking[]; incidents: Incident[] };

const pretty = (v: unknown) => JSON.stringify(v, null, 2);

export default function App() {
  const [state, setState] = useState<State | null>(null);
  const [inv, setInv] = useState<any>(null);
  const [chain, setChain] = useState<any>(null);
  const [audit, setAudit] = useState<any[]>([]);
  const [log, setLog] = useState<{ title: string; res: ApiResult }[]>([]);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const [s, i, c, a] = await Promise.all([api('GET', '/api/state'), api('GET', '/api/invariants'), api('GET', '/api/audit/verify'), api('GET', '/api/audit?limit=14')]);
    if (s.ok) setState(s.body);
    setInv(i.body); setChain(c.body); setAudit(a.body ?? []);
  }, []);

  // Live updates over SSE, coalesced; slow poll as a safety net.
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    refresh();
    const es = new EventSource('/api/events');
    es.onmessage = () => { window.clearTimeout(timer.current); timer.current = window.setTimeout(refresh, 250); };
    const poll = window.setInterval(refresh, 8000);
    return () => { es.close(); window.clearInterval(poll); };
  }, [refresh]);

  const run = async (title: string, fn: () => Promise<ApiResult>) => {
    setBusy(title);
    try { const res = await fn(); setLog((l) => [{ title, res }, ...l].slice(0, 8)); } finally { setBusy(null); refresh(); }
  };

  return (
    <div className="app">
      <header>
        <div>
          <h1>❄ ColdChain Ops Console</h1>
          <p className="muted">Pallet-slot allocation · atomic split booking · disruption rescue · audited dispatcher decisions</p>
        </div>
        <div className="badges">
          <span className={`badge ${inv?.ok ? 'good' : 'bad'}`} title="No oversold zones, no counter drift, no partially booked shipments">
            {inv ? (inv.ok ? '✔ invariants hold' : '✖ INVARIANT VIOLATION') : '…'}
          </span>
          <span className={`badge ${chain?.ok ? 'good' : 'bad'}`} title="SHA-256 hash chain over the audit log">
            {chain ? (chain.ok ? `✔ audit chain intact (${chain.rows})` : '✖ AUDIT CHAIN BROKEN') : '…'}
          </span>
          <button className="ghost" onClick={() => run('reset', () => api('POST', '/api/admin/reset'))}>Reset demo data</button>
        </div>
      </header>

      <div className="grid">
        <section className="col">
          <h2>Fleet &amp; capacity</h2>
          {state?.trucks.map((t) => <TruckCard key={t.id} t={t} run={run} />)}
        </section>

        <section className="col">
          <BookingForm run={run} busy={busy} />
          <Simulators run={run} busy={busy} target={state?.trucks.find((t) => t.status === 'ACTIVE')?.id} />
          <h2>Latest bookings</h2>
          <div className="list">
            {state?.bookings.slice(0, 8).map((b) => (
              <div key={b.id} className="row">
                <b>{b.id}</b> <span className="muted">{b.customer}</span>
                <span className={`chip ${b.temp_class}`}>{b.temp_class}</span> {b.pallets} pal
                {b.priority === 'HIGH_VALUE_MEDICAL' && <span className="chip med">MEDICAL</span>}
                <div className="muted small">{b.legs.filter((l) => l.status === 'ACTIVE' && l.pallets > 0).map((l) => `${l.truckId}×${l.pallets}`).join(' + ')} {b.status === 'RELOCATED' && '· relocated'}</div>
              </div>
            ))}
          </div>
        </section>

        <section className="col sticky">
          <h2>Disruptions &amp; rescue plans</h2>
          {state?.incidents.length === 0 && <p className="muted">No incidents. Trigger one from a truck card (e.g. CC-101 → cooling failure).</p>}
          {state?.incidents.map((i) => <IncidentCard key={i.id} i={i} trucks={state.trucks} run={run} />)}
          <h2>Audit trail (hash-chained)</h2>
          <div className="list mono small">
            {audit.map((a) => <div key={a.seq} className="row">#{a.seq} {a.action} · {a.actor} · {a.entity}:{a.entity_id} <span className="muted">{String(a.hash).slice(0, 10)}…</span></div>)}
          </div>
        </section>
      </div>

      <section className="logbox">
        <h2>API responses {busy && <span className="muted">· running {busy}…</span>}</h2>
        {log.map((l, idx) => (
          <details key={idx} open={idx === 0}>
            <summary><span className={`badge ${l.res.ok ? 'good' : 'bad'}`}>{l.res.status}</span> {l.title}</summary>
            <pre>{pretty(l.res.body)}</pre>
          </details>
        ))}
      </section>
    </div>
  );
}

type Run = (title: string, fn: () => Promise<ApiResult>) => Promise<void>;

function TruckCard({ t, run }: { t: Truck; run: Run }) {
  return (
    <div className={`card truck ${t.status}`}>
      <div className="between"><b>{t.id}</b><span className={`chip st-${t.status}`}>{t.status}</span></div>
      <div className="muted small">{t.origin} → {t.destination} · {t.plate} · {t.lat.toFixed(2)}, {t.lng.toFixed(2)}</div>
      {t.zones.map((z) => {
        const pct = Math.round((z.booked / z.capacity) * 100);
        return (
          <div key={z.id} className="zone">
            <div className="between small"><span className={`chip ${z.tempClass}`}>{z.tempClass === 'FROZEN' ? '−20°C' : '2–8°C'}</span><span>{z.booked}/{z.capacity} pallets {!z.operational && <b className="bad-text">· OFFLINE</b>}</span></div>
            <div className="bar"><div className={`fill ${z.tempClass} ${!z.operational ? 'off' : ''}`} style={{ width: `${pct}%` }} /></div>
          </div>
        );
      })}
      {t.status === 'ACTIVE' && (
        <div className="btns">
          <button className="warn" onClick={() => run(`${t.id} cooling failure`, () => api('POST', '/api/incidents', { truckId: t.id, type: 'COOLING_FAILURE' }, { 'Idempotency-Key': newKey() }))}>Cooling failure</button>
          <button className="warn" onClick={() => run(`${t.id} breakdown`, () => api('POST', '/api/incidents', { truckId: t.id, type: 'BREAKDOWN' }))}>Breakdown</button>
          <button className="ghost" onClick={() => run(`${t.id} delay`, () => api('POST', '/api/incidents', { truckId: t.id, type: 'DELAY', delayMinutes: 120 }))}>Delay</button>
        </div>
      )}
    </div>
  );
}

function BookingForm({ run, busy }: { run: Run; busy: string | null }) {
  const [f, setF] = useState({ customer: 'Demo Pharma Ltd', tempClass: 'FROZEN', pallets: 4, priority: 'STANDARD', spoilageHours: 48, allowSplit: true, chaos: false });
  const [key, setKey] = useState(newKey());
  const payload = () => ({ customer: f.customer, tempClass: f.tempClass, pallets: Number(f.pallets), priority: f.priority, spoilageHours: Number(f.spoilageHours), allowSplit: f.allowSplit, origin: 'DHK', destination: 'CTG', ...(f.chaos ? { chaosFailAfterLegs: 1 } : {}) });
  const send = (k: string, label: string) => run(label, () => api('POST', '/api/bookings', payload(), { 'Idempotency-Key': k }));
  return (
    <div className="card">
      <h2>Book pallet slots (DHK → CTG)</h2>
      <div className="form">
        <label>Customer<input value={f.customer} onChange={(e) => setF({ ...f, customer: e.target.value })} /></label>
        <label>Temperature<select value={f.tempClass} onChange={(e) => setF({ ...f, tempClass: e.target.value })}><option value="FROZEN">−20°C Frozen</option><option value="CHILLED">2–8°C Chilled</option></select></label>
        <label>Pallets<input type="number" min={1} max={60} value={f.pallets} onChange={(e) => setF({ ...f, pallets: Number(e.target.value) })} /></label>
        <label>Priority<select value={f.priority} onChange={(e) => setF({ ...f, priority: e.target.value })}><option value="STANDARD">Standard</option><option value="HIGH_VALUE_MEDICAL">High-value medical</option></select></label>
        <label className="inline"><input type="checkbox" checked={f.allowSplit} onChange={(e) => setF({ ...f, allowSplit: e.target.checked })} /> allow split across trucks</label>
        <label className="inline"><input type="checkbox" checked={f.chaos} onChange={(e) => setF({ ...f, chaos: e.target.checked })} /> inject crash after first leg (prove rollback)</label>
      </div>
      <div className="muted small mono">Idempotency-Key: {key}</div>
      <div className="btns">
        <button disabled={!!busy} onClick={() => { send(key, 'booking'); }}>Book</button>
        <button className="ghost" disabled={!!busy} onClick={() => send(key, 'booking (ERP retry, same key)')}>Retry same key</button>
        <button className="ghost" onClick={() => setKey(newKey())}>New key</button>
      </div>
    </div>
  );
}

function Simulators({ run, busy, target }: { run: Run; busy: string | null; target?: string }) {
  return (
    <div className="card">
      <h2>Concurrency simulators</h2>
      <div className="btns">
        <button disabled={!!busy} onClick={() => run('flash surge: 200 concurrent bookings (30% duplicate retries)', () => api('POST', '/api/simulate/surge', { requests: 200, tempClass: 'FROZEN', maxPallets: 6, duplicateRate: 0.3 }))}>Flash surge ×200</button>
        <button disabled={!!busy || !target} title={target ? '' : 'No ACTIVE truck left — reset demo data'} onClick={() => run(`IoT alert storm: 50 duplicate cooling alerts on ${target}`, () => api('POST', '/api/simulate/alert-storm', { truckId: target, type: 'COOLING_FAILURE', count: 50 }))}>Alert storm ×50{target ? ` (${target})` : ''}</button>
      </div>
      <p className="muted small">Surge fires hundreds of simultaneous bookings (with retry duplicates) at the last pallet slots; the result shows confirmed ≤ free capacity and invariants intact.</p>
    </div>
  );
}

function PlanView({ p, trucks, run }: { p: Plan; trucks: Truck[]; run: Run }) {
  const noMoves = p.moves.length === 0;
  const deadTargets = p.moves.filter((m) => trucks.find((t) => t.id === m.toTruckId)?.status !== 'ACTIVE');
  const actionable = p.status === 'PROPOSED' && !noMoves && deadTargets.length === 0;
  return (
    <div className={`plan ${p.status}`}>
      <div className="between"><b>Plan #{p.id} · {p.strategy}</b><span className="chip">{p.status}{p.decided_by ? ` by ${p.decided_by}` : ''}</span></div>
      <div className="muted small">{p.planner} · score {p.score} · v{p.version}</div>
      <ul className="small">{p.rationale.map((r, k) => <li key={k}>{r}</li>)}</ul>
      {p.status === 'PROPOSED' && noMoves && <p className="small bad-text">No automatic rescue is feasible (see reasons). Add capacity, use a manual override, or escalate.</p>}
      {p.status === 'PROPOSED' && deadTargets.length > 0 && <p className="small bad-text">Target truck {deadTargets[0].toTruckId} is no longer ACTIVE — this plan will be re-computed.</p>}
      {actionable && (
        <div className="btns">
          {['ops-manager-A', 'ops-manager-B'].map((who) => (
            <button key={who} onClick={() => run(`approve plan #${p.id} as ${who}`, () => api('POST', `/api/rescue-plans/${p.id}/approve`, { actor: who, expectedVersion: p.version }))}>Approve as {who.slice(-1)}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function IncidentCard({ i, trucks, run }: { i: Incident; trucks: Truck[]; run: Run }) {
  const live = i.plans.filter((p) => p.status === 'PROPOSED' || p.status === 'EXECUTED');
  const history = i.plans.filter((p) => p.status === 'STALE' || p.status === 'SUPERSEDED');
  const actionable = live.filter((p) => p.status === 'PROPOSED' && p.moves.length > 0);
  return (
    <div className={`card incident ${i.status}`}>
      <div className="between"><b>Incident #{i.id} · {i.truck_id}</b><span className={`chip ${i.status === 'OPEN' ? 'st-BROKEN_DOWN' : 'st-ACTIVE'}`}>{i.type} · {i.status}</span></div>
      {live.map((p) => <PlanView key={p.id} p={p} trucks={trucks} run={run} />)}
      {history.length > 0 && (
        <details className="history">
          <summary className="muted small">Plan history ({history.length} stale/superseded)</summary>
          {history.map((p) => <PlanView key={p.id} p={p} trucks={trucks} run={run} />)}
        </details>
      )}
      {i.status === 'OPEN' && (
        <div className="btns">
          <button className="ghost" onClick={() => run(`re-plan incident #${i.id}`, () => api('POST', `/api/incidents/${i.id}/plans`, { strategy: 'FEWEST_SPLITS' }))}>+ Fewest-splits plan</button>
          <button className="warn" disabled={actionable.length === 0} title={actionable.length ? '' : 'Needs at least one feasible proposed plan'} onClick={() => run(`dispatcher race on incident #${i.id}`, () => api('POST', '/api/simulate/dispatcher-race', { incidentId: i.id }))}>⚡ Race A vs B (same second)</button>
        </div>
      )}
    </div>
  );
}
