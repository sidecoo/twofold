// Browser-only stub for unreachable Node-only branches (e.g. ChainMirror FileStore).
export function readFile(): never {
  throw new Error('node:fs/promises is unavailable in browser builds; use MemoryStore or IndexedDBStore');
}
export function writeFile(): never {
  throw new Error('node:fs/promises is unavailable in browser builds; use MemoryStore or IndexedDBStore');
}
export function mkdir(): never {
  throw new Error('node:fs/promises is unavailable in browser builds; use MemoryStore or IndexedDBStore');
}
export function rename(): never {
  throw new Error('node:fs/promises is unavailable in browser builds; use MemoryStore or IndexedDBStore');
}
export function rm(): never {
  throw new Error('node:fs/promises is unavailable in browser builds; use MemoryStore or IndexedDBStore');
}
export function dirname(p: string): string {
  return p;
}
export default { readFile, writeFile, mkdir, rename, rm, dirname };
