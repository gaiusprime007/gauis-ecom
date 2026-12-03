/**
 * Local-disk storage driver — writes into `uploads/` and serves the files
 * back through the static mount in app.js.
 *
 * ⚠️ Ephemeral on most PaaS hosts (Render, Heroku, Fly): the container's
 * filesystem is wiped on every deploy/restart, so anything uploaded here is
 * lost. Fine for local development; switch STORAGE_DRIVER=s3 before going
 * live so uploads survive.
 */
import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";

import { kindFromMime } from "./media-kind.js";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../uploads"
);

/**
 * Where uploads are reachable.
 *
 * Returns a **relative** path by default (`/uploads/<key>`), which is what
 * gets stored. An absolute URL baked in at upload time hard-codes whatever
 * host the server happened to have — every one of these files was saved as
 * `http://localhost:4000/...`, which a phone resolves to *itself*, so the
 * images never loaded on a device. A relative path is resolved by each client
 * against the API base URL it is already talking to, and survives the Mac's
 * LAN address changing.
 *
 * Set PUBLIC_BASE_URL when files must be absolute (e.g. a CDN in front).
 */
function baseUrl() {
  const base = process.env.PUBLIC_BASE_URL;
  return base ? `${base.replace(/\/$/, "")}/uploads` : "/uploads";
}

function safeExtension(originalName) {
  const ext = path.extname(originalName || "").toLowerCase();
  // Only allow a conservative, known-safe set — never trust the client's name.
  return /^\.[a-z0-9]{1,5}$/.test(ext) ? ext : "";
}

async function save({ buffer, originalName, mimeType }) {
  await fs.mkdir(ROOT, { recursive: true });
  const key = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${safeExtension(originalName)}`;
  await fs.writeFile(path.join(ROOT, key), buffer);
  return { key, url: publicUrl(key), kind: kindFromMime(mimeType) };
}

async function remove(key) {
  if (!key) return;
  // Guard against path traversal — a key is always a bare filename.
  const safe = path.basename(key);
  await fs.unlink(path.join(ROOT, safe)).catch(() => {});
}

function publicUrl(key) {
  return `${baseUrl()}/${key}`;
}

export default { save, remove, publicUrl, root: ROOT };
