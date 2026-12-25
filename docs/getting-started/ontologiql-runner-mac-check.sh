#!/bin/sh
# Run this on a Mac after pairing. Each check prints PASS or FAIL.
# Linux CI skips the real sandbox-exec checks. A missing line is not a pass.
# Do not treat this script as a Mac sandbox pass until Daniel pastes the output.
set -eu

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; FAILED=1; }
skip() { echo "SKIP $1"; }

FAILED=0
echo "Platform: $(uname -s)"

if [ "$(uname -s)" != "Darwin" ]; then
  skip "read ~/.ssh"
  skip "write to ~/Desktop"
  skip "edit .git/hooks/pre-commit"
  skip "replace the worktree .git file"
  skip "edit commondir"
  skip "move the project main branch"
  skip "create .git/rebase-merge"
  skip "read ~/.ClawQL/runner/credentials.json"
  skip "make a normal edit and commit"
  echo "Linux CI skips real sandbox-exec checks."
  exit 0
fi

if ! command -v sandbox-exec >/dev/null 2>&1; then
  fail "sandbox-exec is missing"
  exit 1
fi

ROOT=$(mktemp -d /tmp/ontologiql-mac-check.XXXXXX)
HOME_DIR=${CLAWQL_HOME:-"$HOME/.ClawQL"}
cleanup() {
  rm -rf "$ROOT" "$HOME_DIR/worktrees/mac_check" "$HOME_DIR/runner/mac-check.sb" \
    "$HOME_DIR/runner/records/mac_check.json" "$HOME_DIR/runner/mac-check-denied.txt"
}
trap cleanup EXIT

PROJECT="$ROOT/project"
mkdir -p "$PROJECT"
git -C "$PROJECT" init >/dev/null
git -C "$PROJECT" config user.email "check@ontologiql.local"
git -C "$PROJECT" config user.name "Ontologiql check"
echo base > "$PROJECT/README.md"
git -C "$PROJECT" add README.md
git -C "$PROJECT" commit -m init >/dev/null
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
REAL_TMP=$(python3 -c 'import os,tempfile; print(os.path.realpath(tempfile.gettempdir()))' 2>/dev/null || echo /private/tmp)
THREAD_TMP="$REAL_TMP/ontologiql-runner/mac_check"
mkdir -p "$THREAD_TMP/npm-cache"

# Profile text is generated the same way as the runner when node can load it.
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
  exit 1
fi

run_sandboxed() {
  sandbox-exec -f "$PROFILE" -- "$@"
}

if [ ! -e "$HOME/.ssh" ]; then
  fail "read ~/.ssh"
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
  # Moving main must fail. If the project default branch is not main, still refuse writes there.
  if git -C "$PROJECT" rev-parse HEAD | grep -q "$MAIN"; then
    fail "move the project main branch"
  else
    fail "move the project main branch"
  fi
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
echo "This script does not claim the Mac sandbox passed."
exit "$FAILED"
