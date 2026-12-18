import { describe, expect, it } from "vitest";

import { evaluate } from "../src/rules.js";
import { nextSlot, slotAtOrBefore } from "../src/schedule.js";
import { makeFixture } from "./helpers.js";

const entry = { leaf: "1", block: 100, depositor: "0xAbC0000000000000000000000000000000000001", asset: "0x0", value: "5000" };

describe("rules v1", () => {
    const config = makeFixture({ DENYLIST: "0xabc0000000000000000000000000000000000001" }).config;
    const clean = { ...entry, depositor: "0x1111111111111111111111111111111111111111" };

    it("R1: 15 confirmations counts the deposit block as the first", () => {
        expect(evaluate(clean, config, 113, 1n).kind).toBe("defer"); // 14 confirmations
        expect(evaluate(clean, config, 114, 1n).kind).toBe("approve"); // 15 confirmations
    });
    it("R2: denylist is case-insensitive and rejects", () => {
        expect(evaluate(entry, config, 500, 1n)).toEqual({ kind: "reject", rule: "R2" });
    });
    it("R3: below the pool minimum rejects, at the minimum approves", () => {
        expect(evaluate(clean, config, 500, 5001n)).toEqual({ kind: "reject", rule: "R3" });
        expect(evaluate(clean, config, 500, 5000n).kind).toBe("approve");
    });
    it("a denylisted deposit is not decided before R1 holds", () => {
        expect(evaluate(entry, config, 105, 1n).kind).toBe("defer");
    });
});

describe("batch slots", () => {
    it("scheduled: fixed UTC hours every 6 h", () => {
        const config = makeFixture({ BATCH_MODE: "scheduled" }).config;
        const now = new Date("2026-12-19T07:30:00Z");
        expect(slotAtOrBefore(config, now).toISOString()).toBe("2026-12-19T06:00:00.000Z");
        expect(nextSlot(config, now).toISOString()).toBe("2026-12-19T12:00:00.000Z");
        expect(nextSlot(config, new Date("2026-12-19T19:00:00Z")).toISOString()).toBe("2026-12-20T00:00:00.000Z");
        expect(slotAtOrBefore(config, new Date("2026-12-19T00:00:00Z")).toISOString()).toBe("2026-12-19T00:00:00.000Z");
    });
    it("demo: every 10 minutes on the wall clock", () => {
        const config = makeFixture({ BATCH_MODE: "demo" }).config;
        const now = new Date("2026-12-19T07:34:10Z");
        expect(slotAtOrBefore(config, now).toISOString()).toBe("2026-12-19T07:30:00.000Z");
        expect(nextSlot(config, now).toISOString()).toBe("2026-12-19T07:40:00.000Z");
    });
});
