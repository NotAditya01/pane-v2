import {
  Address,
  StrKey,
  extractBaseAddress,
  scValToBigInt,
  xdr,
} from '@stellar/stellar-sdk';
import { sha256Utf8Hex } from './format.js';
import { bytesToHex } from './bytes.js';
import type {
  CredentialsKind,
  DecodedAuthEntry,
  DecodedAuthInvocation,
  DecodedInvokeOperation,
  DecodedRawArg,
  DecodedXdrPayload,
  DescriptorPath,
  Sep48Spec,
  Sep48StructSpec,
  Sep48Type,
  SkippedOperation,
} from './types.js';
import { isTupleStruct } from './validator.js';

/**
 * Converts a MuxedAccount to its underlying G-address (per §5.2: a muxed account counts as its underlying account).
 */
export function muxedAccountToBaseAddress(muxed: xdr.MuxedAccount): string {
  if (muxed.type === 'keyTypeMuxedEd25519') {
    return StrKey.encodeEd25519PublicKey(muxed.med25519.ed25519.toBytes());
  }
  return StrKey.encodeEd25519PublicKey(muxed.ed25519.toBytes());
}

/**
 * Converts an xdr.ScAddress to a SEP-23 strkey (G..., C..., M..., W..., etc.).
 */
export function scAddressToStrKey(scAddr: xdr.ScAddress): string {
  return Address.fromScAddress(scAddr).toString();
}

/**
 * Extracts the underlying base address if the ScAddress is a muxed account, otherwise its strkey.
 */
export function scAddressToAuthorizerBase(scAddr: xdr.ScAddress): string {
  const strkey = scAddressToStrKey(scAddr);
  if (strkey.startsWith('M')) {
    return extractBaseAddress(strkey);
  }
  return strkey;
}

/**
 * Converts any xdr.ScVal to a human-readable raw string (§3.0) without JS Number precision loss.
 */
export function formatScValRaw(val: xdr.ScVal): string {
  switch (val.type) {
    case 'scvBool':
      return val.b ? 'true' : 'false';
    case 'scvVoid':
      return 'void';
    case 'scvU32':
      return String(val.u32);
    case 'scvI32':
      return String(val.i32);
    case 'scvU64':
      return val.u64.toString(10);
    case 'scvI64':
      return val.i64.toString(10);
    case 'scvTimepoint':
      return val.timepoint.toString(10);
    case 'scvDuration':
      return val.duration.toString(10);
    case 'scvU128':
    case 'scvI128':
    case 'scvU256':
    case 'scvI256':
      return scValToBigInt(val).toString(10);
    case 'scvBytes':
      return `0x${bytesToHex(val.bytes.toBytes())}`;
    case 'scvString':
      return val.str.toString();
    case 'scvSymbol':
      return val.sym.toString();
    case 'scvAddress':
      return scAddressToStrKey(val.address);
    case 'scvVec': {
      const elems = val.vec ?? [];
      return `[${elems.map(formatScValRaw).join(', ')}]`;
    }
    case 'scvMap': {
      const entries = val.map ?? [];
      const pairs = entries.map(
        (e) => `${formatScValRaw(e.key)}: ${formatScValRaw(e.val)}`,
      );
      return `{${pairs.join(', ')}}`;
    }
    case 'scvError':
      return `error(${val.error.type})`;
    default:
      return `${val.type}(${val.toXdr('base64')})`;
  }
}

export function scValToBigIntSafe(val: xdr.ScVal): bigint | null {
  switch (val.type) {
    case 'scvU32':
      return BigInt(val.u32);
    case 'scvI32':
      return BigInt(val.i32);
    case 'scvU64':
      return val.u64;
    case 'scvI64':
      return val.i64;
    case 'scvTimepoint':
      return val.timepoint;
    case 'scvDuration':
      return val.duration;
    case 'scvU128':
    case 'scvI128':
    case 'scvU256':
    case 'scvI256':
      return scValToBigInt(val);
    default:
      return null;
  }
}

function decodeRawArgs(scVals: readonly xdr.ScVal[]): DecodedRawArg[] {
  return scVals.map((scVal, index) => ({
    index,
    scValType: scVal.type,
    rawValue: formatScValRaw(scVal),
    scVal,
  }));
}

