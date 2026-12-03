import { Router } from "express";
import { authRequired } from "../../middlewares/auth.js";
import { list, count, readAll, readOne, stream } from "./notifications.controller.js";

const router = Router();

// Derived feed of order-status and payment events for the caller.
router.get("/", authRequired(), list);
router.get("/unread-count", authRequired(), count);
router.patch("/read-all", authRequired(), readAll);

// Dismiss one notification. The id is the feed's composite id, which can
// contain a colon, so it is matched greedily.
router.patch("/:id/read", authRequired(), readOne);

// Live feed (SSE). Kept last so it never shadows the paths above.
router.get("/stream", authRequired(), stream);

export default router;
