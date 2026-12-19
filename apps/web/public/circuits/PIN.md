# Pinned Groth16 Circuit Artifacts (SHA-256 Verified at Runtime)

Redistributed unmodified from `0xbow-io/privacy-pools-v2-monorepo` commit `c06c4b984da848cf517ee4a3e9b933d3188c06e0` (`packages/circuits`, **GPL-3.0-or-later**).
Every WASM, proving key (including chunked `transact_2x1` / `transact_2x2` zkeys), and verification key is fetched, reassembled, and SHA-256 verified by `VerifiedFetchCircuitArtifacts` against the build-time bundled `manifest.json` before passing verified buffers to the dedicated `groth16-prover.worker.ts` Web Worker (`snarkjs`, **GPL-3.0-or-later**).
Binary `.wasm`, `.zkey*`, and `corresponding-source.tar.gz` artifacts are excluded from git (`.gitignore`) and generated into `apps/web/public/circuits/` by `npm run stage:circuits` for same-origin static hosting.

| Circuit | WASM (bytes) | WASM SHA-256 | Proving Key (bytes) | Full ZKey SHA-256 |
|---|---:|---|---:|---|
| `deposit` | 2,337,270 | `833e7b3c44a900a9…` | 1,234,244 | `e6fb5283c7b7511b…` |
| `ragequit` | 3,085,620 | `95108046f922d9cb…` | 6,135,282 | `044abe871b1b79fe…` |
| `transact_1x1` | 3,239,462 | `bd13ab4130320f09…` | 18,144,961 | `e92ad88f417c034f…` |
| `transact_1x2` | 3,247,355 | `71ffcdc53e5808c8…` | 18,776,273 | `996b738388d50b8e…` |
| `transact_2x1` | 3,339,833 | `a1fa16ad0824fe40…` | 27,073,730 (2 chunks < 15 MiB) | `3afe537fd4762cb6…` |
| `transact_2x2` | 3,347,663 | `578a1241233edffb…` | 27,706,906 (2 chunks < 15 MiB) | `2083cba8cbeba5eb…` |

- **Corresponding Source Archive:** `corresponding-source.tar.gz` (26,261 bytes, SHA-256 `2f1ba8939a5a314bd74d697a5752da13014dc0edec95c7303d24e4e4f3bf8ac1`)
- **Machine-Readable Manifest:** `manifest.json`
