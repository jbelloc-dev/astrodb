import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, ArrowLeft, CheckCircle2, ChevronDown, ChevronRight, Circle, Download, FileImage, Folder, History,
  Images, Loader2, Play, Plus, RefreshCw, Search, Sparkles, Trash2, Upload, X
} from 'lucide-react';
import { formatBytes } from './DownloadZipModal';
import { PreparePanel } from './PreparePanel';
import { fetchCalibration, NeedsList } from './CalibrationView';
import type { CalibrationData } from './CalibrationView';
import { ORIGIN_LABEL } from '../utils/origin';
import type { Origin } from '../utils/origin';

type Status = 'pendent' | 'en_proces' | 'processat' | 'lights_nous';

interface ProjectFile { id: number; file_name: string; file_size: number; }
interface Version {
  id: number; version_no: number; legacy: boolean; open: boolean;
  started_at: string | null; processed_on: string | null; notes: string;
  lights: number | null; files: ProjectFile[];
}
interface Project {
  id: number; name: string; origin: Origin; status: Status; lights: number; seconds: number;
  new_lights: number; new_seconds: number; first_date: string | null; last_date: string | null; days: number;
  filters: { name: string; count: number; seconds: number }[];
  objects: { key: string; name: string; count: number }[];
  versions: Version[];
}
interface Listing {
  projects: Project[];
  unidentified_lights: number;
  storage: { path: string; problem: string | null };
}

const STATUS: Record<Status, { label: string; icon: typeof Circle; pill: string }> = {
  pendent: { label: 'Pendent', icon: Circle, pill: 'text-slate-300 bg-slate-500/15 border-slate-500/40' },
  en_proces: { label: 'En procés', icon: Play, pill: 'text-sky-300 bg-sky-500/10 border-sky-500/40' },
  lights_nous: { label: 'Lights nous', icon: Sparkles, pill: 'text-amber-300 bg-amber-500/10 border-amber-500/40' },
  processat: { label: 'Processat', icon: CheckCircle2, pill: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/40' }
};
const ORDER: Status[] = ['pendent', 'en_proces', 'lights_nous', 'processat'];

const btn = 'inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border transition disabled:opacity-40 disabled:cursor-not-allowed';
const primary = `${btn} text-white bg-blue-600 hover:bg-blue-700 border-blue-600`;
const secondary = `${btn} text-slate-200 bg-[#0D1117] hover:bg-slate-800 border-slate-700`;
const field = 'w-full bg-[#0D1117] border border-slate-700 rounded-md px-3 py-1.5 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-blue-500';

const hours = (s: number) => {
  const m = Math.round(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}` : `${m} min`;
};
const day = (d: string | null) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '-');
const isoDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

async function api(url: string, method = 'GET', body?: unknown) {
  const r = await fetch(url, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok || !data.success) throw new Error(data.error || `Error ${r.status}`);
  return data;
}

/** A final file: its picture (opens large) and the link to the original. */
function FinalFile({ file: f }: { file: ProjectFile; key?: number }) {
  // An XISF is kept to go on working in PixInsight; there is no picture to show.
  const xisf = /\.xisf$/i.test(f.file_name);
  const [failed, setFailed] = useState(xisf);
  const url = `/api/project-files/${f.id}`;
  return (
    <li className="w-40 text-xs">
      <a href={failed ? `${url}?download=1` : `${url}/preview`} target={failed ? undefined : '_blank'} rel="noreferrer" className="group block">
        <span className="h-28 rounded-md bg-[#0D1117] border border-slate-700 group-hover:border-slate-500 flex items-center justify-center overflow-hidden">
          {failed
            ? <span className="flex flex-col items-center gap-1 text-slate-400"><FileImage className="w-7 h-7" />{xisf && 'XISF'}</span>
            : <img src={`${url}/preview`} alt={f.file_name} loading="lazy" onError={() => setFailed(true)} className="w-full h-full object-cover" />}
        </span>
        <span className="block mt-1 text-slate-200 break-all">{f.file_name}</span>
      </a>
      {failed && !xisf && <span className="block text-slate-400">Sense previsualització</span>}
      <a href={`${url}?download=1`} className="inline-flex items-center gap-1 text-slate-400 hover:text-white">
        <Download className="w-3 h-3" /> {formatBytes(f.file_size)}
      </a>
    </li>
  );
}

/** XHR and not fetch: it is the only one that reports upload progress. */
function uploadFile(versionId: number, file: File, onProgress: (fraction: number) => void) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/project-versions/${versionId}/files?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = e => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      let data: any = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status < 300 && data.success) resolve();
      else reject(new Error(data.error || `Error ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error('S’ha tallat la connexió'));
    xhr.send(file);
  });
}

