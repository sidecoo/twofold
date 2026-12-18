import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import { makeDecider } from './guard-common.ts';
import type { Guard, GuardOptions } from './guard-common.ts';

/** Where a `net` connect call is going. Mirrors the argument forms of net.Socket.prototype.connect. */
function connectTarget(args: unknown[]): { host: string; port?: number } {
  let a0 = args[0];
  if (Array.isArray(a0)) a0 = a0[0]; // Node's normalised-arguments form
  if (a0 && typeof a0 === 'object') {
    const o = a0 as { host?: string; port?: number | string; path?: string };
    if (o.path) return { host: `ipc:${o.path}` };
    return { host: o.host ?? 'localhost', port: o.port === undefined ? undefined : Number(o.port) };
  }
  if (typeof a0 === 'number' || (typeof a0 === 'string' && /^\d+$/.test(a0))) {
    return { host: typeof args[1] === 'string' ? (args[1] as string) : 'localhost', port: Number(a0) };
  }
  return { host: `ipc:${String(a0)}` };
}

/**
 * Process-wide guard for the CLI. Wraps `globalThis.fetch`, `net.connect` / `net.createConnection` /
 * `net.Socket.prototype.connect` (every TCP connection, including undici's), `tls.connect`,
 * `dns.lookup` / `dns.promises.lookup` / `dns.resolve*`, and `dgram.createSocket`.
 * Anything that is not a tunnel host throws EgressRefused and is recorded.
 * Install it before the tunnel setup, call `seal()` once the tunnel is ready.
 */
export function installNodeGuard(o: GuardOptions = {}): Guard {
  const d = makeDecider(o);
  const restore: (() => void)[] = [];
  const patch = <T extends object, K extends keyof T>(obj: T, key: K, make: (orig: T[K]) => T[K]) => {
    const orig = obj[key];
    obj[key] = make(orig);
    restore.push(() => void (obj[key] = orig));
  };

  patch(globalThis, 'fetch', (orig) => (async (input: unknown, init?: unknown) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url);
    d.check('fetch', url.hostname, url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80, { protocol: url.protocol });
    return (orig as typeof fetch)(input as RequestInfo, init as RequestInit);
  }) as typeof fetch);

  const sockProto = net.Socket.prototype as unknown as { connect: (...a: unknown[]) => unknown };
  patch(sockProto, 'connect', (orig) => function (this: unknown, ...args: unknown[]) {
    const t = connectTarget(args);
    d.check('net.connect', t.host, t.port);
    return orig.apply(this, args);
  });
  for (const k of ['connect', 'createConnection'] as const) {
    patch(net as unknown as Record<string, (...a: unknown[]) => unknown>, k, (orig) => (...args: unknown[]) => {
      const t = connectTarget(args);
      d.check(`net.${k}`, t.host, t.port);
      return orig(...args);
    });
  }
  patch(tls as unknown as Record<string, (...a: unknown[]) => unknown>, 'connect', (orig) => (...args: unknown[]) => {
    const t = connectTarget(args);
    d.check('tls.connect', t.host, t.port);
    return orig(...args);
  });
  patch(dns as unknown as Record<string, (...a: unknown[]) => unknown>, 'lookup', (orig) => (host: unknown, ...rest: unknown[]) => {
    if (d.isSealed()) d.check('dns.lookup', String(host), undefined);
    return orig(host, ...rest);
  });
  for (const k of ['resolve', 'resolve4', 'resolve6', 'resolveTxt', 'resolveSrv', 'resolveAny'] as const) {
    if (typeof (dns as unknown as Record<string, unknown>)[k] === 'function') {
      patch(dns as unknown as Record<string, (...a: unknown[]) => unknown>, k, (orig) => (host: unknown, ...rest: unknown[]) => {
        if (d.isSealed()) d.check(`dns.${k}`, String(host), undefined);
        return orig(host, ...rest);
      });
    }
  }
  if (dns.promises) {
    patch(dns.promises as unknown as Record<string, (...a: unknown[]) => unknown>, 'lookup', (orig) => (host: unknown, ...rest: unknown[]) => {
      if (d.isSealed()) d.check('dns.promises.lookup', String(host), undefined);
      return orig(host, ...rest);
    });
    for (const k of ['resolve', 'resolve4', 'resolve6'] as const) {
      if (typeof (dns.promises as unknown as Record<string, unknown>)[k] === 'function') {
        patch(dns.promises as unknown as Record<string, (...a: unknown[]) => unknown>, k, (orig) => (host: unknown, ...rest: unknown[]) => {
          if (d.isSealed()) d.check(`dns.promises.${k}`, String(host), undefined);
          return orig(host, ...rest);
        });
      }
    }
  }
  patch(dgram as unknown as Record<string, (...a: unknown[]) => unknown>, 'createSocket', (orig) => (...args: unknown[]) => {
    d.check('dgram.createSocket', 'udp', 0);
    return orig(...args);
  });

  return {
    violations: d.violations,
    seal: d.seal,
    open: d.open,
    allowTunnelHost: d.allowTunnelHost,
    uninstall() {
      for (const r of restore.reverse()) r();
      restore.length = 0;
    },
  };
}
