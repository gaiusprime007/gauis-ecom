import { Router } from "express";
import multer from "multer";
import { z } from "zod";

import { authRequired, platformAdminOnly } from "../../middlewares/auth.js";
import { storage } from "../../lib/storage/index.js";
import { IMAGE_MIMES } from "../../lib/storage/media-kind.js";
import {
  reportableFarms,
  ordersWithFarm,
  createReport,
  myReports,
  listReports,
  updateReportStatus,
} from "./reports.service.js";

/**
 * Proof of transaction is whatever the customer has: a photo of a receipt, a
 * screenshot — or the PDF receipt this app itself generates, which is the
 * most likely thing of all. Product media rules (ALLOWED_MIMES) are about
 * images and video for a catalogue and don't apply here.
 */
const EVIDENCE_MIMES = [...IMAGE_MIMES, "application/pdf"];
const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_EVIDENCE_BYTES, files: 1 },
});

const createSchema = z.object({
  seller_id: z.string().uuid(),
  order_id: z.string().uuid().optional().nullable(),
  reason: z.string().min(3).max(120),
  details: z.string().max(2000).optional().nullable(),
});

const router = Router();

/**
 * @swagger
 * /reports/farms:
 *   get:
 *     summary: Farms the signed-in customer has ordered from (the report picker)
 *     tags: [Reports]
 *     security: [{ bearerAuth: [] }]
 */
router.get("/farms", authRequired(), async (req, res, next) => {
  try {
    res.json({ success: true, data: await reportableFarms(req.user.id) });
  } catch (err) {
    next(err);
  }
});

/** The reporter's orders with one farm, to cite as proof. */
router.get("/farms/:sellerId/orders", authRequired(), async (req, res, next) => {
  try {
    res.json({
      success: true,
      data: await ordersWithFarm(req.user.id, req.params.sellerId),
    });
  } catch (err) {
    next(err);
  }
});

router.get("/mine", authRequired(), async (req, res, next) => {
  try {
    res.json({ success: true, data: await myReports(req.user.id) });
  } catch (err) {
    next(err);
  }
});

/**
 * @swagger
 * /reports:
 *   post:
 *     summary: Report a farm (multipart, optional `evidence` file)
 *     tags: [Reports]
 *     security: [{ bearerAuth: [] }]
 */
router.post(
  "/",
  authRequired(),
  upload.single("evidence"),
  async (req, res, next) => {
    try {
      const body = createSchema.parse({
        ...req.body,
        // Multipart sends everything as strings, and an empty field is not a
        // value — it's the absence of one.
        order_id: req.body.order_id || null,
        details: req.body.details || null,
      });

      let evidenceUrl = null;
      if (req.file) {
        if (!EVIDENCE_MIMES.includes(req.file.mimetype)) {
          return res.status(415).json({
            success: false,
            message:
              "Attach an image or a PDF receipt " +
              `(got ${req.file.mimetype}).`,
          });
        }
        if (req.file.size > MAX_EVIDENCE_BYTES) {
          return res
            .status(413)
            .json({ success: false, message: "That file is too large." });
        }
        const saved = await storage.save({
          buffer: req.file.buffer,
          originalName: req.file.originalname,
          mimeType: req.file.mimetype,
        });
        evidenceUrl = saved.url;
      }

      const report = await createReport(req.user.id, {
        ...body,
        evidence_url: evidenceUrl,
      });
      res.status(201).json({
        success: true,
        message: "Report received. Our team will look into it.",
        data: report,
      });
    } catch (err) {
      next(err);
    }
  }
);

// ── Super-admin ──────────────────────────────────────────────────────────
router.get("/", authRequired(), platformAdminOnly(), async (req, res, next) => {
  try {
    res.json({
      success: true,
      data: await listReports({ status: req.query.status }),
    });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id", authRequired(), platformAdminOnly(), async (req, res, next) => {
  try {
    const { status, admin_note } = req.body ?? {};
    const updated = await updateReportStatus(req.params.id, status, admin_note);
    if (!updated) {
      return res
        .status(404)
        .json({ success: false, message: "Report not found" });
    }
    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
});

export default router;
