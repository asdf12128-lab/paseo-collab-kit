// Per-workspace flags shared by peer creation (start-collab) and cleanup, so the two never overlap.
const starting = new Map<string, number>();
const cleaning = new Set<string>();

// The guard is released when New-Collab exits; this is only a backstop if that event never arrives
// (it can wait up to 5 minutes per peer, plus briefing).
const START_BLOCK_MS = 30 * 60 * 1000;

export function isStarting(workspaceId: string): boolean {
  return Date.now() - (starting.get(workspaceId) ?? 0) < START_BLOCK_MS;
}

export function markStarting(workspaceId: string): void {
  starting.set(workspaceId, Date.now());
}

export function doneStarting(workspaceId: string): void {
  starting.delete(workspaceId);
}

export function isCleaning(workspaceId: string): boolean {
  return cleaning.has(workspaceId);
}

export function markCleaning(workspaceId: string): void {
  cleaning.add(workspaceId);
}

export function doneCleaning(workspaceId: string): void {
  cleaning.delete(workspaceId);
}
