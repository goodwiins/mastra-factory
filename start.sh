#!/bin/bash
# Start the local factory at http://localhost:4111, for this Mac only.
# Usage: ./start.sh [data folder] [port] [dev | built]
# `dev`, the usual way for now, runs `src` itself. It restarts at every save there, which stops working agents.
# `built` runs what ./build.sh built last, so a change in `src` does nothing until you build and restart.
# To try either one, use a copy of this folder with a data folder and ports of its own:
# CLAUDE_PORT=4313 ./start.sh /path/to/test-data 4311 built
# env -i keeps API keys and tokens of the calling shell away from it.
set -euo pipefail
cd "$(dirname "$0")"
root=$PWD
data="${1:-$PWD/.data}"
port="${2:-4111}"
mode="${3:-dev}"
case "$mode" in built | dev) ;; *) echo "Usage: ./start.sh [data folder] [port] [dev | built]" >&2; exit 2 ;; esac
# A second factory on the same data would end the first one's agents, and even counting the accounts below can
# crash a server that has the database open.
if [ -e "$data/factory.db" ] && users=$(lsof -t -- "$data/factory.db" 2>/dev/null); then
    echo "The database in $data is in use by process ${users//$'\n'/, }. Stop that factory first." >&2
    exit 1
fi
umask 077
mkdir -p "$data/home" "$data/sandboxes"
chmod 700 "$data"
# The server runs in another folder than this script, so it needs the whole path.
data=$(cd "$data" && pwd)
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
server=(env -i PATH="$PATH" LANG=en_US.UTF-8 HOME="$data/home" FACTORY_DATA="$data" FIRST_ACCOUNT="$first"
    "${settings[@]}" MASTRA_TELEMETRY_DISABLED=1 MASTRACODE_GITHUB_ISSUE_RECONCILE_INTERVAL_MS=300000 MASTRA_HOST=127.0.0.1 HOST=127.0.0.1 PORT="$port" CLAUDE_PORT="${CLAUDE_PORT:-4113}"
    MASTRACODE_PUBLIC_URL="http://localhost:$port")
if [ "$mode" = dev ]; then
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
    exec "${server[@]}" ./node_modules/.bin/mastra factory dev
fi
built() { [ -s dist/current ] && [ -f "dist/$(cat dist/current)/.mastra/output/index.mjs" ]; }
if ! built; then
    echo "Nothing is built yet, so this start builds first."
    ./build.sh
    built || { echo "There is no build to start." >&2; exit 1; }
fi
build="$root/dist/$(cat dist/current)"
for part in src package.json pnpm-lock.yaml; do
    # `public` is left out because a build puts the page there.
    if ! diff -rq -x public -x .DS_Store "$part" "$build/$part" >/dev/null 2>&1; then
        echo "$(date '+%F %T') The code is not the same as in the build ${build##*/}, which starts now. Run ./build.sh and restart to use the changes."
        break
    fi
done
# NODE_ENV and MASTRA_PROJECT_ROOT are what `mastra start` sets, and like it this runs in the folder of the build,
# where Mastra looks for the page. Without the extra process of `mastra start`, a server that crashes or hangs is
# the very process that login/run.sh watches.
cd "$build/.mastra/output"
exec "${server[@]}" NODE_ENV=production MASTRA_PROJECT_ROOT="$root" node "$build/.mastra/output/index.mjs"
