import { useEffect, useRef, useState } from "react";
import { acceptsType, type FileSlot, type UiFileRef } from "@ui-calling/core";
import { SurfaceActionError } from "@ui-calling/react";

const LABELS = {
  en: {
    camera: "Take a photo",
    gallery: "Choose from gallery",
    remove: "Remove",
    removePhoto: (n: number) => `Remove photo ${n}`,
    retryPhoto: (n: number) => `Try again: photo ${n}`,
    notSentPhoto: (n: number) => `Photo ${n} not sent`,
    uploading: "Uploading…",
    notSent: "Not sent",
    retry: "Try again",
    count: (n: number, max: number) => `${n} of ${max}`,
    file_too_large: "That photo is too big. Try a smaller one.",
    file_type_not_allowed: "That file isn't a photo.",
    file_type_mismatch: "We couldn't open that as a photo. Try another one.",
    too_many_files: "That's the most photos you can add.",
    empty_file: "That file is empty.",
    unknown_file: "That photo is no longer here. Add it again.",
    failed: "That photo didn't upload. Check your connection and try again.",
    failedServer: "That photo didn't upload. Try again.",
  },
  es: {
    camera: "Hacer una foto",
    gallery: "Elegir de la galería",
    remove: "Quitar",
    removePhoto: (n: number) => `Quitar foto ${n}`,
    retryPhoto: (n: number) => `Reintentar: foto ${n}`,
    notSentPhoto: (n: number) => `Foto ${n} no enviada`,
    uploading: "Subiendo…",
    notSent: "No enviada",
    retry: "Reintentar",
    count: (n: number, max: number) => `${n} de ${max}`,
    file_too_large: "Esa foto es demasiado grande. Prueba con otra más pequeña.",
    file_type_not_allowed: "Ese archivo no es una foto.",
    file_type_mismatch: "No hemos podido abrirlo como foto. Prueba con otra.",
    too_many_files: "Ya has añadido el máximo de fotos.",
    empty_file: "Ese archivo está vacío.",
    unknown_file: "Esa foto ya no está. Vuelve a añadirla.",
    failed: "No se ha podido subir la foto. Comprueba tu conexión e inténtalo de nuevo.",
    failedServer: "No se ha podido subir la foto. Inténtalo de nuevo.",
  },
};
export type PhotoPickerLabels = (typeof LABELS)["en"];

/** The picker's strings in `locale`, e.g. to explain an `unknown_file` refusal of the step's event. */
export function photoPickerLabels(locale?: string): PhotoPickerLabels {
  return locale?.startsWith("es") ? LABELS.es : LABELS.en;
}

/** The long edge photos are sent at: models see them without downscaling again, and they upload fast on a phone. */
export const PHOTO_MAX_EDGE = 1568;
export const PHOTO_JPEG_QUALITY = 0.85;

