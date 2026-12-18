import { Buffer } from 'buffer';

/**
 * Installs the browser `Buffer` polyfill on `globalThis` before any crypto dependency
 * (`@0xbow/privacy-pools-v2-sdk`, `snarkjs`, `circomlibjs`, `viem`) evaluates.
 */
export function ensureBrowserBufferPolyfill(): typeof Buffer {
  const g = globalThis as unknown as {
    Buffer?: typeof Buffer;
    global?: typeof globalThis;
  };
  if (typeof g.global === 'undefined') {
    g.global = globalThis;
  }
  if (typeof g.Buffer === 'undefined') {
    g.Buffer = Buffer;
  }
  return g.Buffer;
}

ensureBrowserBufferPolyfill();
