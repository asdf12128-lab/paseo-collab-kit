// Android's own file chooser. Paseo gives plugins no picker API, so this calls the Expo native modules
// its app already ships for the composer's + button, through the global Expo itself resolves them from.
// That is undocumented for plugins: an app update can remove it, and canPickAndroidFiles() then hides the button.
import { Platform } from "react-native";
import { encodeBase64, shouldInlineText, type PickedFile } from "./web";

// Attachments go up in parts read from the picker's cache copy, so the size is bounded by the phone's
// storage, not memory. Without a native file handle the whole file is read at once, hence the lower cap.
const MAX_FILE_BYTES = 1024 * 1024 * 1024;
const MAX_WHOLE_READ_BYTES = 20 * 1024 * 1024;

interface PickedAsset {
  name: string;
  uri: string;
  mimeType?: string | null;
}

interface PickerResult {
  canceled: boolean;
  assets?: PickedAsset[] | null;
}

interface NativeReadHandle {
  offset?: number | null;
  readBytes(length: number): Uint8Array | Promise<Uint8Array>;
  close(): void;
}

interface NativeFile {
  size: number | null;
  base64(): Promise<string>;
  text(): Promise<string>;
  open?(mode?: string): NativeReadHandle;
}

interface ExpoModules {
  ExpoDocumentPicker?: { getDocumentAsync(options: { type: string[]; multiple: boolean; copyToCacheDirectory: boolean }): Promise<PickerResult> };
  FileSystem?: { FileSystemFile: new (uri: string) => NativeFile };
}

function expoModules(): ExpoModules {
  return (globalThis as unknown as { expo?: { modules?: ExpoModules } }).expo?.modules ?? {};
}

export function canPickAndroidFiles(): boolean {
  const { ExpoDocumentPicker, FileSystem } = expoModules();
  return Platform.OS === "android" && Boolean(ExpoDocumentPicker && FileSystem?.FileSystemFile);
}

async function readAsset(asset: PickedAsset, File: new (uri: string) => NativeFile): Promise<PickedFile> {
  const file = new File(asset.uri);
  let whole: string | null = null;
  let size = file.size;
  // With no reported size, read the whole file once to learn it; slicing then uses that copy.
  const sizeKnown = typeof size === "number";
  if (!sizeKnown) {
    whole = await file.base64();
    const padding = whole.endsWith("==") ? 2 : whole.endsWith("=") ? 1 : 0;
    size = (whole.length / 4) * 3 - padding;
  }
  const knownSize = size as number;
  const canSlice = sizeKnown && typeof file.open === "function";
  const cap = canSlice ? MAX_FILE_BYTES : MAX_WHOLE_READ_BYTES;
  if (knownSize > cap) throw new Error(`${asset.name}: ${Math.round(cap / 1024 / 1024)}MB를 넘는 파일은 첨부할 수 없습니다.`);
  const mimeType = asset.mimeType || "application/octet-stream";
  const readBase64 = async (offset: number, length: number): Promise<string> => {
    if (length <= 0) return "";
    if (canSlice) {
      // The picker copied the file into the app cache (file://), so a plain handle is safe here.
      const handle = new File(asset.uri).open!("r");
      try {
        if (offset) handle.offset = offset;
        if ((handle.offset ?? 0) !== offset) throw new Error("첨부 파일의 읽을 위치를 맞추지 못했습니다.");
        const bytes = await handle.readBytes(length);
        if (bytes.length !== length) throw new Error("첨부 파일을 끝까지 읽지 못했습니다.");
        return encodeBase64(bytes);
      } finally {
        handle.close();
      }
    }
    // Whole-file fallback; offsets from the room are multiples of 3, so base64 slices line up.
    if (offset % 3) throw new Error("첨부 파일 조각 위치가 맞지 않습니다.");
    whole ??= await new File(asset.uri).base64();
    return whole.slice((offset / 3) * 4, Math.ceil((offset + length) / 3) * 4);
  };
  return {
    name: asset.name,
    mimeType,
    size: knownSize,
    text: shouldInlineText(asset.name, mimeType, knownSize) ? await file.text() : null,
    readBase64,
  };
}

export async function pickAndroidFiles(): Promise<PickedFile[]> {
  const { ExpoDocumentPicker, FileSystem } = expoModules();
  if (!ExpoDocumentPicker || !FileSystem) return [];
  const result = await ExpoDocumentPicker.getDocumentAsync({ type: ["*/*"], multiple: true, copyToCacheDirectory: true });
  if (result.canceled || !result.assets) return [];
  return Promise.all(result.assets.map((asset) => readAsset(asset, FileSystem.FileSystemFile)));
}

