// After an origination: ask an independent node whether the contract at the new address really is ours,
// before the address goes into networks.json. Checks the node's chain id, the script against SCRIPT_HASH (the
// hash the site pins, read from src/chain/pin.ts), and the initial storage: admin, no pending admin, round 1,
// not paused, and the verifier key. Waits up to two minutes for the node to see the contract.
//
//   node contract/scripts/check-deployed.ts --rpc <url> --chain-id Net… --contract KT1… --admin tz1… --verifier edpk…

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import michelCodec from "@tezos-x/octez.js-michel-codec";
import { blake2b } from "@noble/hashes/blake2.js";
const { packDataBytes } = michelCodec;
import utils from "@tezos-x/octez.js-utils";
const { encodeAddress, encodeKey } = utils;

const { values: v } = parseArgs({ options: {
  rpc: { type: "string" }, "chain-id": { type: "string" }, contract: { type: "string" }, admin: { type: "string" }, verifier: { type: "string" },
} });
if (!v.rpc || !v["chain-id"] || !v.contract || !v.admin || !v.verifier) {
  console.error("usage: check-deployed.ts --rpc <url> --chain-id Net… --contract KT1… --admin tz1… --verifier <key>");
  process.exit(2);
}
const fail = (why: string): never => { console.error(`check failed on ${v.rpc}: ${why}`); process.exit(1); };

const pin = readFileSync(new URL("../../src/chain/pin.ts", import.meta.url), "utf8");
const expectedHash = /SCRIPT_HASH = "([0-9a-f]{64})"/.exec(pin)?.[1] ?? fail("no SCRIPT_HASH in src/chain/pin.ts");

const get = async (path: string): Promise<Response> => fetch(`${v.rpc}/chains/main${path}`, { signal: AbortSignal.timeout(15_000) });

const chain = await (await get("/chain_id")).json();
if (chain !== v["chain-id"]) fail(`the node is on chain ${String(chain).slice(0, 20)}, not ${v["chain-id"]}`);

let script: { code: unknown } | null = null;
for (let i = 0; i < 24 && !script; i++) {
  const res = await get(`/blocks/head/context/contracts/${v.contract}/script`);
  if (res.ok) script = await res.json();
  else await new Promise((r) => setTimeout(r, 5_000));
}
if (!script) fail("the node does not know the contract (after two minutes)");

const hash = Buffer.from(blake2b(Buffer.from(packDataBytes(script!.code as never).bytes, "hex"), { dkLen: 32 })).toString("hex");
if (hash !== expectedHash) fail("the deployed script is not the one the site pins");

// The storage in readable form (/script gives it optimised, addresses as bytes), as a flat comb: admin,
// pending_admin, round, paused, round_ends, round_length, advent, verifier, … A comb may come as nested
// Pairs, a flat Pair, or a sequence.
type Node = { prim?: string; args?: Node[]; string?: string; int?: string; bytes?: string } | Node[];
const flat = (n: Node): Node[] => {
  const items = Array.isArray(n) ? n : n.prim === "Pair" && n.args ? n.args : null;
  return items ? items.flatMap((a, i) => (i === items.length - 1 ? flat(a) : [a])) : [n];
};
const storage = await (await get(`/blocks/head/context/contracts/${v.contract}/storage`)).json() as Node;
const s = flat(storage) as { prim?: string; string?: string; int?: string; bytes?: string }[];
// Some nodes (Tezos X's) answer even this in optimised form: addresses and keys as bytes, timestamps as ints.
const text = (n: { string?: string; bytes?: string } | undefined, decode: (hex: string) => string): string | undefined => {
  if (n?.string !== undefined) return n.string;
  try { return n?.bytes ? decode(n.bytes) : undefined; } catch { return undefined; }
};
if (text(s[0], encodeAddress) !== v.admin) fail("the admin is not the deployer");
if (s[1]?.prim !== "None") fail("an admin handover is pending");
if (s[2]?.int !== "1") fail("the contract is not at round 1");
if (s[3]?.prim !== "False") fail("the contract is paused");
if (text(s[7], encodeKey) !== v.verifier) fail("the verifier key is not the expected one");
console.log(`checked on ${v.rpc}: script, admin, verifier and initial state are as deployed`);
