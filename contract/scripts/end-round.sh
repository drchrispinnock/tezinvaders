#!/usr/bin/env bash
# Call end_round once the current round's deadline and the grace after it have passed. Safe to run from cron or launchd;
# it does nothing while a round is still running. The contract also settles itself on the
# first ticket bought after the deadline, so this is only the backstop for quiet rounds.
# Calls through octez.js (contract/scripts/call.ts) rather than octez-client, so it also works on
# networks whose protocol the installed client does not know (Quantumnet), and does not wait for
# inclusion (the Tezos X node never reports it). Any funded key works as SIGNER once the
# deadline is past. Use a dedicated low-balance key that is NOT the admin (the launchd job uses
# tezinvaders-backstop): the admin may end a round at any time, so an RPC that lied about the
# deadline would get an admin's call through and pay the pool out early. A non-admin call is
# refused on chain (ROUND_RUNNING) unless the deadline really has passed.
# Usage: ENDPOINT=https://rpc.shadownet.teztnets.com CONTRACT=KT1… SIGNER=<alias> contract/scripts/end-round.sh
set -euo pipefail
ENDPOINT="${ENDPOINT:-https://rpc.shadownet.teztnets.com}"
CONTRACT="${CONTRACT:?set CONTRACT to the KT1 address}"
SIGNER="${SIGNER:?set SIGNER to an octez-client key alias}"

# round_ends straight from the RPC (field 9 of the storage comb), so no octez-client is needed.
round_ends=$(curl -sS -m 20 "$ENDPOINT/chains/main/blocks/head/context/contracts/$CONTRACT/storage" | node "$(dirname "$0")/round-ends.ts")
# Only a bare RFC 3339 UTC timestamp goes on (GNU date would accept and echo text in parentheses).
if ! [[ "$round_ends" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then echo "unexpected round_ends from the RPC" >&2; exit 1; fi
now=$(date -u +%s)
ends=$(date -u -j -f '%Y-%m-%dT%H:%M:%SZ' "$round_ends" +%s 2>/dev/null || date -u -d "$round_ends" +%s)
# The contract takes scores for GRACE (600 s) after the deadline and only the admin may end the round meanwhile.
GRACE=600
if [ "$now" -lt "$((ends + GRACE))" ]; then
  echo "Round still running until $round_ends (plus ${GRACE}s for late scores); nothing to do."
  exit 0
fi
echo "Deadline $round_ends and its grace have passed; ending the round."
node "$(dirname "$0")/call.ts" --rpc "$ENDPOINT" --contract "$CONTRACT" --entrypoint end_round --admin "$SIGNER"
