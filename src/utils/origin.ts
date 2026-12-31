/** Where a frame comes from: the own telescope at Trevinca, or anything else. */
export type Origin = 'trevinca' | 'altres';

export const ORIGIN_LABEL: Record<Origin, string> = {
  trevinca: 'Trevinca',
  altres: 'iTelescope i altres'
};

/** Folder on the NAS where Alzir, the PC at Trevinca, leaves its captures. */
const ALZIR_DIR = /(^|[\\/])00-ALZIR([\\/]|$)/i;

/**
 * Trevinca is whatever was taken with the FRA400. Its frames are also known by
 * their folder, in case the telescope is missing from the FITS header.
 */
export function originOf(img: { telescope?: string | null; file_path?: string | null }): Origin {
  if (/FRA\W*_*400/i.test(img.telescope || '')) return 'trevinca';
  return ALZIR_DIR.test(img.file_path || '') ? 'trevinca' : 'altres';
}
