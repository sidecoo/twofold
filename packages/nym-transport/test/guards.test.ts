import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { EgressRefused, installBrowserGuard, installNodeGuard } from '../src/index.ts';
import type { Guard } from '../src/index.ts';

let g: Guard | undefined;
afterEach(() => { g?.uninstall(); g = undefined; });

describe('node guard', () => {
  it('blocks fetch to a non-tunnel host and records it', async () => {
    g = installNodeGuard();
    await expect(fetch('https://example.invalid/x')).rejects.toBeInstanceOf(EgressRefused);
    expect(g.violations).toHaveLength(1);
    expect(g.violations[0]).toMatchObject({ layer: 'fetch', target: 'example.invalid:443' });
  });
  it('blocks every net.connect form', () => {
    g = installNodeGuard();
    expect(() => net.connect(80, 'example.invalid')).toThrow(EgressRefused);
    expect(() => net.connect({ host: 'example.invalid', port: 80 })).toThrow(EgressRefused);
    expect(() => net.createConnection({ port: 80, host: '203.0.113.5' })).toThrow(EgressRefused);
    expect(() => new net.Socket().connect(443, 'example.invalid')).toThrow(EgressRefused);
    expect(() => new net.Socket().connect({ path: '/tmp/x.sock' })).toThrow(EgressRefused);
    expect(g.violations.length).toBe(5);
  });
  it('blocks tls.connect and dns.lookup', async () => {
    const tls = (await import('node:tls')).default;
    const dns = (await import('node:dns')).default;
    g = installNodeGuard({ tunnelHosts: ['gw.example.invalid'] });
    expect(() => tls.connect({ host: 'example.invalid', port: 443 })).toThrow(EgressRefused);
    dns.lookup('localhost', () => {}); // setup phase: names resolve
    g.seal();
    expect(() => dns.lookup('example.invalid', () => {})).toThrow(EgressRefused);
    dns.lookup('gw.example.invalid', () => {}); // known tunnel host
  });
  it('loopback is blocked unless allowed', async () => {
    const srv = net.createServer((s) => s.end('hi'));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const port = (srv.address() as net.AddressInfo).port;
    g = installNodeGuard();
    expect(() => net.connect(port, '127.0.0.1')).toThrow(EgressRefused);
    g.uninstall();
    g = installNodeGuard({ allowLoopback: true });
    const data = await new Promise<string>((res, rej) => { const c = net.connect(port, '127.0.0.1'); c.on('data', (d) => res(String(d))); c.on('error', rej); });
    expect(data).toBe('hi');
    srv.close();
  });
  it('setup hosts are open until seal(); tunnel ports stay open', () => {
    g = installNodeGuard({ setupHosts: ['validator.nymtech.net'], tunnelHosts: ['gateway.example.invalid'] });
    const try_ = (host: string, port: number) => { try { net.connect(port, host).on('error', () => {}).destroy(); return 'ok'; } catch (e) { return e instanceof EgressRefused ? 'refused' : 'other'; } };
    expect(try_('validator.nymtech.net', 443)).toBe('ok');
    expect(try_('example.invalid', 443)).toBe('refused');
    g.seal();
    expect(try_('validator.nymtech.net', 443)).toBe('refused');
    expect(try_('gateway.example.invalid', 9001)).toBe('ok');
    g.open();
    expect(try_('validator.nymtech.net', 443)).toBe('ok');
  });
  it('uninstall restores the originals', () => {
    const before = [globalThis.fetch, net.connect, net.Socket.prototype.connect];
    g = installNodeGuard();
    expect(globalThis.fetch).not.toBe(before[0]);
    g.uninstall();
    expect([globalThis.fetch, net.connect, net.Socket.prototype.connect]).toEqual(before);
  });
});

describe('browser guard (fake globals)', () => {
  function fake() {
    const calls: string[] = [];
    class WS { constructor(url: string) { calls.push('ws ' + url); } }
    class XHR { open(_m: string, url: string) { calls.push('xhr ' + url); } }
    const target: Record<string, any> = {
      location: { origin: 'https://app.example.org', href: 'https://app.example.org/' },
      fetch: async (u: string) => { calls.push('fetch ' + u); return new Response('x'); },
      WebSocket: WS, EventSource: class { constructor(u: string) { calls.push('es ' + u); } },
      XMLHttpRequest: XHR,
      navigator: { sendBeacon: (u: string) => { calls.push('beacon ' + u); return true; } },
    };
    return { target, calls };
  }
  it('blocks fetch, XHR, WebSocket, EventSource and sendBeacon to other hosts', async () => {
    const { target, calls } = fake();
    g = installBrowserGuard({ target });
    await expect(target.fetch('https://tracker.example.com/p')).rejects.toBeInstanceOf(EgressRefused);
    expect(() => new target.XMLHttpRequest().open('GET', 'https://tracker.example.com')).toThrow(EgressRefused);
    expect(() => new target.WebSocket('wss://tracker.example.com')).toThrow(EgressRefused);
    expect(() => new target.EventSource('https://tracker.example.com')).toThrow(EgressRefused);
    expect(() => target.navigator.sendBeacon('https://tracker.example.com')).toThrow(EgressRefused);
    await expect(target.fetch('/relative')).rejects.toBeInstanceOf(EgressRefused);
    expect(g.violations.map((v) => v.layer)).toEqual(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'fetch']);
    expect(calls).toEqual([]);
  });
  it('same origin only when allowed; blob and data always', async () => {
    const { target, calls } = fake();
    g = installBrowserGuard({ target, allowSameOrigin: true });
    await target.fetch('https://app.example.org/shell.js');
    await target.fetch('/circuits/a.zkey');
    await target.fetch('blob:https://app.example.org/1234');
    await target.fetch('data:text/plain,hi');
    expect(calls).toHaveLength(4);
    g.uninstall();
    const second = fake();
    g = installBrowserGuard({ target: second.target });
    await expect(second.target.fetch('https://app.example.org/shell.js')).rejects.toBeInstanceOf(EgressRefused);
  });
  it('uninstall restores', () => {
    const { target } = fake();
    const orig = target.fetch;
    g = installBrowserGuard({ target });
    g.uninstall();
    expect(target.fetch).toBe(orig);
  });
});
