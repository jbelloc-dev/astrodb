import { objectKey } from './objectKey';
import { originOf } from './origin';
import { FitsMetadata, FitsFilterState } from '../types/fits';

/**
 * Catalogue filtering and sorting, kept out of App.tsx so it can be tested.
 *
 * Rules shared by every numeric range (exposure, temperature, angle):
 *  - a range left at its default does not filter at all, so frames whose
 *    value falls outside the default bounds (a 2 h exposure, an uncooled
 *    camera at 38 °C) or that have no value are never hidden by accident;
 *  - once a range is changed, frames without that value are hidden: before,
 *    they slipped through any range, so e.g. 60-70° still listed every dark,
 *    flat and bias (they have no rotation angle);
 *  - values may arrive as numbers, numeric strings, null or ''.
 */
export const DEFAULT_FILTERS: FitsFilterState = {
  search: '',
  image_type: 'ALL',
  filter_name: 'ALL',
  object_name: 'ALL',
  origin: 'ALL',
  min_exposure: 0,
  max_exposure: 3600,
  min_temp: -30,
  max_temp: 35,
  min_angle: 0,
  max_angle: 360,
  date_from: '',
  date_to: '',
  sortBy: 'date_obs',
  sortOrder: 'desc'
};

export function toNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Case- and space-insensitive key for names (objects, optical filters, types). */
export function normName(v: unknown): string {
  return String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
}

function inRange(value: number | null, min: number, max: number, active: boolean): boolean {
  if (!active) return true;
  if (value === null) return false;
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return value >= lo && value <= hi;
}

/** Angle range in [0, 360); a minimum above the maximum wraps through 0° (350-10). */
function angleInRange(value: number | null, min: number, max: number, active: boolean): boolean {
  if (!active) return true;
  if (value === null) return false;
  const a = ((value % 360) + 360) % 360;
  if (min <= max) return a >= min && a <= max;
  return a >= min || a <= max;
}

/** Capture date as a Date, or null when the frame has none (or it is unreadable). */
export function obsDate(v: unknown): Date | null {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const d = new Date(String(v));
  return Number.isFinite(d.getTime()) ? d : null;
}

/** "YYYY-MM-DD" from DATE-OBS, also accepting "YYYY/MM/DD" or "YYYY.MM.DD". */
function obsDay(date: unknown): string {
  const m = /^(\d{4})[-/.](\d{2})[-/.](\d{2})/.exec(String(date ?? '').trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : '';
}

export function filterAndSortImages(images: FitsMetadata[], f: FitsFilterState): FitsMetadata[] {
  const d = DEFAULT_FILTERS;
  const term = f.search.trim().toLowerCase();
  const type = f.image_type === 'ALL' ? '' : normName(f.image_type);
  const optic = f.filter_name === 'ALL' ? '' : normName(f.filter_name);
  const object = f.object_name === 'ALL' ? '' : objectKey(f.object_name);
  const expActive = f.min_exposure !== d.min_exposure || f.max_exposure !== d.max_exposure;
  const tempActive = f.min_temp !== d.min_temp || f.max_temp !== d.max_temp;
  const angleActive = f.min_angle !== d.min_angle || f.max_angle !== d.max_angle;
  // Swapped dates are read as the range the user meant.
  const [from, to] = f.date_from && f.date_to && f.date_from > f.date_to
    ? [f.date_to, f.date_from]
    : [f.date_from, f.date_to];

  const out = images.filter(img => {
    if (term) {
      const hay = [img.object_name, img.file_name, img.file_path, img.filter_name, img.telescope, img.camera, img.custom_tags, img.notes]
        .map(v => String(v ?? '').toLowerCase());
      if (!hay.some(h => h.includes(term))) return false;
    }
    if (type && normName(img.image_type) !== type) return false;
    if (optic && normName(img.filter_name) !== optic) return false;
    if (f.origin !== 'ALL' && originOf(img) !== f.origin) return false;
    if (object && objectKey(img.object_name) !== object) return false;
    if (!inRange(toNumber(img.exposure_time), f.min_exposure, f.max_exposure, expActive)) return false;
    if (!inRange(toNumber(img.sensor_temp), f.min_temp, f.max_temp, tempActive)) return false;
    if (!angleInRange(toNumber(img.rotation_angle), f.min_angle, f.max_angle, angleActive)) return false;
    if (from || to) {
      const day = obsDay(img.date_obs);
      if (!day) return false;
      if (from && day < from) return false;
      if (to && day > to) return false;
    }
    return true;
  });

  const numeric = f.sortBy === 'exposure_time' || f.sortBy === 'sensor_temp' || f.sortBy === 'rotation_angle';
  const dir = f.sortOrder === 'asc' ? 1 : -1;
  const key = (img: FitsMetadata): number | string | null => {
    const v = img[f.sortBy];
    if (numeric) return toNumber(v);
    if (f.sortBy === 'date_obs') {
      const t = Date.parse(String(v ?? ''));
      return Number.isFinite(t) ? t : null;
    }
    const s = String(v ?? '').trim();
    return s === '' ? null : s;
  };
  const keyed = out.map(img => ({ img, k: key(img) }));
  keyed.sort((a, b) => {
    // Frames without the value always go last, whatever the order.
    if (a.k === null || b.k === null) return a.k === b.k ? 0 : a.k === null ? 1 : -1;
    if (typeof a.k === 'number' && typeof b.k === 'number') return (a.k - b.k) * dir;
    return String(a.k).localeCompare(String(b.k), undefined, { numeric: true, sensitivity: 'base' }) * dir;
  });
  return keyed.map(x => x.img);
}

/** Dropdown values: one entry per name, ignoring case and stray spaces. */
export function distinctNames(images: FitsMetadata[], field: 'object_name' | 'filter_name', exclude: string[] = []): string[] {
  const byKey = new Map<string, string>();
  // Objects are grouped as in Projects: "M 33" and "M33" are the same one.
  const toKey = field === 'object_name' ? objectKey : normName;
  const skip = new Set(exclude.map(toKey));
  for (const img of images) {
    const raw = String(img[field] ?? '').trim();
    if (!raw) continue;
    const k = toKey(raw);
    if (skip.has(k) || byKey.has(k)) continue;
    byKey.set(k, raw);
  }
  return Array.from(byKey.values()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

/** Frames per capture day ("YYYY-MM-DD", same day the date filter uses). */
export function countCaptureDays(images: FitsMetadata[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const img of images) {
    const day = obsDay(img.date_obs);
    if (day) out.set(day, (out.get(day) || 0) + 1);
  }
  return out;
}
