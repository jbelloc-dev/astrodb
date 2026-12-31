/** Writes the working folder of a version to this computer, from the browser. */

export interface WorkPlan {
  version_id: number;
  folder: string;
  files: { id: string; path: string; size: number; hash: string }[];
  total_bytes: number;
  counts: { lights: number; flats: number; darks: number; without_flat: number; without_dark: number };
  missing: number;
  sessions: { n: number; filter: string | null; angle: number | null; first: string; last: string; flats: number; dark_flat: boolean }[];
}

export interface CopyProgress { files: number; bytes: number; skipped: number; current: string; }
export interface CopyResult { copied: number; skipped: number; failed: { path: string; reason: string }[]; }

/** Chrome and Edge only, and only over HTTPS (or on localhost). */
export const canWriteFolders = () => typeof (window as any).showDirectoryPicker === 'function' && window.isSecureContext;

/** Asks for a folder. Null when the person closes the dialog. */
export async function pickFolder(): Promise<any | null> {
  try {
    return await (window as any).showDirectoryPicker({ id: 'astrodb-treball', mode: 'readwrite' });
  } catch (err: any) {
    if (err?.name === 'AbortError') return null;
    throw err;
  }
}

async function sha256(data: ArrayBuffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
}

const aborted = () => new DOMException('Cancel·lat', 'AbortError');

/**
 * Copies every file of the plan inside `root`. Files already there with the
 * right size are left alone, so a copy that was cut short can be resumed.
 * A file only takes its final name once complete: the browser writes to a
 * temporary one and swaps it on close.
 */
export async function copyToFolder(plan: WorkPlan, root: any, signal: AbortSignal, onProgress: (p: CopyProgress) => void): Promise<CopyResult> {
  const progress: CopyProgress = { files: 0, bytes: 0, skipped: 0, current: '' };
  const failed: CopyResult['failed'] = [];
  const dirs = new Map<string, Promise<any>>();
  const dirOf = (parts: string[]): Promise<any> => {
    if (parts.length === 0) return Promise.resolve(root);
    const key = parts.join('/');
    if (!dirs.has(key)) {
      dirs.set(key, dirOf(parts.slice(0, -1)).then(parent => parent.getDirectoryHandle(parts[parts.length - 1], { create: true })));
    }
    return dirs.get(key)!;
  };

  async function copyOne(file: WorkPlan['files'][number]) {
    const parts = file.path.split('/');
    const name = parts.pop()!;
    const dir = await dirOf(parts);
    let handle: any = null;
    try { handle = await dir.getFileHandle(name); } catch (err: any) { if (err?.name !== 'NotFoundError') throw err; }
    if (handle) {
      const existing = (await handle.getFile()).size;
      if (existing === file.size) return false;
      // An empty file is a leftover of an interrupted copy. Anything else is not ours to replace.
      if (existing !== 0) throw new Error('Ja hi ha un altre fitxer amb aquest nom i una mida diferent');
    }

    const res = await fetch(`/api/images/${encodeURIComponent(file.id)}/file`, { signal });
    if (!res.ok) throw new Error(`El NAS ha respost amb l'error ${res.status}`);
    const data = await res.arrayBuffer();
    if (data.byteLength !== file.size) throw new Error('La descàrrega ha arribat incompleta');
    if (file.hash && (await sha256(data)) !== file.hash) throw new Error("El contingut no coincideix amb l'empremta del catàleg");

    handle = handle || await dir.getFileHandle(name, { create: true });
    const out = await handle.createWritable();
    try {
      await out.write(data);
      await out.close();
    } catch (err) {
      await out.abort().catch(() => {});
      await dir.removeEntry(name).catch(() => {});
      throw err;
    }
    if ((await handle.getFile()).size !== file.size) throw new Error('El fitxer desat ha quedat incomplet');
    return true;
  }

  let next = 0;
  let copied = 0;
  let fatal: unknown = null;
  const worker = async () => {
    while (next < plan.files.length && !fatal) {
      if (signal.aborted) throw aborted();
      const file = plan.files[next++];
      progress.current = file.path;
      onProgress({ ...progress });
      try {
        if (await copyOne(file)) copied++; else progress.skipped++;
      } catch (err: any) {
        if (signal.aborted) throw aborted();
        // No space or no permission: the rest would fail the same way.
        if (err?.name === 'QuotaExceededError' || err?.name === 'NotAllowedError') { fatal = err; throw err; }
        failed.push({ path: file.path, reason: err?.message || String(err) });
      }
      progress.files++;
      progress.bytes += file.size;
      onProgress({ ...progress });
    }
  };
  const results = await Promise.allSettled([worker(), worker(), worker()]);
  const problem = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (problem) throw problem.reason;
  return { copied, skipped: progress.skipped, failed };
}
