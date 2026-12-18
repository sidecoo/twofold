// Persistence for the mirror: raw logs, sync height and block timestamps (public chain data only).
// The derived state is rebuilt and re-verified from the logs on every load, so a store that was
// edited on disk is caught by the same checks as bad upstream data.
//
// One store per network context: carrying a store from the deposit context into the spend context
// would make the spend context's first request resume from the deposit context's epoch.
import type { Hex } from "viem";

export interface StoredLog {
    /** block number, decimal */
    b: string;
    /** transaction hash */
    h: Hex;
    topics: Hex[];
    data: Hex;
}

export interface StoredMirror {
    version: 1;
    /** chain id, contract addresses, deployment block and epoch size the data belongs to */
    key: string;
    /** last block fully mirrored, decimal */
    syncedTo: string;
    pool: StoredLog[];
    keystore: StoredLog[];
    /** block number (decimal) → timestamp (decimal), for blocks with pool leaf events */
    timestamps: Record<string, string>;
}

export interface MirrorStore {
    load(): Promise<StoredMirror | undefined>;
    save(state: StoredMirror): Promise<void>;
    clear(): Promise<void>;
}

/** In-memory store (default for a context that must leave nothing behind). */
export class MemoryStore implements MirrorStore {
    private value: string | undefined;
    async load(): Promise<StoredMirror | undefined> {
        return this.value === undefined ? undefined : (JSON.parse(this.value) as StoredMirror);
    }
    async save(state: StoredMirror): Promise<void> {
        this.value = JSON.stringify(state);
    }
    async clear(): Promise<void> {
        this.value = undefined;
    }
}

/** JSON file store (Node). Writes atomically: temp file, then rename. */
export class FileStore implements MirrorStore {
    constructor(readonly path: string) {}

    async load(): Promise<StoredMirror | undefined> {
        const { readFile } = await import("node:fs/promises");
        try {
            return JSON.parse(await readFile(this.path, "utf8")) as StoredMirror;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
            throw error;
        }
    }

    async save(state: StoredMirror): Promise<void> {
        const { mkdir, rename, writeFile } = await import("node:fs/promises");
        const { dirname } = await import("node:path");
        await mkdir(dirname(this.path), { recursive: true });
        const tmp = `${this.path}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(state));
        await rename(tmp, this.path);
    }

    async clear(): Promise<void> {
        const { rm } = await import("node:fs/promises");
        await rm(this.path, { force: true });
    }
}

/** IndexedDB store (browser). One object store, one record per mirror key. */
export class IndexedDBStore implements MirrorStore {
    constructor(
        readonly dbName: string,
        readonly recordKey = "mirror",
        private readonly idb: IDBFactory = globalThis.indexedDB,
    ) {
        if (!idb) throw new Error("IndexedDB is not available in this environment");
    }

    private open(): Promise<IDBDatabase> {
        return new Promise((resolve, reject) => {
            const req = this.idb.open(this.dbName, 1);
            req.onupgradeneeded = () => req.result.createObjectStore("mirror");
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
    }

    private async tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
        const db = await this.open();
        try {
            return await new Promise<T>((resolve, reject) => {
                const t = db.transaction("mirror", mode);
                const req = run(t.objectStore("mirror"));
                t.oncomplete = () => resolve(req.result);
                t.onerror = () => reject(t.error);
                t.onabort = () => reject(t.error);
            });
        } finally {
            db.close();
        }
    }

    async load(): Promise<StoredMirror | undefined> {
        const raw = await this.tx("readonly", (s) => s.get(this.recordKey) as IDBRequest<string | undefined>);
        return raw === undefined ? undefined : (JSON.parse(raw) as StoredMirror);
    }

    async save(state: StoredMirror): Promise<void> {
        await this.tx("readwrite", (s) => s.put(JSON.stringify(state), this.recordKey));
    }

    async clear(): Promise<void> {
        await this.tx("readwrite", (s) => s.delete(this.recordKey));
    }
}
