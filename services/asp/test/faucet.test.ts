import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";

import { loadConfig } from "../src/config.js";
import { FaucetError, TestnetFaucet } from "../src/faucet.js";
import { makeFixture } from "./helpers.js";

describe("TestnetFaucet (global daily budget & per-recipient cooldown)", () => {
    it("enforces per-recipient cooldown and global daily wei cap with UTC day rollover", async () => {
        const fx = makeFixture();
        const faucetKeyFile = join(fx.dataDir, "faucet.key");
        writeFileSync(faucetKeyFile, `FAUCET_PRIVATE_KEY=0x${randomBytes(32).toString("hex")}\n`);

        let nowMs = Date.parse("2026-12-19T12:00:00Z");
        const config = {
            ...fx.config,
            faucetEnabled: true,
            faucetKeyFile,
            faucetDripWei: 5_000_000_000_000_000n,
            faucetDailyMaxWei: 10_000_000_000_000_000n,
            faucetCooldownMs: 600_000,
        };
        const faucet = new TestnetFaucet(config, () => nowMs);
        let seq = 0;
        faucet.sender = async (_recipient: Address, _val: bigint): Promise<Hex> => {
            seq += 1;
            return `0x${seq.toString(16).padStart(64, "0")}` as Hex;
        };

        const r1 = await faucet.drip("0x1111111111111111111111111111111111111111");
        expect(r1.amountWei).toBe("5000000000000000");
        expect(r1.remainingDailyWei).toBe("5000000000000000");

        // Same recipient within cooldown is refused
        await expect(faucet.drip("0x1111111111111111111111111111111111111111")).rejects.toMatchObject({
            status: 429,
        });

        // Invalid address refused with 400
        await expect(faucet.drip("not-an-address")).rejects.toBeInstanceOf(FaucetError);

        // Second recipient drains daily budget
        const r2 = await faucet.drip("0x2222222222222222222222222222222222222222");
        expect(r2.remainingDailyWei).toBe("0");

        // Third recipient hits global daily cap
        await expect(faucet.drip("0x3333333333333333333333333333333333333333")).rejects.toMatchObject({
            status: 429,
        });

        // Next UTC day resets budget
        nowMs = Date.parse("2026-12-20T00:01:00Z");
        const r3 = await faucet.drip("0x3333333333333333333333333333333333333333");
        expect(r3.remainingDailyWei).toBe("5000000000000000");
    });

    it("refuses FAUCET_ENABLED=1 on mainnet chainId 56", () => {
        const fx = makeFixture();
        const mainnetDep = join(fx.dataDir, "mainnet.json");
        writeFileSync(
            mainnetDep,
            JSON.stringify({ ...fx.config.deployment, network: "bsc-mainnet", chainId: 56 }),
        );
        const faucetKeyFile = join(fx.dataDir, "faucet.key");
        writeFileSync(faucetKeyFile, `FAUCET_PRIVATE_KEY=0x${randomBytes(32).toString("hex")}\n`);

        expect(() =>
            loadConfig({
                NETWORK: "bsc-mainnet",
                DEPLOYMENT_FILE: mainnetDep,
                ASP_KEY_FILE: fx.aspKeyFile,
                POSTMAN_KEY_FILE: fx.config.postmanKeyFile,
                FAUCET_ENABLED: "1",
                FAUCET_KEY_FILE: faucetKeyFile,
            }),
        ).toThrow(/chain 97/);
    });
});
