import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, Wrench } from 'lucide-react';

interface LostGroup { folder: string; object: string; type: string; count: number; first: string; last: string; }
interface Report {
  available: boolean; on_nas: number; without_hash: number; repeated: number; lost: number; lost_groups: LostGroup[];
}
interface State {
  running: boolean; phase: string; total: number; processed: number; hashed: number; removed: number;
  failed: number; backup: string | null; message: string;
}

/** Old imports: repeated rows with a dead path, and frames missing on the NAS. */
export const RepairPanel: React.FC<{ onFinished: () => void }> = ({ onFinished }) => {
  const [report, setReport] = useState<Report | null>(null);
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [showLost, setShowLost] = useState(false);
  const wasRunning = useRef(false);
  const finished = useRef(onFinished);
  finished.current = onFinished;

  const load = useCallback(async () => {
    try {
      const r = await fetch('/api/repair');
      const data = await r.json();
      if (!data.success) throw new Error(data.error);
      setState(data.state);
      if (data.report) setReport(data.report);
      if (wasRunning.current && !data.state.running) finished.current();
      wasRunning.current = data.state.running;
      setError(null);
    } catch (e: any) { setError(e.message || String(e)); }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!state?.running) return;
    const t = setInterval(load, 1500);
    return () => clearInterval(t);
  }, [state?.running, load]);

  const start = async () => {
    setError(null);
    const r = await fetch('/api/repair/start', { method: 'POST' });
    const data = await r.json().catch(() => ({}));
    if (!data.success) setError(data.error || `Error ${r.status}`);
    await load();
  };

  const forget = async (g: LostGroup) => {
    setError(null);
    const r = await fetch('/api/repair/forget', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ folder: g.folder, object: g.object, type: g.type })
    });
    const data = await r.json().catch(() => ({}));
    if (!data.success) setError(data.error || `Error ${r.status}`); else finished.current();
    setConfirming(null);
    await load();
  };

  if (error && !report) return <p role="alert" className="text-xs text-rose-300">{error}</p>;
  if (!report?.available && !state?.running) return null;
  const pending = report ? report.repeated + report.without_hash : 0;
  if (!state?.running && !pending && !report?.lost && state?.phase !== 'done') return null;

  return (
    <section className="border border-slate-700 rounded-lg p-4 space-y-3 text-xs text-slate-300">
      <h4 className="flex items-center gap-2 text-sm font-semibold text-slate-100"><Wrench className="w-4 h-4 text-amber-400" /> Importacions antigues</h4>

      {state?.running ? (
        <div className="space-y-2" role="status">
          <p className="flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin" />
            {state.phase === 'hashing' ? `Llegint fitxers del NAS: ${state.processed} de ${state.total}` : 'Traient registres repetits…'}
          </p>
          <div className="h-1.5 rounded bg-slate-800 overflow-hidden">
            <div className="h-full bg-blue-500" style={{ width: `${state.total ? (100 * state.processed) / state.total : 0}%` }} />
          </div>
          <p className="text-slate-400">Pots tancar aquesta finestra: la neteja continua al NAS.</p>
        </div>
      ) : (
        <>
          {state?.phase === 'done' && (
            <p className="flex items-center gap-2 text-emerald-300">
              <CheckCircle2 className="w-4 h-4" />
              Neteja acabada: {state.removed} registres repetits trets{state.failed > 0 && `, ${state.failed} fitxers no s'han pogut llegir`}.
            </p>
          )}
          {state?.phase === 'error' && <p role="alert" className="text-rose-300">La neteja s'ha aturat: {state.message}</p>}
          {report && pending > 0 && (
            <>
              {report.repeated > 0 && <p><b className="text-slate-100">{report.repeated}</b> registres tenen una ruta que ja no existeix i són repetits d'una foto que sí que és al NAS.</p>}
              {report.without_hash > 0 && <p><b className="text-slate-100">{report.without_hash}</b> fotos del NAS encara no tenen empremta SHA-256. Cal llegir-les per saber si estan repetides.</p>}
              <button onClick={start} className="inline-flex items-center gap-1.5 px-3 py-1.5 font-medium text-white bg-blue-600 hover:bg-blue-700 rounded-md">Netejar el catàleg</button>
              <p className="text-slate-400">Només es treuen registres del catàleg. No s'esborra cap foto, i abans es fa una còpia de la base de dades.</p>
            </>
          )}
          {report && report.lost > 0 && (
            <div className="space-y-2">
              <p>
                <b className="text-slate-100">{report.lost}</b> fotos són al catàleg però no es troben al NAS. Si no els vols, els pots treure del catàleg.{' '}
                <button onClick={() => setShowLost(v => !v)} aria-expanded={showLost} className="underline text-blue-300">{showLost ? 'Amagar' : 'Veure quines són'}</button>
              </p>
              {showLost && (
                <ul className="max-h-56 overflow-y-auto space-y-1 bg-slate-950/60 border border-slate-800 rounded p-2">
                  {report.lost_groups.map(g => (
                    <li key={`${g.folder}|${g.object}|${g.type}`} className="flex flex-wrap gap-x-3">
                      <span className="text-slate-100">{g.object}</span>
                      <span>{g.count} {g.type}</span>
                      <span className="text-slate-400">{g.first === g.last ? g.first : `${g.first} a ${g.last}`}</span>
                      <span className="font-mono text-slate-400 break-all">{g.folder}</span>
                      {confirming === `${g.folder}|${g.object}|${g.type}` ? (
                        <span className="ml-auto flex gap-3">
                          <button onClick={() => forget(g)} className="underline text-rose-300">Sí, treure {g.count}</button>
                          <button onClick={() => setConfirming(null)} className="underline text-slate-300">No</button>
                        </span>
                      ) : (
                        <button onClick={() => setConfirming(`${g.folder}|${g.object}|${g.type}`)} className="ml-auto underline text-blue-300">Treure del catàleg</button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {error && <p role="alert" className="text-rose-300">{error}</p>}
        </>
      )}
    </section>
  );
};
