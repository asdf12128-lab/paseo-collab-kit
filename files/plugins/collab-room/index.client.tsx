import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BinaryFilePanel, CollabRoom, PdfFilePanel } from "./client/room";

export default function contribute(client: PluginClientContext) {
  client.addWorkspacePanel({
    id: "room",
    title: "협업방",
    icon: "MessagesSquare",
    context: "workspace",
    Component: CollabRoom,
  });
  // Paseo's own file viewer shows a PDF only as a download button.
  client.addFilePanel({
    id: "pdf",
    title: "PDF 보기",
    icon: "FileText",
    files: { extensions: ["pdf"] },
    Component: PdfFilePanel,
  });
  // Files Paseo shows only as "binary": save them straight to the phone instead of the share sheet.
  client.addFilePanel({
    id: "save-to-phone",
    title: "휴대폰에 저장",
    icon: "Download",
    files: { extensions: ["apk", "aab", "zip", "7z", "rar", "gz", "docx", "xlsx", "pptx", "hwp", "hwpx", "mp4", "mov", "mkv", "mp3", "m4a", "wav"] },
    Component: BinaryFilePanel,
  });
  client.addCommandCenterItem({
    id: "open-room",
    title: "협업방 열기",
    icon: "MessagesSquare",
    context: "workspace",
    onSelect({ openPanel }) {
      openPanel("room");
    },
  });
  client.addSlashCommand({
    name: "room",
    description: "협업방 열기 (Claude, Codex)",
    argumentHint: "",
    context: "workspace",
    onSubmit({ openPanel }) {
      openPanel("room");
    },
  });
  return () => {};
}
