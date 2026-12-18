// Prints the 4-byte selectors used in egress-manifest.json and src/deny-list.ts. Run: node scripts/gen-selectors.ts
import { toFunctionSelector } from 'viem';
const sigs = [
  'commitments(uint256)', 'spentNullifiers(uint256)', 'nullifyingKeys(address)', 'viewingKeys(address)',
  'isKnownRoot(uint256)', 'assets(address)', 'approvedZaps(address)', 'approvedRouters(address)',
];
for (const s of sigs) console.log(s, toFunctionSelector(s));
