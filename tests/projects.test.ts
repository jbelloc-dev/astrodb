import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { createProjects } from '../server/projects';
import { objectKey } from '../src/utils/objectKey';
import { originOf } from '../src/utils/origin';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'astrodb-'));
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE fits_images (id TEXT PRIMARY KEY, file_hash TEXT, file_name TEXT, object_name TEXT,
    image_type TEXT, filter_name TEXT, exposure_time REAL, date_obs TEXT, telescope TEXT, file_path TEXT)`);
  let n = 0;
  const light = (object: string, date: string | null, type = 'LIGHT', telescope = 'Askar FRA400', file = '') => {
    n++;
    db.prepare('INSERT INTO fits_images VALUES (?,?,?,?,?,?,?,?,?,?)').run(`i${n}`, `h${n}`, `f${n}.fits`, object, type, 'Ha', 300, date, telescope, file);
  };
  const p = createProjects({ db, dir });
  const get = (name: string) => p.list().projects.find(x => x.name === name)!;
  const upload = (v: number, name: string, body: string, size = Buffer.byteLength(body)) =>
    p.saveFile(v, name, size, Readable.from([Buffer.from(body)]));
  return { dir, db, light, p, get, upload };
}
const status = (code: number) => (e: any) => e.status === code;

test('variants of a name share a project, different objects do not', () => {
  assert.equal(objectKey('M 33'), objectKey('m-33'));
  assert.equal(objectKey('NGC_7000'), objectKey('ngc 7000'));
  assert.notEqual(objectKey('Sh2-155'), objectKey('Sh2155'));
  const { light, p } = setup();
  light('M 33', '2026-10-01'); light('M33', '2026-10-02'); light('M31', '2026-10-02');
  light('FlatWizard', '2026-10-02', 'FLAT'); light('Desconegut', '2026-10-02');
  const r = p.list();
  assert.deepEqual(r.projects.map(x => [x.name, x.lights]).sort(), [['M 33', 2], ['M31', 1]]);
  assert.equal(r.unidentified_lights, 1);
});

test('status follows the whole cycle, including lights captured meanwhile', () => {
  const { light, p, get } = setup();
  light('M33', '2026-10-01');
  assert.equal(get('M33').status, 'pendent');
  const v = p.start(get('M33').id);
  assert.equal(get('M33').status, 'en_proces');
  assert.throws(() => p.start(get('M33').id), status(409));
  light('M33', '2026-10-03');
  p.close(v, { processed_on: '2026-10-05', notes: 'HaRGB' });
  assert.equal(get('M33').status, 'lights_nous');
  assert.equal(get('M33').new_lights, 1);
  p.close(p.start(get('M33').id), { processed_on: '2026-10-06' });
  assert.equal(get('M33').status, 'processat');
  assert.deepEqual(get('M33').versions.map(x => [x.version_no, x.lights]), [[2, 2], [1, 1]]);
});

test('an old processing covers the lights up to its date', () => {
  const { light, p, get } = setup();
  light('M81', '2026-05-01'); light('M81', null);
  p.addLegacy(get('M81').id, { processed_on: '2026-06-01' });
  assert.equal(get('M81').status, 'processat');
  light('M81', '2026-07-01T22:00:00');
  assert.equal(get('M81').status, 'lights_nous');
  assert.throws(() => p.addLegacy(get('M81').id, { processed_on: '2026-02-31' }), status(400));
});

test('a re-imported catalogue keeps the lights as used', () => {
  const { light, p, get, db } = setup();
  light('M33', '2026-10-01');
  p.close(p.start(get('M33').id), { processed_on: '2026-10-05' });
  db.prepare("UPDATE fits_images SET id = 'nou'").run();
  assert.equal(get('M33').status, 'processat');
});

test('panels can be merged and split', () => {
  const { light, p, get } = setup();
  light('M31 Panel 1', '2026-10-01'); light('M31 Panel 2', '2026-10-01');
  p.merge(get('M31 Panel 2').id, get('M31 Panel 1').id);
  assert.equal(p.list().projects.length, 1);
  assert.equal(get('M31 Panel 1').lights, 2);
  p.split(get('M31 Panel 1').id, objectKey('M31 Panel 2'));
  assert.equal(p.list().projects.length, 2);
  p.start(get('M31 Panel 2').id);
  assert.throws(() => p.merge(get('M31 Panel 2').id, get('M31 Panel 1').id), status(409));
});

test('files are verified, never overwritten and never leave the folder', async () => {
  const { dir, p, upload, get } = setup();
  const v = p.addLegacy(p.create('NGC 7320'), { processed_on: '2025-01-01' });
  await upload(v, 'final.tif', 'tiff');
  await upload(v, '../../fora.jpg', 'jpg');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'NGC 7320', 'v1')).sort(), ['final.tif', 'fora.jpg'].sort());
  await assert.rejects(upload(v, 'final.tif', 'altre'), status(409));
  assert.equal(fs.readFileSync(path.join(dir, 'NGC 7320/v1/final.tif'), 'utf8'), 'tiff');
  await assert.rejects(upload(v, 'curt.jpg', 'abc', 10), status(400));
  await assert.rejects(upload(v, 'llarg.jpg', 'abcdef', 3), status(400));
  await assert.rejects(upload(v, 'x.exe', 'abc'), status(415));
  assert.equal(fs.readdirSync(path.join(dir, 'NGC 7320', 'v1')).length, 2, 'no .part files left');
  assert.equal(get('NGC 7320').versions[0].files.length, 2);
});

test('removing a version keeps its files in _eliminats', async () => {
  const { dir, p, upload, get } = setup();
  const v = p.addLegacy(p.create('M1'), { processed_on: '2025-01-01' });
  await upload(v, 'm1.jpg', 'jpg');
  const moved = p.removeVersion(v)!;
  assert.equal(fs.readFileSync(path.join(dir, moved, 'm1.jpg'), 'utf8'), 'jpg');
  assert.equal(get('M1').versions.length, 0);
});

test('without the folder mounted the statuses still work', async () => {
  const { dir, light, p, get, upload } = setup();
  fs.rmSync(dir, { recursive: true });
  light('M33', '2026-10-01');
  const v = p.start(get('M33').id);
  await assert.rejects(upload(v, 'a.jpg', 'a'), status(503));
  p.close(v, { processed_on: '2026-10-05' });
  assert.equal(get('M33').status, 'processat');
  assert.equal(fs.existsSync(dir), false);
});

test('Trevinca and other telescopes never share a project', async () => {
  assert.equal(originOf({ telescope: 'FRA 400' }), 'trevinca');
  assert.equal(originOf({ telescope: '', file_path: '00-ALZIR/2026-09-14/M 13/LIGHT/x.fits' }), 'trevinca');
  assert.equal(originOf({ telescope: 'T24', file_path: 'iTelescope/x.fits' }), 'altres');
  const { dir, light, p, upload } = setup();
  light('M31', '2026-10-01'); light('M31', '2022-10-01', 'LIGHT', 'T24'); light('M51', '2022-10-01', 'LIGHT', 'T24');
  const of = (o: string) => p.list().projects.filter(x => x.origin === o);
  assert.deepEqual(of('trevinca').map(x => [x.name, x.lights]), [['M31', 1]]);
  assert.deepEqual(of('altres').map(x => [x.name, x.lights]).sort(), [['M31', 1], ['M51', 1]]);
  assert.throws(() => p.merge(of('altres')[0].id, of('trevinca')[0].id), status(409));
  const v = p.start(of('altres').find(x => x.name === 'M31')!.id);
  assert.equal(of('altres').find(x => x.name === 'M31')!.versions[0].lights, 1);
  await upload(v, 'a.jpg', 'a');
  assert.ok(fs.existsSync(path.join(dir, 'iTelescope i altres', 'M31', 'v1', 'a.jpg')));
  assert.ok(fs.existsSync(path.join(dir, p.removeVersion(v)!, 'a.jpg')));
});

test('a database from the first version is upgraded with its versions', () => {
  const { dir, db, light, p } = setup();
  light('M51', '2022-10-01'); light('M31', '2022-10-01'); light('M33', '2026-10-01');
  for (const x of p.list().projects) p.addLegacy(x.id, { processed_on: '2026-11-01' });
  db.exec("ALTER TABLE projects DROP COLUMN origin; UPDATE fits_images SET telescope = 'T24' WHERE date_obs < '2023'");
  light('M31', '2026-10-01');
  const again = createProjects({ db, dir });
  const rows = again.list().projects.map(x => [x.origin, x.name, x.lights, x.versions.length].join(' ')).sort();
  assert.deepEqual(rows, ['altres M31 1 0', 'altres M51 1 1', 'trevinca M31 1 1', 'trevinca M33 1 1']);
  assert.equal(createProjects({ db, dir }).list().projects.length, 4);
});

test('a TIFF gets a JPEG preview that keeps its tones', async () => {
  const { dir, db, light } = setup();
  const p = createProjects({ db, dir, previewsDir: path.join(dir, 'prev') });
  light('M13', '2026-09-14');
  const v = p.start(p.list().projects[0].id);
  const put = (name: string, body: Buffer) => p.saveFile(v, name, body.length, Readable.from([body]));
  const w = 64, h = 48;

  // Minimal uncompressed RGB TIFF, every pixel at the given value.
  const tiff = (bits: 16 | 32, value: number) => {
    const px = Buffer.alloc(w * h * 3 * (bits / 8));
    for (let i = 0; i < w * h * 3; i++) bits === 16 ? px.writeUInt16LE(Math.round(value * 65535), i * 2) : px.writeFloatLE(value, i * 4);
    const tags: [number, number, number, number][] = [
      [256, 4, 1, w], [257, 4, 1, h], [258, 3, 3, 0], [259, 3, 1, 1], [262, 3, 1, 2], [273, 4, 1, 0],
      [277, 3, 1, 3], [278, 4, 1, h], [279, 4, 1, px.length], [339, 3, 3, 0]
    ];
    const end = 8 + 2 + tags.length * 12 + 4;
    const head = Buffer.alloc(end + 12);
    head.write('II'); head.writeUInt16LE(42, 2); head.writeUInt32LE(8, 4); head.writeUInt16LE(tags.length, 8);
    tags.forEach(([tag, type, count, val], i) => {
      const o = 10 + i * 12;
      head.writeUInt16LE(tag, o); head.writeUInt16LE(type, o + 2); head.writeUInt32LE(count, o + 4);
      head.writeUInt32LE(tag === 258 ? end : tag === 339 ? end + 6 : tag === 273 ? end + 12 : val, o + 8);
    });
    for (let i = 0; i < 3; i++) { head.writeUInt16LE(bits, end + i * 2); head.writeUInt16LE(bits === 32 ? 3 : 1, end + 6 + i * 2); }
    return Buffer.concat([head, px]);
  };
  const { default: sharp } = await import('sharp');
  for (const bits of [16, 32] as const) {
    const f = await put(`m13_${bits}.tif`, tiff(bits, 0.25));
    const [a, b] = await Promise.all([p.previewPath(f.id), p.previewPath(f.id)]);
    assert.equal(a, b);
    const { data, info } = await sharp(a).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [w, h]);
    assert.ok(Math.abs(data[0] - 64) <= 2, `${bits} bits: ${data[0]}`);
  }
  const bad = await put('trencat.tif', Buffer.from('no és un TIFF'));
  await assert.rejects(p.previewPath(bad.id), status(422));
  const xisf = await put('m13.xisf', Buffer.from('XISF0100'));
  assert.equal(fs.readFileSync(p.filePath(xisf.id).abs, 'utf8'), 'XISF0100');
  await assert.rejects(p.previewPath(xisf.id), status(422));
  await assert.rejects(put('m13.fits', Buffer.from('x')), status(415));
  const after = await put('bo.tif', tiff(16, 0.5));
  assert.ok(fs.existsSync(await p.previewPath(after.id)));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'prev')).filter(x => x.endsWith('.part')), []);
});
