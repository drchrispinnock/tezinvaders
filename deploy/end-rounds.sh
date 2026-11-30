#!/usr/bin/env bash
# Backstop for the on-chain lazy settlement: once an hour, call end_round on every contract
# in src/chain/networks.json whose deadline has passed (contract/scripts/end-round.sh does the
# check). Installed on the admin's Mac by deploy/com.tezinvaders.end-rounds.plist; see README.
# Usage: SIGNER=<octez-client alias> deploy/end-rounds.sh
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SIGNER="${SIGNER:?set SIGNER to an octez-client key alias}"
NETWORKS="${NETWORKS:-$HERE/../src/chain/networks.json}"
# Exits non-zero when any contract's call failed, so launchd records it (the loop reads from process
# substitution rather than a pipe, so the flag survives it).
failed=0
while read -r net rpc kt; do
  echo "[$(date -u +%FT%TZ)] $net $kt"
  ENDPOINT="$rpc" CONTRACT="$kt" SIGNER="$SIGNER" "$HERE/../contract/scripts/end-round.sh" 2>&1 | grep -v '^Warning\|disclaimer\|^$\|Some commands\|^This is NOT'
  [ "${PIPESTATUS[0]}" -eq 0 ] || { failed=1; echo "[$(date -u +%FT%TZ)] $net: end-round failed"; }
done < <(node -e 'for (const n of require(process.argv[1]).networks) if (n.contractAddress) console.log(n.name, n.rpcUrl, n.contractAddress)' "$NETWORKS")
exit "$failed"
