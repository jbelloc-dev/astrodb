import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { pipeline } from 'stream/promises';
import { Transform } from 'stream';
import type { Readable } from 'stream';
import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { objectKey } from '../src/utils/objectKey';
import { ORIGIN_LABEL, originOf } from '../src/utils/origin';
import type { Origin } from '../src/utils/origin';
import { createPreviews } from './previews';

/**
 * Projects: what has been processed, what is pending and with which frames.
 *
 *  - A project groups one or more catalogue object names ("M 33", "M33",
 *    "M33 panell 2"). Spelling variants are grouped automatically; panels can
 *    be merged by hand. New objects in the catalogue get a project by themselves.
 *  - Frames from Trevinca and from other telescopes never share a project: M31
 *    taken at iTelescope and M31 from Trevinca are two. See originOf().
 *  - A version is one processing of a project. Starting one takes a snapshot of
 *    the lights available at that moment, so frames captured later show up as
 *    new. Closing it keeps the notes and the final TIFF/JPG/XISF files.
 *  - "Legacy" versions are processings made before this module existed: their
 *    lights are unknown, so everything captured up to their date counts as used.
 *  - Final files go to PROCESSED_DIR, a folder apart from the (read-only)
 *    originals. Nothing is ever overwritten, and removing a version moves its
 *    folder to _eliminats instead of deleting it.
 */

export type ProjectStatus = 'pendent' | 'en_proces' | 'processat' | 'lights_nous';

