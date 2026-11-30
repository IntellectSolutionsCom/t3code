import type { ScopedThreadRef } from "@t3tools/contracts";
import {
  deriveLatestContextWindowSnapshot,
  latestProviderTurnTokenUsage,
} from "@t3tools/client-runtime/state/context-window";
import {
  pickerContext,
  pickerRings,
  pickerToneColor,
  pickerUsage,
  pickerUsageRows,
  type PickerTone,
} from "@t3tools/shared/picker-usage";
import { useMessages } from "gt-react";
import { ProviderInstanceIcon } from "../components/chat/ProviderInstanceIcon";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../components/ui/tooltip";
import { cn } from "../lib/utils";
import { useNowMinute } from "../hooks/useNowMinute";
import { useRenderedAppearance } from "../hooks/useTheme";
import { formatContextWindowTokens } from "../lib/contextWindow";
import {
  resolveThreadDetailRef,
  useQuietThreadProjection,
  useQuietThreadShell,
  useQuietThreadVisibleTurnItems,
} from "../state/entities";
import type { ProviderInstanceEntry } from "../providerInstances";

const theme = { warning: "var(--warning)", error: "var(--error)", text: "var(--foreground)" };

/** Rings the picker's provider icon with the week and session left, and fills it with the thread's context. */
export function ProviderUsageArc(props: {
  readonly entry: ProviderInstanceEntry;
  readonly model: string;
  readonly thread: ScopedThreadRef | null | undefined;
}) {
  const m = useMessages();
  const appearance = useRenderedAppearance();
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const shell = useQuietThreadShell(props.thread ?? null);
  const ref = resolveThreadDetailRef(props.thread ?? null, {
    shellExists: shell !== null,
    waitForShell: true,
  });
  const projection = useQuietThreadProjection(ref)?.projection;
  const items = useQuietThreadVisibleTurnItems(ref);
  const providerThread = projection?.providerThreads.find(
    (thread) => thread.id === projection.thread.activeProviderThreadId,
  );
  const context = pickerContext(
    projection
      ? deriveLatestContextWindowSnapshot(
          items,
          latestProviderTurnTokenUsage(projection.providerTurns, projection, providerThread),
          providerThread,
        )
      : null,
  );
  const { driver, usageLimits } = props.entry.snapshot;
  const usage = pickerUsage({ driver, limits: usageLimits, model: props.model, now });
  if (!usage && !context) return null;
  const color = (tone: PickerTone) => pickerToneColor(tone, appearance, theme);
  const rows = pickerUsageRows({
    usage,
    context,
    provider: props.entry.displayName,
    now,
    formatTokens: formatContextWindowTokens,
    resolve: m,
  });
  return (
    <>
      {context?.percent ? (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-40 overflow-hidden rounded-full"
          style={{ clipPath: `inset(${100 - context.percent}% 0 0)` }}
        >
          <span
            className="absolute inset-0 rounded-full"
            style={{ background: color(context.tone) }}
          />
          <span
            className="absolute inset-0"
            style={{ filter: appearance === "dark" ? "brightness(0)" : "brightness(0) invert(1)" }}
          >
            <ProviderInstanceIcon
              driverKind={props.entry.driverKind}
              displayName={props.entry.displayName}
              accentColor={props.entry.accentColor}
              acpRegistryAgentId={props.entry.acpRegistryAgentId}
              acpRegistryIconUrl={props.entry.acpRegistryIconUrl}
              className="size-4"
              iconClassName="size-4"
            />
          </span>
        </span>
      ) : null}
      <Tooltip>
        <TooltipTrigger render={<span className="absolute -inset-1 z-40 flex" />}>
          <svg
            data-composer-control-icon
            aria-hidden="true"
            viewBox="0 0 24 24"
            className="size-6 -rotate-90"
          >
            {pickerRings(usage).map((ring) => (
              <g key={ring.inset} fill="none" stroke={color(ring.tone)} strokeWidth={ring.width}>
                <circle
                  cx="12"
                  cy="12"
                  r={12 - ring.inset}
                  strokeOpacity={ring.tone === "warning" ? 0.35 : 0.18}
                />
                <circle
                  cx="12"
                  cy="12"
                  r={12 - ring.inset}
                  pathLength={100}
                  strokeDasharray={`${ring.left} 100`}
                />
              </g>
            ))}
          </svg>
        </TooltipTrigger>
        <TooltipPopup side="top">
          {rows.map((row) => (
            <div
              key={row.text}
              className={cn(
                row.kind && "text-muted-foreground",
                row.kind === "heading" && "font-medium not-first:mt-1",
                row.kind === "note" && "ps-3",
              )}
            >
              {row.tone ? <span style={{ color: color(row.tone) }}>● </span> : null}
              {row.text}
            </div>
          ))}
        </TooltipPopup>
      </Tooltip>
    </>
  );
}
