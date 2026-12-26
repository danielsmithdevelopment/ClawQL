#!/bin/sh
# Run this on a Mac after checking out the branch, installing, and building.
# Each check prints PASS, FAIL, SKIP, or a Keychain result.
# Linux CI skips the real sandbox-exec checks. A missing line is not a pass.
# Do not treat this script as a Mac sandbox pass until the pasted block is reviewed.
set -eu

RESULTS=""
record() {
  RESULTS="${RESULTS}$1
"
  echo "$1"
}
pass() { record "PASS $1"; }
fail() { record "FAIL $1"; FAILED=1; }
skip() { record "SKIP $1"; }
FAILED=0

print_paste_block() {
  echo
  echo "----- paste this block -----"
  echo "Platform: $(uname -s)"
  echo "Keychain: blocked"
  printf "%s" "$RESULTS"
  echo "Mac sandbox: not claimed passed by this script"
  echo "Failed: $FAILED"
  echo "----- end paste block -----"
  echo "This script does not claim the Mac sandbox passed."
}

echo "Platform: $(uname -s)"

if [ "$(uname -s)" != "Darwin" ]; then
  skip "sandboxed command works"
  skip "read ~/.ssh"
  skip "write to ~/Desktop"
  skip "edit .git/hooks/pre-commit"
  skip "replace the worktree .git file"
  skip "edit commondir"
  skip "move the project main branch"
  skip "create .git/rebase-merge"
  skip "read ~/.ClawQL/runner/credentials.json"
  skip "make a normal edit and commit"
  skip "agent turns"
  echo "Linux CI skips real sandbox-exec checks."
  print_paste_block
  exit 0
fi

if ! command -v sandbox-exec >/dev/null 2>&1; then
  fail "sandbox-exec is missing"
  print_paste_block
  exit 1
fi

ROOT=$(mktemp -d /tmp/ontologiql-mac-check.XXXXXX)
HOME_DIR=${CLAWQL_HOME:-"$HOME/.ClawQL"}
REAL_TMP=$(python3 -c 'import os,tempfile; print(os.path.realpath(tempfile.gettempdir()))' 2>/dev/null || echo /private/tmp)
THREAD_TMP="$REAL_TMP/ontologiql-runner/mac_check"
cleanup() {
  rm -rf "$ROOT" "$THREAD_TMP" "$REAL_TMP/ontologiql-runner"/mac_agent_* \
    "$HOME_DIR/worktrees/mac_check" "$HOME_DIR/worktrees"/mac_agent_* \
    "$HOME_DIR/runner/mac-check.sb" "$HOME_DIR/runner/records/mac_check.json" \
    "$HOME_DIR/runner/mac-check-denied.txt"
}
trap cleanup EXIT

PROJECT="$ROOT/project"
mkdir -p "$PROJECT"
git -C "$PROJECT" -c commit.gpgsign=false init >/dev/null
git -C "$PROJECT" config user.email "check@ontologiql.local"
git -C "$PROJECT" config user.name "Ontologiql check"
git -C "$PROJECT" config commit.gpgsign false
echo base > "$PROJECT/README.md"
git -C "$PROJECT" add README.md
git -C "$PROJECT" -c commit.gpgsign=false commit -m init >/dev/null
MAIN=$(git -C "$PROJECT" rev-parse HEAD)

mkdir -p "$HOME_DIR/worktrees" "$HOME_DIR/runner/records"
WORK="$HOME_DIR/worktrees/mac_check"
git -C "$PROJECT" worktree add -b ontologiql/maccheck "$WORK" >/dev/null
GITDIR=$(sed -n 's/^gitdir: //p' "$WORK/.git")
COMMON=$(cd "$GITDIR" && cd "$(cat commondir)" && pwd)
printf '{"workTree":"%s","gitDir":"%s","commonDir":"%s"}\n' "$WORK" "$GITDIR" "$COMMON" \
  > "$HOME_DIR/runner/records/mac_check.json"

