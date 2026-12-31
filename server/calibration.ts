import type { Express, Request, Response } from 'express';
import type Database from 'better-sqlite3';
import { originOf } from '../src/utils/origin';
import { ProjectError } from './projects';
import type { createProjects } from './projects';

/**
 * Library of darks and flats, and which ones each project needs.
 *
 *  - A set is a run of frames taken with the same settings, with no more than
 *    GAP_DAYS between them. Only files present on the NAS count.
 *  - Darks match on exposure, temperature, gain, offset, binning and size.
 *    The rotator angle and the filter play no part.
 *  - Flats match on filter, rotator angle, binning and size. Among those the
 *    nearest in date wins, not the newest: dust moves with time.
 *  - Dark flats are ordinary darks with the exposure of the flat. NINA stores
 *    them as DARK, so they are found by their exposure and not by a type.
 *
 * Frames from other telescopes are left out: iTelescope delivers its own.
 */

const GAP_DAYS = 2;
const ANGLE_TOLERANCE = 2;       // degrees
const TEMP_TOLERANCE = 1;        // °C, on the set point
const DARKFLAT_TEMP_TOLERANCE = 10; // a couple of seconds gather no thermal signal
const MIN_FRAMES = 10;
const FAR_DAYS = 60;             // a flat this far from its lights gets a warning

const SCHEMA = `
CREATE TABLE IF NOT EXISTS catalog_type_fixes (
  batch INTEGER NOT NULL,
  image_id TEXT NOT NULL,
  old_type TEXT NOT NULL,
  new_type TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (batch, image_id)
) WITHOUT ROWID;
`;

interface Frame {
  id: string;
  type: string;
  object_key: string;
  object: string;
  filter: string;
  exposure: number;
  temp: number | null;
  angle: number | null;
  gain: number | null;
  offset: number | null;
  bin: number;
  size: string;
  day: string;
}

export interface CalibrationSet {
  id: string;
  type: 'DARK' | 'FLAT' | 'BIAS';
  filter: string | null;
  exposure: number;
  temp: number | null;
  angle: number | null;
  gain: number | null;
  offset: number | null;
  bin: number;
  count: number;
  first: string;
  last: string;
  /** Flats only: the darks that calibrate them. */
  dark_flat: string | null;
  frame_ids: string[];
}

export interface Need {
  kind: 'DARK' | 'FLAT';
  lights: number;
  filter: string | null;
  exposure: number | null;
  temp: number | null;
  angle: number | null;
  gain: number | null;
  offset: number | null;
  first: string;
  last: string;
  set_id: string | null;
  days_apart: number | null;
  status: 'ok' | 'pocs' | 'lluny' | 'falta';
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || (typeof v === 'string' && v.trim() === '')) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const DAY = 86_400_000;
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const angleDiff = (a: number, b: number) => {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
};
const sameExposure = (a: number, b: number) => Math.abs(a - b) <= Math.max(0.005, a * 0.005);
const sameSensor = (a: { bin: number; size: string }, b: { bin: number; size: string }) => a.bin === b.bin && a.size === b.size;

/** Days between a date and a range; 0 inside it, null when a date is unknown. */
function daysFrom(day: string, first: string, last: string): number | null {
  const [d, f, l] = [dayMs(day), dayMs(first), dayMs(last)];
  if ([d, f, l].some(Number.isNaN)) return null;
  return Math.round((d < f ? f - d : d > l ? d - l : 0) / DAY);
}

