#!/bin/bash
# REQ-MCP-002 integration evidence: start the PARENT repo's Firestore + Auth
# emulators (so functions/firestore.rules is enforced), run the mcp emulator
# jest suite against them, then stop only what this run started.
#
# Shared-machine protocol (parent CLAUDE.md 5.2): emulator ports are shared
# across projects and sessions, so this run holds the lock
# ~/tmp/firebase-emulator-e2e.lock via scripts/e2e/emulator-lock.sh. A live
# peer holding the lock skips the run cleanly (exit 0); stale locks are
# reclaimed by the lock script itself. This script never touches emulator
# ports: it kills only the firebase CLI process tree it spawned.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MCP_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PARENT_ROOT="$(cd "$MCP_ROOT/.." && pwd)"

FIREBASE_CLI="${FIREBASE_CLI:-firebase}"
# Dedicated throwaway emulator project namespace: nothing in closedloop-qa
# or closedloop-notes is ever touched (rules are project-local anyway).
EMU_PROJECT="${MCP_EMULATOR_PROJECT:-loopcloser-mcp-emulator}"
EMU_HOST="127.0.0.1"
# Ports mirror the PARENT firebase.json emulators block (its SSOT for
# emulator ports; drift there must be mirrored here).
FIRESTORE_PORT="${MCP_EMULATOR_FIRESTORE_PORT:-8080}"
AUTH_PORT="${MCP_EMULATOR_AUTH_PORT:-9099}"
EMU_START_TIMEOUT_SECONDS="${EMU_START_TIMEOUT_SECONDS:-120}"

LOCK_SCRIPT="$PARENT_ROOT/scripts/e2e/emulator-lock.sh"
if [ ! -f "$LOCK_SCRIPT" ]; then
  echo "Error: emulator lock protocol not found at $LOCK_SCRIPT" >&2
  exit 1
fi
command -v "$FIREBASE_CLI" >/dev/null 2>&1 || {
  echo "Error: firebase CLI ('$FIREBASE_CLI') not found on PATH." >&2
  exit 1
}

# Short default wait: a live peer means we skip, not block a dev for minutes.
FIREBASE_E2E_LOCK_TIMEOUT_SECONDS="${FIREBASE_E2E_LOCK_TIMEOUT_SECONDS:-5}"
PROJECT_ROOT="$MCP_ROOT"
# shellcheck source=/dev/null
source "$LOCK_SCRIPT"

if ! acquire_firebase_e2e_lock; then
  echo "SKIP: Firebase E2E lock held by another run ($FIREBASE_E2E_LOCK_DIR); emulator tests not run."
  exit 0
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/loopcloser-mcp-emulator.XXXXXX")"
EMU_LOG="$WORK_DIR/emulator.log"
EMU_PID=""

cleanup() {
  local status=$?
  if [ -n "$EMU_PID" ] && kill -0 "$EMU_PID" 2>/dev/null; then
    # Kill only this run's process tree: children (the emulator JVM) first,
    # then the firebase CLI. Never touch emulator ports directly.
    pkill -TERM -P "$EMU_PID" 2>/dev/null || true
    kill -TERM "$EMU_PID" 2>/dev/null || true
    wait "$EMU_PID" 2>/dev/null || true
  fi
  release_firebase_e2e_lock
  exit "$status"
}
trap cleanup EXIT

echo "Starting Firestore+Auth emulators (project $EMU_PROJECT) from $PARENT_ROOT; log: $EMU_LOG"
(
  cd "$PARENT_ROOT" &&
    "$FIREBASE_CLI" emulators:start --only firestore,auth --project "$EMU_PROJECT" \
      >"$EMU_LOG" 2>&1
) &
EMU_PID=$!

wait_for_emulator() {
  local elapsed_seconds=0
  while [ "$elapsed_seconds" -lt "$EMU_START_TIMEOUT_SECONDS" ]; do
    if ! kill -0 "$EMU_PID" 2>/dev/null; then
      echo "Error: firebase emulators:start (pid $EMU_PID) exited during startup; last log lines:" >&2
      tail -n 40 "$EMU_LOG" >&2
      return 1
    fi
    if grep -Eqi "port [0-9]+ is not available|EADDRINUSE|address already in use|failed to (start|bind)" "$EMU_LOG" 2>/dev/null; then
      echo "Error: emulator failed to bind its ports; last log lines:" >&2
      tail -n 40 "$EMU_LOG" >&2
      return 1
    fi
    if grep -q "All emulators ready" "$EMU_LOG" 2>/dev/null; then
      return 0
    fi
    sleep 2
    elapsed_seconds=$((elapsed_seconds + 2))
  done
  echo "Error: emulators not ready within ${EMU_START_TIMEOUT_SECONDS}s; last log lines:" >&2
  tail -n 40 "$EMU_LOG" >&2
  return 1
}

if ! wait_for_emulator; then
  exit 1
fi
echo "Emulators ready (firestore $EMU_HOST:$FIRESTORE_PORT, auth $EMU_HOST:$AUTH_PORT)"

cd "$MCP_ROOT"
# Build the bundles first: the emulator suite smoke-tests dist/audit-bin.js
# through its real stdio entry.
( cd "$(dirname "$0")/.." && npm run build >/dev/null )
export FIRESTORE_EMULATOR_HOST="$EMU_HOST:$FIRESTORE_PORT"
export FIREBASE_AUTH_EMULATOR_HOST="$EMU_HOST:$AUTH_PORT"
export GCLOUD_PROJECT="$EMU_PROJECT"

set +e
npx jest --testPathPattern emulator --runInBand --forceExit "$@"
JEST_STATUS=$?
set -e

echo "Emulator log: $EMU_LOG"
exit "$JEST_STATUS"
