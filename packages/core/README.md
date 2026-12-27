# @pane/core

Use `buildPreview` to review a Soroban transaction. Use `verifyManifest` when you have a descriptor and a contract ID but no transaction. For local parsing alone, use `decodeXdr` and `validateDescriptor`.

From the repository root, run `npm ci` and `npm run build -w @pane/core` with Node.js 22.12.0 or newer in the 22.x line, or Node.js 24. The package exposes ESM, CommonJS and TypeScript declarations at `@pane/core`. Its peer dependency is `@stellar/stellar-sdk` `^17.5.0`.

## Preview a Testnet call

Supply the original base64 XDR, exact descriptor text, registry contract ID and trusted curator addresses. Choose the registry and curators independently of the descriptor source. This example uses the SDK network **passphrase** and the default Testnet RPC.

```ts
import { buildPreview, type PanePreview } from "@pane/core"
import { Networks } from "@stellar/stellar-sdk"

export async function review(
  xdr: string,
  manifest: string,
  registryContractId: string,
  curators: string[],
): Promise<PanePreview> {
  const preview = await buildPreview({
    xdr,
    networkPassphrase: Networks.TESTNET,
    manifest,
    registryContractId,
    curators,
  })
  console.log(preview.status, preview.intent, preview.warnings)
  return preview
}
```

Handle rejection separately from a returned status. Invalid XDR and some RPC or configuration failures can throw. A returned preview includes `raw`, `stateChanges`, `authTree` and `checkedAt`. Inspect `verification`, `quorumReport`, `simulation` and `latestLedger` when present. Native results can contain `bigint` and SDK objects.

- `xdr` accepts a transaction envelope (including fee bumps) or SEP-43 authorization preimage. The summary focuses on the first decoded invocation. Review the full operation list, authorizations and `intent.omittedParameterCount`.
- `manifest` takes precedence over `registryUrl`. With a URL, core requests `<registryUrl>/<effectiveWasmHash>.json`. The app's `/api/registry` returns an array instead. Pass a matching entry's `json` string as `manifest`.
- `rpcUrl` overrides the endpoint inferred from `networkPassphrase`. Supply `fetchFn` for custom HTTP transport or `rpcClient` for RPC calls. Simulation sends transaction XDR to the RPC. An HTTP descriptor lookup can still use `fetchFn` even with a custom RPC client.
- `skipSimulation: true` prevents a verified transaction preview. Resolution and verification can still use RPC. A preimage alone has no execution results. Supply `currentLedger` for offline expiry checks and `distantExpiryLedgers` to set their threshold.

## Understand the trust checks

1. **Descriptor bytes.** `validateDescriptor(rawJson, sep48Spec?)` checks strict JSON, schema and duplicate field paths. A spec adds interface checks such as field types and paths. `sha256Utf8Hex(rawJson)` hashes the exact UTF-8 text, including whitespace and the final newline. Object manifests are serialized with `JSON.stringify`, which can change an attested digest.
2. **Contract and curators.** `verifyManifest({ manifest, contractId, networkPassphrase, registryContractId, curators, … })` resolves the effective executable, compares `wasm_hashes`, inspects Wasm and checks attestations. Optional `expectedHash` pins the descriptor digest and `functionName` requires a valid entry. `skipWasmInspect` bypasses code inspection and the corresponding SEP-48 checks. A manifest can still meet quorum in this mode.
3. **Transaction evidence.** `buildPreview` also compares simulated effects with the declared intent and checks ledger consistency. Skipped operations, missing execution evidence, required restoration or failed field extraction prevent `verified`. A successful simulation describes one ledger snapshot and cannot guarantee execution.

Custom Wasm needs a registry ID and trusted curators for verification. `quorum` defaults to all distinct configured curators. Only distinct active keys count after rotation. One revocation along a checked rotation chain vetoes approval. Conflicting digests or indeterminate rotation data can also prevent verification. Recognized Stellar Asset Contracts (SACs) use built-in methods and ignore external manifests. `verifyManifest` returns `unverified` for an external SAC manifest.

Manifest statuses include `mismatch`. Transaction statuses, in precedence order, are `revoked`, `intent_mismatch`, `stale`, `unverified` and `verified`. Only a verified transaction gets `intent.mode === "described"`. All other states use `"raw_fallback"`. Check `warnings` and the raw call even for a verified preview.

## Guard a callback

`createGuardedSigner` builds a fresh preview on each call. Only verified, described previews younger than 30 seconds can proceed. Restoration, errors and expired credentials block approval. `blockOn` can only restrict this policy further. The caller supplies both callbacks.

```ts
import {
  createGuardedSigner,
  type GuardedSignerOptions, type PanePreview, type SignTransactionFn,
} from "@pane/core"

export function reviewedSigner<T, R>(
  sign: SignTransactionFn<T, R>,
  options: GuardedSignerOptions,
  confirm: (preview: PanePreview) => Promise<boolean>,
) {
  return createGuardedSigner(sign, {
    ...options,
    onPreview: confirm,
  })
}
```

Blocked statuses throw `PaneBlockedError` (code `PANE_BLOCKED`) **before** `onPreview` runs. Returning `false` from `onPreview` cancels with the same error and `reason === "cancelled"`. Only literal `true` gives consent. Missing or void consent cancels. The React hook hides previous previews on disable, refresh or failure. On approval the wrapper forwards the original XDR and any supplied options to `sign`. Keep the wallet network aligned with the preview network.

## Lower-level exports

| Task | API |
| --- | --- |
| Decode XDR and muxed addresses | `decodeXdr`, `decodeMuxedContract`, `decodeToMuxedIdMap` |
| Resolve code and inspect its interface | `createSorobanRpcClient`, `resolveContractExecutable`, `fetchContractCode`, `inspectWasm`, `parseSep48Entries` |
| Inspect evidence separately | `checkQuorum`, `simulateDiff`, `resolveVerifiedSacAsset` |
| Render supplied inputs offline | `formatIntent` performs formatting without establishing trust |
| Produce a description and risk flags | `describe(txXdr, options)` uses a separate report format |

See the [public entry point](src/index.ts), [option and result types](src/types.ts) and [signer API](src/signer.ts) for the complete exports.
