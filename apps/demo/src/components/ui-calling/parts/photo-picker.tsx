import { useRef, useState } from "react";
import { acceptsType, type FileSlot, type UiFileRef } from "@ui-calling/core";
import { SurfaceActionError } from "@ui-calling/react";

const LABELS = {
  en: {
    camera: "Take a photo",
    gallery: "Choose from gallery",
    remove: "Remove",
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
  },
  es: {
    camera: "Hacer una foto",
    gallery: "Elegir de la galería",
    remove: "Quitar",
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

/** Re-encode this file before uploading? Still images only (a GIF would lose its animation), and only when the slot takes JPEG. */
export function shouldDownscale(slot: FileSlot, type: string) {
  return type.startsWith("image/") && type !== "image/gif" && type !== "image/svg+xml" && acceptsType(slot, "image/jpeg");
}

/**
 * Send the original instead of the re-encoded JPEG? Only when the original is already a type models read,
 * no larger than `max`, and smaller: a HEIC or a 4000 px photo is always replaced.
 */
export function keepOriginal(original: { type: string; size: number; width: number; height: number }, jpegSize: number, max = PHOTO_MAX_EDGE) {
  const readable = ["image/jpeg", "image/png", "image/webp"].includes(original.type);
  return readable && Math.max(original.width, original.height) <= max && original.size <= jpegSize;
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
    if (keepOriginal({ type: file.type, size: file.size, width: decoded.width, height: decoded.height }, blob.size, max)) return file;
    return new File([blob], file.name.replace(/\.[^./]*$/, "") + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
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
        const small = await createImageBitmap(file, {
          imageOrientation: "from-image",
          resizeWidth: target.width,
          resizeHeight: target.height,
          resizeQuality: "high",
        });
        // A browser that rotates after resizing hands back the sides swapped (and stretched): decode in full instead.
        if (small.width === target.width && small.height === target.height) return { bitmap: small, ...size };
        small.close();
      } catch {
        // Resize options unsupported: decode in full below.
      }
    }
  }
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  return { bitmap, width: bitmap.width, height: bitmap.height };
}

/** The photo's upright size from its header, without drawing it. */
function naturalSize(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      URL.revokeObjectURL(url);
      if (img.naturalWidth && img.naturalHeight) resolve({ width: img.naturalWidth, height: img.naturalHeight });
      else reject(new Error("no size"));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("can't decode"));
    };
    img.src = url;
  });
}

type Pending = { n: number; file: File; failed: boolean };

/**
 * Photos for a file slot: take one with the camera or pick from the gallery, see thumbnails, remove one.
 * Each photo is downscaled on the phone (1568 px, JPEG) before it uploads, which also drops its location.
 * It checks type, size and count before uploading (the server checks again), and says why a photo was refused.
 * A photo that didn't reach the server keeps its tile with "Try again": the retry sends the same file and key,
 * so a response lost on the way back never stores it twice.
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
  const setPending = (next: (p: Pending[]) => Pending[]) => {
    tiles.current = next(tiles.current);
    setPendingState(tiles.current);
  };

  async function add(files: FileList | null) {
    if (!files?.length) return;
    setProblem(null);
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
    setPending((p) => p.map((x) => (x.n === n ? { n, file, failed: false } : x)));
    try {
      const ref = await upload(file);
      setPending((p) => p.filter((x) => x.n !== n));
      current.current = [...current.current, { id: ref.id, name: ref.name }];
      onChange(current.current);
    } catch (err) {
      const e = err instanceof SurfaceActionError ? err : undefined;
      if (!e || e.retryable || e.code === "network" || e.code === "in_progress" || e.code === "internal") {
        // Keep the tile: "Try again" resends the same file with the same key.
        setPending((p) => p.map((x) => (x.n === n ? { n, file, failed: true } : x)));
        setProblem(t.failed);
        // The server records what it refused or failed at; a request that never reached it, only we know about.
        if (!e || e.code === "network") report?.(err, "uploading a photo");
        return;
      }
      setPending((p) => p.filter((x) => x.n !== n));
      const known = e.reason && e.reason in LABELS.en ? (t[e.reason as keyof PhotoPickerLabels] as string) : undefined;
      setProblem(known ?? t.failed);
    }
  }

  function retry(item: Pending) {
    setProblem(null);
    void send(item.n, item.file);
  }

  function drop(id: string) {
    current.current = current.current.filter((p) => p.id !== id);
    onChange(current.current);
    void remove(id).catch(() => {});
  }

  const full = photos.length + pending.length >= max;
  const pick = "flex h-11 cursor-pointer items-center justify-center rounded-md border border-border bg-card px-3 text-sm font-medium hover:bg-muted";
  const accept = slot.accept.join(",");
  const close = "absolute right-1 top-1 grid size-8 place-items-center rounded-full bg-background/90 text-sm shadow";
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-3 gap-2">
        {photos.map((p) => (
          <figure key={p.id} className="relative aspect-square overflow-hidden rounded-md border border-border bg-muted">
            {/* A background, not <img>: Next.js's lint flags <img>, and next/image can't load these private files. */}
            <div role="img" aria-label={p.name} className="size-full bg-cover bg-center" style={{ backgroundImage: `url("${fileUrl(p.id)}")` }} />
            <button type="button" onClick={() => drop(p.id)} aria-label={`${t.remove}: ${p.name}`} className={close}>
              ✕
            </button>
          </figure>
        ))}
        {pending.map((item) =>
          item.failed ? (
            <div key={`up-${item.n}`} className="relative flex aspect-square flex-col items-center justify-center gap-2 rounded-md border border-destructive/50 bg-muted p-2">
              <span className="text-xs text-destructive">{t.notSent}</span>
              <button type="button" onClick={() => retry(item)} className="h-9 rounded-md border border-border bg-card px-3 text-xs font-medium">
                {t.retry}
              </button>
              <button
                type="button"
                onClick={() => setPending((p) => p.filter((x) => x.n !== item.n))}
                aria-label={`${t.remove}: ${item.file.name}`}
                className={close}
              >
                ✕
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
