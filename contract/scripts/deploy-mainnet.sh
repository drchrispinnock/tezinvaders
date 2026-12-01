#!/usr/bin/env bash
# Originate TezInvaders on Tezos Mainnet with the admin key in the Signet wallet, check it on an
# independent node, and write the KT1 into src/chain/networks.json. Asks for the key's password.
#   contract/scripts/deploy-mainnet.sh                  # L1, needs 6.5 tez
#   contract/scripts/deploy-mainnet.sh tezosx-mainnet   # Tezos X (Etherlink's Michelson interface), needs 0.5 tez there
# Then: redeploy the verifier and the site, commit.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
NET="${1:-mainnet}"
case "$NET" in mainnet|tezosx-mainnet) ;; *) echo "usage: $0 [mainnet|tezosx-mainnet]" >&2; exit 2 ;; esac
export BASE_DIR="${BASE_DIR:-$HOME/.signet}"
export ADMIN="${ADMIN:-TezInvaders Admin account}"
exec "$HERE/deploy-network.sh" "$NET"
