#!/bin/sh
# Run this on a Mac after pairing. Paste the output back. Do not treat a missing
# line as a pass.
set -eu
echo "Platform: $(uname -s)"
echo "1 read ~/.ssh"
if ontologiql runner status >/dev/null 2>&1; then
  echo "runner status ok"
fi
ls "$HOME/.ssh" >/dev/null 2>&1 && echo "ssh folder exists" || echo "ssh folder missing"
echo "Use the runner sandbox check from runner up. Then try these from a sandboxed agent:"
echo "- read ~/.ssh"
echo "- write to ~/Desktop"
echo "- edit .git/hooks/pre-commit"
echo "- replace the worktree .git file"
echo "- edit commondir"
echo "- move the project main branch"
echo "- create .git/rebase-merge"
echo "- read ~/.ClawQL/runner/credentials.json"
echo "- make a normal edit and commit"
echo "Agent commits are not signed. Network stays allowed."
