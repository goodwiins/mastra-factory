#!/bin/bash
# Builds the server and its page from `src`, for start.sh. A running factory keeps its own build and does not notice.
# Usage: ./build.sh      Then restart the factory to use the new build.
# Each build is a folder of its own in `dist`, with its own copy of the packages, so nothing that is edited or
# installed later can reach it. `dist/current` names the one that starts next. To go back, write an older name there.
set -euo pipefail
cd "$(dirname "$0")"
root=$PWD
keep=3
[ -d node_modules ] || { echo "The packages are not installed: node_modules is missing."; exit 1; }
name=$(date '+%Y%m%d-%H%M%S')
new="$root/dist/$name"
mkdir -p dist
mkdir "$new"
# A build that fails leaves nothing behind, and the last good one stays in use.
trap 'rm -rf "$new"' EXIT
cp -R src package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json "$new/"
if [ -d patches ]; then cp -R patches "$new/"; fi
# A build made in this folder by hand leaves its page here. This build makes its own.
rm -rf "$new/src/mastra/public/factory"
echo "Copying the packages."
# -c shares the disk space with the original until one of the two changes.
cp -Rc "$(cd node_modules && pwd -P)" "$new/node_modules"
echo "Building."
# Mastra's own install step is left out. It needs the network, and when it fails Mastra can still report a good
# build. The packages copied above are the tested ones.
if ! (cd "$new" && MASTRA_TELEMETRY_DISABLED=1 MASTRA_BUILD_SKIP_INSTALL=true npm run build) > "$new/build.log" 2>&1; then
    cat "$new/build.log"
    echo "The build failed. Nothing was changed."
    exit 1
fi
# The built server also names packages that only other packages asked for. pnpm keeps those in a folder of its own.
node - "$new" <<'JS'
const { existsSync, mkdirSync, readFileSync, symlinkSync } = require('node:fs');
const { dirname, join, relative } = require('node:path');
const root = process.argv[2];
const output = join(root, '.mastra', 'output');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
for (const file of ['index.mjs', join('factory', 'index.html')]) {
  if (!existsSync(join(output, file))) throw new Error(`The build has no ${file}.`);
}
for (const [name, wanted] of Object.entries(read(join(output, 'package.json')).dependencies)) {
  const place = join(root, 'node_modules', name);
  if (!existsSync(place)) {
    const kept = join(root, 'node_modules', '.pnpm', 'node_modules', name);
    if (!existsSync(kept)) throw new Error(`The package ${name} is not installed.`);
    mkdirSync(dirname(place), { recursive: true });
    symlinkSync(relative(dirname(place), kept), place);
  }
  const { version } = read(join(place, 'package.json'));
  if (/^\d/.test(wanted) && version !== wanted) throw new Error(`The build needs ${name} ${wanted}, but ${version} is installed.`);
}
JS
# In one step, so that a start at this moment finds the old name or the new one.
echo "$name" > dist/current.new
mv dist/current.new dist/current
trap - EXIT
echo "Built dist/$name. Restart the factory to use it."
# Older builds go, except one that still runs.
ls -1 dist | grep -E '^[0-9]{8}-[0-9]{6}$' | sort -r | tail -n +$((keep + 1)) | while IFS= read -r old; do
    if pgrep -f "$root/dist/$old/.mastra/output/index.mjs" >/dev/null; then continue; fi
    rm -rf "$root/dist/$old"
    echo "Removed the old build $old."
done
