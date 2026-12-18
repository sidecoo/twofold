import { describe, expect, it } from 'vitest';
import { createEgressPolicy, EgressRefused } from '../src/index.ts';

const E = 100n;
const pool = '0x' + '11'.repeat(20);
const word = '00'.repeat(31) + '07';
const strict = () => createEgressPolicy({ mode: 'strict', epochBlocks: E });

describe('checkHttp', () => {
  const p = createEgressPolicy({ extraHosts: ['asp.example.org', '*.relay.example.org'], denyHosts: ['evil.relay.example.org'] });
  it('allows manifest and extra hosts', () => {
    p.checkHttp('api.ipify.org', '/');
    p.checkHttp('bsc-testnet-rpc.publicnode.com', '/');
    p.checkHttp('asp.example.org', '/rules');
    p.checkHttp('a.relay.example.org', '/');
  });
  it('refuses unlisted hosts and wildcard apex', () => {
    expect(() => p.checkHttp('example.com', '/')).toThrow(EgressRefused);
    expect(() => p.checkHttp('relay.example.org', '/')).toThrow(EgressRefused);
    expect(() => p.checkHttp('api.ipify.org.evil.com', '/')).toThrow(EgressRefused);
  });
  it('deny wins over allow', () => {
    expect(() => p.checkHttp('evil.relay.example.org', '/')).toThrow(/deny list/);
  });
});

describe('checkRpc eth_call (strict)', () => {
  const call = (data: string) => ({ to: pool, data });
  it('refuses the four user-specific reads', () => {
    for (const sel of ['0x49ce8997', '0x811608fd', '0x696f0061', '0x03bb850a'])
      expect(() => strict().checkRpc('eth_call', [call(sel + word), 'latest'])).toThrow(/user-specific/);
  });
  it('refuses a deny selector even with no arguments and even when the manifest lists it', () => {
    expect(() => strict().checkRpc('eth_call', [call('0x49ce8997')])).toThrow(EgressRefused);
    const manifest = { hosts: [], rpcCalls: [{ selector: '0x49ce8997' }], denyCalls: [] };
    expect(() => createEgressPolicy({ manifest }).checkRpc('eth_call', [call('0x49ce8997' + word)])).toThrow(EgressRefused);
  });
  it('allows argument-free getters and manifest selectors', () => {
    strict().checkRpc('eth_call', [call('0xdeadbeef'), 'latest']);
    strict().checkRpc('eth_call', [call('0xa6232a93' + word), 'latest']); // isKnownRoot
  });
  it('refuses an unknown selector that takes an argument', () => {
    expect(() => strict().checkRpc('eth_call', [call('0xdeadbeef' + word)])).toThrow(/not in the manifest/);
  });
  it('refuses malformed call data', () => {
    expect(() => strict().checkRpc('eth_call', [{ to: pool }])).toThrow(EgressRefused);
    expect(() => strict().checkRpc('eth_call', [call('0xzz')])).toThrow(EgressRefused);
  });
  it('accepts `input` as well as `data`', () => {
    expect(() => strict().checkRpc('eth_call', [{ to: pool, input: '0x49ce8997' + word }])).toThrow(EgressRefused);
  });
});

describe('checkRpc eth_getLogs (strict)', () => {
  const f = (o: object) => [{ address: pool, topics: ['0x' + 'aa'.repeat(32)], fromBlock: '0x' + (3n * E).toString(16), toBlock: '0x' + (4n * E - 1n).toString(16), ...o }];
  it('allows an aligned range with address and topic0', () => strict().checkRpc('eth_getLogs', f({})));
  it('allows toBlock as a tag', () => strict().checkRpc('eth_getLogs', f({ toBlock: 'latest' })));
  it('refuses without address', () => expect(() => strict().checkRpc('eth_getLogs', f({ address: undefined }))).toThrow(/address/));
  it('refuses topics beyond topic0', () => {
    expect(() => strict().checkRpc('eth_getLogs', f({ topics: ['0x' + 'aa'.repeat(32), '0x' + word.padStart(64, '0')] }))).toThrow(/topic/);
    strict().checkRpc('eth_getLogs', f({ topics: ['0x' + 'aa'.repeat(32), null] }));
  });
  it('refuses misaligned ranges', () => {
    expect(() => strict().checkRpc('eth_getLogs', f({ fromBlock: '0x' + (3n * E + 1n).toString(16) }))).toThrow(/fromBlock/);
    expect(() => strict().checkRpc('eth_getLogs', f({ toBlock: '0x' + (4n * E).toString(16) }))).toThrow(/toBlock/);
    expect(() => strict().checkRpc('eth_getLogs', f({ fromBlock: 'latest' }))).toThrow(/fromBlock/);
  });
  it('refuses blockHash and a missing epoch', () => {
    expect(() => strict().checkRpc('eth_getLogs', f({ blockHash: '0x' + '00'.repeat(32) }))).toThrow(/blockHash/);
    expect(() => createEgressPolicy({}).checkRpc('eth_getLogs', f({}))).toThrow(/epoch/);
  });
});

describe('checkRpc methods', () => {
  it('allows global reads, refuses address reads in strict mode', () => {
    for (const m of ['eth_chainId', 'eth_blockNumber', 'eth_gasPrice', 'eth_feeHistory']) strict().checkRpc(m, []);
    strict().checkRpc('eth_getBlockByNumber', ['0x10', false]);
    for (const m of ['eth_getBalance', 'eth_getStorageAt', 'eth_getCode', 'debug_traceCall'])
      expect(() => strict().checkRpc(m, [pool, 'latest'])).toThrow(/allow list/);
  });
  it('subscriptions: newHeads only', () => {
    strict().checkRpc('eth_subscribe', ['newHeads']);
    expect(() => strict().checkRpc('eth_subscribe', ['logs', { address: pool }])).toThrow(EgressRefused);
  });
  it('a spend context never broadcasts or probes from its own address', () => {
    const spend = createEgressPolicy({ role: 'spend', epochBlocks: E });
    for (const m of ['eth_sendRawTransaction', 'eth_getTransactionCount', 'eth_estimateGas', 'eth_fillTransaction']) expect(() => spend.checkRpc(m, ['0x00'])).toThrow(EgressRefused);
    spend.checkRpc('eth_getTransactionReceipt', ['0x' + '00'.repeat(32)]);
    createEgressPolicy({ role: 'deposit' }).checkRpc('eth_sendRawTransaction', ['0x00']);
    createEgressPolicy({ role: 'deposit' }).checkRpc('eth_fillTransaction', [{}]);
  });
  it('dapp mode allows address reads but never key methods and still denies the pool reads', () => {
    const d = createEgressPolicy({ mode: 'dapp' });
    d.checkRpc('eth_getBalance', [pool, 'latest']);
    d.checkRpc('eth_getLogs', [{ fromBlock: '0x1', toBlock: '0x2' }]);
    expect(() => d.checkRpc('personal_sign', ['0x', pool])).toThrow(EgressRefused);
    expect(() => d.checkRpc('eth_call', [{ to: pool, data: '0x49ce8997' + word }])).toThrow(EgressRefused);
  });
  it('refuses a non-array params and records refusals', () => {
    const seen: string[] = [];
    const p = createEgressPolicy({ onRefusal: (w) => seen.push(w) });
    expect(() => p.checkRpc('eth_blockNumber', {} as never)).toThrow();
    expect(seen).toEqual(['eth_blockNumber']);
  });
});
