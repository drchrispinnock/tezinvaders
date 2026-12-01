#!/usr/bin/env bash
# Originate TezInvaders on Tezos Mainnet (L1) with the admin key in the Signet wallet, check it on an
# independent node, and write the KT1 into src/chain/networks.json. Asks for the key's password.
#   contract/scripts/deploy-mainnet.sh
# Then: switch networks.json's "default" to mainnet, redeploy the verifier and the site, commit.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
export BASE_DIR="${BASE_DIR:-$HOME/.signet}"
export ADMIN="${ADMIN:-TezInvaders Admin account}"
exec "$HERE/deploy-network.sh" mainnet
