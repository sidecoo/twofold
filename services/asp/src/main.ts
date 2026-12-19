// Twofold ASP entry point. Configuration comes from the environment (see config.ts).
import { loadConfig } from "./config.js";
import { TestnetFaucet } from "./faucet.js";
import { Indexer } from "./indexer.js";
import { IndexStore } from "./index-store.js";
import { Asp } from "./asp.js";
import { Scheduler } from "./schedule.js";
import { AspServer } from "./server.js";
import { StateStore } from "./state.js";

export interface Running {
    stop(): Promise<void>;
    port: number;
    asp: Asp;
    indexer: Indexer;
    scheduler: Scheduler;
}

export async function start(env: NodeJS.ProcessEnv = process.env, quiet = false): Promise<Running> {
    const config = loadConfig(env);
    const log = (line: string): void => {
        if (!quiet) console.log(`${new Date().toISOString()} [asp] ${line}`);
    };
    const index = new IndexStore(config.dataDir, config.deployment.deploymentBlock);
    const store = new StateStore(config.dataDir, config.deployment.deploymentBlock);
    const asp = await Asp.create(config, index, store, log);
    asp.ingestPending();
    await asp.finishInflight();
    const check = await asp.verifyAgainstChain();
    log(`registry check: ${check.detail}`);

    const indexer = new Indexer(
        config,
        asp.client,
        index,
        (chunk) => asp.onChunk(chunk),
        (newCursor) => asp.onReorg(newCursor),
    );
    await indexer.sync();
    const scheduler = new Scheduler(config, asp, indexer, log);
    const faucet = config.faucetEnabled ? new TestnetFaucet(config) : undefined;
    const server = new AspServer(config, asp, indexer, scheduler, log, faucet);
    await server.listen();
    indexer.start();
    await scheduler.start();
    log(`${config.network} chain ${config.deployment.chainId} listening on ${config.host}:${server.port}, batch mode ${config.batchMode}, epoch ${config.epochBlocks} blocks`);
    return {
        port: server.port,
        asp,
        indexer,
        scheduler,
        stop: async () => {
            scheduler.stop();
            indexer.stop();
            await server.close();
        },
    };
}

const entry = process.argv[1] ?? "";
if (entry.endsWith("main.ts") || entry.endsWith("main.js")) {
    start().catch((error: unknown) => {
        console.error("[asp] fatal", error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
