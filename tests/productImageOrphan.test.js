const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
  deleteOrphanedUploadFiles,
  localUploadKey,
} = require("../utils/productImageThumbnail");

const dir = path.join(
  __dirname,
  "..",
  "uploads",
  "products",
  "orphan-url-check",
);

function writeUpload(name) {
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, name);
  fs.writeFileSync(abs, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  return abs;
}

describe("product image orphan cleanup", () => {
  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("treats a saved upload path and its public URL as the same file", () => {
    assert.equal(
      localUploadKey(
        "https://pos-admin.ordershub.pk/uploads/products/orphan-url-check/main.jpg?v=1",
      ),
      "uploads/products/orphan-url-check/main.jpg",
    );
    assert.equal(
      localUploadKey("uploads/products/orphan-url-check/main.jpg"),
      "uploads/products/orphan-url-check/main.jpg",
    );
  });

  it("keeps the file when a save rewrites the same image as a public URL", async () => {
    const abs = writeUpload("keep.jpg");
    const thumb = writeUpload("keep_thumb.jpg");
    await deleteOrphanedUploadFiles(
      "uploads/products/orphan-url-check/keep.jpg",
      "https://pos-admin.ordershub.pk/uploads/products/orphan-url-check/keep.jpg",
    );
    assert.equal(fs.existsSync(abs), true);
    assert.equal(fs.existsSync(thumb), true);
  });

  it("deletes the previous file when the saved image actually changes", async () => {
    const previous = writeUpload("old.jpg");
    const next = writeUpload("new.jpg");
    await deleteOrphanedUploadFiles(
      "uploads/products/orphan-url-check/old.jpg",
      "https://pos-admin.ordershub.pk/uploads/products/orphan-url-check/new.jpg",
    );
    assert.equal(fs.existsSync(previous), false);
    assert.equal(fs.existsSync(next), true);
  });
});
