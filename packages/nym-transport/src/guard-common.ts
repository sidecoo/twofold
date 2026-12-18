import { EgressRefused } from './errors.ts';

export interface GuardViolation {
  t: string;
  layer: string;
  target: string;
}

export interface GuardOptions {
  /** Clearnet hosts allowed while the guard is in `setup` phase (nym-api, installer origin). Exact or `*.suffix`. */
  setupHosts?: string[];
  /** Ports allowed for gateway tunnel sockets only (never HTTP fetch/XHR/sendBeacon). Default [9001]. */
  tunnelPorts?: number[];
  /** Gateway host names/IPs permitted on `tunnelPorts` and DNS resolution after `seal()`. */
  tunnelHosts?: string[];
  /** Allow loopback (127.x, ::1, localhost). Tests and local dev servers only. Default false. */
  allowLoopback?: boolean;
  onViolation?: (v: GuardViolation) => void;
}

export interface Guard {
  readonly violations: GuardViolation[];
  /** After the tunnel is ready: close setupHosts and lock tunnel sockets to known tunnelHosts. */
  seal(): void;
  /** Back to the setup phase (next tunnel setup). */
  open(): void;
  /** Explicitly allow a gateway host discovered during setup for tunnel socket reconnects. */
  allowTunnelHost(host: string): void;
  uninstall(): void;
}

export function hostMatches(host: string, pattern: string): boolean {
  const h = host.toLowerCase();
  const p = pattern.toLowerCase();
  if (p === '*') return true;
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return h === p;
}

export function isLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\./.test(h) || h.endsWith('.localhost');
}

/** Only socket/WebSocket transport layers may ever connect to a Nym gateway tunnel port (9001). */
const TUNNEL_SOCKET_LAYERS = new Set(['WebSocket', 'net.connect', 'net.createConnection', 'tls.connect']);

/** Shared decision for both guards. `port` may be undefined (derive from scheme before calling). */
export function makeDecider(o: GuardOptions) {
  let sealed = false;
  const tunnelPorts = new Set(o.tunnelPorts ?? [9001]);
  const dynamicTunnelHosts = new Set<string>();
  const configuredTunnelHosts = o.tunnelHosts ?? [];
  const violations: GuardViolation[] = [];

  const matchesTunnelHost = (host: string): boolean => {
    const h = host.toLowerCase();
    if (dynamicTunnelHosts.has(h)) return true;
    return configuredTunnelHosts.some((p) => hostMatches(h, p));
  };

  return {
    violations,
    isSealed: () => sealed,
    seal: () => void (sealed = true),
    open: () => void (sealed = false),
    allowTunnelHost: (host: string) => void dynamicTunnelHosts.add(host.toLowerCase()),
    check(layer: string, host: string, port?: number, extra?: { protocol?: string }): void {
      const hasExplicitTunnelHosts = configuredTunnelHosts.length > 0 || dynamicTunnelHosts.size > 0;
      const isTunnelSocket =
        port !== undefined &&
        tunnelPorts.has(port) &&
        TUNNEL_SOCKET_LAYERS.has(layer) &&
        (layer !== 'WebSocket' || extra?.protocol === 'wss:');

      // During setup (unsealed), if no tunnelHosts were pre-configured, record the chosen Nym gateway
      // host on first tunnel socket connect; once sealed, ONLY allowlisted/recorded gateway hosts pass.
      let tunnelAllowed = false;
      if (isTunnelSocket) {
        if (matchesTunnelHost(host)) {
          tunnelAllowed = true;
        } else if (!sealed && !hasExplicitTunnelHosts) {
          dynamicTunnelHosts.add(host.toLowerCase());
          tunnelAllowed = true;
        }
      }

      const ok =
        (o.allowLoopback && isLoopback(host)) ||
        tunnelAllowed ||
        (port === undefined && matchesTunnelHost(host)) ||
        (!sealed && (o.setupHosts ?? []).some((p) => hostMatches(host, p)));

      if (ok) return;
      const v: GuardViolation = { t: new Date().toISOString(), layer, target: port !== undefined ? `${host}:${port}` : host };
      violations.push(v);
      o.onViolation?.(v);
      throw new EgressRefused(v.target, `blocked by the ${layer} guard (not a tunnel host)`);
    },
  };
}
