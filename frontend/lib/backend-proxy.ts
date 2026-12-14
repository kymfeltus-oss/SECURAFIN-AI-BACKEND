import type { NextRequest } from "next/server";

type RequestInitWithDuplex = RequestInit & { duplex?: "half" };

const METHODS_WITHOUT_BODY = new Set(["GET", "HEAD"]);

function backendOrigin() {
  return String(process.env.BACKEND_API_URL || "").replace(/\/+$/, "");
}

function jsonError(message: string, status: number) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
  });
}

function copySetCookies(upstream: Headers, outgoing: Headers) {
  const getSetCookie = (upstream as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = typeof getSetCookie === "function" ? getSetCookie.call(upstream) : [];
  outgoing.delete("set-cookie");
  if (cookies.length) {
    for (const cookie of cookies) outgoing.append("set-cookie", cookie);
    return;
  }
  const cookie = upstream.get("set-cookie");
  if (cookie) outgoing.set("set-cookie", cookie);
}

export async function forwardBackend(request: NextRequest, path: string[]) {
  const origin = backendOrigin();
  if (!origin) return jsonError("The frontend backend proxy is not configured.", 503);

  const incoming = new URL(request.url);
  const suffix = path.map(segment => encodeURIComponent(segment)).join("/");
  const target = `${origin}/${suffix}${incoming.search}`;
  const headers = new Headers(request.headers);

  // The proxy is same-origin from the browser. Do not forward the Vercel Origin
  // as a cross-origin browser request to the backend; cookies and authorization
  // headers remain forwarded unchanged.
  for (const header of ["host", "content-length", "origin", "x-forwarded-host", "x-forwarded-proto"]) {
    headers.delete(header);
  }

  const init: RequestInitWithDuplex = {
    method: request.method,
    headers,
    redirect: "manual",
    cache: "no-store"
  };

  if (!METHODS_WITHOUT_BODY.has(request.method)) {
    init.body = request.body;
    init.duplex = "half";
  }

  try {
    const upstream = await fetch(target, init);
    const responseHeaders = new Headers(upstream.headers);
    responseHeaders.delete("content-length");
    responseHeaders.delete("content-encoding");
    responseHeaders.delete("transfer-encoding");
    copySetCookies(upstream.headers, responseHeaders);

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  } catch {
    return jsonError("The backend service could not be reached.", 502);
  }
}
