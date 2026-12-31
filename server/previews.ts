/**
 * JPEG previews of the final TIFFs: browsers cannot show a TIFF.
 *
 * Made on first request and kept in the app's data folder, never next to the
 * originals. They are named after the SHA-256 of the TIFF, so a preview can
 * never belong to another file and is safe to delete: it is made again.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

export const PREVIEW_MAX = 2560;
const JPEG = { quality: 88, chromaSubsampling: '4:4:4' } as const;

async function render(src: string, dst: string) {
  // Loaded here so that a problem with the native library costs the previews, not the app.
  const { default: sharp } = await import('sharp');
  sharp.cache(false);
  // The default limit (268 MP) is too low for a drizzled mosaic.
  const input = () => sharp(src, { limitInputPixels: 1_500_000_000 });
  const size = { width: PREVIEW_MAX, height: PREVIEW_MAX, fit: 'inside', withoutEnlargement: true } as const;
  const meta = await input().metadata();

  if (meta.depth !== 'float') {
    // An embedded colour profile is converted to sRGB.
    await input().resize(size).flatten({ background: '#000' }).jpeg(JPEG).toFile(dst);
    return;
  }
  // PixInsight's 32-bit float TIFFs hold display values from 0 to 1. The library
  // takes them for linear light and would brighten them, so they are scaled here.
  const { data, info } = await input().resize(size)
    .toColourspace((meta.channels || 1) >= 3 ? 'scrgb' : 'b-w').raw({ depth: 'float' }).toBuffer({ resolveWithObject: true });
  const values = new Float32Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  const out = Buffer.alloc(values.length);
  for (let i = 0; i < values.length; i++) out[i] = Math.round(Math.min(1, Math.max(0, values[i] || 0)) * 255);
  await sharp(out, { raw: { width: info.width, height: info.height, channels: info.channels as 1 | 2 | 3 | 4 } })
    .flatten({ background: '#000' }).jpeg(JPEG).toFile(dst);
}

export function createPreviews(dir: string) {
  const inflight = new Map<string, Promise<string>>();
  let last: Promise<unknown> = Promise.resolve();

  /** Path of the preview of a file, making it if needed. */
  function get(src: string, sha256: string): Promise<string> {
    const dst = path.join(dir, `${sha256}.jpg`);
    if (fs.existsSync(dst)) return Promise.resolve(dst);
    const pending = inflight.get(sha256);
    if (pending) return pending;
    const job = last.then(async () => {
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${dst}.${crypto.randomBytes(6).toString('hex')}.part`;
      try {
        await render(src, tmp);
        fs.renameSync(tmp, dst);
        return dst;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    }).finally(() => inflight.delete(sha256));
    // One at a time: a TIFF takes a lot of memory and the NAS has little.
    last = job.catch(() => {});
    inflight.set(sha256, job);
    return job;
  }

  return { get };
}
