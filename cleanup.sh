#!/bin/bash
# Finds what agents left behind and nobody needs any more. It only lists, until you say `go`.
# Usage: ./cleanup.sh [data folder] [days]        list
#        ./cleanup.sh [data folder] [days] go     remove
#
# A chat has a folder in `sandboxes`, its lock file in `locks` and the commits it pushed in `outbox`. The rules:
# 1. The chat was deleted, and nothing of it was touched for a day: all three go.
# 2. The chat still exists, but it is on no card that is being worked on, and neither the chat nor its folder was
#    touched for 14 days (or the days you give): its folder and lock go. You can still open the chat, and it should
#    get a fresh copy of the project, but changes that it never pushed are lost.
#    A chat that pushed something keeps its folder: a fresh copy would not have those commits and could not push.
#    A running factory can still hold the folder, so this happens only while it is stopped.
# Everything else stays, and so does everything when the chats cannot be read. Keys, the database, settings,
# reviews and backups are never touched. Logs over 10 MB are shortened by login/rotate-logs.sh.
set -euo pipefail
cd "$(dirname "$0")"
data="$PWD/.data"
days=14
go=
for word in "$@"; do
    if [ "$word" = go ]; then go=1
    elif [[ "$word" =~ ^[0-9]+$ ]]; then days=$((10#$word))
    else data=$word; fi
done
[ "$days" -ge 1 ] || { echo "Give at least 1 day."; exit 2; }
[ -f "$data/factory.db" ] && [ -d "$data/sandboxes" ] || { echo "$data is not a data folder of the factory."; exit 1; }
command -v lsof >/dev/null || { echo "lsof is missing, so it is not certain what is in use. Nothing was done."; exit 1; }
data=$(cd "$data" && pwd -P)
umask 077

# Between a crash and the next start nobody has the database open, but macOS is about to start the server.
starting() { ps -axo command= | awk -v run="login/run.sh $data " 'index($0, run) && !index($0, "awk -v") { found = 1 } END { exit !found }'; }
running=
if lsof -t -- "$data/factory.db" >/dev/null 2>&1 || starting; then running=1; fi
work=$(mktemp -d "$data/.cleanup.XXXXXX")
trap 'rm -rf "$work"' EXIT
# Never the database itself: opening it while the server runs can crash the server. The list of folders is made
# first, so that a chat that starts now is in the database but not in the list.
for kind in sandboxes locks outbox; do ls -1 "$data/$kind" 2>/dev/null || true; done | sed 's/\.sb$//' | sort -u > "$work/names"
for file in factory.db factory.db-wal; do [ ! -e "$data/$file" ] || cp -c "$data/$file" "$work/$file" 2>/dev/null || cp "$data/$file" "$work/$file"; done
ask() { sqlite3 "$work/factory.db" "$1" 2>> "$work/errors"; }
since=$(date -u -v-"${days}"d '+%Y-%m-%dT%H:%M:%S')
known=1
{
    [ "$(ask 'pragma quick_check')" = ok ] &&
    ask "select id from source_control_sessions" > "$work/chats" &&
    [ -s "$work/chats" ] &&
    ask "select s.id from source_control_sessions s join factory_run_bindings b on b.session_id = s.session_id where b.status = 'active'" > "$work/working" &&
    ask "select id from source_control_sessions where updated_at > '$since'
         union select s.id from source_control_sessions s join mastra_threads t on substr(t.id, 1, 36) = s.session_id or t.resourceId = s.session_id
         where t.updatedAt > '$since'" > "$work/recent"
} || known=
# The folders that programs work in right now.
lsof -a -u "$(id -u)" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' > "$work/used" || true

echo "Data folder: $data"
if [ "$running" ]; then echo "The factory is running."; else echo "The factory is stopped."; fi
[ "$known" ] || echo "The chats could not be read, so all of their folders stay: $(head -c 300 "$work/errors" 2>/dev/null | tr '\n' ' ')"
total=0
later=0
kept=0
touched() { find "$@" -mtime -"$age" -print -quit 2>/dev/null | grep -q .; }
size() { du -sk "$@" 2>/dev/null | awk '{ sum += $1 } END { print sum + 0 }'; }
show() { awk -v k="$1" 'BEGIN { if (k > 1048576) printf "%.1f GB", k / 1048576; else if (k > 1024) printf "%.0f MB", k / 1024; else printf "%d KB", k }'; }
# Git can move the names of branches from their own files into packed-refs.
pushed() { [ -n "$(find "$data/outbox/$1" -type f \( -path '*/refs/heads/*' -o -name packed-refs \) -print -quit 2>/dev/null)" ]; }
remove() {
    # Some tools make folders read-only.
    for path in "$@"; do rm -rf "$path" 2>/dev/null || { chmod -R u+w "$path"; rm -rf "$path"; }; done
}
while IFS= read -r id; do
    # Anything that is not named like a chat was not made by the server.
    if ! [[ "$id" =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ]]; then echo "Keep    $id: not the name of a chat."; continue; fi
    parts=()
    for path in "$data/sandboxes/$id" "$data/locks/$id.sb"; do [ ! -e "$path" ] || parts+=("$path"); done
    gone=
    if [ "$known" ] && ! grep -qxF "$id" "$work/chats"; then
        gone=1
        [ ! -e "$data/outbox/$id" ] || parts+=("$data/outbox/$id")
    fi
    [ "${#parts[@]}" -gt 0 ] || continue
    age=$days
    [ -z "$gone" ] || age=1
    why=
    if [ -z "$known" ]; then why="the chats could not be read"
    elif grep -qF "$data/sandboxes/$id" "$work/used"; then why="a program works in it"
    elif [ -z "$gone" ] && grep -qxF "$id" "$work/working"; then why="its card is being worked on"
    elif [ -z "$gone" ] && grep -qxF "$id" "$work/recent"; then why="the chat was used in the last $days days"
    elif [ -z "$gone" ] && pushed "$id"; then why="it pushed commits, which a fresh copy would not have"
    elif touched "${parts[@]}"; then why="touched in the last $age day(s)"
    fi
    if [ "$why" ]; then kept=$((kept + 1)); echo "Keep    $id: $why."; continue; fi
    kb=$(size "${parts[@]}")
    if [ "$gone" ]; then why="the chat was deleted"; else why="the chat and its folder were not used for $days days"; fi
    if [ -z "$gone" ] && [ "$running" ]; then
        later=$((later + kb))
        echo "Later   $id: $(show "$kb"), $why. Stop the factory first."
        continue
    fi
    total=$((total + kb))
    if [ "$go" ]; then
        remove "${parts[@]}"
        echo "Removed $id: $(show "$kb"), $why."
    else
        echo "Remove  $id: $(show "$kb"), $why."
    fi
done < "$work/names"
if [ -d "$data/logs" ]; then
    if [ "$go" ]; then login/rotate-logs.sh "$data/logs"; else login/rotate-logs.sh "$data/logs" list; fi
fi
if [ "$go" ]; then echo "Removed $(show "$total"). Kept $kept chats."; else echo "This would remove $(show "$total") and keep $kept chats. Nothing was changed. To do it, add: go"; fi
[ "$later" = 0 ] || echo "Another $(show "$later") can go while the factory is stopped."
