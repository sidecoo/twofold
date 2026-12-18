/** Base class for every error the mirror raises. */
export class ChainMirrorError extends Error {
    constructor(name: string, message: string, options?: { cause?: unknown }) {
        super(message, options);
        this.name = name;
    }
}

/**
 * The mirror cannot answer yet: it has not synced far enough, the upstream failed, or the chain
 * moved while it was proving an absence. Never answered as "absent" instead.
 */
export class MirrorNotSynced extends ChainMirrorError {
    constructor(message: string, options?: { cause?: unknown }) {
        super("MirrorNotSynced", message, options);
    }
}

/** Mirrored data disagrees with the chain (roots, leaf hashes, event pairing) or with itself. */
export class MirrorVerificationFailed extends ChainMirrorError {
    readonly findings: readonly string[];
    constructor(message: string, findings: readonly string[] = [], options?: { cause?: unknown }) {
        super("MirrorVerificationFailed", findings.length ? `${message}: ${findings.slice(0, 5).join("; ")}` : message, options);
        this.findings = findings;
    }
}

/**
 * A read whose argument identifies what the wallet holds or who it is, that the mirror cannot
 * answer locally. Refused instead of being sent upstream (opt in per selector with
 * `MirrorOptions.allowUpstreamSelectors`).
 */
export class UserSpecificReadRefused extends ChainMirrorError {
    readonly selector: string;
    constructor(selector: string, message: string) {
        super("UserSpecificReadRefused", message);
        this.selector = selector;
    }
}

/** Invalid mirror options or store contents that belong to another deployment. */
export class MirrorConfigError extends ChainMirrorError {
    constructor(message: string) {
        super("MirrorConfigError", message);
    }
}
