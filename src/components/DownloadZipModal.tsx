import React, { useEffect, useState } from 'react';
import { AlertTriangle, FileArchive, Loader2, X } from 'lucide-react';

interface SkippedFile {
  id: string;
  file_name: string;
  file_path: string;
  reason: string;
}

interface ZipCheck {
  files: number;
  totalBytes: number;
  objects: string[];
  fileName: string;
  skipped: SkippedFile[];
}

interface DownloadZipModalProps {
  isOpen: boolean;
  ids: string[];
  onClose: () => void;
}

const ZIP_ENDPOINT = '/api/images/download-zip';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

/**
 * Hands the download to the browser with a plain form POST: the response is
 * an attachment, so the page stays where it is, the browser shows its own
 * progress bar, resends the Basic auth credentials and writes straight to
 * disk (no blob in memory, whatever the size).
 */
function submitZipForm(ids: string[]) {
  const form = document.createElement('form');
  form.method = 'POST';
  form.action = ZIP_ENDPOINT;
  form.style.display = 'none';
  const input = document.createElement('input');
  input.type = 'hidden';
  input.name = 'ids';
  input.value = JSON.stringify(ids);
  form.appendChild(input);
  document.body.appendChild(form);
  form.submit();
  setTimeout(() => form.remove(), 1000);
}

export const DownloadZipModal: React.FC<DownloadZipModalProps> = ({ isOpen, ids, onClose }) => {
  const [check, setCheck] = useState<ZipCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [started, setStarted] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setCheck(null);
    setError(null);
    setStarted(false);
    setLoading(true);
    fetch(`${ZIP_ENDPOINT}/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids })
    })
      .then(async r => {
        const data = await r.json().catch(() => ({}));
        if (!r.ok || !data.success) throw new Error(data.error || `Error ${r.status}`);
        if (!cancelled) setCheck(data);
      })
      .catch(err => { if (!cancelled) setError(err.message || String(err)); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [isOpen, ids]);

  if (!isOpen) return null;

  const handleDownload = () => {
    submitZipForm(ids);
    setStarted(true);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4 animate-in fade-in duration-150">
      <div className="bg-slate-900 border border-slate-700/80 rounded-xl shadow-2xl w-full max-w-lg overflow-hidden" role="dialog" aria-modal="true">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 bg-slate-950/60">
          <div className="flex items-center gap-2.5 text-sky-400">
            <div className="p-2 rounded-lg bg-sky-500/10 border border-sky-500/20">
              <FileArchive className="w-5 h-5" />
            </div>
            <h3 className="text-sm font-semibold text-slate-100">Baixar FITS originals (ZIP)</h3>
          </div>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-100 hover:bg-slate-800 rounded-lg transition-colors">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-3 text-sm text-slate-200">
          {loading && (
            <div className="flex items-center gap-2 text-slate-400 text-xs">
              <Loader2 className="w-4 h-4 animate-spin" />
              <span>Comprovant {ids.length} fitxers al NAS…</span>
            </div>
          )}

          {error && (
            <p className="text-xs text-rose-300 bg-rose-950/40 border border-rose-800/60 rounded p-2">{error}</p>
          )}

          {check && (
            <>
              {check.files > 0 ? (
                <p className="leading-relaxed">
                  Es baixaran <strong>{check.files}</strong> fitxers FITS originals del NAS,
                  <strong> {formatBytes(check.totalBytes)}</strong> en total
                  {check.objects.length > 0 && <> ({check.objects.slice(0, 5).join(', ')}{check.objects.length > 5 ? '…' : ''})</>}.
                </p>
              ) : (
                <p className="leading-relaxed text-amber-300">Cap dels fitxers seleccionats és accessible al NAS.</p>
              )}
              <p className="text-xs text-slate-400">
                Els fitxers només es llegeixen: no es modifica ni s'esborra res del NAS. El ZIP és sense compressió
                i manté les carpetes del NAS. Inclou <span className="font-mono">AstroDB_informe.txt</span> amb el resum.
              </p>
              {check.files > 0 && (
                <p className="text-xs font-mono text-slate-400 bg-slate-950/70 p-2 rounded border border-slate-800 break-all">
                  {check.fileName}
                </p>
              )}

              {check.skipped.length > 0 && (
                <div className="space-y-1.5">
                  <div className="flex items-center gap-1.5 text-amber-300 text-xs font-medium">
                    <AlertTriangle className="w-3.5 h-3.5" />
                    <span>{check.skipped.length} fitxers s'ometran</span>
                  </div>
                  <ul className="max-h-40 overflow-y-auto text-[11px] font-mono text-slate-400 bg-slate-950/70 p-2 rounded border border-slate-800 space-y-0.5">
                    {check.skipped.slice(0, 200).map(s => (
                      <li key={s.id} className="break-all">
                        <span className="text-amber-400/80">{s.reason}:</span> {s.file_path || s.file_name || s.id}
                      </li>
                    ))}
                    {check.skipped.length > 200 && <li>… i {check.skipped.length - 200} més (vegeu l'informe dins del ZIP)</li>}
                  </ul>
                </div>
              )}

              {started && (
                <p className="text-xs text-emerald-300 bg-emerald-950/30 border border-emerald-800/50 rounded p-2">
                  Descàrrega iniciada. Pots seguir-ne el progrés a les descàrregues del navegador i tancar aquesta finestra.
                </p>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2.5 px-5 py-3.5 border-t border-slate-800 bg-slate-950/40">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors"
          >
            {started ? 'Tancar' : 'Cancel·lar'}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            disabled={!check || check.files === 0 || started}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-sky-600 hover:bg-sky-700 disabled:opacity-40 disabled:cursor-not-allowed rounded-lg shadow-sm transition-colors"
          >
            <FileArchive className="w-3.5 h-3.5" />
            <span>Baixar ZIP</span>
          </button>
        </div>
      </div>
    </div>
  );
};
