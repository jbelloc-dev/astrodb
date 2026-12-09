import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

/**
 * Optional HTTP Basic auth for the whole app (UI, API and thumbnails).
 *
 * Enabled only when ASTRODB_PASSWORD is set, so an existing deployment keeps
 * working until the variable is added. The browser shows its native login
 * prompt and then resends the credentials on every same-origin request, so the
 * frontend needs no changes.
 *
 *   ASTRODB_USER      (optional, default "astrodb")
 *   ASTRODB_PASSWORD  (required to enable auth)
 *
 * /api/health stays open so container health checks keep working.
 */

const OPEN_PATHS = new Set(['/api/health']);

function safeEqual(a: string, b: string): boolean {
  // Hash both sides so the comparison is constant-time regardless of length.
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function createBasicAuth(env: NodeJS.ProcessEnv = process.env) {
  const password = env.ASTRODB_PASSWORD || '';
  const user = env.ASTRODB_USER || 'astrodb';
  const enabled = password.length > 0;

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    if (!enabled || OPEN_PATHS.has(req.path)) return next();

    const header = req.headers.authorization || '';
    const [scheme, encoded] = header.split(' ');
    if (scheme === 'Basic' && encoded) {
      const decoded = Buffer.from(encoded, 'base64').toString('utf8');
      const sep = decoded.indexOf(':');
      if (sep >= 0) {
        const okUser = safeEqual(decoded.slice(0, sep), user);
        const okPass = safeEqual(decoded.slice(sep + 1), password);
        if (okUser && okPass) return next();
      }
    }

    res.setHeader('WWW-Authenticate', 'Basic realm="AstroDB", charset="UTF-8"');
    res.status(401).send('Cal autenticació');
  };

  return { enabled, user, middleware };
}
