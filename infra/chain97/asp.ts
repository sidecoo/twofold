// Runs the upstream mock ASP (packages/mock-asp) against deployments/<NETWORK>.json.
//
// Same wiring as upstream's `start:evm` CLI plus what that CLI leaves out:
//  - an event snapshot that ends at the deploy block (EvmDeploymentSnapshotSource), so the SDK's
//    discovery never falls back to a from-genesis eth_getLogs scan that neither a fork nor a public
//    BSC RPC can serve;
//  - the postman key read from KEYS_FILE (DEPLOYER holds POSTMAN_ROLE on this deployment);
//  - fork mode (retries + evm_mine nudges) only on an anvil fork; on public chain 97 every root
//    update is one plain transaction.
// The association set lives in memory: restarting the ASP forgets approved labels (see DAY1 notes).
//
// Admin API (operator only, bind stays on 127.0.0.1 unless ASP_HOST says otherwise):
//   POST /admin/approve-label {"label":"0x..."}   approve a deposit label and publish the new root
//   GET  /admin/state
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { ASP_PORT, IS_FORK, PP_MONOREPO, RPC_URL, loadDeployment, readKey } from "./lib/env.js";

const MOCK_ASP_SRC = join(PP_MONOREPO, "packages/mock-asp/src/evm.ts");

async function main(): Promise<void> {
    const deployment = loadDeployment();
    const { startEvmMockAsp, EvmDeploymentSnapshotSource } = await import(pathToFileURL(MOCK_ASP_SRC).href);

    const server = await startEvmMockAsp({
        rpcUrl: RPC_URL,
        chainId: deployment.chainId,
        aspRegistryAddress: deployment.contracts.aspRegistry,
        entrypointAddress: deployment.contracts.entrypoint,
        signer: { kind: "privateKey", privateKey: readKey("DEPLOYER_PRIVATE_KEY") },
        forkMode: IS_FORK,
        eventSource: new EvmDeploymentSnapshotSource({
            chainId: deployment.chainId,
            deploymentBlock: deployment.deploymentBlock,
        }),
        seedPublishedRoot: true,
        host: process.env.ASP_HOST ?? "127.0.0.1",
        port: ASP_PORT,
        log: (line: string) => console.log(`${new Date().toISOString()} ${line}`),
    });
    console.log(`[asp] ${deployment.network} chain ${deployment.chainId} registry ${deployment.contracts.aspRegistry}`);
    console.log(`[asp] listening on ${server.url}, public key ${server.publicKeyHex}`);
}

main().catch((error: unknown) => {
    console.error("[asp] fatal", error);
    process.exit(1);
});