/** The size to draw a width×height photo at: the long edge at most `max`, the aspect kept, never enlarged. */
export function fitWithin(width: number, height: number, max = PHOTO_MAX_EDGE) {
  const scale = Math.min(1, max / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/**
 * Re-encode this file before uploading? Only when the slot takes JPEG, and not GIFs, which would lose their animation.
 * An animated WebP, APNG or AVIF does lose it (a rare photo); transparency is flattened onto white.
 */
export function shouldDownscale(slot: FileSlot, type: string) {
  return type.startsWith("image/") && type !== "image/gif" && type !== "image/svg+xml" && acceptsType(slot, "image/jpeg");
}

/**
 * Send the original instead of the re-encoded JPEG? Only a JPEG with no metadata segment (so no GPS),
 * no larger than `max`, and smaller: a HEIC, a PNG, a 4000 px photo or one with EXIF is always replaced.
 */
export function keepOriginal(
  original: { type: string; size: number; width: number; height: number; metadata: boolean },
  jpegSize: number,
  max = PHOTO_MAX_EDGE,
) {
  return original.type === "image/jpeg" && !original.metadata && Math.max(original.width, original.height) <= max && original.size <= jpegSize;
}

/**
 * Whether a JPEG's header carries metadata that can hold a location: APP1 (EXIF, XMP) or APP13 (IPTC).
 * Reads the segments before the image data; anything it can't follow counts as metadata.
 */
export function jpegHasMetadata(bytes: Uint8Array) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return true;
  for (let i = 2; i + 3 < bytes.length; ) {
    if (bytes[i] !== 0xff) return true;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    if (marker === 0xda || marker === 0xd9) return false; // the image data starts: no more metadata
    if (marker === 0xe1 || marker === 0xed) return true;
    i += 2 + ((bytes[i + 2]! << 8) | bytes[i + 3]!); // in range: the loop checks i + 3
  }
  return true; // the header goes past what was read
}

/**
 * The photo as a JPEG of at most `max` px on its long edge, upright, without EXIF (so without GPS).
 * Returns the file unchanged when the browser can't decode it (HEIC outside Safari) or re-encoding doesn't help.
 */
export async function downscalePhoto(file: File, max = PHOTO_MAX_EDGE, quality = PHOTO_JPEG_QUALITY): Promise<File> {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return file;
  let decoded: Decoded | undefined;
  const canvas = document.createElement("canvas");
  try {
    decoded = await decode(file, max);
    const size = fitWithin(decoded.bitmap.width, decoded.bitmap.height, max);
    canvas.width = size.width;
    canvas.height = size.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.fillStyle = "#fff"; // JPEG has no transparency: a PNG's clear pixels would turn black
    ctx.fillRect(0, 0, size.width, size.height);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(decoded.bitmap, 0, 0, size.width, size.height);
    decoded.bitmap.close(); // free the decoded pixels before encoding: a 48 MP photo is ~190 MB of them
    const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/jpeg", quality));
    if (!blob || blob.type !== "image/jpeg") return file;
    const metadata = file.type !== "image/jpeg" || jpegHasMetadata(new Uint8Array(await file.slice(0, 128 * 1024).arrayBuffer()));
    if (keepOriginal({ type: file.type, size: file.size, width: decoded.width, height: decoded.height, metadata }, blob.size, max)) return file;
    return new File([blob], (file.name.replace(/\.[^./]*$/, "") || "photo") + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
  } catch {
    return file;
  } finally {
    decoded?.bitmap.close();
    // Mobile Safari caps total canvas memory and frees it late; a zero-size canvas gives it back now.
    canvas.width = 0;
    canvas.height = 0;
  }
}

type Decoded = { bitmap: ImageBitmap; width: number; height: number };

/** Decode upright, and already small when the browser can: asking for the target size skips holding every pixel of a big photo. */
async function decode(file: File, max: number): Promise<Decoded> {
  const size = await naturalSize(file).catch(() => undefined);
  if (size) {
    const target = fitWithin(size.width, size.height, max);
    if (target.width < size.width) {
      try {
        const small = await upright(file, { resizeWidth: target.width, resizeHeight: target.height, resizeQuality: "high" });
        // A browser that rotates after resizing hands back the sides swapped (and stretched): decode in full instead.
        if (small.width === target.width && small.height === target.height) return { bitmap: small, ...size };
        small.close();
      } catch {
        // Resize options unsupported: decode in full below.
      }
    }
  }
  const bitmap = await upright(file, {});
  return { bitmap, width: bitmap.width, height: bitmap.height };
}

/** Safari before 16 throws on `imageOrientation: "from-image"`; it already turns blobs upright without it. */
async function upright(file: File, options: ImageBitmapOptions) {
  try {
    return await createImageBitmap(file, { ...options, imageOrientation: "from-image" });
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    return createImageBitmap(file, options);
  }
}

/** The photo's upright size from its header, without drawing it. */
function naturalSize(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      URL.revokeObjectURL(url);
      const size = { width: img.naturalWidth, height: img.naturalHeight };
      img.src = ""; // let the browser drop the encoded photo now, not at the next GC
      if (size.width && size.height) resolve(size);
      else reject(new Error("no size"));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("can't decode"));
    };
    img.src = url;
  });
}

