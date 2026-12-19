import { relayIcons } from "@t3tools/client-runtime/relay-icons";
import type { SVGProps } from "react";

function relayIcon(name: keyof typeof relayIcons) {
  return function RelayIcon(props: SVGProps<SVGSVGElement>) {
    return (
      <svg viewBox="0 0 24 24" width="1em" height="1em" aria-hidden="true" {...props}>
        <path {...relayIcons[name]} fill="currentColor" />
      </svg>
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
