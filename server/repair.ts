import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Express } from 'express';
import type Database from 'better-sqlite3';

/**
 * Repairs catalogue rows left behind by old browser imports.
 *
 * Those rows have a path that does not exist on the NAS ("M:/...",
 * "NGC_7023/...") and no SHA-256. The NAS scanner could not recognise the
 * frames, so it catalogued them again and they now count twice.
 *
 *  1. Rows whose file is on the NAS but have no SHA-256 get it computed. If
 *     another row on the NAS already has that content, the row is a duplicate.
 *  2. Rows whose file is not on the NAS are removed when a located row has the
 *     same file name, size and capture time. The others are left untouched.
 *
 * Only catalogue rows are removed, never files, and the database is copied
 * first. Removed ids are remembered: browsers keep their own copy of old
 * imports and would otherwise upload them again.
 */

const SCHEMA = `
CREATE TABLE IF NOT EXISTS catalog_removed (
  id TEXT PRIMARY KEY,
  kept_id TEXT NOT NULL,
  removed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) WITHOUT ROWID;
`;

interface Row {
  id: string;
  file_name: string;
  file_path: string | null;
  file_hash: string | null;
  file_size: number;
  date_obs: string | null;
  object_name: string | null;
  image_type: string;
}

export interface RepairState {
  running: boolean;
  phase: 'idle' | 'hashing' | 'removing' | 'done' | 'error';
  total: number;
  processed: number;
  hashed: number;
  removed: number;
  failed: number;
  backup: string | null;
  message: string;
}

const idle = (): RepairState => ({
  running: false, phase: 'idle', total: 0, processed: 0, hashed: 0, removed: 0, failed: 0, backup: null, message: ''
});

