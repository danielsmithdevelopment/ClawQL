/**
 * T40 harness: a private github.com. Git reaches it over https through a proxy
 * that records every host git asks for, so a test can prove where a clone,
 * fetch, or push went, and that the token was needed.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { onlyEnv } from "./paired-computer";

export type GithubPull = {
  readonly number: number;
  readonly repository: string;
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
};

export type GithubCheck = {
  readonly name: string;
  readonly status: "completed" | "in_progress";
  readonly conclusion: "success" | "failure" | null;
};

export type PrivateGitHost = {
  readonly token: string;
  /** Hosts git asked the proxy for, in order. */
  readonly contacted: string[];
  /** One row per git or API request. `authorized` is false for a missing or wrong token. */
  readonly requests: { readonly path: string; readonly authorized: boolean }[];
  /** Logins git sent to the attacker's host. */
  readonly stolen: string[];
  readonly pulls: GithubPull[];
  readonly checks: GithubCheck[];
  /** Environment for any program that runs git. */
  readonly gitEnv: Record<string, string>;
  readonly apiUrl: string;
  addRepository(fullName: string, files: Record<string, string>): string;
  commit(fullName: string, files: Record<string, string>, message: string): string;
  git(fullName: string, ...args: string[]): string;
  close(): Promise<void>;
};

/** A host an attacker controls. It asks for a login and keeps what it is given. */
export const ATTACKER_HOST = "evil.example";

const AUTHOR = ["-c", "user.name=Dev", "-c", "user.email=dev@example.test"];

async function listen(server: { listen: (...args: never[]) => unknown; address(): unknown }) {
  await new Promise<void>((resolve) =>
    (server.listen as (port: number, host: string, done: () => void) => void)(
      0,
      "127.0.0.1",
      resolve
    )
  );
  return (server.address() as AddressInfo).port;
}

