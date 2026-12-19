import { makeDecider } from './guard-common.ts';
import type { Guard, GuardOptions } from './guard-common.ts';

export interface BrowserGuardOptions extends GuardOptions {
  /** The global to guard. Default `globalThis`; tests pass a fake. */
  target?: Record<string, any>;
  /** Allow requests to the page's own origin (installer only; leave off once the service worker serves the shell). */
  allowSameOrigin?: boolean;
  /** Allow same-origin dedicated Workers (e.g. local Groth16 Web Worker prover). */
  allowSameOriginWorker?: boolean;
}

/**
 * Leak guard for the page's main thread: `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`,
 * `navigator.sendBeacon`. Requests the browser makes itself (images, CSS, navigation) and anything in
 * workers are not visible here; the CSP `connect-src` and the NetLog cover those (routing design §4).
 */
export function installBrowserGuard(o: BrowserGuardOptions = {}): Guard {
  const g = (o.target ?? globalThis) as Record<string, any>;
  const d = makeDecider(o);
  const restore: (() => void)[] = [];
  const origin = (g.location?.origin as string | undefined) ?? '';

  const check = (layer: string, raw: unknown) => {
    const href = typeof raw === 'string' ? raw : raw instanceof URL ? raw.href : (raw as { url?: string })?.url ?? String(raw);
    let u: URL;
    try {
      u = new URL(href, g.location?.href ?? 'about:blank');
    } catch {
      d.check(layer, String(href));
      return;
    }
    if (u.protocol === 'blob:' || u.protocol === 'data:') return;
    if (o.allowSameOrigin && origin && u.origin === origin) return;
    d.check(layer, u.hostname, u.port ? Number(u.port) : u.protocol === 'https:' || u.protocol === 'wss:' ? 443 : 80, { protocol: u.protocol });
  };
  const patch = (obj: Record<string, any> | undefined, key: string, make: (orig: any) => any) => {
    if (!obj || typeof obj[key] === 'undefined') return;
    const orig = obj[key];
    obj[key] = make(orig);
    restore.push(() => void (obj[key] = orig));
  };

  patch(g, 'fetch', (orig) => async function (this: unknown, input: unknown, init?: unknown) {
    check('fetch', input); // rejects, like a failed fetch
    return orig.call(this, input, init);
  });
  patch(g.XMLHttpRequest?.prototype, 'open', (orig) => function (this: unknown, method: string, url: unknown, ...rest: unknown[]) {
    check('XMLHttpRequest', url);
    return orig.call(this, method, url, ...rest);
  });
  for (const name of ['WebSocket', 'EventSource']) {
    patch(g, name, (Orig) => new Proxy(Orig, { construct(target, args, nt) { check(name, args[0]); return Reflect.construct(target, args, nt); } }));
  }
  patch(g.navigator, 'sendBeacon', (orig) => function (this: unknown, url: unknown, data?: unknown) {
    check('sendBeacon', url);
    return orig.call(this, url, data);
  });

  return { violations: d.violations, seal: d.seal, open: d.open, allowTunnelHost: d.allowTunnelHost, uninstall: () => { for (const r of restore.reverse()) r(); restore.length = 0; } };
}
