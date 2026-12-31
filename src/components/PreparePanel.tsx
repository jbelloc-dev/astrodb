import React, { useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, FolderDown, Loader2 } from 'lucide-react';
import { formatBytes } from './DownloadZipModal';
import { canWriteFolders, copyToFolder, pickFolder } from '../utils/workFolder';
import type { CopyProgress, CopyResult, WorkPlan } from '../utils/workFolder';

const day = (d: string) => d.split('-').reverse().join('/');
const btn = 'inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border transition disabled:opacity-40';

/** Copies the frames of an open version to this computer, ready for WBPP. */
export const PreparePanel: React.FC<{ versionId: number }> = ({ versionId }) => {
  const [plan, setPlan] = useState<WorkPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<CopyProgress | null>(null);
  const [result, setResult] = useState<(CopyResult & { where: string }) | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    fetch(`/api/project-versions/${versionId}/plan`)
      .then(r => r.json())
      .then(d => { if (!d.success) throw new Error(d.error); if (alive) setPlan(d.plan); })
      .catch(e => { if (alive) setError(e.message || String(e)); });
    return () => { alive = false; abort.current?.abort(); };
  }, [versionId]);

  const running = progress !== null;
  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [running]);

  const copy = async () => {
    if (!plan) return;
    setError(null); setResult(null); setCancelled(false);
    try {
      const root = await pickFolder();
      if (!root) return;
      abort.current = new AbortController();
      setProgress({ files: 0, bytes: 0, skipped: 0, current: '' });
      const r = await copyToFolder(plan, root, abort.current.signal, setProgress);
      setResult({ ...r, where: `${root.name}\\${plan.folder}` });
    } catch (e: any) {
      if (e?.name === 'AbortError') setCancelled(true);
      else if (e?.name === 'QuotaExceededError') setError('No queda prou espai al disc. Fes lloc i torna-ho a provar: continuarà on s’ha quedat.');
      else if (e?.name === 'NotAllowedError') setError('El navegador no té permís per escriure en aquesta carpeta.');
      else setError(e?.message || String(e));
    } finally { setProgress(null); }
  };

  if (!plan) {
    return error ? <p role="alert" className="text-xs text-rose-300">{error}</p>
      : <p className="flex items-center gap-2 text-xs text-slate-400"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Preparant la llista de fitxers…</p>;
  }

  const { counts } = plan;
  const direct = canWriteFolders();
  const pct = progress && plan.total_bytes ? Math.floor((100 * progress.bytes) / plan.total_bytes) : 0;

  return (
    <section className="border border-slate-700 rounded-lg p-4 space-y-3 text-xs text-slate-300 bg-[#0D1117]/60">
      <h4 className="text-sm font-semibold text-white">Portar els fitxers a aquest ordinador</h4>
      <p>
        {counts.lights} lights, {counts.flats} flats i {counts.darks} darks: <strong className="text-slate-100">{formatBytes(plan.total_bytes)}</strong> a la carpeta <span className="font-mono">{plan.folder}</span>.
      </p>
      {plan.sessions.length > 0 && (
        <div>
          <ul className="space-y-0.5">
            {plan.sessions.map(s => (
              <li key={s.n}><span className="font-mono text-slate-100">SESSION_{s.n}</span> {s.filter}, {Math.round(s.angle ?? 0) % 360}°, flats del {day(s.last)}</li>
            ))}
          </ul>
          <p className="mt-1.5 text-slate-400">Al WBPP, afegeix la paraula clau SESSION a «Grouping Keywords», només a la columna Pre. Així cada light fa servir els seus flats.</p>
        </div>
      )}
      {(plan.missing > 0 || counts.without_flat > 0 || counts.without_dark > 0) && (
        <ul className="space-y-0.5 text-amber-300">
          {plan.missing > 0 && <li>{plan.missing} fotos no es troben al NAS i no s'hi inclouen.</li>}
          {counts.without_flat > 0 && <li>{counts.without_flat} lights no tenen flats. Són a SESSION_0.</li>}
          {counts.without_dark > 0 && <li>{counts.without_dark} lights no tenen darks.</li>}
        </ul>
      )}

      {progress ? (
        <div className="space-y-2" role="status">
          <div className="h-1.5 rounded bg-slate-800 overflow-hidden"><div className="h-full bg-blue-500" style={{ width: `${pct}%` }} /></div>
          <p>{pct} %, {progress.files} de {plan.files.length} fitxers. No tanquis aquesta pestanya ni aquest projecte.</p>
          <button className={`${btn} text-slate-200 border-slate-700 hover:bg-slate-800`} onClick={() => abort.current?.abort()}>Aturar</button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button className={`${btn} text-white bg-blue-600 border-blue-600 hover:bg-blue-700`} disabled={!direct || plan.files.length === 0} onClick={copy}>
            <FolderDown className="w-3.5 h-3.5" /> Copiar a una carpeta
          </button>
          <a className={`${btn} text-slate-200 border-slate-700 hover:bg-slate-800`} href={`/api/project-versions/${versionId}/zip`}>
            <Download className="w-3.5 h-3.5" /> Baixar en ZIP
          </a>
        </div>
      )}
      {!direct && <p className="text-slate-400">Per copiar directament a una carpeta, obre l'app amb Chrome o Edge i per la seva adreça HTTPS. Mentrestant pots fer servir el ZIP, que té les mateixes carpetes.</p>}
      {cancelled && <p className="text-amber-300">Còpia aturada. Si la tornes a començar a la mateixa carpeta, continuarà on s'ha quedat.</p>}
      {error && <p role="alert" className="text-rose-300">{error}</p>}
      {result && (
        <div className="space-y-1">
          <p className={`flex items-start gap-2 ${result.failed.length ? 'text-amber-300' : 'text-emerald-300'}`}>
            {result.failed.length ? <AlertTriangle className="w-4 h-4 shrink-0" /> : <CheckCircle2 className="w-4 h-4 shrink-0" />}
            <span>
              {result.copied} fitxers copiats i verificats a <span className="font-mono">{result.where}</span>
              {result.skipped > 0 && `, ${result.skipped} ja hi eren`}{result.failed.length > 0 && `, ${result.failed.length} han fallat`}.
            </span>
          </p>
          {result.failed.length > 0 && (
            <ul className="max-h-40 overflow-y-auto font-mono text-slate-400">{result.failed.map(f => <li key={f.path}>{f.path}: {f.reason}</li>)}</ul>
          )}
        </div>
      )}
    </section>
  );
};
