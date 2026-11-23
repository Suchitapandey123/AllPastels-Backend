import assert from "node:assert/strict";
import { test } from "node:test";
import { sniffImageMime } from "../utils/imageSniff";

test("sniffs JPEG bytes", () => {
  const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  assert.equal(sniffImageMime(buf), "image/jpeg");
});

test("sniffs PNG bytes", () => {
  const buf = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  ]);
  assert.equal(sniffImageMime(buf), "image/png");
});

test("sniffs GIF87a bytes", () => {
  const buf = Buffer.from("GIF87a", "ascii");
  assert.equal(sniffImageMime(buf), "image/gif");
});

test("sniffs GIF89a bytes", () => {
  const buf = Buffer.from("GIF89a", "ascii");
  assert.equal(sniffImageMime(buf), "image/gif");
});

test("sniffs WebP bytes", () => {
  const buf = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  assert.equal(sniffImageMime(buf), "image/webp");
});

test("sniffs AVIF bytes", () => {
  const buf = Buffer.from([
    0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66,
  ]);
  assert.equal(sniffImageMime(buf), "image/avif");
});

test("sniffs AVIS brand bytes", () => {
  const buf = Buffer.from([
    0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73,
  ]);
  assert.equal(sniffImageMime(buf), "image/avif");
});

test("returns null for plain text bytes", () => {
  const buf = Buffer.from("hello world", "utf8");
  assert.equal(sniffImageMime(buf), null);
});

test("JPEG bytes do not match a PNG mimetype", () => {
  const buf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
  assert.notEqual(sniffImageMime(buf), "image/png");
});
