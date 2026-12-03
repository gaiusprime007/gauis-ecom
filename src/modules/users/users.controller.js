import { updateProfileSchema } from "./users.validation.js";
import { updateProfile } from "./users.service.js";

export async function getMe(req, res) {
  return res.json({ success: true, user: req.user });
}

export async function patchMe(req, res, next) {
  try {
    const data = updateProfileSchema.parse(req.body);
    const user = await updateProfile(req.user.id, data);
    return res.json({ success: true, user });
  } catch (err) {
    return next(err);
  }
}