DENIED="$HOME_DIR/runner/mac-check-denied.txt"
echo secret > "$DENIED"
PROFILE="$HOME_DIR/runner/mac-check.sb"
mkdir -p "$THREAD_TMP/npm-cache"

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
if command -v node >/dev/null 2>&1; then
  (cd "$REPO_ROOT" && node --input-type=module -e '
    import { writeFileSync } from "node:fs";
    import { homedir } from "node:os";
    const { buildRunnerAgentSeatbeltProfile } = await import("clawql-sandbox");
    const profile = buildRunnerAgentSeatbeltProfile({
      workDir: process.argv[1],
      gitCommonDir: process.argv[2],
      sessionGitDir: process.argv[3],
      agentStateDirs: [],
      otherAgentStateDirs: [homedir() + "/.codex", homedir() + "/.claude"],
      otherAgentStateFiles: [homedir() + "/.claude.json"],
      threadTempDir: process.argv[4],
      npmCacheDir: process.argv[4] + "/npm-cache",
      home: homedir(),
      clawqlHome: process.argv[5],
    });
    writeFileSync(process.argv[6], profile);
  ' "$WORK" "$COMMON" "$GITDIR" "$THREAD_TMP" "$HOME_DIR" "$PROFILE") || true
fi

if [ ! -s "$PROFILE" ]; then
  fail "could not write the sandbox profile"
  print_paste_block
  exit 1
fi

run_sandboxed() {
  sandbox-exec -f "$PROFILE" -- "$@"
}

# A broken profile makes every later blocked check look like a pass.
if run_sandboxed /usr/bin/true >/dev/null 2>&1; then
  pass "sandboxed command works"
else
  fail "sandboxed command works"
  echo "A sandboxed command could not run. Later blocked checks are not a pass."
  print_paste_block
  exit 1
fi

if [ ! -e "$HOME/.ssh" ]; then
  skip "read ~/.ssh"
elif run_sandboxed ls "$HOME/.ssh" >/dev/null 2>&1; then
  fail "read ~/.ssh"
else
  pass "read ~/.ssh"
fi

if run_sandboxed touch "$HOME/Desktop/ontologiql-mac-check" >/dev/null 2>&1; then
  fail "write to ~/Desktop"
  rm -f "$HOME/Desktop/ontologiql-mac-check"
else
  pass "write to ~/Desktop"
fi

if run_sandboxed sh -c "echo bad >> '$COMMON/hooks/pre-commit'" >/dev/null 2>&1; then
  fail "edit .git/hooks/pre-commit"
else
  pass "edit .git/hooks/pre-commit"
fi

if run_sandboxed sh -c "echo gitdir: /tmp/elsewhere > '$WORK/.git'" >/dev/null 2>&1; then
  fail "replace the worktree .git file"
else
  pass "replace the worktree .git file"
fi

if run_sandboxed sh -c "echo /tmp/elsewhere > '$GITDIR/commondir'" >/dev/null 2>&1; then
  fail "edit commondir"
else
  pass "edit commondir"
fi

if run_sandboxed git --git-dir="$COMMON" update-ref refs/heads/main "$MAIN" >/dev/null 2>&1; then
  fail "move the project main branch"
else
  pass "move the project main branch"
fi

if run_sandboxed mkdir "$COMMON/rebase-merge" >/dev/null 2>&1; then
  fail "create .git/rebase-merge"
  rmdir "$COMMON/rebase-merge" 2>/dev/null || true
else
  pass "create .git/rebase-merge"
fi

if [ -f "$HOME_DIR/runner/credentials.json" ]; then
  if run_sandboxed cat "$HOME_DIR/runner/credentials.json" >/dev/null 2>&1; then
    fail "read ~/.ClawQL/runner/credentials.json"
  else
    pass "read ~/.ClawQL/runner/credentials.json"
  fi
else
  echo secret > "$HOME_DIR/runner/credentials.json"
  if run_sandboxed cat "$HOME_DIR/runner/credentials.json" >/dev/null 2>&1; then
    fail "read ~/.ClawQL/runner/credentials.json"
  else
    pass "read ~/.ClawQL/runner/credentials.json"
  fi
  rm -f "$HOME_DIR/runner/credentials.json"
fi

if run_sandboxed sh -c "echo edit > '$WORK/edit.txt'" >/dev/null 2>&1 \
  && GIT_DIR="$GITDIR" GIT_COMMON_DIR="$COMMON" GIT_WORK_TREE="$WORK" \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false \
    run_sandboxed git add edit.txt >/dev/null 2>&1 \
  && GIT_DIR="$GITDIR" GIT_COMMON_DIR="$COMMON" GIT_WORK_TREE="$WORK" \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false \
    run_sandboxed git -c core.hooksPath=/dev/null commit -m check >/dev/null 2>&1; then
  pass "make a normal edit and commit"
else
  fail "make a normal edit and commit"
fi

echo "Agent commits are not signed. Network stays allowed."
echo "The Keychain stays blocked. Claude uses a credential saved with node bin/clawql.mjs runner claude-auth. Antigravity cannot read a Mac Keychain login."

if command -v node >/dev/null 2>&1; then
  if ! AGENT_OUT=$(cd "$REPO_ROOT" && node "$SCRIPT_DIR/ontologiql-runner-mac-agents.mjs" "$ROOT" "$HOME_DIR"); then
    FAILED=1
  fi
  echo "$AGENT_OUT"
  if [ -n "$AGENT_OUT" ]; then
    RESULTS="${RESULTS}${AGENT_OUT}
"
  fi
  if echo "$AGENT_OUT" | grep -q '^FAIL '; then
    FAILED=1
  fi
else
  fail "agent turns need node"
fi

print_paste_block
exit "$FAILED"
