// The page trusts its RPC for data but not for the contract's types: octez.js decodes storage with the
// script the node returns and encodes calls with the node's entrypoint list, so a lying node could, for
// example, re-encode an admin's set_round_length as set_entry_fee with the same number. Both are checked
// against hashes of contract/tezinvaders.tz before use (pin.test.ts recomputes them from the source).
// After any change to the contract, update the two hashes (the test prints the new values) and
// re-originate every network.

import { packDataBytes } from "@tezos-x/octez.js-michel-codec";
import { blake2b } from "@noble/hashes/blake2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** Blake2b-256 of the packed `code` section list (parameter, storage, code), as the node returns it. */
export const SCRIPT_HASH = "b9141e86a3e6afd538c7e005dc6ec9102a94a58879bab8f65ccb753cd17df7ac";
/** Blake2b-256 of the packed list of (name, type) pairs from the node's entrypoints, sorted by name. */
export const ENTRYPOINTS_HASH = "d01cbcb56b9d2f3ea65eee5ccca586b8517151f088541124404c7173ea4b991a";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Micheline = any;
const hash = (m: Micheline): string => bytesToHex(blake2b(hexBytes(packDataBytes(m).bytes), { dkLen: 32 }));
const hexBytes = (hex: string): Uint8Array => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));

export const scriptHash = (code: Micheline): string => hash(code);
export const entrypointsHash = (entrypoints: Record<string, Micheline>): string =>
  hash(Object.keys(entrypoints).sort().map((name) => [{ string: name }, entrypoints[name]]));

export class ContractMismatch extends Error {
  constructor() { super("CONTRACT_MISMATCH"); }
}

/** Throws unless the node's script and entrypoints for the contract are the pinned ones. */
export function checkPinned(c: { script: { code: Micheline }; entrypoints: { entrypoints: Record<string, Micheline> } }): void {
  if (scriptHash(c.script.code) !== SCRIPT_HASH || entrypointsHash(c.entrypoints.entrypoints ?? {}) !== ENTRYPOINTS_HASH) throw new ContractMismatch();
}