type Pending = { n: number; file: File; failed: boolean; preview?: string | undefined };

/** A photo the user removed that the server may still hold: its File until its stored ID is known, then only the ID. */
export type Discarded = { file?: File | undefined; id?: string };

const transient = (err: unknown) =>
  !(err instanceof SurfaceActionError) || err.retryable || ["network", "in_progress", "internal"].includes(err.code ?? "");

/**
 * Clear a removed photo from the server, so it stops counting toward `maxFiles`. Resolves true once the server holds nothing of it.
 * - Without an ID (its upload's answer never came): the same File again carries the same key, so the server returns the
 *   copy it stored, or stores it now. The ID is then kept on `item`: the File's key is gone after that success,
 *   and sending it again would be a new upload.
 * - With an ID: only the delete, as often as it takes.
 */
export async function discardUpload(item: Discarded, upload: (file: File) => Promise<UiFileRef>, remove: (id: string) => Promise<void>) {
  try {
    if (!item.id) {
      if (!item.file) return true;
      item.id = (await upload(item.file)).id;
      item.file = undefined;
    }
    await remove(item.id);
    return true;
  } catch (err) {
    if (item.id) return err instanceof SurfaceActionError && err.code === "not_found"; // already gone
    // The upload was refused for good (too many, wrong type): nothing is stored under this key.
    return !transient(err);
  }
}

/**
 * Photos for a file slot: take one with the camera or pick from the gallery, see thumbnails, remove one.
 * Each photo is downscaled on the phone (1568 px, JPEG) before it uploads, which also drops its EXIF, location included.
 * It checks type, size and count before uploading (the server checks again), and says why a photo was refused.
 * A photo that didn't get an answer keeps its tile with "Try again": the retry sends the same file and key,
 * so a response lost on the way back never stores it twice. Removing that tile also clears it on the server.
 *
 *   const { upload, removeFile, fileUrl, reportError } = useSurface(orderReturn);
 *   <PhotoPicker slot={orderReturn.files!.photos} photos={photos} onChange={setPhotos}
 *     upload={(f) => upload("photos", f)} remove={removeFile} fileUrl={fileUrl} report={reportError} locale={locale} />
 *
 * Report the photos with the step's event (`emit("photos_added", { photos: photos.map((p) => p.id) })`):
 * uploading alone records nothing for the agent.
 */
