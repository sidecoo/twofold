import type { RouteLogEntry, RouteLogSink } from './types.ts';

/** Collects entries in memory (tests, browser pages that hand the log to the report). */
export class MemoryRouteLog implements RouteLogSink {
  readonly entries: RouteLogEntry[] = [];
  write(entry: RouteLogEntry): void {
    this.entries.push(entry);
  }
}

/** Fan-out to several sinks. A failing sink never blocks a request. */
export function teeRouteLog(...sinks: RouteLogSink[]): RouteLogSink {
  return {
    write(entry) {
      for (const s of sinks) {
        try {
          s.write(entry);
        } catch {
          /* logging must not break transport */
        }
      }
    },
  };
}

const SECRETISH = /^(?:0x)?[0-9a-fA-F]{16,}$|^[A-Za-z0-9_-]{24,}$/; // keys, hashes, addresses, ids
const NUMERIC = /^\d+$/;

/**
 * The route class of a URL: the path with every identifier-like segment replaced by `:id`
 * and the query string dropped. Provider API keys in a path and per-user ids never reach the log.
 * Segments of 1–23 plain letters/hyphens stay (they name the route).
 */
export function pathClass(pathname: string): string {
  const segs = pathname.split('/').filter((s) => s.length > 0);
  if (segs.length === 0) return '/';
  const out = segs.map((s) => {
    let seg = s;
    try {
      seg = decodeURIComponent(s);
    } catch {
      /* keep raw */
    }
    if (NUMERIC.test(seg) && seg.length > 4) return ':id';
    if (SECRETISH.test(seg)) return ':id';
    if (seg.length > 40) return ':id';
    return seg.replace(/[^A-Za-z0-9._~-]/g, '_');
  });
  return '/' + out.join('/');
}

/** host and route class of a URL, nothing else (no port userinfo, no query, no fragment). */
export function describeUrl(url: string): { host: string; pathClass: string; protocol: string } {
  const u = new URL(url);
  return { host: u.hostname.toLowerCase(), pathClass: pathClass(u.pathname), protocol: u.protocol };
}
