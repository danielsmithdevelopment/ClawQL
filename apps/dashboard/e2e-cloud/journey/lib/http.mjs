export class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  storeFrom(res) {
    const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const line of raw) {
      const pair = line.split(";", 1)[0];
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }
}

export async function request(url, { method = "GET", headers = {}, body, jar, origin } = {}) {
  const hdrs = { ...headers };
  if (jar?.header()) hdrs.cookie = jar.header();
  if (origin) {
    hdrs.origin = origin;
    hdrs.referer = `${origin}/`;
  }
  const res = await fetch(url, {
    method,
    headers: hdrs,
    body,
    redirect: "manual",
  });
  jar?.storeFrom(res);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

export async function jsonPost(url, payload, opts = {}) {
  return request(url, {
    ...opts,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify(payload),
  });
}