type FormMode = { kind: 'close'; version: Version } | { kind: 'legacy' } | { kind: 'files'; version: Version };

/** Closes a version, registers an old one, or adds files to an existing one. */
const VersionForm: React.FC<{
  project: Project;
  mode: FormMode;
  storageProblem: string | null;
  onDone: () => void;
  onChanged: () => void;
  onCancel: () => void;
}> = ({ project, mode, storageProblem, onDone, onChanged, onCancel }) => {
  const [files, setFiles] = useState<File[]>([]);
  const [date, setDate] = useState(mode.kind === 'legacy' ? '' : isoDay(new Date()));
  const [notes, setNotes] = useState(mode.kind === 'close' ? mode.version.notes : '');
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Kept between retries, so a failed upload does not register the version twice.
  const [versionId, setVersionId] = useState<number | null>(mode.kind === 'legacy' ? null : mode.version.id);
  const busy = progress !== null;

  const pick = (list: FileList | null) => {
    const all = Array.from(list || []);
    const picked = all.filter(f => /\.(tiff?|jpe?g|xisf)$/i.test(f.name));
    const other = all.filter(f => !picked.includes(f));
    setError(other.length ? `Només es poden desar TIFF, JPG o XISF. No es pujarà: ${other.map(f => f.name).join(', ')}` : null);
    setFiles(picked);
    // An old processing is dated by its newest file, unless a date is already set.
    if (mode.kind === 'legacy' && !date && picked.length) {
      setDate(isoDay(new Date(Math.max(...picked.map(f => f.lastModified)))));
    }
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setProgress('Desant…');
    try {
      let id = versionId;
      if (id === null) {
        id = (await api(`/api/projects/${project.id}/legacy`, 'POST', { processed_on: date, notes })).version_id as number;
        setVersionId(id);
      }
      let pending = files;
      for (const f of files) {
        await uploadFile(id, f, p => setProgress(p < 1 ? `Pujant ${f.name}: ${Math.round(p * 100)} %` : `Verificant ${f.name}…`));
        pending = pending.filter(x => x !== f);
        setFiles(pending);
      }
      // Closing comes last: only once every file is safe on the NAS.
      if (mode.kind === 'close') await api(`/api/project-versions/${id}/close`, 'POST', { processed_on: date, notes });
      onDone();
    } catch (err: any) {
      setError(err.message || String(err));
      onChanged();
    } finally {
      setProgress(null);
    }
  };

  const title = mode.kind === 'close' ? `Tancar la versió ${mode.version.version_no}`
    : mode.kind === 'legacy' ? 'Afegir un processat antic' : `Afegir fitxers a la versió ${mode.version.version_no}`;

  return (
    <form onSubmit={submit} className="border border-slate-700 rounded-lg p-4 space-y-3 bg-[#0D1117]/60">
      <h4 className="text-sm font-semibold text-white">{title}</h4>
      <label className="block space-y-1">
        <span className="text-xs text-slate-300">Definitius (TIFF, JPG i XISF)</span>
        <input type="file" multiple accept=".tif,.tiff,.jpg,.jpeg,.xisf" disabled={busy || !!storageProblem}
          onChange={e => pick(e.target.files)}
          className="block w-full text-xs text-slate-300 file:mr-3 file:px-3 file:py-1.5 file:rounded-md file:border-0 file:bg-slate-700 file:text-slate-100 file:text-xs disabled:opacity-50" />
      </label>
      {storageProblem && <p className="text-xs text-amber-300">Ara no es poden pujar fitxers. {storageProblem}.</p>}
      {files.length > 0 && (
        <p className="text-xs text-slate-400">
          {plural(files.length, 'fitxer', 'fitxers')} per pujar, {formatBytes(files.reduce((s, f) => s + f.size, 0))}
        </p>
      )}
      {mode.kind !== 'files' && (
        <div className="grid sm:grid-cols-[11rem_1fr] gap-3">
          <label className="block space-y-1">
            <span className="text-xs text-slate-300">Data del processat</span>
            <input type="date" required value={date} disabled={busy || (mode.kind === 'legacy' && versionId !== null)}
              onChange={e => setDate(e.target.value)} className={`${field} [color-scheme:dark]`} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-slate-300">Com s'ha processat</span>
            <textarea rows={3} value={notes} disabled={busy || (mode.kind === 'legacy' && versionId !== null)}
              onChange={e => setNotes(e.target.value)} placeholder="Passos, paleta, què canviaries…" className={field} />
          </label>
        </div>
      )}
      {mode.kind === 'legacy' && (
        <p className="text-xs text-slate-400">Els lights capturats fins a aquesta data comptaran com a processats.</p>
      )}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className={primary} disabled={busy || (mode.kind === 'files' && files.length === 0)}>
          {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
          {mode.kind === 'close' ? 'Tancar versió' : mode.kind === 'legacy' ? 'Desar processat' : 'Pujar fitxers'}
        </button>
        <button type="button" className={secondary} onClick={onCancel} disabled={busy}>Cancel·lar</button>
        {progress && <span className="text-xs text-slate-300" role="status">{progress}</span>}
      </div>
    </form>
  );
};

const ProjectDetail: React.FC<{
  project: Project;
  others: Project[];
  storageProblem: string | null;
  reload: () => Promise<void>;
  onShowLights: (objectName: string, origin: Origin) => void;
  calibration: CalibrationData | null;
}> = ({ project, others, storageProblem, reload, onShowLights, calibration }) => {
  const [newType, setNewType] = useState('DARK');
  const needs = calibration?.needs[project.id] || [];
  const [form, setForm] = useState<FormMode | null>(null);
  const [mergeInto, setMergeInto] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<number | null>(null);
  const open = project.versions.find(v => v.open);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try { await fn(); await reload(); } catch (err: any) { setError(err.message || String(err)); }
    setBusy(false);
  };

  return (
    <div className="px-4 pb-5 pt-1 space-y-4">
      <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-300">
        {project.filters.map(f => (
          <span key={f.name}><strong className="text-slate-100">{f.name}</strong> {f.count} lights, {hours(f.seconds)}</span>
        ))}
        {project.first_date && <span className="text-slate-400">Del {day(project.first_date)} al {day(project.last_date)}</span>}
      </div>

      {!form && (
        <div className="flex flex-wrap gap-2">
          {open ? (
            <button className={primary} disabled={busy} onClick={() => setForm({ kind: 'close', version: open })}>
              <CheckCircle2 className="w-3.5 h-3.5" /> Tancar versió {open.version_no}
            </button>
          ) : (
            <button className={primary} disabled={busy || project.lights === 0}
              onClick={() => run(() => api(`/api/projects/${project.id}/start`, 'POST', {}))}>
              <Play className="w-3.5 h-3.5" /> {project.versions.length ? 'Començar una versió nova' : 'Començar a processar'}
            </button>
          )}
          <button className={secondary} disabled={busy} onClick={() => setForm({ kind: 'legacy' })}>
            <History className="w-3.5 h-3.5" /> Afegir processat antic
          </button>
          {project.objects.map(o => (
            <button key={o.key} className={secondary} onClick={() => onShowLights(o.name, project.origin)}>
              <Images className="w-3.5 h-3.5" /> Veure lights{project.objects.length > 1 ? ` de ${o.name}` : ''}
            </button>
          ))}
        </div>
      )}
      {form && (
        <VersionForm key={form.kind} project={project} mode={form} storageProblem={storageProblem}
          onChanged={reload} onCancel={() => setForm(null)}
          onDone={async () => { await reload(); setForm(null); }} />
      )}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}

      {open && !form && <PreparePanel key={open.id} versionId={open.id} />}

      {needs.length > 0 && (
        <section className="border-t border-slate-700/60 pt-3 space-y-2">
          <h4 className="text-sm font-semibold text-white">Darks i flats</h4>
          <NeedsList needs={needs} sets={calibration!.sets} />
        </section>
      )}

      {project.versions.map(v => (
        <section key={v.id} className="border-t border-slate-700/60 pt-3 space-y-2">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <h4 className="text-sm font-semibold text-white">Versió {v.version_no}</h4>
            <span className="text-slate-400">
              {v.open ? `Començada el ${day(v.started_at)}` : `Processada el ${day(v.processed_on)}`}
              {v.legacy ? ', processat antic' : `, ${plural(v.lights || 0, 'light', 'lights')}`}
            </span>
            <span className="ml-auto flex items-center gap-1">
              {!form && !v.open && (
                <button className="p-1.5 text-slate-400 hover:text-white" title="Afegir fitxers" aria-label={`Afegir fitxers a la versió ${v.version_no}`}
                  onClick={() => setForm({ kind: 'files', version: v })}><Upload className="w-3.5 h-3.5" /></button>
              )}
              {!form && (
                <button className="p-1.5 text-slate-400 hover:text-rose-300" title="Treure la versió" aria-label={`Treure la versió ${v.version_no}`}
                  onClick={() => setConfirmId(v.id)}><Trash2 className="w-3.5 h-3.5" /></button>
              )}
            </span>
          </div>
          {confirmId === v.id && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-200">
              <span>Vols treure la versió {v.version_no}?{v.files.length > 0 && ' Els fitxers es mouran a la carpeta _eliminats del NAS.'}</span>
              <button className={`${btn} text-rose-200 bg-rose-950/60 border-rose-800`} disabled={busy}
                onClick={() => run(async () => { await api(`/api/project-versions/${v.id}`, 'DELETE'); setConfirmId(null); })}>Treure</button>
              <button className={secondary} onClick={() => setConfirmId(null)}>Cancel·lar</button>
            </div>
          )}
          {v.notes && <p className="text-xs text-slate-300 whitespace-pre-wrap max-w-prose">{v.notes}</p>}
          {v.files.length > 0 && (
            <ul className="flex flex-wrap gap-3">
              {v.files.map(f => <FinalFile key={f.id} file={f} />)}
            </ul>
          )}
        </section>
      ))}

      {(project.objects.length > 1 || (project.versions.length === 0 && others.length > 0)) && (
        <div className="border-t border-slate-700/60 pt-3 flex flex-wrap items-center gap-2 text-xs text-slate-400">
          {project.objects.length > 1 && project.objects.map(o => (
            <button key={o.key} className={secondary} disabled={busy} title="Torna'l a un projecte propi"
              onClick={() => run(() => api(`/api/projects/${project.id}/split`, 'POST', { object_key: o.key }))}>
              <X className="w-3 h-3" /> Separar {o.name}
            </button>
          ))}
          {project.versions.length === 0 && (
            <>
              <label htmlFor={`merge-${project.id}`}>És part d'un altre projecte (un panell, un altre nom)?</label>
              <select id={`merge-${project.id}`} value={mergeInto} onChange={e => setMergeInto(e.target.value)} className={`${field} !w-48`}>
                <option value="">Tria el projecte</option>
                {others.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
              </select>
              <button className={secondary} disabled={busy || !mergeInto}
                onClick={() => run(() => api(`/api/projects/${project.id}/merge`, 'POST', { into: Number(mergeInto) }))}>Unir</button>
            </>
          )}
        </div>
      )}
      {project.origin === 'trevinca' && project.versions.length === 0 && project.lights > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <label htmlFor={`type-${project.id}`}>No són lights? Corregeix-ne el tipus al catàleg:</label>
          <select id={`type-${project.id}`} value={newType} onChange={e => setNewType(e.target.value)} className={`${field} !w-28`}>
            <option value="DARK">Darks</option><option value="FLAT">Flats</option><option value="BIAS">Bias</option>
          </select>
          <button className={secondary} disabled={busy}
            onClick={() => run(() => api(`/api/projects/${project.id}/retype`, 'POST', { type: newType }))}>Corregir {plural(project.lights, 'fotograma', 'fotogrames')}</button>
        </div>
      )}
    </div>
  );
};

