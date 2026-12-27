# pane-check

`pane-check` is the Node.js CLI for Stellar Contract Display Descriptors. `validate` and `hash` run locally. `init` and `verify` read contract data through Soroban RPC. None of these commands signs or submits transactions.

## Build and try it

Use npm with Node.js 22.12.0 or newer in the 22.x line, or Node.js 24. Run these commands from the repository root. The workspace is named `pane-check` and its binary is built in `packages/cli`.

```sh
npm ci
npm run build -w @pane/core
npm run build -w pane-check
node packages/cli/dist/cli.js --help
node packages/cli/dist/cli.js validate "registry/descriptors/*.json" --strict --json
node packages/cli/dist/cli.js hash registry/descriptors/pane-registry.json
```

The bundled `pane-registry.json` prints digest `59f54a9267fb400d72faee84002e6f20cde31f3ccc9f36ce706725cb50a3c0e5` at this revision. Malformed UTF-8 is rejected. A leading BOM is included in the digest. Changing whitespace or line endings changes the digest.

Use `--help` (`-h`) after a command for its options, or `--version` (`-v`) on its own. All four commands accept `--json`. Only `validate` and `verify` support `--strict`.

## Local checks

Both commands accept one or more file paths, directories or simple globs (`*`, `**`, `?`). Quote patterns so the CLI expands them. Directories include `.json` files recursively. Paths are deduplicated. An unmatched pattern is an error.

| Command | Result |
| --- | --- |
| `validate <path...> [--strict] [--json]` | Checks strict JSON, schema and duplicate field paths. Reports `summary` and `files` with issues and warnings. `--strict` fails on warnings such as a function with no display fields. |
| `hash <path...> [--json]` | Computes SHA-256 over the UTF-8 text without parsing or reformatting JSON. JSON includes `count` and per-file `path`, `sha256` and `bytes`. |

A passing local check establishes neither a match to deployed code nor curator approval. Use `verify` for those checks.

## Generate and verify on Testnet

These shell examples assume you set `CONTRACT_ID` to a Wasm contract ID, `REGISTRY_ID` to the registry contract ID and `CURATOR_KEY` to a trusted curator's public key. Use values for the same network. Both commands require `--contract` and `--network`, and accept `--rpc-url <url>` to override the inferred HTTP(S) endpoint. The parser recognizes `testnet`, `futurenet`, `standalone`, `mainnet` and `public` (an alias for the public network).

```sh
node packages/cli/dist/cli.js init --contract "$CONTRACT_ID" --network testnet
```

`init` resolves the effective Wasm, reads the SEP-48 `contractspecv0` section and validates a starter descriptor against it. It cannot scaffold Stellar Asset Contracts. Review the inferred labels, fields and authorization hints. The generated text has no attestation by default.

Without `--out`, stdout contains the descriptor itself, even with `--json`. Use `--out ./candidate.json` to create parent directories and write the file. **This overwrites any existing contents.** Add `--json` with `--out` for a machine-readable summary on stdout.

To check a reviewed file, supply exactly one descriptor path. The example assumes `./candidate.json` exists.

```sh
node packages/cli/dist/cli.js verify ./candidate.json --contract "$CONTRACT_ID" --network testnet --registry "$REGISTRY_ID" --curator "$CURATOR_KEY" --quorum 1 --json
```

| `verify` option | Effect |
| --- | --- |
| `--curator <G...>` | Repeat for each trusted Ed25519 public key. |
| `--registry <C...>` or `--registry-contract <C...>` | Registry contract. With curators configured, the CLI checks `PANE_REGISTRY_<NETWORK>_CONTRACT_ID` first (`MAINNET` for `public`), then `PANE_REGISTRY_CONTRACT_ID` only for Testnet. An injected environment replaces the process environment. |
| `--quorum <n>` | Positive threshold up to the distinct configured curator count. Defaults to all distinct configured curators. A revocation can veto quorum. |
| `--expected-hash <hex>` | Require a 64-hex SHA-256 of the descriptor text. This is separate from the Wasm hash. |
| `--function <name>` | Require a valid descriptor entry for the named function. |
| `--skip-wasm-inspect` | Skip fetching and inspecting the Wasm binary, including spec-based validation. This weakens the check even if the result says `verified`. |
| `--strict` | Fail on any verification warning, even with `status: "verified"`. |

`verify` uses [`verifyManifest`](../core/README.md). Without both trusted curators and a registry, a matching hash alone cannot produce `verified`. Other statuses are `unverified`, `stale`, `mismatch` and `revoked`. A freshly generated descriptor may be valid and still lack quorum. This command checks the manifest only and never simulates a transaction.

## Automation

| Exit code | Meaning |
| --- | --- |
| `0` | Command succeeded and any requested policy passed. |
| `1` | Validation failed, verification did not reach `verified`, or strict mode rejected warnings. |
| `2` | Usage, input path or runtime error, including thrown RPC errors. |

With `--json`, command errors go to stdout as `{ command, ok: false, error: { code, message } }`. Without it, these errors go to stderr. For a completed validation or verification, use `ok` and the exit code to account for strict mode.

The [repository workflow](../../.github/workflows/pane-check.yml) builds core and the CLI before running the [composite action](../../.github/actions/pane-check/action.yml). It runs `validate` with `descriptors`, `strict` and `report-path` inputs, uploads the `pane-check-report` artifact, writes a step summary and propagates the exit code. Build first to use the local binary. A missing binary stops validation with exit code 2. Supply one path or glob per line, including any spaces in filenames. The action passes each target after `--`.

For a Node ESM integration, `runCli` takes arguments without the executable and script names. It returns output and an exit code without exiting your process.

```js
import { runCli } from "pane-check"

const result = await runCli(["validate", "registry/descriptors", "--json"])
const report = JSON.parse(result.stdout)
console.log(result.exitCode, report.summary ?? report.error)
```

The [entry point](src/index.ts) also exports `runInitCommand`, `runValidateCommand`, `runHashCommand`, `runVerifyCommand`, `computeManifestHash`, `buildStarterDescriptor`, `collectDescriptorWarnings`, argument and path helpers, and report types.
