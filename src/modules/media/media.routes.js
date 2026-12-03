import { Router } from "express";
import multer from "multer";

import { authRequired, sellerOnly } from "../../middlewares/auth.js";
import { MAX_VIDEO_BYTES } from "../../lib/storage/media-kind.js";
import { uploadHandler, deleteHandler } from "./media.controller.js";

// Buffer in memory then hand off to the storage driver — keeps the driver
// interface identical for local disk and S3 (neither needs a temp file).
const upload = multer({
  storage: multer.memoryStorage(),
  // Outer ceiling only; per-kind limits are enforced in the controller so we
  // can return a specific message per file instead of a blanket 413.
  limits: { fileSize: MAX_VIDEO_BYTES, files: 12 },
});

const router = Router();

/**
 * @swagger
 * /media/upload:
 *   post:
 *     summary: Upload product images/video (multipart, field `files`)
 *     tags: [Media]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Uploaded media descriptors }
 *       422: { description: All files rejected (type/size) }
 */
router.post("/upload", authRequired(), sellerOnly(), upload.array("files", 12), uploadHandler);

/**
 * @swagger
 * /media/{key}:
 *   delete:
 *     summary: Delete an uploaded file not yet attached to a product
 *     tags: [Media]
 *     security: [{ bearerAuth: [] }]
 */
router.delete("/:key", authRequired(), sellerOnly(), deleteHandler);

// Multer surfaces its own errors (e.g. LIMIT_FILE_SIZE) — translate to 413.
router.use((err, _req, res, next) => {
  if (err?.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({
      success: false,
      message: `File too large. Videos must be under ${Math.round(MAX_VIDEO_BYTES / 1024 / 1024)}MB.`,
    });
  }
  if (err?.code === "LIMIT_FILE_COUNT") {
    return res.status(413).json({ success: false, message: "Too many files — 12 max per upload." });
  }
  return next(err);
});

export default router;
