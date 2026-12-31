// HTTP surface. GET only, JSON. The public routes answer exactly what the SDK's HttpASPDataProvider reads.
import { timingSafeEqual } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";

import { bigintToHex } from "@0xbow/privacy-pools-v2-sdk";

import type { Asp } from "./asp.js";
import type { Config } from "./config.js";
import { FaucetError, type TestnetFaucet } from "./faucet.js";
import type { Indexer } from "./indexer.js";
import { RULES_VERSION, ruleList } from "./rules.js";
import { currentSlotInfo, nextSlot, type Scheduler } from "./schedule.js";
import { buildNoteEvents, buildSnapshot, snapshotBlock } from "./snapshot.js";

class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

interface Route {
    cls: string;
    pathChainId?: string;
    run: (url: URL) => unknown | Promise<unknown>;
}

export class AspServer {
    private readonly server: http.Server;
    private readonly accessLog: string;
    private snapshotCache: { key: string; body: unknown } | undefined;
    private tokens: number;
    private lastRefillMs: number;

    constructor(
        private readonly config: Config,
        private readonly asp: Asp,
        private readonly indexer: Indexer,
        private readonly scheduler: Scheduler,
        private readonly log: (line: string) => void,
        private readonly faucet?: TestnetFaucet,
    ) {
        this.tokens = Math.max(1, config.globalRateBurst);
        this.lastRefillMs = Date.now();
        mkdirSync(config.dataDir, { recursive: true });
        this.accessLog = join(config.dataDir, "access.log");
        this.server = http.createServer((req, res) => {
            void this.handle(req, res).catch((error: unknown) => {
                this.log(`unhandled error: ${error instanceof Error ? error.message : String(error)}`);
                if (!res.headersSent) this.send(res, 500, { error: "internal_error" });
                else res.end();
            });
        });
    }

