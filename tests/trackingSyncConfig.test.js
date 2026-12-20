const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const { connectMonogodb } = require("../connection");
const {
  getIntervalMs,
  getSyncBatchSize,
  isEnabled,
} = require("../src/jobs/trackingSync.job");

describe("tracking sync configuration", () => {
  it("turns off when COURIER_TRACKING_SYNC_ENABLED is false", () => {
    const previous = process.env.COURIER_TRACKING_SYNC_ENABLED;
    try {
      process.env.COURIER_TRACKING_SYNC_ENABLED = "false";
      assert.equal(isEnabled(), false);

      process.env.COURIER_TRACKING_SYNC_ENABLED = "true";
      assert.equal(isEnabled(), true);
    } finally {
      if (previous === undefined) delete process.env.COURIER_TRACKING_SYNC_ENABLED;
      else process.env.COURIER_TRACKING_SYNC_ENABLED = previous;
    }
  });

  it("uses an hourly interval by default and supports an override", () => {
    const previous = process.env.COURIER_TRACKING_SYNC_MS;
    try {
      delete process.env.COURIER_TRACKING_SYNC_MS;
      assert.equal(getIntervalMs(), 60 * 60 * 1000);

      process.env.COURIER_TRACKING_SYNC_MS = "7200000";
      assert.equal(getIntervalMs(), 2 * 60 * 60 * 1000);
    } finally {
      if (previous === undefined) delete process.env.COURIER_TRACKING_SYNC_MS;
      else process.env.COURIER_TRACKING_SYNC_MS = previous;
    }
  });

  it("uses a batch size of 25 and never exceeds it", () => {
    const previous = process.env.COURIER_TRACKING_SYNC_LIMIT;
    try {
      delete process.env.COURIER_TRACKING_SYNC_LIMIT;
      assert.equal(getSyncBatchSize(), 25);

      process.env.COURIER_TRACKING_SYNC_LIMIT = "10";
      assert.equal(getSyncBatchSize(), 10);

      process.env.COURIER_TRACKING_SYNC_LIMIT = "100";
      assert.equal(getSyncBatchSize(), 25);

      process.env.COURIER_TRACKING_SYNC_LIMIT = "0.5";
      assert.equal(getSyncBatchSize(), 1);
    } finally {
      if (previous === undefined) delete process.env.COURIER_TRACKING_SYNC_LIMIT;
      else process.env.COURIER_TRACKING_SYNC_LIMIT = previous;
    }
  });

  it("sets MongoDB buffering timeout to 60 seconds", async () => {
    const originalConnect = mongoose.connect;
    let options;
    mongoose.connect = async (_uri, connectOptions) => {
      options = connectOptions;
      return mongoose;
    };

    try {
      await connectMonogodb("mongodb://localhost/test");
      assert.equal(options.bufferTimeoutMS, 60_000);
    } finally {
      mongoose.connect = originalConnect;
    }
  });
});
