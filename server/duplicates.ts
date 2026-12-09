import fs from 'fs';
import type Database from 'better-sqlite3';

/**
 * Duplicate detection and cleanup by file content (SHA-256 in `file_hash`).
 *
 * Two catalogue rows with the same non-empty file_hash describe the same FITS
 * bytes. Historically this was only prevented in app code (the NAS scanner
 * checks known hashes, the browser import asks /api/images/known), so rows
 * could still slip in twice: imports from two browsers, the IndexedDB → server
 * resync on startup, or older versions of the importer. This module lets the
 * user review those groups, delete the extra rows, and then enforces
 * uniqueness with a partial UNIQUE index.
 *
 * Only catalogue rows (and their thumbnails) are ever deleted here. Files on
 * the NAS are never touched.
 */

export const UNIQUE_HASH_INDEX = 'idx_hash_unique';

export interface DuplicateImage {
  id: string;
  file_name: string;
  file_path: string;
  file_size: number;
  object_name: string;
  image_type: string;
  filter_name: string;
  date_obs: string;
  created_at: string;
  thumbnail_url: string;
  /** true if file_path resolves to an existing file inside the NAS root */
  on_nas: boolean;
}

export interface DuplicateGroup {
  file_hash: string;
  count: number;
  /** Row the UI pre-selects to keep: one that exists on the NAS, else the oldest. */
  suggested_keep_id: string;
  images: DuplicateImage[];
}

export interface DuplicateReport {
  groups: DuplicateGroup[];
  total_groups: number;
  /** Rows that would be removed if one row per group were kept. */
  redundant_rows: number;
  unique_index: boolean;
}

interface Deps {
  db: Database.Database;
  /** Maps a catalogue file_path to an absolute path inside the NAS root, or null. */
  resolveInsideRoot: (p: string) => string | null;
  deleteThumbnailFile: (thumbnailUrl: string | null | undefined) => void;
}

