# Pane v2

Pane previews Stellar Soroban transactions before a wallet prompt. It decodes XDR, checks display labels against contract code and curator attestations, and compares the declared call with simulated effects. You can inspect the arguments, authorizations, balance changes and warnings even when Pane withholds a label.

| Task | Package |
| --- | --- |
| Preview XDR or wrap a wallet callback | [`@pane/core`](packages/core/README.md) |
| Add a review card or confirmation dialog | [`@pane/react`](packages/react/README.md) |
| Generate, validate, hash or verify a descriptor | [`pane-check`](packages/cli/README.md) |

## Run from this checkout

Use npm with Node.js 22.12.0 or later in the 22.x line, or Node.js 24. The locked Stellar SDK requires at least 22.12.0. From the repository root, build the local workspaces before importing them or starting the dev server.

```sh
npm ci
npm run build -w @pane/core
npm run build -w @pane/react
npm run build -w pane-check
node packages/cli/dist/cli.js validate "registry/descriptors/*.json"
npm run dev
```

Open [the preview workbench](http://localhost:3000/preview) and switch from **Plain-English view** to **v2 Clear-Signing Card**. The four Testnet examples use simulated registry or execution data. They provide no evidence of a current deployment.

1. Select **Unlimited token access**. The card can show `verified` alongside infinite allowance and distant expiry warnings.
2. Select **Hidden extra action** to see `intent_mismatch` and inspect the raw invocation.
3. Select **Revoked label demo** and toggle **Simulate revocation**. Use **Try Wallet Sign Gate** to see how the guard responds. This dry run uses a simulated signer and produces no signature or broadcast.

- [Studio](http://localhost:3000/studio) lets you edit descriptor JSON and check it against an available contract interface.
- [Registry](http://localhost:3000/registry) lists bundled descriptors. Select a Wasm hash for details. Entries in [the catalog](registry/index.ts) are lookup data. Inclusion alone conveys no trust.

## Preview through the local app

From a browser on the app origin, pass a base64 transaction envelope or SEP-43 authorization preimage as `txXdr`. Use test data you can share with the server and its RPC provider. Simulation can send the transaction to that provider.

```js
async function previewTestnet(txXdr) {
  const response = await fetch("/api/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txXdr, network: "testnet" }),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error)
  if (body.simulatedFixture) throw new Error("Demo data only")
  const { status, intent, warnings } = body.preview
  return { status, intent, warnings }
}
```

[`POST /api/preview`](src/app/api/preview/route.ts) accepts `network` (defaults to `testnet`), optional `descriptorJson` as the original JSON **string**, and boolean `skipSimulation`, `skipWasmInspect` and `demoRevoked` (all default to `false`). Each input string for XDR or descriptor text is limited to 200,000 characters. Leave both checks enabled for review. The revocation switch applies only to the fourth Testnet fixture.

Success returns `{ preview, demo, simulatedFixture }`. An exact Testnet fixture match sets `demo` to its zero-based index and `simulatedFixture` to `true`. Other requests return `null` and `false` for those fields. Input or preview failures return HTTP 400 with `{ error }`. Check the status **inside** a successful response.

The wire format tags big integers as `{ "__paneBigInt": "123" }` and encodes SDK `scVal` values as base64. Use [`parsePanePreview` or `revivePanePreview`](src/lib/preview-wire.ts) in this app to restore big integers before rendering the card. The helpers leave encoded `scVal` strings intact. The [`/api/describe` route](src/app/api/describe/route.ts) returns a separate description and risk report.

## Interpret a preview

| `preview.status` | What to check |
| --- | --- |
| `verified` | Review the described call, omitted parameters, warnings and simulated changes. Execution can still differ as ledger state changes. |
| `unverified` | Evidence is incomplete. Inspect raw data and check descriptor coverage, quorum and simulation results. |
| `stale` | Code or ledger evidence has drifted. Resolve the current executable and refresh the preview. |
| `intent_mismatch` | Inspect the conflicting descriptor, arguments or simulated effects before proceeding. |
| `revoked` | A curator vetoed the descriptor. Discard the label. |

Outside `verified`, `buildPreview` uses raw fallback. The signer and modal require a verified, described preview younger than 30 seconds. Errors, expiry and restoration requirements block confirmation. `blockOn` can only restrict approval further. The signer requires literal `true` from `onPreview`. Missing or void consent cancels. The React hook hides old results while disabled, refreshing or after failure. The app and preview library do not submit transactions. The optional guarded signer calls the signing function you supply when policy permits.

For custom Wasm, the server uses `descriptorJson` or looks up a bundled candidate by effective Wasm hash. Verification depends on the selected network, RPC, registry and trusted curators. Recognized Stellar Asset Contracts use built-in descriptions. A matching descriptor digest alone cannot establish transaction intent.

### Testnet configuration

The app has [Testnet defaults](src/lib/contracts.ts). A configured registry may be empty. Until enough curators attest the exact descriptor for the current Wasm, custom calls cannot reach `verified` through that registry.

To override the defaults, set `STELLAR_TESTNET_RPC`, `PANE_REGISTRY_CONTRACT_ID` and `PANE_TESTNET_TRUSTED_CURATORS` (comma-separated public addresses) in `.env.local` as needed. The server also accepts `NEXT_PUBLIC_PANE_REGISTRY_CONTRACT_ID` and `PANE_TRUSTED_CURATORS` as fallbacks. Use public identifiers only. Direct SDK callers supply their own trust settings.

## Development checks

After building the workspaces, run these from the root.

```sh
npm run typecheck
npm test
npm exec -- vitest run --config registry/vitest.config.ts
npm run build
```

The root typecheck covers the app. Each package also has a `typecheck` script. The root production build rebuilds core and React before Next.js. Build `pane-check` separately for CLI smoke tests and [descriptor CI](.github/workflows/pane-check.yml). With Rust and Cargo installed, `cargo test` runs the [registry contract](contracts/pane-registry) tests.

## Historical descriptor limits

The two Aquarius descriptors and Trustless Work escrow retain their original digests. Untagged amounts cannot authorize spending. Before issuing a successor, check the actual interface and distinguish debits (`spend`) from output minima (`output`). The DeFindex vault example uses the vault address for underlying amounts. Treat it as reference material only. Resolve underlying assets independently and reserve `self` for shares before using a new version. Any revised bytes require separate curator review and fresh attestations.

Plain view compares descriptor bytes with direct curator lookups. It does not follow key rotation or establish quorum. Use the v2 preview for the rotation-aware result and check every call for raw fallback.
