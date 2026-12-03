/**
 * Pluggable media storage.
 *
 * The rest of the app only ever talks to this module — it never touches the
 * filesystem or an SDK directly. Swapping local disk for S3 is therefore a
 * one-line env change (`STORAGE_DRIVER=s3`) plus filling in the S3 creds, with
 * no changes to routes, controllers or the database.
 *
 * Every driver implements the same contract:
 *
 *   save({ buffer, originalName, mimeType }) -> { key, url, kind }
 *   remove(key)                              -> void
 *   publicUrl(key)                           -> string
 */
import localDriver from "./local.driver.js";
import s3Driver from "./s3.driver.js";

const drivers = { local: localDriver, s3: s3Driver };

const name = (process.env.STORAGE_DRIVER || "local").toLowerCase();
const driver = drivers[name];

if (!driver) {
  throw new Error(
    `Unknown STORAGE_DRIVER "${name}". Valid options: ${Object.keys(drivers).join(", ")}`
  );
}

export const storage = driver;
export const storageDriverName = name;
