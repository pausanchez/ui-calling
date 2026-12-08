// The registry parts' pure logic, in Node: what the browser-only code decides, without a canvas.
import assert from "node:assert/strict";
import { z } from "zod";
import { MemoryStore, createUiCalling, defineSurface, event, implement, type FileSlot } from "@ui-calling/core";
import { SurfaceActionError } from "@ui-calling/react";
import { PHOTO_MAX_EDGE, discardUpload, fitWithin, jpegHasMetadata, keepOriginal, shouldDownscale } from "../packages/cli/registry/parts/photo-picker";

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
const small = { type: "image/jpeg", size: 90_000, width: 800, height: 600, metadata: false };
assert.ok(keepOriginal(small, 120_000), "a small JPEG that re-encodes bigger stays as it was");
assert.ok(!keepOriginal(small, 60_000), "the smaller one wins");
assert.ok(!keepOriginal({ ...small, type: "image/heic" }, 500_000), "HEIC is always replaced: models don't read it");
assert.ok(!keepOriginal({ ...small, width: 4032, height: 3024 }, 500_000), "too big a photo is always replaced");
assert.ok(!keepOriginal({ ...small, metadata: true }, 500_000), "EXIF (maybe GPS) is always stripped, even when the JPEG grows");
assert.ok(!keepOriginal({ ...small, type: "image/png" }, 500_000), "only a JPEG is kept: PNG and WebP can carry metadata too");

// Which JPEG headers carry metadata.
const seg = (marker: number, payload: number[]) => [0xff, marker, (payload.length + 2) >> 8, (payload.length + 2) & 0xff, ...payload];
const jpeg = (...segments: number[][]) => new Uint8Array([0xff, 0xd8, ...segments.flat(), 0xff, 0xda, 0, 2]);
const jfif = seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0]);
const exif = seg(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, 1, 2, 3]);
assert.equal(jpegHasMetadata(jpeg(jfif)), false, "JFIF only: nothing to strip");
assert.equal(jpegHasMetadata(jpeg(jfif, seg(0xe2, Array(40).fill(1)))), false, "an ICC profile is not metadata");
assert.equal(jpegHasMetadata(jpeg(jfif, exif)), true, "APP1 EXIF");
assert.equal(jpegHasMetadata(jpeg(seg(0xed, [1, 2]))), true, "APP13 IPTC");
assert.equal(jpegHasMetadata(jpeg(jfif, exif).slice(0, 12)), true, "cut before the image data: assume metadata");
assert.equal(jpegHasMetadata(new Uint8Array([0x89, 0x50])), true, "not a JPEG");

// Removing a "Not sent" tile frees the slot even when the server stored the photo and only the answer was lost.
{
  const slotSurface = defineSurface({
    name: "id_photo",
    description: "Takes one photo.",
    input: z.object({}),
    data: z.object({}),
    events: { done: event(z.object({}), { describe: () => "Done" }) },
    files: { photo: { accept: ["image/*"], maxBytes: 10_000, maxFiles: 1 } },
  });
  const ui = createUiCalling({ baseUrl: "https://ui.example.com", store: new MemoryStore(), surfaces: [implement(slotSurface, { resolve: async () => ({}), summarize: () => "A photo." })] });
  const run = await ui.runTool("show_id_photo", { locale: "en" }, { conversationId: "c1", subject: "u1" });
  assert.ok(run.ok && !run.silent);
  const token = run.link.url.split("/s/")[1];
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  // What useSurface().upload does for one File: the same key every time, until the server answers.
  const keys = new WeakMap<File, string>();
  let lose = false;
  const upload = async (file: File) => {
    const key = keys.get(file) ?? `key-${Math.random().toString(16).slice(2, 14)}`;
    keys.set(file, key);
    const ref = await ui.upload(token, "photo", { name: file.name, type: file.type, bytes: png, key }).catch((err) => {
      throw new SurfaceActionError(err.message, err.code, false, err.reason);
    });
    if (lose) throw new SurfaceActionError("Couldn't reach the server", "network", true);
    return ref;
  };
  const remove = (id: string) => ui.deleteFile(token, id);
  const photo = () => new File([png], "image.png", { type: "image/png" });

  lose = true;
  const b = photo();
  await assert.rejects(upload(b), /reach the server/); // stored, but the screen shows "Not sent"
  await assert.rejects(upload(photo()), (e: SurfaceActionError) => e.reason === "too_many_files", "the orphan fills the slot");
  assert.equal(await discardUpload(b, upload, remove), false, "still offline: kept for the next try");
  lose = false;
  assert.equal(await discardUpload(b, upload, remove), true, "same key: the stored photo comes back, and goes");
  const c = await upload(photo());
  assert.ok(c.id, "the slot is free again");
  // A file the server never got: discarding stores and removes it, and the slot stays as it was.
  assert.equal(await discardUpload(photo(), upload, remove), true, "a full slot refuses it for good: nothing stored");
  await remove(c.id);
  assert.equal(await discardUpload(photo(), upload, remove), true);
  assert.ok((await upload(photo())).id, "nothing left behind");
}

console.log("parts: ok");
