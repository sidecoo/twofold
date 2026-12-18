import { appendFileSync } from 'node:fs';
import type { RouteLogEntry, RouteLogSink } from './types.ts';

/** One JSON object per line, appended to a file (Node only). */
export class JsonlRouteLog implements RouteLogSink {
  readonly path: string;
  constructor(path: string) {
    this.path = path;
  }
  write(entry: RouteLogEntry): void {
    appendFileSync(this.path, JSON.stringify(entry) + '\n');
  }
}
