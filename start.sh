#!/bin/bash
# Start the local factory at http://localhost:4111, for this Mac only.
# Usage: ./start.sh [data folder] [port]
# env -i keeps API keys and tokens of the calling shell away from it.
set -euo pipefail
cd "$(dirname "$0")"
data="${1:-$PWD/.data}"
port="${2:-4111}"
umask 077
mkdir -p "$data/home" "$data/sandboxes"
chmod 700 "$data"
# Losing this file makes saved credentials unreadable. It never leaves this Mac.
if [ ! -s "$data/secrets" ]; then
    for name in SESSION_SECRET STATE_SECRET ENCRYPTION_KEY; do
        echo "$name=$(openssl rand -base64 32)"
    done > "$data/secrets"
fi
# The first account is the owner's. After the next start nobody can add another.
# Only a clear "no account yet" opens sign-up. Any other error, such as a locked file, keeps it closed.
first=0
if [ ! -e "$data/factory.db" ]; then
    first=1
elif accounts=$(sqlite3 -readonly "$data/factory.db" 'select count(*) from user' 2>&1); then
    if [ "$accounts" = 0 ]; then first=1; fi
else
    case "$accounts" in
        *"no such table: user"*) first=1 ;;
        *) echo "The accounts could not be counted, so sign-up stays closed: ${accounts//$'\n'/ }" >&2 ;;
    esac
fi
settings=()
while IFS= read -r line; do settings+=("$line"); done < <(cat "$data/secrets"; [ ! -f "$data/linear" ] || cat "$data/linear"; [ ! -f "$data/github" ] || cat "$data/github")
# A crash or restart of the Mac leaves this file behind. Its process number can by then belong to another
# program, and Mastra would refuse to start. A factory that really runs keeps its lock.
lock=.mastra/dev.lock
if [ -f "$lock" ]; then
    owner=$(sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p' "$lock")
    case "$(ps -o command= -p "${owner:-0}" 2>/dev/null || true)" in
        *"factory dev"*) ;;
        *) rm -f "$lock" ;;
    esac
fi
exec env -i PATH="$PATH" LANG=en_US.UTF-8 HOME="$data/home" FACTORY_DATA="$data" FIRST_ACCOUNT="$first" \
    "${settings[@]}" MASTRA_TELEMETRY_DISABLED=1 MASTRACODE_GITHUB_ISSUE_RECONCILE_INTERVAL_MS=300000 MASTRA_HOST=127.0.0.1 HOST=127.0.0.1 PORT="$port" CLAUDE_PORT="${CLAUDE_PORT:-4113}" \
    MASTRACODE_PUBLIC_URL="http://localhost:$port" \
    ./node_modules/.bin/mastra factory dev
