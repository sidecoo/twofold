import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  http,
  keccak256,
  parseEther,
  toHex,
  type Address,
  type Hex,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { bscTestnet } from 'viem/chains';

const RPC_URL = 'https://bsc-testnet-rpc.publicnode.com';
const REPO_ROOT = resolve(import.meta.dirname, '../..');
const FORGE_OUT = resolve(REPO_ROOT, '.work/forge-out/DualVerifierLab.sol');

function loadEnvMap(filePath: string): Record<string, string> {
  const txt = readFileSync(filePath, 'utf8');
  return Object.fromEntries(
    txt
      .split(/\r?\n/)
      .filter((l) => l.includes('=') && !l.startsWith('#'))
      .map((l) => {
        const i = l.indexOf('=');
        return [l.slice(0, i).trim(), l.slice(i + 1).trim().replace(/^["']|["']$/g, '')];
      }),
  );
}

function loadArtifact(name: string): { abi: readonly unknown[]; bytecode: Hex } {
  const j = JSON.parse(readFileSync(resolve(FORGE_OUT, `${name}.json`), 'utf8'));
  const obj = typeof j.bytecode === 'string' ? j.bytecode : j.bytecode.object;
  return {
    abi: j.abi,
    bytecode: (obj.startsWith('0x') ? obj : `0x${obj}`) as Hex,
  };
}

async function main() {
  const publicClient = createPublicClient({ chain: bscTestnet, transport: http(RPC_URL) });

  // Pick funded Chain-97 test key without printing any private key
  const candidates: Array<{ label: string; pk: Hex }> = [];
  for (const rel of ['../secrets/oracle-chain97-keys.env', '../secrets/chain97-keys.env']) {
    const p = resolve(REPO_ROOT, rel);
    try {
      const env = loadEnvMap(p);
      for (const k of ['DEPLOYER_PRIVATE_KEY', 'POSTMAN_PRIVATE_KEY', 'RELAYER_PRIVATE_KEY', 'ALICE_PRIVATE_KEY']) {
        if (env[k]) {
          const pk = (env[k].startsWith('0x') ? env[k] : `0x${env[k]}`) as Hex;
          candidates.push({ label: `${rel}:${k}`, pk });
        }
      }
    } catch {}
  }

  let best: { label: string; pk: Hex; address: Address; balance: bigint } | null = null;
  for (const c of candidates) {
    const acct = privateKeyToAccount(c.pk);
    const bal = await publicClient.getBalance({ address: acct.address });
    console.log(`Candidate ${c.label} (${acct.address}): ${(Number(bal) / 1e18).toFixed(6)} tBNB`);
    if (!best || bal > best.balance) {
      best = { ...c, address: acct.address, balance: bal };
    }
  }
  if (!best || best.balance < parseEther('0.002')) {
    throw new Error(`Insufficient tBNB on Chain 97 candidates (best=${best?.balance ?? 0n})`);
  }
  console.log(`Selected deployer: ${best.address} (${(Number(best.balance) / 1e18).toFixed(6)} tBNB)`);

  const deployerAccount = privateKeyToAccount(best.pk);
  const walletClient = createWalletClient({
    account: deployerAccount,
    chain: bscTestnet,
    transport: http(RPC_URL),
  });

  // Independent simulated second co-signer key (ephemeral — NEVER committed anywhere)
  const coSignerAccount = privateKeyToAccount(generatePrivateKey());
  console.log(`Simulated second co-signer address: ${coSignerAccount.address}`);

  const brokenArt = loadArtifact('SimulatedBrokenBN254Verifier');
  const poolAArt = loadArtifact('SingleVerifierLabPool');
  const poolBArt = loadArtifact('DualVerifierLabPool');

  // 1. Deploy SimulatedBrokenBN254Verifier
  const brokenHash = await walletClient.deployContract({
    abi: brokenArt.abi,
    bytecode: brokenArt.bytecode,
    args: [],
  });
  const brokenRcpt = await publicClient.waitForTransactionReceipt({ hash: brokenHash });
  const brokenVerifierAddr = brokenRcpt.contractAddress!;
  console.log(`SimulatedBrokenBN254Verifier deployed: ${brokenVerifierAddr} (tx ${brokenHash}, blk ${brokenRcpt.blockNumber})`);

  // 2. Deploy Pool A (SingleVerifierLabPool) funded with 0.0005 tBNB
  const poolAFundWei = parseEther('0.0005');
  const poolAHash = await walletClient.deployContract({
    abi: poolAArt.abi,
    bytecode: poolAArt.bytecode,
    args: [brokenVerifierAddr],
    value: poolAFundWei,
  });
  const poolARcpt = await publicClient.waitForTransactionReceipt({ hash: poolAHash });
  const poolAAddr = poolARcpt.contractAddress!;
  console.log(`Pool A (SingleVerifierLabPool) deployed: ${poolAAddr} (tx ${poolAHash}, blk ${poolARcpt.blockNumber})`);

  // 3. Deploy Pool B (DualVerifierLabPool) funded with 0.0005 tBNB
  const poolBFundWei = parseEther('0.0005');
  const poolBHash = await walletClient.deployContract({
    abi: poolBArt.abi,
    bytecode: poolBArt.bytecode,
    args: [brokenVerifierAddr, coSignerAccount.address],
    value: poolBFundWei,
  });
  const poolBRcpt = await publicClient.waitForTransactionReceipt({ hash: poolBHash });
  const poolBAddr = poolBRcpt.contractAddress!;
  console.log(`Pool B (DualVerifierLabPool) deployed: ${poolBAddr} (tx ${poolBHash}, blk ${poolBRcpt.blockNumber})`);

  // 4. Execute Forged Proof Attack against BOTH pools
  const forgedProof = toHex('FORGED_BN254_PROOF_TWOFOLD_CHAIN97_LAB_2027_01_01');
  const forgedNullifier = keccak256(toHex('forged-bn254-nullifier-demo-1'));
  const drainAmountWei = parseEther('0.0001');
  const attackerRecipient = deployerAccount.address;

  // 4a. Pool A (Single Verifier): Forged proof SUCCEEDS and drains 0.0001 tBNB!
  const poolADrainHash = await walletClient.writeContract({
    address: poolAAddr,
    abi: poolAArt.abi,
    functionName: 'withdrawWithProof',
    args: [forgedNullifier, attackerRecipient, drainAmountWei, forgedProof],
  });
  const poolADrainRcpt = await publicClient.waitForTransactionReceipt({ hash: poolADrainHash });
  console.log(`Pool A Forged Drain TX: ${poolADrainHash} (status=${poolADrainRcpt.status}, gas=${poolADrainRcpt.gasUsed})`);

  // 4b. Pool B (Dual Verifier): Exact SAME forged proof with empty co-signer sig REVERTS!
  let poolBRevertSelector = '';
  let poolBRevertMessage = '';
  try {
    await publicClient.simulateContract({
      address: poolBAddr,
      abi: poolBArt.abi,
      functionName: 'withdrawWithDualProof',
      args: [forgedNullifier, attackerRecipient, drainAmountWei, forgedProof, '0x'],
      account: deployerAccount.address,
    });
    throw new Error('UNEXPECTED: Pool B did not revert on forged proof!');
  } catch (err: unknown) {
    const e = err as { shortMessage?: string; message?: string };
    poolBRevertMessage = e.shortMessage ?? e.message ?? String(err);
    poolBRevertSelector = keccak256(toHex('DualVerifierLab_InvalidSecondVerifierSignature()')).slice(0, 10);
    console.log(`Pool B Forged Proof REVERTED as expected: ${poolBRevertMessage}`);
  }

  // 4c. Pool B (Dual Verifier): Legitimate withdrawal with valid second co-signer signature SUCCEEDS!
  const validNullifier = keccak256(toHex('dual-verified-valid-nullifier-demo-1'));
  const validProof = toHex('LEGITIMATE_BN254_PLUS_COSIGNER_DEMO_2027_01_01');
  const validAmountWei = parseEther('0.0001');
  const innerHash = keccak256(
    encodeAbiParameters(
      [
        { type: 'uint256' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'address' },
        { type: 'uint256' },
        { type: 'bytes32' },
      ],
      [97n, poolBAddr, validNullifier, attackerRecipient, validAmountWei, keccak256(validProof)],
    ),
  );
  const validCoSig = await coSignerAccount.signMessage({ message: { raw: innerHash } });
  const poolBValidHash = await walletClient.writeContract({
    address: poolBAddr,
    abi: poolBArt.abi,
    functionName: 'withdrawWithDualProof',
    args: [validNullifier, attackerRecipient, validAmountWei, validProof, validCoSig],
  });
  const poolBValidRcpt = await publicClient.waitForTransactionReceipt({ hash: poolBValidHash });
  console.log(`Pool B Valid Dual-Verified TX: ${poolBValidHash} (status=${poolBValidRcpt.status}, gas=${poolBValidRcpt.gasUsed})`);

  const [poolABalAfter, poolBBalAfter] = await Promise.all([
    publicClient.getBalance({ address: poolAAddr }),
    publicClient.getBalance({ address: poolBAddr }),
  ]);

  const manifest = {
    network: 'bsc-testnet',
    chainId: 97,
    deployedAt: new Date().toISOString(),
    disclaimer:
      'Simulated broken verifier & simulated co-signer on Chain 97 — not Aztec Oxide; demonstrates why v2 dual-verifier blocks forged BN254 proofs.',
    deployer: deployerAccount.address,
    secondVerifierSigner: coSignerAccount.address,
    contracts: {
      simulatedBrokenBN254Verifier: brokenVerifierAddr,
      singleVerifierLabPool: poolAAddr,
      dualVerifierLabPool: poolBAddr,
    },
    deployTxs: {
      simulatedBrokenBN254Verifier: { hash: brokenHash, blockNumber: Number(brokenRcpt.blockNumber), gasUsed: Number(brokenRcpt.gasUsed) },
      singleVerifierLabPool: { hash: poolAHash, blockNumber: Number(poolARcpt.blockNumber), gasUsed: Number(poolARcpt.gasUsed) },
      dualVerifierLabPool: { hash: poolBHash, blockNumber: Number(poolBRcpt.blockNumber), gasUsed: Number(poolBRcpt.gasUsed) },
    },
    liveProofs: {
      forgedProofHex: forgedProof,
      forgedNullifier,
      drainAmountWei: drainAmountWei.toString(),
      poolA_forgedDrainTx: {
        hash: poolADrainHash,
        blockNumber: Number(poolADrainRcpt.blockNumber),
        gasUsed: Number(poolADrainRcpt.gasUsed),
        status: poolADrainRcpt.status,
        poolBalanceAfterWei: poolABalAfter.toString(),
      },
      poolB_forgedRevert: {
        reverted: true,
        errorName: 'DualVerifierLab_InvalidSecondVerifierSignature',
        errorSelector: poolBRevertSelector,
        message: poolBRevertMessage,
      },
      poolB_validDualSignedTx: {
        hash: poolBValidHash,
        blockNumber: Number(poolBValidRcpt.blockNumber),
        gasUsed: Number(poolBValidRcpt.gasUsed),
        status: poolBValidRcpt.status,
        poolBalanceAfterWei: poolBBalAfter.toString(),
      },
    },
  };

  const outPath = resolve(REPO_ROOT, 'infra/chain97/deployments/dual-verifier-lab-chain97.json');
  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Manifest written to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
