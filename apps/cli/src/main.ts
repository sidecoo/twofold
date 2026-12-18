// Twofold CLI entry point: install the process-wide Node egress guard BEFORE anything else.
import { installNodeGuard } from '../../../packages/nym-transport/src/index.ts';

const testDirect = process.argv.includes('--test-direct');
const guard = installNodeGuard({
  setupHosts: ['validator.nymtech.net'],
  tunnelPorts: [9001],
  allowLoopback: testDirect,
});

const { runCli } = await import('./runner.ts');

const res = await runCli(process.argv.slice(2), { existingGuard: guard });
guard.uninstall();
process.exit(res.exitCode);