function decodeAuthorizedInvocation(
  inv: xdr.SorobanAuthorizedInvocation,
): DecodedAuthInvocation {
  const fn = inv.function;
  const subInvocations = inv.subInvocations.map(decodeAuthorizedInvocation);

  if (fn.type === 'sorobanAuthorizedFunctionTypeContractFn') {
    const cfn = fn.contractFn;
    return {
      functionType: 'CONTRACT_FN',
      contractId: scAddressToStrKey(cfn.contractAddress),
      functionName: cfn.functionName.toString(),
      args: decodeRawArgs(cfn.args),
      subInvocations,
    };
  }

  if (fn.type === 'sorobanAuthorizedFunctionTypeCreateContractV2HostFn') {
    return {
      functionType: 'CREATE_CONTRACT_V2',
      args: decodeRawArgs(fn.createContractV2HostFn.constructorArgs),
      subInvocations,
    };
  }

  return {
    functionType: 'CREATE_CONTRACT',
    args: [],
    subInvocations,
  };
}

export function decodeAuthEntries(
  entries: readonly xdr.SorobanAuthorizationEntry[],
  opEffectiveSource: string,
  opHasExplicitSource: boolean,
  hostContractFn?: xdr.InvokeContractArgs,
): DecodedAuthEntry[] {
  const hostContractFnXdr = hostContractFn?.toXdr('base64');

  return entries.map((entry) => {
    const creds = entry.credentials;

    let credentialsKind: CredentialsKind = 'UNKNOWN';
    let isLegacyCredentials = false;
    let authorizer: string | undefined;
    let nonce: string | undefined;
    let signatureExpirationLedger: number | undefined;

    if (creds.type === 'sorobanCredentialsSourceAccount') {
      credentialsKind = 'SOROBAN_CREDENTIALS_SOURCE_ACCOUNT';
      authorizer = opEffectiveSource;
    } else if (creds.type === 'sorobanCredentialsAddress') {
      credentialsKind = 'SOROBAN_CREDENTIALS_ADDRESS';
      isLegacyCredentials = true;
      const addrCreds = creds.address;
      authorizer = scAddressToAuthorizerBase(addrCreds.address);
      nonce = addrCreds.nonce.toString(10);
      signatureExpirationLedger = addrCreds.signatureExpirationLedger;
    } else if (creds.type === 'sorobanCredentialsAddressV2') {
      credentialsKind = 'SOROBAN_CREDENTIALS_ADDRESS_V2';
      const addrCreds = creds.addressV2;
      authorizer = scAddressToAuthorizerBase(addrCreds.address);
      nonce = addrCreds.nonce.toString(10);
      signatureExpirationLedger = addrCreds.signatureExpirationLedger;
    } else if (creds.type === 'sorobanCredentialsAddressWithDelegates') {
      credentialsKind = 'SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES';
      const addrCreds = creds.addressWithDelegates.addressCredentials;
      authorizer = scAddressToAuthorizerBase(addrCreds.address);
      nonce = addrCreds.nonce.toString(10);
      signatureExpirationLedger = addrCreds.signatureExpirationLedger;
    }

    const rootInvXdr = entry.rootInvocation;
    const rootInvocation = decodeAuthorizedInvocation(rootInvXdr);

    // §5.2 omittable check
    let omittable = false;
    if (
      hostContractFnXdr !== undefined &&
      credentialsKind === 'SOROBAN_CREDENTIALS_SOURCE_ACCOUNT' &&
      !opHasExplicitSource &&
      rootInvXdr.subInvocations.length === 0 &&
      rootInvXdr.function.type === 'sorobanAuthorizedFunctionTypeContractFn'
    ) {
      const rootContractFnXdr = rootInvXdr.function.contractFn.toXdr('base64');
      omittable = rootContractFnXdr === hostContractFnXdr;
    }

    return {
      credentialsKind,
      isLegacyCredentials,
      authorizer,
      nonce,
      signatureExpirationLedger,
      rootInvocation,
      omittable,
    };
  });
}

function decodeOperations(
  ops: readonly xdr.Operation[],
  txSourceAccount: string,
): { operations: DecodedInvokeOperation[]; skippedOperations: SkippedOperation[] } {
  const operations: DecodedInvokeOperation[] = [];
  const skippedOperations: SkippedOperation[] = [];

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    const body = op.body;
    if (body.type !== 'invokeHostFunction') {
      skippedOperations.push({
        operationIndex: i,
        kind: body.type,
        reason: `Unsupported classic Stellar operation "${body.type}".`,
      });
      continue;
    }

    const opSourceMux = op.sourceAccount;
    const opSource = opSourceMux ? muxedAccountToBaseAddress(opSourceMux) : undefined;
    const effectiveSource = opSource ?? txSourceAccount;

    const invokeOp = body.invokeHostFunctionOp;
    const hostFn = invokeOp.hostFunction;
    if (hostFn.type !== 'hostFunctionTypeInvokeContract') {
      const authEntries = decodeAuthEntries(
        invokeOp.auth,
        effectiveSource,
        opSource !== undefined,
        undefined,
      );
      skippedOperations.push({
        operationIndex: i,
        kind: hostFn.type,
        reason: `Unsupported Soroban host function "${hostFn.type}".`,
        authEntries,
      });
      continue;
    }

    const invokeContract = hostFn.invokeContract;
    const contractId = scAddressToStrKey(invokeContract.contractAddress);
    const functionName = invokeContract.functionName.toString();
    const args = decodeRawArgs(invokeContract.args);
    const authEntries = decodeAuthEntries(
      invokeOp.auth,
      effectiveSource,
      opSource !== undefined,
      invokeContract,
    );

    operations.push({
      operationIndex: i,
      operationSource: opSource,
      effectiveSource,
      contractId,
      functionName,
      args,
      authEntries,
    });
  }

  return { operations, skippedOperations };
}

