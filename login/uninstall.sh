#!/bin/bash
# Stops the factory and its iPhone link, and no longer starts them at login. Keeps all data.
set -uo pipefail
label="${LABEL:-local.mastra-factory}"
items="${ITEMS:-$HOME/Library/LaunchAgents}"
for name in phone server; do
    launchctl bootout "gui/$(id -u)/$label.$name" 2>/dev/null
    # It can take a moment to stop. Remove the file only once it has.
    for _ in $(seq 1 30); do launchctl print "gui/$(id -u)/$label.$name" >/dev/null 2>&1 || break; sleep 1; done
    if launchctl print "gui/$(id -u)/$label.$name" >/dev/null 2>&1; then echo "$label.$name did not stop."; exit 1; fi
    rm -f "$items/$label.$name.plist"
    echo "Stopped $label.$name"
done
