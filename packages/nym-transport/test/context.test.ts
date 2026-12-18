import { afterEach, describe, expect, it } from 'vitest';
import { ContextBusy, EgressRefused, MemoryRouteLog, TunnelNotReady, TunnelSetupFailed, createDirectTestBackend, createEgressPolicy, createTunnelContext } from '../src/index.ts';
import type { NymTunnelContext } from '../src/index.ts';
import { FakeBackend, json } from './helpers.ts';

const opened: NymTunnelContext[] = [];
function make(role: 'deposit' | 'spend' | 'readonly' = 'deposit', backend = new FakeBackend(), policy = createEgressPolicy({ role, epochBlocks: 100n, extraHosts: ['asp.example.org'] })) {
  const routeLog = new MemoryRouteLog();
  const ctx = createTunnelContext({ role, routeLog, egress: policy, backend });
  opened.push(ctx);
  return { ctx, backend, routeLog };
}
afterEach(async () => {
  for (const c of opened.splice(0)) await c.close(false);
});

describe('fail closed', () => {
  it('refuses to send before ready()', async () => {
    const { ctx, backend } = make();
    await expect(ctx.fetch('https://api.ipify.org')).rejects.toBeInstanceOf(TunnelNotReady);
    expect(backend.calls).toHaveLength(0);
  });
  it('a failed setup stays failed: no request, no fallback', async () => {
    const { ctx, backend } = make();
    backend.failSetup = true;
    await expect(ctx.ready()).rejects.toBeInstanceOf(TunnelSetupFailed);
    await expect(ctx.fetch('https://api.ipify.org')).rejects.toBeInstanceOf(TunnelNotReady);
    expect(backend.calls).toHaveLength(0);
  });
  it('a closed context sends nothing', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    await ctx.close(false);
    await expect(ctx.fetch('https://api.ipify.org')).rejects.toBeInstanceOf(TunnelNotReady);
    await expect(ctx.ready()).rejects.toBeInstanceOf(TunnelNotReady);
    expect(backend.disconnected).toBe(1);
    expect(backend.calls).toHaveLength(0);
  });
  it('one live context per process', async () => {
    const a = make('deposit');
    const b = make('spend');
    await a.ctx.ready();
    await expect(b.ctx.ready()).rejects.toBeInstanceOf(ContextBusy);
    await a.ctx.close(true);
    await b.ctx.ready(); // after close the slot is free
  });
});

describe('setup options', () => {
  it('uses the day-1 handshake settings and a pinned DoH resolver by default', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    expect(backend.setups[0]).toMatchObject({ iprAttemptTimeoutMs: 30_000, iprMaxAttempts: 10, connectTimeoutMs: 300_000, dohEndpoints: ['https://9.9.9.9/dns-query'] });
  });
  it('random clientId per instance, overridable', () => {
    const a = make().ctx, b = make().ctx;
    expect(a.clientId).not.toBe(b.clientId);
    expect(a.clientId).toMatch(/^twofold-deposit-[0-9a-f]{24}$/);
    expect(createTunnelContext({ role: 'spend', clientId: 'fixed', routeLog: new MemoryRouteLog(), egress: createEgressPolicy(), backend: new FakeBackend() }).clientId).toBe('fixed');
  });
  it('tunnel ids differ', () => {
    expect(make().ctx.id).not.toBe(make().ctx.id);
  });
});

