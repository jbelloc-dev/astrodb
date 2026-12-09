/**
 * The grid and the table show thumbnails a few hundred pixels wide, so ask
 * the server for its small (~400 px) copy instead of the ~1000 px one the
 * viewer uses. data: URLs (frames imported in this browser, demo data) are
 * returned unchanged.
 */
export function smallThumbUrl(url: string | undefined): string {
  if (!url) return '';
  const m = /^\/thumbnails\/([^/?#]+)$/.exec(url);
  return m ? `/thumbnails/sm/${m[1]}` : url;
}
