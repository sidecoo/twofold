import type { ILogger } from '@0xbow/privacy-pools-v2-sdk';

const noop = () => {};

/**
 * Silent SDK logger: disables debug/info/warn/error output so SDK internals never emit
 * note commitments, addresses, or debug traces to stdout/stderr.
 */
export const SILENT_LOGGER: ILogger = {
  level: 'silent',
  child() {
    return SILENT_LOGGER;
  },
  debug: noop,
  info: noop,
  warn: noop,
  error: noop,
  fatal: noop,
};
