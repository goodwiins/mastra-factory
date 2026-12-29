# Applying the performance update on this Mac

The running app watches `src`. Editing that folder can interrupt sessions and discard an owner question. The [patch](changes.patch) and [hashes](files.json) include the automatic PR merge changes on both sides. The performance update leaves the configured merge mode alone.

## Git checkout

When the live checkout is still on the earlier revision, leave it there until the next idle maintenance window. Run these checks in the app directory. Extracting the new checks in a temporary directory keeps the watched files unchanged. The pre-update revision contains an older installer that does not recognize the auto-merge changes.

```sh
git status --short --branch
git log -1 --oneline main
stage=$(mktemp -d /private/tmp/factory-rollout.XXXXXXXX)
git rev-parse main > "$stage/revision"
git archive "$(cat "$stage/revision")" docs/performance | tar -x -C "$stage"
ln -s "$PWD/node_modules" "$stage/node_modules"
node "$stage/docs/performance/check.mjs"
node "$stage/docs/performance/install.mjs" --check
```

Stop if a check fails, the checkout has changes, a session is active or a question is waiting. When idle, use the [login item procedure](../../README.md#on-this-mac). After stopping the app, check again, save the source and database, then switch the clean checkout to the reviewed commit on `main`. Do not apply the standalone patch on top of the Git update.

```sh
(
  set -eu
  umask 077
  test -z "$(git status --porcelain)"
  test "$(git rev-parse HEAD)" = 37516a9ba93a0b36012e046c68ed18a043a7e329
  test "$(git rev-parse main)" = "$(cat "$stage/revision")"
  node "$stage/docs/performance/install.mjs" --check
  login/uninstall.sh
  node "$stage/docs/performance/install.mjs" --check
  mkdir -p .data/backups
  backup=$(mktemp -d .data/backups/performance-git-XXXXXXXX)
  cp -Rp src "$backup/"
  sqlite3 -readonly .data/factory.db ".backup '$backup/factory.db'"
  test "$(sqlite3 -readonly "$backup/factory.db" 'PRAGMA quick_check')" = ok
  test "$(git rev-parse main)" = "$(cat "$stage/revision")"
  git switch main
  node docs/performance/install.mjs --check
  login/install.sh
)
```

If the update stops after shutdown, check the current revision and working tree before using `login/install.sh`. For rollback, stop the services during another idle window, back up the latest state and switch to the previous revision. Keep the current database and preserve working copies. The old resume path can discard local edits. Verify the endpoints below after either change.

## Standalone patch

### Before shutdown

From the project root, run the offline suite and check for active work.

```sh
node docs/performance/check.mjs
node docs/performance/install.mjs --check
```

A nonzero result means stop here. A thread can count as both an open run and a suspended call. The check looks for agent directories, unfinished runs, queued starts, pending decisions, harness state and suspended tools with no matching result on the same thread. If work is waiting, let it finish or resolve it through Factory. Do not delete rows or close sessions to make the check pass.

The check is a snapshot. Confirm Factory is idle and that no owner answers, including one-use publishing permissions, are outstanding before stopping it. The board can change after a check. Avoid starting other work during the update.

### During an idle window

Use the [login item procedure](../../README.md#on-this-mac) from this installation. The following command checks again before shutdown. It leaves both services stopped if installation fails after shutdown.

```sh
node docs/performance/install.mjs --check &&
  login/uninstall.sh &&
  node docs/performance/install.mjs --apply &&
  login/install.sh
```

The [installer](install.mjs) checks the two login items and ports 4111, 4113 and 4115. It copies the source tree and takes a verified SQLite backup under a fresh private `.data/backups/performance-*` directory. It verifies the before and after hashes, rechecks for activity, and changes only the 12 listed source and test files. It restores the earlier files on a caught write error. It does not start or stop services, write board rows, change approval settings or modify the sibling repositories.

When startup has finished, check both local endpoints. A signed-out request on this installation returns HTTP 401. Also check the phone link and open an existing session in Factory. Verify the branch, any local edits and questions before starting new work.

```sh
curl -q --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4111/
curl -q --noproxy '*' -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4113/v1/models
/usr/sbin/lsof -nP -iTCP:4115 -sTCP:LISTEN
```

### Standalone rollback

If the installer refused before replacing files, check its message and the source version with `--check`. If the original source is intact and the login items were stopped, use `login/install.sh` to bring it back. A mismatched hash calls for reviewing the local difference. Never paste the staged tree over a running server.

To undo a successful installation, follow the same idle-window procedure with `--reverse` instead of `--apply`. Rollback takes another backup and restores the original source. It keeps subsequent session data. The old version can re-clone a workspace on resume, so preserve uncommitted work before using it. Do not blindly restore the database snapshot over newer owner decisions.
