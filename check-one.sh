#!/bin/bash
# Builds and runs one check. Usage: ./check-one.sh risk, or ./check-one.sh gate always alwaysCopy
set -euo pipefail
cd "$(dirname "$0")"
name="$1"
shift
if [ "$name" = gate ] && [ $# = 0 ]; then
    echo "Name the scenarios. Without names, gate-check starts the real claude." >&2
    exit 1
fi
scratch="$(mktemp -d /private/tmp/factory-check.XXXXXX)"
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/scratch" .mastra/checks
rm -rf .mastra/checks/hooks
cp -R hooks .mastra/checks/hooks
out=".mastra/checks/$name.mjs"
node_modules/.bin/esbuild "src/$name-check.ts" --bundle --platform=node --format=esm --packages=external --log-level=error --outfile="$out"
# Older checks name the scratch folder of the session that wrote them.
sed -i '' -E "s#/private/tmp/claude-501/s/[0-9]+/scratchpad#$scratch/scratch#g" "$out"
TMPDIR="$scratch/scratch" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0 node "$out" "$@"
