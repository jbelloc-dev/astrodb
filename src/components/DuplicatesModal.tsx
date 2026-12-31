import { RepairPanel } from './RepairPanel';
import React, { useEffect, useMemo, useState } from 'react';
import { X, Copy, RefreshCw, Trash2, CheckCircle2, AlertTriangle, HardDrive, ShieldCheck } from 'lucide-react';
import { DuplicateReport } from '../types/fits';
import { SqlStorage } from '../utils/sqlStorage';

interface DuplicatesModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Called after rows were deleted, so the catalogue can reload. */
  onResolved: (deletedIds: string[]) => void;
}

const formatSize = (bytes: number) => {
  if (!bytes) return '—';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
};

const formatDate = (s: string) => (s ? s.replace('T', ' ').slice(0, 19) : '—');

/**
 * Lists catalogue rows that share the same SHA-256 and lets the user pick,
 * per group, which row to keep. Every other row of the group is marked for
 * deletion. Only catalogue rows are removed; files on the NAS are untouched.
 */
export const DuplicatesModal: React.FC<DuplicatesModalProps> = ({ isOpen, onClose, onResolved }) => {
  const [report, setReport] = useState<DuplicateReport | null>(null);
  const [keepByHash, setKeepByHash] = useState<Record<string, string>>({});
  const [skipped, setSkipped] = useState<Record<string, boolean>>({});
  const [isLoading, setIsLoading] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    setIsLoading(true);
    setError(null);
    try {
      const r = await SqlStorage.fetchDuplicates();
      setReport(r);
      setKeepByHash(Object.fromEntries(r.groups.map(g => [g.file_hash, g.suggested_keep_id])));
      setSkipped({});
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (isOpen) {
      setNotice(null);
      setConfirming(false);
      load();
    }
  }, [isOpen]);

  const toDelete = useMemo(() => {
    if (!report) return [] as string[];
    const ids: string[] = [];
    for (const g of report.groups) {
      if (skipped[g.file_hash]) continue;
      const keep = keepByHash[g.file_hash];
      for (const img of g.images) if (img.id !== keep) ids.push(img.id);
    }
    return ids;
  }, [report, keepByHash, skipped]);

  const handleDelete = async () => {
    if (toDelete.length === 0) return;
    setIsDeleting(true);
    setError(null);
    try {
      const result = await SqlStorage.resolveDuplicates(toDelete);
      onResolved(result.deleted);
      setNotice(
        `S'han eliminat ${result.deleted.length} registres duplicats del catàleg.` +
          (result.unique_index
            ? " L'índex únic per SHA-256 està actiu: ja no es poden tornar a crear duplicats."
            : ` Encara queden ${result.duplicate_groups} grups per revisar.`)
      );
      setConfirming(false);
      await load();
    } catch (e: any) {
      setError(e.message || String(e));
    } finally {
      setIsDeleting(false);
    }
  };

  if (!isOpen) return null;

  const activeGroups = report ? report.groups.filter(g => !skipped[g.file_hash]).length : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
      <div
        className="bg-slate-900 border border-slate-700/80 rounded-xl shadow-2xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden"
        role="dialog"
        aria-modal="true"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-800 bg-slate-950/60">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-400">
              <Copy className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-100">Fitxers duplicats (mateix SHA-256)</h3>
              <p className="text-[11px] text-slate-400">
                Tria quin registre vols conservar de cada grup. Els fitxers del NAS no s'esborren mai.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              onClick={load}
              disabled={isLoading || isDeleting}
              className="p-1.5 text-slate-400 hover:text-slate-100 hover:bg-slate-800 rounded-lg transition-colors disabled:opacity-40"
              title="Torna a buscar"
            >
              <RefreshCw className={`w-4 h-4 ${isLoading ? 'animate-spin' : ''}`} />
            </button>
            <button
              onClick={onClose}
              disabled={isDeleting}
              className="p-1.5 text-slate-400 hover:text-slate-100 hover:bg-slate-800 rounded-lg transition-colors"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Summary */}
        {report && (
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1 px-5 py-2.5 border-b border-slate-800 text-xs text-slate-300 bg-slate-950/30">
            <span><b className="text-slate-100">{report.total_groups}</b> grups</span>
            <span><b className="text-slate-100">{report.redundant_rows}</b> registres sobrants</span>
            <span className={`inline-flex items-center gap-1 ${report.unique_index ? 'text-emerald-400' : 'text-slate-400'}`}>
              <ShieldCheck className="w-3.5 h-3.5" />
              {report.unique_index ? 'Índex únic actiu' : "Índex únic pendent (s'activa quan no quedin duplicats)"}
            </span>
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <RepairPanel onFinished={() => { onResolved([]); load(); }} />
          {notice && (
            <div className="flex items-start gap-2 text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-lg p-3">
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-px" />
              <span>{notice}</span>
            </div>
          )}
          {error && (
            <div className="flex items-start gap-2 text-xs text-rose-300 bg-rose-500/10 border border-rose-500/30 rounded-lg p-3">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-px" />
              <span>{error}</span>
            </div>
          )}

          {isLoading && !report && <p className="text-xs text-slate-400">Buscant duplicats...</p>}

          {report && report.groups.length === 0 && (
            <div className="flex flex-col items-center justify-center py-12 text-slate-400 gap-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-400" />
              <p className="text-sm">No hi ha cap fitxer duplicat al catàleg.</p>
            </div>
          )}

          {report?.groups.map(group => {
            const isSkipped = !!skipped[group.file_hash];
            return (
              <div
                key={group.file_hash}
                className={`border rounded-lg overflow-hidden ${isSkipped ? 'border-slate-800 opacity-50' : 'border-slate-700'}`}
              >
                <div className="flex items-center justify-between px-3 py-2 bg-slate-950/60 border-b border-slate-800">
                  <div className="text-xs text-slate-300 truncate">
                    <span className="font-semibold text-slate-100">{group.images[0].file_name}</span>
                    <span className="text-slate-500"> · {group.count} còpies · </span>
                    <span className="font-mono text-slate-500" title={group.file_hash}>{group.file_hash.slice(0, 16)}…</span>
                  </div>
                  <label className="flex items-center gap-1.5 text-[11px] text-slate-400 shrink-0 ml-3 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={isSkipped}
                      onChange={e => setSkipped(prev => ({ ...prev, [group.file_hash]: e.target.checked }))}
                    />
                    Deixar-lo estar
                  </label>
                </div>
                <table className="w-full text-xs">
                  <thead>
                    <tr className="text-left text-[10px] uppercase tracking-wide text-slate-500">
                      <th className="px-3 py-1.5 w-16">Conservar</th>
                      <th className="px-2 py-1.5">Ruta</th>
                      <th className="px-2 py-1.5">Objecte</th>
                      <th className="px-2 py-1.5">Data obs.</th>
                      <th className="px-2 py-1.5">Afegit</th>
                      <th className="px-2 py-1.5 text-right">Mida</th>
                    </tr>
                  </thead>
                  <tbody>
                    {group.images.map(img => {
                      const keep = keepByHash[group.file_hash] === img.id;
                      return (
                        <tr
                          key={img.id}
                          onClick={() => !isSkipped && setKeepByHash(prev => ({ ...prev, [group.file_hash]: img.id }))}
                          className={`border-t border-slate-800 cursor-pointer ${
                            isSkipped ? '' : keep ? 'bg-emerald-500/5' : 'bg-rose-500/5 hover:bg-rose-500/10'
                          }`}
                        >
                          <td className="px-3 py-1.5">
                            <input
                              type="radio"
                              name={`keep-${group.file_hash}`}
                              checked={keep}
                              disabled={isSkipped}
                              onChange={() => setKeepByHash(prev => ({ ...prev, [group.file_hash]: img.id }))}
                            />
                          </td>
                          <td className="px-2 py-1.5 font-mono text-[11px] text-slate-300 break-all">
                            <div className="flex items-center gap-1.5">
                              {img.on_nas && (
                                <span title="El fitxer existeix al NAS">
                                  <HardDrive className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                                </span>
                              )}
                              <span className={!isSkipped && !keep ? 'line-through decoration-rose-500/60' : ''}>
                                {img.file_path || img.file_name}
                              </span>
                            </div>
                          </td>
                          <td className="px-2 py-1.5 text-slate-300">
                            {img.object_name} <span className="text-slate-500">{img.image_type} {img.filter_name}</span>
                          </td>
                          <td className="px-2 py-1.5 text-slate-400 whitespace-nowrap">{formatDate(img.date_obs)}</td>
                          <td className="px-2 py-1.5 text-slate-400 whitespace-nowrap">{formatDate(img.created_at)}</td>
                          <td className="px-2 py-1.5 text-slate-400 text-right whitespace-nowrap">{formatSize(img.file_size)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            );
          })}
        </div>

        {/* Footer */}
        {report && report.groups.length > 0 && (
          <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-t border-slate-800 bg-slate-950/40">
            <p className="text-xs text-slate-400">
              {confirming
                ? `S'eliminaran ${toDelete.length} registres de ${activeGroups} grups del catàleg. Els fitxers del NAS no es toquen.`
                : `${toDelete.length} registres marcats per eliminar.`}
            </p>
            <div className="flex items-center gap-2.5">
              {confirming && (
                <button
                  type="button"
                  onClick={() => setConfirming(false)}
                  disabled={isDeleting}
                  className="px-3.5 py-1.5 text-xs font-medium text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-lg transition-colors"
                >
                  Cancel·lar
                </button>
              )}
              <button
                type="button"
                onClick={() => (confirming ? handleDelete() : setConfirming(true))}
                disabled={isDeleting || toDelete.length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-lg shadow-sm transition-colors disabled:opacity-40"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{isDeleting ? 'Eliminant...' : confirming ? 'Sí, eliminar' : `Eliminar ${toDelete.length} duplicats`}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
