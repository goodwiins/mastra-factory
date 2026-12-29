#!/bin/bash
# The login item runs this. When Mastra's server crashes, the program that started it can stay, and macOS sees
# nothing wrong. A server that hangs looks fine to macOS too. So this ends everything once the server is gone or
# no longer answers, and macOS starts it again.
# Usage: login/run.sh <data folder> <port> [built]      The last word goes to start.sh as it is.
set -u
cd "$(dirname "$0")/.." || exit 1
data=$1
port=$2
mode="${3:-dev}"
say() { echo "$(date '+%F %T') $1"; }
./start.sh "$data" "$port" "$mode" &
factory=$!
trap 'kill "$factory" 2>/dev/null; wait "$factory"; exit 0' TERM INT
# In watch mode the server is a child of the program that start.sh became. A built server is that program itself.
server() {
    if [ "$mode" = built ]; then
        ps -o command= -p "$factory" 2>/dev/null | grep -q '\.mastra/output/index\.mjs' && echo "$factory"
    else
        pgrep -P "$factory" -f '\.mastra/output/index\.mjs' | head -1
    fi
}
# Any answer counts, also "sign in first". Waiting this way lets a stop from macOS through at once.
answers() {
    /usr/bin/curl -s -o /dev/null -m 5 "http://127.0.0.1:$port/" &
    wait $!
}
seen=0
gone=0
up=0
silent=0
next=0
tidy=0
last=
while kill -0 "$factory" 2>/dev/null; do
    now=$(server)
    if [ -n "$now" ]; then
        seen=1
        gone=0
        last=$now
    else
        gone=$((gone + 1))
    fi
    # The first start can be slow, and a built one may have to build first. Later, in watch mode, a change of the
    # code restarts the server within seconds.
    if [ "$gone" -ge $((seen ? 8 : 90)) ]; then
        say "The server is gone. Starting again."
        break
    fi
    # A restart stops working agents, so it takes nine silent tries in a row, about 90 seconds, and only after the
    # server has answered once. Tries are counted and not minutes, because the Mac can sleep in between.
    if [ "$SECONDS" -ge "$next" ]; then
        next=$((SECONDS + 10))
        if answers; then
            up=1
            silent=0
        elif [ "$up" = 1 ]; then
            silent=$((silent + 1))
            if [ "$silent" -ge 9 ]; then
                say "The server has not answered $silent times in a row. Starting again."
                break
            fi
        fi
    fi
    # Here, because this is the only part that always runs. A log can grow for weeks without a restart.
    if [ "$SECONDS" -ge "$tidy" ]; then
        tidy=$((SECONDS + 3600))
        login/rotate-logs.sh "$data/logs"
    fi
    sleep 2 &
    wait $!
done
kill -0 "$factory" 2>/dev/null || say "The server is gone. Starting again."
kill "$factory" 2>/dev/null
# A program that hangs does not stop when asked. A server that works may need 12 seconds to finish its answers.
for _ in $(seq 1 15); do kill -0 "$factory" 2>/dev/null || break; sleep 1; done
kill -9 "$factory" 2>/dev/null
# A server left behind would keep the port and the database, and no new one could start.
if [ -n "$last" ] && ps -o command= -p "$last" 2>/dev/null | grep -q '\.mastra/output/index\.mjs'; then kill -9 "$last"; fi
exit 1
