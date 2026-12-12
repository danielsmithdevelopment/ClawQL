import { NextResponse } from "next/server";

import { isManagedConsole } from "@/lib/console-surface";
import { clearSessionCookies } from "@/lib/managed/auth-cookies";

export const runtime = "nodejs";

/** Browser sign-out — clear session cookies and land on /login. */
export async function GET(req: Request) {
  if (!isManagedConsole()) {
    return NextResponse.redirect(new URL("/", req.url));
  }
  const res = NextResponse.redirect(new URL("/login", req.url));
  clearSessionCookies(res.cookies);
  return res;
}

export async function POST(req: Request) {
  return GET(req);
}