export const ProjectsView: React.FC<{ onShowLights: (objectName: string, origin: Origin) => void }> = ({ onShowLights }) => {
  const [data, setData] = useState<Listing | null>(null);
  const [calibration, setCalibration] = useState<CalibrationData | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Trevinca is the main list; everything else lives in its own folder.
  const [origin, setOrigin] = useState<Origin>('trevinca');
  const [filter, setFilter] = useState<Status | null>(null);
  const [search, setSearch] = useState('');
  const [openId, setOpenId] = useState<number | null>(null);
  const [newName, setNewName] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api('/api/projects'));
      setError(null);
      // Extra information: the list works without it.
      fetchCalibration().then(setCalibration).catch(err => console.warn('Darks i flats:', err));
    } catch (err: any) { setError(err.message || String(err)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const all = data?.projects;
  const projects = useMemo(() => (all || []).filter(p => p.origin === origin), [all, origin]);
  const go = (o: Origin) => { setOrigin(o); setOpenId(null); setFilter(null); setNewName(null); };
  const matches = useMemo(() => {
    const norm = (s: string) => s.toLowerCase().replace(/\s+/g, '');
    const q = norm(search);
    return (p: Project) => !q || norm(p.name).includes(q) || p.objects.some(o => norm(o.name).includes(q));
  }, [search]);
  const visible = useMemo(
    () => projects.filter(p => (!filter || p.status === filter || p.id === openId) && matches(p)),
    [projects, filter, openId, matches]
  );
  const elsewhere = (all || []).filter(p => p.origin === 'altres' && matches(p)).length;

  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const { id } = await api('/api/projects', 'POST', { name: newName, origin });
      setNewName(null); setFilter(null); setSearch('');
      await load();
      setOpenId(id);
    } catch (err: any) { setError(err.message || String(err)); }
  };

  return (
    <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 py-5 space-y-4">
      {origin === 'altres' && (
        <div className="flex items-center gap-3">
          <button className={secondary} onClick={() => go('trevinca')}><ArrowLeft className="w-3.5 h-3.5" /> Trevinca</button>
          <h2 className="flex items-center gap-2 text-sm font-semibold text-white"><Folder className="w-4 h-4 text-slate-400" /> {ORIGIN_LABEL.altres}</h2>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {ORDER.map(s => {
          const { label, icon: Icon } = STATUS[s];
          const n = projects.filter(p => p.status === s).length;
          return (
            <button key={s} aria-pressed={filter === s} onClick={() => { setFilter(filter === s ? null : s); setOpenId(null); }}
              className={`${btn} ${filter === s ? 'bg-slate-200 text-slate-900 border-slate-200' : 'text-slate-200 bg-[#161B22] hover:bg-slate-800 border-slate-700'}`}>
              <Icon className="w-3.5 h-3.5" /> {label} <span className="tabular-nums opacity-70">{n}</span>
            </button>
          );
        })}
        <div className="relative w-full sm:w-56 sm:ml-auto">
          <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-2 pointer-events-none" />
          <input type="search" aria-label="Cerca un objecte" placeholder="Cerca un objecte" value={search}
            onChange={e => setSearch(e.target.value)} className={`${field} !pl-8`} />
        </div>
        <button className={secondary} onClick={() => setNewName(newName === null ? '' : null)}><Plus className="w-3.5 h-3.5" /> Projecte</button>
        <button className={secondary} onClick={load} aria-label="Actualitzar" title="Actualitzar"><RefreshCw className="w-3.5 h-3.5" /></button>
      </div>

      {newName !== null && (
        <form onSubmit={create} className="flex flex-wrap items-center gap-2 text-xs text-slate-300">
          <label htmlFor="new-project">Objecte processat que no té lights al catàleg</label>
          <input id="new-project" autoFocus required value={newName} onChange={e => setNewName(e.target.value)} placeholder="NGC 7320" className={`${field} !w-48`} />
          <button type="submit" className={primary}>Crear</button>
        </form>
      )}
      {error && <p role="alert" className="text-sm text-rose-300">{error}</p>}
      {data?.storage.problem && (
        <p className="flex items-start gap-2 text-xs text-amber-300">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>Pots portar els estats i les versions, però encara no desar-hi fitxers. {data.storage.problem}.</span>
        </p>
      )}
      {!data && !error && <p className="flex items-center gap-2 text-sm text-slate-400"><Loader2 className="w-4 h-4 animate-spin" /> Carregant projectes…</p>}
      {data && visible.length === 0 && (
        <p className="text-sm text-slate-400 py-10 text-center">
          {projects.length ? 'Cap projecte coincideix amb aquest filtre.' : 'Encara no hi ha projectes. Apareixeran sols quan el catàleg tingui lights.'}
        </p>
      )}

      {visible.length > 0 && (
        <ul className="bg-[#161B22] border border-slate-700/60 rounded-lg divide-y divide-slate-700/60">
          {visible.map(p => {
            const s = STATUS[p.status];
            const expanded = openId === p.id;
            const Chevron = expanded ? ChevronDown : ChevronRight;
            const last = p.versions.find(v => !v.open);
            return (
              <li key={p.id}>
                <button onClick={() => setOpenId(expanded ? null : p.id)} aria-expanded={expanded}
                  className="w-full px-4 py-3 text-left grid grid-cols-[1rem_1fr_auto] md:grid-cols-[1rem_minmax(10rem,1.4fr)_9rem_1fr_1fr_8rem] items-center gap-x-3 gap-y-1 hover:bg-slate-800/40 transition">
                  <Chevron className="w-4 h-4 text-slate-500" />
                  <span className="text-sm font-semibold text-white break-words">{p.name}</span>
                  <span className={`justify-self-end md:justify-self-start inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium rounded border whitespace-nowrap ${s.pill}`}>
                    <s.icon className="w-3 h-3" /> {s.label}
                  </span>
                  <span className="col-start-2 md:col-start-auto text-xs text-slate-300 tabular-nums">
                    {plural(p.lights, 'light', 'lights')}, {hours(p.seconds)}
                    {p.new_lights > 0 && <span className="block text-amber-300">+{p.new_lights} nous, {hours(p.new_seconds)}</span>}
                  </span>
                  <span className="col-start-2 md:col-start-auto text-xs text-slate-400">
                    {last ? `Versió ${last.version_no}, ${day(last.processed_on)}` : 'Sense versions'}
                  </span>
                  <span className="hidden md:block text-xs text-slate-400 tabular-nums text-right">{day(p.last_date)}</span>
                </button>
                {expanded && (
                  <ProjectDetail project={p} others={projects.filter(o => o.id !== p.id)} storageProblem={data!.storage.problem}
                    reload={load} onShowLights={onShowLights} calibration={calibration} />
                )}
              </li>
            );
          })}
        </ul>
      )}
      {origin === 'trevinca' && elsewhere > 0 && (
        <button onClick={() => go('altres')}
          className="w-full px-4 py-3 flex items-center gap-3 text-left bg-[#161B22] hover:bg-slate-800/60 border border-slate-700/60 rounded-lg transition">
          <Folder className="w-4 h-4 text-slate-400" />
          <span className="text-sm font-semibold text-white">{ORIGIN_LABEL.altres}</span>
          <span className="text-xs text-slate-400">{plural(elsewhere, 'projecte', 'projectes')}{search.trim() && ' amb aquest nom'}</span>
          <ChevronRight className="w-4 h-4 text-slate-500 ml-auto" />
        </button>
      )}
      {!!data?.unidentified_lights && (
        <p className="text-xs text-slate-400">{plural(data.unidentified_lights, 'light no té', 'lights no tenen')} nom d'objecte i no surten a cap projecte.</p>
      )}
    </main>
  );
};
