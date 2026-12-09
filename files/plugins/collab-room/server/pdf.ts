import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { RpcInput } from "@getpaseo/plugin";
import type { renderPdf } from "../shared/contracts";

// Paseo's file viewer previews only text and images, so the room turns PDF pages into PNGs
// with Windows' built-in PDF engine (render-pdf.ps1) and shows them through readImage.
const execFileAsync = promisify(execFile);
const RENDER_TIMEOUT_MS = 180_000;
const PAGE_WIDTH = 1400;
const MAX_PAGES = 120;
const running = new Map<string, Promise<RenderResult>>();

interface Page {
  path: string;
  width: number;
  height: number;
}
interface RenderResult {
  pages: Page[];
  total: number;
  file: string;
}

// Agents write links like "analysis/x.pdf", "/D:/x.pdf" or file URLs; all of them mean a PC path.
export function resolvePdfPath(requested: string, root: string | undefined): string {
  let value = requested.trim().replace(/^<|>$/g, "");
  if (value.startsWith("file:")) value = fileURLToPath(value);
  if (/^\/[A-Za-z]:[\\/]/.test(value)) value = value.slice(1);
  if (!path.isAbsolute(value)) {
    if (!root) throw new Error("상대 경로를 풀 프로젝트 폴더가 없습니다.");
    value = path.join(root, value);
  }
  return path.normalize(value);
}

async function pngSize(file: string): Promise<{ width: number; height: number }> {
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(24);
    await handle.read(header, 0, 24, 0);
    return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
  } finally {
    await handle.close();
  }
}

async function render(file: string, outDir: string): Promise<RenderResult> {
  const metaFile = path.join(outDir, "meta.json");
  const cached = await readFile(metaFile, "utf8").then((text) => JSON.parse(text) as RenderResult).catch(() => null);
  if (cached) return cached;

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  // The bundled server may not run from this folder, so find the script next to PASEO_HOME.
  const script = path.join(path.dirname(process.env.PASEO_HOME ?? ""), "plugins", "collab-room", "server", "render-pdf.ps1");
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Pdf", file, "-OutDir", outDir, "-Width", String(PAGE_WIDTH), "-MaxPages", String(MAX_PAGES)],
    { timeout: RENDER_TIMEOUT_MS, windowsHide: true },
  );
  const summary = JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? "{}") as { pages?: number };
  const names = (await readdir(outDir)).filter((name) => name.endsWith(".png")).sort();
  const pages = await Promise.all(names.map(async (name) => ({ path: path.join(outDir, name), ...(await pngSize(path.join(outDir, name))) })));
  const result = { pages, total: summary.pages ?? pages.length, file };
  await writeFile(metaFile, JSON.stringify(result), "utf8");
  return result;
}

export async function handleRenderPdf({ path: requested, root }: RpcInput<typeof renderPdf>): Promise<RenderResult> {
  const file = resolvePdfPath(requested, root);
  if (path.extname(file).toLowerCase() !== ".pdf") throw new Error("PDF 파일만 볼 수 있습니다.");
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new Error(`파일이 없습니다: ${file}`);
  // A changed file gets a new cache folder, so an edited PDF is never shown stale.
  const key = createHash("sha1").update(`${file.toLowerCase()}|${info.size}|${info.mtimeMs}`).digest("hex").slice(0, 16);
  const home = process.env.PASEO_HOME ?? process.cwd();
  const outDir = path.join(home, "collab-room", "pdf", key);
  let job = running.get(key);
  if (!job) {
    job = render(file, outDir).finally(() => running.delete(key));
    running.set(key, job);
  }
  return job;
}
