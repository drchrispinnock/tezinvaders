#!/usr/bin/env bash
# Originate the contract on one network from src/chain/networks.json and write the KT1 back.
# Goes through contract/scripts/originate.ts (octez.js), so it works on networks whose protocol the
# installed octez-client does not know (Quantumnet runs Alpha); octez-client only supplies the key.
#   contract/scripts/deploy-network.sh <name>        e.g. ushuaianet, tezosx-shadownet
# After originating it checks the contract on an independent node (contract/scripts/check-deployed.ts) before
# writing the address. Env: ADMIN (octez-client alias, default tezinvaders-admin), BASE_DIR (the octez-client
# wallet holding it, default ~/.tezos-client; an encrypted key's password is asked on the terminal), VERIFIER (edpk; default from .env's
# VERIFIER_PUBLIC_KEY), ROUND_LENGTH as for deploy.sh. Refuses to run while the admin
# has no tez on that network (fund it from the network's faucet first). Afterwards redeploy the
# site (npm run deploy:aws) so the new address ships.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$HERE/../.."
NETWORKS="$ROOT/src/chain/networks.json"
NAME="${1:?usage: deploy-network.sh <network name from networks.json>}"
ADMIN="${ADMIN:-tezinvaders-admin}"
BASE_DIR="${BASE_DIR:-$HOME/.tezos-client}"
# Origination burns about 6.1 tez of storage on L1 (24 kB at 0.25 tez/kB) plus fees; on Tezos X (L2) the burn
# is 1 mutez a byte and the whole origination costs about 0.11 tez. MIN_MUTEZ is set below, once the layer is known.

entry() { node -e 'const n = require(process.argv[1]).networks.find((x) => x.name === process.argv[2]); if (!n) { console.error("no network " + process.argv[2]); process.exit(2); } console.log(n[process.argv[3]] ?? "")' "$NETWORKS" "$NAME" "$1"; }
RPC=$(entry rpcUrl); LAYER=$(entry layer); TZKT=$(entry tzktApi); FAUCET=$(entry faucet); EXISTING=$(entry contractAddress)
if [ "$LAYER" = l2 ]; then MIN_MUTEZ="${MIN_MUTEZ:-500000}"; else MIN_MUTEZ="${MIN_MUTEZ:-6500000}"; fi

CHAIN_ID=$(entry chainId)
# The chain's own verifier key when .env has one (Quantumnet: ML-DSA), else the shared key.
if [ -z "${VERIFIER:-}" ] && [ -f "$ROOT/.env" ]; then VERIFIER=$( (grep "^VERIFIER_PUBLIC_KEY_${CHAIN_ID}=" "$ROOT/.env"; grep "^VERIFIER_PUBLIC_KEY=" "$ROOT/.env") | head -1 | cut -d= -f2- || true); fi
VERIFIER="${VERIFIER:?set VERIFIER to the verifier public key, edpk… (or VERIFIER_PUBLIC_KEY in .env)}"

# The wallet's public key hashes, read directly: octez-client needs a node whose protocol it knows even for this.
admin_addr=$(node -e 'const e = JSON.parse(require("fs").readFileSync(process.argv[1] + "/public_key_hashs", "utf8")).find((x) => x.name === process.argv[2]); console.log(e ? e.value : "")' "$BASE_DIR" "$ADMIN")
if ! [[ "$admin_addr" =~ ^tz[1-5][1-9A-HJ-NP-Za-km-z]{33}$ ]]; then echo "no address for alias $ADMIN in $BASE_DIR" >&2; exit 1; fi
balance=$(curl -sS -m 15 "$RPC/chains/main/blocks/head/context/contracts/$admin_addr/balance" | tr -d '"')
# The node's answer must be a plain number before it goes anywhere near $(( )), which would evaluate
# anything else as an expression (including command substitutions in array subscripts).
if ! [[ "$balance" =~ ^[0-9]{1,20}$ ]]; then echo "the RPC did not answer the admin's balance with a number" >&2; exit 1; fi
echo "$NAME: rpc $RPC, admin $admin_addr has $((balance / 1000000)).$(printf '%06d' $((balance % 1000000))) tez"
if [ "${balance:-0}" -lt "$MIN_MUTEZ" ]; then
  echo "The admin needs at least $((MIN_MUTEZ / 1000000)).$(printf '%06d' $((MIN_MUTEZ % 1000000)) | sed 's/0*$//') tez on $NAME to originate.${FAUCET:+ Faucet: $FAUCET}" >&2
  exit 1
fi
[ -n "$EXISTING" ] && echo "note: $NAME already has $EXISTING; the new contract replaces it in networks.json"

wait=""; [ "$LAYER" = l2 ] && wait="--no-wait"   # the Tezos X node never reports confirmations (plain string: macOS bash 3.2 chokes on empty arrays)
# shellcheck disable=SC2086
# Printable characters only: node error text may carry terminal escape sequences from the RPC.
printable() { LC_ALL=C tr -cd '[:print:]\n'; }
out=$(node "$HERE/originate.ts" --rpc "$RPC" --admin "$ADMIN" --base-dir "$BASE_DIR" --verifier "$VERIFIER" --round-length "${ROUND_LENGTH:-86400}" $wait 2>&1) || { echo "$out" | grep -v "^\s*at " | tail -15 | printable; echo "origination failed" >&2; exit 1; }
# originate.ts computes both from the signed operation; still accept nothing but one well-formed value each.
hash=$(echo "$out" | sed -n "s/^Operation hash is '\(o[1-9A-HJ-NP-Za-km-z]\{50\}\)'$/\1/p" | head -1)
kt=$(echo "$out" | sed -n "s/^New contract \(KT1[1-9A-HJ-NP-Za-km-z]\{33\}\) originated$/\1/p" | head -1)
if [ -z "$kt" ]; then echo "$out" | tail -15 | printable; echo "origination failed" >&2; exit 1; fi
echo "injected $hash"
# Before the address goes anywhere, ask an independent node (the entry's first rpcFallbacks) whether the contract
# there is ours: chain id, the pinned script, and the initial storage. Without a fallback, the same RPC is asked.
CHECK_RPC=$(node -e 'const n = require(process.argv[1]).networks.find((x) => x.name === process.argv[2]); console.log((n.rpcFallbacks ?? [])[0] ?? "")' "$NETWORKS" "$NAME")
[ -n "$CHECK_RPC" ] || { CHECK_RPC=$RPC; echo "note: $NAME lists no independent node (rpcFallbacks); checking against $RPC itself"; }
if ! node "$HERE/check-deployed.ts" --rpc "$CHECK_RPC" --chain-id "$CHAIN_ID" --contract "$kt" --admin "$admin_addr" --verifier "$VERIFIER" 2>&1 | printable; then
  echo "the deployed contract did not check out; networks.json left unchanged" >&2; exit 1
fi
node -e '
const fs = require("fs"); const [file, name, kt] = process.argv.slice(1);
if (!/^KT1[1-9A-HJ-NP-Za-km-z]{33}$/.test(kt)) { console.error("not a KT1 address"); process.exit(1); }
const text = fs.readFileSync(file, "utf8");
const re = new RegExp(`("name": "${name}"[\\s\\S]*?"contractAddress": ")[^"]*(")`);
if (!re.test(text)) { console.error("could not find the entry to update"); process.exit(1); }
fs.writeFileSync(file, text.replace(re, `$1${kt}$2`));' "$NETWORKS" "$NAME" "$kt"
echo "$NAME contract: $kt (written to src/chain/networks.json). Now: git commit, then npm run deploy:aws."
