// The registry parts' pure logic, in Node: what the browser-only code decides, without a canvas.
import assert from "node:assert/strict";
import type { FileSlot } from "@ui-calling/core";
import { PHOTO_MAX_EDGE, fitWithin, keepOriginal, shouldDownscale } from "../packages/cli/registry/parts/photo-picker";

// photo-picker: the size a photo is drawn at before uploading.
assert.equal(PHOTO_MAX_EDGE, 1568);
assert.deepEqual(fitWithin(4032, 3024), { width: 1568, height: 1176 }, "12 MP landscape: long edge to 1568");
assert.deepEqual(fitWithin(3024, 4032), { width: 1176, height: 1568 }, "portrait keeps its orientation");
assert.deepEqual(fitWithin(8064, 6048), { width: 1568, height: 1176 }, "48 MP, the same");
assert.deepEqual(fitWithin(800, 600), { width: 800, height: 600 }, "never enlarged");
assert.deepEqual(fitWithin(1568, 1568), { width: 1568, height: 1568 });
assert.deepEqual(fitWithin(20000, 10), { width: 1568, height: 1 }, "never 0 px");
assert.deepEqual(fitWithin(1000, 500, 100), { width: 100, height: 50 });

// Which files are re-encoded: still images, when the slot takes JPEG.
const photos: FileSlot = { accept: ["image/*"], maxBytes: 10_000_000, maxFiles: 3 };
assert.ok(shouldDownscale(photos, "image/jpeg"));
assert.ok(shouldDownscale(photos, "image/heic"), "HEIC becomes JPEG");
assert.ok(shouldDownscale(photos, "image/png"));
assert.ok(!shouldDownscale(photos, "image/gif"), "a GIF would lose its animation");
assert.ok(!shouldDownscale(photos, "application/pdf"));
assert.ok(!shouldDownscale({ accept: ["image/png"], maxBytes: 1_000_000 }, "image/png"), "a slot without JPEG keeps its type");

// When the original goes up instead of the JPEG.
const small = { type: "image/jpeg", size: 90_000, width: 800, height: 600 };
assert.ok(keepOriginal(small, 120_000), "a small JPEG that re-encodes bigger stays as it was");
assert.ok(!keepOriginal(small, 60_000), "the smaller one wins");
assert.ok(!keepOriginal({ ...small, type: "image/heic" }, 500_000), "HEIC is always replaced: models don't read it");
assert.ok(!keepOriginal({ ...small, width: 4032, height: 3024 }, 500_000), "too big a photo is always replaced");

console.log("parts: ok");
