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
ontologiql runner claude-auth [oauth|api-key]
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

On a Mac, agents start inside a sandbox. The sandbox allows network access so the agent can reach its model. Agent commits are not signed. The Mac Keychain stays blocked: the runner does not open `~/Library/Keychains` and does not allow the Keychain Mach services. Claude Code keeps its Mac login in the Keychain, and Claude also writes `~/.claude.json`. The runner allows `~/.claude.json` for Claude only. The runner does not read that Mac login. Save one documented Claude credential before agents can use Claude Code. After a global install, run `ontologiql runner claude-auth oauth` or `ontologiql runner claude-auth api-key`. From a repo checkout, use `node bin/clawql.mjs runner claude-auth oauth` or `node bin/clawql.mjs runner claude-auth api-key`. Run `claude setup-token` first; it prints `CLAUDE_CODE_OAUTH_TOKEN`. The auth command asks for that token or `ANTHROPIC_API_KEY` at a hidden prompt, stores it in the runner folder with mode 0600, and never prints it. The runner passes it only to Claude's process. Without that saved credential, Claude Code is unavailable and the runner names `ontologiql runner claude-auth`. Antigravity CLI still stores its Mac login in the Keychain. Current Antigravity docs also describe `GEMINI_API_KEY`, but only after `modelProvider` is set in `~/.gemini/antigravity-cli/settings.json`, so Antigravity stays unavailable on a Mac while the sandbox is on. On Linux there is no sandbox yet, so `runner up` refuses unless you pass `--no-sandbox`. The console then shows **Not sandboxed** for that computer.

The Mac check is `docs/getting-started/ontologiql-runner-mac-check.sh`. Each line prints PASS, FAIL, SKIP, KEYCHAIN, or UNAVAILABLE. Linux CI skips the real `sandbox-exec` checks. Do not treat the Mac sandbox as passed until the Mac output is reviewed.

Get the branch, install, build, save a Claude credential, and run the check. Run `claude setup-token` before the oauth command. It prints `CLAUDE_CODE_OAUTH_TOKEN`. `node bin/clawql.mjs runner claude-auth oauth` asks for that token at a hidden prompt and does not print it. Use `node bin/clawql.mjs runner claude-auth api-key` when you are saving `ANTHROPIC_API_KEY`.

```bash
git fetch origin cursor/t11-mac-sandbox-0e26
git checkout cursor/t11-mac-sandbox-0e26
npm ci
npm run build
claude setup-token
node bin/clawql.mjs runner claude-auth oauth
sh docs/getting-started/ontologiql-runner-mac-check.sh
```

The agent can add, commit, amend, reset, and rebase on its own branch. It cannot use `git stash` or create other branches.

The pairing token is stored in `~/.ClawQL/runner/credentials.json` with mode 0600. The command never prints the token. The Claude credential is stored in `~/.ClawQL/runner/claude-auth.json` with mode 0600. That command never prints the Claude credential.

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
