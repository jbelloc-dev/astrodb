/**
 * Small grid thumbnails ("/thumbnails/sm/<id>.jpg").
 *
 * The stored thumbnails are ~1000 px JPEGs (100-250 KB each) because the
 * viewer shows them large. The grid and the table only need a ~400 px
 * picture, so loading the big ones there made the first screen of photos
 * download several MB and decode dozens of large JPEGs before anything showed.
 *
 * A small copy is generated on first request from the stored JPEG and cached
 * on disk (THUMBS_DIR/sm). Decoding and encoding run in worker threads so a
 * burst of requests never blocks the API's event loop on the NAS.
 * Non-JPEG thumbnails (the SVG placeholders) are tiny already: they are
 * served as they are.
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { Worker } from 'worker_threads';
import type { Request, Response, NextFunction } from 'express';

export const SMALL_THUMB_MAX = 400;
const SMALL_THUMB_QUALITY = 78;

// Runs as an eval'd CommonJS worker: `require` resolves from process.cwd(),
// which is the app folder (/app in Docker, the repo in dev), so jpeg-js is found
// without shipping a separate worker file next to the esbuild bundle.
const WORKER_SOURCE = `
const { parentPort } = require('worker_threads');
const fs = require('fs');
const jpeg = require('jpeg-js');
parentPort.on('message', ({ id, src, dst, max, quality }) => {
  try {
    const img = jpeg.decode(fs.readFileSync(src), { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 512 });
    const scale = Math.min(1, max / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    let out = img.data;
    if (scale < 1) {
      // Box filter: average every source pixel that falls into each target pixel.
      out = new Uint8Array(w * h * 4);
      const sx = img.width / w, sy = img.height / h;
      for (let y = 0; y < h; y++) {
        const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
        for (let x = 0; x < w; x++) {
          const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
          let r = 0, g = 0, b = 0, n = 0;
          for (let yy = y0; yy < y1; yy++) {
            let o = (yy * img.width + x0) * 4;
            for (let xx = x0; xx < x1; xx++, o += 4) { r += img.data[o]; g += img.data[o + 1]; b += img.data[o + 2]; n++; }
          }
          const p = (y * w + x) * 4;
          out[p] = r / n; out[p + 1] = g / n; out[p + 2] = b / n; out[p + 3] = 255;
        }
      }
    }
    const enc = jpeg.encode({ data: out, width: w, height: h }, quality);
    const tmp = dst + '.' + process.pid + '.' + id + '.tmp';
    fs.writeFileSync(tmp, enc.data);
    fs.renameSync(tmp, dst);
    parentPort.postMessage({ id, ok: true });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: String(err && err.message || err) });
  }
});
`;

type Job = { id: number; src: string; dst: string; resolve: () => void; reject: (e: Error) => void };

export function createSmallThumbs(thumbsDir: string) {
  const smallDir = path.join(thumbsDir, 'sm');
  fs.mkdirSync(smallDir, { recursive: true });

  const poolSize = Math.max(1, Math.min(3, os.cpus().length - 1));
  const workers: { worker: Worker; busy: Job | null }[] = [];
  const queue: Job[] = [];
  const inflight = new Map<string, Promise<void>>();
  let nextId = 1;

  function spawn() {
    const slot = { worker: new Worker(WORKER_SOURCE, { eval: true }), busy: null as Job | null };
    slot.worker.on('message', (msg: { id: number; ok: boolean; error?: string }) => {
      const job = slot.busy;
      slot.busy = null;
      if (job && job.id === msg.id) {
        if (msg.ok) job.resolve();
        else job.reject(new Error(msg.error || 'thumbnail error'));
      }
      pump();
    });
    slot.worker.on('error', (err) => {
      slot.busy?.reject(err as Error);
      slot.busy = null;
      workers.splice(workers.indexOf(slot), 1);
      pump();
    });
    slot.worker.unref();
    workers.push(slot);
    return slot;
  }

  function pump() {
    while (queue.length > 0) {
      let slot = workers.find(w => !w.busy);
      if (!slot && workers.length < poolSize) slot = spawn();
      if (!slot) return;
      const job = queue.shift()!;
      slot.busy = job;
      slot.worker.postMessage({ id: job.id, src: job.src, dst: job.dst, max: SMALL_THUMB_MAX, quality: SMALL_THUMB_QUALITY });
    }
  }

  function generate(src: string, dst: string): Promise<void> {
    const existing = inflight.get(dst);
    if (existing) return existing;
    const p = new Promise<void>((resolve, reject) => {
      queue.push({ id: nextId++, src, dst, resolve, reject });
      pump();
    }).finally(() => inflight.delete(dst));
    inflight.set(dst, p);
    return p;
  }

  function isFresh(src: string, dst: string): boolean {
    try {
      return fs.statSync(dst).mtimeMs >= fs.statSync(src).mtimeMs;
    } catch {
      return false;
    }
  }

  const sendOpts = { maxAge: '30d', immutable: true };

  /** Express handler for GET /thumbnails/sm/:file */
  async function middleware(req: Request, res: Response, next: NextFunction) {
    const file = path.basename(String(req.params.file || ''));
    const src = path.join(thumbsDir, file);
    if (!file || file.startsWith('.') || !fs.existsSync(src)) return next();

    if (!/\.jpe?g$/i.test(file)) return res.sendFile(src, sendOpts);

    const dst = path.join(smallDir, file);
    try {
      if (!isFresh(src, dst)) await generate(src, dst);
      res.sendFile(dst, sendOpts);
    } catch (err) {
      console.warn(`Miniatura petita no generada per ${file}:`, (err as Error).message);
      res.sendFile(src, sendOpts);
    }
  }

  /** Drop the cached small copy when its source thumbnail is deleted. */
  function remove(fileName: string) {
    try { fs.unlinkSync(path.join(smallDir, path.basename(fileName))); } catch { /* not cached */ }
  }

  return { middleware, remove, smallDir };
}