    listen(): Promise<void> {
        return new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(this.config.port, this.config.host, () => {
                this.server.off("error", reject);
                resolve();
            });
        });
    }

    close(): Promise<void> {
        this.server.closeAllConnections();
        return new Promise((resolve) => this.server.close(() => resolve()));
    }

    get port(): number {
        const address = this.server.address();
        return typeof address === "object" && address ? address.port : this.config.port;
    }

    /** Source address. With TRUST_PROXY=1 and a trusted proxy peer (loopback or configured CIDR such as Docker bridge), honours CF-Connecting-IP or rightmost X-Forwarded-For. */
    private sourceIp(req: http.IncomingMessage): string {
        return extractSourceIp(req.socket.remoteAddress ?? "unknown", req.headers, this.config.trustProxy, this.config.trustedProxyCidrs);
    }

    private assertAdminAuthorized(req: http.IncomingMessage): void {
        const peer = normalizeIp(req.socket.remoteAddress ?? "");
        if (peer !== "127.0.0.1" && peer !== "::1") {
            throw new HttpError(403, "admin endpoints accept loopback peers only");
        }
        if (
            req.headers["x-forwarded-for"] !== undefined ||
            req.headers["cf-connecting-ip"] !== undefined ||
            req.headers["forwarded"] !== undefined ||
            req.headers["x-real-ip"] !== undefined
        ) {
            throw new HttpError(403, "admin endpoints cannot be accessed through a proxy");
        }
        const expected = this.config.adminToken;
        if (!expected) throw new HttpError(404, "not_found");
        const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
        if (!auth.startsWith("Bearer ")) throw new HttpError(401, "missing bearer token");
        const supplied = auth.slice("Bearer ".length).trim();
        const a = Buffer.from(supplied, "utf8");
        const b = Buffer.from(expected, "utf8");
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
            throw new HttpError(401, "invalid bearer token");
        }
    }

    private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const started = Date.now();
        const url = new URL(req.url ?? "/", "http://asp.local");
        const method = req.method ?? "GET";
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Methods", this.faucet ? "GET, POST, OPTIONS" : "GET, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type");
        let cls = "unmatched";
        let status = 500;
        try {
            if (method === "OPTIONS") {
                cls = "preflight";
                status = 204;
                res.writeHead(204);
                res.end();
                return;
            }
            if (url.pathname.startsWith("/admin/")) {
                cls = "admin";
                if (!this.config.adminEnabled || !this.config.adminToken) {
                    status = 404;
                    this.send(res, 404, { error: "not_found" });
                    return;
                }
                this.assertAdminAuthorized(req);
                const body = method === "POST" ? await readJson(req) : undefined;
                const result = await this.admin(method, url.pathname, body);
                status = result ? 200 : 404;
                this.send(res, status, result ?? { error: "not_found" });
                return;
            }
            if (url.pathname !== "/health" && !this.consumeToken()) {
                cls = "rate_limited";
                status = 429;
                this.send(res, 429, { error: "rate_limited", message: "global request rate limit exceeded" });
                return;
            }
            if (url.pathname === "/faucet" && method === "POST") {
                cls = "faucet";
                if (!this.faucet) {
                    status = 404;
                    this.send(res, 404, { error: "not_found" });
                    return;
                }
                const body = (await readJson(req)) as Record<string, unknown> | undefined;
                const recipient = typeof body?.address === "string" ? body.address.trim() : "";
                const result = await this.faucet.drip(recipient);
                status = 200;
                this.send(res, 200, result);
                return;
            }
            const route = method === "GET" ? this.match(url.pathname) : undefined;
            if (!route) {
                status = 404;
                this.send(res, 404, { error: "not_found" });
                return;
            }
            cls = route.cls;
            this.checkScope(url, route.pathChainId);
            const payload = await route.run(url);
            status = 200;
            this.send(res, 200, payload);
        } catch (error) {
            if (error instanceof HttpError || error instanceof FaucetError) {
                status = error.status;
                this.send(res, error.status, { error: error.status === 400 ? "bad_request" : "error", message: error.message });
            } else {
                status = 500;
                this.log(`${cls} failed: ${error instanceof Error ? error.message : String(error)}`);
                this.send(res, 500, { error: "internal_error" });
            }
        } finally {
            // Route class only: no query string, no body, no address on the console.
            this.log(`${method} ${cls} ${status} ${Date.now() - started}ms`);
            if (cls !== "preflight") {
                try {
                    const loggedIp = cls === "faucet" ? "redacted" : this.sourceIp(req);
                    appendFileSync(this.accessLog, JSON.stringify({ t: new Date().toISOString(), route: cls, ip: loggedIp }) + "\n");
                } catch {
                    /* the request has been answered; a full disk must not turn into a failed request */
                }
            }
        }
    }

    private checkScope(url: URL, pathChainId?: string): void {
        const { chainId, contracts } = this.config.deployment;
        if (pathChainId !== undefined && Number(pathChainId) !== chainId) throw new HttpError(404, "unknown chain");
        const queryChain = url.searchParams.get("chainId");
        if (queryChain !== null && Number(queryChain) !== chainId) throw new HttpError(400, "chainId does not match");
        const entrypoint = url.searchParams.get("entrypoint");
        if (entrypoint !== null && entrypoint.toLowerCase() !== contracts.entrypoint.toLowerCase()) {
            throw new HttpError(400, "entrypoint does not match");
        }
    }

    private consumeToken(): boolean {
        if (this.config.globalRatePerSec <= 0 || this.config.globalRateBurst <= 0) return true;
        const now = Date.now();
        const elapsedSec = Math.max(0, (now - this.lastRefillMs) / 1000);
        this.lastRefillMs = now;
        this.tokens = Math.min(this.config.globalRateBurst, this.tokens + elapsedSec * this.config.globalRatePerSec);
        if (this.tokens < 1) return false;
        this.tokens -= 1;
        return true;
    }

    private match(pathname: string): Route | undefined {
        const state = this.asp.store.state;
        if (pathname === "/health") return { cls: "health", run: () => this.health() };
        if (pathname === "/faucet" && this.faucet) return { cls: "faucet", run: () => this.faucet!.status() };
        if (pathname === "/association-set/root") return { cls: "association-set/root", run: () => ({ root: state.publishedRoot }) };
        if (pathname === "/association-set/leaves") return { cls: "association-set/leaves", run: () => ({ leaves: state.leaves }) };
        if (pathname === "/public-key") return { cls: "public-key", run: () => ({ publicKey: this.asp.publicKey }) };
        if (pathname === "/rules") return { cls: "rules", run: () => this.rules() };
        if (pathname === "/decisions") return { cls: "decisions", run: (url) => this.decisions(url) };
        const noteEvents = pathname.match(/^\/(\d+)\/public\/note-events$/);
        if (noteEvents) return { cls: "note-events", pathChainId: noteEvents[1], run: (url) => this.noteEvents(url) };
        const snapshot = pathname.match(/^\/(\d+)\/public\/event-snapshot\/payload$/);
        if (snapshot) return { cls: "event-snapshot", pathChainId: snapshot[1], run: () => this.snapshot() };
        // `/labels/:n/status` is deliberately absent: the ASP does not answer per-label queries.
        return undefined;
    }

    private health(): unknown {
        const state = this.asp.store.state;
        const isFast = this.config.batchMode === "demo" || this.config.batchMode === "testnet-fast";
        return {
            status: this.indexer.lastError ? "degraded" : "ok",
            chainId: this.config.deployment.chainId,
            indexedBlock: this.asp.index.cursor,
            head: this.indexer.head,
            published: { leaves: state.leaves.length, root: state.publishedRoot },
            batches: state.batchSeq,
            pendingDeposits: state.pending.length,
            mode: isFast ? "testnet-fast" : this.config.batchMode,
            demo: isFast,
            faucet: this.faucet ? this.faucet.status() : { enabled: false },
        };
    }

    private rules(): unknown {
        const slot = currentSlotInfo(this.config);
        const isFast = this.config.batchMode === "demo" || this.config.batchMode === "testnet-fast";
        return {
            version: RULES_VERSION,
            chainId: this.config.deployment.chainId,
            entrypoint: this.config.deployment.contracts.entrypoint,
            epochBlocks: this.config.epochBlocks,
            batch: {
                mode: isFast ? "testnet-fast" : this.config.batchMode,
                demo: isFast,
                ...(this.config.batchMode === "scheduled" ? { utcHours: this.config.batchUtcHours } : {}),
                ...(isFast ? { intervalSeconds: this.config.demoIntervalSeconds } : {}),
                next: this.config.batchMode === "manual" ? null : nextSlot(this.config, new Date()).toISOString(),
                last: this.asp.store.state.lastSlot,
                pendingCount: this.asp.store.state.pending.length,
                ...slot,
            },
            rules: ruleList(this.config),
            parameters: { minConfirmations: this.config.minConfirmations },
            denylist: this.config.denylist,
        };
    }

    private decisions(url: URL): unknown {
        const since = url.searchParams.get("sinceBatch");
        const from = since === null ? 0 : Number(since);
        if (!Number.isInteger(from) || from < 0) throw new HttpError(400, "sinceBatch must be a non-negative integer");
        const records = this.asp.store.log().filter((r) => r.batch > from);
        return {
            batches: records.filter((r) => r.t === "batch"),
            decisions: records.filter((r) => r.t === "decision").map((r) => ({
                batch: r.batch,
                batchTime: r.batchTime,
                leaf: (r as { leaf: string }).leaf,
                decision: (r as { decision: string }).decision,
                rule: (r as { rule: string }).rule,
            })),
        };
    }

    private noteEvents(url: URL): unknown {
        const bounds: Record<"since" | "until", number | undefined> = { since: undefined, until: undefined };
        for (const key of ["since", "until"] as const) {
            const raw = url.searchParams.get(key);
            if (raw === null) continue;
            if (!/^\d+$/.test(raw)) throw new HttpError(400, `${key} must be a decimal block number`);
            const value = Number(raw);
            // Inclusive ranges over whole epochs: since = k*E, until = m*E - 1.
            const aligned = key === 'since' ? value % this.config.epochBlocks === 0 : (value + 1) % this.config.epochBlocks === 0;
            if (!aligned) {
                throw new HttpError(400, key === 'since' ? `since must be a multiple of the epoch size (${this.config.epochBlocks} blocks)` : `until + 1 must be a multiple of the epoch size (${this.config.epochBlocks} blocks)`);
            }
            bounds[key] = value;
        }
        return buildNoteEvents(this.asp.index, bounds.since, bounds.until);
    }

    private snapshot(): unknown {
        const key = `${this.asp.index.cursor}:${snapshotBlock(this.config, this.asp.index)}`;
        if (this.snapshotCache?.key !== key) {
            this.snapshotCache = { key, body: buildSnapshot(this.config, this.asp.index) };
        }
        return { ...(this.snapshotCache.body as object), generatedAt: new Date().toISOString() };
    }

    // ---- test harness (ADMIN_ENABLED=1, loopback only) ------------------------------------------

    private async admin(method: string, pathname: string, body: unknown): Promise<unknown | null> {
        const args = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
        if (method === "GET" && pathname === "/admin/state") {
            const state = this.asp.store.state;
            return { leaves: state.leaves.length, pending: state.pending.length, ignored: state.ignored, publishedRoot: state.publishedRoot, batches: state.batchSeq };
        }
        if (method === "POST" && pathname === "/admin/run-batch") {
            await this.indexer.sync();
            return this.scheduler.runNow();
        }
        if (method === "POST" && pathname === "/admin/approve-label") {
            // Compatibility with the day-1 flow: run batches for this label only until it is decided.
            const raw = args.label;
            if (typeof raw !== "string" || raw.length === 0) throw new HttpError(400, "label is required");
            const label = (raw.startsWith("0x") ? raw : bigintToHex(BigInt(raw))) as `0x${string}`;
            const leaf = this.asp.leafOf(label);
            const deadline = Date.now() + this.config.adminWaitMs;
            for (;;) {
                await this.indexer.sync();
                const state = this.asp.store.state;
                if (state.leaves.includes(leaf)) {
                    return { leaf: bigintToHex(BigInt(leaf)), root: bigintToHex(BigInt(state.publishedRoot)), published: true, txId: this.lastTx };
                }
                if (this.asp.store.log().some((r) => r.t === "decision" && r.leaf === leaf && r.decision === "rejected")) {
                    throw new HttpError(409, "label was rejected by the rules");
                }
                if (Date.now() > deadline) throw new HttpError(408, "label not approvable before the deadline");
                const result = await this.scheduler.runNow(new Set([leaf]));
                if (result.txId) this.lastTx = result.txId;
                if (this.asp.store.state.leaves.includes(leaf)) continue;
                await new Promise((r) => setTimeout(r, 2000));
            }
        }
        return null;
    }

    private lastTx: string | undefined;

    private send(res: http.ServerResponse, status: number, body: unknown): void {
        res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(body));
    }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
        chunks.push(chunk as Buffer);
        if (chunks.reduce((n, c) => n + c.length, 0) > 64 * 1024) throw new HttpError(400, "body too large");
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (!raw) return undefined;
    try {
        return JSON.parse(raw) as unknown;
    } catch {
        throw new HttpError(400, "body is not valid JSON");
    }
}

