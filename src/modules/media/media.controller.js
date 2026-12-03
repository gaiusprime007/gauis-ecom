import { storage } from "../../lib/storage/index.js";
import { ALLOWED_MIMES, maxBytesFor, kindFromMime } from "../../lib/storage/media-kind.js";

/**
 * POST /media/upload — multipart, field name `files` (repeatable).
 *
 * Accepts a mix of images and video in one request (that's how the product
 * form uploads a whole gallery at once). Each file is validated individually
 * so one oversized clip doesn't reject the entire batch silently — the
 * response reports exactly which files were rejected and why.
 */
export async function uploadHandler(req, res, next) {
  try {
    const files = req.files || [];
    if (!files.length) {
      return res.status(400).json({ success: false, message: "No files received." });
    }

    const uploaded = [];
    const rejected = [];

    for (const f of files) {
      if (!ALLOWED_MIMES.includes(f.mimetype)) {
        rejected.push({ name: f.originalname, reason: `Unsupported file type (${f.mimetype}).` });
        continue;
      }
      const limit = maxBytesFor(f.mimetype);
      if (f.size > limit) {
        rejected.push({
          name: f.originalname,
          reason: `Too large — ${kindFromMime(f.mimetype)} files must be under ${Math.round(limit / 1024 / 1024)}MB.`,
        });
        continue;
      }

      const saved = await storage.save({
        buffer: f.buffer,
        originalName: f.originalname,
        mimeType: f.mimetype,
      });
      uploaded.push({
        key: saved.key,
        url: saved.url,
        kind: saved.kind,
        mime_type: f.mimetype,
        size: f.size,
      });
    }

    if (!uploaded.length) {
      return res.status(422).json({
        success: false,
        message: rejected[0]?.reason || "No valid files in upload.",
        rejected,
      });
    }

    return res.status(201).json({ success: true, media: uploaded, rejected });
  } catch (err) {
    return next(err);
  }
}

/** DELETE /media/:key — detach a file that was uploaded but never saved to a product. */
export async function deleteHandler(req, res, next) {
  try {
    await storage.remove(req.params.key);
    return res.json({ success: true });
  } catch (err) {
    return next(err);
  }
}
