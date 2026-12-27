#!/bin/bash
# Ask for the Linear app's secret in a private window and save it for start.sh.
# Usage: ./connect-linear.sh <client id> [data folder]
set -euo pipefail
cd "$(dirname "$0")"
id="${1:?Give the Linear client ID}"
data="${2:-$PWD/.data}"
umask 077
secret=$(osascript -e 'activate' -e 'text returned of (display dialog "Paste the Linear Client secret. It is saved on this Mac only." default answer "" with title "SWE Factory" with hidden answer)')
for value in "$id" "$secret"; do
    [[ "$value" =~ ^[A-Za-z0-9_-]{8,200}$ ]] || { echo "That does not look like a Linear ID or secret. Nothing was saved."; exit 1; }
done
printf 'LINEAR_CLIENT_ID=%s\nLINEAR_CLIENT_SECRET=%s\n' "$id" "$secret" > "$data/linear"
echo "Saved. Restart the server to use it."
