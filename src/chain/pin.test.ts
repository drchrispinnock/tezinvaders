import { readFileSync } from "node:fs";
import { Parser } from "@tezos-x/octez.js-michel-codec";
import { describe, expect, it } from "vitest";
import { ENTRYPOINTS_HASH, SCRIPT_HASH, checkPinned, entrypointsHash, scriptHash } from "./pin";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type M = any;

// The script as originate.ts sends it (octez.js parses with macros expanded), which is what nodes return.
const code: M[] = new Parser({ expandMacros: true }).parseScript(readFileSync("contract/tezinvaders.tz", "utf8")) as M[];

/** The node's entrypoint list: every field-annotated branch of the parameter's or-tree, without its own annotation. */
function entrypoints(): Record<string, M> {
  const param = code.find((s) => s.prim === "parameter").args[0];
  const out: Record<string, M> = {};
  const walk = (t: M) => {
    const field = (t.annots ?? []).find((a: string) => a.startsWith("%"));
    if (field && t !== param) {
      const annots = t.annots.filter((a: string) => a !== field);
      const { annots: _, ...rest } = t;
      out[field.slice(1)] = annots.length ? { ...rest, annots } : rest;
    }
    if (t.prim === "or") t.args.forEach(walk);
  };
  walk(param);
  return out;
}

describe("contract pin", () => {
  it("matches contract/tezinvaders.tz (update SCRIPT_HASH and ENTRYPOINTS_HASH after a contract change)", () => {
    expect(scriptHash(code), `SCRIPT_HASH is now ${scriptHash(code)}`).toBe(SCRIPT_HASH);
    expect(Object.keys(entrypoints())).toHaveLength(12);
    expect(entrypointsHash(entrypoints()), `ENTRYPOINTS_HASH is now ${entrypointsHash(entrypoints())}`).toBe(ENTRYPOINTS_HASH);
  });

  it("refuses a swapped entrypoint type", () => {
    const eps = entrypoints();
    expect(() => checkPinned({ script: { code }, entrypoints: { entrypoints: eps } })).not.toThrow();
    const swapped = { ...eps, set_round_length: eps.set_entry_fee };
    expect(() => checkPinned({ script: { code }, entrypoints: { entrypoints: swapped } })).toThrow("CONTRACT_MISMATCH");
    expect(() => checkPinned({ script: { code: code.slice(1) }, entrypoints: { entrypoints: eps } })).toThrow("CONTRACT_MISMATCH");
  });
});
