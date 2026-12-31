import type { IHTTPClient } from '@0xbow/privacy-pools-v2-sdk';
import type { Transport } from 'viem';

export type ContextRole = 'deposit' | 'spend' | 'readonly';

export interface RouteLogEntry {
  t: string;
  ctx: ContextRole;
  tunnelId: string;
  kind: 'http' | 'ws' | 'rpc' | 'dns';
  method?: string;
  host: string;
  pathClass: string;
  rpcMethod?: string;
  rpcSelector?: string;
  status?: number;
  ms?: number;
  bytesOut?: number;
  bytesIn?: number;
}

export interface RouteLogSink {
  write(entry: RouteLogEntry): void;
}

export interface EgressPolicy {
  /** Throws EgressRefused for anything on the deny list or not on the allow list. */
  checkHttp(host: string, pathClass: string, rawUrl?: string): void;
  checkRpc(method: string, params: unknown[]): void;
}

/** The part of a WebSocket the wallet uses. MixWebSocket satisfies it. */
export interface MixWebSocketLike extends EventTarget {
  readonly url: string;
  readonly readyState: number;
  opened(): Promise<void>;
  send(data: string | ArrayBuffer | Uint8Array): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
}

export interface TunnelContextOptions {
  role: ContextRole;
  /** Default: random per context instance. */
  clientId?: string;
  preferredGateway?: string;
  preferredIpr?: string;
  /** Default: one pinned resolver (DEFAULT_DOH_ENDPOINTS), never the app's front host. */
  dohEndpoints?: string[];
  /** Default 30_000. */
  iprAttemptTimeoutMs?: number;
  /** Default 10. */
  iprMaxAttempts?: number;
  /** Default 300_000. */
  connectTimeoutMs?: number;
  routeLog: RouteLogSink;
  egress: EgressPolicy;
  /** Test seam: the mixnet. Default: the real Nym tunnel (one per process / page). */
  backend?: MixBackend;
  /**
   * TEST-ONLY: permit plain `http:` / `ws:` to loopback hosts (`127.0.0.1`, `localhost`, `::1`)
   * when talking to a local anvil fork, ASP or relayer. Non-loopback hosts still require `https:`/`wss:`.
   * Default: false.
   */
  allowLoopbackHttp?: boolean;
}

export interface TunnelContext {
  readonly id: string;
  readonly role: ContextRole;
  readonly clientId: string;
  ready(): Promise<void>;
  exitIp(): Promise<string>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
  httpClient(): IHTTPClient;
  viemTransport(url: string): Transport;
  webSocket(url: string): MixWebSocketLike;
  close(wipeStorage: boolean): Promise<void>;
}

/** What the context needs from the mixnet. The default implementation wraps @nymproject/mix-fetch. */
export interface MixBackend {
  setup(opts: {
    clientId: string;
    preferredGateway?: string;
    preferredIpr?: string;
    dohEndpoints: string[];
    iprAttemptTimeoutMs: number;
    iprMaxAttempts: number;
    connectTimeoutMs: number;
  }): Promise<void>;
  fetch(url: string, init: RequestInit): Promise<Response>;
  webSocket(url: string): MixWebSocketLike;
  state(): Promise<string>;
  disconnect(): Promise<void>;
}
