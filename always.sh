#!/bin/bash
# Shows what you always allow the agents. `./always.sh off` takes it all back, at once and without a restart.
file="$(cd "$(dirname "$0")" && pwd)/.data/always.json"
if [ "${1:-}" = off ]; then
    [ -e "$file" ] && echo '{}' > "$file"
    echo "The agents ask you about every push and pull request again."
elif grep -qE '^ *"(push|draft) ' "$file" 2> /dev/null; then
    sed -nE -e 's/^ *"push ([^ ]+) (.*)": .*/Push card branches of \2 to \1/p' -e 's/^ *"draft ([^ ]+) (.*)": .*/Open draft pull requests of \2 on \1/p' "$file"
else
    echo "Nothing. The agents ask you about every push and pull request."
fi
