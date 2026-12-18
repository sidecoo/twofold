// Classification of every contract read the SDK (1.1.0, and source c06c4b9) can make through
// `IRPCInteractor.readContract`, by 4-byte selector. The table in docs/verify/L2-MIRROR.md lists the
// call sites. The transport's egress manifest can be generated from `GLOBAL_READS`.
import { toFunctionSelector, type Hex } from "viem";

export type ReadClass =
    /** Argument names a note, nullifier or account: answered by the mirror, never sent upstream. */
    | "local"
    /** No argument, or an argument that is public configuration or a public root: may go upstream. */
    | "global"
    /** Argument is derived from the wallet (owner address, note amount, swap calldata) and the mirror cannot answer it: refused unless allowed explicitly. */
    | "user";

export interface ReadRule {
    signature: string;
    selector: Hex;
    class: ReadClass;
    note: string;
}

function rule(signature: string, cls: ReadClass, note: string): ReadRule {
    return { signature, selector: toFunctionSelector(`function ${signature}`), class: cls, note };
}

export const READ_RULES: readonly ReadRule[] = [
    // Answered locally (PoolVault, Keystore)
    rule("commitments(uint256)", "local", "PoolVault: insertion timestamp of a commitment"),
    rule("spentNullifiers(uint256)", "local", "PoolVault: spend timestamp of a nullifier"),
    rule("nullifyingKeys(address)", "local", "Keystore: owner's nullifying key hash"),
    rule("viewingKeys(address)", "local", "Keystore: account's viewing key"),
    // Global
    rule("currentRootIndex()", "global", "PoolVault root buffer"),
    rule("roots(uint256)", "global", "PoolVault root buffer slot (index)"),
    rule("rootHistorySize()", "global", "PoolVault root buffer"),
    rule("maxStateTreeSize()", "global", "PoolVault config"),
    rule("paused()", "global", "pause flag"),
    rule("aspRegistry()", "global", "PoolVault / Entrypoint config"),
    rule("keystore()", "global", "PoolVault config"),
    rule("ragequitVerifier()", "global", "PoolVault config"),
    rule("depositVerifier()", "global", "PoolVault config"),
    rule("isKnownRoot(uint256)", "global", "PoolVault / Keystore: argument is a public root (not called by SDK 1.1.0)"),
    rule("currentRoot()", "global", "Keystore root"),
    rule("previousRoots(uint256)", "global", "Keystore: argument is a public root"),
    rule("keystoreRootLiveness()", "global", "Keystore config"),
    rule("maxKeystoreTreeSize()", "global", "Keystore config"),
    rule("SET_AUTH_POLICY_TYPEHASH()", "global", "Keystore constant"),
    rule("poolVault()", "global", "Entrypoint config"),
    rule("assets(address)", "global", "Entrypoint: argument is the asset (token) address"),
    rule("latestASPRoot()", "global", "ASPRegistry root"),
    rule("latestIPFSCID()", "global", "ASPRegistry CID"),
    rule("exchangeRate()", "global", "PPYieldToken rate"),
    rule("decimals()", "global", "token metadata"),
    rule("symbol()", "global", "token metadata"),
    rule("name()", "global", "token metadata"),
    rule("asset()", "global", "ERC-4626 underlying"),
    rule("totalAssets()", "global", "ERC-4626 totals"),
    rule("totalSupply()", "global", "token totals"),
    rule("ROUTING_TYPEHASH()", "global", "RelaySwaps constant"),
    rule("approvedRouters(address)", "global", "RelaySwaps allow-list; argument is a public router address"),
    rule("approvedZaps(address)", "global", "RelaySwaps allow-list; argument is a public zap address"),
    rule("erc20Proxy()", "global", "LiFi executor probe"),
    // User-derived, not mirrored
    rule("allowance(address,address)", "user", "ERC-20: argument is the owner's address (ERC-20 deposits, swaps)"),
    rule("balanceOf(address)", "user", "ERC-20: argument is an account"),
    rule("quote(uint256)", "user", "PPRouter: argument is the deposit amount (yield)"),
    rule("quoteWithdraw(uint256)", "user", "PPRouter: argument is a note's share amount (yield)"),
    rule("previewDeposit(uint256)", "user", "PPYieldToken: argument is an amount (yield)"),
    rule("previewRedeem(uint256)", "user", "PPYieldToken: argument is a note's share amount (yield)"),
    rule("extractMainParameters(bytes)", "user", "LiFi calldata check: argument is the user's swap calldata"),
    rule("extractGenericSwapParameters(bytes)", "user", "LiFi calldata check: argument is the user's swap calldata"),
];

const BY_SELECTOR = new Map(READ_RULES.map((r) => [r.selector.toLowerCase(), r]));

export function ruleOf(selector: Hex): ReadRule | undefined {
    return BY_SELECTOR.get(selector.toLowerCase());
}

/**
 * Class of a read by selector. A selector missing from the table is global when it takes no
 * argument and user-derived otherwise (refused): an unknown argument is treated as identifying.
 */
export function classifyRead(selector: Hex, hasArgs: boolean): ReadClass {
    return ruleOf(selector)?.class ?? (hasArgs ? "user" : "global");
}

/** Selectors with arguments that may leave the device (input for the transport's egress manifest). */
export const GLOBAL_READS_WITH_ARGS: readonly ReadRule[] = READ_RULES.filter((r) => r.class === "global" && !r.signature.endsWith("()"));
export const LOCAL_SELECTORS: ReadonlySet<string> = new Set(READ_RULES.filter((r) => r.class === "local").map((r) => r.selector.toLowerCase()));
