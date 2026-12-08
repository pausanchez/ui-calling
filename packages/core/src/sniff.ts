/**
 * What an upload really is, from its first bytes: the type the browser declares comes from the file name and the
 * user's device, so it can be wrong or a lie (HTML sent as image/png). Only the types screens upload and models take.
 */
export const SNIFFED_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif", "image/avif", "application/pdf"] as const;
export type SniffedType = (typeof SNIFFED_TYPES)[number];

const HEIC_BRANDS = new Set(["heic", "heix", "hevc", "hevx", "heim", "heis"]);
const HEIF_BRANDS = new Set(["mif1", "msf1", "heif"]);
const AVIF_BRANDS = new Set(["avif", "avis"]);

export function sniffType(b: Uint8Array): SniffedType | undefined {
  const ascii = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && ascii(1, 4) === "PNG" && b[4] === 0x0d && b[5] === 0x0a) return "image/png";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(4, 8) === "ftyp") {
    // The major brand, then the compatible ones after the minor version: a HEIC photo can say "mif1" first.
    const end = Math.min(b.byteLength, ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0, 256);
    const brands = [ascii(8, 12)];
    for (let i = 16; i + 4 <= end; i += 4) brands.push(ascii(i, i + 4));
    if (brands.some((x) => AVIF_BRANDS.has(x))) return "image/avif";
    if (brands.some((x) => HEIC_BRANDS.has(x))) return "image/heic";
    if (brands.some((x) => HEIF_BRANDS.has(x))) return "image/heif";
  }
  if (ascii(0, 5) === "%PDF-") return "application/pdf";
  return undefined;
}

export const isSniffable = (type: string): type is SniffedType => (SNIFFED_TYPES as readonly string[]).includes(type);
