import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Undo2 } from 'lucide-react';

export interface CalibrationSet {
  id: string; type: 'DARK' | 'FLAT' | 'BIAS'; filter: string | null; exposure: number; temp: number | null; angle: number | null;
  gain: number | null; offset: number | null; bin: number; count: number; first: string; last: string; dark_flat: string | null;
}
export interface Need {
  kind: 'DARK' | 'FLAT'; lights: number; filter: string | null; exposure: number | null; temp: number | null; angle: number | null;
  gain: number | null; offset: number | null; first: string; last: string; set_id: string | null; days_apart: number | null;
  status: 'ok' | 'pocs' | 'lluny' | 'falta';
}
type Missing = Need & { projects: { id: number; name: string; lights: number }[] };
export interface CalibrationData {
  sets: CalibrationSet[];
  needs: Record<string, Need[]>;
  missing: Missing[];
  fixes: { batch: number; label: string; new_type: string; count: number }[];
}

export async function fetchCalibration(): Promise<CalibrationData> {
  const r = await fetch('/api/calibration');
  const data = await r.json().catch(() => ({}));
  if (!data.success) throw new Error(data.error || `Error ${r.status}`);
  return data;
}

const day = (d: string) => (d ? d.split('-').reverse().join('/') : 'sense data');
const range = (a: string, b: string) => (a === b ? day(a) : `${day(a)} a ${day(b)}`);
const secs = (n: number | null) => `${(n ?? 0).toLocaleString('ca', { maximumFractionDigits: 2 })} s`;
const degC = (n: number | null) => (n === null ? 'temperatura desconeguda' : `${Math.round(n)} °C`);
const degrees = (n: number | null) => (n === null ? 'angle desconegut' : `${Math.round(n) % 360}°`);

export const needLabel = (n: Need) => n.kind === 'DARK'
  ? `Darks de ${secs(n.exposure)}, ${degC(n.temp)}, gain ${n.gain ?? '?'}`
  : `Flats ${n.filter || 'sense filtre'}, ${degrees(n.angle)}`;