describe('fetch', () => {
  it('logs host and route class only, never the query or body', async () => {
    const { ctx, routeLog, backend } = make();
    backend.handler = () => json({ ok: true });
    await ctx.ready();
    await ctx.fetch('https://asp.example.org/items/12345678901/detail?who=0xabc', { method: 'POST', body: '{"secret":"note-field"}', headers: { 'content-type': 'application/json', cookie: 'a=b', authorization: 'Bearer x', 'x-user': 'me', referer: 'https://app' } });
    expect(routeLog.entries).toHaveLength(1);
    const e = routeLog.entries[0]!;
    expect(e).toMatchObject({ ctx: 'deposit', kind: 'http', method: 'POST', host: 'asp.example.org', pathClass: '/items/:id/detail', status: 200, tunnelId: ctx.id });
    expect(e.bytesOut).toBe(Buffer.byteLength('{"secret":"note-field"}'));
    expect(JSON.stringify(e)).not.toMatch(/0xabc|note-field|who=/);
  });
  it('sends a fixed header set: no cookie, referer, authorization or custom headers', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    await ctx.fetch('https://asp.example.org/x', { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json', Cookie: 'a=b', Authorization: 'x', 'X-Trace': '1', Referer: 'r', Origin: 'o' } });
    expect(backend.calls[0]!.init.headers).toEqual({ 'content-type': 'application/json' });
  });
  it('refuses a host off the list before anything is sent, and the refusal is not logged as traffic', async () => {
    const { ctx, backend, routeLog } = make();
    await ctx.ready();
    await expect(ctx.fetch('https://example.com/')).rejects.toBeInstanceOf(EgressRefused);
    expect(backend.calls).toHaveLength(0);
    expect(routeLog.entries).toHaveLength(0);
  });
  it('refuses plain http and non-http schemes', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    await expect(ctx.fetch('http://api.ipify.org/')).rejects.toBeInstanceOf(EgressRefused);
    await expect(ctx.fetch('file:///etc/passwd')).rejects.toThrow();
    expect(backend.calls).toHaveLength(0);
  });
  it('logs failed requests too (status absent)', async () => {
    const { ctx, backend, routeLog } = make();
    backend.handler = () => { throw new Error('timeout'); };
    await ctx.ready();
    await expect(ctx.fetch('https://api.ipify.org/')).rejects.toThrow('timeout');
    expect(routeLog.entries[0]!.status).toBeUndefined();
    expect(routeLog.entries[0]!.ms).toBeGreaterThanOrEqual(0);
  });
  it('exitIp echoes through the tunnel and is cached; assertExitDiffersFrom guards equal exits', async () => {
    const { ctx, backend } = make();
    backend.handler = () => json({ ip: '203.0.113.9' });
    await ctx.ready();
    expect(await ctx.exitIp()).toBe('203.0.113.9');
    await ctx.exitIp();
    expect(backend.calls).toHaveLength(1);
    await expect(ctx.assertExitDiffersFrom('203.0.113.9')).rejects.toBeInstanceOf(EgressRefused);
    expect(await ctx.assertExitDiffersFrom('198.51.100.1')).toBe('203.0.113.9');
  });
});

describe('httpClient', () => {
  it('GET retries once, POST never retries', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    let n = 0;
    backend.handler = () => { n++; if (n === 1) throw new Error('lost'); return json({ a: 1 }); };
    expect(await ctx.httpClient().get('https://asp.example.org/association-set/root')).toEqual({ a: 1 });
    expect(backend.calls).toHaveLength(2);
    backend.calls.length = 0; n = 0;
    await expect(ctx.httpClient().post('https://asp.example.org/x', {})).rejects.toThrow('lost');
    expect(backend.calls).toHaveLength(1);
  });
  it('maps non-2xx to HTTPResponseError without retrying and does not retry a refusal', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    backend.handler = () => new Response('nope', { status: 404, statusText: 'Not Found' });
    await expect(ctx.httpClient().get('https://asp.example.org/v1/missing')).rejects.toMatchObject({ status: 404 });
    expect(backend.calls).toHaveLength(1);
    await expect(ctx.httpClient().get('https://example.com/')).rejects.toBeInstanceOf(EgressRefused);
  });
  it('getBinary returns bytes', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    backend.handler = () => new Response(new Uint8Array([1, 2, 3]));
    expect(await ctx.httpClient().getBinary('https://asp.example.org/c.zkey')).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe('viemTransport', () => {
  const rpc = (ctx: NymTunnelContext, method: string, params: unknown[] = []) =>
    (ctx.viemTransport('https://bsc-testnet-rpc.publicnode.com')({} as never) as { request: (a: unknown) => Promise<unknown> }).request({ method, params });

  it('sends one JSON-RPC message per request, logs kind rpc with the method', async () => {
    const { ctx, backend, routeLog } = make();
    backend.handler = (_u, init) => json({ jsonrpc: '2.0', id: JSON.parse(String(init.body)).id, result: '0x61' });
    await ctx.ready();
    expect(await rpc(ctx, 'eth_chainId')).toBe('0x61');
    expect(routeLog.entries[0]).toMatchObject({ kind: 'rpc', rpcMethod: 'eth_chainId', host: 'bsc-testnet-rpc.publicnode.com' });
  });
  it('the egress rpc check runs before sending', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    await expect(rpc(ctx, 'eth_call', [{ to: '0x' + '11'.repeat(20), data: '0x49ce8997' + '00'.repeat(32) }, 'latest'])).rejects.toThrow(/egress refused/);
    await expect(rpc(ctx, 'eth_getBalance', ['0x' + '11'.repeat(20), 'latest'])).rejects.toThrow(/egress refused/);
    expect(backend.calls).toHaveLength(0);
  });
  it('refuses a JSON-RPC batch and a non-JSON body', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    const body = JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }]);
    await expect(ctx.rpcFetch('https://bsc-testnet-rpc.publicnode.com', { method: 'POST', body })).rejects.toBeInstanceOf(EgressRefused);
    await expect(ctx.rpcFetch('https://bsc-testnet-rpc.publicnode.com', { method: 'POST', body: 'x' })).rejects.toBeInstanceOf(EgressRefused);
    expect(backend.calls).toHaveLength(0);
  });
  it('retries a read once but never eth_sendRawTransaction', async () => {
    const { ctx, backend } = make();
    await ctx.ready();
    let n = 0;
    backend.handler = (_u, init) => { n++; if (n === 1) throw new Error('lost'); return json({ jsonrpc: '2.0', id: JSON.parse(String(init.body)).id, result: '0x1' }); };
    expect(await rpc(ctx, 'eth_blockNumber')).toBe('0x1');
    expect(backend.calls).toHaveLength(2);
    backend.calls.length = 0; n = 0;
    await expect(rpc(ctx, 'eth_sendRawTransaction', ['0x00'])).rejects.toThrow();
    expect(backend.calls).toHaveLength(1);
  });
});

