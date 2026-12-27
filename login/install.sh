#!/bin/bash
# Makes the factory and its iPhone link start when you log in to this Mac, and again after a crash.
# Usage: login/install.sh      Undo: login/uninstall.sh
# A test gives its own LABEL, ITEMS, DATA, PORT, CLAUDE_PORT and PHONE_PORT.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$PWD
label="${LABEL:-local.mastra-factory}"
items="${ITEMS:-$HOME/Library/LaunchAgents}"
data="${DATA:-$root/.data}"
port="${PORT:-4111}"
claude="${CLAUDE_PORT:-4113}"
phone="${PHONE_PORT:-4115}"
node=/opt/homebrew/opt/node@24/bin
path="$node:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
[ -x "$node/node" ] || { echo "Node 24 is not at $node."; exit 1; }
[ -s "$data/phone.json" ] || { echo "$data/phone.json is missing."; exit 1; }
if lsof -nP -iTCP:"$port" -iTCP:"$claude" -iTCP:"$phone" -sTCP:LISTEN; then
    echo "A factory already runs on these ports. Stop it first."
    exit 1
fi
umask 077
mkdir -p "$items" "$data/logs"
# name, program, its arguments as JSON strings
item() {
    # No key or password goes in this file: start.sh reads them from the data folder.
    # The usual limit of 256 open files for a login item is too low for agents.
    plutil -convert xml1 -o "$items/$label.$1.plist" - <<JSON
{
  "Label": "$label.$1",
  "ProgramArguments": [$2],
  "WorkingDirectory": "$root",
  "EnvironmentVariables": { "PATH": "$path", "CLAUDE_PORT": "$claude", "PHONE_PORT": "$phone", "FACTORY_PORT": "$port" },
  "RunAtLoad": true,
  "KeepAlive": true,
  "ThrottleInterval": 20,
  "Umask": 63,
  "SoftResourceLimits": { "NumberOfFiles": 65536 },
  "StandardOutPath": "$data/logs/$1.log",
  "StandardErrorPath": "$data/logs/$1.log"
}
JSON
    launchctl bootstrap "gui/$(id -u)" "$items/$label.$1.plist"
    echo "Started $label.$1"
}
item server "\"/bin/bash\", \"$root/login/run.sh\", \"$data\", \"$port\""
item phone "\"$node/node\", \"$root/phone.mjs\", \"$data/phone.json\""
