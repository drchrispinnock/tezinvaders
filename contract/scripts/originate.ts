// Originate contract/tezinvaders.tz through octez.js rather than octez-client, so it works on
// networks whose protocol the installed client does not know (Quantumnet runs Alpha, and Mainnet a
// protocol newer than the installed client). Signs with the admin's key from an octez-client wallet
// (--base-dir, default ~/.tezos-client): an unencrypted key as is, an encrypted one after asking for its
// password on the terminal (never echoed, never an argument or variable). The key never leaves
// this process. Prints the operation hash and the KT1, both computed here from the signed bytes rather than
// taken from the node's answer: a lying RPC could otherwise name a look-alike contract it controls.
//
//   node contract/scripts/originate.ts --rpc <url> --verifier edpk… [--admin tezinvaders-admin]
//        [--base-dir ~/.tezos-client] [--round-length 86400] [--no-wait]

import { execFileSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { parseArgs } from "node:util";
import octez from "@tezos-x/octez.js";
import signer from "@tezos-x/octez.js-signer";
import utils from "@tezos-x/octez.js-utils";
import { blake2b } from "@noble/hashes/blake2.js";
const { TezosToolkit } = octez;
const { InMemorySigner } = signer;
const { PrefixV2, b58DecodeAndCheckPrefix, b58Encode, encodeOpHash } = utils;

/** The KT1 of the first origination in an operation: Blake2b-160 of (operation hash ‖ int32 index 0), as the protocol derives it. */
export function originatedAddress(opHash: string): string {
  const hash = b58DecodeAndCheckPrefix(opHash, [PrefixV2.OperationHash], true);
  const nonce = new Uint8Array(hash.length + 4);
  nonce.set(hash);                                  // the last four bytes stay 0: origination index 0
  return b58Encode(blake2b(nonce, { dkLen: 20 }), PrefixV2.ContractHash);
}

const { values } = parseArgs({ options: {
  rpc: { type: "string" }, verifier: { type: "string" }, admin: { type: "string", default: "tezinvaders-admin" },
  "base-dir": { type: "string", default: `${homedir()}/.tezos-client` },
  "round-length": { type: "string", default: "86400" },
  "no-wait": { type: "boolean", default: false },
} });
if (!values.rpc || !values.verifier) { console.error("usage: originate.ts --rpc <url> --verifier edpk… [--admin alias]"); process.exit(2); }

const here = new URL(".", import.meta.url).pathname;
/** Read a line from the terminal itself with echo off: stdout and stderr may be captured by the caller. */
function askPassword(prompt: string): string {
  const tty = openSync("/dev/tty", "r+");
  const stty = (arg: string) => execFileSync("stty", [arg], { stdio: [tty, "ignore", "ignore"] });
  writeSync(tty, prompt);
  stty("-echo");
  try {
    const buf = Buffer.alloc(1);
    let line = "";
    while (readSync(tty, buf, 0, 1, null) === 1 && buf[0] !== 10 && buf[0] !== 13) line += buf.toString("latin1");
    return Buffer.from(line, "latin1").toString("utf8");
  } finally {
    stty("echo");
    writeSync(tty, "\n");
    closeSync(tty);
  }
}

const keys = JSON.parse(readFileSync(`${values["base-dir"]}/secret_keys`, "utf8")) as { name: string; value: unknown }[];
const value = keys.find((k) => k.name === values.admin)?.value;
if (typeof value !== "string") { console.error(`no secret key for alias ${values.admin} in ${values["base-dir"]}`); process.exit(2); }
const tezos = new TezosToolkit(values.rpc);
if (value.startsWith("unencrypted:")) tezos.setSignerProvider(new InMemorySigner(value.slice("unencrypted:".length)));
else if (value.startsWith("encrypted:")) {
  try {
    tezos.setSignerProvider(await InMemorySigner.fromSecretKey(value.slice("encrypted:".length), askPassword(`Password for ${values.admin}: `)));
  } catch { console.error("could not decrypt the key: wrong password?"); process.exit(2); }
} else { console.error(`the key for ${values.admin} is not held in the wallet file (a Ledger or remote signer); originate.ts cannot sign with it`); process.exit(2); }
const admin = await tezos.signer.publicKeyHash();
const init = execFileSync("node", [`${here}storage.ts`, "--admin", admin, "--verifier", values.verifier, "--round-length", values["round-length"]!]).toString().trim();
const code = readFileSync(`${here}../tezinvaders.tz`, "utf8");

console.error(`originating on ${values.rpc} as ${admin}`);
// michel-codec only parses a top-level application when it is parenthesised.
const op = await tezos.contract.originate({ code, init: `(${init})` });
const hash = encodeOpHash(op.raw.opbytes);
const kt = originatedAddress(hash);
if (op.hash !== hash) console.error("warning: the node reported a different operation hash; using the one computed from the signed bytes");
if (op.contractAddress && op.contractAddress !== kt) { console.error("the node named a different contract than the operation originates; refusing to continue"); process.exit(1); }
console.log(`Operation hash is '${hash}'`);
if (!values["no-wait"]) await op.confirmation(1);
console.log(`New contract ${kt} originated`);
