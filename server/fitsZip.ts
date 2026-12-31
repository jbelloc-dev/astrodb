import fs from 'fs';
import path from 'path';
import type { Response } from 'express';
import type Database from 'better-sqlite3';
import yazl from 'yazl';

/**
 * Download the original FITS files of a selection as one ZIP, streamed
 * straight from the NAS share.
 *
 *  - Read-only: files are only opened for reading, nothing on the NAS is
 *    modified or deleted.
 *  - Streams: entries are stored without compression (FITS barely compress
 *    and the NAS CPU is small) and piped to the response one file at a time,
 *    so memory stays flat and no temp file is written, whatever the size.
 *    ZIP64 is used automatically past 4 GB / 65535 entries.
 *  - Each file is opened only when its turn comes (one open descriptor).
 *  - Rows whose file is missing, outside the NAS root (also through a
 *    symlink) or not a regular file are skipped and listed in a report
 *    included in the ZIP.
 */

export const MAX_ZIP_IDS = 50000;
const REPORT_NAME = 'AstroDB_informe.txt';

interface Row {
  id: string;
  file_name: string | null;
  file_path: string | null;
  object_name: string | null;
}

export interface ZipEntry {
  id: string;
  abs: string;
  zipPath: string;
  size: number;
  mtime: Date;
}

export interface SkippedEntry {
  id: string;
  file_name: string;
  file_path: string;
  reason: string;
}

export interface ZipPlan {
  entries: ZipEntry[];
  skipped: SkippedEntry[];
  totalBytes: number;
  objects: string[];
}

export class ZipRequestError extends Error {
  constructor(message: string) { super(message); }
}

/** Accepts ids as an array (JSON body) or as a JSON string (form POST). */
export function parseIds(raw: unknown): string[] {
  let value = raw;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { throw new ZipRequestError('El camp ids no és JSON vàlid'); }
  }
  if (!Array.isArray(value) || value.length === 0 || !value.every(v => typeof v === 'string')) {
    throw new ZipRequestError('Cal una llista ids amb ids de text');
  }
  if (value.length > MAX_ZIP_IDS) {
    throw new ZipRequestError(`Massa fitxers seleccionats (màxim ${MAX_ZIP_IDS})`);
  }
  return Array.from(new Set(value as string[]));
}

