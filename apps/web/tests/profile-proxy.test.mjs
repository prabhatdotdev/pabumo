import assert from "node:assert/strict";
import test from "node:test";
import { loadModule } from "./hook-harness.mjs";

const { GET, POST, PUT, DELETE } = loadModule("app/api/[...path]/route.ts");
const id = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";
function request(method, headers = {}, body = '{}') {
  return new Request('http://127.0.0.1:3000/api/config-profiles', {
    method, headers: { host: '127.0.0.1:3000', 'content-type': 'application/json', origin: 'http://127.0.0.1:3000', ...headers },
    ...(method === 'GET' ? {} : { body }),
  });
}
function context(path) { return { params: Promise.resolve({ path: path.split('/') }) }; }

test("proxy engine URL uses the Pabumo setting and defaults only when it is absent", async () => {
  const originalFetch = globalThis.fetch;
  const originalEngineUrl = process.env.PABUMO_ENGINE_URL;
  const cases = [
    [undefined, "http://127.0.0.1:8080"],
    ["http://127.0.0.1:18082", "http://127.0.0.1:18082"],
    ["", ""],
    ["invalid-setting", "invalid-setting"],
  ];
  try {
    for (const [index, [setting, expected]] of cases.entries()) {
      if (setting === undefined) delete process.env.PABUMO_ENGINE_URL; else process.env.PABUMO_ENGINE_URL = setting;
      const { loadModule: isolatedLoadModule } = await import(`./hook-harness.mjs?engine-url-case=${index}`);
      const { GET: configuredGET } = isolatedLoadModule("app/api/[...path]/route.ts");
      let target;
      globalThis.fetch = async (url) => { target = url; return Response.json({ status: { running: false } }); };
      assert.equal((await configuredGET(request("GET"), context("session"))).status, 200);
      assert.equal(target, `${expected}/api/session`);
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (originalEngineUrl === undefined) delete process.env.PABUMO_ENGINE_URL; else process.env.PABUMO_ENGINE_URL = originalEngineUrl;
  }
});

test("profile proxy forwards all protected profile routes including activation and DELETE", async () => {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return Response.json({ activeProfile: { id, name: 'Local', revision: 2 } }); };
  try {
    for (const [route, method, handler] of [
      ['config-profiles', 'GET', GET], ['config-profiles', 'POST', POST],
      [`config-profiles/${id}`, 'GET', GET], [`config-profiles/${id}`, 'PUT', PUT],
      [`config-profiles/${id}`, 'DELETE', DELETE], [`config-profiles/${id}/activate`, 'POST', POST],
    ]) {
      const response = await handler(request(method, {}, '{"expectedRevision":1}'), context(route));
      assert.equal(response.status, 200); assert.equal(calls.at(-1).url.endsWith(`/api/${route}`), true);
      assert.equal(calls.at(-1).options.method, method);
      if (method !== 'GET') assert.equal(calls.at(-1).options.body, '{"expectedRevision":1}');
    }
    assert.equal((await POST(request('POST', { origin: 'https://evil.example' }), context('config-profiles'))).status, 403);
    assert.equal((await GET(request('GET', { host: 'evil.example:3000' }), context('config-profiles'))).status, 403);
    assert.equal((await POST(request('POST'), context(`config-profiles/${id}/unknown`))).status, 404);
    assert.equal((await GET(request('GET'), context('config-profiles/not-a-uuid'))).status, 404);
    assert.equal((await PUT(request('PUT', {}, 'x'.repeat(65_537)), context(`config-profiles/${id}`))).status, 413);
    assert.equal(calls.length, 6);
  } finally { globalThis.fetch = original; }
});

test("workflow proxy routes retain origin protection and scope the larger body limit to imports", async () => {
  const original = globalThis.fetch, calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, size: options.body?.length || 0 }); return Response.json({ valid: true }); };
  try {
    for (const [route, method, handler] of [
      ["messages/validate", "POST", POST], ["collections/import", "POST", POST],
      ["collections/export", "GET", GET], [`collections/${id}/export`, "GET", GET],
    ]) assert.equal((await handler(request(method), context(route))).status, 200);
    assert.equal((await POST(request("POST", {}, "x".repeat(65_537)), context("collections/import"))).status, 200);
    assert.equal(calls.at(-1).size, 65_537);
    for (const route of ["messages/validate", "collections", `saved-requests/${id}`]) assert.equal((await POST(request("POST", {}, "x".repeat(65_537)), context(route))).status, 413);
    assert.equal((await PUT(request("PUT", {}, "x".repeat(65_537)), context("collections/import"))).status, 413);
    assert.equal((await POST(request("POST", { origin: "https://evil.example" }), context("collections/import"))).status, 403);
    for (const route of ["messages/validate/more", "collections/not-a-uuid/export", `saved-requests/${id}/export`]) assert.equal((await GET(request("GET"), context(route))).status, 404);
    const size = 64 * 1024 * 1024 + 1;
    let remaining = size;
    const body = new ReadableStream({ pull(controller) { const count = Math.min(remaining, 65_536); if (!count) return controller.close(); controller.enqueue(new Uint8Array(count)); remaining -= count; } });
    const streamed = new Request("http://127.0.0.1:3000/api/collections/import", { method: "POST", headers: { host: "127.0.0.1:3000", "content-type": "application/json" }, body, duplex: "half" });
    const oversized = await POST(streamed, context("collections/import"));
    assert.equal(oversized.status, 413);
    assert.match((await oversized.json()).error, /64 MiB/);
    assert.equal(calls.length, 5, "oversized and protected requests must not reach the engine");
  } finally { globalThis.fetch = original; }
});
