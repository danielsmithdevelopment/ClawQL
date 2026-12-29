#!/usr/bin/env bash
# shellcheck disable=SC1091,SC2016 # Sources files written at run time. Quoted text is JavaScript.
# Runs inside the throwaway container. Reads the page's steps as JSON on stdin, runs each
# one in this shell so that `export` and `cd` carry over as they do for a reader, and
# prints one "@@STEP {json}" line per event. Nothing is mounted from the host.
work="$(mktemp -d)"
node -e '
  const fs = require("node:fs");
  const steps = JSON.parse(fs.readFileSync(0, "utf8"));
  steps.forEach((step, i) => {
    const dir = `${process.argv[1]}/${String(i).padStart(4, "0")}`;
    fs.mkdirSync(dir);
    fs.writeFileSync(`${dir}/cmd`, step.text + "\n");
    fs.writeFileSync(`${dir}/mode`, step.mode);
    fs.writeFileSync(`${dir}/dir`, step.dir ?? "");
    fs.writeFileSync(`${dir}/port`, String(step.port ?? ""));
    fs.writeFileSync(`${dir}/reset`, step.reset ?? "");
    fs.writeFileSync(`${dir}/answers`, (step.answers ?? []).map((a) => a + "\n").join(""));
  });
' "$work"
exec </dev/null

shopt -s expand_aliases
# curl exits 0 on an HTTP error page, so record the status for the host to judge.
curl() { command curl --max-time 60 --write-out '%{stderr}\n@@HTTP %{http_code}\n' "$@"; }
export -f curl
__server=""

__stop_server() {
  [ -n "$__server" ] || return 0
  kill -TERM -- "-$__server" 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    kill -0 -- "-$__server" 2>/dev/null || break
    sleep 0.3
  done
  kill -KILL -- "-$__server" 2>/dev/null
  __server=""
}

__report() {
  node -e '
    const fs = require("node:fs");
    const [i, code, log] = process.argv.slice(1);
    let output = "";
    try { output = fs.readFileSync(log, "utf8").slice(-4000); } catch {}
    console.log("@@STEP " + JSON.stringify({ i: Number(i), code: Number(code), output }));
  ' "$1" "$2" "$3"
}

# Starts the step in its own process group and leaves it running for later steps.
__start() {
  set -m
  { source "$1/cmd"; } >"$1/log" 2>&1 <"${2:-/dev/null}" &
  __server=$!
  set +m
}

for __step in "$work"/[0-9]*; do
  __i="$((10#$(basename "$__step")))"
  echo "@@STEP {\"i\":$__i,\"started\":true}"
  __dir="$(cat "$__step/dir")"
  [ -z "$__dir" ] || cd "$__dir" || true
  [ ! -s "$__step/reset" ] || rm -f "$HOME/$(cat "$__step/reset")"
  case "$(cat "$__step/mode")" in
    server)
      __stop_server
      __start "$__step"
      __code=1
      for _ in $(seq 1 90); do
        if command curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:$(cat "$__step/port")/healthz" 2>/dev/null; then
          __code=0
          break
        fi
        kill -0 "$__server" 2>/dev/null || break
        sleep 1
      done
      ;;
    stdio)
      __stop_server
      mkfifo "$__step/in"
      __start "$__step" "$__step/in"
      exec 9>"$__step/in"
      printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"docs-check","version":"1"}}}' >&9
      __code=1
      for _ in $(seq 1 90); do
        if grep -q '"serverInfo"' "$__step/log"; then
          __code=0
          break
        fi
        kill -0 "$__server" 2>/dev/null || break
        sleep 1
      done
      exec 9>&-
      __stop_server
      ;;
    interactive)
      # A terminal, so that prompts behave as they do for a reader. Answer the listed
      # questions, then press Enter for the rest.
      {
        sleep 3
        while read -r __answer; do
          printf '%s\n' "$__answer"
          sleep 0.7
        done <"$__step/answers"
        for _ in $(seq 40); do
          printf '\n' 2>/dev/null || break
          sleep 0.7
        done
      } | timeout 120 script -qefc "bash $__step/cmd" /dev/null >"$__step/log" 2>&1
      __code="${PIPESTATUS[1]}"
      ;;
    worker)
      __stop_server
      __start "$__step"
      sleep 8
      __code=0
      kill -0 "$__server" 2>/dev/null || __code=1
      __stop_server
      ;;
    *)
      source "$__step/cmd" >"$__step/log" 2>&1
      __code=$?
      ;;
  esac
  __report "$__i" "$__code" "$__step/log"
done
__stop_server
echo '@@STEP {"finished":true}'
