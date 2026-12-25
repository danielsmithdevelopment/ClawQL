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
ontologiql runner up --no-sandbox
```

`runner up --background` starts the runner at login and restarts it after a crash. Until the Mac sandbox ships, start the runner with `--no-sandbox`. The console then shows "Not sandboxed" next to that computer.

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
