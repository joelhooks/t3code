import { relayIcons } from "@t3tools/client-runtime/relay-icons";
import Svg, { Path } from "react-native-svg";
import { withUniwind } from "uniwind";

const ThemedSvg = withUniwind(Svg);

function relayIcon(name: keyof typeof relayIcons) {
  return function RelayIcon({
    size = 20,
    colorClassName,
  }: {
    size?: number;
    colorClassName?: string;
  }) {
    return (
      <ThemedSvg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        colorClassName={colorClassName}
        accessible={false}
      >
        <Path {...relayIcons[name]} fill="currentColor" />
      </ThemedSvg>
    );
  };
}

export const RelayCrownIcon = relayIcon("Crown");
export const RelayMailIcon = relayIcon("Mail");
export const RelayAskIcon = relayIcon("Ask");
export const RelayQuietIcon = relayIcon("Quiet");
export const RelayReplyIcon = relayIcon("Reply");
export const RelayReplyAllIcon = relayIcon("ReplyAll");
export const RelayDigestIcon = relayIcon("Digest");
export const RelayAckIcon = relayIcon("Ack");
