/**
 * Send the production console's Stripe calls to the throwaway Stripe mock.
 *
 * The product refuses STRIPE_API_BASE when NODE_ENV=production, and the matrix
 * keeps that setting. This preload stands in for the network instead: requests
 * to api.stripe.com go to 127.0.0.1:12111, so no key or request leaves the host.
 */
const http = require("node:http");
const https = require("node:https");

const realRequest = https.request;

https.request = function request(...args) {
  const options = args.find((a) => a && typeof a === "object" && !(a instanceof URL)) || {};
  const url = args[0] instanceof URL ? args[0] : typeof args[0] === "string" ? new URL(args[0]) : null;
  const host = options.hostname || options.host || url?.hostname;
  if (host !== "api.stripe.com") return realRequest.apply(this, args);
  const callback = args.find((a) => typeof a === "function");
  const req = http.request(
    {
      method: options.method,
      path: options.path || `${url.pathname}${url.search}`,
      headers: options.headers,
      hostname: "127.0.0.1",
      port: 12111,
    },
    callback
  );
  // The Stripe SDK sends the body once the TLS handshake finishes. There is no
  // TLS to the mock, so report the plain connection as that event.
  req.once("socket", (socket) => {
    const ready = () => socket.emit("secureConnect");
    if (socket.connecting) socket.once("connect", ready);
    else process.nextTick(ready);
  });
  return req;
};
