// Turns two agents' separate timelines into one chronological room feed. No UI or platform code.

export interface RawEntry {
  timestamp: string;
  seqStart: number;
  seqEnd?: number;
  item: RawItem;
}

export interface RawItem {
  type: string;
  text?: string;
  message?: string;
  level?: string;
  name?: string;
  status?: string;
  error?: unknown;
  detail?: Record<string, unknown>;
  agentMessage?: { event?: string; sender?: { id?: string; title?: string | null }; text?: string };
}

export interface RoomMember {
  id: string;
  title: string;
  status: string;
}

export interface ActivityRow {
  key: string;
  label: string;
  status: string;
}

export type FeedItem =
  | { kind: "human"; key: string; at: number; text: string; to: string[] }
  | { kind: "agent"; key: string; at: number; from: string; text: string; images: string[]; workMs: number | null; final: boolean }
  | { kind: "peer"; key: string; at: number; from: string; to: string; text: string }
  | { kind: "activity"; key: string; at: number; from: string; rows: ActivityRow[] }
  | { kind: "system"; key: string; at: number; from: string; text: string; level: string };

const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*(file:\/\/[^)\s]+|[A-Za-z]:[\\/][^)\n]+?)\s*\)/g;
const HUMAN_MERGE_WINDOW_MS = 60_000;

export function splitImages(text: string): { text: string; images: string[] } {
  const images: string[] = [];
  const rest = text.replace(MARKDOWN_IMAGE, (_match, url: string) => {
    images.push(url);
    return "";
  });
  return { text: rest.trim(), images };
}

// Owner messages carry a routing note as their first paragraph; show only what the owner wrote.
function stripOwnerNote(text: string): string {
  return text.replace(/^\[from:owner\][^\n]*(\n+|$)/, "").trim();
}

function stripPeerTag(text: string): string {
  return text.replace(/^\[from:[^\]]*\]\s*/, "").trim();
}

