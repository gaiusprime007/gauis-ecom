import { z } from "zod";
import * as svc from "./zones.service.js";

const zoneSchema = z.object({
  region: z.string().min(2).max(80),
  city: z.string().max(80).optional().nullable(),
  fee: z.number().nonnegative(),
});

export async function regions(req, res, next) {
  try {
    return res.json({ success: true, data: await svc.listRegions() });
  } catch (err) { return next(err); }
}

export async function list(req, res, next) {
  try {
    return res.json({ success: true, data: await svc.listZones(req.user.id) });
  } catch (err) { return next(err); }
}

export async function create(req, res, next) {
  try {
    const body = zoneSchema.parse(req.body);
    return res.status(201).json({ success: true, data: await svc.upsertZone(req.user.id, body) });
  } catch (err) { return next(err); }
}

export async function remove(req, res, next) {
  try {
    const r = await svc.deleteZone(req.user.id, req.params.id);
    return r.deleted
      ? res.json({ success: true, ...r })
      : res.status(404).json({ success: false, message: "Delivery area not found" });
  } catch (err) { return next(err); }
}
