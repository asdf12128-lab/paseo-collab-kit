import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginFilePanelProps, type PluginWorkspacePanelProps, usePaseo, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { Icon, Markdown, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Keyboard, Platform, Pressable, Text, View } from "react-native";
import {
  branchStart,
  branchState,
  cleanupCancel,
  cleanupStart,
  cleanupState,
  collabSettings,
  readFileChunk,
  readImage,
  renderPdf,
  renewClaudeLogin,
  searchFiles,
  sessionOrigins,
  startCollab,
  uploadPart,
} from "../shared/contracts";
import {
  base64ToBytes,
  canPickAndroidFiles,
  canSaveToPhone,
  canSaveToPhoneFolder,
  folderLabel,
  forgetPhoneFolder,
  type PcFileSource,
  type SaveStage,
  pickAndroidFiles,
  saveToPhone,
  saveToPhoneFolder,
} from "./android-files";
import { buildFeed, extractPdfPaths, type FeedItem, formatClock, formatDuration, isSummaryItem, parseMention, type RawEntry } from "./model";
import {
  attachDropAndPaste,
  canDownloadOnWeb,
  canPickFiles,
  downloadOnWeb,
  pickFiles,
  type PickedFile,
} from "./web";

type Target = "all" | "claude" | "codex";
type Paseo = ReturnType<typeof usePaseo>;
type TimelinePage = Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["timeline"]["refetch"]>>;
type ProviderUsage = Awaited<ReturnType<Paseo["providers"]["listUsage"]>>["providers"][number];
type UsageWindow = ProviderUsage["windows"][number];

interface History {
  epoch: string;
  entries: RawEntry[];
  startCursor: TimelinePage["startCursor"];
  hasOlder: boolean;
}

interface Permission {
  id: string;
  name: string;
  description?: string;
  input?: Record<string, unknown>;
}

interface Member {
  id: string;
  title: string;
  provider: string;
  status: string;
  createdAt: string;
  workspaceId: string | null;
  archived: boolean;
  permissions: Permission[];
}

type Draft = { kind: "file"; file: PickedFile } | { kind: "path"; path: string; label: string };

const TIMELINE_LIMIT = 200;
const REFRESH_DELAY_MS = 400;
// Paseo refuses messages over 32 MiB and base64 adds a third, so inline images are kept well below it.
const MAX_NATIVE_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_INLINE_IMAGE_TOTAL_BYTES = 12 * 1024 * 1024;
const UPLOAD_PART_BYTES = 3 * 1024 * 1024;
const COLLAPSED_TEXT_LENGTH = 700;
const LOAD_OLDER_WITHIN_PX = 240;
const PREPEND_SETTLE_MS = 1500;
const USAGE_REFRESH_MS = 5 * 60 * 1000;
const WINDOW_LABELS: Record<string, string> = { five_hour: "5시간", weekly: "주간" };

function toMember(agent: unknown): Member {
  const raw = agent as {
    id: string;
    title?: string | null;
    provider: string;
    status: string;
    createdAt: string;
    workspaceId?: string | null;
    archivedAt?: string | null;
    pendingPermissions?: Permission[];
  };
  return {
    id: raw.id,
    title: raw.title || raw.provider,
    provider: raw.provider,
    status: raw.status,
    createdAt: raw.createdAt,
    workspaceId: raw.workspaceId ?? null,
    archived: Boolean(raw.archivedAt),
    permissions: raw.pendingPermissions ?? [],
  };
}

// The approver started by Paseo-Collab.exe answers these; everything else stays with the owner.
function isPeerMessagePermission(permission: Permission): boolean {
  return `${permission.name} ${permission.description ?? ""}`.includes("send_agent_prompt");
}

// Archived agents still count: closing a tab in Paseo archives the agent, and the owner wants the
// room's history to stay. A message to an archived agent un-archives it.
function pickParticipants(all: Member[], workspaceId: string): Member[] {
  return (["claude", "codex"] as const).flatMap((provider) => {
    const candidates = all.filter((member) => member.workspaceId === workspaceId && member.provider.startsWith(provider));
    const active = candidates.filter((member) => !member.archived);
    const scope = active.length ? active : candidates;
    const named = scope.filter((member) => member.title === `${provider}-peer`);
    const pool = named.length ? named : scope;
    return [...pool].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 1);
  });
}

// loaded stays false until the first snapshot, so an empty list is not mistaken for an empty workspace.
function useMembers(paseo: Paseo): { members: Member[]; loaded: boolean } {
  const [members, setMembers] = useState<Record<string, Member>>({});
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const lifetime = new AbortController();
    void paseo.agents
      .list({ filter: { includeArchived: true }, subscribe: {}, signal: lifetime.signal })
      .then(({ subscription }) => {
        subscription.subscribe({
          snapshot: ({ entries }) => {
            setMembers(Object.fromEntries(entries.map(({ agent }) => [agent.id, toMember(agent)])));
            setLoaded(true);
          },
          update: (message) => {
            if (message.type !== "agent_update") return;
            const update = message.payload;
            setMembers((current) => {
              const next = { ...current };
              if (update.kind === "upsert") next[update.agent.id] = toMember(update.agent);
              else delete next[update.agentId];
              return next;
            });
          },
        });
        return undefined;
      })
      .catch((error: unknown) => {
        if (!lifetime.signal.aborted) console.error("Agent observation failed", error);
      });
    return () => lifetime.abort();
  }, [paseo]);
  const list = useMemo(() => Object.values(members), [members]);
  return { members: list, loaded };
}

function freshHistory(page: TimelinePage): History {
  return { epoch: page.epoch, entries: page.entries as unknown as RawEntry[], startCursor: page.startCursor, hasOlder: page.hasOlder };
}

/** Folds a fetched page into what is already loaded; the page is authoritative for the range it covers. */
function mergePage(current: History | undefined, page: TimelinePage): History {
  if (!current || current.epoch !== page.epoch) return freshHistory(page);
  if (!page.startCursor || !page.endCursor) return current;
  const low = page.startCursor.seq;
  const high = page.endCursor.seq;
  const lastLoaded = current.entries[current.entries.length - 1];
  if (lastLoaded && low > (lastLoaded.seqEnd ?? lastLoaded.seqStart) + 1) return freshHistory(page);
  const kept = current.entries.filter((entry) => (entry.seqEnd ?? entry.seqStart) < low || entry.seqStart > high);
  const entries = [...kept, ...(page.entries as unknown as RawEntry[])].sort((a, b) => a.seqStart - b.seqStart);
  const reachesFurtherBack = !current.startCursor || low <= current.startCursor.seq;
  return {
    epoch: page.epoch,
    entries,
    startCursor: reachesFurtherBack ? page.startCursor : current.startCursor,
    hasOlder: reachesFurtherBack ? page.hasOlder : current.hasOlder,
  };
}

function oldestAt(history: History): number {
  return Date.parse(history.entries[0].timestamp) || 0;
}

/** Agents still holding older pages. Before the newest of their limits the merged feed would have holes. */
function unfinished(histories: (History | undefined)[]): History[] {
  return histories.filter((history): history is History => Boolean(history?.hasOlder && history.entries.length));
}

