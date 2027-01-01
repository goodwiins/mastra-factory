#!/bin/bash
# Shows or changes whether approved pull requests are merged without you. It counts at once, without a restart.
# Usage: ./merge.sh [off | try | on] [data folder]    try: only write down what would be merged
set -euo pipefail
data="${2:-${DATA:-$(cd "$(dirname "$0")" && pwd)/.data}}"
[ "$#" -le 2 ] || { echo "Usage: ./merge.sh [off | try | on] [data folder]"; exit 2; }
file="$data/merge.json"
case "${1:-}" in
    off | try | on)
        printf '{"mode": "%s"}\n' "$1" > "$file.new"
        mv "$file.new" "$file"
        ;;
    "") ;;
    *) echo "Usage: ./merge.sh [off | try | on] [data folder]"; exit 2 ;;
esac
mode=$(node - "$file" <<'JS'
const { readFileSync } = require('node:fs');
try {
    const { mode } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
    console.log(mode === 'on' || mode === 'try' ? mode : 'off');
} catch { console.log('off'); }
JS
)
case "$mode" in
    on) echo "On: approved pull requests are merged when all is well." ;;
    try) echo "Trial: nothing is merged. The log says what would be." ;;
    *) echo "Off: you merge everything yourself." ;;
esac
echo "Settings: $file"
if [ -f "$data/logs/merges.log" ]; then tail -n 15 "$data/logs/merges.log"; fi