export function createDuplicateTools({ db, resolveInsideRoot, deleteThumbnailFile }: Deps) {
  const HASH_PRESENT = "file_hash IS NOT NULL AND file_hash != ''";

  function hasUniqueIndex(): boolean {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(UNIQUE_HASH_INDEX);
    return !!row;
  }

  function countDuplicateGroups(): number {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT file_hash FROM fits_images WHERE ${HASH_PRESENT}
           GROUP BY file_hash HAVING COUNT(*) > 1
         )`
      )
      .get() as { n: number };
    return row.n;
  }

  function onNas(filePath: string): boolean {
    if (!filePath) return false;
    const abs = resolveInsideRoot(filePath);
    if (!abs) return false;
    try {
      return fs.existsSync(abs);
    } catch {
      return false;
    }
  }

  function findDuplicates(): DuplicateReport {
    const rows = db
      .prepare(
        `SELECT id, file_name, file_path, file_size, file_hash, object_name, image_type,
                filter_name, date_obs, created_at, thumbnail_url
           FROM fits_images
          WHERE file_hash IN (
                  SELECT file_hash FROM fits_images WHERE ${HASH_PRESENT}
                  GROUP BY file_hash HAVING COUNT(*) > 1
                )
          ORDER BY file_hash, created_at, id`
      )
      .all() as any[];

    const byHash = new Map<string, DuplicateImage[]>();
    for (const r of rows) {
      const list = byHash.get(r.file_hash) || [];
      list.push({
        id: r.id,
        file_name: r.file_name || '',
        file_path: r.file_path || '',
        file_size: r.file_size || 0,
        object_name: r.object_name || '',
        image_type: r.image_type || '',
        filter_name: r.filter_name || '',
        date_obs: r.date_obs || '',
        created_at: r.created_at || '',
        thumbnail_url: r.thumbnail_url || '',
        on_nas: onNas(r.file_path)
      });
      byHash.set(r.file_hash, list);
    }

    const groups: DuplicateGroup[] = [];
    let redundant = 0;
    for (const [file_hash, images] of byHash) {
      // Rows are already ordered oldest first; prefer one whose file is on the NAS.
      const keep = images.find(i => i.on_nas) || images[0];
      groups.push({ file_hash, count: images.length, suggested_keep_id: keep.id, images });
      redundant += images.length - 1;
    }
    // Largest groups first, then by name so the list is stable between reloads.
    groups.sort((a, b) => b.count - a.count || a.images[0].file_name.localeCompare(b.images[0].file_name));

    return {
      groups,
      total_groups: groups.length,
      redundant_rows: redundant,
      unique_index: hasUniqueIndex()
    };
  }

  /**
   * Creates the partial UNIQUE index on file_hash if there are no duplicates
   * left. Returns whether the index exists afterwards.
   */
  function ensureUniqueIndex(): { unique_index: boolean; duplicate_groups: number } {
    if (hasUniqueIndex()) return { unique_index: true, duplicate_groups: 0 };
    const dupGroups = countDuplicateGroups();
    if (dupGroups > 0) return { unique_index: false, duplicate_groups: dupGroups };
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${UNIQUE_HASH_INDEX} ON fits_images(file_hash) WHERE ${HASH_PRESENT}`);
    // Keep the plain idx_hash: SQLite cannot use a partial index for
    // `file_hash = ?` with a bound parameter, so lookups still need it.
    return { unique_index: true, duplicate_groups: 0 };
  }

  /**
   * Deletes the given rows, but only if each one is part of a duplicate group
   * and at least one row of every group survives. Validation runs inside the
   * same transaction as the deletes, so a concurrent change cannot leave a
   * hash with zero rows.
   */
  const resolveTx = db.transaction((ids: string[]) => {
    const unique = Array.from(new Set(ids));
    const getRow = db.prepare('SELECT id, file_hash, thumbnail_url FROM fits_images WHERE id = ?');
    const countByHash = db.prepare('SELECT COUNT(*) AS n FROM fits_images WHERE file_hash = ?');
    const del = db.prepare('DELETE FROM fits_images WHERE id = ?');
    const thumbUsers = db.prepare('SELECT COUNT(*) AS n FROM fits_images WHERE thumbnail_url = ?');

    const rows: { id: string; file_hash: string; thumbnail_url: string }[] = [];
    const deletingPerHash = new Map<string, number>();
    for (const id of unique) {
      const row = getRow.get(id) as any;
      if (!row) throw new HttpError(404, `No existeix cap registre amb id ${id}`);
      if (!row.file_hash) throw new HttpError(400, `El registre ${id} no té hash i no es pot tractar com a duplicat`);
      rows.push(row);
      deletingPerHash.set(row.file_hash, (deletingPerHash.get(row.file_hash) || 0) + 1);
    }

    for (const [hash, deleting] of deletingPerHash) {
      const total = (countByHash.get(hash) as { n: number }).n;
      if (total < 2) throw new HttpError(400, `El hash ${hash.slice(0, 12)}… ja no té duplicats`);
      if (deleting >= total) {
        throw new HttpError(400, `Has de conservar almenys un registre del hash ${hash.slice(0, 12)}…`);
      }
    }

    const thumbsToCheck: string[] = [];
    for (const row of rows) {
      del.run(row.id);
      if (row.thumbnail_url) thumbsToCheck.push(row.thumbnail_url);
    }
    // Only drop a thumbnail file if no surviving row still points at it.
    const orphanThumbs = thumbsToCheck.filter(t => (thumbUsers.get(t) as { n: number }).n === 0);
    return { deleted: rows.map(r => r.id), orphanThumbs };
  });

  function resolveDuplicates(ids: string[]) {
    const { deleted, orphanThumbs } = resolveTx(ids);
    for (const t of orphanThumbs) deleteThumbnailFile(t);
    const index = ensureUniqueIndex();
    return { deleted, ...index };
  }

  return { findDuplicates, resolveDuplicates, ensureUniqueIndex, hasUniqueIndex, countDuplicateGroups };
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