// Saving a PC file on the phone. Big files (an APK can be ~1 GB) are streamed from the PC in chunks
// and written with a native file handle, so the whole file never sits in memory.
// Uses the same undocumented Expo modules as above: FileSystem (new API) and ExpoSharing.
interface NativeHandle {
  writeBytes(bytes: Uint8Array): void;
  close(): void;
  offset?: number | null;
}
interface NativeWritable {
  exists: boolean;
  uri: string;
  size?: number | null;
  write(content: Uint8Array | string): void;
  text(): Promise<string>;
  create?(options?: { overwrite?: boolean }): void;
  open(mode: string): NativeHandle;
  delete?(): void;
  copy?(destination: NativeWritable | NativeDirectory, options?: { overwrite?: boolean }): Promise<void>;
  move?(destination: NativeWritable | NativeDirectory, options?: { overwrite?: boolean }): Promise<void>;
}
interface NativeDirectory {
  exists: boolean;
  uri: string;
  createFile(name: string, mimeType: string | null): { uri: string };
  create?(options?: { intermediates?: boolean; idempotent?: boolean }): void;
  delete?(): void;
  list?(): Array<{ uri: string }>;
  listAsRecords?(): Array<{ uri: string }>;
}
interface SaveModules {
  FileSystem?: {
    FileSystemFile: new (uri: string) => NativeWritable;
    FileSystemDirectory?: new (uri: string) => NativeDirectory;
    pickDirectoryAsync?: (initialUri?: string) => Promise<{ uri: string }>;
    cacheDirectory?: string;
  };
  ExpoSharing?: { shareAsync(url: string, options: { mimeType?: string; dialogTitle?: string }): Promise<void> };
}

/** Where the bytes come from: the PC file's size and a reader for one slice of it. */
export interface PcFileSource {
  name: string;
  mimeType: string;
  size: number;
  /**
   * Asks the PC for the file's current version (host, path, size, modified time) and size. Without it
   * a cut save cannot resume. With a version, readChunk fails if the file changed since.
   */
  stamp?(): Promise<{ version: string; size: number }>;
  readChunk(offset: number, length: number, expectVersion?: string): Promise<Uint8Array>;
}
/** "resume" is receiving after a cut; "copy" is the last step of a folder save, after all bytes arrived. */
export type SaveStage = "receive" | "resume" | "copy";
export type SaveProgress = (done: number, total: number, stage?: SaveStage) => void;

const CHUNK_BYTES = 4 * 1024 * 1024;
const FOLDER_NOTE = "collab-room-save-folder.txt";

function saveModules(): SaveModules {
  return expoModules() as SaveModules;
}

function cacheDir(): string | null {
  const dir = saveModules().FileSystem?.cacheDirectory;
  if (!dir) return null;
  return dir.endsWith("/") ? dir : `${dir}/`;
}

