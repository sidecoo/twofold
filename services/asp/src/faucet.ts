// Optional BSC Testnet (chain 97) micro-faucet for ephemeral browser wallets.
// Enforces a global daily wei budget and per-recipient cooldown (never IP-based limits,
// so shared Nym exit nodes are never penalized). Disabled unless FAUCET_ENABLED=1.
import {
    createPublicClient,
    createWalletClient,
    defineChain,
    http,
    isAddress,
    type Address,
    type Hex,
    type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { readSecretFile, type Config } from "./config.js";

export interface FaucetDripResult {
    txHash: Hex;
    recipient: Address;
    amountWei: string;
    remainingDailyWei: string;
}

export interface FaucetStatus {
    enabled: boolean;
    faucetAddress?: Address;
    dripWei: string;
    dailyMaxWei: string;
    remainingDailyWei: string;
    cooldownSeconds: number;
}

export class FaucetError extends Error {
    constructor(
        readonly status: number,
        message: string,
    ) {
        super(message);
    }
}

export class TestnetFaucet {
    private readonly account;
    private readonly wallet;
    private readonly client: PublicClient;
    private readonly recipientLastClaim = new Map<string, number>();
    private dayKey: string;
    private spentTodayWei = 0n;
    private queue: Promise<unknown> = Promise.resolve();
    /** Overrideable in unit tests so no live RPC is required. */
    sender: (recipient: Address, valueWei: bigint) => Promise<Hex>;

    constructor(
        private readonly config: Config,
        private readonly now: () => number = () => Date.now(),
    ) {
        if (!config.faucetKeyFile) {
            throw new Error("FAUCET_KEY_FILE is required when FAUCET_ENABLED=1");
        }
        const pk = readSecretFile(config.faucetKeyFile, ["FAUCET_PRIVATE_KEY", "POSTMAN_PRIVATE_KEY"]);
        this.account = privateKeyToAccount(pk);
        const chain = defineChain({
            id: config.deployment.chainId,
            name: `twofold-faucet-${config.deployment.chainId}`,
            nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 },
            rpcUrls: { default: { http: [config.rpcUrl] } },
        });
        this.client = createPublicClient({ chain, transport: http(config.rpcUrl) });
        this.wallet = createWalletClient({ account: this.account, chain, transport: http(config.rpcUrl) });
        this.dayKey = utcDayKey(this.now());
        this.sender = async (recipient, valueWei) => {
            const balance = await this.client.getBalance({ address: this.account.address });
            if (balance < valueWei + 100_000_000_000_000n) {
                throw new FaucetError(503, "testnet faucet balance temporarily low");
            }
            return this.wallet.sendTransaction({
                account: this.account,
                chain,
                to: recipient,
                value: valueWei,
            });
        };
    }

    get address(): Address {
        return this.account.address;
    }

    status(): FaucetStatus {
        this.rollDayIfNeeded();
        const remaining = this.config.faucetDailyMaxWei > this.spentTodayWei
            ? this.config.faucetDailyMaxWei - this.spentTodayWei
            : 0n;
        return {
            enabled: true,
            faucetAddress: this.account.address,
            dripWei: this.config.faucetDripWei.toString(),
            dailyMaxWei: this.config.faucetDailyMaxWei.toString(),
            remainingDailyWei: remaining.toString(),
            cooldownSeconds: Math.round(this.config.faucetCooldownMs / 1000),
        };
    }

    drip(rawRecipient: string): Promise<FaucetDripResult> {
        const next = this.queue.then(() => this.executeDrip(rawRecipient));
        this.queue = next.catch(() => undefined);
        return next;
    }

    private async executeDrip(rawRecipient: string): Promise<FaucetDripResult> {
        if (!isAddress(rawRecipient)) {
            throw new FaucetError(400, "invalid recipient EVM address");
        }
        const recipient = rawRecipient as Address;
        const key = recipient.toLowerCase();
        const nowMs = this.now();
        this.rollDayIfNeeded();

        const last = this.recipientLastClaim.get(key);
        if (last !== undefined && nowMs - last < this.config.faucetCooldownMs) {
            const waitSec = Math.ceil((this.config.faucetCooldownMs - (nowMs - last)) / 1000);
            throw new FaucetError(429, `recipient cooldown active; retry in ${waitSec}s`);
        }

        const amount = this.config.faucetDripWei;
        if (this.spentTodayWei + amount > this.config.faucetDailyMaxWei) {
            throw new FaucetError(429, "global daily testnet faucet budget reached; resets at 00:00 UTC");
        }

        const txHash = await this.sender(recipient, amount);
        this.spentTodayWei += amount;
        this.recipientLastClaim.set(key, nowMs);
        // Prune stale cooldown entries to bound memory.
        if (this.recipientLastClaim.size > 2000) {
            for (const [k, ts] of this.recipientLastClaim) {
                if (nowMs - ts >= this.config.faucetCooldownMs) this.recipientLastClaim.delete(k);
            }
        }
        const remaining = this.config.faucetDailyMaxWei - this.spentTodayWei;
        return {
            txHash,
            recipient,
            amountWei: amount.toString(),
            remainingDailyWei: remaining.toString(),
        };
    }

    private rollDayIfNeeded(): void {
        const current = utcDayKey(this.now());
        if (current !== this.dayKey) {
            this.dayKey = current;
            this.spentTodayWei = 0n;
        }
    }
}

function utcDayKey(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}
