// Main-thread IGroth16Prover adapter backed by a dedicated same-origin Web Worker.
// Emits live progress ticks so the UI renders an honest native <progress> indicator
// without blocking clicks, animations, or MetaMask prompts.
import type { CircuitInputs, IGroth16Prover, VerificationKey } from '@0xbow/privacy-pools-v2-sdk';
import type { ProverWorkerRequest, ProverWorkerResponse } from '../workers/groth16-prover.worker.ts';

type FullProveOutput = Awaited<ReturnType<IGroth16Prover['fullProve']>>;
type VerifyArgs = Parameters<IGroth16Prover['verify']>;
type ProverRequestBody =
  | Omit<Extract<ProverWorkerRequest, { type: 'fullProve' }>, 'id'>
  | Omit<Extract<ProverWorkerRequest, { type: 'verify' }>, 'id'>
  | Omit<Extract<ProverWorkerRequest, { type: 'clear' }>, 'id'>;

export interface ProvingProgressEvent {
  readonly phase: 'idle' | 'loading-artifacts' | 'witness' | 'proving' | 'done' | 'error';
  readonly message: string;
  readonly elapsedMs: number;
  readonly progressFraction?: number;
}

export class BrowserWorkerProver implements IGroth16Prover {
  private worker: Worker | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      startedAt: number;
    }
  >();
  private readonly onProgress?: (ev: ProvingProgressEvent) => void;

  constructor(opts?: { readonly onProgress?: (ev: ProvingProgressEvent) => void }) {
    this.onProgress = opts?.onProgress;
  }

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL('../workers/groth16-prover.worker.ts', import.meta.url), {
        type: 'module',
      });
      this.worker.addEventListener('message', (ev: MessageEvent<ProverWorkerResponse>) => {
        const msg = ev.data;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        if (msg.type === 'progress') {
          this.onProgress?.({
            phase: msg.stage,
            message: msg.message,
            elapsedMs: Math.round(performance.now() - entry.startedAt),
            progressFraction: msg.stage === 'witness' ? 0.35 : 0.65,
          });
          return;
        }
        this.pending.delete(msg.id);
        if (msg.ok) {
          this.onProgress?.({
            phase: 'done',
            message: `Groth16 proof ready in ${(msg.elapsedMs / 1000).toFixed(1)}s`,
            elapsedMs: msg.elapsedMs,
            progressFraction: 1,
          });
          entry.resolve(msg.value);
        } else {
          this.onProgress?.({
            phase: 'error',
            message: msg.error,
            elapsedMs: Math.round(performance.now() - entry.startedAt),
          });
          entry.reject(new Error(msg.error));
        }
      });
      this.worker.addEventListener('error', (err) => {
        const error = new Error(`Groth16 Worker error: ${err.message || 'unknown'}`);
        for (const entry of this.pending.values()) {
          entry.reject(error);
        }
        this.pending.clear();
      });
    }
    return this.worker;
  }

  private sendRequest<T>(req: ProverRequestBody, transferables: Transferable[] = []): Promise<T> {
    const worker = this.ensureWorker();
    const id = this.nextId++;
    const startedAt = performance.now();
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        startedAt,
      });
      worker.postMessage({ ...req, id } as ProverWorkerRequest, transferables);
    });
  }

  async fullProve(
    input: CircuitInputs,
    wasm: Uint8Array,
    provingKey: Uint8Array,
  ): Promise<FullProveOutput> {
    const wasmCopy = wasm.slice();
    const zkeyCopy = provingKey.slice();
    this.onProgress?.({
      phase: 'proving',
      message: 'Generating Groth16 ZK proof locally in Web Worker (typical 10–40s)…',
      elapsedMs: 0,
      progressFraction: 0.25,
    });
    return this.sendRequest<FullProveOutput>(
      {
        type: 'fullProve',
        input: input as unknown as Record<string, unknown>,
        wasm: wasmCopy,
        provingKey: zkeyCopy,
      },
      [wasmCopy.buffer, zkeyCopy.buffer],
    );
  }

  async verify(
    verificationKey: VerificationKey,
    publicSignals: VerifyArgs[1],
    proof: VerifyArgs[2],
  ): Promise<boolean> {
    return this.sendRequest<boolean>({
      type: 'verify',
      verificationKey,
      publicSignals: publicSignals as readonly string[],
      proof,
    });
  }

  terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    const err = new Error('Groth16 prover worker terminated (session cleared)');
    for (const entry of this.pending.values()) {
      entry.reject(err);
    }
    this.pending.clear();
  }
}
