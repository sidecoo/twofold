import type { ContextRole } from '../../../packages/nym-transport/src/index.ts';

export interface ParsedCliArgs {
  readonly role?: ContextRole;
  readonly action?: string;
  readonly flags: Record<string, string | boolean>;
  readonly help: boolean;
}

export const CLI_HELP = `twofold — Twofold privacy wallet CLI (one network context per process)

Usage:
  twofold <context> <action> [options]

Contexts (each runs in its own process with a distinct Nym tunnel & exit IP):
  deposit   register | shield | yield-deposit | ragequit | sync | balance | notes | approval | request-create
  spend     sync | balance | notes | approval | transfer | stealth-pay | stealth-scan |
            request-create | request-verify | request-pay | withdraw | cold-withdraw |
            yield-withdraw | yield-quote | yield-preview-redeem | histogram
  readonly  mainnet | histogram

Common options:
  --profile <bsc-testnet|bsc-mainnet-readonly>   Chain profile (default: bsc-testnet; readonly defaults to bsc-mainnet-readonly)
  --deployment <path>                            Deployment JSON file (for bsc-testnet)
  --rpc-url <url>                                RPC URL override
  --asp-url <url>                                ASP URL
  --relayer-url <url>                            Relayer URL
  --epoch-blocks <n>                             Public epoch size (default: 10000)
  --circuits-dir <path>                          Local Groth16 circuit artifacts directory
  --state-dir <path>                             Local CLI state directory (default: .twofold-state)
  --route-log <path>                             JSONL route log path (default: <state-dir>/route-<context>.jsonl)
  --key-env <VAR>                                Environment variable holding the 32-byte private key
  --keys-file <path> --key-name <NAME>           Read key from env-format keys file (never printed)
  --passphrase-env <VAR>                         Passphrase env var for SDK at-rest encryption
  --preferred-gateway <id>                       Preferred Nym entry gateway
  --test-direct                                  TEST-ONLY: direct HTTP backend for local chain-97 fork (never use on public chains)
  --test-exit-ip <ip>                            TEST-ONLY: simulated exit IP when using --test-direct
  --help                                         Show this help message
`;

export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i]!;
    if (tok === '-h' || tok === '--help') {
      help = true;
      continue;
    }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      if (eq !== -1) {
        flags[tok.slice(2, eq)] = tok.slice(eq + 1);
      } else {
        const key = tok.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
      continue;
    }
    positional.push(tok);
  }

  const roleRaw = positional[0];
  const role =
    roleRaw === 'deposit' || roleRaw === 'spend' || roleRaw === 'readonly'
      ? roleRaw
      : undefined;
  const action = positional[1];

  return { role, action, flags, help };
}

export function flagStr(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}

export function flagBool(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true || flags[name] === 'true' || flags[name] === '1';
}

export function requireFlag(flags: Record<string, string | boolean>, name: string): string {
  const v = flagStr(flags, name);
  if (!v) throw new Error(`missing required flag --${name}`);
  return v;
}
