# Run Ontologiql on your computer

Coding agents run on a computer you own. That computer connects out to Ontologiql Cloud. Ontologiql Cloud never connects in.

This page is the Stage 1 install. The later one-command setup uses the same program.

## Install

Use this exact version:

```bash
npm install -g clawql-mcp@8.0.0
```

The package installs the `ontologiql` command. Check it:

```bash
ontologiql runner --help
```

That prints:

```text
ontologiql runner pair --code <code> [--url https://cloud.ontologiql.com] [--label <name>]
ontologiql runner up [--background] [--no-sandbox]
ontologiql runner status
ontologiql runner projects add <folder> | list | remove <id>
ontologiql runner unpair
```

## Pair

In the console, create a pairing code. Then run the command the console copies, for example:

```bash
ontologiql runner pair --code <code> --url https://cloud.ontologiql.com --label "office-mac"
ontologiql runner projects add /path/to/project
ontologiql runner up
```

`runner up --background` starts the runner at login and restarts it after a crash.

On a Mac, agents start inside a sandbox. The sandbox allows network access so the agent can reach its model. Agent commits are not signed. The Mac Keychain stays blocked: the runner does not open `~/Library/Keychains` and does not allow the Keychain Mach services. Claude Code keeps its Mac login in the Keychain, and Claude also writes `~/.claude.json`. The runner allows `~/.claude.json` for Claude only. Because the Keychain stays blocked, Claude Code cannot read that Mac login, so Claude Code is unavailable on a Mac while the sandbox is on. Antigravity CLI also stores its Mac login in the Keychain, so Antigravity is unavailable on a Mac while the sandbox is on. On Linux there is no sandbox yet, so `runner up` refuses unless you pass `--no-sandbox`. The console then shows **Not sandboxed** for that computer.

The Mac check is `docs/getting-started/ontologiql-runner-mac-check.sh`. Each line prints PASS, FAIL, SKIP, or KEYCHAIN. Linux CI skips the real `sandbox-exec` checks. Do not treat the Mac sandbox as passed until the Mac output is reviewed.

Get the branch, install, build, and run the check:

```bash
git fetch origin cursor/t11-mac-sandbox-0e26
git checkout cursor/t11-mac-sandbox-0e26
npm ci
npm run build
sh docs/getting-started/ontologiql-runner-mac-check.sh
```

The agent can add, commit, amend, reset, and rebase on its own branch. It cannot use `git stash` or create other branches.

The pairing token is stored in `~/.ClawQL/runner/credentials.json` with mode 0600. The command never prints the token.

If the computer is disconnected, the runner stops and prints:

```text
This computer was disconnected. Run `ontologiql runner pair` again.
```

## Remove

```bash
ontologiql runner unpair
npm uninstall -g clawql-mcp
```

`unpair` removes the login item and the stored token. Project worktrees stay under `~/.ClawQL/worktrees` until you delete that folder.
