import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import type {
  ThreadStructure,
  ThreadStructureVisibleTurnItem,
} from "@t3tools/client-runtime/state/models";

type Thread = { readonly projection: ThreadStructure } | null | undefined;

export function contextSnapshot(
  thread: Thread,
  items: ReadonlyArray<ThreadStructureVisibleTurnItem>,
) {
  if (!thread) return null;
  const { projection } = thread;
  const providerThread = projection.providerThreads.find(
    (entry) => entry.id === projection.thread.activeProviderThreadId,
  );
  const usage = latestProviderTurnTokenUsage(projection.providerTurns, projection, providerThread);
  return deriveLatestContextWindowSnapshot(items, usage, providerThread);
}

export const contextPercent = (
  thread: Thread,
  items: ReadonlyArray<ThreadStructureVisibleTurnItem>,
) => contextSnapshot(thread, items)?.usedPercentage ?? null;
