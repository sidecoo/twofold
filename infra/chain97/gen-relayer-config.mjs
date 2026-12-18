// Renders relayer.config.template.json for one deployment into .state/<network>/relayer.config.json.
//
// Inputs: deployments/<NETWORK>.json (addresses), env RPC_URL, CHAIN_ID, and the RELAYER address from
// KEYS_FILE (fee receiver). Optional env: CHAIN_NAME, FLAT_FEE_WEI (default 21000), FEE_BPS (default 10).
// The signer key is NOT written: the file carries an all-zero placeholder (an invalid key, so a relayer
// started without the override fails closed) and start-relayer.sh passes the real key through
// SIGNER_PRIVATE_KEY_EVM_<chainId>, which the relayer reads in preference to the file.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
const required = (name) => {
    if (!env[name]) throw new Error(`${name} is not set (source common.sh first)`);
    return env[name];
};

const deployment = JSON.parse(readFileSync(required("DEPLOYMENT_FILE"), "utf8"));
const keyLine = readFileSync(required("KEYS_FILE"), "utf8")
    .split(/\r?\n/)
    .find((line) => line.startsWith("RELAYER_ADDRESS="));
if (!keyLine) throw new Error("RELAYER_ADDRESS missing from KEYS_FILE");

const values = {
    CHAIN_ID: String(deployment.chainId),
    CHAIN_NAME: env.CHAIN_NAME ?? "bsc-testnet",
    RPC_URL: required("RPC_URL"),
    ENTRYPOINT: deployment.contracts.entrypoint,
    PRIVACY_POOL_RELAY: deployment.contracts.privacyPoolRelay,
    POOL_VAULT: deployment.contracts.poolVault,
    FEE_RECEIVER: keyLine.split("=")[1].trim(),
    FLAT_FEE_WEI: env.FLAT_FEE_WEI ?? "21000",
    FEE_BPS: env.FEE_BPS ?? "10",
};

const template = readFileSync(join(here, "relayer.config.template.json"), "utf8");
const rendered = template.replace(/\$\{([A-Z_]+)\}/g, (_, name) => {
    if (!(name in values)) throw new Error(`template placeholder \${${name}} has no value`);
    return values[name];
});
const config = JSON.parse(rendered);
config.chains.evm[0].id = Number(config.chains.evm[0].id);

// Yield (native-mode ppWETH over MockWETH9 as wrapped BNB): only when deploy-yield.sh extended the
// deployment record; YIELD=0 renders the plain native-only config.
const yieldNative = deployment.yield?.native;
if (yieldNative && env.YIELD !== "0") {
    const evm = config.chains.evm[0];
    evm.relay_swaps_contract = deployment.swaps.relaySwaps;
    // The relayer's boot-time yield discovery requires the PPRouter of every "Underlying" share here.
    evm.allowed_processors = [...new Set([...(evm.allowed_processors ?? []), yieldNative.router])];
    evm.supported_assets.push(
        {
            // Ticker "WETH" is what makes the relayer price the wrapped-native underlying 1:1 to gas
            // (quote service isNativeToken); it must use the "Native" quoter. Here it is the wrapped BNB mock.
            address: yieldNative.underlying,
            ticker: "WETH",
            quoter: "Native",
            fee_bps: values.FEE_BPS,
            decimals: yieldNative.underlyingDecimals,
        },
        {
            address: yieldNative.share,
            ticker: "ppWETH",
            quoter: "Underlying",
            underlying: yieldNative.underlying,
            zap: yieldNative.zap,
            fee_bps: values.FEE_BPS,
            decimals: yieldNative.shareDecimals,
        },
    );
}

const out = join(required("STATE_DIR"), "relayer.config.json");
writeFileSync(out, JSON.stringify(config, null, 4) + "\n");
console.log(`wrote ${out}`);
