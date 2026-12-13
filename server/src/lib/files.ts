import fs from "node:fs";
import path from "node:path";
import type { Response } from "express";
import { UPLOAD_DIR } from "../config.js";
import type { PublicFile, StoredFile } from "../types.js";

const INLINE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  weba: "audio/webm",
  pdf: "application/pdf",
  txt: "text/plain; charset=utf-8",
};

const EXTENSION_TYPES: Record<string, string> = {
  ...INLINE_TYPES,
  svg: "image/svg+xml",
  svgz: "image/svg+xml",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  xhtml: "application/xhtml+xml",
  xml: "application/xml",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  ogv: "video/ogg",
};

const SAFE_INLINE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "application/pdf",
  "text/plain",
]);

function isAllowedInlineMime(rawMime: string): boolean {
  const normalized = rawMime.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!normalized || normalized === "application/octet-stream") return true;
  if (SAFE_INLINE_MIMES.has(normalized)) return true;
  if (normalized.startsWith("audio/")) return true;
  return false;
}

export function extensionOf(fileName: string): string {
  return path.extname(fileName).toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 12);
}

export function normalizeFileName(input: string): string {
  let name = input;
  // multer/busboy can expose UTF-8 names as latin1.
  const decoded = Buffer.from(input, "latin1").toString("utf8");
  if (!decoded.includes("\uFFFD")) name = decoded;
  name = path.posix
    .basename(name.replace(/\\/g, "/"))
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .trim();
  if (!name) name = "file";
  return name.slice(0, 255);
}

export function storedFilePath(storedName: string): string {
  const resolved = path.resolve(UPLOAD_DIR, storedName);
  if (!resolved.startsWith(`${UPLOAD_DIR}${path.sep}`)) {
    throw new Error("Invalid stored file path.");
  }
  return resolved;
}

export function removeStoredFile(file: StoredFile): void {
  try {
    fs.unlinkSync(storedFilePath(file.storedName));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error(`Failed to remove upload ${file.storedName}:`, error);
    }
  }
}

export function isInlineSafe(file: StoredFile): boolean {
  const ext = extensionOf(file.name).slice(1);
  if (!(ext in INLINE_TYPES)) return false;
  return isAllowedInlineMime(file.mime);
}

export function contentTypeFor(file: StoredFile): string {
  const ext = extensionOf(file.name).slice(1);
  if (ext in INLINE_TYPES && !isAllowedInlineMime(file.mime)) {
    return "application/octet-stream";
  }
  return EXTENSION_TYPES[ext] ?? "application/octet-stream";
}

function contentDisposition(file: StoredFile, inline: boolean): string {
  const asciiName = file.name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(file.name);
  const mode = inline ? "inline" : "attachment";
  return `${mode}; filename="${asciiName}"; filename*=UTF-8''${encoded}`;
}

export function sendStoredFile(
  response: Response,
  file: StoredFile,
  options: { download?: boolean } = {},
): void {
  const filePath = storedFilePath(file.storedName);
  if (!fs.existsSync(filePath)) {
    response.status(404).json({ error: "File is no longer available." });
    return;
  }

  const inline = !options.download && isInlineSafe(file);
  response.setHeader("Content-Type", contentTypeFor(file));
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "private, max-age=3600");
  response.setHeader("Content-Disposition", contentDisposition(file, inline));
  if (!inline) {
    response.setHeader("Content-Security-Policy", "sandbox");
  }
  response.sendFile(filePath, (error) => {
    if (error && !response.headersSent) {
      response.status(404).json({ error: "File is no longer available." });
    }
  });
}

export function publicFile(file: StoredFile): PublicFile {
  return {
    ...file,
    url: `/api/files/${file.id}`,
    downloadUrl: `/api/files/${file.id}?download=1`,
  };
}