export function createRepair(deps: {
  db: Database.Database;
  dataDir: string;
  isEnabled: () => boolean;
  resolveInsideRoot: (p: string | null | undefined) => string | null;
  deleteThumbnailFile: (url: string | null | undefined) => void;
}) {
  const { db, dataDir, isEnabled, resolveInsideRoot, deleteThumbnailFile } = deps;
  db.exec(SCHEMA);
  let state = idle();

  const readRows = () => db.prepare(
    'SELECT id, file_name, file_path, file_hash, file_size, date_obs, object_name, image_type FROM fits_images'
  ).all() as Row[];

  const located = (r: Row) => {
    const abs = resolveInsideRoot(r.file_path);
    try { return abs !== null && fs.statSync(abs).isFile(); } catch { return false; }
  };
  /** Same name, size and capture time; null when that is not enough to tell. */
  const twinKey = (r: Row) => (r.file_name && r.file_size && r.date_obs ? `${r.file_name}|${r.file_size}|${r.date_obs}` : null);

  function analyse() {
    const found = new Map<string, Row>();
    const stale: Row[] = [];
    let onNas = 0;
    const noHash: Row[] = [];
    for (const r of readRows()) {
      if (!located(r)) { stale.push(r); continue; }
      onNas++;
      if (!r.file_hash) noHash.push(r);
      const k = twinKey(r);
      if (k && (!found.has(k) || r.file_hash)) found.set(k, r);
    }
    const repeated: { row: Row; twin: Row }[] = [];
    const lost: Row[] = [];
    for (const row of stale) {
      const k = twinKey(row);
      const twin = k ? found.get(k) : undefined;
      if (twin) repeated.push({ row, twin }); else lost.push(row);
    }
    return { onNas, noHash, repeated, lost };
  }

  const groupOf = (r: Row) => ({
    folder: (r.file_path || '').split(/[\\/]/).slice(0, -1).join('/') || '(sense carpeta)',
    object: r.object_name || 'Desconegut'
  });

  function report() {
    if (!isEnabled()) return { available: false as const };
    const a = analyse();
    const groups = new Map<string, { folder: string; object: string; type: string; count: number; first: string; last: string }>();
    for (const r of a.lost) {
      const { folder, object } = groupOf(r);
      const key = `${folder}|${object}|${r.image_type}`;
      const day = (r.date_obs || '').slice(0, 10);
      const g = groups.get(key) || { folder, object, type: r.image_type, count: 0, first: day, last: day };
      g.count++;
      if (day && (!g.first || day < g.first)) g.first = day;
      if (day > g.last) g.last = day;
      groups.set(key, g);
    }
    return {
      available: true as const,
      on_nas: a.onNas,
      without_hash: a.noHash.length,
      repeated: a.repeated.length,
      lost: a.lost.length,
      lost_groups: Array.from(groups.values()).sort((x, y) => y.count - x.count).slice(0, 200)
    };
  }

  /** The reference projects use for a light: its hash, or its id without one. */
  const refOf = (r: { id: string; file_hash: string | null }) => r.file_hash || `id:${r.id}`;
  function moveRef(from: string, to: string) {
    if (from === to) return;
    db.prepare('UPDATE OR IGNORE project_version_lights SET light_ref = ? WHERE light_ref = ?').run(to, from);
    db.prepare('DELETE FROM project_version_lights WHERE light_ref = ?').run(from);
  }

  const removeRow = db.transaction((id: string, keepId: string) => {
    const get = db.prepare('SELECT id, file_hash, thumbnail_url, custom_tags, notes FROM fits_images WHERE id = ?');
    const row = get.get(id) as any;
    const keep = get.get(keepId) as any;
    if (!row || !keep || id === keepId) return false;
    // Whatever was written by hand on the removed row is not lost.
    db.prepare('UPDATE fits_images SET custom_tags = ?, notes = ? WHERE id = ?')
      .run(keep.custom_tags || row.custom_tags || '', keep.notes || row.notes || '', keepId);
    moveRef(refOf(row), refOf(keep));
    db.prepare('DELETE FROM fits_images WHERE id = ?').run(id);
    db.prepare('INSERT OR REPLACE INTO catalog_removed (id, kept_id) VALUES (?, ?)').run(id, keepId);
    if (row.thumbnail_url !== keep.thumbnail_url) deleteThumbnailFile(row.thumbnail_url);
    return true;
  });

  /** Sets the hash of a row, or removes the row if a located one has that content. */
  const applyHash = db.transaction((row: Row, hash: string) => {
    const same = db.prepare('SELECT * FROM fits_images WHERE file_hash = ? AND id != ?').all(hash, row.id) as Row[];
    const keep = same.find(located);
    if (keep) return removeRow(row.id, keep.id) ? 'removed' : 'skipped';
    const now = db.prepare('SELECT id, file_hash FROM fits_images WHERE id = ?').get(row.id) as any;
    if (!now || now.file_hash) return 'skipped';
    // A row with this content but a dead path gives way to this one.
    for (const s of same) if (removeRow(s.id, row.id)) state.removed++;
    db.prepare('UPDATE fits_images SET file_hash = ? WHERE id = ?').run(hash, row.id);
    moveRef(`id:${row.id}`, hash);
    return 'hashed';
  });

  async function sha256(file: string) {
    const h = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) h.update(chunk as Buffer);
    return h.digest('hex');
  }

  async function run() {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    const backup = path.join(dataDir, `abans-neteja-${stamp}.sqlite`);
    await db.backup(backup);
    state.backup = path.basename(backup);

    const pending = analyse().noHash;
    state.total = pending.length;
    for (const row of pending) {
      try {
        const result = applyHash(row, await sha256(resolveInsideRoot(row.file_path)!));
        if (result === 'removed') state.removed++;
        if (result === 'hashed') state.hashed++;
      } catch (err: any) {
        state.failed++;
        console.error(`[neteja] ${row.file_path}: ${err?.message || err}`);
      }
      state.processed++;
    }

    state.phase = 'removing';
    if (!isEnabled()) throw new Error('La carpeta de fotos del NAS ja no és accessible');
    for (const { row, twin } of analyse().repeated) if (removeRow(row.id, twin.id)) state.removed++;
  }

  function start() {
    if (state.running || !isEnabled()) return false;
    state = { ...idle(), running: true, phase: 'hashing' };
    run()
      .then(() => { state.phase = 'done'; })
      .catch(err => {
        state.phase = 'error';
        state.message = err?.message || String(err);
        console.error('[neteja]', err);
      })
      .finally(() => {
        state.running = false;
        console.log(`[neteja] ${state.hashed} empremtes calculades, ${state.removed} registres repetits trets, ${state.failed} errors`);
      });
    return true;
  }

  /**
   * Drops the rows of one group of the report whose files are not on the NAS.
   * The user decides: nothing says where those files are.
   */
  async function forget(folder: unknown, object: unknown, type: unknown) {
    const rows = analyse().lost.filter(r => groupOf(r).folder === folder && groupOf(r).object === object && r.image_type === type);
    if (rows.length === 0) return 0;
    const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
    await db.backup(path.join(dataDir, `abans-treure-${stamp}.sqlite`));
    return db.transaction(() => {
      let n = 0;
      for (const r of rows) {
        const row = db.prepare('SELECT file_path, thumbnail_url FROM fits_images WHERE id = ?').get(r.id) as any;
        if (!row || located({ ...r, file_path: row.file_path })) continue;
        db.prepare('DELETE FROM fits_images WHERE id = ?').run(r.id);
        db.prepare("INSERT OR REPLACE INTO catalog_removed (id, kept_id) VALUES (?, '')").run(r.id);
        deleteThumbnailFile(row.thumbnail_url);
        n++;
      }
      return n;
    })();
  }

  const removedStmt = db.prepare('SELECT 1 FROM catalog_removed WHERE id = ?');
  const wasRemoved = (id: string) => removedStmt.get(id) !== undefined;

  function registerRoutes(app: Express) {
    app.get('/api/repair', (_req, res) => {
      try { res.json({ success: true, state, report: state.running ? null : report() }); }
      catch (err: any) { res.status(500).json({ success: false, error: err.message }); }
    });
    app.post('/api/repair/start', (_req, res) => {
      if (start()) return res.json({ success: true, state });
      res.status(409).json({ success: false, error: state.running ? 'La neteja ja està en marxa' : 'La carpeta de fotos del NAS no està muntada' });
    });
    app.post('/api/repair/forget', async (req, res) => {
      if (state.running || !isEnabled()) return res.status(409).json({ success: false, error: 'Ara no es pot fer: hi ha una neteja en marxa o la carpeta del NAS no està muntada' });
      try { res.json({ success: true, removed: await forget(req.body?.folder, req.body?.object, req.body?.type) }); }
      catch (err: any) { res.status(500).json({ success: false, error: err.message }); }
    });
    // Which of these ids were removed on purpose, so the browser forgets them too.
    app.post('/api/images/removed', (req, res) => {
      const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
      res.json({ success: true, removed: ids.filter((i: unknown) => typeof i === 'string' && wasRemoved(i)) });
    });
  }

  return { report, start, forget, getState: () => state, wasRemoved, registerRoutes };
}
