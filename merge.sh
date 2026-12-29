#!/bin/bash
# Shows or changes whether approved pull requests are merged without you. It counts at once, without a restart.
# Usage: ./merge.sh [off | try | on]    try: only write down what would be merged
set -euo pipefail
data="$(cd "$(dirname "$0")" && pwd)/.data"
file="$data/merge.json"
case "${1:-}" in
    off | try | on)
        printf '{"mode": "%s"}\n' "$1" > "$file.new"
        mv "$file.new" "$file"
        ;;
    "") ;;
    *) echo "Usage: ./merge.sh [off | try | on]"; exit 2 ;;
esac
case "$(cat "$file" 2> /dev/null || true)" in
    '{"mode": "on"}') echo "On: approved pull requests are merged when all is well." ;;
    '{"mode": "try"}') echo "Trial: nothing is merged. The log says what would be." ;;
    *) echo "Off: you merge everything yourself." ;;
esac
if [ -f "$data/logs/merges.log" ]; then tail -n 15 "$data/logs/merges.log"; fi
