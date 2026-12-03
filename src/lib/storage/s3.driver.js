/**
 * AWS S3 storage driver.
 *
 * NOT ACTIVE YET — the local driver is in use (STORAGE_DRIVER=local). This
 * file exists so switching to S3 is a config change rather than a refactor:
 * it already implements the same save/remove/publicUrl contract the rest of
 * the app codes against.
 *
 * To switch on:
 *   1. npm install @aws-sdk/client-s3
 *   2. Uncomment the marked block below
 *   3. Set in .env:
 *        STORAGE_DRIVER=s3
 *        AWS_REGION=eu-west-1
 *        AWS_S3_BUCKET=your-bucket
 *        AWS_ACCESS_KEY_ID=...
 *        AWS_SECRET_ACCESS_KEY=...
 *        # optional, if fronting the bucket with CloudFront:
 *        AWS_S3_PUBLIC_BASE_URL=https://cdn.example.com
 *
 * Nothing else in the codebase needs to change.
 */
import crypto from "crypto";
import path from "path";

import { kindFromMime } from "./media-kind.js";

const BUCKET = process.env.AWS_S3_BUCKET;
const REGION = process.env.AWS_REGION;
const PREFIX = process.env.AWS_S3_PREFIX || "products";

function notConfigured() {
  const err = new Error(
    "S3 storage is selected (STORAGE_DRIVER=s3) but not wired up yet. " +
      "Install @aws-sdk/client-s3, uncomment the client block in " +
      "src/lib/storage/s3.driver.js, and set AWS_S3_BUCKET / AWS_REGION / credentials."
  );
  err.status = 501;
  return err;
}

/* ── Uncomment once @aws-sdk/client-s3 is installed ────────────────────────
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";

const client = new S3Client({ region: REGION });

async function save({ buffer, originalName, mimeType }) {
  if (!BUCKET) throw notConfigured();
  const key = `${PREFIX}/${Date.now()}-${crypto.randomBytes(8).toString("hex")}${path.extname(originalName || "")}`;
  await client.send(new PutObjectCommand({
    Bucket: BUCKET,
    Key: key,
    Body: buffer,
    ContentType: mimeType,
    CacheControl: "public, max-age=31536000, immutable",
  }));
  return { key, url: publicUrl(key), kind: kindFromMime(mimeType) };
}

async function remove(key) {
  if (!BUCKET || !key) return;
  await client.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
}
──────────────────────────────────────────────────────────────────────────── */

async function save() {
  throw notConfigured();
}

async function remove() {
  throw notConfigured();
}

function publicUrl(key) {
  const base = process.env.AWS_S3_PUBLIC_BASE_URL;
  if (base) return `${base.replace(/\/$/, "")}/${key}`;
  return `https://${BUCKET}.s3.${REGION}.amazonaws.com/${key}`;
}

export default { save, remove, publicUrl };
