import { HTTPRequestFailed, HTTPResponseError } from '@0xbow/privacy-pools-v2-sdk';
import type { IHTTPClient } from '@0xbow/privacy-pools-v2-sdk';
import { EgressRefused, TunnelNotReady } from './errors.ts';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type ReqOptions = { timeout?: number; headers?: Record<string, string>; signal?: AbortSignal; cache?: RequestCache };

export interface MixHttpClientOptions {
  fetchFn: FetchLike;
  timeoutMs?: number;
  /** Extra attempts for GET. POST is never retried: a mixnet request cannot be cancelled once sent. */
  getRetries?: number;
}

/** The SDK's IHTTPClient on top of a tunnel context's fetch. */
export class MixHttpClient implements IHTTPClient {
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #getRetries: number;
  constructor(o: MixHttpClientOptions) {
    this.#fetch = o.fetchFn;
    this.#timeoutMs = o.timeoutMs ?? 60_000;
    this.#getRetries = o.getRetries ?? 1;
  }
  get<T>(url: string, options?: ReqOptions): Promise<T> {
    return this.#request<T>(url, { method: 'GET' }, options, 'json', this.#getRetries);
  }
  post<T>(url: string, body: unknown, options?: ReqOptions): Promise<T> {
    return this.#request<T>(url, { method: 'POST', body: JSON.stringify(body) }, options, 'json', 0);
  }
  getBinary(url: string, options?: ReqOptions): Promise<Uint8Array> {
    return this.#request<Uint8Array>(url, { method: 'GET' }, options, 'binary', this.#getRetries);
  }

  async #request<T>(url: string, init: RequestInit, options: ReqOptions | undefined, parseAs: 'json' | 'binary', retries: number): Promise<T> {
    const timeout = options?.timeout ?? this.#timeoutMs;
    const headers = { 'Content-Type': 'application/json', ...(options?.headers ?? {}) };
    let last: unknown;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const signal = options?.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
        const res = await this.#fetch(url, { ...init, headers, signal });
        if (!res.ok) {
          const err = new HTTPResponseError(res.status, res.statusText, await res.text().then((t) => t.slice(0, 500)).catch(() => undefined));
          const retryHeader =
            res.headers?.get?.('retry-after-relay') ??
            res.headers?.get?.('retry-after-details') ??
            res.headers?.get?.('retry-after-quote') ??
            res.headers?.get?.('retry-after');
          if (retryHeader) {
            const parsed = Number.parseInt(retryHeader, 10);
            if (Number.isFinite(parsed) && parsed > 0) {
              (err as HTTPResponseError & { retryAfterSeconds?: number }).retryAfterSeconds = parsed;
            }
          }
          throw err;
        }
        return (parseAs === 'binary' ? new Uint8Array(await res.arrayBuffer()) : await res.json()) as T;
      } catch (e) {
        // A refusal, a down tunnel and an answer from the server are final; only a lost request is retried.
        if (e instanceof HTTPResponseError || e instanceof EgressRefused || e instanceof TunnelNotReady) throw e;
        last = e;
        if (options?.signal?.aborted) break;
      }
    }
    throw new HTTPRequestFailed(String((last as Error | undefined)?.message ?? last));
  }
}