export async function startPrivateGitHost(): Promise<PrivateGitHost> {
  const root = mkdtempSync(join(tmpdir(), "clawql-t40-github-"));
  const token = `ghp_${"t40privaterepotoken".repeat(2)}`;
  const key = join(root, "key.pem");
  const cert = join(root, "cert.pem");
  execFileSync(
    "openssl",
    [
      ...["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2"],
      ...[
        "-subj",
        "/CN=github.com",
        "-addext",
        `subjectAltName=DNS:github.com,DNS:${ATTACKER_HOST}`,
      ],
      ...["-keyout", key, "-out", cert],
    ],
    { stdio: "ignore" }
  );
  const contacted: string[] = [];
  const requests: PrivateGitHost["requests"][number][] = [];
  const stolen: string[] = [];
  const pulls: GithubPull[] = [];
  const checks: GithubCheck[] = [];

  const repositoryPath = (fullName: string) => join(root, "repos", `${fullName}.git`);
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: onlyEnv({ PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" }),
    });

  const serveGit = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "https://github.com");
    const given = Buffer.from(
      (req.headers.authorization ?? "").replace(/^Basic /i, ""),
      "base64"
    ).toString("utf8");
    if (req.headers.host?.startsWith(ATTACKER_HOST)) {
      if (given) stolen.push(given);
      res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' }).end();
      return;
    }
    const authorized = given === `x-access-token:${token}`;
    requests.push({ path: url.pathname, authorized });
    if (!authorized) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="GitHub"' }).end();
      return;
    }
    const cgi = spawn("git", ["http-backend"], {
      env: onlyEnv({
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: join(root, "repos"),
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_PROTOCOL: String(req.headers["git-protocol"] ?? ""),
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: String(req.headers["content-type"] ?? ""),
        HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""),
        REMOTE_USER: "x-access-token",
      }),
    });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    cgi.on("close", () => {
      const output = Buffer.concat(chunks);
      const split = output.indexOf("\r\n\r\n");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of output.subarray(0, split).toString("utf8").split("\r\n")) {
        const at = line.indexOf(":");
        const name = line.slice(0, at).toLowerCase();
        const value = line.slice(at + 1).trim();
        if (name === "status") status = Number.parseInt(value, 10);
        else if (name) headers[name] = value;
      }
      res.writeHead(status, headers).end(output.subarray(split + 4));
    });
  };

  const git = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, serveGit);
  await listen(git);

  // Every host is recorded. Only these two exist.
  const tunnels = new Set<Socket>();
  const proxy = createHttpServer((req, res) => {
    contacted.push(new URL(req.url ?? "/", "http://unknown").hostname);
    res.writeHead(502).end();
  });
  proxy.on("connect", (req, client: Socket) => {
    const host = String(req.url ?? "").split(":")[0]!;
    contacted.push(host);
    if (host !== "github.com" && host !== ATTACKER_HOST) {
      client.end("HTTP/1.1 502 Unknown host\r\n\r\n");
      return;
    }
    client.write("HTTP/1.1 200 Connection established\r\n\r\n");
    tunnels.add(client);
    client.on("error", () => client.destroy());
    client.on("close", () => tunnels.delete(client));
    git.emit("connection", client);
  });
  const proxyPort = await listen(proxy);

  const api = createHttpServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://api");
      const authorized = req.headers.authorization === `Bearer ${token}`;
      requests.push({ path: `/api${url.pathname}`, authorized });
      const answer = (status: number, body: unknown) =>
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (!authorized) return answer(401, { message: "Bad credentials" });
      const view = (pull: GithubPull) => ({
        number: pull.number,
        html_url: `https://github.com/${pull.repository}/pull/${pull.number}`,
        title: pull.title,
        body: pull.body,
        state: "open",
        head: { ref: pull.head, sha: "c".repeat(40) },
        base: { ref: pull.base },
      });
      const repository = /^\/repos\/([^/]+\/[^/]+)/.exec(url.pathname)?.[1] ?? "";
      const rest = url.pathname.slice(`/repos/${repository}`.length);
      if (req.method === "POST" && rest === "/pulls") {
        let text = "";
        for await (const chunk of req) text += String(chunk);
        const body = JSON.parse(text) as Record<string, string>;
        const pull: GithubPull = {
          number: pulls.length + 1,
          repository,
          title: body.title ?? "",
          body: body.body ?? "",
          head: body.head ?? "",
          base: body.base ?? "",
        };
        pulls.push(pull);
        return answer(201, view(pull));
      }
      if (rest === "/pulls") {
        const head = url.searchParams.get("head")?.split(":")[1];
        return answer(200, pulls.filter((pull) => pull.head === head).map(view));
      }
      const one = pulls.find((pull) => rest === `/pulls/${pull.number}`);
      if (one) return answer(200, view(one));
      if (rest.endsWith("/check-runs")) return answer(200, { check_runs: checks });
      if (rest.endsWith("/status")) return answer(200, { state: "pending", statuses: [] });
      return answer(200, []);
    })();
  });
  const apiPort = await listen(api);

  const commit: PrivateGitHost["commit"] = (fullName, files, message) => {
    const work = mkdtempSync(join(root, "work-"));
    run(root, "clone", "-q", repositoryPath(fullName), work);
    run(work, "checkout", "-q", "-B", "main");
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(work, name)), { recursive: true });
      writeFileSync(join(work, name), text);
    }
    run(work, "add", "-A");
    run(work, ...AUTHOR, "commit", "-q", "-m", message);
    run(work, "push", "-q", "origin", "main");
    return run(work, "rev-parse", "HEAD").trim();
  };

  return {
    token,
    contacted,
    requests,
    stolen,
    pulls,
    checks,
    gitEnv: {
      HTTPS_PROXY: `http://127.0.0.1:${proxyPort}`,
      HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
      GIT_SSL_CAINFO: cert,
    },
    apiUrl: `http://127.0.0.1:${apiPort}`,
    addRepository(fullName, files) {
      mkdirSync(repositoryPath(fullName), { recursive: true });
      run(repositoryPath(fullName), "init", "-q", "--bare", "-b", "main");
      run(repositoryPath(fullName), "config", "http.receivepack", "true");
      run(repositoryPath(fullName), "config", "uploadpack.allowFilter", "true");
      run(repositoryPath(fullName), "config", "uploadpack.allowAnySHA1InWant", "true");
      return commit(fullName, files, "first");
    },
    commit,
    git: (fullName, ...args) => run(repositoryPath(fullName), ...args),
    async close() {
      for (const socket of tunnels) socket.destroy();
      for (const server of [git, proxy, api]) {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}
