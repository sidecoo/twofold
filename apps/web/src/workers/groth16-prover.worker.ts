// Dedicated same-origin Web Worker for client-side Groth16 proving.
// Uses snarkjs `{ singleThread: true }` so zero SharedArrayBuffer / COOP / COEP headers
// are needed (preserving MetaMask / EIP-1193 popup compatibility) while keeping the main UI thread
// responsive during 10-40s proof generation.
import { Buffer } from 'buffer';
import { groth16 } from 'snarkjs';

// Ensure Buffer global exists in Worker scope for snarkjs/ffjavascript helpers.
if (typeof (globalThis as unknown as { Buffer?: unknown }).Buffer === 'undefined') {
  (globalThis as unknown as { Buffer: typeof Buffer }).Buffer = Buffer;
}

export type ProverWorkerRequest =
  | {
      readonly id: number;
      readonly type: 'fullProve';
      readonly input: Record<string, unknown>;
      readonly wasm: Uint8Array;
      readonly provingKey: Uint8Array;
    }
  | {
      readonly id: number;
      readonly type: 'verify';
      readonly verificationKey: unknown;
      readonly publicSignals: readonly string[];
      readonly proof: unknown;
    }
  | {
      readonly id: number;
      readonly type: 'clear';
    };

export type ProverWorkerResponse =
  | {
      readonly id: number;
      readonly type: 'progress';
      readonly stage: 'witness' | 'proving';
      readonly message: string;
    }
  | {
      readonly id: number;
      readonly type: 'result';
      readonly ok: true;
      readonly value: unknown;
      readonly elapsedMs: number;
    }
  | {
      readonly id: number;
      readonly type: 'result';
      readonly ok: false;
      readonly error: string;
    };

interface WorkerGlobalLike {
  postMessage(message: ProverWorkerResponse): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent<ProverWorkerRequest>) => void): void;
}

const workerSelf = globalThis as unknown as WorkerGlobalLike;

workerSelf.addEventListener('message', async (ev: MessageEvent<ProverWorkerRequest>) => {
  const req = ev.data;
  const startedAt = performance.now();

  if (req.type === 'clear') {
    workerSelf.postMessage({ id: req.id, type: 'result', ok: true, value: true, elapsedMs: 0 });
    return;
  }

  try {
    if (req.type === 'fullProve') {
      workerSelf.postMessage({
        id: req.id,
        type: 'progress',
        stage: 'witness',
        message: 'Computing witness & running Groth16 prover in isolated Web Worker…',
      });
      const wasmCopy = new Uint8Array(req.wasm);
      const zkeyCopy = new Uint8Array(req.provingKey);
      try {
        // snarkjs 0.7.5 supports optional 5th param `singleThreadOption` (`{ singleThread: true }`).
        const result = await (
          groth16.fullProve as (
            input: Record<string, unknown>,
            wasmFile: Uint8Array,
            zkeyFile: Uint8Array,
            logger?: unknown,
            wtnsCalcOptions?: unknown,
            proverOptions?: { singleThread?: boolean },
          ) => Promise<{ proof: unknown; publicSignals: string[] }>
        )(req.input, wasmCopy, zkeyCopy, undefined, undefined, { singleThread: true });
        workerSelf.postMessage({
          id: req.id,
          type: 'result',
          ok: true,
          value: result,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
      } finally {
        wasmCopy.fill(0);
        zkeyCopy.fill(0);
      }
      return;
    }

    if (req.type === 'verify') {
      const ok = await groth16.verify(req.verificationKey as never, req.publicSignals as string[], req.proof as never);
      workerSelf.postMessage({
        id: req.id,
        type: 'result',
        ok: true,
        value: ok,
        elapsedMs: Math.round(performance.now() - startedAt),
      });
    }
  } catch (err) {
    workerSelf.postMessage({
      id: req.id,
      type: 'result',
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
});