function safeName(name: string): string {
  return name.replace(/[\/:*?"<>|]+/g, "_") || "download";
}

class ResumeError extends Error {
  constructor() {
    super("이어받을 위치를 맞추지 못했습니다.");
  }
}

/** Writes the source into a file:// cache file, from `start` (bytes already there) to the end. */
async function writeChunked(uri: string, source: PcFileSource, onProgress?: SaveProgress, start = 0): Promise<void> {
  const File = saveModules().FileSystem!.FileSystemFile;
  const target = new File(uri);
  const handle = target.open("w");
  try {
    let offset = start;
    if (start > 0) {
      // Opening must have kept the earlier bytes, and the handle must sit right after them.
      handle.offset = start;
      if (handle.offset !== start || (target.size ?? -1) < start) throw new ResumeError();
    }
    onProgress?.(offset, source.size);
    while (offset < source.size) {
      const chunk = await source.readChunk(offset, Math.min(CHUNK_BYTES, source.size - offset));
      if (!chunk.length) throw new Error("PC 파일을 끝까지 읽지 못했습니다.");
      handle.writeBytes(chunk);
      offset += chunk.length;
      onProgress?.(offset, source.size);
    }
  } finally {
    handle.close();
  }
}

export function canSaveToPhone(): boolean {
  const { FileSystem, ExpoSharing } = saveModules();
  return Platform.OS === "android" && Boolean(FileSystem?.FileSystemFile && FileSystem.cacheDirectory && ExpoSharing?.shareAsync);
}

/** Copies into the app cache, then opens Android's share sheet. */
export async function saveToPhone(source: PcFileSource, onProgress?: SaveProgress): Promise<void> {
  const { FileSystem, ExpoSharing } = saveModules();
  const dir = cacheDir();
  if (!FileSystem || !dir || !ExpoSharing) throw new Error("이 앱 버전에서는 공유를 쓸 수 없습니다.");
  const file = new FileSystem.FileSystemFile(`${dir}${encodeURIComponent(safeName(source.name))}`);
  freshCacheFile(file);
  await writeChunked(file.uri, source, onProgress);
  await ExpoSharing.shareAsync(file.uri, { mimeType: source.mimeType, dialogTitle: `${safeName(source.name)} 공유` });
}

export function canSaveToPhoneFolder(): boolean {
  const { FileSystem } = saveModules();
  if (Platform.OS !== "android" || !FileSystem?.FileSystemDirectory || !FileSystem.pickDirectoryAsync || !FileSystem.cacheDirectory) return false;
  try {
    const probe = folderNote();
    return typeof probe?.copy === "function" && typeof probe.move === "function";
  } catch {
    return false;
  }
}

/** Starts an empty cache file. Opening with "w" does not cut an older, longer file short. */
function freshCacheFile(file: NativeWritable): void {
  if (file.exists) file.delete?.();
  file.create?.({ overwrite: true });
}

function folderNote(): NativeWritable | null {
  const { FileSystem } = saveModules();
  const dir = cacheDir();
  return FileSystem && dir ? new FileSystem.FileSystemFile(`${dir}${FOLDER_NOTE}`) : null;
}

async function savedFolder(): Promise<string | null> {
  const note = folderNote();
  if (!note?.exists) return null;
  return (await note.text()).trim() || null;
}

/** Forgets the chosen folder so the next save asks again. */
export function forgetPhoneFolder(): void {
  const note = folderNote();
  if (note?.exists) note.write("");
}

/** Shown to the owner after saving, e.g. "Download". */
export function folderLabel(uri: string): string {
  const decoded = decodeURIComponent(uri);
  return decoded.split(/[:/]/).filter(Boolean).pop() ?? decoded;
}

function folderExists(uri: string): boolean {
  try {
    return new (saveModules().FileSystem!.FileSystemDirectory!)(uri).exists;
  } catch {
    return false;
  }
}

/** "x.apk" → "x (2).apk" */
function numberedName(name: string, n: number): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

/**
 * Saves into a phone folder the owner picks once (Android's folder chooser). The folder's address is
 * kept in the app cache; if it is gone or access was revoked, the chooser opens again.
 *
 * The bytes go to the app cache first and are then copied into the folder natively. Writing a
 * picked-folder file through a long-lived file handle fails on the app's expo-file-system 57: its
 * handle does not keep the Android file descriptor object alive, so the descriptor can be closed
 * between chunks ("Bad file descriptor"). Cache files use a plain file handle and are unaffected.
 * This needs free space for one extra copy of the file until the copy finishes.
 *
 * Resume: when the source has a key, the cache folder is named after it and kept if the save is cut
 * (app sent to the background, connection lost). Saving the same PC file again (same path, size and
 * modified time) continues from the bytes already received. Only the most recent cut save is kept;
 * starting another file's save clears older leftovers.
 */
export async function saveToPhoneFolder(original: PcFileSource, onProgress?: SaveProgress): Promise<{ folder: string; name: string }> {
  const { FileSystem } = saveModules();
  // The panel's file info can be stale, so the PC is asked for the current version right before the
  // transfer, and every chunk must still match it.
  const stamp = original.stamp ? await original.stamp() : null;
  const source: PcFileSource & { key?: string } = stamp
    ? { ...original, size: stamp.size, key: stamp.version, readChunk: (offset, length) => original.readChunk(offset, length, stamp.version) }
    : original;
  const dir = cacheDir();
  if (!FileSystem?.FileSystemDirectory || !FileSystem.pickDirectoryAsync || !dir) throw new Error("이 앱 버전에서는 폴더 저장을 쓸 수 없습니다.");

  // Pick the folder before the transfer, so the chooser never pops up after a long wait.
  let folderUri = await savedFolder();
  if (!folderUri || !folderExists(folderUri)) {
    const picked = await FileSystem.pickDirectoryAsync();
    if (!picked?.uri) throw new Error("폴더를 고르지 않았습니다.");
    folderUri = picked.uri;
    if (!folderExists(folderUri)) throw new Error("저장 폴더를 찾을 수 없습니다.");
    folderNote()?.write(folderUri);
  }
  const folder = new FileSystem.FileSystemDirectory(folderUri);

  // Each save stages in its own cache folder, so two saves of same-named files (or a file named like
  // the folder note) cannot overwrite or clean up each other's bytes. A keyed folder is reused to resume.
  const rootUri = `${dir}${STAGE_ROOT}/`;
  const stageName = source.key ? `k-${hashKey(source.key)}` : `t-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  if (activeStages.has(stageName)) throw new Error("이 파일은 이미 저장하는 중입니다.");
  activeStages.add(stageName);
  const stageUri = `${rootUri}${stageName}/`;
  const stage = new FileSystem.FileSystemDirectory(stageUri);
  let done = false;
  try {
    if (!stage.create) throw new Error("이 앱 버전에서는 폴더 저장을 쓸 수 없습니다.");
    clearOldStages(rootUri, stageName);
    if (!stage.exists) stage.create({ intermediates: true });
    const baseName = safeName(source.name);
    const staged = (name: string) => new FileSystem.FileSystemFile(`${stageUri}${encodeURIComponent(name)}`);
    let name = baseName;
    let file = staged(name);
    // A save cut during the final copy may have left the bytes under a numbered name ("x (1).apk").
    if (!file.exists) {
      for (let n = 1; n <= 51; n += 1) {
        const numbered = staged(numberedName(baseName, n));
        if (!numbered.exists) continue;
        await numbered.move!(file);
        file = staged(name);
        break;
      }
    }

    let start = file.exists ? (file.size ?? 0) : 0;
    if (start > source.size) start = 0;
    if (start === 0) freshCacheFile(file);
    try {
      const stage0: SaveStage = start > 0 ? "resume" : "receive";
      try {
        await writeChunked(file.uri, source, (d, t) => onProgress?.(d, t, stage0), start);
      } catch (error) {
        if (!(error instanceof ResumeError)) throw error;
        freshCacheFile(file);
        await writeChunked(file.uri, source, (d, t) => onProgress?.(d, t, "receive"), 0);
      }
    } catch (error) {
      const changed = /바뀌어서/.test(String(error));
      throw source.key && !changed ? new Error(`${String(error)}\n다시 '휴대폰에 저장'을 누르면 받은 곳부터 이어서 받습니다.`) : error;
    }
    onProgress?.(source.size, source.size, "copy");
    // The copy keeps the cache file's name and refuses to replace an existing file, so on a clash
    // the cache file is renamed "x (1).apk", "x (2).apk", ... and copied again.
    for (let n = 1; ; n += 1) {
      try {
        await file.copy!(folder, { overwrite: false });
        done = true;
        return { folder: folderUri, name };
      } catch (error) {
        if (n > 50 || !/exist/i.test(String(error))) {
          // Back to the base name, so the next try finds the received bytes and only copies again.
          if (name !== baseName) await file.move!(staged(baseName)).catch(() => undefined);
          throw error;
        }
        const next = staged(numberedName(baseName, n));
        if (next.exists) next.delete?.();
        await file.move!(next);
        name = numberedName(baseName, n);
        file = staged(name);
      }
    }
  } finally {
    activeStages.delete(stageName);
    // Kept only when a keyed save was cut, so the next try resumes.
    if (done || !source.key) {
      try {
        stage.delete?.();
      } catch {
        // A leftover cache folder is cleared with the app cache.
      }
    }
  }
}

const STAGE_ROOT = "collab-room-save";
/** Saves running in this app session, so a second tap on the same file cannot share its cache folder. */
const activeStages = new Set<string>();

/** Short stable name for a source key (two 32-bit FNV-1a hashes). */
function hashKey(key: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193 ^ key.length;
  for (let i = 0; i < key.length; i += 1) {
    const c = key.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x5bd1e995) >>> 0;
  }
  return a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
}

/** Removes cut saves of other files; keeps the current one and any save still running. */
function clearOldStages(rootUri: string, keep: string): void {
  try {
    const root = new (saveModules().FileSystem!.FileSystemDirectory!)(rootUri);
    if (!root.exists) return;
    const entries = typeof root.list === "function" ? root.list() : typeof root.listAsRecords === "function" ? root.listAsRecords() : [];
    for (const entry of entries) {
      const entryName = decodeURIComponent(entry.uri.replace(/\/+$/, "").split("/").pop() ?? "");
      if (!entryName || entryName === keep || activeStages.has(entryName)) continue;
      try {
        new (saveModules().FileSystem!.FileSystemDirectory!)(entry.uri).delete?.();
      } catch {
        // Not a folder or already gone.
      }
    }
  } catch {
    // Listing is best effort; the app cache is the fallback.
  }
}

/** Decodes the base64 chunks the PC sends; no reliance on a global atob. */
export function base64ToBytes(base64: string): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const lookup = new Uint8Array(128);
  for (let i = 0; i < alphabet.length; i += 1) lookup[alphabet.charCodeAt(i)] = i;
  const clean = base64.replace(/[^A-Za-z0-9+/]/g, "");
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const a = lookup[clean.charCodeAt(i)];
    const b = lookup[clean.charCodeAt(i + 1)];
    const c = i + 2 < clean.length ? lookup[clean.charCodeAt(i + 2)] : 0;
    const d = i + 3 < clean.length ? lookup[clean.charCodeAt(i + 3)] : 0;
    out[o++] = (a << 2) | (b >> 4);
    if (i + 2 < clean.length) out[o++] = ((b & 15) << 4) | (c >> 2);
    if (i + 3 < clean.length) out[o++] = ((c & 3) << 6) | d;
  }
  return out.subarray(0, o);
}
