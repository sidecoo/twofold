import { describe, expect, it } from 'vitest';
import { MemoryRouteLog, describeUrl, pathClass, teeRouteLog } from '../src/index.ts';

describe('pathClass', () => {
  it('keeps route names, drops ids, keys and the query', () => {
    expect(pathClass('/')).toBe('/');
    expect(pathClass('/v1/details/evm/56')).toBe('/v1/details/evm/56');
    expect(pathClass('/association-set/root')).toBe('/association-set/root');
    expect(pathClass('/56/public/note-events')).toBe('/56/public/note-events');
  });
  it('replaces identifier-like segments', () => {
    expect(pathClass('/labels/123456789012/status')).toBe('/labels/:id/status');
    expect(pathClass('/v2/' + 'a'.repeat(32))).toBe('/v2/:id');
    expect(pathClass('/tx/0x' + 'ab'.repeat(32))).toBe('/tx/:id');
    expect(pathClass('/acct/0x' + '11'.repeat(20))).toBe('/acct/:id');
    expect(pathClass('/' + 'x'.repeat(50))).toBe('/:id');
  });
});

describe('describeUrl', () => {
  it('returns host and route class only', () => {
    const d = describeUrl('https://User:pw@Api.Example.com:8443/labels/99999999/status?addr=0xabc#frag');
    expect(d).toEqual({ host: 'api.example.com', pathClass: '/labels/:id/status', protocol: 'https:' });
    expect(JSON.stringify(d)).not.toMatch(/abc|User|pw|8443|frag/);
  });
});

describe('sinks', () => {
  it('tee survives a failing sink', () => {
    const mem = new MemoryRouteLog();
    const tee = teeRouteLog({ write() { throw new Error('disk full'); } }, mem);
    tee.write({ t: 'x', ctx: 'deposit', tunnelId: 't', kind: 'http', host: 'h', pathClass: '/' });
    expect(mem.entries).toHaveLength(1);
  });
});
