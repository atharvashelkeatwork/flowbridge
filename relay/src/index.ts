import type { Env } from "./env";
import { isValidCode, isValidDeviceId, normalizeCode } from "./protocol";

export { Directory } from "./directory";
export { Room } from "./room";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// Applied to every non-101 response. The exact host is known at runtime, so
// CSP does not need a placeholder or a wildcard (spec §8.1).
function withSecurityHeaders(response: Response, host: string): Response {
  if (response.status === 101) return response;
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", `default-src 'self'; connect-src 'self' wss://${host}; frame-ancestors 'none'`);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const host = url.host;
    const path = url.pathname;

    try {
      if (path === "/ws") {
        if (request.method !== "GET") return withSecurityHeaders(new Response("Method Not Allowed", { status: 405 }), host);
        if (!(request.headers.get("Upgrade") ?? "").toLowerCase().includes("websocket")) {
          return withSecurityHeaders(new Response("Expected WebSocket upgrade", { status: 426 }), host);
        }
        const role = url.searchParams.get("role");
        const deviceId = url.searchParams.get("deviceId") ?? "";
        if ((role !== "phone" && role !== "web") || !isValidDeviceId(deviceId)) {
          return withSecurityHeaders(new Response("Bad Request", { status: 400 }), host);
        }
        // Room reads role from the same URL and accepts the hibernatable socket.
        return await env.ROOM.get(env.ROOM.idFromName(deviceId)).fetch(request);
      }

      if (path === "/api/pair/claim") {
        if (request.method !== "POST") return withSecurityHeaders(new Response("Method Not Allowed", { status: 405 }), host);
        const raw = await request.text();
        if (raw.length === 0 || raw.length > 1024) return withSecurityHeaders(json({ reason: "bad_format" }, 400), host);
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          return withSecurityHeaders(json({ reason: "bad_format" }, 400), host);
        }
        const submitted = typeof body === "object" && body !== null && "code" in body ? (body as { code: unknown }).code : null;
        if (typeof submitted !== "string" || submitted.length > 64) {
          return withSecurityHeaders(json({ reason: "bad_format" }, 400), host);
        }
        const code = normalizeCode(submitted);
        if (!isValidCode(code)) return withSecurityHeaders(json({ reason: "bad_format" }, 400), host);

        const ip = request.headers.get("CF-Connecting-IP") ?? "local";
        const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName("global"));
        const result = await directory.claim(ip, code);
        if (result.ok) return withSecurityHeaders(json({ deviceId: result.deviceId, webToken: result.webToken }), host);
        const status = result.reason === "rate_limited" ? 429 : result.reason === "phone_offline" ? 409 : 404;
        return withSecurityHeaders(json({ reason: result.reason }, status), host);
      }

      if (request.method === "GET" || request.method === "HEAD") {
        try {
          return withSecurityHeaders(await env.ASSETS.fetch(request), host);
        } catch {
          // Unknown paths fall through from the assets binding; §8.1 requires 404.
          return withSecurityHeaders(new Response("Not Found", { status: 404 }), host);
        }
      }

      return withSecurityHeaders(new Response("Not Found", { status: 404 }), host);
    } catch {
      return withSecurityHeaders(new Response("Internal Server Error", { status: 500 }), host);
    }
  },
} satisfies ExportedHandler<Env>;
