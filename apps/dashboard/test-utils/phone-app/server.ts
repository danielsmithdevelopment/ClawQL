/**
 * Serves the phone app's real Agent Chat screen, session provider and API client
 * to a browser, with its requests forwarded to a console started by a test.
 */
import path from "node:path";

import { createServer } from "vite";

export async function startPhoneApp(consoleUrl: string): Promise<{
  readonly threadUrl: (input: { readonly thread: string; readonly token: string }) => string;
  readonly close: () => Promise<void>;
}> {
  const dashboard = process.cwd();
  const mobile = path.join(dashboard, "../mobile");
  const here = path.join(dashboard, "test-utils/phone-app");
  const from = (name: string) => path.join(dashboard, "node_modules", name);
  const server = await createServer({
    configFile: false,
    root: here,
    cacheDir: path.join(dashboard, "node_modules/.vite-phone-app"),
    // The phone app's own file extends one from its packages, which CI does not install here.
    tsconfig: path.join(here, "tsconfig.json"),
    define: {
      "process.env.EXPO_PUBLIC_CLAWQL_FIXTURE": JSON.stringify("0"),
      "process.env": "({})",
    },
    resolve: {
      alias: [
        { find: /^@\//, replacement: `${mobile}/` },
        { find: /^react-native$/, replacement: path.join(here, "react-native.jsx") },
        { find: /^@expo\/ui$/, replacement: path.join(here, "expo-ui.jsx") },
        {
          find: /^(expo-[a-z-]+|@react-native-async-storage\/async-storage|@expo\/material-symbols\/.*)$/,
          replacement: path.join(here, "expo.js"),
        },
        { find: /^(react|react-dom)(\/.*)?$/, replacement: `${from("$1")}$2` },
        { find: /^effect$/, replacement: from("effect") },
      ],
    },
    server: {
      host: "127.0.0.1",
      port: 0,
      fs: { allow: [path.join(dashboard, "../..")] },
      proxy: {
        "/api": {
          target: consoleUrl,
          changeOrigin: true,
          // A phone app's requests do not carry the headers a browser page adds.
          configure: (proxy) => {
            proxy.on("proxyReq", (request) => {
              for (const name of request.getHeaderNames()) {
                if (/^(origin|referer|cookie|sec-)/.test(name)) request.removeHeader(name);
              }
            });
          },
        },
      },
    },
  });
  await server.listen();
  const address = server.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return {
    threadUrl: ({ thread, token }) => {
      const session = JSON.stringify({
        accessToken: token,
        userId: "user-owner",
        email: "owner@example.test",
        displayName: "Owner",
        role: "Member",
        orgId: "org",
        reviewerDemo: false,
        expiresAtMs: Date.now() + 3_600_000,
      });
      const query = new URLSearchParams({ thread, session });
      return `http://127.0.0.1:${address.port}/index.html?${query.toString()}`;
    },
    close: () => server.close(),
  };
}
