// Day-1 probe: the Privacy Pools v2 SDK (npm 1.1.0) with its HTTP and RPC traffic over the Nym mixnet.
// Read-only against 0xbow's live BNB Chain (56) services: ASP, relayer (both front ends), BSC RPC.
// No transaction, no key, no wallet. Usage: node sdk-probe.mjs out.json
import { writeFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setupMixTunnel, mixFetch } from '@nymproject/mix-fetch';
import { HttpASPDataProvider, ViemRPCInteractor, HTTPResponseError, HTTPRequestFailed } from '@0xbow/privacy-pools-v2-sdk';
import { createPublicClient, http, parseAbiItem } from 'viem';
import { bsc } from 'viem/chains';

const OUT = process.argv[2] ?? 'sdk-probe.json';
const ENTRYPOINT = '0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3';
const POOL = '0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed';
const ASP = 'https://api-v2.0xbow.io';
const RELAYERS = ['https://v2.fastrelay.xyz', 'https://v2-tor.fastrelay.xyz'];
const RPC = 'https://bsc-rpc.publicnode.com';

/** IHTTPClient over mixFetch. GETs may retry; POSTs never retry (mixFetch cannot cancel an in-flight request). */
export class MixHttpClient {
  constructor({ fetchFn = mixFetch, timeoutMs = 60_000, getRetries = 1 } = {}) {
    Object.assign(this, { fetchFn, timeoutMs, getRetries });
  }
  get(url, options) {
    return this.#request(url, { method: 'GET' }, options, 'json', this.getRetries);
  }
  post(url, body, options) {
    return this.#request(url, { method: 'POST', body: JSON.stringify(body) }, options, 'json', 0);
  }
  getBinary(url, options) {
    return this.#request(url, { method: 'GET' }, options, 'binary', this.getRetries);
  }
  async #request(url, init, options, parseAs, retries) {
    const headers = { 'Content-Type': 'application/json', ...(options?.headers ?? {}) };
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await Promise.race([
          this.fetchFn(url, { ...init, headers }),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`mixnet request timed out after ${options?.timeout ?? this.timeoutMs} ms`)), options?.timeout ?? this.timeoutMs)),
        ]);
        if (!res.ok) throw new HTTPResponseError(res.status, res.statusText, await res.text().catch(() => undefined));
        return parseAs === 'binary' ? new Uint8Array(await res.arrayBuffer()) : await res.json();
      } catch (e) {
        if (e instanceof HTTPResponseError) throw e;
        lastError = e;
      }
    }
    throw new HTTPRequestFailed(String(lastError?.message ?? lastError));
  }
}

const result = { startedAt: new Date().toISOString(), sdk: '@0xbow/privacy-pools-v2-sdk@1.1.0', steps: [] };
const save = () => writeFileSync(OUT, JSON.stringify(result, null, 2));
async function step(name, fn) {
  const t0 = performance.now();
  try {
    const value = await fn();
    result.steps.push({ name, ok: true, ms: Math.round(performance.now() - t0), value });
  } catch (e) {
    result.steps.push({ name, ok: false, ms: Math.round(performance.now() - t0), error: `${e?.constructor?.name}: ${String(e?.message ?? e).slice(0, 300)}`, status: e?.status, body: e?.body?.slice?.(0, 200) });
  }
  save();
}

async function main() {
  await step('setupMixTunnel', () => setupMixTunnel({ connectTimeoutMs: 300_000, iprAttemptTimeoutMs: 30_000, iprMaxAttempts: 10 }).then(() => 'ready'));
  const httpClient = new MixHttpClient();
  await step('exit IP (ipify via mixnet)', async () => (await httpClient.get('https://api.ipify.org?format=json')).ip);

  // SDK class, our transport: ASP reads that every client makes (same data for everyone)
  const asp = new HttpASPDataProvider({ aspUrl: ASP, chainId: 56, entrypointAddress: ENTRYPOINT, httpClient });
  await step('SDK HttpASPDataProvider.getRoot (0xbow ASP, chain 56)', () => asp.getRoot());
  await step('SDK HttpASPDataProvider.getLeaves', async () => ({ leaves: (await asp.getLeaves()).length }));
  await step('SDK HttpASPDataProvider.getASPPublicKey', () => asp.getASPPublicKey());
  await step('SDK HttpASPDataProvider.getEventSnapshot (whole pool, same for every client)', async () => { const s = await asp.getEventSnapshot(); return Object.fromEntries(Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? v.length : typeof v === 'object' ? '{..}' : v])); });

  // Relayer discovery on both front ends (Google front answers most Tor exits with 403 per 0xbow's own comment)
  for (const r of RELAYERS) {
    await step(`relayer GET /v1/details/evm/56 via mixnet: ${r}`, async () => {
      const d = await httpClient.get(`${r}/v1/details/evm/56`);
      return { relayerAddress: d.relayerAddress, relay: d.contracts?.relay, keys: Object.keys(d) };
    });
  }

  // SDK RPC interactor over a viem transport whose fetch is mixFetch
  const publicClient = createPublicClient({ chain: bsc, transport: http(RPC, { fetchFn: mixFetch, retryCount: 1, timeout: 60_000 }) });
  const rpc = new ViemRPCInteractor({ publicClient, chunkSize: 5_000n });
  let head;
  await step('SDK ViemRPCInteractor.getBlockNumber (BSC 56, publicnode) via mixnet', async () => (head = await rpc.getBlockNumber()).toString());
  await step('viem getLogs PoolVault last 2000 blocks via mixnet', async () => {
    const logs = await publicClient.getLogs({ address: POOL, fromBlock: BigInt(head) - 2000n, toBlock: BigInt(head) });
    return { logs: logs.length };
  });
  result.finishedAt = new Date().toISOString();
  save();
}

main().catch((e) => { result.fatal = String(e?.message ?? e); save(); }).finally(() => process.exit(0));