export function createCalibration(deps: {
  db: Database.Database;
  projects: ReturnType<typeof createProjects>;
  /** Whether the file of a frame is on the NAS. */
  exists: (filePath: string | null) => boolean;
}) {
  const { db, projects, exists } = deps;
  db.exec(SCHEMA);

  function readFrames(): Frame[] {
    const header = (key: string) => `CASE WHEN json_valid(headers_json) THEN json_extract(headers_json, '$."${key}"') END`;
    const rows = db.prepare(`
      SELECT id, image_type, object_name, filter_name, exposure_time, sensor_temp, rotation_angle, gain, date_obs,
             file_path, telescope, width, height,
             ${header('SET-TEMP')} AS set_temp, ${header('OFFSET')} AS off, ${header('XBINNING')} AS bin
      FROM fits_images WHERE image_type IN ('LIGHT', 'DARK', 'FLAT', 'BIAS')
    `).all() as any[];
    const out: Frame[] = [];
    for (const r of rows) {
      if (originOf(r) !== 'trevinca') continue;
      if (r.image_type !== 'LIGHT' && !exists(r.file_path)) continue;
      out.push({
        id: r.id,
        type: r.image_type,
        object: r.object_name || '',
        object_key: projects.keyOf(r),
        filter: String(r.filter_name || '').trim(),
        exposure: num(r.exposure_time) ?? 0,
        temp: num(r.set_temp) ?? num(r.sensor_temp),
        angle: num(r.rotation_angle),
        gain: num(r.gain),
        offset: num(r.off),
        bin: num(r.bin) ?? 1,
        size: `${r.width}x${r.height}`,
        day: String(r.date_obs || '').slice(0, 10)
      });
    }
    return out;
  }

  /** Runs of frames with the same settings and close dates. */
  function buildSets(frames: Frame[]) {
    const sets: (CalibrationSet & { size: string })[] = [];
    const sorted = frames.filter(f => f.type !== 'LIGHT').sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
    for (const f of sorted) {
      const isFlat = f.type === 'FLAT';
      const set = sets.find(s =>
        s.type === f.type && sameSensor(s, f) && s.gain === f.gain && s.offset === f.offset &&
        sameExposure(s.exposure, f.exposure) &&
        (s.temp === null || f.temp === null ? s.temp === f.temp : Math.abs(s.temp - f.temp) <= TEMP_TOLERANCE) &&
        (!isFlat || (s.filter === f.filter &&
          (s.angle === null || f.angle === null ? s.angle === f.angle : angleDiff(s.angle, f.angle) <= 1))) &&
        (s.last === f.day || (daysFrom(f.day, s.first, s.last) ?? Infinity) <= GAP_DAYS));
      if (set) {
        set.count++;
        set.last = f.day;
        set.frame_ids.push(f.id);
      } else {
        sets.push({
          id: f.id, type: f.type as CalibrationSet['type'], filter: isFlat ? f.filter : null, exposure: f.exposure,
          temp: f.temp, angle: isFlat ? f.angle : null, gain: f.gain, offset: f.offset, bin: f.bin, size: f.size,
          count: 1, first: f.day, last: f.day, dark_flat: null, frame_ids: [f.id]
        });
      }
    }
    return sets;
  }

  /** The nearest in date, but a set with enough frames beats one without. */
  function nearest<T extends CalibrationSet>(day: string, candidates: T[]): { set: T; days: number | null } | null {
    let best: { set: T; days: number | null } | null = null;
    for (const set of candidates) {
      const days = daysFrom(day, set.first, set.last);
      if (best) {
        const [enough, had] = [set.count >= MIN_FRAMES, best.set.count >= MIN_FRAMES];
        if (enough !== had ? !enough : (days ?? Infinity) >= (best.days ?? Infinity)) continue;
      }
      best = { set, days };
    }
    return best;
  }

  function analyse() {
    const frames = readFrames();
    const sets = buildSets(frames);
    const darks = sets.filter(s => s.type === 'DARK');
    const flats = sets.filter(s => s.type === 'FLAT');

    const matchDark = (f: { exposure: number; temp: number | null; gain: number | null; offset: number | null; bin: number; size: string }, day: string, tolerance: number) =>
      nearest(day, darks.filter(s =>
        sameSensor(s, f) && s.gain === f.gain && s.offset === f.offset && sameExposure(f.exposure, s.exposure) &&
        s.temp !== null && f.temp !== null && Math.abs(s.temp - f.temp) <= tolerance));
    for (const s of flats) s.dark_flat = matchDark(s, s.first, DARKFLAT_TEMP_TOLERANCE)?.set.id ?? null;

    const projectOf = projects.projectByKey();
    const needs = new Map<number, Map<string, Need>>();
    const cache = new Map<string, { set: CalibrationSet; days: number | null } | null>();
    const cached = (key: string, fn: () => { set: CalibrationSet; days: number | null } | null) => {
      if (!cache.has(key)) cache.set(key, fn());
      return cache.get(key)!;
    };

    for (const f of frames) {
      if (f.type !== 'LIGHT') continue;
      const pid = projectOf.get(f.object_key);
      if (pid === undefined) continue;
      const camera = `${f.gain}|${f.offset}|${f.bin}|${f.size}`;
      const temp = f.temp === null ? null : Math.round(f.temp);
      const angle = f.angle === null ? null : Math.round(f.angle) % 360;

      const add = (kind: Need['kind'], key: string, match: { set: CalibrationSet; days: number | null } | null, fields: Partial<Need>) => {
        const mine = needs.get(pid) || new Map<string, Need>();
        needs.set(pid, mine);
        const k = `${key}|${match?.set.id ?? ''}`;
        const n = mine.get(k);
        if (n) {
          n.lights++;
          if (f.day < n.first) n.first = f.day;
          if (f.day > n.last) n.last = f.day;
          if (match && match.days !== null) n.days_apart = Math.max(n.days_apart ?? 0, match.days);
          if (n.status === 'ok' && kind === 'FLAT' && (n.days_apart ?? 0) > FAR_DAYS) n.status = 'lluny';
          return;
        }
        mine.set(k, {
          kind, lights: 1, filter: null, exposure: null, temp: null, angle: null, gain: f.gain, offset: f.offset,
          first: f.day, last: f.day, set_id: match?.set.id ?? null, days_apart: match?.days ?? null,
          status: !match ? 'falta' : match.set.count < MIN_FRAMES ? 'pocs'
            : kind === 'FLAT' && (match.days ?? 0) > FAR_DAYS ? 'lluny' : 'ok',
          ...fields
        });
      };

      const darkKey = `D|${f.exposure}|${temp}|${camera}`;
      add('DARK', darkKey, cached(`${darkKey}|${f.day}`, () => matchDark(f, f.day, TEMP_TOLERANCE)), { exposure: f.exposure, temp });

      const flatKey = `F|${f.filter}|${angle}|${f.bin}|${f.size}`;
      add('FLAT', flatKey, cached(`${flatKey}|${f.day}`, () => f.angle === null ? null : nearest(f.day, flats.filter(s =>
        sameSensor(s, f) && s.filter === f.filter && s.angle !== null && angleDiff(s.angle, f.angle!) <= ANGLE_TOLERANCE))),
      { filter: f.filter || null, angle });
    }
    return { sets, needs };
  }

  function overview() {
    const { sets, needs } = analyse();
    const list = projects.list().projects.filter(p => p.origin === 'trevinca');
    const missing = new Map<string, Need & { projects: { id: number; name: string; lights: number }[] }>();
    for (const p of list) {
      // What is already processed does not need new calibration frames.
      if (p.status === 'processat') continue;
      for (const n of needs.get(p.id)?.values() || []) {
        if (n.status !== 'falta') continue;
        const key = n.kind === 'DARK' ? `D|${n.exposure}|${n.temp}|${n.gain}|${n.offset}` : `F|${n.filter}|${n.angle}`;
        const m = missing.get(key);
        if (!m) { missing.set(key, { ...n, projects: [{ id: p.id, name: p.name, lights: n.lights }] }); continue; }
        m.lights += n.lights;
        if (n.first < m.first) m.first = n.first;
        if (n.last > m.last) m.last = n.last;
        const known = m.projects.find(x => x.id === p.id);
        if (known) known.lights += n.lights; else m.projects.push({ id: p.id, name: p.name, lights: n.lights });
      }
    }
    return {
      sets: sets.map(({ frame_ids: _ids, size: _size, ...s }) => s).sort((a, b) => b.last.localeCompare(a.last)),
      needs: Object.fromEntries(Array.from(needs, ([id, m]) => [id, Array.from(m.values()).sort((a, b) => a.kind.localeCompare(b.kind) || b.lights - a.lights)])),
      missing: Array.from(missing.values()).sort((a, b) => b.lights - a.lights),
      fixes: db.prepare(`
        SELECT batch, label, new_type, COUNT(*) AS count, MIN(created_at) AS created_at
        FROM catalog_type_fixes GROUP BY batch ORDER BY batch DESC
      `).all()
    };
  }

  /** Frames whose header says LIGHT but are not. Only the catalogue changes. */
  const retype = (projectId: number, type: unknown) => db.transaction(() => {
    if (type !== 'DARK' && type !== 'FLAT' && type !== 'BIAS') throw new ProjectError(400, 'Tipus de fotograma desconegut');
    const p = projects.list().projects.find(x => x.id === projectId);
    if (!p) throw new ProjectError(404, 'Aquest projecte no existeix');
    if (p.versions.length > 0) throw new ProjectError(409, 'Aquest projecte ja té versions i no se’n pot canviar el tipus');
    const projectOf = projects.projectByKey();
    const ids = (db.prepare("SELECT id, object_name, telescope, file_path FROM fits_images WHERE image_type = 'LIGHT'").all() as any[])
      .filter(r => projectOf.get(projects.keyOf(r)) === projectId).map(r => r.id as string);
    if (ids.length === 0) throw new ProjectError(409, 'Aquest projecte no té cap light');
    const batch = (db.prepare('SELECT COALESCE(MAX(batch), 0) + 1 AS n FROM catalog_type_fixes').get() as any).n as number;
    const log = db.prepare("INSERT INTO catalog_type_fixes (batch, image_id, old_type, new_type, label) VALUES (?, ?, 'LIGHT', ?, ?)");
    const update = db.prepare('UPDATE fits_images SET image_type = ? WHERE id = ?');
    for (const id of ids) { log.run(batch, id, type, p.name); update.run(type, id); }
    return ids.length;
  })();

  const undoRetype = (batch: number) => db.transaction(() => {
    const rows = db.prepare('SELECT * FROM catalog_type_fixes WHERE batch = ?').all(batch) as any[];
    if (rows.length === 0) throw new ProjectError(404, 'Aquesta correcció no existeix');
    const update = db.prepare('UPDATE fits_images SET image_type = ? WHERE id = ? AND image_type = ?');
    for (const r of rows) update.run(r.old_type, r.image_id, r.new_type);
    db.prepare('DELETE FROM catalog_type_fixes WHERE batch = ?').run(batch);
    return rows.length;
  })();

  function registerRoutes(app: Express) {
    const route = (fn: (req: Request) => object) => (req: Request, res: Response) => {
      try { res.json({ success: true, ...fn(req) }); }
      catch (err: any) {
        const status = err instanceof ProjectError ? err.status : 500;
        if (status === 500) console.error('[calibratge]', err);
        res.status(status).json({ success: false, error: err?.message || String(err) });
      }
    };
    app.get('/api/calibration', route(() => overview()));
    app.post('/api/projects/:id/retype', route(req => ({ changed: retype(Number(req.params.id), req.body?.type) })));
    app.post('/api/type-fixes/:batch/undo', route(req => ({ changed: undoRetype(Number(req.params.batch)) })));
  }

  return { analyse, overview, retype, undoRetype, registerRoutes };
}
