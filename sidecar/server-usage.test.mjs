import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const serverSrc = fs.readFileSync(new URL("./server.mjs", import.meta.url), "utf8");

test("server.mjs shields all /api/mpkg-wallpaper/transcode prefix subpaths", () => {
  assert.match(
    serverSrc,
    /pathname\.startsWith\("\/api\/mpkg-wallpaper\/transcode\/"\)/,
    "transcode disconnect shield must cover prefix subpaths registered by external plugin"
  );
});

test("server.mjs does not use blocking execFileSync for secret-tool cursor keyring reads", () => {
  assert.doesNotMatch(
    serverSrc,
    /execFileSync\("secret-tool"/,
    "secret-tool must run asynchronously so codeg-plugins never freezes the event loop"
  );
});

test("server.mjs parses request body ids on /api/usage_limits_refresh for per-provider refresh", () => {
  assert.match(
    serverSrc,
    /shouldRefreshSource|refreshIds/,
    "proxyUsageLimits must inspect req body ids so refreshing Antigravity does not force-refresh Cursor or BigModel"
  );
});
