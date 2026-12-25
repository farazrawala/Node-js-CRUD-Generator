/**
 * CSF Quick Allow helper unit tests (no real csf binary is ever run).
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

process.env.CSF_BIN = "csf-missing-for-tests";

const { quickAllowIp } = require("../utils/csfAllow");

describe("csfAllow", () => {
  it("skips without running anything when the IP is not public", async () => {
    const r = await quickAllowIp("192.168.0.10", "test");
    assert.equal(r.status, "skipped");
    assert.match(r.message, /public IP/);
  });

  it("rejects command-injection shaped values", async () => {
    const r = await quickAllowIp("1.2.3.4; rm -rf /", "test");
    assert.equal(r.status, "skipped");
  });

  it("reports skipped when the csf binary is not installed", async () => {
    const r = await quickAllowIp("39.45.12.7", "test");
    assert.equal(r.status, "skipped");
    assert.match(r.message, /not installed/);
  });
});
