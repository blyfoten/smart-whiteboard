#!/usr/bin/env bash
#
# Keep the live checkout on origin/main. Nothing else is ever deployed.
#
# This used to follow the most recently updated remote branch, which put any
# pushed work-in-progress in front of users. Unfinished work now stays on its
# branch until it is merged into main; the coding agent works in a separate
# worktree (debug/workspace.js) and reaches main only through its publish step.
#
# DEPLOY_BRANCH overrides the branch, e.g. for a second test deployment.
#
# NOTE: deliberately NOT `set -e`. Every git call here can fail for ordinary,
# recoverable reasons — a diverged branch, a dirty tree, a network blip — and an
# exiting watcher freezes the deployment on old code silently. Log and carry on.
set -uo pipefail

DEPLOY_BRANCH="${DEPLOY_BRANCH:-main}"
INTERVAL="${DEPLOY_INTERVAL:-15}"
last_warning=""

log() { echo "$(date '+%H:%M:%S') — $*"; }

# Repeat a warning only when the situation changes, so a stuck state does not
# fill the log on every poll.
warn_once() {
  local key="$1"; shift
  if [ "$last_warning" != "$key" ]; then
    log "$@"
    last_warning="$key"
  fi
}

is_clean() { [ -z "$(git status --porcelain)" ]; }

# Dependencies are part of a deploy: without this, a commit that bumps a package
# goes live against the old node_modules.
install_if_changed() {
  local from="$1" to="$2"
  git diff --quiet "$from" "$to" -- package.json package-lock.json && return
  log "dependencies changed — running npm install"
  if npm install --no-audit --no-fund; then
    # nodemon only watches the server's files; the already-running process holds
    # the old packages until one of them changes.
    touch server.js
  else
    log "npm install FAILED — the site may be running against old packages"
  fi
}

deploy_once() {
  git fetch origin "$DEPLOY_BRANCH" --quiet 2>/dev/null || {
    warn_once fetch "could not fetch origin/$DEPLOY_BRANCH — will retry"; return
  }

  local current before target
  current=$(git rev-parse --abbrev-ref HEAD)
  before=$(git rev-parse HEAD)
  target=$(git rev-parse --verify --quiet "refs/remotes/origin/$DEPLOY_BRANCH") || {
    warn_once missing "origin/$DEPLOY_BRANCH does not exist"; return
  }
  if [ "$current" = "$DEPLOY_BRANCH" ] && [ "$before" = "$target" ]; then
    last_warning=""
    return
  fi

  if ! is_clean; then
    warn_once "dirty-$target" "local changes in the live checkout — not deploying until they are committed or removed"
    return
  fi

  if [ "$current" != "$DEPLOY_BRANCH" ]; then
    log "live checkout is on $current — switching back to $DEPLOY_BRANCH"
    git checkout --quiet "$DEPLOY_BRANCH" || { warn_once checkout "could not check out $DEPLOY_BRANCH"; return; }
  fi

  # Fast-forward only: a local commit that is not on the remote is somebody's
  # work, not ours to discard.
  if ! git merge --ff-only --quiet "$target" 2>/dev/null; then
    warn_once "diverged-$target" "$DEPLOY_BRANCH has local commits that are not on origin — not touching it"
    return
  fi

  local after
  after=$(git rev-parse HEAD)
  last_warning=""
  if [ "$after" != "$before" ]; then
    log "deployed $(git log -1 --format='%h %s')"
    install_if_changed "$before" "$after"
  elif [ "$after" != "$target" ]; then
    warn_once "ahead-$after" "$DEPLOY_BRANCH is ahead of origin — nothing to deploy"
  fi
}

# --once runs a single pass (used by test/watch-branch.test.mjs).
if [ "${1:-}" = "--once" ]; then
  deploy_once
  exit 0
fi

echo "Deploying origin/$DEPLOY_BRANCH only (currently on $(git rev-parse --abbrev-ref HEAD)), polling every ${INTERVAL}s"
while true; do
  deploy_once
  sleep "$INTERVAL"
done