export function normalizeIp(ip: string): string {
    const trimmed = ip.trim();
    return trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
}

function parseIpv4(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let out = 0;
    for (const p of parts) {
        if (!/^\d{1,3}$/.test(p)) return null;
        const n = Number(p);
        if (n < 0 || n > 255) return null;
        out = ((out << 8) | n) >>> 0;
    }
    return out;
}

export function matchesTrustedProxy(peer: string, cidrs: readonly string[]): boolean {
    const norm = normalizeIp(peer).toLowerCase();
    const peerV4 = parseIpv4(norm);
    for (const entry of cidrs) {
        const [rawNet, rawBits] = entry.trim().toLowerCase().split("/");
        if (!rawNet) continue;
        if (rawNet === "::1" && norm === "::1") return true;
        const netV4 = parseIpv4(rawNet);
        if (peerV4 !== null && netV4 !== null) {
            const bits = rawBits === undefined ? 32 : Number(rawBits);
            if (!Number.isInteger(bits) || bits < 0 || bits > 32) continue;
            const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
            if ((peerV4 & mask) === (netV4 & mask)) return true;
        } else if (rawBits === undefined && norm === rawNet) {
            return true;
        }
    }
    return false;
}

export function extractSourceIp(
    peer: string,
    headers: http.IncomingHttpHeaders,
    trustProxy: boolean,
    trustedProxyCidrs: readonly string[],
): string {
    if (trustProxy && matchesTrustedProxy(peer, trustedProxyCidrs)) {
        const cf = headers["cf-connecting-ip"];
        const cfVal = (Array.isArray(cf) ? cf[0] : cf)?.trim();
        if (cfVal) return cfVal;
        const forwarded = headers["x-forwarded-for"];
        const value = Array.isArray(forwarded) ? forwarded.join(",") : forwarded;
        const last = value?.split(",").map((s) => s.trim()).filter(Boolean).at(-1);
        if (last) return last;
    }
    return peer;
}
