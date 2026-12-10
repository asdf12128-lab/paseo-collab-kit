import type { PluginServerContext } from "@getpaseo/plugin/server";
import { handleBranchStart, handleBranchState } from "./server/branch";
import { handleCleanupCancel, handleCleanupStart, handleCleanupState, handleSessionOrigins } from "./server/cleanup";
import { handleRenewClaudeLogin } from "./server/claude-login";
import { handleReadFileChunk, handleReadImage, handleSaveUpload, handleSearchFiles, handleUploadPart } from "./server/files";
import { handleRenderPdf } from "./server/pdf";
import { handleCollabSettings, handleStartCollab } from "./server/start-collab";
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
  saveUpload,
  searchFiles,
  sessionOrigins,
  startCollab,
  uploadPart,
} from "./shared/contracts";

export default function contribute(server: PluginServerContext) {
  server.handle(renewClaudeLogin, handleRenewClaudeLogin);
  server.handle(readImage, handleReadImage);
  server.handle(saveUpload, handleSaveUpload);
  server.handle(uploadPart, handleUploadPart);
  server.handle(searchFiles, handleSearchFiles);
  server.handle(startCollab, handleStartCollab);
  server.handle(collabSettings, handleCollabSettings);
  server.handle(renderPdf, handleRenderPdf);
  server.handle(readFileChunk, handleReadFileChunk);
  server.handle(sessionOrigins, handleSessionOrigins);
  server.handle(cleanupStart, handleCleanupStart);
  server.handle(cleanupState, handleCleanupState);
  server.handle(cleanupCancel, handleCleanupCancel);
  server.handle(branchStart, handleBranchStart);
  server.handle(branchState, handleBranchState);
  return () => {};
}
