import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RpcInput } from "@getpaseo/plugin";
import type { readFileChunk, readImage, saveUpload, searchFiles, uploadPart } from "../shared/contracts";

const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", ".gradle", "build", "dist", "__pycache__", ".venv"]);
const SEARCH_RESULT_LIMIT = 40;
const SEARCH_VISIT_LIMIT = 30_000;
const SEARCH_TIME_LIMIT_MS = 2_500;

function toLocalPath(value: string): string {
  return value.startsWith("file:") ? fileURLToPath(value) : value;
}

export async function handleReadImage({ path: requested }: RpcInput<typeof readImage>) {
  const filePath = toLocalPath(requested);
  const mimeType = IMAGE_TYPES[path.extname(filePath).toLowerCase()];
  if (!mimeType) throw new Error("이미지 파일만 미리 볼 수 있습니다.");
  const info = await stat(filePath);
  if (info.size > MAX_IMAGE_BYTES) throw new Error("이미지가 너무 커서 미리 볼 수 없습니다.");
  return { mimeType, base64: (await readFile(filePath)).toString("base64") };
}

function uploadsRoot(): string {
  const home = process.env.PASEO_HOME ?? path.join(process.cwd(), "collab-room-data");
  return path.join(home, "collab-room", "uploads");
}

function safeUploadName(fileName: string): string {
  return path.basename(fileName).replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_") || "file";
}

const MAX_UPLOAD_PART_BYTES = 8 * 1024 * 1024;
// Unfinished uploads wait in their own folder under a short name (any original name fits the final
// path), and ones untouched this long are removed when a new upload starts.
const STALE_PART_MS = 6 * 60 * 60 * 1000;

function partialsRoot(): string {
  return path.join(uploadsRoot(), ".partial");
}

async function removeStaleParts(): Promise<void> {
  const root = partialsRoot();
  const names = await readdir(root).catch(() => [] as string[]);
  const cutoff = Date.now() - STALE_PART_MS;
  for (const name of names) {
    if (!name.endsWith(".part")) continue;
    const full = path.join(root, name);
    const info = await stat(full).catch(() => null);
    if (info && info.mtimeMs < cutoff) await rm(full, { force: true }).catch(() => undefined);
  }
}

export async function handleUploadPart({ uploadId, fileName, mimeType, offset, total, base64 }: RpcInput<typeof uploadPart>) {
  const safeName = safeUploadName(fileName);
  const partPath = path.join(partialsRoot(), `${uploadId}.part`);
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length > MAX_UPLOAD_PART_BYTES) throw new Error("업로드 조각이 너무 큽니다.");
  await mkdir(partialsRoot(), { recursive: true });
  if (offset === 0) await removeStaleParts();
  const received = (await stat(partPath).catch(() => null))?.size ?? 0;
  if (offset !== received) throw new Error(`업로드 순서가 맞지 않습니다 (받은 ${received}, 요청 ${offset}). 다시 보내 주세요.`);
  if (received + bytes.length > total) throw new Error("업로드 크기가 처음 알려 준 크기보다 큽니다.");
  if (bytes.length) await appendFile(partPath, bytes);
  else if (!received) await writeFile(partPath, bytes);
  const now = received + bytes.length;
  if (now < total) return { done: false, received: now };
  const directory = path.join(uploadsRoot(), uploadId);
  const finalPath = path.join(directory, safeName);
  await mkdir(directory, { recursive: true });
  await rename(partPath, finalPath);
  return { done: true, received: now, saved: { id: uploadId, fileName: safeName, mimeType, size: now, path: finalPath } };
}

export async function handleSaveUpload({ fileName, mimeType, base64 }: RpcInput<typeof saveUpload>) {
  const id = randomUUID();
  const safeName = safeUploadName(fileName);
  const directory = path.join(uploadsRoot(), id);
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, safeName);
  const bytes = Buffer.from(base64, "base64");
  await writeFile(filePath, bytes);
  return { id, fileName: safeName, mimeType, size: bytes.length, path: filePath };
}

export async function handleSearchFiles({ root, query }: RpcInput<typeof searchFiles>) {
  const needle = query.trim().toLowerCase();
  if (!needle) return { items: [] };
  const deadline = Date.now() + SEARCH_TIME_LIMIT_MS;
  const items: { path: string; relative: string; size: number }[] = [];
  const queue = [root];
  let visited = 0;
  while (queue.length && items.length < SEARCH_RESULT_LIMIT && visited < SEARCH_VISIT_LIMIT && Date.now() < deadline) {
    const directory = queue.shift() as string;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      visited += 1;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name)) queue.push(full);
        continue;
      }
      const relative = path.relative(root, full);
      if (!entry.isFile() || !relative.toLowerCase().includes(needle)) continue;
      const info = await stat(full).catch(() => null);
      if (info) items.push({ path: full, relative, size: info.size });
      if (items.length >= SEARCH_RESULT_LIMIT) break;
    }
  }
  return { items };
}

const MAX_CHUNK_BYTES = 8 * 1024 * 1024;

/** Same host + same path + same size and modified time → same version. The phone keys resumes on it. */
function fileVersion(filePath: string, size: number, mtimeMs: number): string {
  const host = `${os.hostname()}|${process.env.PASEO_HOME ?? ""}`;
  return createHash("sha256").update(`${host}|${path.resolve(filePath)}|${size}|${mtimeMs}`).digest("hex").slice(0, 24);
}

export async function handleReadFileChunk({ path: requested, offset, length, expectVersion }: RpcInput<typeof readFileChunk>) {
  const filePath = toLocalPath(requested);
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error(`파일이 아닙니다: ${filePath}`);
    const version = fileVersion(filePath, info.size, info.mtimeMs);
    if (expectVersion && expectVersion !== version) {
      throw new Error("PC 파일이 바뀌어서 이어받을 수 없습니다. 다시 저장하면 처음부터 받습니다.");
    }
    const size = Math.max(0, Math.min(length, MAX_CHUNK_BYTES, info.size - offset));
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await handle.read(buffer, 0, size, offset);
    // A write during the read would mix versions inside this chunk.
    const after = await handle.stat();
    if (fileVersion(filePath, after.size, after.mtimeMs) !== version) {
      throw new Error("PC 파일이 읽는 도중 바뀌었습니다. 다시 저장해 주세요.");
    }
    return { base64: buffer.subarray(0, bytesRead).toString("base64"), size: info.size, version };
  } finally {
    await handle.close();
  }
}
