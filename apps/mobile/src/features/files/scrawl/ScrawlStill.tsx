import { Image } from "expo-image";
import { useState } from "react";

import {
  ScrawlCanvas,
  type ScrawlCanvasProps,
  type ScrawlCapture,
  type ScrawlTool,
} from "./ScrawlCanvas";

export function ScrawlStill({
  source,
  ...props
}: Pick<ScrawlCanvasProps, "ref" | "onReady" | "onChange" | "onLimit"> & {
  readonly source: ScrawlCapture;
  readonly tool: Exclude<ScrawlTool, "scroll">;
}) {
  const [displayed, setDisplayed] = useState(false);
  return (
    <ScrawlCanvas {...props} active still={source} loaded={displayed}>
      {() => (
        <Image
          source={{ uri: source.uri }}
          style={{ flex: 1 }}
          pointerEvents="none"
          contentFit="fill"
          cachePolicy="none"
          onDisplay={() => setDisplayed(true)}
          onError={() => {
            if (!displayed) props.onReady(false);
            setDisplayed(false);
          }}
        />
      )}
    </ScrawlCanvas>
  );
}
