import { useAtomValue } from "@effect/atom-react";
import { MaskedView } from "@expo/ui/community/masked-view";
import type { EnvironmentId, ModelSelection, ServerProvider } from "@t3tools/contracts";
import {
  pickerContext,
  pickerRings,
  pickerToneColor,
  pickerUsage,
  pickerUsageRows,
  type PickerTone,
} from "@t3tools/shared/picker-usage";
import { formatTokens } from "@t3tools/shared/usageFormat";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react-native";
import { useContext, type ReactNode } from "react";
import { View } from "react-native";
import Svg, { Circle } from "react-native-svg";

import { ProviderIcon } from "../components/ProviderIcon";
import { AppText as Text } from "../components/ui/AppText";
import { useAppearancePreferences } from "../features/settings/appearance/AppearancePreferencesProvider";
import { NativeSessionThread } from "../features/threads/ThreadNativeSessionRows";
import { cn } from "../lib/cn";
import { useNowMinuteMs } from "../lib/clock";
import type { ModelOption } from "../lib/modelOptions";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadDetails } from "../state/threads";
import { contextSnapshot } from "./contextPercent";

const noThread = Atom.make(null);
const noItems = Atom.make([]);

const usageOf = (provider: ServerProvider | undefined, model: string | undefined, now: number) =>
  provider && model
    ? pickerUsage({ driver: provider.driver, limits: provider.usageLimits, model, now })
    : null;

function useToneColor() {
  const { themeAppearance, themeVariables } = useAppearancePreferences();
  const theme = {
    warning: themeVariables["--color-warning-foreground"],
    error: themeVariables["--color-danger-foreground"],
    text: themeVariables["--color-foreground"],
  };
  return (tone: PickerTone) => pickerToneColor(tone, themeAppearance, theme);
}

/** Rings the composer pill's provider icon with the week and session left, and fills it with the thread's context. */
export function ProviderUsageRing(props: {
  readonly provider: ServerProvider | undefined;
  readonly model: string | undefined;
  readonly icon: ModelOption | null | undefined;
  readonly contextPercent: number | null;
  readonly size: number;
  readonly children: ReactNode;
}) {
  const color = useToneColor();
  const dark = useAppearancePreferences().themeAppearance === "dark";
  const usage = usageOf(props.provider, props.model, useNowMinuteMs());
  const context = pickerContext({ usedPercentage: props.contextPercent });
  const { size } = props;
  const box = size + 8;
  const layer = { position: "absolute", width: size, height: size, bottom: 0 } as const;
  return (
    <View style={{ width: box, height: size, alignItems: "center" }}>
      {props.children}
      {context?.percent ? (
        <View
          pointerEvents="none"
          style={{ ...layer, left: 4, height: `${context.percent}%`, overflow: "hidden" }}
        >
          <View
            style={{ ...layer, borderRadius: size / 2, backgroundColor: color(context.tone) }}
          />
          <MaskedView
            style={layer}
            maskElement={
              <ProviderIcon
                iconUrl={props.icon?.providerIconUrl}
                provider={props.icon?.providerDriver}
                size={size}
              />
            }
          >
            <View style={{ flex: 1, backgroundColor: dark ? "#000" : "#fff" }} />
          </MaskedView>
        </View>
      ) : null}
      <Svg
        pointerEvents="none"
        width={box}
        height={box}
        style={{ position: "absolute", top: -4, transform: [{ rotate: "-90deg" }] }}
      >
        {pickerRings(usage).map((ring) => {
          const r = box / 2 - ring.inset;
          const circle = { cx: box / 2, cy: box / 2, r, fill: "none", stroke: color(ring.tone) };
          return [
            <Circle
              key="track"
              {...circle}
              strokeWidth={ring.width}
              strokeOpacity={ring.tone === "warning" ? 0.35 : 0.18}
            />,
            <Circle
              key="arc"
              {...circle}
              strokeWidth={ring.width}
              strokeDasharray={[(2 * Math.PI * r * ring.left) / 100, 2 * Math.PI * r]}
            />,
          ];
        })}
      </Svg>
    </View>
  );
}

/** The web tooltip's rows, shown under the selected model in the model sheet. */
export function ProviderUsageLines(props: {
  readonly environmentId: EnvironmentId;
  readonly selection: ModelSelection;
}) {
  const m = useMessages();
  const color = useToneColor();
  const now = useNowMinuteMs();
  const ref = useContext(NativeSessionThread);
  const thread = useAtomValue(ref ? environmentThreadDetails.quietThreadAtom(ref) : noThread);
  const items = useAtomValue(
    ref ? environmentThreadDetails.quietVisibleTurnItemsAtom(ref) : noItems,
  );
  const providers = useAtomValue(environmentServerConfigsAtom).get(props.environmentId)?.providers;
  const provider = providers?.find((entry) => entry.instanceId === props.selection.instanceId);
  const usage = usageOf(provider, props.selection.model, now);
  const context = pickerContext(contextSnapshot(thread, items));
  if (!usage && !context) return null;
  const rows = pickerUsageRows({
    usage,
    context,
    provider: provider?.displayName ?? "",
    now,
    formatTokens,
    resolve: m,
  });
  return (
    <View>
      {rows.map((row) => (
        <Text
          key={row.text}
          className={cn(
            "text-xs text-foreground-muted",
            row.kind === "heading" && "font-t3-medium",
            row.kind === "note" && "pl-3",
          )}
        >
          {row.tone ? <Text style={{ color: color(row.tone) }}>● </Text> : null}
          {row.text}
        </Text>
      ))}
    </View>
  );
}
