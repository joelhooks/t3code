import { requireOptionalNativeModule } from "expo";
import { createJexCleanup, type JexNativeModule } from "./jexCleanupBridge";

export const jexCleanup = createJexCleanup(
  requireOptionalNativeModule<JexNativeModule>("T3JexCleanup"),
);
