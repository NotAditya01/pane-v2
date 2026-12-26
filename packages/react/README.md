# @pane/react

Render a Soroban preview with `PaneCard`, or use `usePanePreview` and `PanePreviewModal` for a review step. The hook calls [`@pane/core`](../core/README.md) directly. It sends simulation requests to the configured RPC and does not depend on the Next.js app.

Peer dependencies are React 18 or newer and `@pane/core`. Core also needs `@stellar/stellar-sdk` `^17.5.0`. Build both workspaces from the repository root using Node.js 22.12.0 or newer in the 22.x line, or Node.js 24.

```sh
npm ci
npm run build -w @pane/core
npm run build -w @pane/react
npm test -w @pane/react
```

## Display an existing preview

Pass the native `PanePreview` returned by `buildPreview`. A verified card shows intent and fields with expandable raw details. Other statuses show the raw invocation and supporting evidence. `defaultRawExpanded` opens the verified card's details initially.

```tsx
import type { PanePreview } from "@pane/core"
import { PaneCard } from "@pane/react"

export function Details({ preview }: { preview: PanePreview }) {
  return <PaneCard preview={preview} defaultRawExpanded />
}
```

## Review a Testnet transaction

Use a client component. Pass a new `requestId` whenever the XDR, network or trust settings change. The keyed child starts each review without the previous request's state. In this example, `onReviewed` records a review decision only.

```tsx
"use client"

import { Networks } from "@stellar/stellar-sdk"
import { DEFAULT_BLOCK_ON, type PanePreview } from "@pane/core"
import {
  DEFAULT_STALE_AFTER_SECONDS, PanePreviewModal, usePanePreview,
} from "@pane/react"

type Props = {
  requestId: string
  xdr: string
  manifest: string
  registryContractId: string
  curators: string[]
  onReviewed: (preview: PanePreview) => void
  onCancel: () => void
}

export function Review(props: Props) {
  return <ReviewRequest key={props.requestId} {...props} />
}

function ReviewRequest(props: Props) {
  const { preview, loading, error, ageSeconds, refresh } = usePanePreview({
    xdr: props.xdr,
    networkPassphrase: Networks.TESTNET,
    manifest: props.manifest,
    registryContractId: props.registryContractId,
    curators: props.curators,
  })

  return (
    <PanePreviewModal
      preview={error ? null : preview}
      loading={loading}
      error={error}
      ageSeconds={ageSeconds}
      blockOn={
        ageSeconds >= DEFAULT_STALE_AFTER_SECONDS
          ? [...DEFAULT_BLOCK_ON, "unverified", "stale", "verified"]
          : [...DEFAULT_BLOCK_ON, "unverified", "stale"]
      }
      onResimulate={refresh}
      onConfirm={props.onReviewed}
      onCancel={props.onCancel}
    />
  )
}
```

The example allows confirmation only for a verified preview younger than 30 seconds. It also drops any prior result from the modal on error. The parent owns closing the dialog. Before invoking a wallet, check the exact XDR and network again and enforce the policy at the signing boundary, for example with [`createGuardedSigner`](../core/README.md#guard-a-callback).

## Defaults that affect confirmation

- `usePanePreview` requires `xdr` and `networkPassphrase`. Passing `xdr: null` clears the result. Setting `enabled: false` pauses requests and can retain the last preview. `refresh()` requests a new check. A previous preview can remain available while loading or after a failed refresh.
- Pass `ageSeconds` from the hook. It tracks elapsed time since `preview.checkedAt`. The modal defaults to age zero and prompts at `staleAfterSeconds` (default `DEFAULT_STALE_AFTER_SECONDS`, 30) or when restoration is required. A prompt alone neither refreshes nor disables confirmation. Supply `onResimulate` to enable the button.
- `PanePreviewModal` opens by default. It disables Confirm while loading, without a preview, or for a status in `blockOn`. The default list from core blocks only `intent_mismatch` and `revoked`. Your list replaces it. Displaying an error alone does not block a retained preview.
- `onConfirm(preview)` and `onCancel()` are required. Neither component signs, submits or restores state. A modal's age warning and core's `stale` verification status are separate checks.

The [package entry point](src/index.ts) also exports `UsePanePreviewOptions`, `UsePanePreviewResult`, `PaneCardProps` and `PanePreviewModalProps`. For custom contracts, pass original descriptor text or a `registryUrl` plus your independently chosen `registryContractId` and `curators`. A descriptor URL alone supplies no curator trust.
