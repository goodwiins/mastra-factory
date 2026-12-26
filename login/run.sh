#!/bin/bash
# The login item runs this. When Mastra's server crashes, the program that started it stays, and macOS
# sees nothing wrong. So this ends everything once the server is gone, and macOS starts it again.
# Usage: login/run.sh <data folder> <port>
set -u
cd "$(dirname "$0")/.." || exit 1
./start.sh "$1" "$2" &
factory=$!
trap 'kill "$factory" 2>/dev/null; wait "$factory"; exit 0' TERM INT
seen=0
gone=0
while kill -0 "$factory" 2>/dev/null; do
    if pgrep -P "$factory" -f '\.mastra/output/index\.mjs' >/dev/null; then
        seen=1
        gone=0
    else
        gone=$((gone + 1))
    fi
    # The first start can be slow. Later, a change of the code restarts the server within seconds.
    if [ "$gone" -ge $((seen ? 8 : 90)) ]; then
        echo "$(date '+%F %T') The server is gone. Starting again."
        kill "$factory" 2>/dev/null
        break
    fi
    # Waiting this way lets a stop from macOS through at once.
    sleep 2 &
    wait $!
done
# A program that hangs does not stop when asked.
for _ in $(seq 1 10); do kill -0 "$factory" 2>/dev/null || break; sleep 1; done
kill -9 "$factory" 2>/dev/null
exit 1
