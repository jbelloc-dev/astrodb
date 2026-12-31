import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { createProjects } from '../server/projects';
import { createRepair } from '../server/repair';

test('repeated rows go, unique ones stay and project versions keep their lights', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astrodb-'));
  const root = path.join(dir, 'fotos');
  fs.mkdirSync(path.join(root, '00-ALZIR'), { recursive: true });
  const db = new Database(path.join(dir, 'c.sqlite'));
  db.exec(`CREATE TABLE fits_images (id TEXT PRIMARY KEY, file_hash TEXT, file_name TEXT, object_name TEXT,
    image_type TEXT, filter_name TEXT, exposure_time REAL, date_obs TEXT, telescope TEXT, file_path TEXT,
    file_size INTEGER, thumbnail_url TEXT, custom_tags TEXT, notes TEXT);
    CREATE UNIQUE INDEX u ON fits_images(file_hash) WHERE file_hash != '';`);
  const add = (id: string, name: string, file: string, date: string, hash = '', notes = '') =>
    db.prepare("INSERT INTO fits_images VALUES (?,?,?,'M33','LIGHT','Ha',300,?,'FRA400',?,4,'','',?)").run(id, hash, name, date, file, notes);
  for (const [n, body] of [['a', 'aaaa'], ['b', 'bbbb'], ['copia', 'aaaa'], ['c', 'cccc']]) fs.writeFileSync(path.join(root, '00-ALZIR', `${n}.fits`), body);

  add('a', 'a.fits', '00-ALZIR/a.fits', '2026-10-01T01');
  add('a-vell', 'a.fits', 'M:/a.fits', '2026-10-01T01', '', 'nota a mà');
  add('copia', 'copia.fits', '00-ALZIR/copia.fits', '2026-10-01T01'); // same bytes, other file
  add('b', 'b.fits', '00-ALZIR/b.fits', '2026-10-02T01');
  add('b-altra', 'b.fits', 'M:/b.fits', '2026-11-30T01');             // same name, another night
  add('c-vell', 'c.fits', 'M:/c.fits', '2025-01-01T01', 'a3cb1a5d');  // unrelated hash, not on the NAS
  add('perduda', 'z.fits', 'Trevinca/z.fits', '2026-10-03T01');

  const projects = createProjects({ db, dir: path.join(dir, 'p') });
  const id = projects.list().projects[0].id;
  projects.close(projects.start(id), { processed_on: '2026-12-01' });

  let mounted = true;
  const repair = createRepair({
    db, dataDir: dir, isEnabled: () => mounted, deleteThumbnailFile: () => {},
    resolveInsideRoot: p => (p ? path.resolve(root, p) : null)
  });
  const r = repair.report();
  assert.ok(r.available);
  assert.deepEqual([r.on_nas, r.without_hash, r.repeated, r.lost], [3, 3, 1, 3]);

  assert.equal(repair.start(), true);
  assert.equal(repair.start(), false);
  while (repair.getState().running) await new Promise(res => setTimeout(res, 5));
  assert.equal(repair.getState().phase, 'done', repair.getState().message);
  const ids = (db.prepare('SELECT id FROM fits_images ORDER BY id').all() as any[]).map(x => x.id);
  assert.deepEqual(ids, ['a', 'b', 'b-altra', 'c-vell', 'perduda']);
  assert.equal((db.prepare("SELECT notes FROM fits_images WHERE id = 'a'").get() as any).notes, 'nota a mà');
  assert.ok(repair.wasRemoved('a-vell') && !repair.wasRemoved('a'));
  assert.equal(fs.readdirSync(path.join(root, '00-ALZIR')).length, 4, 'no file is deleted');
  assert.equal(new Database(path.join(dir, repair.getState().backup!)).prepare('SELECT COUNT(*) n FROM fits_images').pluck().get(), 7);
  const p = projects.list().projects[0];
  assert.deepEqual([p.status, p.lights, p.versions[0].lights], ['processat', 5, 5]);

  // Dropping a lost group touches only that group.
  assert.equal(await repair.forget('Trevinca', 'M33', 'DARK'), 0);
  assert.equal(await repair.forget('Trevinca', 'M33', 'LIGHT'), 1);
  assert.ok(repair.wasRemoved('perduda'));
  assert.equal(db.prepare('SELECT COUNT(*) FROM fits_images').pluck().get(), 4);

  mounted = false;
  assert.equal(repair.report().available, false);
  assert.equal(repair.start(), false);
});
