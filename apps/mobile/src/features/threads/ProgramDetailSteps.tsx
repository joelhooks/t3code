import type { ProgramDetail } from "@t3tools/client-runtime/work-log/program-detail";
import { T } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { cn } from "../../lib/cn";

/** What a program did and why it stopped. The row draws the code and raw result while `rawOpen`. */
export function ProgramDetailSteps(props: {
  readonly detail: ProgramDetail;
  readonly rawOpen: boolean;
  readonly onToggleRaw: () => void;
}) {
  const { steps, error } = props.detail;
  return (
    <View className="gap-1">
      {/* oxlint-disable react/no-array-index-key -- A finished program's steps never move. */}
      {steps.map(({ text, failed }, index) => (
        <Text
          key={index}
          selectable
          className={cn(
            "text-xs leading-normal",
            failed ? "text-danger-foreground" : "text-foreground",
          )}
        >
          {text}
        </Text>
      ))}
      {/* oxlint-enable react/no-array-index-key */}
      {error === null ? null : (
        <Text selectable className="text-xs leading-normal text-danger-foreground">
          {error}
        </Text>
      )}
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.rawOpen }}
        hitSlop={8}
        onPress={props.onToggleRaw}
        className="self-start py-1 active:opacity-70"
      >
        <Text className="text-xs leading-normal text-foreground-muted">
          {props.rawOpen ? <T>Hide code and raw result</T> : <T>Show code and raw result</T>}
        </Text>
      </Pressable>
    </View>
  );
}
