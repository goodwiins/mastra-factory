#!/bin/bash
# Keeps the logs small. A log over the limit is copied to <name>.log.1, older copies move up, and the log is emptied.
# macOS keeps a log open while the program runs, so the file itself has to stay. It adds each line at the end of the
# file, also after the file was emptied. A line written between the copy and the emptying is lost.
# Usage: login/rotate-logs.sh <log folder> [list]      With `list` it only says what it would do.
# LOG_LIMIT is the limit in bytes, LOG_KEEP the number of old copies.
set -u
folder=$1
only="${2:-}"
limit="${LOG_LIMIT:-10485760}"
keep="${LOG_KEEP:-3}"
umask 077
for log in "$folder"/*.log; do
    [ -f "$log" ] && [ ! -L "$log" ] || continue
    size=$(stat -f %z "$log")
    [ "$size" -gt "$limit" ] || continue
    if [ "$only" = list ]; then
        echo "Would shorten $log: $((size / 1024)) KB, over the limit of $((limit / 1024)) KB."
        continue
    fi
    n=$keep
    while [ "$n" -gt 1 ]; do
        [ ! -f "$log.$((n - 1))" ] || mv -f "$log.$((n - 1))" "$log.$n"
        n=$((n - 1))
    done
    # Without a good copy the log stays as it is.
    cp -p "$log" "$log.1" && : > "$log" && echo "$(date '+%F %T') Shortened ${log##*/}. The older lines are in ${log##*/}.1."
done
exit 0
