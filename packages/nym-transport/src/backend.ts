import type { MixBackend, MixWebSocketLike } from './types.ts';

/**
 * The real Nym tunnel. `@nymproject/mix-tunnel` keeps one wasm instance per process (Node) or per
 * page (browser) and allows one `setupMixTunnel` call on it, so one process or page hosts one context.
 * Imports are lazy so that unit tests never load the 18 MB wasm bundle.
 */
export function createNymBackend(): MixBackend {
  let fetchMod: typeof import('@nymproject/mix-fetch') | undefined;
  let wsMod: typeof import('@nymproject/mix-websocket') | undefined;
  return {
    async setup(o) {
      fetchMod = await import('@nymproject/mix-fetch');
      wsMod = await import('@nymproject/mix-websocket');
      await fetchMod.setupMixTunnel({
        clientId: o.clientId,
        preferredGateway: o.preferredGateway,
        preferredIpr: o.preferredIpr,
        dohEndpoints: o.dohEndpoints,
        iprAttemptTimeoutMs: o.iprAttemptTimeoutMs,
        iprMaxAttempts: o.iprMaxAttempts,
        connectTimeoutMs: o.connectTimeoutMs,
      });
    },
    fetch(url, init) {
      if (!fetchMod) throw new Error('backend not set up');
      return fetchMod.mixFetch(url, init);
    },
    webSocket(url) {
      if (!wsMod) throw new Error('backend not set up');
      return new wsMod.MixWebSocket(url) as unknown as MixWebSocketLike;
    },
    async state() {
      if (!fetchMod) return 'idle';
      return (await fetchMod.getTunnelState()).state;
    },
    async disconnect() {
      if (fetchMod) await fetchMod.disconnectMixTunnel();
    },
  };
}

/**
 * The one DoH resolver, reached through the tunnel. Never the app's own host.
 * The tunnel requires an IP-literal host (a hostname is rejected: "DoH endpoint ... must use an IP-literal host").
 * Quad9 (9.9.9.9), not Cloudflare: the app origin is served by Cloudflare, so a Cloudflare resolver would let one
 * operator see both the install and the hostnames a context looks up. Measured live: docs/verify/I1-CORE-CLI.md.
 */
export const DEFAULT_DOH_ENDPOINTS: string[] = ['https://9.9.9.9/dns-query'];

export interface DirectTestBackendOptions {
  /** Custom underlying fetch (default: globalThis.fetch captured at creation time). */
  fetchFn?: typeof fetch;
  /** Simulated exit IP answered for `api.ipify.org` so fork/unit tests never hit the public internet. */
  simulatedExitIp?: string;
}

/**
 * TEST-ONLY direct HTTP backend for local chain-97 fork tests.
 * Local services (anvil, local ASP, local relayer on 127.0.0.1) cannot be reached through the Nym mixnet.
 * Requests still pass through TunnelContext's EgressPolicy, header allow-list and RouteLog.
 * Never use in production or against non-local wallets.
 */
export function createDirectTestBackend(opts: DirectTestBackendOptions = {}): MixBackend {
  const baseFetch = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  let ready = false;
  return {
    async setup() {
      ready = true;
    },
    async fetch(url, init) {
      if (!ready) throw new Error('direct test backend not set up');
      if (opts.simulatedExitIp && new URL(url).hostname === 'api.ipify.org') {
        return new Response(JSON.stringify({ ip: opts.simulatedExitIp }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return baseFetch(url, init);
    },
    webSocket() {
      throw new Error('direct test backend does not support WebSockets');
    },
    async state() {
      return ready ? 'connected' : 'idle';
    },
    async disconnect() {
      ready = false;
    },
  };
}
