#!/bin/bash
# Shows which agents work and which questions wait for you. Ends with 0 only when a restart of the factory loses nothing.
# It asks the server, which knows this best. It never opens the database, because that can stop a running server.
# Usage: ./idle.sh [data folder]
set -u
data="${1:-$(cd "$(dirname "$0")" && pwd)/.data}"
data="$(cd "$data" 2> /dev/null && pwd)" || { echo "There is no data folder ${1:-.data}."; exit 1; }
busy=0
unsure=""
when() { date -r "$1" '+%a %H:%M' 2> /dev/null || echo "an unknown time"; }

# 1. Ask the server. The file holds the address and a key that opens this one page. A new one is made at each start.
page="$data/claude/status.curl"
code=000
answer=""
transfer=0
if [ -r "$page" ]; then
    answer=$(curl -s -m 10 -K "$page" -w '\n%{http_code}' 2> /dev/null) || transfer=$?
    code="${answer##*$'\n'}"
    answer="${answer%$'\n'*}"
else
    # A server from before this page answers too, but refuses. Nothing at all means that it is down.
    code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:${CLAUDE_PORT:-4113}/status" 2> /dev/null)
fi
agents=0
questions=0
listed_agents=0
listed_questions=0
headers=0
if [ "$code" = 200 ] && [[ "$answer" == factory$'\t'* ]]; then
    server=up
    header_pattern=$'^factory\t([0-9]{1,9})\t([0-9]{1,9})$'
    while IFS= read -r line; do
        IFS=$'\t' read -r kind since title <<< "$line"
        case "$kind" in
            factory)
                headers=$((headers + 1))
                if [[ "$line" =~ $header_pattern ]]; then
                    agents=$((10#${BASH_REMATCH[1]})); questions=$((10#${BASH_REMATCH[2]}))
                else unsure="The server's answer was cut off or malformed."; fi ;;
            agent) echo "Works since $(when "$since"): $title"; busy=1; listed_agents=$((listed_agents + 1)) ;;
            question) echo "Waits for you since $(when "$since"): $title"; busy=1; listed_questions=$((listed_questions + 1)) ;;
            *) unsure="The server's answer was cut off or malformed." ;;
        esac
    done <<< "${answer%$'\n'}"
    [ "$headers" = 1 ] && [ "$listed_agents" = "$agents" ] && [ "$listed_questions" = "$questions" ] || unsure="The server's answer was cut off or malformed."
elif [ "$code" = 000 ]; then
    server=down
    echo "The factory does not run, or did not answer."
else
    server=unknown
    unsure="This server cannot say what works or waits (answer $code). It is older than this script, or has an error. Look at the board for questions."
fi
if [ "$transfer" != 0 ] && [ "$code" != 000 ]; then unsure="The server's answer was cut off (transfer failed)."; fi

# 2. Look at the runs of Claude Code themselves. Each has a folder and a program that names it.
programs=$(ps -axww -o command= | grep -F -- "--mcp-config $data/claude/run-" | grep -v grep)
if [ "$server" != up ] || [ "$agents$questions" = 00 ]; then
    for folder in "$data"/claude/run-*; do
        [ -d "$folder" ] || continue
        since=$(when "$(stat -f %m "$folder")")
        if grep -qF -- "$folder/" <<< "$programs"; then
            echo "Works since $since: a Claude Code run, title unknown"
            busy=1
        elif [ "$server" = unknown ]; then
            echo "Started $since: a Claude Code run whose program is gone"
        fi
    done
    # A program can outlive its folder, for example after a crash.
    if [ -n "$programs" ] && [ "$busy" = 0 ]; then
        echo "Works: $(grep -c . <<< "$programs") Claude Code program(s) of this factory that the server does not know"
        busy=1
    fi
fi
# A server that hangs also gives no answer. Its port or its program then still shows it.
if [ "$server" = down ]; then
    port=$(sed -n 's/^url = .*:\([0-9][0-9]*\)\/status"$/\1/p' "$page" 2> /dev/null)
    if lsof -nP -iTCP:"${port:-${CLAUDE_PORT:-4113}}" -sTCP:LISTEN > /dev/null 2>&1; then
        unsure="The server runs but did not answer in time."
    elif pgrep -f "login/run.sh $data " > /dev/null; then
        unsure="The login item is starting the server. Try again in a minute."
    fi
fi

# 3. A crash also ends runs, so an empty list after one does not mean that the work was finished.
crash=$(grep -aE 'The server (is gone|has not answered [0-9]+ times in a row)\. Starting again\.' "$data/logs/server.log" 2> /dev/null | tail -n 1)
if [ -n "$crash" ]; then
    at=$(date -j -f '%Y-%m-%d %H:%M:%S' "${crash:0:19}" +%s 2> /dev/null || echo 0)
    if [ $(($(date +%s) - at)) -lt 86400 ]; then
        echo "Note: the server crashed or hung at ${crash:0:19}. Agents that worked then were stopped, and their questions no longer count. Look at their cards."
    fi
fi

if [ -n "$unsure" ]; then echo "This list is not complete. $unsure"; fi
if [ "$busy" = 0 ] && [ -z "$unsure" ]; then
    echo "Nothing works and nothing waits. A restart loses nothing."
    exit 0
fi
echo "Do not restart now."
exit 1
