/**
 * The address the caller used to reach TestPilot (Host header). Next reports
 * localhost in req.url when it listens on 127.0.0.1, and sign-in cookies are
 * per host, so redirects and links use this instead.
 */
export function requestOrigin(req: Request): string {
  const u = new URL(req.url);
  const host = req.headers.get("host");
  return host && /^[\w.\-\[\]:]+$/.test(host) ? `${u.protocol}//${host}` : u.origin;
}
