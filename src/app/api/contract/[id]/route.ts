import { lookup, validId, isNetwork, networks } from '../../../../lib/contracts';
export const runtime = 'nodejs';
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const network = new URL(req.url).searchParams.get('network') ?? 'testnet';
  if (!validId(id) || !isNetwork(network))
    return Response.json(
      { error: 'Enter a contract ID or 64-digit Wasm hash and select a supported network.' },
      { status: 400 },
    );
  try {
    // A raw Wasm hash alone cannot identify the network behind the configured URL.
    const { url, passphrase } = networks[network];
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getNetwork' }),
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
    });
    const identity = response.ok ? await response.json() : null;
    if (identity?.error || identity?.result?.passphrase !== passphrase) {
      return Response.json({ error: 'Could not verify the configured RPC network.' }, { status: 503 });
    }
    const data = await lookup(id, network);
    return data
      ? Response.json(data)
      : Response.json({ error: 'Contract or Wasm not found on ' + network + '.' }, { status: 404 });
  } catch {
    return Response.json({ error: 'Stellar RPC unavailable. Try again later.' }, { status: 503 });
  }
}
