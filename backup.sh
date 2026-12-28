#!/bin/bash
# Copies the database and the small files beside it to backups/<date-time> in the data folder.
# Usage: ./backup.sh [data folder] [how many to keep]      It keeps the newest 5 of its own. Stop the factory first.
# The copy holds your keys, like the data folder itself. It leaves out the agents' folders, which are large.
# To go back: stop the factory, remove factory.db, factory.db-wal and factory.db-shm, and copy these files over it.
set -euo pipefail
cd "$(dirname "$0")"
data="${1:-$PWD/.data}"
keep="${2:-5}"
[[ "$keep" =~ ^[1-9][0-9]*$ ]] || { echo "Usage: ./backup.sh [data folder] [how many to keep]"; exit 2; }
[ -f "$data/factory.db" ] || { echo "There is no factory.db in $data."; exit 1; }
data=$(cd "$data" && pwd)
command -v lsof >/dev/null || { echo "lsof is missing, so it is not certain that the factory is stopped. Nothing was copied."; exit 1; }
running() {
    lsof -t -- "$data/factory.db" 2>/dev/null && return 0
    # Between a crash and the next start nobody has the database open, but macOS is about to start the server.
    ps -axo command= | awk -v run="login/run.sh $data " 'index($0, run) && !index($0, "awk -v") { found = 1 } END { exit !found }'
}
if running >/dev/null; then
    echo "The factory runs on $data. A copy of a database in use can be broken. Stop it first with login/uninstall.sh."
    exit 1
fi
umask 077
name=$(date '+%Y%m%d-%H%M%S')
new="$data/backups/$name"
mkdir -p "$data/backups"
mkdir "$new"
# A backup that is not whole is worse than none.
trap 'rm -rf "$new"' EXIT
for file in factory.db factory.db-wal factory.db-shm secrets linear github phone.json always.json factories.json merge.json real-files.json reviews second-reviews; do
    [ ! -e "$data/$file" ] || cp -Rp "$data/$file" "$new/"
done
if running >/dev/null; then echo "The factory was started meanwhile, so this copy is not kept. Stop it and try again."; exit 1; fi
# Opening a database can change it, so another copy is opened.
mkdir "$new/check"
cp -p "$new"/factory.db* "$new/check/"
state=$(sqlite3 "$new/check/factory.db" 'pragma quick_check' 2>&1) || true
rm -rf "$new/check"
[ "$state" = ok ] || { echo "The copied database is damaged, so the copy is not kept: ${state:0:300}"; exit 1; }
trap - EXIT
echo "Saved $new ($(du -sh "$new" | cut -f1 | tr -d ' '))."
# Only folders with a name that this script gives. Your own backups stay.
ls -1 "$data/backups" | grep -E '^[0-9]{8}-[0-9]{6}$' | sort -r | tail -n +$((keep + 1)) | while IFS= read -r old; do
    rm -rf "${data:?}/backups/$old"
    echo "Removed the older backup $old."
done
