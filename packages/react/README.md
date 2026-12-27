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

Keep `rpcClient` and `fetchFn` stable across renders. A changed identity triggers a new request. This example uses a module-level fetch function. For a custom client use `useMemo` with the endpoint and network as dependencies. For inline services you can supply `serviceKey`. A stable key reuses the current request across rerenders. Change it whenever the service, RPC endpoint or behavior changes.

```tsx
"use client"

import { Networks } from "@stellar/stellar-sdk"
import type { PanePreview } from "@pane/core"
import { PanePreviewModal, usePanePreview } from "@pane/react"

const request: typeof fetch = (input, init) => fetch(input, init)

type Props = {
  xdr: string
  manifest: string
  registryContractId: string
  curators: string[]
  onReviewed: (preview: PanePreview) => void
  onCancel: () => void
}

export function Review(props: Props) {
  const { preview, loading, error, ageSeconds, refresh } = usePanePreview({
    xdr: props.xdr,
    fetchFn: request,
    networkPassphrase: Networks.TESTNET,
    manifest: props.manifest,
    registryContractId: props.registryContractId,
    curators: props.curators,
  })

  return (
    <PanePreviewModal
      preview={preview}
      loading={loading}
      error={error}
      ageSeconds={ageSeconds}
      onResimulate={refresh}
      onConfirm={props.onReviewed}
      onCancel={props.onCancel}
    />
  )
}
```

The example allows confirmation only for a verified preview younger than 30 seconds. It also drops any prior result from the modal on error. The parent owns closing the dialog. Before invoking a wallet, check the exact XDR and network again and enforce the policy at the signing boundary, for example with [`createGuardedSigner`](../core/README.md#guard-a-callback).

## Defaults that affect confirmation

- Disabled, refreshing and failed requests hide previous results. Passing `xdr: null` clears the preview.
- Confirm requires verified, described content younger than 30 seconds. Loading, errors, restoration and expired credentials disable it. `staleAfterSeconds` can shorten that limit. `blockOn` can only restrict approval further.
- A guarded signer requires literal `true` from `onPreview`. Missing or void consent cancels.
- `onConfirm(preview)` and `onCancel()` are required. Neither component signs, submits or restores state. A modal's age warning and core's `stale` verification status are separate checks.

The [package entry point](src/index.ts) also exports `UsePanePreviewOptions`, `UsePanePreviewResult`, `PaneCardProps` and `PanePreviewModalProps`. For custom contracts, pass original descriptor text or a `registryUrl` plus your independently chosen `registryContractId` and `curators`. A descriptor URL alone supplies no curator trust.
