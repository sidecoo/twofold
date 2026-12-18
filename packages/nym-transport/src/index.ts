// Node entry: everything, including the process-wide guard. Browser builds resolve index.browser.ts.
export * from './index.browser.ts';
export { installNodeGuard } from './guard-node.ts';
export { JsonlRouteLog } from './node-log.ts';
