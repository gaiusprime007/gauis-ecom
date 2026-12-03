/** Shared MIME rules so every driver + the upload validator agree. */

export const IMAGE_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
  "image/heif",
  "image/gif",
];

export const VIDEO_MIMES = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
  "video/3gpp",
  "video/x-matroska",
];

export const ALLOWED_MIMES = [...IMAGE_MIMES, ...VIDEO_MIMES];

/** 'image' | 'video' — matches the product_media.kind check constraint. */
export function kindFromMime(mimeType) {
  const m = (mimeType || "").toLowerCase();
  if (VIDEO_MIMES.includes(m)) return "video";
  if (IMAGE_MIMES.includes(m)) return "image";
  return "image";
}

/** Per-kind byte ceilings. Videos are capped so uploads stay reliable on mobile data. */
export const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_MB ?? 10) * 1024 * 1024;
export const MAX_VIDEO_BYTES = Number(process.env.MAX_VIDEO_MB ?? 50) * 1024 * 1024;

export function maxBytesFor(mimeType) {
  return kindFromMime(mimeType) === "video" ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
}