export function PhotoPicker({
  slot,
  photos,
  onChange,
  upload,
  remove,
  fileUrl,
  report,
  locale,
  labels,
}: {
  slot: FileSlot;
  photos: { id: string; name: string }[];
  onChange: (photos: { id: string; name: string }[]) => void;
  upload: (file: File) => Promise<UiFileRef>;
  remove: (id: string) => Promise<void>;
  fileUrl: (id: string) => string;
  /** `reportError` from `useSurface()`: tells the agent about uploads the server never saw (it records the rest itself). */
  report?: (err: unknown, context?: string) => void;
  locale?: string;
  labels?: Partial<PhotoPickerLabels>;
}) {
  const t: PhotoPickerLabels = { ...photoPickerLabels(locale), ...labels };
  const max = slot.maxFiles ?? 1;
  const [pending, setPendingState] = useState<Pending[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  // Uploads finish after later renders: read the current photos and tiles, not the ones this closure saw.
  const current = useRef(photos);
  current.current = photos;
  const tiles = useRef(pending);
  const seq = useRef(0);
  // Removed photos the server may still hold: cleared in the background, and always before the next upload.
  const abandoned = useRef<Discarded[]>([]);
  const settling = useRef<Promise<void>>(Promise.resolve());
  const later = useRef<{ timer?: ReturnType<typeof setTimeout>; tries: number }>({ tries: 0 });
  const setPending = (next: (p: Pending[]) => Pending[]) => {
    const before = tiles.current;
    tiles.current = next(before);
    for (const x of before) if (x.preview && !tiles.current.some((y) => y.preview === x.preview)) URL.revokeObjectURL(x.preview);
    setPendingState(tiles.current);
  };
  useEffect(
    () => () => {
      tiles.current.forEach((x) => x.preview && URL.revokeObjectURL(x.preview));
      clearTimeout(later.current.timer);
    },
    [],
  );

  /** One pass at a time; what's left is tried again with backoff (2 s, 4 s … 30 s) and before every upload. */
  function settle() {
    settling.current = settling.current.then(async () => {
      clearTimeout(later.current.timer);
      for (const item of [...abandoned.current]) {
        if (await discardUpload(item, upload, remove)) abandoned.current = abandoned.current.filter((x) => x !== item);
      }
      if (!abandoned.current.length) return void (later.current.tries = 0);
      const wait = Math.min(30_000, 2000 * 2 ** later.current.tries++);
      later.current.timer = setTimeout(() => void settle(), wait);
    });
    return settling.current;
  }

  async function add(files: FileList | null) {
    if (!files?.length) return;
    setProblem(null);
    await settle();
    for (const file of Array.from(files)) {
      if (current.current.length + tiles.current.length >= max) return setProblem(t.too_many_files);
      if (!acceptsType(slot, file.type)) {
        setProblem(t.file_type_not_allowed);
        continue;
      }
      const n = ++seq.current;
      setPending((p) => [...p, { n, file, failed: false }]);
      const ready = shouldDownscale(slot, file.type) ? await downscalePhoto(file) : file;
      // Checked after downscaling: a 12 MB camera photo becomes a few hundred KB.
      if (ready.size > slot.maxBytes) {
        setPending((p) => p.filter((x) => x.n !== n));
        setProblem(t.file_too_large);
        continue;
      }
      await send(n, ready);
    }
  }

  /** Upload one tile's file. The same File again means the same retry key (`upload()` keeps it per File). */
  async function send(n: number, file: File) {
    setPending((p) => p.map((x) => (x.n === n ? { ...x, file, failed: false } : x)));
    try {
      const ref = await upload(file);
      setPending((p) => p.filter((x) => x.n !== n));
      current.current = [...current.current, { id: ref.id, name: ref.name }];
      onChange(current.current);
    } catch (err) {
      const e = err instanceof SurfaceActionError ? err : undefined;
      if (!e || e.retryable || e.code === "network" || e.code === "in_progress" || e.code === "internal") {
        // Keep the tile, with a preview so several failed ones can be told apart: "Try again" resends the same file and key.
        setPending((p) => p.map((x) => (x.n === n ? { ...x, file, failed: true, preview: x.preview ?? previewUrl(file) } : x)));
        const offline = !e || e.code === "network";
        setProblem(offline ? t.failed : t.failedServer);
        // The server records what it refused or failed at; a request that never reached it, only we know about.
        if (offline) report?.(err, "uploading a photo");
        return;
      }
      setPending((p) => p.filter((x) => x.n !== n));
      const known = e.reason && e.reason in LABELS.en ? (t[e.reason as keyof PhotoPickerLabels] as string) : undefined;
      setProblem(known ?? t.failedServer);
    }
  }

  function retry(item: Pending) {
    // A second tap (or two taps in one frame) finds the tile already uploading.
    if (!tiles.current.some((x) => x.n === item.n && x.failed)) return;
    // Another failed tile's message still applies until it's retried too.
    if (!tiles.current.some((x) => x.failed && x.n !== item.n)) setProblem(null);
    void send(item.n, item.file);
  }

  function discard(item: Pending) {
    if (!tiles.current.some((x) => x.n === item.n && x.failed)) return;
    setPending((p) => p.filter((x) => x.n !== item.n));
    if (!tiles.current.some((x) => x.failed)) setProblem(null);
    abandoned.current = [...abandoned.current, { file: item.file }];
    void settle();
  }

  function drop(id: string) {
    current.current = current.current.filter((p) => p.id !== id);
    onChange(current.current);
    // A lost DELETE would leave it counting toward the limit: it's retried like a discarded upload.
    abandoned.current = [...abandoned.current, { id }];
    void settle();
  }

  const full = photos.length + pending.length >= max;
  const pick = "flex h-11 cursor-pointer items-center justify-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted";
  const accept = slot.accept.join(",");
  const close = "absolute right-0.5 top-0.5 grid size-11 place-items-center rounded-full text-sm";
  const closeDot = "grid size-8 place-items-center rounded-full bg-background/90 shadow";
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-3 gap-2">
        {photos.map((p, i) => (
          <figure key={p.id} className="relative aspect-square overflow-hidden rounded-md border border-border bg-muted">
            {/* A background, not <img>: Next.js's lint flags <img>, and next/image can't load these private files. */}
            <div role="img" aria-label={p.name} className="size-full bg-cover bg-center" style={{ backgroundImage: `url("${fileUrl(p.id)}")` }} />
            <button type="button" onClick={() => drop(p.id)} aria-label={t.removePhoto(i + 1)} className={close}>
              <span className={closeDot}>✕</span>
            </button>
          </figure>
        ))}
        {pending.map((item, i) =>
          item.failed ? (
            <div
              key={`up-${item.n}`}
              role="group"
              aria-label={t.notSentPhoto(photos.length + i + 1)}
              className="relative flex aspect-square flex-col justify-end overflow-hidden rounded-md border-2 border-destructive bg-muted bg-cover bg-center p-1"
              style={item.preview ? { backgroundImage: `url("${item.preview}")` } : undefined}
            >
              <button
                type="button"
                onClick={() => discard(item)}
                aria-label={t.removePhoto(photos.length + i + 1)}
                className={close}
              >
                <span className={closeDot}>✕</span>
              </button>
              <button
                type="button"
                onClick={() => retry(item)}
                aria-label={t.retryPhoto(photos.length + i + 1)}
                className="flex h-11 w-full flex-col items-center justify-center rounded-md bg-background/95 text-xs font-medium leading-tight shadow"
              >
                <span className="text-destructive">{t.notSent}</span>
                <span>{t.retry}</span>
              </button>
            </div>
          ) : (
            <div key={`up-${item.n}`} className="grid aspect-square animate-pulse place-items-center rounded-md bg-muted text-xs text-muted-foreground">
              {t.uploading}
            </div>
          ),
        )}
      </div>
      {!full && (
        <div className="grid grid-cols-2 gap-2">
          {/* capture opens the camera on phones; the second input picks existing photos. */}
          <label className={pick}>
            {t.camera}
            <input type="file" accept={accept} capture="environment" className="sr-only" onChange={(e) => void add(e.target.files).finally(() => (e.target.value = ""))} />
          </label>
          <label className={pick}>
            {t.gallery}
            <input type="file" accept={accept} multiple={max > 1} className="sr-only" onChange={(e) => void add(e.target.files).finally(() => (e.target.value = ""))} />
          </label>
        </div>
      )}
      <p className="text-xs text-muted-foreground">{t.count(photos.length, max)}</p>
      {problem && (
        <p role="alert" className="text-sm text-destructive">
          {problem}
        </p>
      )}
    </div>
  );
}

/** A local preview of a photo that didn't upload; undefined where object URLs aren't available. */
function previewUrl(file: File) {
  return typeof URL.createObjectURL === "function" && file.type.startsWith("image/") ? URL.createObjectURL(file) : undefined;
}
