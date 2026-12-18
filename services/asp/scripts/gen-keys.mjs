// Generates a throwaway ASP x25519 private key file: node scripts/gen-keys.mjs <out-file>
// Prints only the public key. The file holds the private key and must live outside the repo.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";

import { x25519 } from "@noble/curves/ed25519.js";

const out = process.argv[2];
if (!out) {
    console.error("usage: node scripts/gen-keys.mjs <out-file>");
    process.exit(1);
}
if (existsSync(out)) {
    console.error(`${out} exists, not overwriting`);
    process.exit(1);
}
const priv = randomBytes(32);
writeFileSync(out, `ASP_PRIVATE_KEY=0x${priv.toString("hex")}\n`, { mode: 0o600 });
console.log(`wrote ${out}; public key 0x${Buffer.from(x25519.getPublicKey(priv)).toString("hex")}`);