export function createFitsZip(deps: { db: Database.Database; root: string }) {
  const { db, root } = deps;

  const realRoot = () => {
    try { return fs.realpathSync(root); } catch { return null; }
  };

  const fetchRows = (ids: string[]): Map<string, Row> => {
    const out = new Map<string, Row>();
    const CHUNK = 500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const rows = db.prepare(
        `SELECT id, file_name, file_path, object_name FROM fits_images WHERE id IN (${chunk.map(() => '?').join(',')})`
      ).all(...chunk) as Row[];
      for (const r of rows) out.set(r.id, r);
    }
    return out;
  };

  /** Works out which files go in the ZIP. Touches the NAS only with stat/realpath. */
  function plan(ids: string[]): ZipPlan {
    const rows = fetchRows(ids);
    const rRoot = realRoot();
    const entries: ZipEntry[] = [];
    const skipped: SkippedEntry[] = [];
    const seenReal = new Set<string>();
    const usedNames = new Set<string>();
    const objects = new Set<string>();
    let totalBytes = 0;

    for (const id of ids) {
      const row = rows.get(id);
      const file_name = row?.file_name || '';
      const file_path = row?.file_path || '';
      const skip = (reason: string) => skipped.push({ id, file_name, file_path, reason });

      if (!row) { skip('No és al catàleg'); continue; }
      if (!rRoot) { skip('La carpeta del NAS no està muntada'); continue; }
      if (!file_path) { skip('Sense ruta al NAS'); continue; }

      const abs = path.resolve(root, file_path);
      if (abs === root || !abs.startsWith(root + path.sep)) { skip('Ruta fora de la carpeta del NAS'); continue; }

      let real: string;
      let st: fs.Stats;
      try {
        real = fs.realpathSync(abs);
        st = fs.statSync(real);
      } catch {
        skip('El fitxer no existeix al NAS');
        continue;
      }
      if (real !== rRoot && !real.startsWith(rRoot + path.sep)) { skip('Ruta fora de la carpeta del NAS'); continue; }
      if (!st.isFile()) { skip('No és un fitxer'); continue; }
      if (seenReal.has(real)) continue; // same file selected twice

      seenReal.add(real);
      let zipPath = path.relative(root, abs).split(path.sep).join('/');
      // Never collide with the report, and keep names unique (case-insensitive
      // so the ZIP also extracts cleanly on Windows).
      if (zipPath.toLowerCase() === REPORT_NAME.toLowerCase()) zipPath = `_${zipPath}`;
      let candidate = zipPath;
      for (let n = 2; usedNames.has(candidate.toLowerCase()); n++) {
        const ext = path.posix.extname(zipPath);
        candidate = `${zipPath.slice(0, zipPath.length - ext.length)}_${n}${ext}`;
      }
      usedNames.add(candidate.toLowerCase());

      entries.push({ id, abs: real, zipPath: candidate, size: st.size, mtime: st.mtime });
      totalBytes += st.size;
      if (row.object_name) objects.add(row.object_name);
    }

    return { entries, skipped, totalBytes, objects: Array.from(objects).sort() };
  }

  function report(p: ZipPlan): Buffer {
    const lines = [
      'AstroDB: descàrrega de FITS originals',
      `Data: ${new Date().toISOString()}`,
      `Fitxers inclosos: ${p.entries.length}`,
      `Mida total: ${p.totalBytes} bytes`,
      `Objectes: ${p.objects.join(', ') || '-'}`,
      `Fitxers omesos: ${p.skipped.length}`,
      ''
    ];
    if (p.skipped.length > 0) {
      lines.push('Omesos (motiu | ruta al catàleg | nom | id):');
      for (const s of p.skipped) lines.push(`${s.reason} | ${s.file_path || '-'} | ${s.file_name || '-'} | ${s.id}`);
      lines.push('');
    }
    return Buffer.from(lines.join('\r\n'), 'utf8');
  }

  function zipFileName(p: ZipPlan): string {
    const date = new Date().toISOString().slice(0, 10);
    const obj = p.objects.length === 1 ? p.objects[0] : p.objects.length > 1 ? 'diversos' : 'fits';
    const safe = obj.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'fits';
    return `AstroDB_${safe}_${p.entries.length}fits_${date}.zip`;
  }

  /** Streams the ZIP to the response. Never buffers file contents. */
  function stream(p: ZipPlan, res: Response, fileName = zipFileName(p)) {
    const zip = new yazl.ZipFile();
    let aborted = false;
    let current: fs.ReadStream | null = null;

    res.on('close', () => {
      if (res.writableFinished) return;
      aborted = true;
      current?.destroy();
      zip.outputStream.unpipe(res);
      (zip.outputStream as any).destroy?.();
    });

    zip.on('error', (err: Error) => {
      if (!aborted) console.error('[zip] Error generant el ZIP:', err.message);
      aborted = true;
      current?.destroy();
      // Headers are already sent: cutting the connection makes the browser
      // mark the download as failed instead of saving a truncated ZIP.
      res.destroy(err);
    });

    zip.addBuffer(report(p), REPORT_NAME, { compress: false, mtime: new Date() });

    for (const e of p.entries) {
      zip.addReadStreamLazy(
        e.zipPath,
        { compress: false, size: e.size, mtime: e.mtime, mode: 0o100644 },
        (cb: (err: Error | null, stream?: NodeJS.ReadableStream) => void) => {
          if (aborted) return cb(new Error('Descàrrega cancel·lada'));
          current = fs.createReadStream(e.abs, { flags: 'r', highWaterMark: 1024 * 1024 });
          cb(null, current);
        }
      );
    }

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName.replace(/[^\x20-\x7e]|["\\]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('X-AstroDB-Files', String(p.entries.length));
    res.setHeader('X-AstroDB-Skipped', String(p.skipped.length));

    // With stored entries of known size yazl can tell the exact ZIP size up
    // front, so the browser shows real progress and time remaining.
    (zip.end as any)({}, (total: number) => {
      if (total >= 0 && !res.headersSent) res.setHeader('Content-Length', String(total));
      zip.outputStream.pipe(res);
    });
  }

  return { plan, stream, zipFileName };
}