export class ProjectError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  folder TEXT NOT NULL COLLATE NOCASE UNIQUE,
  manual INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS project_objects (
  object_key TEXT PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id)
);
CREATE TABLE IF NOT EXISTS project_versions (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id),
  version_no INTEGER NOT NULL,
  legacy INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  closed_at TEXT,
  processed_on TEXT,
  notes TEXT NOT NULL DEFAULT '',
  UNIQUE (project_id, version_no)
);
CREATE TABLE IF NOT EXISTS project_version_lights (
  version_id INTEGER NOT NULL REFERENCES project_versions(id),
  light_ref TEXT NOT NULL,
  file_name TEXT,
  PRIMARY KEY (version_id, light_ref)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS project_files (
  id INTEGER PRIMARY KEY,
  version_id INTEGER NOT NULL REFERENCES project_versions(id),
  file_name TEXT NOT NULL,
  rel_path TEXT NOT NULL UNIQUE,
  file_size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
`;

/** Keys from other telescopes carry a prefix, so they never meet Trevinca's. */
const scopedKey = (origin: Origin, key: string) => (origin === 'altres' ? `ALTRES|${key}` : key);

const FINAL_EXT = /\.(tiff?|jpe?g|xisf)$/i;
const UNIDENTIFIED = new Set(['', 'DESCONEGUT', 'UNKNOWN']);
const TRASH_DIR = '_eliminats';

function safeName(name: string, fallback: string): string {
  const s = name.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_').replace(/^[.\s_]+|[.\s]+$/g, '').slice(0, 100);
  return s || fallback;
}

interface Light {
  ref: string;
  file_name: string;
  object_name: string;
  origin: Origin;
  /** Object key without the origin; empty-ish when the object is unknown. */
  object: string;
  key: string;
  filter: string;
  exposure: number;
  date: string;
}

interface VersionRow {
  id: number;
  project_id: number;
  version_no: number;
  legacy: number;
  started_at: string | null;
  closed_at: string | null;
  processed_on: string | null;
  notes: string;
}

export function createProjects(deps: { db: Database.Database; dir?: string; previewsDir?: string }) {
  const { db } = deps;
  const previews = createPreviews(deps.previewsDir || path.join(process.cwd(), '.data', 'previews'));
  const root = path.resolve(deps.dir || process.env.PROCESSED_DIR || '/data/processats');
  db.exec(SCHEMA);
  addOrigin();

  /** null when files can be stored; otherwise why not. */
  function storageProblem(): string | null {
    try {
      if (!fs.statSync(root).isDirectory()) return `${root} no és una carpeta`;
    } catch {
      return `La carpeta de processats (${root}) no està muntada`;
    }
    try { fs.accessSync(root, fs.constants.W_OK); } catch { return `No es pot escriure a ${root}`; }
    return null;
  }

  function readLights(): Light[] {
    const rows = db.prepare(`
      SELECT id, file_hash, file_name, file_path, telescope, object_name, filter_name, exposure_time, date_obs
      FROM fits_images WHERE image_type = 'LIGHT'
    `).all() as any[];
    return rows.map(r => {
      const origin = originOf(r);
      const object = objectKey(r.object_name);
      return {
      // The hash survives a re-import of the catalogue; the id does not.
      ref: r.file_hash || `id:${r.id}`,
      file_name: r.file_name,
      object_name: String(r.object_name || '').trim(),
      origin,
      object,
      key: scopedKey(origin, object),
      filter: r.filter_name || 'Sense filtre',
      exposure: Number(r.exposure_time) || 0,
      date: String(r.date_obs || '').slice(0, 10)
      };
    });
  }

  /**
   * One-off upgrade from the first version, which did not tell origins apart.
   * Projects made only of frames from other telescopes move there with their
   * versions; mixed ones stay in Trevinca and syncObjects() creates the other half.
   */
  function addOrigin() {
    const columns = db.prepare("SELECT name FROM pragma_table_info('projects')").all() as { name: string }[];
    if (columns.some(c => c.name === 'origin')) return;
    db.transaction(() => {
      db.exec("ALTER TABLE projects ADD COLUMN origin TEXT NOT NULL DEFAULT 'trevinca'");
      const origins = new Map<string, Set<Origin>>();
      for (const l of readLights()) {
        if (!origins.has(l.object)) origins.set(l.object, new Set());
        origins.get(l.object)!.add(l.origin);
      }
      for (const p of db.prepare('SELECT id FROM projects').all() as { id: number }[]) {
        const keys = Array.from(keysOf(p.id));
        const found = new Set(keys.flatMap(k => Array.from(origins.get(k) || [])));
        if (!found.has('altres') || found.has('trevinca')) continue;
        db.prepare("UPDATE projects SET origin = 'altres' WHERE id = ?").run(p.id);
        for (const k of keys) {
          db.prepare('UPDATE project_objects SET object_key = ? WHERE object_key = ?').run(scopedKey('altres', k), k);
        }
      }
    })();
  }

  function insertProject(name: string, manual: boolean, origin: Origin): number {
    const own = safeName(name, 'Projecte');
    const base = origin === 'altres' ? `${ORIGIN_LABEL.altres}/${own}` : own;
    const taken = db.prepare('SELECT 1 FROM projects WHERE folder = ?');
    let folder = base;
    for (let n = 2; folder.toLowerCase() === TRASH_DIR || taken.get(folder); n++) folder = `${base} (${n})`;
    return Number(db.prepare('INSERT INTO projects (name, folder, manual, origin) VALUES (?, ?, ?, ?)')
      .run(name, folder, manual ? 1 : 0, origin).lastInsertRowid);
  }

  /** Gives every object of the catalogue a project. */
  const syncObjects = db.transaction((lights: Light[]) => {
    const known = new Set((db.prepare('SELECT object_key FROM project_objects').all() as any[]).map(r => r.object_key));
    const link = db.prepare('INSERT INTO project_objects (object_key, project_id) VALUES (?, ?)');
    for (const l of lights) {
      if (known.has(l.key) || UNIDENTIFIED.has(l.object)) continue;
      link.run(l.key, insertProject(l.object_name, false, l.origin));
      known.add(l.key);
    }
  });

  function getProject(id: number) {
    const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as any;
    if (!p) throw new ProjectError(404, 'Aquest projecte no existeix');
    return p;
  }

  function getVersion(id: number): VersionRow {
    const v = db.prepare('SELECT * FROM project_versions WHERE id = ?').get(id) as VersionRow | undefined;
    if (!v) throw new ProjectError(404, 'Aquesta versió no existeix');
    return v;
  }

  function keysOf(projectId: number) {
    const rows = db.prepare('SELECT object_key FROM project_objects WHERE project_id = ?').all(projectId) as { object_key: string }[];
    return new Set(rows.map(r => r.object_key));
  }

  function list() {
    const lights = readLights();
    syncObjects(lights);

    const projectOf = new Map<string, number>(
      (db.prepare('SELECT object_key, project_id FROM project_objects').all() as any[]).map(r => [r.object_key, r.project_id])
    );
    const byProject = new Map<number, Light[]>();
    let unidentified = 0;
    for (const l of lights) {
      const pid = projectOf.get(l.key);
      if (pid === undefined) { unidentified++; continue; }
      const arr = byProject.get(pid);
      if (arr) arr.push(l); else byProject.set(pid, [l]);
    }

    const used = new Map<number, Set<string>>();
    const lightCount = new Map<number, number>();
    for (const r of db.prepare(`
      SELECT v.id, v.project_id, v.closed_at, l.light_ref FROM project_version_lights l
      JOIN project_versions v ON v.id = l.version_id
    `).all() as any[]) {
      lightCount.set(r.id, (lightCount.get(r.id) || 0) + 1);
      if (!r.closed_at) continue;
      if (!used.has(r.project_id)) used.set(r.project_id, new Set());
      used.get(r.project_id)!.add(r.light_ref);
    }

    const files = new Map<number, any[]>();
    for (const f of db.prepare('SELECT id, version_id, file_name, file_size, sha256 FROM project_files ORDER BY file_name').all() as any[]) {
      if (!files.has(f.version_id)) files.set(f.version_id, []);
      files.get(f.version_id)!.push(f);
    }

    const versions = new Map<number, VersionRow[]>();
    for (const v of db.prepare('SELECT * FROM project_versions ORDER BY version_no DESC').all() as VersionRow[]) {
      if (!versions.has(v.project_id)) versions.set(v.project_id, []);
      versions.get(v.project_id)!.push(v);
    }

    const projects = (db.prepare('SELECT * FROM projects').all() as any[]).flatMap(p => {
      const ls = byProject.get(p.id) || [];
      const vs = versions.get(p.id) || [];
      if (ls.length === 0 && vs.length === 0 && !p.manual) return [];

      const closed = vs.filter(v => v.closed_at);
      const open = vs.find(v => !v.closed_at);
      const refs = used.get(p.id);
      const legacyUntil = closed.filter(v => v.legacy).map(v => v.processed_on || '').sort().pop();
      const isUsed = (l: Light) =>
        !!refs?.has(l.ref) || (legacyUntil !== undefined && (!l.date || l.date <= legacyUntil));
      const newLights = closed.length ? ls.filter(l => !isUsed(l)) : [];

      const status: ProjectStatus = open ? 'en_proces'
        : closed.length === 0 ? 'pendent'
        : newLights.length > 0 ? 'lights_nous' : 'processat';

      const filters = new Map<string, { count: number; seconds: number }>();
      const objects = new Map<string, { key: string; name: string; count: number }>();
      const dates = new Set<string>();
      let seconds = 0;
      for (const l of ls) {
        seconds += l.exposure;
        if (l.date) dates.add(l.date);
        const f = filters.get(l.filter) || { count: 0, seconds: 0 };
        f.count++; f.seconds += l.exposure;
        filters.set(l.filter, f);
        const o = objects.get(l.key) || { key: l.key, name: l.object_name, count: 0 };
        o.count++;
        objects.set(l.key, o);
      }
      const sorted = Array.from(dates).sort();

      return [{
        id: p.id as number,
        name: p.name as string,
        origin: p.origin as Origin,
        status,
        lights: ls.length,
        seconds,
        new_lights: newLights.length,
        new_seconds: newLights.reduce((s, l) => s + l.exposure, 0),
        first_date: sorted[0] || null,
        last_date: sorted[sorted.length - 1] || null,
        days: sorted.length,
        filters: Array.from(filters, ([name, v]) => ({ name, ...v })).sort((a, b) => b.seconds - a.seconds),
        objects: Array.from(objects.values()),
        versions: vs.map(v => ({
          id: v.id,
          version_no: v.version_no,
          legacy: !!v.legacy,
          open: !v.closed_at,
          started_at: v.started_at,
          processed_on: v.processed_on,
          notes: v.notes,
          lights: v.legacy ? null : lightCount.get(v.id) || 0,
          files: files.get(v.id) || []
        }))
      }];
    });

    projects.sort((a, b) => (b.last_date || '').localeCompare(a.last_date || '') || a.name.localeCompare(b.name));
    return { projects, unidentified_lights: unidentified, storage: { path: root, problem: storageProblem() } };
  }

  function create(name: unknown, from: unknown = 'trevinca') {
    const origin: Origin = from === 'altres' ? 'altres' : 'trevinca';
    const clean = typeof name === 'string' ? name.trim().slice(0, 120) : '';
    const object = objectKey(clean);
    const key = scopedKey(origin, object);
    if (UNIDENTIFIED.has(object)) throw new ProjectError(400, "Cal el nom de l'objecte");
    return db.transaction(() => {
      if (db.prepare('SELECT 1 FROM project_objects WHERE object_key = ?').get(key)) {
        throw new ProjectError(409, `Ja hi ha un projecte per a «${clean}»`);
      }
      const id = insertProject(clean, true, origin);
      db.prepare('INSERT INTO project_objects (object_key, project_id) VALUES (?, ?)').run(key, id);
      return id;
    })();
  }

  const nextNo = (projectId: number) =>
    (db.prepare('SELECT COALESCE(MAX(version_no), 0) + 1 AS n FROM project_versions WHERE project_id = ?').get(projectId) as any).n as number;

  const start = (projectId: number) => db.transaction(() => {
    getProject(projectId);
    if (db.prepare('SELECT 1 FROM project_versions WHERE project_id = ? AND closed_at IS NULL').get(projectId)) {
      throw new ProjectError(409, 'Aquest projecte ja té un processat en curs');
    }
    const keys = keysOf(projectId);
    const lights = readLights().filter(l => keys.has(l.key));
    if (lights.length === 0) throw new ProjectError(409, 'Aquest projecte no té cap light al catàleg');
    const id = Number(db.prepare('INSERT INTO project_versions (project_id, version_no, started_at) VALUES (?, ?, ?)')
      .run(projectId, nextNo(projectId), new Date().toISOString()).lastInsertRowid);
    const add = db.prepare('INSERT OR IGNORE INTO project_version_lights (version_id, light_ref, file_name) VALUES (?, ?, ?)');
    for (const l of lights) add.run(id, l.ref, l.file_name);
    return id;
  })();

  function parseDay(value: unknown): string {
    const s = typeof value === 'string' ? value : '';
    const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
    if (!d || isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw new ProjectError(400, 'La data del processat no és vàlida');
    return s;
  }
  const parseNotes = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 20000) : '');

  function addLegacy(projectId: number, body: any) {
    getProject(projectId);
    const day = parseDay(body?.processed_on);
    return db.transaction(() => Number(db.prepare(`
      INSERT INTO project_versions (project_id, version_no, legacy, closed_at, processed_on, notes) VALUES (?, ?, 1, ?, ?, ?)
    `).run(projectId, nextNo(projectId), new Date().toISOString(), day, parseNotes(body?.notes)).lastInsertRowid))();
  }

  function close(versionId: number, body: any) {
    const v = getVersion(versionId);
    if (v.closed_at) throw new ProjectError(409, 'Aquesta versió ja està tancada');
    db.prepare('UPDATE project_versions SET closed_at = ?, processed_on = ?, notes = ? WHERE id = ?')
      .run(new Date().toISOString(), parseDay(body?.processed_on), parseNotes(body?.notes), versionId);
  }

  function setNotes(versionId: number, body: any) {
    getVersion(versionId);
    db.prepare('UPDATE project_versions SET notes = ? WHERE id = ?').run(parseNotes(body?.notes), versionId);
  }

  const versionFolder = (v: VersionRow) => path.join(getProject(v.project_id).folder, `v${v.version_no}`);

  /** Forgets a version. Its files are moved to _eliminats, never deleted. */
  function removeVersion(versionId: number) {
    const v = getVersion(versionId);
    const rel = versionFolder(v);
    const hasFiles = !!db.prepare('SELECT 1 FROM project_files WHERE version_id = ?').get(versionId);
    let movedTo: string | null = null;
    if (hasFiles) {
      const problem = storageProblem();
      if (problem) throw new ProjectError(503, problem);
    }
    db.transaction(() => {
      db.prepare('DELETE FROM project_files WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM project_version_lights WHERE version_id = ?').run(versionId);
      db.prepare('DELETE FROM project_versions WHERE id = ?').run(versionId);
      // Last step: if the move fails, the transaction rolls the rows back.
      if (hasFiles && fs.existsSync(path.join(root, rel))) {
        movedTo = path.join(TRASH_DIR, `${rel.split(/[\\/]/).join('_')}_${Date.now()}`);
        fs.mkdirSync(path.join(root, TRASH_DIR), { recursive: true });
        fs.renameSync(path.join(root, rel), path.join(root, movedTo));
      }
    })();
    return movedTo;
  }

  const merge = (sourceId: number, targetId: number) => db.transaction(() => {
    const source = getProject(sourceId);
    const target = getProject(targetId);
    if (sourceId === targetId) throw new ProjectError(400, 'Tria un altre projecte');
    if (source.origin !== target.origin) throw new ProjectError(409, 'No es poden unir fotos de Trevinca amb les d’altres telescopis');
    if (db.prepare('SELECT 1 FROM project_versions WHERE project_id = ?').get(sourceId)) {
      throw new ProjectError(409, `«${source.name}» ja té versions i no es pot unir a un altre projecte`);
    }
    db.prepare('UPDATE project_objects SET project_id = ? WHERE project_id = ?').run(targetId, sourceId);
    db.prepare('DELETE FROM projects WHERE id = ?').run(sourceId);
  })();

  /** Takes an object out of a merged project; the next list() gives it its own. */
  function split(projectId: number, key: unknown) {
    getProject(projectId);
    const keys = keysOf(projectId);
    if (typeof key !== 'string' || !keys.has(key)) throw new ProjectError(404, 'Aquest objecte no és al projecte');
    if (keys.size < 2) throw new ProjectError(409, 'El projecte només té aquest objecte');
    db.prepare('DELETE FROM project_objects WHERE object_key = ?').run(key);
  }

  async function sha256File(file: string): Promise<string> {
    const h = crypto.createHash('sha256');
    for await (const chunk of fs.createReadStream(file, { highWaterMark: 1024 * 1024 })) h.update(chunk as Buffer);
    return h.digest('hex');
  }

  /** Streams an upload to disk, reads it back to verify it, then registers it. */
  async function saveFile(versionId: number, rawName: unknown, expectedSize: number, input: Readable) {
    const v = getVersion(versionId);
    const problem = storageProblem();
    if (problem) throw new ProjectError(503, problem);
    const name = safeName(typeof rawName === 'string' ? rawName : '', '');
    if (!FINAL_EXT.test(name)) throw new ProjectError(415, 'Només es poden desar fitxers TIFF, JPG o XISF');
    if (!Number.isSafeInteger(expectedSize) || expectedSize <= 0) throw new ProjectError(400, 'El fitxer és buit o no se’n sap la mida');

    const rel = path.join(versionFolder(v), name);
    const dest = path.join(root, rel);
    const duplicate = () => new ProjectError(409, `«${name}» ja existeix en aquesta versió`);
    if (fs.existsSync(dest)) throw duplicate();
    fs.mkdirSync(path.dirname(dest), { recursive: true });

    const tmp = `${dest}.${crypto.randomBytes(6).toString('hex')}.part`;
    const hash = crypto.createHash('sha256');
    let size = 0;
    try {
      await pipeline(
        input,
        new Transform({
          transform(chunk, _enc, cb) {
            size += chunk.length;
            if (size > expectedSize) return cb(new ProjectError(400, 'El fitxer rebut és més gran del que s’havia anunciat'));
            hash.update(chunk);
            cb(null, chunk);
          }
        }),
        fs.createWriteStream(tmp, { flags: 'wx', flush: true })
      );
      if (size !== expectedSize) throw new ProjectError(400, 'La pujada ha quedat a mitges');
      const sha256 = hash.digest('hex');
      if (await sha256File(tmp) !== sha256) throw new ProjectError(500, 'La còpia desada no coincideix amb l’original');

      // No awaits from here on: nothing can slip in between check and rename.
      getVersion(versionId);
      if (fs.existsSync(dest)) throw duplicate();
      fs.renameSync(tmp, dest);
      try {
        const id = db.prepare('INSERT INTO project_files (version_id, file_name, rel_path, file_size, sha256) VALUES (?, ?, ?, ?, ?)')
          .run(versionId, name, rel.split(path.sep).join('/'), size, sha256).lastInsertRowid;
        return { id: Number(id), file_name: name, file_size: size, sha256 };
      } catch (err) {
        fs.renameSync(dest, tmp);
        throw err;
      }
    } catch (err: any) {
      fs.rmSync(tmp, { force: true });
      if (err?.code === 'ENOSPC') throw new ProjectError(507, 'No queda espai a la carpeta de processats');
      throw err;
    }
  }

  function filePath(fileId: number) {
    const f = db.prepare('SELECT file_name, rel_path, sha256 FROM project_files WHERE id = ?').get(fileId) as any;
    const abs = f && path.resolve(root, f.rel_path);
    if (!abs || !abs.startsWith(root + path.sep) || !fs.existsSync(abs)) throw new ProjectError(404, 'El fitxer no és a la carpeta de processats');
    return { abs, name: f.file_name as string, sha256: f.sha256 as string };
  }

  /** A picture any browser can show: the JPG itself or a preview of the TIFF. */
  async function previewPath(fileId: number): Promise<string> {
    const f = filePath(fileId);
    if (/\.jpe?g$/i.test(f.name)) return f.abs;
    if (/\.xisf$/i.test(f.name)) throw new ProjectError(422, 'Els XISF no tenen previsualització');
    try {
      return await previews.get(f.abs, f.sha256);
    } catch (err) {
      console.warn(`[projectes] Sense previsualització de ${f.name}:`, (err as Error).message);
      throw new ProjectError(422, `No s'ha pogut fer la previsualització de «${f.name}»`);
    }
  }

  function registerRoutes(app: Express) {
    const route = (fn: (req: Request, res: Response) => any) => async (req: Request, res: Response) => {
      try {
        const out = await fn(req, res);
        if (!res.headersSent) res.json({ success: true, ...(out || {}) });
      } catch (err: any) {
        const status = err instanceof ProjectError ? err.status : 500;
        if (status === 500) console.error('[projectes]', err);
        if (res.headersSent || res.destroyed) return;
        res.status(status).json({ success: false, error: err?.message || String(err) });
      }
    };
    const id = (req: Request) => Number(req.params.id);

    app.get('/api/projects', route(() => list()));
    app.post('/api/projects', route(req => ({ id: create(req.body?.name, req.body?.origin) })));
    app.post('/api/projects/:id/start', route(req => ({ version_id: start(id(req)) })));
    app.post('/api/projects/:id/legacy', route(req => ({ version_id: addLegacy(id(req), req.body) })));
    app.post('/api/projects/:id/merge', route(req => { merge(id(req), Number(req.body?.into)); }));
    app.post('/api/projects/:id/split', route(req => { split(id(req), req.body?.object_key); }));
    app.post('/api/project-versions/:id/close', route(req => { close(id(req), req.body); }));
    app.post('/api/project-versions/:id/notes', route(req => { setNotes(id(req), req.body); }));
    app.delete('/api/project-versions/:id', route(req => ({ moved_to: removeVersion(id(req)) })));
    app.put('/api/project-versions/:id/files', route(async req => {
      try {
        return { file: await saveFile(id(req), req.query.name, Number(req.headers['content-length']), req) };
      } catch (err) {
        // Answering while the browser is still sending makes a proxy in front
        // (Tailscale) say 502 and hides the reason: let the upload finish first.
        if (!req.destroyed && !req.readableEnded) {
          await new Promise<void>(resolve => { req.on('end', resolve).on('close', resolve).on('error', () => resolve()).resume(); });
        }
        throw err;
      }
    }));
    app.get('/api/project-files/:id/preview', route(async (req, res) => {
      const file = await previewPath(id(req));
      if (res.destroyed) return;
      res.sendFile(file, { dotfiles: 'allow' });
      return new Promise<void>(resolve => { res.on('close', () => resolve()); });
    }));
    app.get('/api/project-files/:id', route((req, res) => {
      const f = filePath(id(req));
      if (/\.jpe?g$/i.test(f.name) && !req.query.download) res.sendFile(f.abs, { dotfiles: 'allow' });
      else res.download(f.abs, f.name, { dotfiles: 'allow' });
      return new Promise<void>(resolve => { res.on('close', () => resolve()); });
    }));
  }

  /** The lights a version was started with, by reference (hash or id). */
  function versionLights(versionId: number) {
    const v = getVersion(versionId);
    if (v.legacy) throw new ProjectError(409, 'D’un processat antic no se’n saben els lights');
    const p = getProject(v.project_id);
    const refs = (db.prepare('SELECT light_ref FROM project_version_lights WHERE version_id = ?').all(versionId) as { light_ref: string }[]).map(r => r.light_ref);
    return { project: { name: p.name as string, origin: p.origin as Origin, version_no: v.version_no }, refs };
  }

  /** Object key of a catalogue row, as used to assign it to a project. */
  const keyOf = (r: { telescope?: string | null; file_path?: string | null; object_name?: string | null }) =>
    scopedKey(originOf(r), objectKey(r.object_name));

  function projectByKey() {
    syncObjects(readLights());
    return new Map<string, number>(
      (db.prepare('SELECT object_key, project_id FROM project_objects').all() as any[]).map(r => [r.object_key, r.project_id])
    );
  }

  return { root, versionLights, keyOf, projectByKey, storageProblem, list, create, start, addLegacy, close, setNotes, removeVersion, merge, split, saveFile, filePath, previewPath, registerRoutes };
}
