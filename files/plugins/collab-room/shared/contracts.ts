import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const readImage = defineRpc({
  name: "room.read-image",
  input: z.object({ path: z.string() }),
  output: z.object({ mimeType: z.string(), base64: z.string() }),
});

export const saveUpload = defineRpc({
  name: "room.save-upload",
  input: z.object({ fileName: z.string(), mimeType: z.string(), base64: z.string() }),
  output: z.object({
    id: z.string(),
    fileName: z.string(),
    mimeType: z.string(),
    size: z.number(),
    path: z.string(),
  }),
});

// Big attachments go up in parts so no single message nears Paseo's 32 MiB limit or strains the relay.
// Parts must arrive in order; the last one (offset + bytes = total) finishes the file.
export const uploadPart = defineRpc({
  name: "room.upload-part",
  input: z.object({
    uploadId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/),
    fileName: z.string(),
    mimeType: z.string(),
    offset: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    base64: z.string(),
  }),
  output: z.object({
    done: z.boolean(),
    received: z.number(),
    saved: z
      .object({ id: z.string(), fileName: z.string(), mimeType: z.string(), size: z.number(), path: z.string() })
      .optional(),
  }),
});

export const renewClaudeLogin = defineRpc({
  name: "room.renew-claude-login",
  input: z.object({}),
  output: z.object({ renewed: z.boolean() }),
});

export const searchFiles = defineRpc({
  name: "room.search-files",
  input: z.object({ root: z.string(), query: z.string() }),
  output: z.object({
    items: z.array(z.object({ path: z.string(), relative: z.string(), size: z.number() })),
  }),
});

export const startCollab = defineRpc({
  name: "room.start-collab",
  input: z.object({
    project: z.string(),
    workspaceId: z.string(),
    task: z.string().optional(),
    claudeId: z.string().optional(),
    codexId: z.string().optional(),
    // true when the owner pressed the button; automatic pairing is refused in a cleaned workspace.
    manual: z.boolean().optional(),
  }),
  output: z.object({ started: z.boolean(), reason: z.string().optional(), held: z.boolean().optional() }),
});

// Whether this install pairs Claude with Codex (collab.json in the install folder).
export const collabSettings = defineRpc({
  name: "room.collab-settings",
  input: z.object({}),
  output: z.object({ codex: z.boolean() }),
});

export const renderPdf = defineRpc({
  name: "room.render-pdf",
  input: z.object({ path: z.string(), root: z.string().optional() }),
  output: z.object({
    pages: z.array(z.object({ path: z.string(), width: z.number(), height: z.number() })),
    total: z.number(),
    file: z.string(),
  }),
});

// One slice of a PC file, for saving big files (APKs) on the phone without holding them in memory.
export const readFileChunk = defineRpc({
  name: "room.read-file-chunk",
  // `version` identifies this host and the file's size and modified time. With `expectVersion` the read
  // fails if the file changed since then, so a resumed save never mixes two versions.
  input: z.object({
    path: z.string(),
    offset: z.number().int().nonnegative(),
    length: z.number().int().positive(),
    expectVersion: z.string().optional(),
  }),
  output: z.object({ base64: z.string(), size: z.number(), version: z.string() }),
});

// Who started each agent's real transcript: "imported" (it existed before Paseo created the agent, or
// another app made it) and, with full, "continued" (written outside Paseo). Reads local files only.
export const sessionOrigins = defineRpc({
  name: "room.session-origins",
  input: z.object({ ids: z.array(z.string()), full: z.boolean().optional() }),
  output: z.object({
    items: z.array(
      z.object({ id: z.string(), transcript: z.string().nullable(), imported: z.boolean().nullable(), continued: z.boolean().nullable() }),
    ),
  }),
});

const cleanupJob = z
  .object({
    id: z.string(),
    state: z.enum(["writing", "deleting", "done", "failed", "cancelled"]),
    message: z.string(),
    handoffFile: z.string().nullable(),
    agentIds: z.array(z.string()),
    keep: z.boolean().optional(),
  })
  .nullable();

// Removes peers from Paseo's list (their transcripts stay), optionally after they write a handoff.
export const cleanupStart = defineRpc({
  name: "room.cleanup-start",
  input: z.object({
    workspaceId: z.string(),
    agents: z.array(z.object({ id: z.string(), title: z.string(), provider: z.string() })),
    handoff: z.boolean(),
    folder: z.string().optional(),
    // Finish with a handoff a cut cleanup already wrote (its marker file name); no prompt is sent.
    existingMarker: z.string().optional(),
    // "인수인계만 작성": write the handoff and keep the agents (no removal).
    keepAgents: z.boolean().optional(),
  }),
  output: z.object({ started: z.boolean(), reason: z.string().optional(), job: cleanupJob }),
});

export const cleanupState = defineRpc({
  name: "room.cleanup-state",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({
    cleaned: z.boolean(),
    handoffFolder: z.string().nullable(),
    defaultFolder: z.string().nullable().optional(),
    job: cleanupJob,
    leftovers: z.array(z.object({ marker: z.string(), file: z.string() })).optional(),
  }),
});

export const cleanupCancel = defineRpc({
  name: "room.cleanup-cancel",
  input: z.object({ jobId: z.string() }),
  output: z.object({ cancelled: z.boolean() }),
});

// "분기": copies both peers' sessions (native Claude/Codex fork) into a new collab room.
const branchJob = z
  .object({
    id: z.string(),
    state: z.enum(["running", "done", "failed"]),
    message: z.string(),
    workspaceId: z.string().nullable(),
  })
  .nullable();

export const branchStart = defineRpc({
  name: "room.branch-start",
  input: z.object({ workspaceId: z.string(), claudeId: z.string().optional(), codexId: z.string().optional() }),
  output: z.object({ started: z.boolean(), reason: z.string().optional(), job: branchJob }),
});

export const branchState = defineRpc({
  name: "room.branch-state",
  input: z.object({ workspaceId: z.string() }),
  output: z.object({ job: branchJob }),
});
