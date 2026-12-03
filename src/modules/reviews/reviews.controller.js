import { createReviewSchema } from "./reviews.validation.js";
import {
  listReviews,
  getSummary,
  upsertReview,
  deleteReview,
  myReview,
} from "./reviews.service.js";

export async function list(req, res, next) {
  try {
    const [reviews, summary] = await Promise.all([
      listReviews(req.params.id),
      getSummary(req.params.id),
    ]);
    return res.json({ success: true, reviews, ...summary });
  } catch (err) {
    return next(err);
  }
}

export async function create(req, res, next) {
  try {
    const data = createReviewSchema.parse(req.body);
    const review = await upsertReview(req.user.id, req.params.id, data);
    return res.status(201).json({ success: true, review });
  } catch (err) {
    return next(err);
  }
}

export async function remove(req, res, next) {
  try {
    const result = await deleteReview(req.user.id, req.params.id);
    if (!result.deleted) {
      return res
        .status(404)
        .json({ success: false, message: "You have not reviewed this product." });
    }
    return res.json({ success: true, ...result });
  } catch (err) {
    return next(err);
  }
}

export async function mine(req, res, next) {
  try {
    const review = await myReview(req.user.id, req.params.id);
    return res.json({ success: true, review });
  } catch (err) {
    return next(err);
  }
}
