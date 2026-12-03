import * as svc from "./admin.service.js";

const wrap = (fn) => async (req, res, next) => {
  try {
    return await fn(req, res);
  } catch (err) {
    return next(err);
  }
};

export const overview = wrap(async (req, res) =>
  res.json({ success: true, data: await svc.getOverview() })
);

export const users = wrap(async (req, res) =>
  res.json({ success: true, data: await svc.listUsers({ q: req.query.q, status: req.query.status }) })
);

export const suspendUser = wrap(async (req, res) => {
  // The reason is shown to the person in the suspension email, so it's
  // required rather than optional.
  const reason = (req.body?.reason ?? "").toString().trim();
  if (!reason) {
    return res.status(400).json({
      success: false,
      message: "A reason is required to suspend an account.",
      field: "reason",
    });
  }
  const r = await svc.setUserStatus(req.params.id, "suspended", {
    reason,
    actorId: req.user?.id,
  });
  return r ? res.json({ success: true, data: r }) : res.status(404).json({ success: false, message: "User not found" });
});

export const activateUser = wrap(async (req, res) => {
  const r = await svc.setUserStatus(req.params.id, "active", { actorId: req.user?.id });
  return r ? res.json({ success: true, data: r }) : res.status(404).json({ success: false, message: "User not found" });
});

export const farms = wrap(async (req, res) =>
  res.json({ success: true, data: await svc.listFarms({ q: req.query.q, status: req.query.status }) })
);

export const farm = wrap(async (req, res) => {
  const f = await svc.getFarm(req.params.id);
  return f ? res.json({ success: true, data: f }) : res.status(404).json({ success: false, message: "Farm not found" });
});

export const farmProducts = wrap(async (req, res) =>
  res.json({ success: true, data: await svc.farmProducts(req.params.id) })
);

export const suspendFarm = wrap(async (req, res) => {
  // The reason is shown to the person in the suspension email, so it's
  // required rather than optional.
  const reason = (req.body?.reason ?? "").toString().trim();
  if (!reason) {
    return res.status(400).json({
      success: false,
      message: "A reason is required to suspend an account.",
      field: "reason",
    });
  }
  const r = await svc.setFarmStatus(req.params.id, "suspended", {
    reason,
    actorId: req.user?.id,
  });
  return r ? res.json({ success: true, data: r }) : res.status(404).json({ success: false, message: "Farm not found" });
});

export const activateFarm = wrap(async (req, res) => {
  const r = await svc.setFarmStatus(req.params.id, "active", { actorId: req.user?.id });
  return r ? res.json({ success: true, data: r }) : res.status(404).json({ success: false, message: "Farm not found" });
});

export const orders = wrap(async (req, res) =>
  res.json({
    success: true,
    data: await svc.listAllOrders({ q: req.query.q, status: req.query.status }),
  })
);

export const products = wrap(async (req, res) =>
  res.json({ success: true, data: await svc.listAllProducts({ q: req.query.q, farm_id: req.query.farm_id }) })
);

export const transactions = wrap(async (req, res) =>
  res.json({ success: true, data: await svc.listTransactions({ q: req.query.q, status: req.query.status }) })
);
