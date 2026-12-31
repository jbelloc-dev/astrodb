import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createProjects } from '../server/projects';
import { createCalibration } from '../server/calibration';

function setup() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE fits_images (id TEXT PRIMARY KEY, file_hash TEXT, file_name TEXT, file_path TEXT, object_name TEXT, image_type TEXT,
    filter_name TEXT, exposure_time REAL, sensor_temp REAL, rotation_angle REAL, gain INTEGER, date_obs TEXT, telescope TEXT,
    width INTEGER, height INTEGER, headers_json TEXT)`);
  let n = 0;
  type F = { type: string; day: string; count?: number; object?: string; filter?: string; exp?: number; temp?: number; angle?: number | null; gain?: number; path?: string; tel?: string };
  const add = (f: F) => {
    for (let i = 0; i < (f.count ?? 20); i++) {
      const id = `i${++n}`;
      db.prepare('INSERT INTO fits_images VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,3840,2160,?)').run(id, id, `${id}.fits`, f.path ?? 'ok/x', f.object ?? 'M33', f.type,
        f.filter ?? 'IR', f.exp ?? 180, (f.temp ?? -10) + 0.3, f.angle === undefined ? 66 : f.angle, f.gain ?? 252, `${f.day}T22:00:00`, f.tel ?? 'FRA400',
        JSON.stringify({ 'SET-TEMP': f.temp ?? -10, OFFSET: 5, XBINNING: 1 }));
    }
  };
  const projects = createProjects({ db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'astrodb-')) });
  const cal = createCalibration({ db, projects, sizeOf: p => (p?.startsWith('ok/') ? 100 : null) });
  const needs = (kind: string, name = 'M33') => {
    const o = cal.overview();
    const id = projects.list().projects.find(p => p.name === name && p.origin === 'trevinca')!.id;
    const byId = new Map(o.sets.map(s => [s.id, s]));
    return (o.needs[id] || []).filter(x => x.kind === kind).map(x => ({ ...x, set: x.set_id ? byId.get(x.set_id)! : null }));
  };
  return { db, add, projects, cal, needs };
}

test('darks match on exposure, temperature and gain, never on angle', () => {
  const { add, needs, cal } = setup();
  add({ type: 'LIGHT', day: '2026-11-05' });
  add({ type: 'DARK', day: '2026-11-08', angle: null, filter: '' });
  add({ type: 'DARK', day: '2026-11-05', temp: -5 });
  add({ type: 'DARK', day: '2026-11-05', gain: 200 });
  add({ type: 'DARK', day: '2026-11-05', exp: 120 });
  add({ type: 'DARK', day: '2026-11-05', path: 'perdut/x' });
  assert.deepEqual(needs('DARK').map(n => [n.status, n.set?.first, n.set?.count]), [['ok', '2026-11-08', 20]]);
  add({ type: 'LIGHT', day: '2026-11-05', exp: 300, object: 'M31' });
  assert.deepEqual(cal.overview().missing.filter(m => m.kind === 'DARK').map(m => [m.exposure, m.projects[0].name]), [[300, 'M31']]);
});

test('flats follow filter and angle, and each night takes the nearest', () => {
  const { add, needs } = setup();
  add({ type: 'LIGHT', day: '2026-08-10', count: 5 });
  add({ type: 'LIGHT', day: '2026-12-10', count: 7 });
  add({ type: 'FLAT', day: '2026-08-18', exp: 2, angle: 65.2 });
  add({ type: 'FLAT', day: '2026-12-16', exp: 2, angle: 66.4 });
  add({ type: 'FLAT', day: '2026-12-10', exp: 2, angle: 121 });
  add({ type: 'FLAT', day: '2026-12-10', exp: 2, angle: null });
  add({ type: 'FLAT', day: '2026-12-10', exp: 2, filter: 'Ha' });
  assert.deepEqual(needs('FLAT').map(n => [n.lights, n.set?.first, n.status, n.set?.dark_flat]).sort(), [[5, '2026-08-18', 'ok', null], [7, '2026-12-16', 'ok', null]]);
  add({ type: 'DARK', day: '2026-12-16', exp: 2 });
  assert.ok(needs('FLAT').every(n => n.set?.dark_flat));
});

test('angles wrap around 0, distant flats get a warning and small sets give way', () => {
  const { add, needs } = setup();
  add({ type: 'LIGHT', day: '2026-08-10', angle: 359.5 });
  add({ type: 'FLAT', day: '2026-12-16', angle: 0.8, exp: 2 });
  assert.deepEqual(needs('FLAT').map(n => [n.status, n.days_apart]), [['lluny', 128]]);
  add({ type: 'FLAT', day: '2026-08-11', angle: 0.8, exp: 2, count: 3 });
  assert.equal(needs('FLAT')[0].set?.count, 20);
});

test('sets split by gaps in time', () => {
  const { add, cal } = setup();
  for (const d of ['2026-05-22', '2026-05-23', '2026-05-31']) add({ type: 'DARK', day: d, count: 15 });
  assert.deepEqual(cal.overview().sets.map(s => [s.first, s.count]), [['2026-05-31', 15], ['2026-05-22', 30]]);
});

test('darks labelled as lights can be corrected and undone', () => {
  const { add, cal, projects, db } = setup();
  add({ type: 'LIGHT', day: '2026-03-26', object: 'M3.DARKS', count: 54 });
  add({ type: 'LIGHT', day: '2026-03-26', object: 'M3', count: 3 });
  const id = projects.list().projects.find(p => p.name === 'M3.DARKS')!.id;
  assert.equal(cal.retype(id, 'DARK'), 54);
  assert.deepEqual(projects.list().projects.map(p => p.name), ['M3']);
  assert.equal(cal.overview().sets[0].count, 54);
  assert.equal(cal.undoRetype((cal.overview().fixes[0] as any).batch), 54);
  assert.equal(db.prepare("SELECT COUNT(*) FROM fits_images WHERE image_type = 'LIGHT'").pluck().get(), 57);
  projects.start(id);
  assert.throws(() => cal.retype(id, 'DARK'), (e: any) => e.status === 409);
});

test('processed projects and other telescopes ask for nothing', () => {
  const { add, cal, projects } = setup();
  add({ type: 'LIGHT', day: '2026-11-05' });
  add({ type: 'LIGHT', day: '2022-11-05', object: 'M51', tel: 'T24' });
  assert.equal(cal.overview().missing.length, 2);
  const id = projects.list().projects.find(p => p.name === 'M33')!.id;
  projects.addLegacy(id, { processed_on: '2026-12-01' });
  assert.equal(cal.overview().missing.length, 0);
});

test('the working folder pairs lights with their flats by SESSION', () => {
  const { add, cal, projects } = setup();
  add({ type: 'LIGHT', day: '2026-08-10', count: 5 });
  add({ type: 'LIGHT', day: '2026-12-10', count: 7 });
  add({ type: 'LIGHT', day: '2026-12-10', count: 2, filter: 'Dual Ha / OII', path: 'ok/x' });
  add({ type: 'LIGHT', day: '2026-12-11', count: 1, path: 'perdut/x' });
  add({ type: 'FLAT', day: '2026-08-18', exp: 2 });
  add({ type: 'FLAT', day: '2026-12-16', exp: 2 });
  add({ type: 'DARK', day: '2026-12-16' });
  add({ type: 'DARK', day: '2026-12-16', exp: 2 });
  add({ type: 'DARK', day: '2026-12-16', exp: 300 });
  const v = projects.start(projects.list().projects[0].id);
  add({ type: 'LIGHT', day: '2026-12-20', count: 9 }); // captured later: not part of the version
  const plan = cal.workPlan(v);
  const dirs: Record<string, number> = {};
  for (const f of plan.files) { const d = f.path.split('/').slice(0, -1).join('/'); dirs[d] = (dirs[d] || 0) + 1; }
  assert.deepEqual(dirs, {
    'M33_v1/LIGHTS/IR/SESSION_1': 5, 'M33_v1/LIGHTS/IR/SESSION_2': 7, 'M33_v1/LIGHTS/Dual Ha - OII/SESSION_0': 2,
    'M33_v1/FLATS/IR/SESSION_1': 20, 'M33_v1/FLATS/IR/SESSION_2': 20, 'M33_v1/DARKS/180s_-10C': 20, 'M33_v1/DARKS/2s_-10C': 20
  });
  assert.deepEqual([plan.missing, plan.counts.lights, plan.counts.without_flat, plan.counts.without_dark, plan.total_bytes], [1, 14, 2, 0, 9400]);
  assert.equal(new Set(plan.files.map(f => f.path)).size, plan.files.length);
});

test('projects from other telescopes get their lights only', () => {
  const { add, cal, projects } = setup();
  add({ type: 'LIGHT', day: '2022-11-05', object: 'M51', tel: 'T24', count: 3 });
  add({ type: 'DARK', day: '2022-11-05', tel: 'T24' });
  const plan = cal.workPlan(projects.start(projects.list().projects[0].id));
  assert.deepEqual([plan.files.length, plan.files[0].path.startsWith('M51_v1/LIGHTS/IR/')], [3, true]);
  assert.throws(() => cal.workPlan(projects.addLegacy(projects.list().projects[0].id, { processed_on: '2023-01-01' })), (e: any) => e.status === 409);
});
