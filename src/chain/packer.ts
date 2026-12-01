// Packing Michelson data in the page (and the verifier) rather than asking a node.
//
// octez.js packs big-map keys with POST helpers/scripts/pack_data by default, which some public RPCs refuse
// (Mainnet's rpc.tzbeta.net answers 401), so nothing keyed by an address could be read. Its local packer,
// michel-codec 25.1.0-rc.1, cannot encode BLS (tz4) addresses: it throws "address base58 expected". So tz4
// addresses are turned into their binary form first (0x00 0x03 ‖ 20-byte hash, as the node packs them),
// which michel-codec takes as is. Shared by the site (Vite: ES modules) and the verifier (Node, to which the
// octez.js packages are CommonJS: their exports sit on `default`), hence the namespace imports.

import * as michelCodecNs from "@tezos-x/octez.js-michel-codec";
import type { MichelsonData, MichelsonType } from "@tezos-x/octez.js-michel-codec";
import * as utilsNs from "@tezos-x/octez.js-utils";
const cjs = <T,>(ns: T): T => ((ns as { default?: T }).default ?? ns);
const { packDataBytes } = cjs(michelCodecNs);
const { PrefixV2, b58DecodeAndCheckPrefix } = cjs(utilsNs);

const TZ4 = /^tz4[1-9A-HJ-NP-Za-km-z]{33}$/;
const hex = (b: Uint8Array): string => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

/** `data` with every tz4 address that `type` says is an address (or key_hash) given as bytes instead. */
export function tz4AsBytes(data: MichelsonData, type: MichelsonType): MichelsonData {
  if (typeof type !== "object" || Array.isArray(type) || !("prim" in type)) return data;
  if ((type.prim === "address" || type.prim === "key_hash") && "string" in data && TZ4.test(data.string.split("%")[0]!)) {
    const [addr, entrypoint] = data.string.split("%");
    const [hash] = b58DecodeAndCheckPrefix(addr!, [PrefixV2.BLS12_381PublicKeyHash]);
    if (type.prim === "key_hash") return { bytes: `03${hex(hash)}` };
    return { bytes: `0003${hex(hash)}${entrypoint ? hex(new TextEncoder().encode(entrypoint)) : ""}` };
  }
  const targs = type.args as MichelsonType[] | undefined;
  if (!targs || Array.isArray(data) || !("prim" in data) || !data.args) return data;
  if (type.prim === "pair" && data.prim === "Pair") {
    // A right comb may be written flat on either side: unfold both to the same number of arguments.
    const comb = <T,>(xs: T[], unfold: (x: T) => T[] | null): T[] => {
      const last = xs.length > 0 ? unfold(xs[xs.length - 1]!) : null;
      return last ? [...xs.slice(0, -1), ...comb(last, unfold)] : xs;
    };
    const ts = comb(targs, (t) => (typeof t === "object" && !Array.isArray(t) && "prim" in t && t.prim === "pair" && t.args ? (t.args as MichelsonType[]) : null));
    const ds = comb(data.args as MichelsonData[], (d) => (typeof d === "object" && !Array.isArray(d) && "prim" in d && d.prim === "Pair" && d.args ? (d.args as MichelsonData[]) : null));
    if (ts.length !== ds.length) return data;
    return { prim: "Pair", args: ds.map((d, i) => tz4AsBytes(d, ts[i]!)) } as MichelsonData;
  }
  if ((type.prim === "option" && data.prim === "Some") || (type.prim === "or" && (data.prim === "Left" || data.prim === "Right"))) {
    const t = type.prim === "option" ? targs[0]! : targs[data.prim === "Left" ? 0 : 1]!;
    return { prim: data.prim, args: [tz4AsBytes(data.args[0] as MichelsonData, t)] } as MichelsonData;
  }
  return data;
}

/** packDataBytes that also takes tz4 addresses. Hex without 0x. */
export const packData = (data: MichelsonData, type: MichelsonType): string => packDataBytes(tz4AsBytes(data, type), type).bytes;

/** An octez.js Packer (setPackerProvider) that packs locally, tz4 addresses included. */
export class LocalPacker {
  async packData(params: { data: MichelsonData; type: MichelsonType }): Promise<{ packed: string }> {
    return { packed: packData(params.data, params.type) };
  }
}