function useHistory(paseo: Paseo, ids: string[]) {
  const [histories, setHistories] = useState<Record<string, History>>({});
  const [loadingOlder, setLoadingOlder] = useState(false);
  const latest = useRef(histories);
  latest.current = histories;
  const loading = useRef(false);
  const idKey = ids.join(",");

  const timelines = useMemo(() => {
    const floor = Math.max(0, ...unfinished(ids.map((id) => histories[id])).map(oldestAt));
    return Object.fromEntries(
      ids.map((id) => [id, (histories[id]?.entries ?? []).filter((entry) => (Date.parse(entry.timestamp) || 0) >= floor)]),
    );
    // idKey is the stable form of ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [histories, idKey]);
  const hasOlder = unfinished(ids.map((id) => histories[id])).length > 0;

  const loadOlder = useCallback(async () => {
    const candidates = ids.flatMap((id) => {
      const history = latest.current[id];
      return history && unfinished([history]).length ? [{ id, history }] : [];
    });
    if (loading.current || !candidates.length) return;
    // Only the agents setting the floor need to go further back.
    const floor = Math.max(...candidates.map(({ history }) => oldestAt(history)));
    loading.current = true;
    setLoadingOlder(true);
    try {
      await Promise.all(
        candidates
          .filter(({ history }) => oldestAt(history) === floor)
          .map(async ({ id, history }) => {
            const page = await paseo.agents.ref(id).timeline.refetch({
              direction: "before",
              cursor: history.startCursor ?? undefined,
              limit: TIMELINE_LIMIT,
              projection: "canonical",
            });
            setHistories((current) => ({ ...current, [id]: mergePage(current[id], page) }));
          }),
      );
    } finally {
      loading.current = false;
      setLoadingOlder(false);
    }
    // idKey is the stable form of ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paseo, idKey]);

  useEffect(() => {
    let cancelled = false;
    const cleanups = ids.map((id) => {
      const agent = paseo.agents.ref(id);
      let timer: ReturnType<typeof setTimeout> | null = null;
      const refresh = () => {
        timer = null;
        void agent.timeline
          .refetch({ direction: "tail", limit: TIMELINE_LIMIT, projection: "canonical" })
          .then((page) => {
            if (!cancelled) setHistories((current) => ({ ...current, [id]: mergePage(current[id], page) }));
            return undefined;
          })
          .catch((error: unknown) => console.error("Timeline fetch failed", error));
      };
      // Refetching the canonical tail is simpler than merging partial stream events by hand.
      const unsubscribe = agent.timeline.subscribe(() => {
        timer ??= setTimeout(refresh, REFRESH_DELAY_MS);
      });
      refresh();
      return () => {
        if (timer) clearTimeout(timer);
        unsubscribe();
      };
    });
    return () => {
      cancelled = true;
      cleanups.forEach((cleanup) => cleanup());
    };
    // idKey is the stable form of ids.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paseo, idKey]);
  return { timelines, hasOlder, loadingOlder, loadOlder };
}

function isClaudeLoginExpired(usage: ProviderUsage): boolean {
  return usage.providerId.startsWith("claude") && /expired/i.test(usage.error ?? "");
}

function useUsage(paseo: Paseo) {
  const renewLogin = useRpc(renewClaudeLogin);
  const [usage, setUsage] = useState<ProviderUsage[]>([]);
  const [renewFailed, setRenewFailed] = useState(false);
  const refresh = useCallback(() => {
    paseo.providers
      .listUsage()
      .then(({ providers }) => {
        setUsage(providers);
        return undefined;
      })
      .catch((error: unknown) => console.error("Usage fetch failed", error));
  }, [paseo]);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, USAGE_REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const claudeExpired = usage.some(isClaudeLoginExpired);
  useEffect(() => {
    if (!claudeExpired) return;
    setRenewFailed(false);
    renewLogin({})
      .then(({ renewed }) => {
        setRenewFailed(!renewed);
        if (renewed) refresh();
        return undefined;
      })
      .catch((error: unknown) => {
        console.error("Claude login renewal failed", error);
        setRenewFailed(true);
      });
  }, [claudeExpired, renewLogin, refresh]);

  return { usage, refresh, renewFailed };
}

/** How far the on-screen keyboard covers this panel. Paseo's window does not resize for it. */
function useKeyboardOverlap(panel: React.RefObject<View | null>): number {
  const [overlap, setOverlap] = useState(0);
  useEffect(() => {
    if (Platform.OS === "web") return undefined;
    const shown = Keyboard.addListener("keyboardDidShow", ({ endCoordinates: { height, screenY } }) => {
      if (!panel.current) {
        setOverlap(height);
        return;
      }
      panel.current.measureInWindow((_x, y, _width, panelHeight) => {
        const covered = y + panelHeight - screenY;
        setOverlap(Number.isNaN(covered) || covered > height + 160 ? height : Math.max(0, covered));
      });
    });
    const hidden = Keyboard.addListener("keyboardDidHide", () => setOverlap(0));
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, [panel]);
  return overlap;
}

function createStyles(theme: PluginTheme, compact: boolean) {
  const { colors } = theme;
  return {
    screen: { flex: 1, backgroundColor: colors.surface0 },
    header: {
      flexDirection: "row" as const,
      flexWrap: "wrap" as const,
      gap: 8,
      padding: compact ? 10 : 12,
      borderBottomWidth: 1,
      borderBottomColor: colors.border,
    },
    chip: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: colors.surface1 },
    chipActive: { backgroundColor: colors.accent },
    chipText: { color: colors.foreground, fontSize: 13 },
    chipTextActive: { color: colors.accentForeground, fontSize: 13 },
    dot: { width: 8, height: 8, borderRadius: 4 },
    usage: { gap: 8, paddingHorizontal: compact ? 10 : 12, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: colors.border },
    usageSummary: { flexDirection: "row" as const, flexWrap: "wrap" as const, alignItems: "center" as const, columnGap: 10, rowGap: 2 },
    usageProvider: { gap: 6 },
    usageTitle: { color: colors.foreground, fontSize: 13 },
    usageHead: { flexDirection: "row" as const, justifyContent: "space-between" as const, gap: 8 },
    usageTrack: { height: 4, borderRadius: 2, overflow: "hidden" as const, backgroundColor: colors.surface2 },
    usageFill: { height: 4, borderRadius: 2 },
    olderRow: { alignItems: "center" as const, paddingVertical: 4 },
    feed: { flex: 1 },
    feedContent: { padding: compact ? 10 : 16, gap: 12 },
    row: { gap: 4 },
    rowRight: { alignItems: "flex-end" as const },
    meta: { color: colors.foregroundMuted, fontSize: 12 },
    bubble: { padding: 10, borderRadius: 10, backgroundColor: colors.surface1, maxWidth: compact ? "96%" as const : "86%" as const },
    bubbleHuman: { backgroundColor: colors.surface2 },
    bubblePeer: { borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface0 },
    text: { color: colors.foreground, fontSize: 14, lineHeight: 20 },
    link: { color: colors.accent, fontSize: 13, paddingTop: 4 },
    activityToggle: { flexDirection: "row" as const, alignItems: "center" as const, gap: 6 },
    activityRow: { color: colors.foregroundMuted, fontSize: 12, paddingLeft: 20, paddingTop: 3 },
    images: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 8, paddingTop: 6 },
    thumbBox: { width: 88, height: 88, borderRadius: 8, overflow: "hidden" as const, backgroundColor: colors.surface2, alignItems: "center" as const, justifyContent: "center" as const },
    thumb: { width: 88, height: 88 },
    fullImage: { width: "100%" as const, height: compact ? 480 : 640 },
    pdfLinks: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6, marginTop: 6 },
    pdfPage: { width: "100%" as const, backgroundColor: "#ffffff", borderRadius: 4, overflow: "hidden" as const, alignItems: "center" as const, justifyContent: "center" as const },
    pdfImage: { width: "100%" as const, height: "100%" as const },
    permission: { gap: 8, padding: 10, borderRadius: 10, borderWidth: 1, borderColor: colors.statusWarning, backgroundColor: colors.surface1 },
    permissionActions: { flexDirection: "row" as const, gap: 8 },
    button: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 8, backgroundColor: colors.surface2 },
    buttonPrimary: { backgroundColor: colors.accent },
    buttonText: { color: colors.foreground, fontSize: 13 },
    buttonPrimaryText: { color: colors.accentForeground, fontSize: 13 },
    composer: { gap: 8, padding: compact ? 10 : 12, borderTopWidth: 1, borderTopColor: colors.border },
    composerRow: { flexDirection: "row" as const, alignItems: "flex-end" as const, gap: 8 },
    input: { flex: 1, minHeight: 40, maxHeight: 140, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: colors.border, color: colors.foreground, fontSize: 14 },
    iconButton: { width: 40, height: 40, borderRadius: 8, alignItems: "center" as const, justifyContent: "center" as const, backgroundColor: colors.surface1 },
    sendButton: { backgroundColor: colors.accent },
    drafts: { flexDirection: "row" as const, flexWrap: "wrap" as const, gap: 6 },
    modalBody: { gap: 10, padding: 12 },
    resultRow: { paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: colors.border },
    resultLine: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
    resultMain: { flex: 1 },
  };
}
type Styles = ReturnType<typeof createStyles>;

function statusColor(theme: PluginTheme, member: Member): string {
  if (member.permissions.some((permission) => !isPeerMessagePermission(permission))) return theme.colors.statusWarning;
  if (member.status === "running" || member.status === "initializing") return theme.colors.accent;
  if (member.status === "error") return theme.colors.statusDanger;
  return theme.colors.statusSuccess;
}

function remainingPct(window: UsageWindow): number {
  return Math.round(window.remainingPct ?? 100 - (window.usedPct ?? 0));
}

function toneColor(theme: PluginTheme, tone: UsageWindow["tone"]): string {
  if (tone === "danger") return theme.colors.statusDanger;
  if (tone === "warning") return theme.colors.statusWarning;
  return theme.colors.accent;
}

function usageName(usage: ProviderUsage): string {
  return usage.providerId.startsWith("claude") ? "Claude" : "Codex";
}

function usageSummary(usage: ProviderUsage): string {
  const windows = usage.windows.filter((window) => window.summary);
  if (usage.status !== "available" || !windows.length) return "확인 불가";
  return windows.map((window) => `${WINDOW_LABELS[window.id] ?? window.label} ${remainingPct(window)}%`).join(" · ");
}

function usageProblem(usage: ProviderUsage, renewFailed: boolean): string {
  if (isClaudeLoginExpired(usage)) {
    return renewFailed
      ? "로그인 토큰을 자동으로 갱신하지 못했습니다. Claude 에이전트가 한 번 응답하면 다시 표시되며, 그래도 안 되면 다시 로그인이 필요합니다."
      : "로그인 토큰이 만료되어 자동으로 갱신하고 있습니다.";
  }
  if (/expired/i.test(usage.error ?? "")) return "로그인 토큰이 만료되어 지금은 확인할 수 없습니다. 이 에이전트가 한 번 응답하면 다시 표시됩니다.";
  return usage.error ?? "한도 정보를 받지 못했습니다.";
}

function UsageDetail({ usage, renewFailed, styles, theme }: { usage: ProviderUsage; renewFailed: boolean; styles: Styles; theme: PluginTheme }) {
  return (
    <View style={styles.usageProvider}>
      <Text style={styles.usageTitle}>{usageName(usage)}</Text>
      {usage.windows.length ? (
        usage.windows.map((window) => (
          <View key={window.id} style={{ gap: 3 }}>
            <View style={styles.usageHead}>
              <Text style={styles.meta}>{WINDOW_LABELS[window.id] ?? window.label}</Text>
              <Text style={styles.meta}>
                {`${window.resetsAt ? `${formatClock(Date.parse(window.resetsAt))} 초기화 · ` : ""}${remainingPct(window)}% 남음`}
              </Text>
            </View>
            <View style={styles.usageTrack}>
              <View style={[styles.usageFill, { width: `${remainingPct(window)}%`, backgroundColor: toneColor(theme, window.tone) }]} />
            </View>
          </View>
        ))
      ) : (
        <Text style={styles.meta}>{usageProblem(usage, renewFailed)}</Text>
      )}
    </View>
  );
}

function UsagePanel({ usage, renewFailed, styles, theme, onRefresh }: { usage: ProviderUsage[]; renewFailed: boolean; styles: Styles; theme: PluginTheme; onRefresh: () => void }) {
  const [open, setOpen] = useState(false);
  if (!usage.length) return null;
  return (
    <View style={styles.usage}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="에이전트 한도 자세히 보기"
        onPress={() => {
          setOpen(!open);
          onRefresh();
        }}
        style={styles.usageSummary}
      >
        <Text style={styles.meta}>남은 한도</Text>
        {usage.map((item) => (
          <Text key={item.providerId} style={styles.meta}>
            <Text style={styles.usageTitle}>{usageName(item)}</Text>
            {` ${usageSummary(item)}`}
          </Text>
        ))}
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={theme.colors.foregroundMuted} />
      </Pressable>
      {open ? usage.map((item) => <UsageDetail key={item.providerId} usage={item} renewFailed={renewFailed} styles={styles} theme={theme} />) : null}
    </View>
  );
}

function RoomImage({ path, styles, onOpen }: { path: string; styles: Styles; onOpen: (uri: string) => void }) {
  const load = useRpc(readImage);
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    load({ path })
      .then(({ mimeType, base64 }) => {
        if (active) setUri(`data:${mimeType};base64,${base64}`);
        return undefined;
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [load, path]);
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="이미지 크게 보기" disabled={!uri} onPress={() => uri && onOpen(uri)} style={styles.thumbBox}>
      {uri ? <Image source={{ uri }} style={styles.thumb} resizeMode="cover" /> : <Text style={styles.meta}>{failed ? "실패" : "..."}</Text>}
    </Pressable>
  );
}

function CollapsedImages({ images, styles, onOpen }: { images: string[]; styles: Styles; onOpen: (uri: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!images.length) return null;
  return (
    <View>
      <Pressable accessibilityRole="button" onPress={() => setOpen(!open)}>
        <Text style={styles.link}>{`이미지 ${images.length}개 ${open ? "접기" : "보기"}`}</Text>
      </Pressable>
      {open ? (
        <View style={styles.images}>
          {images.map((path) => (
            <RoomImage key={path} path={path} styles={styles} onOpen={onOpen} />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function LongText({ text, styles, markdown }: { text: string; styles: Styles; markdown?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const long = text.length > COLLAPSED_TEXT_LENGTH;
  const visible = long && !expanded ? `${text.slice(0, COLLAPSED_TEXT_LENGTH)}...` : text;
  return (
    <View>
      {markdown ? <Markdown>{visible}</Markdown> : <Text selectable style={styles.text}>{visible}</Text>}
      {long ? (
        <Pressable accessibilityRole="button" onPress={() => setExpanded(!expanded)}>
          <Text style={styles.link}>{expanded ? "접기" : "더 보기"}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function ActivityGroup({ item, styles, theme }: { item: Extract<FeedItem, { kind: "activity" }>; styles: Styles; theme: PluginTheme }) {
  const [open, setOpen] = useState(false);
  const running = item.rows.some((row) => row.status === "running");
  return (
    <View>
      <Pressable accessibilityRole="button" onPress={() => setOpen(!open)} style={styles.activityToggle}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={14} color={theme.colors.foregroundMuted} />
        <Text style={styles.meta}>{`${item.from} · 작업 ${item.rows.length}개${running ? " · 진행 중" : ""}`}</Text>
      </Pressable>
      {open
        ? item.rows.map((row) => (
            <Text key={row.key} style={styles.activityRow} numberOfLines={2}>
              {`${row.status === "failed" ? "실패 · " : row.status === "running" ? "진행 · " : ""}${row.label}`}
            </Text>
          ))
        : null}
    </View>
  );
}

function PdfLinks({ text, styles, onOpenPdf }: { text: string; styles: Styles; onOpenPdf: (path: string) => void }) {
  const paths = useMemo(() => extractPdfPaths(text), [text]);
  if (!paths.length) return null;
  return (
    <View style={styles.pdfLinks}>
      {paths.map((value) => (
        <Pressable key={value} accessibilityRole="button" onPress={() => onOpenPdf(value)} style={styles.chip}>
          <Text style={styles.chipText} numberOfLines={1}>{`PDF 보기 · ${baseName(value)}`}</Text>
        </Pressable>
      ))}
    </View>
  );
}

function baseName(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}

const PDF_PAGES_PER_STEP = 5;

interface PdfPageInfo {
  path: string;
  width: number;
  height: number;
}

function PdfPage({ page, styles }: { page: PdfPageInfo; styles: Styles }) {
  const load = useRpc(readImage);
  const [uri, setUri] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    load({ path: page.path })
      .then(({ mimeType, base64 }) => {
        if (active) setUri(`data:${mimeType};base64,${base64}`);
        return undefined;
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [load, page.path]);
  const ratio = page.width && page.height ? page.width / page.height : 0.707;
  return (
    <View style={[styles.pdfPage, { aspectRatio: ratio }]}>
      {uri ? (
        <Image source={{ uri }} style={styles.pdfImage} resizeMode="contain" />
      ) : (
        <Text style={styles.meta}>{failed ? "이 쪽을 불러오지 못했습니다." : "불러오는 중..."}</Text>
      )}
    </View>
  );
}

// Paseo itself shows PDFs only as a download button; these render the pages as images on the PC.
function PdfDocument({ path, root, styles }: { path: string; root: string | null; styles: Styles }) {
  const render = useRpc(renderPdf);
  const [result, setResult] = useState<{ pages: PdfPageInfo[]; total: number; file: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shown, setShown] = useState(PDF_PAGES_PER_STEP);
  useEffect(() => {
    let active = true;
    setResult(null);
    setError(null);
    setShown(PDF_PAGES_PER_STEP);
    render({ path, ...(root ? { root } : {}) })
      .then((value) => {
        if (active) setResult(value);
        return undefined;
      })
      .catch((reason: unknown) => {
        if (active) setError(String(reason));
      });
    return () => {
      active = false;
    };
  }, [render, path, root]);
  return (
    <View style={styles.modalBody}>
      {error ? <Text style={styles.meta}>{`열지 못했습니다: ${error}`}</Text> : null}
      {!error && !result ? <Text style={styles.meta}>PDF를 이미지로 바꾸는 중입니다. 처음 한 번은 몇 초 걸립니다.</Text> : null}
      {result ? (
        <>
          <Text style={styles.meta}>
            {`${result.total}쪽${result.pages.length < result.total ? ` 중 앞 ${result.pages.length}쪽` : ""} · ${result.file}`}
          </Text>
          {result.pages.slice(0, shown).map((page) => (
            <PdfPage key={page.path} page={page} styles={styles} />
          ))}
          {shown < result.pages.length ? (
            <Pressable accessibilityRole="button" onPress={() => setShown(shown + PDF_PAGES_PER_STEP)} style={[styles.button, styles.buttonPrimary]}>
              <Text style={styles.buttonPrimaryText}>
                {`다음 ${Math.min(PDF_PAGES_PER_STEP, result.pages.length - shown)}쪽 보기 (${shown}/${result.pages.length})`}
              </Text>
            </Pressable>
          ) : null}
        </>
      ) : null}
    </View>
  );
}

function PdfViewer({ path, root, styles, onClose }: { path: string; root: string | null; styles: Styles; onClose: () => void }) {
  return (
    <Modal open onOpenChange={(open) => !open && onClose()} title={baseName(path)}>
      <Modal.Content>
        <PdfDocument path={path} root={root} styles={styles} />
      </Modal.Content>
    </Modal>
  );
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)}GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(bytes / 1024))}KB`;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: "application/pdf",
  apk: "application/vnd.android.package-archive",
  zip: "application/zip",
  mp4: "video/mp4",
  mp3: "audio/mpeg",
};

// Save buttons for a PC file opened in a file tab. Paseo's own binary view only offers a share sheet
// on the phone; this saves straight into a folder picked once, streaming 4 MB at a time.
function SaveToPhoneBar({ file, styles, webDownload }: { file: PluginFilePanelProps["file"]; styles: Styles; webDownload: boolean }) {
  const toast = useToast();
  const readChunk = useRpc(readFileChunk);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<string | null>(null);
  const folder = canSaveToPhoneFolder();
  const share = canSaveToPhone();
  const web = webDownload && canDownloadOnWeb;
  const mimeType = MIME_BY_EXTENSION[file.extension] ?? (file.mimeType || "application/octet-stream");
  const source: PcFileSource = {
    name: file.name,
    mimeType,
    size: file.size,
    stamp: async () => {
      const head = await readChunk({ path: file.path, offset: 0, length: 1 });
      return { version: head.version, size: head.size };
    },
    readChunk: async (offset, length, expectVersion) =>
      base64ToBytes((await readChunk({ path: file.path, offset, length, expectVersion })).base64),
  };
  const onProgress = (done: number, total: number, stage?: SaveStage) =>
    setProgress(
      stage === "copy"
        ? `폴더에 저장하는 중 · ${formatBytes(total)}`
        : `${stage === "resume" ? "이어받는 중" : "받는 중"} ${total ? Math.floor((done / total) * 100) : 100}% · ${formatBytes(done)} / ${formatBytes(total)}`,
    );
  const run = async (action: "folder" | "change" | "share" | "web") => {
    setBusy(true);
    try {
      if (action === "change") forgetPhoneFolder();
      if (action === "folder" || action === "change") {
        const saved = await saveToPhoneFolder(source, onProgress);
        toast.show(`저장했습니다: ${folderLabel(saved.folder)} 폴더 / ${saved.name}`);
      } else if (action === "share") {
        await saveToPhone(source, onProgress);
      } else {
        downloadOnWeb(file.name, mimeType, await file.readBytes());
      }
    } catch (error) {
      toast.error(`저장하지 못했습니다: ${String(error)}`);
    } finally {
      setBusy(false);
      setProgress(null);
    }
  };
  if (!folder && !share && !web) return null;
  return (
    <View style={styles.modalBody}>
      <View style={styles.pdfLinks}>
        {folder ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void run("folder")} style={[styles.button, styles.buttonPrimary]}>
            <Text style={styles.buttonPrimaryText}>{busy ? "저장 중..." : "휴대폰에 저장"}</Text>
          </Pressable>
        ) : null}
        {folder ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void run("change")} style={styles.button}>
            <Text style={styles.text}>저장 폴더 바꾸기</Text>
          </Pressable>
        ) : null}
        {share ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void run("share")} style={folder ? styles.button : [styles.button, styles.buttonPrimary]}>
            <Text style={folder ? styles.text : styles.buttonPrimaryText}>공유</Text>
          </Pressable>
        ) : null}
        {!folder && !share && web ? (
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void run("web")} style={[styles.button, styles.buttonPrimary]}>
            <Text style={styles.buttonPrimaryText}>다운로드</Text>
          </Pressable>
        ) : null}
      </View>
      {progress ? <Text style={styles.meta}>{progress}</Text> : null}
    </View>
  );
}

// Registered with addFilePanel, so opening a .pdf anywhere in Paseo (PC or phone) shows its pages.
export function PdfFilePanel({ theme, layout, file }: PluginFilePanelProps) {
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);
  // A new revision of the same file gets a new render cache, so key on the modification time.
  return (
    <ScrollView style={styles.feed} contentContainerStyle={styles.feedContent}>
      <SaveToPhoneBar file={file} styles={styles} webDownload />
      <PdfDocument key={`${file.path}|${file.modifiedAt}`} path={file.path} root={null} styles={styles} />
    </ScrollView>
  );
}

// For APKs and other files Paseo cannot preview: file details plus the save buttons on the phone.
export function BinaryFilePanel({ theme, layout, file }: PluginFilePanelProps) {
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);
  const onPhone = canSaveToPhoneFolder() || canSaveToPhone();
  return (
    <ScrollView style={styles.feed} contentContainerStyle={styles.feedContent}>
      <View style={styles.modalBody}>
        <Text style={styles.text}>{file.name}</Text>
        <Text style={styles.meta}>{`${formatBytes(file.size)} · ${file.path}`}</Text>
        {onPhone ? (
          <Text style={styles.meta}>
            {file.size > 200 * 1024 * 1024 ? "큰 파일이라 받는 데 몇 분 걸릴 수 있습니다. 받는 동안 이 화면을 열어 두세요." : "미리보기는 없고, 휴대폰으로 받을 수 있습니다."}
          </Text>
        ) : (
          <Text style={styles.meta}>PC에 있는 파일입니다. 휴대폰 Paseo 앱에서 열면 휴대폰에 저장할 수 있습니다.</Text>
        )}
      </View>
      <SaveToPhoneBar file={file} styles={styles} webDownload={false} />
    </ScrollView>
  );
}

function FeedRow({ item, styles, theme, onOpen, onOpenPdf }: { item: FeedItem; styles: Styles; theme: PluginTheme; onOpen: (uri: string) => void; onOpenPdf: (path: string) => void }) {
  switch (item.kind) {
    case "human":
      return (
        <View style={[styles.row, styles.rowRight]}>
          <Text style={styles.meta}>{`나 → ${item.to.join(", ")} · ${formatClock(item.at)}`}</Text>
          <View style={[styles.bubble, styles.bubbleHuman]}>
            <LongText text={item.text} styles={styles} />
            <PdfLinks text={item.text} styles={styles} onOpenPdf={onOpenPdf} />
          </View>
        </View>
      );
    case "agent":
      return (
        <View style={styles.row}>
          <Text style={styles.meta}>
            {`${item.from} · ${formatClock(item.at)}${item.workMs === null ? "" : ` · ${formatDuration(item.workMs)} 동안 작업`}`}
          </Text>
          <View style={styles.bubble}>
            {item.text ? <LongText text={item.text} styles={styles} markdown /> : null}
            {item.text ? <PdfLinks text={item.text} styles={styles} onOpenPdf={onOpenPdf} /> : null}
            <CollapsedImages images={item.images} styles={styles} onOpen={onOpen} />
          </View>
        </View>
      );
    case "peer":
      return (
        <View style={styles.row}>
          <Text style={styles.meta}>{`${item.from} → ${item.to} · ${formatClock(item.at)}`}</Text>
          <View style={[styles.bubble, styles.bubblePeer]}>
            <LongText text={item.text} styles={styles} />
            <PdfLinks text={item.text} styles={styles} onOpenPdf={onOpenPdf} />
          </View>
        </View>
      );
    case "activity":
      return <ActivityGroup item={item} styles={styles} theme={theme} />;
    case "system":
      return <Text style={styles.meta}>{`${item.from} · ${item.text}`}</Text>;
  }
}

function PermissionCard({ member, permission, paseo, styles }: { member: Member; permission: Permission; paseo: Paseo; styles: Styles }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const input = permission.input ?? {};
  const target = [input.command, input.file_path, input.filePath, input.path].find((value) => typeof value === "string") as string | undefined;
  const answer = (behavior: "allow" | "deny") => {
    setBusy(true);
    paseo.agents
      .ref(member.id)
      .respondToPermission({
        requestId: permission.id,
        response: behavior === "allow" ? { behavior } : { behavior, message: "사용자가 거부했습니다." },
      })
      .catch((error: unknown) => {
        setBusy(false);
        toast.error(String(error));
      });
  };
  return (
    <View style={styles.permission}>
      <Text style={styles.text}>{`${member.title} 승인 요청 · ${permission.name}`}</Text>
      {permission.description ? <Text style={styles.meta}>{permission.description}</Text> : null}
      {target ? <Text selectable style={styles.meta}>{target}</Text> : null}
      <View style={styles.permissionActions}>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => answer("allow")} style={[styles.button, styles.buttonPrimary]}>
          <Text style={styles.buttonPrimaryText}>허용</Text>
        </Pressable>
        <Pressable accessibilityRole="button" disabled={busy} onPress={() => answer("deny")} style={styles.button}>
          <Text style={styles.buttonText}>거부</Text>
        </Pressable>
      </View>
    </View>
  );
}

function PcFileSearch({ root, styles, theme, onChoose, onView, onClose }: { root: string; styles: Styles; theme: PluginTheme; onChoose: (path: string, label: string) => void; onView: (path: string) => void; onClose: () => void }) {
  const search = useRpc(searchFiles);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<{ path: string; relative: string; size: number }[]>([]);
  const [message, setMessage] = useState("파일 이름 일부를 입력하세요.");
  const run = () => {
    setMessage("검색 중...");
    search({ root, query })
      .then((result) => {
        setItems(result.items);
        setMessage(result.items.length ? "" : "찾지 못했습니다.");
        return undefined;
      })
      .catch((error: unknown) => setMessage(String(error)));
  };
  return (
    <Modal open onOpenChange={(open) => !open && onClose()} title="PC 파일 첨부">
      <Modal.Content>
        <View style={styles.modalBody}>
          <TextInput
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={run}
            placeholder="파일 이름"
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          <Pressable accessibilityRole="button" onPress={run} style={[styles.button, styles.buttonPrimary]}>
            <Text style={styles.buttonPrimaryText}>검색</Text>
          </Pressable>
          {message ? <Text style={styles.meta}>{message}</Text> : null}
          {items.map((item) => (
            <View key={item.path} style={[styles.resultRow, styles.resultLine]}>
              <Pressable accessibilityRole="button" onPress={() => onChoose(item.path, item.relative)} style={styles.resultMain}>
                <Text style={styles.text} numberOfLines={2}>{item.relative}</Text>
              </Pressable>
              {item.path.toLowerCase().endsWith(".pdf") ? (
                <Pressable accessibilityRole="button" onPress={() => onView(item.path)} style={styles.chip}>
                  <Text style={styles.chipText}>보기</Text>
                </Pressable>
              ) : null}
            </View>
          ))}
        </View>
      </Modal.Content>
    </Modal>
  );
}

type CleanupJob = {
  id: string;
  state: "writing" | "deleting" | "done" | "failed" | "cancelled";
  message: string;
  handoffFile: string | null;
  agentIds: string[];
  keep?: boolean;
};
type Origin = { imported: boolean | null; continued: boolean | null };

// "정리": removes chosen agents from Paseo's list only. Transcripts stay, so the Claude/Codex apps keep them.
// mode "handoff" ("인수인계"): the same handoff, but the agents are kept.
function CleanupModal({
  mode,
  candidates,
  current,
  workspaceId,
  defaultFolder,
  leftovers,
  styles,
  theme,
  onStarted,
  onClose,
}: {
  mode: "cleanup" | "handoff";
  candidates: Member[];
  current: string[];
  workspaceId: string;
  defaultFolder: string;
  leftovers: { marker: string; file: string }[];
  styles: Styles;
  theme: PluginTheme;
  onStarted: (job: CleanupJob | null) => void;
  onClose: () => void;
}) {
  const origins = useRpc(sessionOrigins);
  const begin = useRpc(cleanupStart);
  const toast = useToast();
  // In handoff-only mode an archived session is not picked by default: a message would reopen it.
  const [selected, setSelected] = useState<string[]>(() =>
    mode === "handoff" ? current.filter((id) => !candidates.find((member) => member.id === id)?.archived) : current,
  );
  const [folder, setFolder] = useState(defaultFolder);
  const [found, setFound] = useState<Record<string, Origin> | null>(null);
  const [busy, setBusy] = useState(false);
  const idsKey = candidates.map((member) => member.id).join(",");
  useEffect(() => {
    let active = true;
    origins({ ids: idsKey ? idsKey.split(",") : [], full: true })
      .then((result) => {
        if (active) setFound(Object.fromEntries(result.items.map((item) => [item.id, { imported: item.imported, continued: item.continued }])));
        return undefined;
      })
      .catch(() => active && setFound({}));
    return () => {
      active = false;
    };
  }, [origins, idsKey]);
  const toggle = (id: string) => setSelected((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]));
  const chosen = candidates.filter((member) => selected.includes(member.id));
  const continued = chosen.some((member) => found?.[member.id]?.continued);
  const handoffOnly = mode === "handoff";
  const run = (handoff: boolean, existingMarker?: string) => {
    if (!chosen.length) return;
    setBusy(true);
    begin({
      workspaceId,
      agents: chosen.map((member) => ({ id: member.id, title: member.title, provider: member.provider })),
      handoff,
      ...(handoff || existingMarker ? { folder } : {}),
      ...(existingMarker ? { existingMarker } : {}),
      ...(handoffOnly ? { keepAgents: true } : {}),
    })
      .then((result) => {
        if (!result.started) toast.error(result.reason ?? (handoffOnly ? "인수인계 작성을 시작하지 못했습니다." : "정리를 시작하지 못했습니다."));
        onStarted(result.job);
        onClose();
        return undefined;
      })
      .catch((error: unknown) => toast.error(String(error)))
      .finally(() => setBusy(false));
  };
  return (
    <Modal open onOpenChange={(open) => !open && !busy && onClose()} title={handoffOnly ? "인수인계 작성" : "협업방 정리"}>
      <Modal.Content>
        <View style={styles.modalBody}>
          <Text style={styles.text}>
            {handoffOnly
              ? "고른 에이전트가 이 협업방에서 한 일을 인수인계 문서로 남깁니다. 세션과 협업방은 그대로 둡니다."
              : "고른 에이전트를 Paseo 목록에서 지웁니다. Claude·Codex의 원본 대화는 PC에 남아 각 앱에서 이어 쓸 수 있습니다."}
          </Text>
          {candidates.map((member) => {
            const origin = found?.[member.id];
            const tags = found === null ? ["확인 중"] : [origin?.imported ? "가져옴" : null, origin?.continued ? "앱에서 이어 씀" : null].filter(Boolean);
            const on = selected.includes(member.id);
            return (
              <Pressable key={member.id} accessibilityRole="checkbox" accessibilityState={{ checked: on }} onPress={() => toggle(member.id)} style={[styles.resultRow, styles.resultLine]}>
                <Text style={styles.text}>{on ? "☑" : "☐"}</Text>
                <Text style={[styles.text, styles.resultMain]} numberOfLines={1}>
                  {`${member.title} · ${member.archived ? "보관됨" : member.status}`}
                </Text>
                {tags.length ? <Text style={styles.meta}>{tags.join(" · ")}</Text> : null}
              </Pressable>
            );
          })}
          {handoffOnly && chosen.some((member) => member.archived) ? (
            <Text style={[styles.meta, { color: theme.colors.statusWarning }]}>보관됨 세션을 고르면 인수인계 요청을 받으며 다시 열립니다.</Text>
          ) : null}
          {continued && !handoffOnly ? <Text style={[styles.meta, { color: theme.colors.statusWarning }]}>앱에서 이어 쓴 세션이 있습니다. Paseo에서만 사라지고, 앱의 대화는 그대로 남습니다.</Text> : null}
          <Text style={styles.meta}>인수인계 저장 위치 (파일 이름은 에이전트가 한 일에 맞춰 짓습니다)</Text>
          <TextInput value={folder} onChangeText={setFolder} placeholderTextColor={theme.colors.foregroundMuted} style={styles.input} />
          <Pressable accessibilityRole="button" disabled={busy || !chosen.length || !folder.trim()} onPress={() => run(true)} style={[styles.button, styles.buttonPrimary]}>
            <Text style={styles.buttonPrimaryText}>{handoffOnly ? "인수인계 작성 (한도 사용)" : "인수인계 작성 후 정리 (한도 사용)"}</Text>
          </Pressable>
          {leftovers.length && !handoffOnly ? (
            <>
              <Text style={styles.meta}>중단된 정리에서 이미 작성된 인수인계 (고르면 한도를 쓰지 않고 바로 정리)</Text>
              {leftovers.map((item) => (
                <Pressable key={item.marker} accessibilityRole="button" disabled={busy || !chosen.length} onPress={() => run(false, item.marker)} style={styles.button}>
                  <Text style={styles.text} numberOfLines={2}>{`작성된 인수인계로 정리 · ${item.file}`}</Text>
                </Pressable>
              ))}
            </>
          ) : null}
          {handoffOnly ? null : (
            <Pressable accessibilityRole="button" disabled={busy || !chosen.length} onPress={() => run(false)} style={styles.button}>
              <Text style={styles.text}>인수인계 없이 바로 정리</Text>
            </Pressable>
          )}
          <Pressable accessibilityRole="button" disabled={busy} onPress={onClose} style={styles.button}>
            <Text style={busy ? styles.meta : styles.text}>{busy ? "요청하는 중..." : "취소"}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

type BranchJob = { id: string; state: "running" | "done" | "failed"; message: string; workspaceId: string | null };
const BRANCH_POLL_MS = 1500;

// "분기": copies both peers' sessions into a new collab room. The original room stays as it is.
function BranchModal({
  workspaceId,
  members,
  styles,
  theme,
  openWorkspace,
  onClose,
}: {
  workspaceId: string;
  members: Member[];
  styles: Styles;
  theme: PluginTheme;
  openWorkspace: ((workspaceId: string) => void) | null;
  onClose: () => void;
}) {
  const begin = useRpc(branchStart);
  const read = useRpc(branchState);
  const toast = useToast();
  const [job, setJob] = useState<BranchJob | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    read({ workspaceId })
      .then((value) => active && setJob(value.job))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [read, workspaceId]);
  const running = job?.state === "running";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      read({ workspaceId })
        .then((value) => setJob(value.job))
        .catch(() => undefined);
    }, BRANCH_POLL_MS);
    return () => clearInterval(timer);
  }, [read, running, workspaceId]);
  const working = members.filter((member) => !member.archived && member.status !== "idle" && member.status !== "closed");
  const claude = members.find((member) => member.provider.startsWith("claude"));
  const codex = members.find((member) => member.provider.startsWith("codex"));
  const run = () => {
    setBusy(true);
    begin({ workspaceId, ...(claude ? { claudeId: claude.id } : {}), ...(codex ? { codexId: codex.id } : {}) })
      .then((result) => {
        if (!result.started) toast.error(result.reason ?? "분기를 시작하지 못했습니다.");
        else setJob(result.job);
        return undefined;
      })
      .catch((error: unknown) => toast.error(String(error)))
      .finally(() => setBusy(false));
  };
  const done = job?.state === "done" && job.workspaceId ? job.workspaceId : null;
  const blocked = busy || running || Boolean(working.length) || !members.length;
  return (
    <Modal open onOpenChange={(open) => !open && onClose()} title="협업방 분기">
      <Modal.Content>
        <View style={styles.modalBody}>
          <Text style={styles.text}>
            지금까지의 대화를 그대로 복제한 두 에이전트로 새 협업방을 만듭니다. 이 협업방은 그대로 남아, 두 방에서 따로 이어 갈 수 있습니다.
          </Text>
          <Text style={styles.meta}>
            · 복제 자체는 한도를 쓰지 않습니다. 새 방의 두 에이전트에게 바뀐 상대를 알리는 짧은 메시지를 한 번씩 보내며, 이때 지난 대화를 다시 읽느라 사용량이 조금 듭니다.
          </Text>
          <Text style={styles.meta}>· 프로젝트 폴더는 두 방이 함께 씁니다. 대화만 복제되고 파일은 복제되지 않습니다.</Text>
          <Text style={styles.meta}>· 두 에이전트가 모두 쉬고 있을 때만 분기할 수 있습니다.</Text>
          {working.length && !running ? (
            <Text style={[styles.meta, { color: theme.colors.statusWarning }]}>{`${working.map((member) => member.title).join(", ")}가 일하는 중입니다. 끝난 뒤에 분기하세요.`}</Text>
          ) : null}
          {job && job.state !== "done" ? (
            <Text style={[styles.meta, job.state === "failed" ? { color: theme.colors.statusWarning } : null]}>{job.message}</Text>
          ) : null}
          {done ? (
            <>
              <Text style={styles.text}>{job?.message}</Text>
              {openWorkspace ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    openWorkspace(done);
                    onClose();
                  }}
                  style={styles.button}
                >
                  <Text style={styles.text}>새 협업방 열기</Text>
                </Pressable>
              ) : (
                <Text style={styles.meta}>사이드바에서 이름 끝에 · 분기가 붙은 작업 공간을 여세요.</Text>
              )}
            </>
          ) : null}
          {/* Always offered: the room may be branched again later, from where its conversation is then. */}
          <Pressable accessibilityRole="button" disabled={blocked} onPress={run} style={[styles.button, styles.buttonPrimary, blocked ? { opacity: 0.5 } : null]}>
            <Text style={styles.buttonPrimaryText}>{running ? "분기하는 중..." : done ? "지금 시점에서 다시 분기" : "분기"}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={onClose} style={styles.button}>
            <Text style={styles.text}>{running ? "닫기 (분기는 계속됩니다)" : "닫기"}</Text>
          </Pressable>
        </View>
      </Modal.Content>
    </Modal>
  );
}

export function CollabRoom({ theme, layout, workspaceId, navigation }: PluginWorkspacePanelProps) {
  const paseo = usePaseo();
  const toast = useToast();
  const sendPart = useRpc(uploadPart);
  const [sendProgress, setSendProgress] = useState<string | null>(null);
  /** Uploads a file to the PC in 3 MiB parts (a multiple of 3, so base64 slices line up). */
  const uploadInParts = async (file: PickedFile) => {
    const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
    let offset = 0;
    for (;;) {
      const length = Math.min(UPLOAD_PART_BYTES, file.size - offset);
      const base64 = await file.readBase64(offset, length);
      const result = await sendPart({ uploadId, fileName: file.name, mimeType: file.mimeType, offset, total: file.size, base64 });
      offset += length;
      if (result.done && result.saved) return result.saved;
      if (offset >= file.size) throw new Error(`${file.name}: PC가 업로드를 끝내지 못했습니다.`);
      setSendProgress(`${file.name} 올리는 중 ${Math.floor((offset / file.size) * 100)}% · ${formatBytes(offset)} / ${formatBytes(file.size)}`);
    }
  };
  const start = useRpc(startCollab);
  const loadSettings = useRpc(collabSettings);
  // null until the server answers, so the room does not start agents before it knows whether Codex is on.
  const [codexEnabled, setCodexEnabled] = useState<boolean | null>(null);
  useEffect(() => {
    // A failed request is not "Codex off": keep it unknown and try again. While unknown the room does
    // not start agents by itself, and the server still checks collab.json when one is started by hand.
    let active = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = (left: number) => {
      loadSettings({})
        .then((value) => {
          if (active) setCodexEnabled(value.codex);
          return undefined;
        })
        .catch((error: unknown) => {
          if (!active) return;
          if (left > 0) timer = setTimeout(() => attempt(left - 1), 5000);
          else toast.error(`협업방 설정을 읽지 못했습니다: ${String(error)}`);
        });
    };
    attempt(5);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [loadSettings, toast]);
  const directory = useWorkspace(workspaceId, (workspace) => workspace.directory);
  const styles = useMemo(() => createStyles(theme, layout.compact), [theme, layout.compact]);

  const { members: all, loaded: membersLoaded } = useMembers(paseo);
  const members = useMemo(() => pickParticipants(all, workspaceId), [all, workspaceId]);

  // Cleanup ("정리") state: a running job, and whether this workspace was cleaned (then no auto-pair).
  const readCleanup = useRpc(cleanupState);
  const cancelCleanup = useRpc(cleanupCancel);
  const readOrigins = useRpc(sessionOrigins);
  const [cleanup, setCleanup] = useState<{
    cleaned: boolean;
    handoffFolder: string | null;
    defaultFolder?: string | null;
    job: CleanupJob | null;
    leftovers?: { marker: string; file: string }[];
  } | null>(null);
  const [cleaning, setCleaning] = useState<"cleanup" | "handoff" | null>(null);
  const [branching, setBranching] = useState(false);
  const jobActive = cleanup?.job?.state === "writing" || cleanup?.job?.state === "deleting";
  const watching = useRef(new Set<string>());
  const refreshCleanup = useCallback(
    () =>
      readCleanup({ workspaceId }).then((value) => {
        setCleanup(value);
        return value;
      }),
    [readCleanup, workspaceId],
  );
  useEffect(() => {
    setCleanup(null);
    refreshCleanup().catch(() => setCleanup({ cleaned: false, handoffFolder: null, job: null }));
  }, [refreshCleanup]);
  // Keep checking while the room is open, so a cleanup started on another device shows here too.
  useEffect(() => {
    const timer = setInterval(() => void refreshCleanup().catch(() => undefined), jobActive ? 8000 : 30000);
    return () => clearInterval(timer);
  }, [jobActive, refreshCleanup]);
  useEffect(() => {
    const job = cleanup?.job;
    if (!job) return;
    if (job.state === "writing" || job.state === "deleting") {
      watching.current.add(job.id);
      return;
    }
    // Report a job's end once, and only for one this room saw running.
    if (!watching.current.has(job.id)) return;
    watching.current.delete(job.id);
    if (job.state === "done") toast.show(job.message);
    else if (job.state === "cancelled") toast.show(job.message, { variant: "warning" });
    else toast.error(job.message);
  }, [cleanup, toast]);
  // "가져옴" badge: the transcript predates the agent or came from another app. Local files only.
  const [imported, setImported] = useState<Record<string, boolean>>({});
  const memberKey = members.map((member) => member.id).join(",");
  useEffect(() => {
    if (!memberKey) return;
    let active = true;
    readOrigins({ ids: memberKey.split(",") })
      .then((result) => {
        if (active) setImported(Object.fromEntries(result.items.map((item) => [item.id, Boolean(item.imported)])));
        return undefined;
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [readOrigins, memberKey]);
  const { timelines, hasOlder, loadingOlder, loadOlder } = useHistory(paseo, useMemo(() => members.map((member) => member.id), [members]));
  const fullFeed = useMemo(() => buildFeed(members, timelines), [members, timelines]);
  const [showAll, setShowAll] = useState(false);
  const feed = useMemo(() => (showAll ? fullFeed : fullFeed.filter(isSummaryItem)), [fullFeed, showAll]);
  const { usage, refresh: refreshUsage, renewFailed } = useUsage(paseo);
  const roomUsage = usage.filter((item) => members.some((member) => member.provider.startsWith(item.providerId)));

  const [target, setTarget] = useState<Target>("all");
  const [text, setText] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [sending, setSending] = useState(false);
  const [viewer, setViewer] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [pdfPath, setPdfPath] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const hasClaude = members.some((member) => member.provider.startsWith("claude"));
  const hasCodex = members.some((member) => member.provider.startsWith("codex"));
  const complete = hasClaude && (hasCodex || codexEnabled === false);
  useEffect(() => {
    if (complete) setStarting(false);
  }, [complete]);
  useEffect(() => {
    if (!starting) return;
    // New-Collab logs to home\new-collab.log; if no agent shows up by now, let the owner try again.
    const timer = setTimeout(() => {
      setStarting(false);
      toast.error("에이전트가 나타나지 않았습니다. 설치 폴더의 home\\new-collab.log를 확인해 주세요.");
    }, 5 * 60 * 1000);
    return () => clearTimeout(timer);
  }, [starting, toast]);

  // Opening the room in a workspace without both peers creates the missing one(s), introduced and idle.
  const attempted = useRef<string | null>(null);
  const startMissing = useCallback((manual = false) => {
    if (!directory) return;
    attempted.current = workspaceId;
    const claude = members.find((member) => member.provider.startsWith("claude"));
    const codex = members.find((member) => member.provider.startsWith("codex"));
    setStarting(true);
    start({ project: directory, workspaceId, claudeId: claude?.id, codexId: codex?.id, manual })
      .then((result) => {
        if (result.held) {
          // Cleaned (or being cleaned) on another device; show it here, and allow a later retry.
          attempted.current = null;
          setStarting(false);
          void refreshCleanup().catch(() => undefined);
          return;
        }
        // The server lifted the cleanup hold; pick that up so this room auto-pairs normally again.
        if (result.started && manual) void refreshCleanup().catch(() => undefined);
        // Another device may have started them already; keep waiting in that case.
        if (!result.started && result.reason !== "이미 시작하는 중입니다.") {
          setStarting(false);
          toast.error(`에이전트를 준비하지 못했습니다: ${result.reason ?? "이유 불명"}`);
        }
      })
      .catch((error: unknown) => {
        setStarting(false);
        toast.error(`에이전트를 준비하지 못했습니다: ${String(error)}`);
      });
  }, [directory, members, start, toast, workspaceId, refreshCleanup]);
  useEffect(() => {
    // Not after a cleanup (or while one runs): the owner removed the peers on purpose.
    if (!cleanup || cleanup.cleaned || jobActive) return;
    if (membersLoaded && codexEnabled !== null && directory && !complete && attempted.current !== workspaceId) startMissing();
  }, [membersLoaded, codexEnabled, directory, complete, workspaceId, startMissing, cleanup, jobActive]);

  const addFiles = useCallback((files: PickedFile[]) => {
    setDrafts((current) => [...current, ...files.map((file): Draft => ({ kind: "file", file }))]);
  }, []);

  const rootRef = useRef<View>(null);
  useEffect(() => attachDropAndPaste(rootRef.current, addFiles), [addFiles]);
  const keyboardOverlap = useKeyboardOverlap(rootRef);

  const scrollRef = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const pinned = useRef(true);
  const scrollY = useRef(0);
  const feedHeight = useRef(0);
  const contentHeight = useRef(0);
  const prepending = useRef<{ height: number; y: number } | null>(null);

  const requestOlder = () => {
    if (!hasOlder || loadingOlder) return;
    pinned.current = false;
    prepending.current = { height: contentHeight.current, y: scrollY.current };
    loadOlder()
      .catch((error: unknown) => toast.error(`이전 기록을 불러오지 못했습니다: ${String(error)}`))
      .finally(() => {
        setTimeout(() => {
          prepending.current = null;
        }, PREPEND_SETTLE_MS);
      });
  };

  // Set synchronously, so two quick sends (Enter and the button, or two Enters) cannot both pass
  // before React re-renders with sending = true.
  const sendingNow = useRef(false);
  // What the composer shows as of the last render, for deciding whether a failed send can be put back.
  const composerNow = useRef({ text, drafts });
  composerNow.current = { text, drafts };
  // Latest cleanup state, for a send that finishes uploading after a cleanup began.
  const cleanupNow = useRef(cleanup);
  cleanupNow.current = cleanup;
  /** `typed` is the input's current value when Enter is pressed, which can be ahead of the `text` state. */
  const send = async (typed?: string) => {
    if (!members.length) {
      toast.error("에이전트를 준비하는 중입니다. 잠시 후 보내 주세요.");
      return;
    }
    const submitted = typed ?? text;
    const sentDrafts = drafts;
    const parsed = parseMention(submitted);
    const destination = parsed.target ?? target;
    const recipients = members.filter((member) => destination === "all" || member.provider.startsWith(destination));
    const message = parsed.text.trim();
    if (!recipients.length || (!message && !drafts.length) || sending || sendingNow.current) return;
    if (cleanup?.job?.state === "deleting" && !cleanup.job.keep) {
      toast.show("정리하는 중이라 지금은 보낼 수 없습니다.", { variant: "warning" });
      return;
    }
    sendingNow.current = true;
    setSending(true);
    // Clear the box at once, as the Claude and Codex composers do; a failed send puts it back.
    setText("");
    setDrafts((current) => current.filter((draft) => !sentDrafts.includes(draft)));
    try {
      const images: { data: string; mimeType: string }[] = [];
      const attachments: Record<string, unknown>[] = [];
      const pathLines: string[] = [];
      // Images ride inside the agent message only up to a total budget; the rest go up as files.
      let inlineImageBudget = MAX_INLINE_IMAGE_TOTAL_BYTES;
      for (const draft of sentDrafts) {
        if (draft.kind === "path") {
          pathLines.push(`- ${draft.path}`);
          continue;
        }
        const { file } = draft;
        if (file.mimeType.startsWith("image/") && file.size <= MAX_NATIVE_IMAGE_BYTES && file.size <= inlineImageBudget) {
          images.push({ data: await file.readBase64(0, file.size), mimeType: file.mimeType });
          inlineImageBudget -= file.size;
        } else if (file.text !== null) {
          attachments.push({ type: "text", mimeType: "text/plain", title: file.name, text: file.text });
        } else {
          const saved = await uploadInParts(file);
          attachments.push({ type: "uploaded_file", ...saved });
        }
      }
      setSendProgress(null);
      const note =
        recipients.length > 1 ? "[from:owner] Sent to every peer in this room." : `[from:owner] Sent only to ${recipients[0].title}.`;
      const files = pathLines.length ? `\n\nAttached files on this PC:\n${pathLines.join("\n")}` : "";
      const body = `${note}\n\n${message || "(첨부 파일을 확인해 주세요.)"}${files}`;
      const options = {
        activeTurnBehavior: "steer" as const,
        ...(images.length ? { images } : {}),
        ...(attachments.length ? { attachments: attachments as never } : {}),
      };
      // Ask the server right before sending: another device may have started a cleanup since the last poll.
      const live = await refreshCleanup().catch(() => cleanupNow.current);
      const job = live?.job;
      // A handoff-only job keeps its agents, so it never blocks messages to them.
      if (job && !job.keep && (job.state === "deleting" || job.state === "done") && job.agentIds.some((id) => recipients.some((member) => member.id === id))) {
        throw new Error("정리 중인 에이전트라 보내지 않았습니다.");
      }
      await Promise.all(recipients.map((member) => paseo.agents.ref(member.id).send(body, options)));
      pinned.current = true;
    } catch (error) {
      // Put the failed message back only into an empty composer. A new draft started meanwhile is left
      // alone, so the two never merge and go to the wrong recipient.
      toast.error(`전송 실패: ${String(error)}`);
      if (composerNow.current.text.trim() || composerNow.current.drafts.length) {
        toast.show("작성 중인 새 메시지가 있어, 보내지 못한 메시지는 입력창에 되돌리지 않았습니다.", { variant: "warning" });
      } else {
        setText(submitted);
        setDrafts(sentDrafts);
        setTarget(target); // the recipient chip it was sent with, so a retry goes to the same agent
      }
    } finally {
      sendingNow.current = false;
      setSending(false);
      setSendProgress(null);
    }
  };
  // PC (web) only, like the Claude and Codex composers: Enter sends, Shift+Enter adds a line.
  // Enter that finishes Korean/IME composition is left alone, so the last syllable is never lost.
  const onComposerKeyPress = (event: { preventDefault(): void; nativeEvent: unknown }) => {
    if (Platform.OS !== "web") return;
    const key = event.nativeEvent as {
      key?: string;
      shiftKey?: boolean;
      isComposing?: boolean;
      keyCode?: number;
      repeat?: boolean;
      target?: { value?: unknown };
    };
    if (key.key !== "Enter" || key.shiftKey || key.isComposing || key.keyCode === 229) return;
    // A held key repeating (e.g. Shift released while Enter is still down) is not a fresh Enter.
    if (key.repeat) {
      event.preventDefault();
      return;
    }
    event.preventDefault();
    // Send now with what the box shows; the recipient chip and drafts are the ones on screen.
    const typed = key.target?.value;
    void send(typeof typed === "string" ? typed : undefined);
  };

  const permissions = members.flatMap((member) =>
    member.permissions.filter((permission) => !isPeerMessagePermission(permission)).map((permission) => ({ member, permission })),
  );
  const targets: { id: Target; label: string }[] = [
    { id: "all", label: "전체" },
    { id: "claude", label: "Claude" },
    ...(codexEnabled === false && !hasCodex ? [] : [{ id: "codex" as const, label: "Codex" }]),
  ];

  return (
    <View
      ref={rootRef}
      style={[styles.screen, keyboardOverlap > 0 && { paddingBottom: keyboardOverlap }]}
    >
      <View style={styles.header}>
        {members.length ? (
          members.map((member) => (
            <View key={member.id} style={styles.chip}>
              <View style={[styles.dot, { backgroundColor: statusColor(theme, member) }]} />
              <Text style={styles.chipText}>{`${member.title}${imported[member.id] ? " · 가져옴" : ""} · ${member.archived ? "보관됨" : member.status}`}</Text>
            </View>
          ))
        ) : !starting ? (
          <Text style={styles.meta}>{cleanup?.cleaned ? "정리했습니다. 다시 쓰려면 에이전트 준비를 누르세요." : "이 작업 공간에 에이전트가 없습니다."}</Text>
        ) : null}
        {starting ? (
          <Text style={styles.meta}>{members.length ? "나머지 에이전트를 준비하는 중입니다." : (codexEnabled ? "Claude와 Codex를 준비하는 중입니다. 1분 안팎 걸립니다." : "Claude를 준비하는 중입니다. 1분 안팎 걸립니다.")}</Text>
        ) : !complete && directory ? (
          <Pressable accessibilityRole="button" onPress={() => startMissing(true)} style={styles.chip}>
            <Text style={styles.chipText}>{members.length ? "빠진 에이전트 추가" : "에이전트 준비"}</Text>
          </Pressable>
        ) : null}
        {jobActive && cleanup?.job ? (
          <>
            <Text style={styles.meta}>{cleanup.job.message}</Text>
            {cleanup.job.state === "writing" ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => {
                  const id = cleanup.job?.id;
                  if (!id) return;
                  cancelCleanup({ jobId: id })
                    .then(() => refreshCleanup())
                    .catch((error: unknown) => toast.error(String(error)));
                }}
                style={styles.chip}
              >
                <Text style={styles.chipText}>{cleanup.job.keep ? "작성 취소" : "정리 취소"}</Text>
              </Pressable>
            ) : null}
          </>
        ) : members.length ? (
          <>
            <Pressable accessibilityRole="button" onPress={() => setCleaning("handoff")} style={styles.chip}>
              <Text style={styles.chipText}>인수인계</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => setCleaning("cleanup")} style={styles.chip}>
              <Text style={styles.chipText}>정리</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => setBranching(true)} style={styles.chip}>
              <Text style={styles.chipText}>분기</Text>
            </Pressable>
          </>
        ) : null}
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            pinned.current = true;
            setShowAll(!showAll);
          }}
          style={[styles.chip, showAll && styles.chipActive]}
        >
          <Text style={showAll ? styles.chipTextActive : styles.chipText}>{showAll ? "요약 보기로" : "전체 보기"}</Text>
        </Pressable>
      </View>
      {keyboardOverlap === 0 ? <UsagePanel usage={roomUsage} renewFailed={renewFailed} styles={styles} theme={theme} onRefresh={refreshUsage} /> : null}

      <ScrollView
        ref={scrollRef}
        style={styles.feed}
        contentContainerStyle={styles.feedContent}
        scrollEventThrottle={100}
        onScroll={({ nativeEvent }) => {
          const { contentOffset, layoutMeasurement, contentSize } = nativeEvent;
          scrollY.current = contentOffset.y;
          pinned.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 80;
          if (!pinned.current && contentOffset.y < LOAD_OLDER_WITHIN_PX) requestOlder();
        }}
        onLayout={({ nativeEvent: { layout } }) => {
          const previous = feedHeight.current;
          feedHeight.current = layout.height;
          if (pinned.current) scrollRef.current?.scrollToEnd({ animated: false });
          // Keeps the same lines above the composer when the keyboard opens or closes.
          else if (previous && previous !== layout.height) scrollRef.current?.scrollTo({ y: scrollY.current + previous - layout.height, animated: false });
        }}
        onContentSizeChange={(_width, height) => {
          contentHeight.current = height;
          if (prepending.current) {
            if (height > prepending.current.height) {
              scrollRef.current?.scrollTo({ y: prepending.current.y + height - prepending.current.height, animated: false });
              prepending.current = null;
            }
            return;
          }
          if (pinned.current) scrollRef.current?.scrollToEnd({ animated: false });
        }}
      >
        {hasOlder ? (
          <Pressable accessibilityRole="button" disabled={loadingOlder} onPress={requestOlder} style={styles.olderRow}>
            <Text style={styles.link}>{loadingOlder ? "이전 기록 불러오는 중..." : "이전 기록 더 보기"}</Text>
          </Pressable>
        ) : null}
        {feed.map((item) => (
          <FeedRow key={item.key} item={item} styles={styles} theme={theme} onOpen={setViewer} onOpenPdf={setPdfPath} />
        ))}
        {permissions.map(({ member, permission }) => (
          <PermissionCard key={permission.id} member={member} permission={permission} paseo={paseo} styles={styles} />
        ))}
      </ScrollView>

      <View style={styles.composer}>
        <View style={styles.drafts}>
          {targets.map(({ id, label }) => (
            <Pressable key={id} accessibilityRole="button" onPress={() => setTarget(id)} style={[styles.chip, target === id && styles.chipActive]}>
              <Text style={target === id ? styles.chipTextActive : styles.chipText}>{label}</Text>
            </Pressable>
          ))}
        </View>
        {drafts.length ? (
          <View style={styles.drafts}>
            {drafts.map((draft, index) => (
              <Pressable
                key={`${index}`}
                accessibilityRole="button"
                accessibilityLabel="첨부 제거"
                onPress={() => setDrafts((current) => current.filter((_, position) => position !== index))}
                style={styles.chip}
              >
                <Text style={styles.chipText} numberOfLines={1}>{`${draft.kind === "file" ? draft.file.name : draft.label}  ×`}</Text>
              </Pressable>
            ))}
          </View>
        ) : null}
        {sendProgress ? <Text style={styles.meta}>{sendProgress}</Text> : null}
        <View style={styles.composerRow}>
          {canPickFiles || canPickAndroidFiles() ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="파일 첨부"
              onPress={() =>
                void (canPickFiles ? pickFiles() : pickAndroidFiles())
                  .then(addFiles)
                  .catch((error: unknown) => toast.error(error instanceof Error ? error.message : String(error)))
              }
              style={styles.iconButton}
            >
              <Icon name="Paperclip" size={18} color={theme.colors.foreground} />
            </Pressable>
          ) : null}
          <Pressable accessibilityRole="button" accessibilityLabel="PC 파일 검색" onPress={() => setSearching(true)} style={styles.iconButton}>
            <Icon name="FolderSearch" size={18} color={theme.colors.foreground} />
          </Pressable>
          <TextInput
            value={text}
            onChangeText={setText}
            onKeyPress={onComposerKeyPress}
            multiline
            placeholder={!members.length ? "에이전트 준비 중…" : codexEnabled === false && !hasCodex ? "메시지" : "메시지 (@claude, @codex로 대상 지정)"}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={styles.input}
          />
          <Pressable accessibilityRole="button" accessibilityLabel="보내기" disabled={sending} onPress={() => void send()} style={[styles.iconButton, styles.sendButton]}>
            <Icon name="Send" size={18} color={theme.colors.accentForeground} />
          </Pressable>
        </View>
      </View>

      {viewer ? (
        <Modal open onOpenChange={(open) => !open && setViewer(null)} title="이미지">
          <Modal.Content>
            <Image source={{ uri: viewer }} style={styles.fullImage} resizeMode="contain" />
          </Modal.Content>
        </Modal>
      ) : null}
      {pdfPath ? <PdfViewer path={pdfPath} root={directory ?? null} styles={styles} onClose={() => setPdfPath(null)} /> : null}
      {cleaning ? (
        <CleanupModal
          mode={cleaning}
          candidates={all.filter((member) => member.workspaceId === workspaceId && (member.provider.startsWith("claude") || member.provider.startsWith("codex")))}
          current={members.map((member) => member.id)}
          workspaceId={workspaceId}
          defaultFolder={
            cleanup?.handoffFolder ?? cleanup?.defaultFolder ?? (directory ? `${directory}${directory.includes("\\") ? "\\" : "/"}handoffs` : "")
          }
          leftovers={cleanup?.leftovers ?? []}
          styles={styles}
          theme={theme}
          onStarted={(job) => {
            if (!job) return;
            watching.current.add(job.id);
            setCleanup((value) => ({
              cleaned: value?.cleaned ?? false,
              handoffFolder: value?.handoffFolder ?? null,
              defaultFolder: value?.defaultFolder ?? null,
              job,
              leftovers: value?.leftovers,
            }));
          }}
          onClose={() => setCleaning(null)}
        />
      ) : null}
      {branching ? (
        <BranchModal
          workspaceId={workspaceId}
          members={members}
          styles={styles}
          theme={theme}
          openWorkspace={navigation?.openWorkspace ? (id) => navigation.openWorkspace({ workspaceId: id }) : null}
          onClose={() => setBranching(false)}
        />
      ) : null}
      {searching ? (
        <PcFileSearch
          root={directory ?? ""}
          styles={styles}
          theme={theme}
          onClose={() => setSearching(false)}
          onView={(path) => {
            setSearching(false);
            setPdfPath(path);
          }}
          onChoose={(path, label) => {
            setDrafts((current) => [...current, { kind: "path", path, label }]);
            setSearching(false);
          }}
        />
      ) : null}
    </View>
  );
}