export function assertPreimageNetwork(decoded: DecodedXdrPayload, passphrase: string): void {
  if (decoded.preimageAuth && decoded.preimageAuth.networkIdHex !== sha256Utf8Hex(passphrase)) {
    throw new Error('Authorization preimage network does not match the selected network.');
  }
}

function upperBounds(cond: xdr.Preconditions) {
  const maxTime = cond.type === 'precondTime' ? cond.timeBounds.maxTime
    : cond.type === 'precondV2' ? cond.v2.timeBounds?.maxTime : undefined;
  const maxLedger = cond.type === 'precondV2' ? cond.v2.ledgerBounds?.maxLedger : undefined;
  return { ...(maxTime && { maxTime: maxTime.toString() }), ...(maxLedger && { maxLedger }) };
}

/**
 * Decodes a base64 XDR string representing either:
 *  - TransactionEnvelope (Tx v0, Tx v1, FeeBumpTransaction using INNER tx source per §5.2)
 *  - SEP-43 HashIDPreimage (ENVELOPE_TYPE_SOROBAN_AUTHORIZATION / ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS)
 */
export function decodeXdr(base64Xdr: string): DecodedXdrPayload {
  const trimmed = base64Xdr.trim();
  if (!trimmed) {
    throw new Error('Empty XDR input.');
  }

  // First try TransactionEnvelope (only envelope XDR parsing falls through to HashIdPreimage)
  let env: xdr.TransactionEnvelope | null = null;
  try {
    env = xdr.TransactionEnvelope.fromXdr(trimmed, 'base64');
  } catch {
    // Fall through to try HashIdPreimage
  }

  if (env !== null) {
    if (env.type === 'envelopeTypeTxV0') {
      const txV0 = env.v0.tx;
      const sourceAccount = StrKey.encodeEd25519PublicKey(
        txV0.sourceAccountEd25519.toBytes(),
      );
      const { operations, skippedOperations } = decodeOperations(
        txV0.operations,
        sourceAccount,
      );
      return {
        kind: 'TX_V0',
        ...(txV0.timeBounds?.maxTime && { maxTime: txV0.timeBounds.maxTime.toString() }),
        sourceAccount,
        operations,
        ...(skippedOperations.length > 0 ? { skippedOperations } : {}),
      };
    }

    if (env.type === 'envelopeTypeTx') {
      const txV1 = env.v1.tx;
      const sourceAccount = muxedAccountToBaseAddress(txV1.sourceAccount);
      const { operations, skippedOperations } = decodeOperations(
        txV1.operations,
        sourceAccount,
      );
      return {
        kind: 'TX_V1',
        ...upperBounds(txV1.cond),
        sourceAccount,
        operations,
        ...(skippedOperations.length > 0 ? { skippedOperations } : {}),
      };
    }

    if (env.type === 'envelopeTypeTxFeeBump') {
      const feeBumpTx = env.feeBump.tx;
      const feeSourceAccount = muxedAccountToBaseAddress(feeBumpTx.feeSource);
      const innerTx = feeBumpTx.innerTx.v1.tx;
      // §5.2: For a fee-bump transaction, the inner transaction's source is used, NOT the fee source!
      const innerSourceAccount = muxedAccountToBaseAddress(innerTx.sourceAccount);
      const { operations, skippedOperations } = decodeOperations(
        innerTx.operations,
        innerSourceAccount,
      );
      return {
        kind: 'FEE_BUMP',
        ...upperBounds(innerTx.cond),
        sourceAccount: innerSourceAccount,
        feeSourceAccount,
        operations,
        ...(skippedOperations.length > 0 ? { skippedOperations } : {}),
      };
    }

    throw new Error(`Unsupported TransactionEnvelope type: ${(env as { type: string }).type}`);
  }

  // Try SEP-43 HashIDPreimage
  try {
    const preimage = xdr.HashIdPreimage.fromXdr(trimmed, 'base64');
    if (preimage.type === 'envelopeTypeSorobanAuthorization') {
      const auth = preimage.sorobanAuthorization;
      return {
        kind: 'HASH_ID_PREIMAGE_SOROBAN_AUTH',
        operations: [],
        preimageAuth: {
          preimageType: 'ENVELOPE_TYPE_SOROBAN_AUTHORIZATION',
          networkIdHex: bytesToHex(auth.networkId.toBytes()),
          nonce: auth.nonce.toString(10),
          signatureExpirationLedger: auth.signatureExpirationLedger,
          isLegacy: true,
          invocation: decodeAuthorizedInvocation(auth.invocation),
        },
      };
    }
    if (preimage.type === 'envelopeTypeSorobanAuthorizationWithAddress') {
      const auth = preimage.sorobanAuthorizationWithAddress;
      return {
        kind: 'HASH_ID_PREIMAGE_SOROBAN_AUTH',
        operations: [],
        preimageAuth: {
          preimageType: 'ENVELOPE_TYPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS',
          networkIdHex: bytesToHex(auth.networkId.toBytes()),
          nonce: auth.nonce.toString(10),
          signatureExpirationLedger: auth.signatureExpirationLedger,
          authorizer: scAddressToAuthorizerBase(auth.address),
          isLegacy: false,
          invocation: decodeAuthorizedInvocation(auth.invocation),
        },
      };
    }
    throw new Error(`Unsupported HashIDPreimage type: ${preimage.type}`);
  } catch (err) {
    throw new Error(
      `Failed to decode XDR as TransactionEnvelope or HashIDPreimage: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// --- §4.4 Path Traversal & Argument Type Checking ---

export type PathExtractionResult =
  | {
      status: 'ok';
      value: xdr.ScVal;
      specType: Sep48Type;
      /** Canonical runtime path with negative vector/tuple indices normalized (H2). */
      canonicalPath: Array<string | number>;
    }
  | { status: 'omitted' }
  | { status: 'error'; reason: string };

/**
 * Traverses `args` following `path` according to §4.4 rules.
 * - `allowVecOmit`: true for field paths (§4.4 rule 3), false for `token.path` and `auth`.
 */
export function extractValueAtPath(
  path: DescriptorPath,
  args: xdr.ScVal[],
  inputSpecs: Sep48Spec['functions'][number]['inputs'],
  structs: Record<string, Sep48StructSpec>,
  allowVecOmit: boolean,
): PathExtractionResult {
  const [first, ...rest] = path;
  const inputIdx = inputSpecs.findIndex((inp) => inp.name === first);
  if (inputIdx < 0 || inputIdx >= args.length) {
    return { status: 'error', reason: `Input "${first}" not found in arguments.` };
  }

  let currentVal: xdr.ScVal = args[inputIdx]!;
  let currentType: Sep48Type = inputSpecs[inputIdx]!.type;
  const canonicalPath: Array<string | number> = [first];

  for (const seg of rest) {
    if (typeof seg === 'number') {
      if (!Number.isInteger(seg) || seg < -2147483648 || seg > 2147483647) {
        return {
          status: 'error',
          reason: `Path index ${seg} must be a 32-bit signed integer.`,
        };
      }
      if (currentVal.type !== 'scvVec') {
        return {
          status: 'error',
          reason: `Expected SCV_VEC at index ${seg}, got ${currentVal.type}.`,
        };
      }
      const vec = currentVal.vec ?? [];

      if (currentType.kind === 'vec') {
        const idx = seg < 0 ? vec.length + seg : seg;
        if (idx < 0 || idx >= vec.length) {
          if (allowVecOmit) return { status: 'omitted' };
          return {
            status: 'error',
            reason: `Vector index ${seg} out of bounds (length ${vec.length}).`,
          };
        }
        canonicalPath.push(idx);
        currentVal = vec[idx]!;
        currentType = currentType.elementType;
      } else if (currentType.kind === 'tuple') {
        const arity = currentType.valueTypes.length;
        if (vec.length !== arity) {
          return {
            status: 'error',
            reason: `Tuple length mismatch: expected ${arity}, got ${vec.length}.`,
          };
        }
        const idx = seg < 0 ? arity + seg : seg;
        if (idx < 0 || idx >= arity) {
          return { status: 'error', reason: `Tuple index ${seg} out of bounds.` };
        }
        canonicalPath.push(idx);
        currentVal = vec[idx]!;
        currentType = currentType.valueTypes[idx]!;
      } else if (currentType.kind === 'udt') {
        const st = Object.hasOwn(structs, currentType.name)
          ? structs[currentType.name]
          : undefined;
        if (!st || !isTupleStruct(st)) {
          return {
            status: 'error',
            reason: `UDT "${currentType.name}" is not a tuple struct.`,
          };
        }
        const arity = st.fields.length;
        if (vec.length !== arity) {
          return {
            status: 'error',
            reason: `Tuple struct "${currentType.name}" length mismatch: expected ${arity}, got ${vec.length}.`,
          };
        }
        const idx = seg < 0 ? arity + seg : seg;
        if (idx < 0 || idx >= arity) {
          return { status: 'error', reason: `Tuple struct index ${seg} out of bounds.` };
        }
        canonicalPath.push(idx);
        currentVal = vec[idx]!;
        currentType = st.fields[idx]!.type;
      } else {
        return {
          status: 'error',
          reason: `Cannot index into non-sequence spec type "${currentType.kind}".`,
        };
      }
    } else {
      // String segment -> struct member in SCV_MAP
      if (currentVal.type !== 'scvMap') {
        return {
          status: 'error',
          reason: `Expected SCV_MAP for struct member "${seg}", got ${currentVal.type}.`,
        };
      }
      if (currentType.kind !== 'udt') {
        return {
          status: 'error',
          reason: `Expected struct UDT for member "${seg}", got "${currentType.kind}".`,
        };
      }
      const st = Object.hasOwn(structs, currentType.name)
        ? structs[currentType.name]
        : undefined;
      if (!st || isTupleStruct(st)) {
        return {
          status: 'error',
          reason: `Struct "${currentType.name}" is missing or is a tuple struct.`,
        };
      }
      const memberSpec = st.fields.find((f) => f.name === seg);
      if (!memberSpec) {
        return {
          status: 'error',
          reason: `Struct "${currentType.name}" has no member "${seg}".`,
        };
      }
      const entries = currentVal.map ?? [];
      const found = entries.find(
        (e) => e.key.type === 'scvSymbol' && e.key.sym.toString() === seg,
      );
      if (!found) {
        // §4.4 + CAP-86: sparse struct map may omit empty `option` member -> SCV_VOID
        if (memberSpec.type.kind === 'option') {
          canonicalPath.push(seg);
          currentVal = xdr.ScVal.scvVoid();
          currentType = memberSpec.type;
        } else {
          return {
            status: 'error',
            reason: `Missing required struct member "${seg}" in SCV_MAP.`,
          };
        }
      } else {
        canonicalPath.push(seg);
        currentVal = found.val;
        currentType = memberSpec.type;
      }
    }
  }

  return { status: 'ok', value: currentVal, specType: currentType, canonicalPath };
}

/**
 * §4.4 rule 4: Checks that an ScVal matches the required form for a spec type / role.
 */
export function checkScValMatchesType(
  val: xdr.ScVal,
  specType: Sep48Type,
  role: 'field' | 'token' | 'auth',
): boolean {
  if (role === 'token') {
    return (
      val.type === 'scvAddress' &&
      val.address.type === 'scAddressTypeContract'
    );
  }

  if (role === 'auth') {
    if (val.type !== 'scvAddress') return false;
    const addrType = val.address.type;
    return (
      addrType === 'scAddressTypeAccount' ||
      addrType === 'scAddressTypeContract'
    );
  }

  switch (specType.kind) {
    case 'u32':
      return val.type === 'scvU32';
    case 'i32':
      return val.type === 'scvI32';
    case 'u64':
      return val.type === 'scvU64';
    case 'i64':
      return val.type === 'scvI64';
    case 'u128':
      return val.type === 'scvU128';
    case 'i128':
      return val.type === 'scvI128';
    case 'timepoint':
      return val.type === 'scvTimepoint';
    case 'duration':
      return val.type === 'scvDuration';
    case 'bool':
      return val.type === 'scvBool';
    case 'address': {
      if (val.type !== 'scvAddress') return false;
      const addrType = val.address.type;
      return (
        addrType === 'scAddressTypeAccount' ||
        addrType === 'scAddressTypeContract'
      );
    }
    case 'muxed_address': {
      if (val.type !== 'scvAddress') return false;
      const addrType = val.address.type;
      return (
        addrType === 'scAddressTypeAccount' ||
        addrType === 'scAddressTypeContract' ||
        addrType === 'scAddressTypeMuxedAccount' ||
        addrType === 'scAddressTypeMuxedContract'
      );
    }
    default:
      // §4.4: A field whose path ends at any other spec type is not checked.
      return true;
  }
}