describe('webSocket', () => {
  it('checks host, scheme and each frame; logs open and subscribe', async () => {
    const { ctx, routeLog } = make();
    await ctx.ready();
    expect(() => ctx.webSocket('ws://bsc-testnet-rpc.publicnode.com')).toThrow(EgressRefused);
    expect(() => ctx.webSocket('wss://example.com')).toThrow(EgressRefused);
    const ws = ctx.webSocket('wss://bsc-testnet-rpc.publicnode.com');
    await ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_subscribe', params: ['newHeads'] }));
    await expect(ws.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_subscribe', params: ['logs', {}] }))).rejects.toBeInstanceOf(EgressRefused);
    await expect(ws.send(new Uint8Array([1]))).rejects.toBeInstanceOf(EgressRefused);
    ws.dispatchEvent(new Event('open'));
    expect(routeLog.entries.map((e) => `${e.kind}:${e.method}:${e.rpcMethod ?? ''}`)).toEqual(['rpc:WS:eth_subscribe', 'ws:OPEN:']);
  });
});

describe('wipe', () => {
  it('close(true) deletes the IndexedDB stores created during the context, keeps older ones', async () => {
    // @ts-ignore -- no type declarations
    await import('fake-indexeddb/auto');
    const idb = (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB;
    const open = (n: string) => new Promise<void>((res) => { const r = idb.open(n, 1); r.onsuccess = () => { r.result.close(); res(); }; });
    await open('app-cache');
    const { ctx, backend } = make();
    backend.setup = async () => { await open('nym-' + ctx.clientId); };
    await ctx.ready();
    expect((await idb.databases()).map((d) => d.name).sort()).toEqual(['app-cache', 'nym-' + ctx.clientId].sort());
    await ctx.close(true);
    expect((await idb.databases()).map((d) => d.name)).toEqual(['app-cache']);
  });
});

describe('test-only direct backend and allowLoopbackHttp', () => {
  it('permits loopback http only when allowLoopbackHttp is opted in, and never non-loopback http', async () => {
    const calls: string[] = [];
    const backend = createDirectTestBackend({
      simulatedExitIp: '198.51.100.10',
      fetchFn: (async (url: string | URL | Request) => {
        calls.push(String(url));
        return json({ ok: true });
      }) as typeof fetch,
    });
    const policy = createEgressPolicy({ role: 'deposit', epochBlocks: 100n, extraHosts: ['127.0.0.1', 'api.ipify.org'] });
    const ctx = createTunnelContext({ role: 'deposit', routeLog: new MemoryRouteLog(), egress: policy, backend, allowLoopbackHttp: true });
    opened.push(ctx);
    await ctx.ready();
    expect(await ctx.exitIp()).toBe('198.51.100.10');
    const res = await ctx.fetch('http://127.0.0.1:8549/health');
    expect(res.status).toBe(200);
    expect(calls).toEqual(['http://127.0.0.1:8549/health']);
    await expect(ctx.fetch('http://api.ipify.org/')).rejects.toBeInstanceOf(EgressRefused);
  });

  it('refuses loopback http when allowLoopbackHttp is omitted', async () => {
    const policy = createEgressPolicy({ role: 'deposit', epochBlocks: 100n, extraHosts: ['127.0.0.1'] });
    const ctx = createTunnelContext({ role: 'deposit', routeLog: new MemoryRouteLog(), egress: policy, backend: new FakeBackend() });
    opened.push(ctx);
    await ctx.ready();
    await expect(ctx.fetch('http://127.0.0.1:8549/health')).rejects.toBeInstanceOf(EgressRefused);
  });
});