/** One line per kind of dark or flat that a project needs. */
export const NeedsList: React.FC<{ needs: Need[]; sets: CalibrationSet[] }> = ({ needs, sets }) => {
  const byId = new Map<string, CalibrationSet>(sets.map(s => [s.id, s]));
  return (
    <ul className="space-y-1.5 text-xs">
      {needs.map((n, i) => {
        const set = n.set_id ? byId.get(n.set_id) : undefined;
        const ok = n.status === 'ok';
        return (
          <li key={i} className="flex items-start gap-2">
            {ok ? <CheckCircle2 className="w-3.5 h-3.5 mt-px shrink-0 text-emerald-400" /> : <AlertTriangle className={`w-3.5 h-3.5 mt-px shrink-0 ${n.status === 'falta' ? 'text-rose-400' : 'text-amber-400'}`} />}
            <span className="text-slate-300">
              <strong className="font-medium text-slate-100">{needLabel(n)}</strong> per a {n.lights} {n.lights === 1 ? 'light' : 'lights'}:{' '}
              {!set ? <span className="text-rose-300">no n'hi ha</span> : (
                <>
                  {set.count} del {range(set.first, set.last)}
                  {n.status === 'pocs' && <span className="text-amber-300">, són pocs</span>}
                  {n.status === 'lluny' && <span className="text-amber-300">, a {n.days_apart} dies dels lights: la pols pot haver canviat</span>}
                  {set.type === 'FLAT' && !set.dark_flat && <span className="text-amber-300">, sense dark flats de {secs(set.exposure)}</span>}
                </>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
};

const th = 'px-3 py-2 text-left font-medium text-slate-400';
const td = 'px-3 py-2 text-slate-200 tabular-nums';

export const CalibrationView: React.FC = () => {
  const [data, setData] = useState<CalibrationData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);

  const load = useCallback(async () => {
    try { setData(await fetchCalibration()); setError(null); } catch (e: any) { setError(e.message || String(e)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const undo = async (batch: number) => {
    const r = await fetch(`/api/type-fixes/${batch}/undo`, { method: 'POST' });
    const d = await r.json().catch(() => ({}));
    if (!d.success) setError(d.error || `Error ${r.status}`); else await load();
  };

  if (!data) {
    return (
      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-5 text-sm">
        {error ? <p role="alert" className="text-rose-300">{error}</p> : <p className="flex items-center gap-2 text-slate-400"><Loader2 className="w-4 h-4 animate-spin" /> Repassant darks i flats…</p>}
      </main>
    );
  }

  const main = data.missing.filter(m => m.lights >= 10);
  const missing = showAll ? data.missing : main;
  const rest = data.missing.length - main.length;
  const darks = data.sets.filter(s => s.type !== 'FLAT');
  const flats = data.sets.filter(s => s.type === 'FLAT');

  return (
    <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-5 space-y-6">
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}

      <section className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-white">Què falta</h2>
          <button onClick={load} aria-label="Actualitzar" title="Actualitzar" className="p-1.5 text-slate-300 border border-slate-700 rounded-md hover:bg-slate-800"><RefreshCw className="w-3.5 h-3.5" /></button>
        </div>
        {missing.length === 0 ? (
          <p className="flex items-center gap-2 text-sm text-emerald-300"><CheckCircle2 className="w-4 h-4" /> Els projectes per processar tenen darks i flats.</p>
        ) : (
          <>
            <ul className="bg-[#161B22] border border-slate-700/60 rounded-lg divide-y divide-slate-700/60">
              {missing.map((m, i) => (
                <li key={i} className="px-4 py-2.5 flex flex-wrap items-baseline gap-x-4 gap-y-1 text-xs">
                  <span className="text-sm font-medium text-slate-100">{needLabel(m)}</span>
                  <span className="text-slate-300">{m.lights} {m.lights === 1 ? 'light' : 'lights'}, {range(m.first, m.last)}</span>
                  <span className="text-slate-400">{m.projects.map(p => p.name).join(', ')}</span>
                </li>
              ))}
            </ul>
            <p className="text-xs text-slate-400">Els darks es poden fer qualsevol dia. Els flats només serveixen si no s'ha tocat el tren òptic des d'aquells lights.</p>
          </>
        )}
        {rest > 0 && (
          <button onClick={() => setShowAll(v => !v)} className="text-xs underline text-blue-300">
            {showAll ? 'Amagar els grups petits' : `Veure també ${rest} ${rest === 1 ? 'grup' : 'grups'} de menys de 10 lights`}
          </button>
        )}
      </section>

      <div className="grid lg:grid-cols-2 gap-6 items-start">
        <section className="space-y-2 min-w-0">
          <h2 className="text-sm font-semibold text-white">Darks ({darks.length} {darks.length === 1 ? 'joc' : 'jocs'})</h2>
          <div className="overflow-x-auto bg-[#161B22] border border-slate-700/60 rounded-lg">
            <table className="w-full text-xs whitespace-nowrap">
              <thead><tr><th className={th}>Exposició</th><th className={th}>Temp.</th><th className={th}>Gain</th><th className={th}>Quants</th><th className={th}>Data</th></tr></thead>
              <tbody>
                {darks.map(s => (
                  <tr key={s.id} className="border-t border-slate-700/60">
                    <td className={td}>{s.exposure < 0.005 ? '0 s (bias)' : secs(s.exposure)}</td><td className={td}>{s.temp === null ? '?' : `${Math.round(s.temp)} °C`}</td>
                    <td className={td}>{s.gain ?? '?'}</td><td className={td}>{s.count}</td><td className={td}>{range(s.first, s.last)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
        <section className="space-y-2 min-w-0">
          <h2 className="text-sm font-semibold text-white">Flats ({flats.length} {flats.length === 1 ? 'joc' : 'jocs'})</h2>
          <div className="overflow-x-auto bg-[#161B22] border border-slate-700/60 rounded-lg">
            <table className="w-full text-xs whitespace-nowrap">
              <thead><tr><th className={th}>Filtre</th><th className={th}>Angle</th><th className={th}>Exposició</th><th className={th}>Quants</th><th className={th}>Data</th><th className={th}>Dark flats</th></tr></thead>
              <tbody>
                {flats.map(s => (
                  <tr key={s.id} className="border-t border-slate-700/60">
                    <td className={td}>{s.filter || '?'}</td><td className={td}>{s.angle === null ? <span className="text-amber-300">desconegut</span> : degrees(s.angle)}</td>
                    <td className={td}>{secs(s.exposure)}</td><td className={td}>{s.count}</td><td className={td}>{range(s.first, s.last)}</td>
                    <td className={td}>{s.dark_flat ? 'Sí' : <span className="text-amber-300">No</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>

      {data.fixes.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-semibold text-white">Tipus corregits</h2>
          <ul className="space-y-1 text-xs text-slate-300">
            {data.fixes.map(f => (
              <li key={f.batch} className="flex items-center gap-3">
                <span>{f.label}: {f.count} lights marcats com a {f.new_type}</span>
                <button onClick={() => undo(f.batch)} className="inline-flex items-center gap-1 underline text-blue-300"><Undo2 className="w-3 h-3" /> Desfer</button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </main>
  );
};
