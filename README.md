# Pane v2

Pane helps Stellar wallets and app developers show users what a Soroban transaction will do before they sign. It decodes raw XDR, checks human-readable labels against on-chain contract code and curator attestations, and compares the declared action against simulated ledger effects. Even when Pane refuses to trust a label, it still shows the raw arguments, sub-invocations, balance changes, and warnings.

- **Demo video:** https://youtu.be/jV82Wy_BQV0
- **Testnet registry:** [`CDDYVHJQZ7LVMYD32AY3UR7DPUBZNTWCZ6GLFUOLKPGGWGG5HUSLJKQS`](https://stellar.expert/explorer/testnet/contract/CDDYVHJQZ7LVMYD32AY3UR7DPUBZNTWCZ6GLFUOLKPGGWGG5HUSLJKQS) (deployed at ledger `6448443`, Wasm `c6390101d64a01dab1ffff10ee8fe621ee7387700e24c6c6b346d8ab9c4d03ef`)

## Try it in 60 seconds

Open the [live preview](https://pane-v2.vercel.app/preview), choose **Hidden extra action**, and check the **v2 Clear-Signing Card**. This simulated sample shows **Intent Mismatch** and lists the unexpected call.

**On-chain Testnet proof:** [Pane registry attestation](https://stellar.expert/explorer/testnet/tx/8cbf41a15ad7f3c62a2fc2562c58a26320ddd272227c4c9fb9d2142579e2fe18) and [Trustless Work escrow attestation](https://stellar.expert/explorer/testnet/tx/5bf1fa9acc0c0150ba2ebd85cf35ae6dae80a63f410cb3660dadddd1e9feeb13).

## Background (v1 to v2)

Pane v1 was built on December 20, 2026 during the same hackathon window and submitted in a separate repository: [NotAditya01/Pane](https://github.com/NotAditya01/Pane). Development on Pane v2 continued directly from v1 commit `097bef2` starting December 22, 2026.

v1 translated Soroban calls into plain English with a basic registry lookup. v2 expands that into a full clear-signing stack:

- On-chain curator key rotation (`rotate_key`), revocation (`revoke`, `revoke_rotated`), cycle guards, and TTL extension in `contracts/pane-registry`
- Multi-curator quorum checks with revocation veto precedence
- Simulation reconciliation ("Simulation Lie Detector") that compares descriptor intent against simulated Soroban state and balance diffs, including exact SAC burn checks
- Wasm binary and SEP-48 interface inspection, plus CAP-84 muxed contract addresses and CAP-85 external executable refs
- Browser-pure `@pane/core`, React UI and guarded signer in `@pane/react`, the `pane-check` CLI and pinned GitHub Action, and the Studio descriptor workbench

## Packages and architecture

| Component | Path | Responsibility |
| --- | --- | --- |
| Registry contract | [`contracts/pane-registry`](contracts/pane-registry) | Soroban Rust contract storing curator attestations, key rotations, and revocations |
| Core engine | [`@pane/core`](packages/core/README.md) | Browser-pure XDR decoding, Wasm/SEP-48 inspection, quorum resolution, simulation diffing, and `createGuardedSigner` |
| React UI | [`@pane/react`](packages/react/README.md) | `<PaneCard>`, `<PanePreviewModal>`, and `usePanePreview` hook |
| Developer CLI | [`pane-check`](packages/cli/README.md) | Initialize, hash, validate, and verify descriptor JSON locally or in CI |
| Web workbench | [`src/`](src) | Next.js app hosting `/preview`, `/studio`, `/registry`, and `/api/*` |

## Live Testnet attestations

Two descriptors are attested on Stellar Testnet by curator `GAMVHCVOOI52NWRB5XZVEP25IDVZ6WZEAD4LEGUOS4C5B4EBVSCXJE74` (`pane-testnet`):

- `registry/descriptors/pane-registry-v2.json` at ledger `6464698` (tx `8cbf41a1`)
- `registry/descriptors/trustless-work-escrow.json` at ledger `6464700` (tx `5bf1fa9a`)

`reflector-oracle.json` is intentionally not attested because its descriptor still holds a placeholder Wasm hash (`0000...0003`).

## Run locally

Use npm with Node.js 22.12.0+ (22.x line) or Node.js 24, as required by `@stellar/stellar-sdk` v17.5. Build the local workspaces from the repository root before starting the app:

```sh
npm ci
npm run build -w @pane/core
npm run build -w @pane/react
npm run build -w pane-check
node packages/cli/dist/cli.js validate "registry/descriptors/*.json"
npm run dev
```

Open [http://localhost:3000/preview](http://localhost:3000/preview) (or [https://pane-v2.vercel.app/preview](https://pane-v2.vercel.app/preview)) and switch from **Plain-English view** to **v2 Clear-Signing Card**. The four built-in Testnet fixtures use simulated registry or execution data so you can inspect each security state without live funds:

1. **Unlimited token access:** reaches `verified` while flagging infinite allowance and distant expiry warnings.
2. **Hidden extra action:** triggers `intent_mismatch` and exposes the undeclared invocation.
3. **Revoked label demo:** toggle **Simulate revocation** and click **Try Wallet Sign Gate** to test the signing guard. This dry run uses a mock signer and broadcasts nothing.

Other routes in the app:

- **Studio (`/studio`):** edit descriptor JSON and validate it against a live Testnet contract interface.
- **Registry (`/registry`):** browse bundled descriptors and inspect each Wasm hash. Entries in [the catalog](registry/index.ts) are lookup data only; inclusion carries no trust on its own.

## Preview API (`/api/preview`)

From the app origin, send a base64 Soroban transaction envelope or SEP-43 authorization preimage as `txXdr`. Use test data you are comfortable sharing with the server and its RPC provider, since simulation forwards the transaction to RPC.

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

[`POST /api/preview`](src/app/api/preview/route.ts) accepts `network` (defaults to `testnet`), optional `descriptorJson` as the original JSON string, and booleans `skipSimulation`, `skipWasmInspect`, and `demoRevoked` (all default to `false`). Each input string is capped at 200,000 characters. Keep both checks enabled when reviewing real transactions; `demoRevoked` only affects the fourth Testnet fixture.

A 200 response returns `{ preview, demo, simulatedFixture }`. Exact Testnet fixture matches set `demo` to their zero-based index and `simulatedFixture` to `true`; all other requests return `null` and `false`. Invalid inputs or preview errors return HTTP 400 with `{ error }`. Always check `preview.status` inside a 200 response.

Big integers serialize on the wire as `{ "__paneBigInt": "123" }` and SDK `scVal` values serialize as base64. Call [`parsePanePreview` or `revivePanePreview`](src/lib/preview-wire.ts) in the app to restore big integers before rendering `<PaneCard>`. [`POST /api/describe`](src/app/api/describe/route.ts) returns a separate description and risk report.

## Interpreting `preview.status` and signing gates

| `preview.status` | Meaning |
| --- | --- |
| `verified` | Quorum attestation, Wasm hash, and simulation checks passed. Still review omitted parameters, warnings, and balance diffs, since ledger state can shift before inclusion. |
| `unverified` | Evidence is incomplete. Inspect the raw call and check descriptor coverage, quorum, and simulation output. |
| `stale` | Contract code or ledger evidence has drifted. Resolve the current executable and refresh the preview. |
| `intent_mismatch` | Descriptor claims conflict with the call arguments or simulated effects. |
| `revoked` | A trusted curator vetoed the descriptor. Discard the label. |

Outside `verified`, `buildPreview` falls back to raw output. Both `createGuardedSigner` and `<PanePreviewModal>` require a `verified`, described preview less than 30 seconds old; errors, expiry, and restoration requirements block confirmation, and `blockOn` can only tighten that policy. `onPreview` must return literal `true` to approve (missing or `void` return values cancel). The React hook clears stale previews while disabled, refreshing, or after errors. Pane never broadcasts transactions; the guarded signer only calls the signing callback you provide when policy allows.

For custom Wasm contracts, the server uses `descriptorJson` or looks up a bundled candidate by effective Wasm hash. Recognized Stellar Asset Contracts (SACs) use built-in descriptions. A matching descriptor digest alone never proves transaction intent.

## Testnet configuration

The app ships with [Testnet defaults](src/lib/contracts.ts). Until enough trusted curators attest the exact descriptor bytes for a contract's active Wasm hash, custom calls stay `unverified`.

Override defaults in `.env.local` with `STELLAR_TESTNET_RPC`, `PANE_REGISTRY_CONTRACT_ID`, and `PANE_TESTNET_TRUSTED_CURATORS` (comma-separated public keys). `NEXT_PUBLIC_PANE_REGISTRY_CONTRACT_ID` and `PANE_TRUSTED_CURATORS` are also read as fallbacks. Use public identifiers only. Direct `@pane/core` callers pass their own trust configuration.

## Verification and tests

After building the workspaces, run the full check suite from the repository root:

```sh
npm run typecheck
npm test
npm exec -- vitest run --config registry/vitest.config.ts
npm run build
```

Each package also exposes its own `typecheck` and `test` script (`npm test --workspaces`). Build `pane-check` separately for CLI checks and [descriptor CI](.github/workflows/pane-check.yml). With Rust and Cargo installed, `cargo test --locked` inside `contracts/pane-registry` runs the 17 Soroban contract tests.

## Current limitations

- **Testnet only:** The registry contract and attestations live on Stellar Testnet. No Mainnet deployment or Mainnet curator set exists yet.
- **Wallet extension UI:** Real Ed25519 signing against live Testnet RPC and on-chain attestations has been verified programmatically through `createGuardedSigner` (approve, cancel, and tamper paths, without broadcasting). Interactive browser-extension popup signing (such as Freighter) has not been automated in CI.
- **Historical descriptor bytes:** The two Aquarius descriptors and Trustless Work escrow keep their original attested digests; untagged amounts cannot authorize spending. Any revised descriptor needs independent interface checks (distinguishing debits from output minima) and fresh curator attestations. The DeFindex vault descriptor references the vault address for underlying amounts and should be treated as reference material until underlying assets are resolved separately from share balances.
- **Unattested oracle entry:** `reflector-oracle.json` uses a placeholder Wasm hash and is excluded from on-chain attestation.
- **Plain-English view vs v2 Card:** Plain view checks descriptor bytes against direct curator lookups without following key rotation or quorum rules. Use the v2 preview pipeline for rotation-aware verification and raw fallback checks.