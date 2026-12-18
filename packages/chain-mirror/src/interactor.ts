// The IRPCInteractor the SDK gets from ChainMirror.rpcInteractor():
//   - readContract of commitments / spentNullifiers (PoolVault) and nullifyingKeys / viewingKeys
//     (Keystore): answered from the mirror, byte-identical to the contract's answer;
//   - other reads with a user-derived argument: refused (UserSpecificReadRefused) unless allowed;
//   - global reads: upstream unchanged;
//   - getLogs / getLogsPaginated on PoolVault and Keystore: answered from the mirror; on any other
//     contract: upstream in epoch-aligned ranges, trimmed locally;
//   - getBlockNumber, getFinalizedBlockNumber, waitForTransactionReceipt: upstream unchanged.
import {
    AddressSchema,
    InvalidABIFunctionName,
    InvalidContractAddress,
    type DecodedEventLog,
    type FinalizedBlockResult,
    type GetLogsParams,
    type Hex as SdkHex,
    type IRPCInteractor,
    type ReadContractParams,
    type TxReceipt,
} from "@0xbow/privacy-pools-v2-sdk";
import { getAbiItem, toFunctionSelector, type Abi, type AbiEvent, type AbiFunction, type Hex } from "viem";

import { SELECTORS } from "./abi.js";
import { UserSpecificReadRefused } from "./errors.js";
import type { Mirror } from "./mirror.js";
import { classifyRead, ruleOf } from "./policy.js";

export class MirrorRPCInteractor implements IRPCInteractor {
    private readonly allowed: ReadonlySet<string>;

    constructor(private readonly mirror: Mirror) {
        this.allowed = new Set((mirror.options.allowUpstreamSelectors ?? []).map((s) => s.toLowerCase()));
    }

    async readContract(params: ReadContractParams): Promise<unknown> {
        const address = AddressSchema.safeParse(params.address);
        if (!address.success) throw new InvalidContractAddress(address.error.issues[0]!.message);
        const item = findFunction(params);
        const selector = toFunctionSelector(item).toLowerCase() as Hex;
        const hasArgs = item.inputs.length > 0;
        const cls = classifyRead(selector, hasArgs);
        const addr = params.address.toLowerCase();
        const args = (params.args ?? []) as unknown[];

        if (cls === "local") {
            const output = item.outputs[0]?.type;
            if (addr === this.mirror.pool && selector === SELECTORS.commitments && output === "uint256") return this.mirror.commitmentTimestamp(BigInt(args[0] as bigint));
            if (addr === this.mirror.pool && selector === SELECTORS.spentNullifiers && output === "uint256") return this.mirror.nullifierTimestamp(BigInt(args[0] as bigint));
            if (addr === this.mirror.keystore && selector === SELECTORS.nullifyingKeys && output === "uint256") return this.mirror.nullifyingKeyHash(String(args[0]));
            if (addr === this.mirror.keystore && selector === SELECTORS.viewingKeys && output === "bytes32") return this.mirror.viewingKey(String(args[0]));
            throw new UserSpecificReadRefused(selector, `${ruleOf(selector)?.signature ?? selector} on ${params.address} is not a mirrored contract read; refusing to send it upstream`);
        }
        if (cls === "user" && !this.allowed.has(selector)) {
            throw new UserSpecificReadRefused(
                selector,
                `${ruleOf(selector)?.signature ?? selector} carries a wallet-derived argument and the mirror cannot answer it locally; refusing to send it upstream`,
            );
        }
        return this.mirror.options.upstream.readContract(params);
    }

    getBlockNumber(): Promise<SdkHex> {
        return this.mirror.options.upstream.getBlockNumber();
    }

    getFinalizedBlockNumber(): Promise<FinalizedBlockResult> {
        return this.mirror.options.upstream.getFinalizedBlockNumber();
    }

    waitForTransactionReceipt(hash: SdkHex): Promise<TxReceipt> {
        return this.mirror.options.upstream.waitForTransactionReceipt(hash);
    }

    async getLogs(params: GetLogsParams): Promise<DecodedEventLog[]> {
        const address = AddressSchema.safeParse(params.address);
        if (!address.success) throw new InvalidContractAddress(address.error.issues[0]!.message);
        if (this.mirror.isMirroredQuery(params.address, params.events as unknown as AbiEvent[])) return this.mirror.getLogsLocal(params);
        return this.mirror.getLogsPassthrough(params);
    }

    getLogsPaginated(params: GetLogsParams): Promise<DecodedEventLog[]> {
        return this.getLogs(params);
    }
}

/** The ABI function `params` names (overloads resolved by arguments), as ViemRPCInteractor validates it. */
function findFunction(params: ReadContractParams): AbiFunction {
    const abi = params.abi as unknown as Abi;
    const candidates = abi.filter((e): e is AbiFunction => e.type === "function" && e.name === params.functionName);
    if (candidates.length === 0) throw new InvalidABIFunctionName(`Function "${params.functionName}" not found in provided ABI`);
    if (candidates.length === 1) return candidates[0]!;
    const item = getAbiItem({ abi, name: params.functionName, args: (params.args ?? []) as unknown[] } as never) as AbiFunction | undefined;
    if (!item) throw new InvalidABIFunctionName(`No overload of "${params.functionName}" matches the arguments`);
    return item;
}
