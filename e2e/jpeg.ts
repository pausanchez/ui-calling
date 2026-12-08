// JPEG fixtures built in the test (no real photos), and the checks the stored file must pass.
import type { Page } from "@playwright/test";

/**
 * A `width`×`height` JPEG drawn by the browser, with an EXIF segment carrying a GPS position,
 * like a phone camera photo. The picture is a gradient with shapes, so it isn't trivially small.
 */
export async function cameraPhoto(page: Page, width = 4000, height = 3000): Promise<Buffer> {
  const base64 = await page.evaluate(
    async ({ width, height }) => {
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d")!;
      const g = ctx.createLinearGradient(0, 0, width, height);
      g.addColorStop(0, "#2a6f97");
      g.addColorStop(1, "#f4a261");
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = "#fff";
      for (let i = 0; i < 40; i++) ctx.fillRect((i * 97) % width, (i * 61) % height, width / 20, height / 30);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", 0.9));
      canvas.width = canvas.height = 0;
      const bytes = new Uint8Array(await blob!.arrayBuffer());
      let s = "";
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(s);
    },
    { width, height },
  );
  const jpeg = Buffer.from(base64, "base64");
  // Right after SOI, where cameras put it.
  return Buffer.concat([jpeg.subarray(0, 2), gpsExif(), jpeg.subarray(2)]);
}

/** An APP1 "Exif" segment whose only content is a GPS IFD: latitude 41° 23' 24" N. */
function gpsExif() {
  const tiff = Buffer.alloc(80);
  tiff.write("MM", 0, "latin1"); // big-endian
  tiff.writeUInt16BE(42, 2);
  tiff.writeUInt32BE(8, 4); // IFD0 at 8
  // IFD0: one entry, GPSInfo → GPS IFD at 26
  tiff.writeUInt16BE(1, 8);
  tiff.writeUInt16BE(0x8825, 10);
  tiff.writeUInt16BE(4, 12); // LONG
  tiff.writeUInt32BE(1, 14);
  tiff.writeUInt32BE(26, 18);
  tiff.writeUInt32BE(0, 22); // no next IFD
  // GPS IFD at 26: GPSLatitudeRef "N", GPSLatitude (3 rationals at 56)
  tiff.writeUInt16BE(2, 26);
  tiff.writeUInt16BE(0x0001, 28);
  tiff.writeUInt16BE(2, 30); // ASCII
  tiff.writeUInt32BE(2, 32);
  tiff.write("N\0", 36, "latin1");
  tiff.writeUInt16BE(0x0002, 40);
  tiff.writeUInt16BE(5, 42); // RATIONAL
  tiff.writeUInt32BE(3, 44);
  tiff.writeUInt32BE(56, 48);
  tiff.writeUInt32BE(0, 52);
  [41, 23, 24].forEach((v, i) => {
    tiff.writeUInt32BE(v, 56 + i * 8);
    tiff.writeUInt32BE(1, 60 + i * 8);
  });
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, 0]);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

/**
 * Reads a JPEG's header: its size from the frame header, whether any segment before the image data can hold
 * metadata (APP1: EXIF or XMP; APP13: IPTC), and whether an EXIF segment points at a GPS IFD. Throws if it isn't a JPEG.
 */
export function readJpeg(bytes: Buffer) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("not a JPEG: no SOI marker");
  let metadata = false;
  let gps = false;
  for (let i = 2; i + 3 < bytes.length; ) {
    if (bytes[i] !== 0xff) throw new Error(`not a JPEG: bad marker at ${i}`);
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i++;
      continue;
    }
    const length = bytes.readUInt16BE(i + 2);
    if (marker === 0xe1 || marker === 0xed) metadata = true;
    if (marker === 0xe1 && bytes.toString("latin1", i + 4, i + 10) === "Exif\0\0") gps ||= exifHasGps(bytes.subarray(i + 10, i + 2 + length));
    // SOF0–SOF15, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7), metadata, gps };
    }
    if (marker === 0xda) break;
    i += 2 + length;
  }
  throw new Error("not a JPEG: no frame header");
}

/** Whether a TIFF block's first IFD has a GPSInfo (0x8825) entry. */
function exifHasGps(tiff: Buffer) {
  const le = tiff.toString("latin1", 0, 2) === "II";
  const u16 = (o: number) => (le ? tiff.readUInt16LE(o) : tiff.readUInt16BE(o));
  const u32 = (o: number) => (le ? tiff.readUInt32LE(o) : tiff.readUInt32BE(o));
  const ifd = u32(4);
  for (let n = 0; n < u16(ifd); n++) if (u16(ifd + 2 + n * 12) === 0x8825) return true;
  return false;
}
