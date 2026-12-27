// Avoid RN/navigation imports so node checks do not load their untranspiled Flow.

export type NativeTopScrollEdgeEffect = "automatic" | "soft";
export type NativeHeaderScrollEdgeEffects = {
  readonly top: NativeTopScrollEdgeEffect;
  readonly bottom: "hidden";
  readonly left: "hidden";
  readonly right: "hidden";
};

export function nativeHeaderScrollEdgeEffects(
  os: string,
  version: number | string,
): NativeHeaderScrollEdgeEffects {
  const [majorPart, minorPart = "0"] = String(version).split(".");
  const major = Number.parseInt(majorPart ?? "", 10);
  const minor = Number.parseInt(minorPart, 10);
  // Avoid forcing soft edges on iOS 27.3+ as a precaution for pingdotgg/t3code#57217.
  const useSoftEdge = os === "ios" && (major === 26 || (major === 27 && minor < 3));
  return {
    top: useSoftEdge ? "soft" : "automatic",
    bottom: "hidden",
    left: "hidden",
    right: "hidden",
  };
}