function field(detail: Record<string, unknown> | undefined, ...names: string[]): string | null {
  for (const name of names) {
    const value = detail?.[name];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function describeTool(item: RawItem): string {
  const input = item.detail?.input as Record<string, unknown> | undefined;
  const summary =
    field(item.detail, "command", "filePath", "path", "query", "pattern") ??
    field(input, "command", "file_path", "filePath", "path", "query", "pattern", "url");
  const name = (item.name ?? "tool").replace(/^mcp__paseo__|^paseo\./, "");
  return summary ? `${name}  ${summary.replace(/\s+/g, " ").slice(0, 160)}` : name;
}

function isPeerSend(item: RawItem): boolean {
  return (item.name ?? "").endsWith("send_agent_prompt");
}

function isInbound(item: RawItem): boolean {
  return item.type === "user_message" || (item.type === "tool_call" && item.name === "agent_message" && item.agentMessage?.event === "message");
}

/** Time each finished turn took, from the message that started it, keyed by the turn's last reply. */
function workDurations(member: RoomMember, entries: RawEntry[]): Map<number, number> {
  const durations = new Map<number, number>();
  let startedAt: number | null = null;
  let lastReply: number | null = null;
  let lastAt = 0;
  const finishTurn = () => {
    if (startedAt !== null && lastReply !== null) durations.set(lastReply, Math.max(0, lastAt - startedAt));
  };
  for (const entry of entries) {
    const at = Date.parse(entry.timestamp) || 0;
    if (isInbound(entry.item)) {
      if (lastReply !== null) {
        finishTurn();
        startedAt = at;
        lastReply = null;
      } else {
        startedAt ??= at;
      }
    } else if (entry.item.type === "assistant_message") {
      lastReply = entry.seqStart;
    }
    lastAt = at;
  }
  if (member.status !== "running" && member.status !== "initializing") finishTurn();
  return durations;
}

/** Each agent's last reply to each owner request. A reply is not final while the agent is still working. */
function finalReplies(member: RoomMember, entries: RawEntry[]): Set<number> {
  const finals = new Set<number>();
  let lastReply: number | null = null;
  for (const { item, seqStart } of entries) {
    if (item.type === "user_message") {
      if (lastReply !== null) finals.add(lastReply);
      lastReply = null;
    } else if (item.type === "assistant_message" && item.text?.trim()) {
      lastReply = seqStart;
    }
  }
  if (lastReply !== null && member.status !== "running" && member.status !== "initializing") finals.add(lastReply);
  return finals;
}

/** What the summary view keeps: the owner's messages, final answers and errors. */
export function isSummaryItem(item: FeedItem): boolean {
  if (item.kind === "human") return true;
  if (item.kind === "agent") return item.final;
  return item.kind === "system" && item.level === "error";
}

export function formatClock(at: number, now: Date = new Date()): string {
  const date = new Date(at);
  const hours = date.getHours();
  const clock = `${hours < 12 ? "오전" : "오후"} ${hours % 12 || 12}:${String(date.getMinutes()).padStart(2, "0")}`;
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay ? clock : `${date.getMonth() + 1}월 ${date.getDate()}일 ${clock}`;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}초`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 ? `${minutes}분 ${seconds % 60}초` : `${minutes}분`;
  return minutes % 60 ? `${Math.floor(minutes / 60)}시간 ${minutes % 60}분` : `${Math.floor(minutes / 60)}시간`;
}

function entryToFeed(member: RoomMember, entry: RawEntry, durations: Map<number, number>, finals: Set<number>): FeedItem | null {
  const { item } = entry;
  const at = Date.parse(entry.timestamp) || 0;
  const key = `${member.id}:${entry.seqStart}`;
  switch (item.type) {
    case "user_message":
      return { kind: "human", key, at, text: stripOwnerNote(item.text ?? ""), to: [member.title] };
    case "assistant_message": {
      const { text, images } = splitImages(item.text ?? "");
      return text || images.length ? { kind: "agent", key, at, from: member.title, text, images, workMs: durations.get(entry.seqStart) ?? null, final: finals.has(entry.seqStart) } : null;
    }
    case "tool_call":
      if (item.name === "agent_message" && item.agentMessage?.event === "message") {
        return {
          kind: "peer",
          key,
          at,
          from: item.agentMessage.sender?.title ?? "agent",
          to: member.title,
          text: stripPeerTag(item.agentMessage.text ?? ""),
        };
      }
      // A delivered message already appears once on the receiving side.
      if (isPeerSend(item) && item.status === "completed") return null;
      return {
        kind: "activity",
        key,
        at,
        from: member.title,
        rows: [{ key, label: describeTool(item), status: item.status ?? "" }],
      };
    case "error":
      return { kind: "system", key, at, from: member.title, text: item.message ?? "", level: "error" };
    case "notification":
      return { kind: "system", key, at, from: member.title, text: item.message ?? "", level: item.level ?? "info" };
    default:
      return null;
  }
}

export function buildFeed(members: RoomMember[], timelines: Record<string, RawEntry[]>): FeedItem[] {
  const items = members
    .flatMap((member) => {
      const entries = timelines[member.id] ?? [];
      const durations = workDurations(member, entries);
      const finals = finalReplies(member, entries);
      return entries.map((entry) => entryToFeed(member, entry, durations, finals));
    })
    .filter((item): item is FeedItem => item !== null)
    .sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));

  const feed: FeedItem[] = [];
  for (const item of items) {
    const previous = feed[feed.length - 1];
    if (item.kind === "human") {
      // One message sent to both peers is recorded once per agent; show it once.
      const twin = feed
        .slice(-6)
        .find(
          (other): other is Extract<FeedItem, { kind: "human" }> =>
            other.kind === "human" && other.text === item.text && Math.abs(other.at - item.at) < HUMAN_MERGE_WINDOW_MS,
        );
      if (twin) {
        twin.to = [...new Set([...twin.to, ...item.to])];
        continue;
      }
    }
    if (item.kind === "activity" && previous?.kind === "activity" && previous.from === item.from) {
      previous.rows.push(...item.rows);
      continue;
    }
    if (item.kind === "agent" && !item.text && previous?.kind === "agent" && previous.from === item.from) {
      previous.images.push(...item.images);
      previous.workMs = item.workMs ?? previous.workMs;
      continue;
    }
    feed.push({ ...item });
  }
  return feed;
}

export function parseMention(text: string): { text: string; target: "all" | "claude" | "codex" | null } {
  const match = text.match(/^\s*@(all|전체|claude|클로드|codex|gpt|코덱스)(?=\s|$)\s*/i);
  if (!match) return { text, target: null };
  const word = match[1].toLowerCase();
  const target = word === "all" || word === "전체" ? "all" : word === "claude" || word === "클로드" ? "claude" : "codex";
  return { text: text.slice(match[0].length), target };
}

// PDF paths mentioned in a message: markdown link targets, backticked or bare paths.
// A bare "x.pdf" is dropped when a longer path ending in the same name is also present.
export function extractPdfPaths(text: string): string[] {
  const found = text.match(/(?:file:\/\/\/?)?[^\s"'`<>()[\]|*?,]+\.pdf\b/gi) ?? [];
  const unique = [...new Set(found.map((value) => value.replace(/^[.:;]+/, "")))];
  return unique.filter(
    (value) => !unique.some((other) => other !== value && (other.endsWith(`/${value}`) || other.endsWith(`\${value}`))),
  );
}
