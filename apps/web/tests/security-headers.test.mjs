import assert from "node:assert/strict";
import test from "node:test";
import nextTesting from "next/experimental/testing/server.js";
import nextConfig from "../next.config.ts";

test("console, API, asset and redirect paths receive anti-framing headers", async () => {
  for (const path of ["/", "/?from=external", "/nested/console/", "/missing", "/api/session", "/api/events", "/_next/static/example.js"]) {
    const response = await nextTesting.unstable_getResponseFromNextConfig({
      url: `http://127.0.0.1:3000${path}`,
      nextConfig,
    });
    assert.equal(response.headers.get("Content-Security-Policy"), "frame-ancestors 'none'", path);
    assert.equal(response.headers.get("X-Frame-Options"), "DENY", path);
  }
});
