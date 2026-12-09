// The only module that touches browser globals. The PC app is web based; every export is inert on
// Android, where android-files.ts does the picking.
import { Platform } from "react-native";

export interface PickedFile {
  name: string;
  mimeType: string;
  size: number;
  text: string | null;
  /** Base64 of bytes [offset, offset + length). Read on demand so big files never sit in memory whole. */
  readBase64(offset: number, length: number): Promise<string>;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Base64 without btoa, so it runs the same on the PC web app and on Android. */
export function encodeBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const step = 3 * 16384;
  for (let start = 0; start < bytes.length; start += step) {
    const end = Math.min(start + step, bytes.length);
    let out = "";
    for (let i = start; i < end; i += 3) {
      const a = bytes[i];
      const b = i + 1 < end ? bytes[i + 1] : 0;
      const c = i + 2 < end ? bytes[i + 2] : 0;
      out += BASE64_ALPHABET[a >> 2] + BASE64_ALPHABET[((a & 3) << 4) | (b >> 4)];
      out += i + 1 < end ? BASE64_ALPHABET[((b & 15) << 2) | (c >> 6)] : "=";
      out += i + 2 < end ? BASE64_ALPHABET[c & 63] : "=";
    }
    parts.push(out);
  }
  return parts.join("");
}

/* eslint-disable @typescript-eslint/no-explicit-any */
const web = globalThis as any;
export const canPickFiles = Platform.OS === "web";

const TEXT_EXTENSIONS = /\.(txt|md|csv|tsv|json|jsonl|xml|ya?ml|toml|ini|log|py|js|mjs|ts|tsx|jsx|java|kt|c|h|cc|cpp|cs|go|rs|sh|ps1|bat|cmd|sql|html|css)$/i;
const MAX_INLINE_TEXT_BYTES = 200 * 1024;

/** Whether a file is small and textual enough to be sent inline rather than uploaded. */
export function shouldInlineText(name: string, mimeType: string, size: number): boolean {
  return (mimeType.startsWith("text/") || TEXT_EXTENSIONS.test(name)) && size <= MAX_INLINE_TEXT_BYTES;
}

async function readFile(file: any): Promise<PickedFile> {
  const mimeType: string = file.type || "application/octet-stream";
  const inline = shouldInlineText(file.name, mimeType, file.size);
  return {
    name: file.name,
    mimeType,
    size: file.size,
    text: inline ? new web.TextDecoder("utf-8").decode(new web.Uint8Array(await file.arrayBuffer())) : null,
    readBase64: async (offset: number, length: number) =>
      encodeBase64(new web.Uint8Array(await file.slice(offset, offset + length).arrayBuffer())),
  };
}

function readAll(files: any): Promise<PickedFile[]> {
  return Promise.all(Array.from(files as ArrayLike<unknown>).map(readFile));
}

export function pickFiles(): Promise<PickedFile[]> {
  if (!canPickFiles) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const input = web.document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.onchange = () => readAll(input.files).then(resolve, reject);
    input.click();
  });
}

/** Accepts dropped or pasted files on one element, leaving ordinary text paste alone. */
export function attachDropAndPaste(element: unknown, onFiles: (files: PickedFile[]) => void): () => void {
  const node = element as any;
  if (!canPickFiles || !node?.addEventListener) return () => {};
  const hasFiles = (event: any) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
  const onDragOver = (event: any) => {
    if (hasFiles(event)) event.preventDefault();
  };
  const onDrop = (event: any) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    void readAll(event.dataTransfer.files).then(onFiles);
  };
  const onPaste = (event: any) => {
    const files = event.clipboardData?.files;
    if (!files?.length) return;
    event.preventDefault();
    void readAll(files).then(onFiles);
  };
  node.addEventListener("dragover", onDragOver);
  node.addEventListener("drop", onDrop);
  node.addEventListener("paste", onPaste);
  return () => {
    node.removeEventListener("dragover", onDragOver);
    node.removeEventListener("drop", onDrop);
    node.removeEventListener("paste", onPaste);
  };
}

export const canDownloadOnWeb = Platform.OS === "web" && Boolean(web.document);

/** Saves bytes through the browser's own download. */
export function downloadOnWeb(name: string, mimeType: string, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const url = web.URL.createObjectURL(new web.Blob([copy.buffer], { type: mimeType }));
  const link = web.document.createElement("a");
  link.href = url;
  link.download = name;
  web.document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => web.URL.revokeObjectURL(url), 60_000);
}

