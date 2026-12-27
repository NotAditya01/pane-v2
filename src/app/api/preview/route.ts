import {
  buildPreview,
  createSorobanRpcClient,
  decodeXdr,
  resolveContractExecutable,
  resolveVerifiedSacAsset,
  validateDescriptor,
} from '../../../lib/pane-core';
import {
  getLatestLedger,
  getPaneRegistryContractId,
  getTrustedCurators,
  isNetwork,
  networks,
  type Network,
} from '../../../lib/contracts';
import { buildDemoPreview, demos } from '../../../lib/demos';
import { stringifyPanePreview } from '../../../lib/preview-wire';
import { registry } from '../../../lib/registry-fs';

export const runtime = 'nodejs';

function bad(error: string) {
  return Response.json({ error }, { status: 400 });
}

async function resolveRegistryManifest(
  tx: string,
  network: Network,
  rpcUrl: string,
  networkPassphrase: string,
): Promise<string | undefined> {
  try {
    const decoded = decodeXdr(tx);
    const primaryContractId =
      decoded.operations[0]?.contractId ?? decoded.preimageAuth?.invocation.contractId;
    if (!primaryContractId) return undefined;
    if (resolveVerifiedSacAsset(primaryContractId, networkPassphrase)) return undefined;

    const rpcClient = createSorobanRpcClient({ rpcUrl, networkPassphrase, timeoutMs: 6000 });
    const resolved = await resolveContractExecutable({
      contractId: primaryContractId,
      networkPassphrase,
      rpcClient,
    });
    if (!resolved.effectiveWasmHash) return undefined;
    const target = resolved.effectiveWasmHash.toLowerCase();
    // The historical vault template cannot bind the underlying tokens from call data.
    return registry().find(entry => entry.file !== 'defindex-vault.json' &&
      entry.wasmHash.toLowerCase() === target)?.json;
  } catch {
    return undefined;
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return bad('Expected JSON request body.');
    }
    const {
      txXdr,
      descriptorJson,
      network = 'testnet',
      skipSimulation = false,
      skipWasmInspect = false,
      demoRevoked = false,
    } = body as Record<string, unknown>;

    if (
      !isNetwork(network) ||
      typeof skipSimulation !== 'boolean' ||
      typeof skipWasmInspect !== 'boolean' ||
      typeof demoRevoked !== 'boolean'
    ) {
      return bad('Invalid network or preview options.');
    }
    if (typeof txXdr !== 'string' || txXdr.length > 200_000) {
      return bad('Expected base64 XDR up to 200,000 characters.');
    }
    const tx = txXdr.replace(/\s/g, '');
    if (!tx || Buffer.from(tx, 'base64').toString('base64') !== tx) {
      return bad('Expected base64 XDR.');
    }
    if (
      descriptorJson !== undefined &&
      (typeof descriptorJson !== 'string' ||
        descriptorJson.length > 200_000 ||
        !validateDescriptor(descriptorJson).document)
    ) {
      return bad('Invalid descriptor JSON.');
    }

    const demo = network === 'testnet' ? demos.indexOf(tx) : -1;
    if (demo >= 0) {
      const preview = await buildDemoPreview(demo, demo === 3 && demoRevoked, descriptorJson);
      return new Response(
        stringifyPanePreview({ preview, demo, simulatedFixture: true }),
        { headers: { 'Content-Type': 'application/json' } },
      );
    }

    let curators;
    try {
      curators = getTrustedCurators(network, true);
    } catch {
      return Response.json({ error: 'Invalid trusted curator configuration.' }, { status: 500 });
    }
    const registryContractId = getPaneRegistryContractId(network);
    const { passphrase, url } = networks[network];
    const [currentLedger, resolvedManifest] = await Promise.all([
      getLatestLedger(network),
      descriptorJson
        ? Promise.resolve(descriptorJson)
        : resolveRegistryManifest(tx, network, url, passphrase),
    ]);



    const preview = await buildPreview({
      xdr: tx,
      networkPassphrase: passphrase,
      rpcUrl: url,
      manifest: resolvedManifest,
      curators: curators.length > 0 ? curators : undefined,
      registryContractId,
      skipSimulation,
      skipWasmInspect,
      currentLedger,
    });

    return new Response(
      stringifyPanePreview({ preview, demo: null, simulatedFixture: false }),
      { headers: { 'Content-Type': 'application/json' } },
    );
  } catch {
    return bad('Unable to decode or preview this Soroban transaction or SEP-43 preimage.');
  }
}
