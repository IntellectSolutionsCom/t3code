import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { remainingPercent } from "./usageLimits.ts";
import { formatDuration } from "./usageLimitsCopy.ts";

const MINUTE = 60_000;
const STALE_MS = 30 * MINUTE;
const WARN_LEFT = 10;
const colors = {
  light: { weekly: "#8e51ff", session: "#00a896" },
  dark: { weekly: "#a684ff", session: "#00d5be" },
};

export type PickerTone = "weekly" | "session" | "warning" | "error" | "text";

/** A ring's or dot's colour: the fixed ring colours, or the surface's theme tone. */
export const pickerToneColor = (
  tone: PickerTone,
  appearance: "light" | "dark",
  theme: Record<"warning" | "error" | "text", string>,
) => (tone === "weekly" || tone === "session" ? colors[appearance][tone] : theme[tone]);

/** The thread's context share, or null without a percentage. Tones match Thread details. */
export function pickerContext(
  input: {
    readonly usedPercentage: number | null;
    readonly usedTokens?: number;
    readonly maxTokens?: number | null;
  } | null,
) {
  if (input?.usedPercentage == null) return null;
  const percent = Math.round(Math.max(0, Math.min(100, input.usedPercentage)));
  const tone: PickerTone = percent >= 90 ? "error" : percent >= 80 ? "warning" : "text";
  return { percent, tone, used: input.usedTokens ?? 0, max: input.maxTokens || null };
}

// Copies the per-driver rules of exhaustedUsageWindow (usageLimits.ts) and the server's
// windowLimitsModel (claudeUsageLimits.ts); re-check both at each rebase.
function appliesTo(driver: string, model: string, windows: readonly ServerProviderUsageWindow[]) {
  const hasPlanWindows = windows.some((w) => w.id === "primary" || w.id === "secondary");
  const token = model.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  return (window: ServerProviderUsageWindow) => {
    if (window.modelIds && !window.modelIds.includes(model)) return false;
    if (window.providerIds && !window.providerIds.includes(model.split("/")[0] ?? "")) return false;
    switch (driver) {
      case "claudeAgent":
        return !window.id.startsWith("seven_day_") || token.includes(window.id.slice(10));
      case "codex":
        return window.id !== "individual" || !hasPlanWindows;
      case "opencode":
        return !window.id.startsWith("go_") || model.startsWith("opencode-go/");
      default:
        return true;
    }
  };
}

function tightest(windows: readonly ServerProviderUsageWindow[], kind: string) {
  let best: { window: ServerProviderUsageWindow; left: number } | undefined;
  for (const window of windows) {
    if (window.kind !== kind) continue;
    const left = remainingPercent(window);
    if (!best || left < best.left) best = { window, left };
  }
  return best;
}

/** What is left of the selected model's week and session, or null when no fresh reading applies to it. */
export function pickerUsage(input: {
  readonly driver: string;
  readonly limits: ServerProviderUsageLimits | null | undefined;
  readonly model: string;
  readonly now: number;
}) {
  const { limits, now } = input;
  if (!limits || limits.unavailable) return null;
  const checkedAt = Date.parse(limits.checkedAt);
  if (!(now - checkedAt <= STALE_MS)) return null;
  const applies = appliesTo(input.driver, input.model, limits.windows);
  // A window whose reset has passed holds a figure from before it, so it is not counted.
  const windows = limits.windows.filter(
    (window) => applies(window) && !(window.resetsAt && Date.parse(window.resetsAt) <= now),
  );
  const weekly = tightest(windows, "weekly");
  const short = tightest(windows, "session");
  if (!weekly && !short) return null;
  return {
    ...(weekly ? { weekly } : {}),
    ...(short ? { short } : {}),
    checkedAt,
  };
}

type PickerUsage = NonNullable<ReturnType<typeof pickerUsage>>;
const ringTone = (ring: NonNullable<PickerUsage["weekly"]>, tone: PickerTone): PickerTone =>
  ring.left <= WARN_LEFT ? "warning" : tone;

/** The weekly ring outside, the session ring inside; `inset` is from the box edge to the stroke's centre. */
export const pickerRings = (usage: PickerUsage | null) =>
  usage
    ? [
        ...(usage.weekly
          ? [{ ...usage.weekly, tone: ringTone(usage.weekly, "weekly"), inset: 0.75, width: 1.5 }]
          : []),
        ...(usage.short
          ? [{ ...usage.short, tone: ringTone(usage.short, "session"), inset: 2.75, width: 1.25 }]
          : []),
      ]
    : [];

/** The tooltip's rows on web and the model sheet's on mobile; a row with a tone gets a dot, a
 * heading and a note are muted, and a note is indented under the dotted rows. */
export function pickerUsageRows(input: {
  readonly usage: PickerUsage | null;
  readonly context: ReturnType<typeof pickerContext>;
  readonly provider: string;
  readonly now: number;
  readonly formatTokens: (tokens: number) => string;
  readonly resolve?: MFunctionType;
}): { text: string; tone?: PickerTone; kind?: "heading" | "note" }[] {
  const { usage, context, now, resolve = mFallback } = input;
  const line = (ring: ReturnType<typeof pickerRings>[number]) => {
    const label = resolve(
      msg("{label}: {left}% left", { label: ring.window.label, left: ring.left }),
    );
    const reset = ring.window.resetsAt ? Date.parse(ring.window.resetsAt) : NaN;
    const text = Number.isFinite(reset)
      ? resolve(
          msg("{label} · resets in {duration}", {
            label,
            duration: formatDuration(reset - now, resolve),
          }),
        )
      : label;
    return { text, tone: ring.tone };
  };
  const readAgo = usage ? now - usage.checkedAt : 0;
  const used = context && resolve(msg("Context: {percent}% used", { percent: context.percent }));
  return [
    ...(usage
      ? [
          {
            text: resolve(msg("Account · {provider}", { provider: input.provider })),
            kind: "heading" as const,
          },
          ...pickerRings(usage).map(line),
          {
            kind: "note" as const,
            text:
              readAgo < MINUTE
                ? resolve(msg("Read just now", { $context: "when usage limits were last read" }))
                : resolve(
                    msg("Read {duration} ago", { duration: formatDuration(readAgo, resolve) }),
                  ),
          },
        ]
      : []),
    ...(context && used
      ? [
          { text: resolve(msg("This thread")), kind: "heading" as const },
          {
            text: context.max
              ? resolve(
                  msg("{used} · {tokens} of {max}", {
                    used,
                    tokens: input.formatTokens(context.used),
                    max: input.formatTokens(context.max),
                  }),
                )
              : used,
            tone: context.tone,
          },
        ]
      : []),
  ];
}
