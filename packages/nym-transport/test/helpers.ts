import type { MixBackend, MixWebSocketLike } from '../src/types.ts';

export interface Call { url: string; init: RequestInit }

export class FakeBackend implements MixBackend {
  calls: Call[] = [];
  setups: unknown[] = [];
  disconnected = 0;
  failSetup = false;
  handler: (url: string, init: RequestInit, n: number) => Response | Promise<Response> = () => new Response('{}', { status: 200 });
  async setup(o: unknown) {
    this.setups.push(o);
    if (this.failSetup) throw new Error('ipr handshake timed out');
  }
  async fetch(url: string, init: RequestInit) {
    this.calls.push({ url, init });
    return this.handler(url, init, this.calls.length);
  }
  webSocket(url: string): MixWebSocketLike {
    const t = new EventTarget() as MixWebSocketLike & { sent: string[] };
    Object.assign(t, { url, readyState: 1, sent: [] as string[], opened: async () => {}, close: async () => {}, send: async (d: string) => void t.sent.push(d) });
    return t;
  }
  async state() { return 'ready'; }
  async disconnect() { this.disconnected++; }
}

export const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
