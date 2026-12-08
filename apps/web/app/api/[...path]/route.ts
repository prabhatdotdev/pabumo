import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const engineUrl = process.env.PABUMO_ENGINE_URL ?? "http://127.0.0.1:8080";
const allowed = /^(config|dictionary|events|messages(?:\/validate)?|session(?:\/(?:start|stop|logon|logout|test-request|reset))?|quote-requests|collections(?:\/(?:import|export|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/export)?))?|saved-requests(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?|config-profiles(?:\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\/activate)?)?)$/;

async function proxy(request: NextRequest, context: { params: Promise<{ path: string[] }> }) {
  const host = request.headers.get("host");
  if (!host || !/^(?:127\.0\.0\.1|localhost):[0-9]+$/.test(host)) return Response.json({ error: "Local Host header required" }, { status: 403 });
  const { path } = await context.params;
  const endpoint = path.join("/");
  const importing = endpoint === "collections/import" && request.method === "POST";
  if (!allowed.test(endpoint)) return Response.json({ error: "Unknown API endpoint" }, { status: 404 });
  if (request.method !== "GET") {
    const origin = request.headers.get("origin");
    // Next.js may normalize nextUrl to localhost; Host retains the browser's authority.
    if (origin && origin !== `http://${host}`) return Response.json({ error: "Cross-origin commands are not allowed" }, { status: 403 });
    if (!request.headers.get("content-type")?.startsWith("application/json")) return Response.json({ error: "Send application/json" }, { status: 415 });
  }
  try {
    let body: string | undefined;
    if (request.method !== "GET") {
      const reader = request.body?.getReader();
      const decoder = new TextDecoder();
      body = "";
      let bytes = 0;
      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > (importing ? 64 * 1024 * 1024 : 65_536)) {
            await reader.cancel();
            return Response.json({ error: `Request body exceeds ${importing ? "64 MiB" : "64 KiB"}` }, { status: 413 });
          }
          body += decoder.decode(value, { stream: true });
        }
        body += decoder.decode();
      }
    }
    const response = await fetch(`${engineUrl}/api/${endpoint}`, {
      method: request.method,
      headers: request.method === "GET" ? { Accept: endpoint === "events" ? "text/event-stream" : "application/json" } : { "Content-Type": "application/json" },
      body,
      cache: "no-store",
      signal: endpoint === "events" ? request.signal : AbortSignal.any([request.signal, AbortSignal.timeout(importing ? 120_000 : 30_000)]),
    });
    return new Response(response.body, {
      status: response.status,
      headers: {
        "Content-Type": response.headers.get("content-type") ?? "application/json",
        "Cache-Control": "no-store, no-transform",
        ...(endpoint === "events" ? { "X-Accel-Buffering": "no" } : {}),
      },
    });
  } catch {
    return Response.json({ error: "The local FIX engine is unavailable. Start it with npm run engine." }, { status: 503 });
  }
}

export { proxy as GET, proxy as PUT, proxy as POST, proxy as DELETE };
