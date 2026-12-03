import { listForUser, unreadCount, markAllRead, markRead } from "./notifications.service.js";
import { bus } from "./notifications.events.js";

export async function list(req, res, next) {
  try {
    const limit = Math.min(Number(req.query.limit) || 50, 100);
    const data = await listForUser(req.user.id, {
      role: req.user.role,
      limit,
      // Read items drop out of the panel; pass ?include_read=true for history.
      includeRead: req.query.include_read === "true",
    });
    return res.json({ success: true, ...data });
  } catch (err) {
    return next(err);
  }
}

export async function count(req, res, next) {
  try {
    const n = await unreadCount(req.user.id, req.user.role);
    return res.json({ success: true, unread_count: n });
  } catch (err) {
    return next(err);
  }
}

export async function readOne(req, res, next) {
  try {
    const id = req.params.id;
    if (!id) {
      return res
        .status(400)
        .json({ success: false, message: "A notification id is required." });
    }
    return res.json({
      success: true,
      ...(await markRead(req.user.id, id, req.user.role)),
    });
  } catch (err) {
    return next(err);
  }
}

export async function readAll(req, res, next) {
  try {
    const data = await markAllRead(req.user.id);
    return res.json({ success: true, ...data });
  } catch (err) {
    return next(err);
  }
}

/**
 * Live updates over Server-Sent Events.
 *
 * SSE (not WebSockets) because the traffic is one-way server→client, it rides
 * plain HTTP through any proxy, and the browser/Dart client reconnects on its
 * own. The event carries only a pointer; the app refetches `/notifications`
 * so what it renders still comes from the order and payment records.
 */
export function stream(req, res) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // Without this, nginx buffers the stream and nothing arrives until close.
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();

  const send = (event, data) => {
    res.write(`event: ${event}\n`);
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  send("ready", { ok: true });

  const channel = `user:${req.user.id}`;
  const onEvent = (payload) => send("notification", payload);
  bus.on(channel, onEvent);

  // Comment frames keep idle connections from being reaped by proxies and
  // let the client notice a dead link.
  const beat = setInterval(() => res.write(": ping\n\n"), 25000);

  const close = () => {
    clearInterval(beat);
    bus.off(channel, onEvent);
    res.end();
  };
  req.on("close", close);
  req.on("error", close);
}
