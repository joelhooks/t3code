import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import { requireOptionalNativeModule } from "expo";

import type { TouchSudo, TouchSudoKey, TouchSudoResult } from "./touchSudoTypes";

/** The native piece in modules/t3-touch-sudo. It takes the request's bytes and shows them itself. */
interface TouchSudoNativeModule {
  isAvailable(): Promise<boolean>;
  getKey(): Promise<TouchSudoKey | null>;
  makeKey(): Promise<string | null>;
  confirmMachine(id: string, name: string): Promise<string | null>;
  forgetKey(): Promise<string | null>;
  approve(bytes: Uint8Array): Promise<TouchSudoResult>;
}

const native = requireOptionalNativeModule<TouchSudoNativeModule>("T3TouchSudo");

/** Null in a build without the native piece, which ships only once somebody has read it. */
export const touchSudo: TouchSudo | null =
  native === null
    ? null
    : {
        isAvailable: () => native.isAvailable(),
        getKey: () => native.getKey(),
        makeKey: () => native.makeKey(),
        confirmMachine: (id, name) => native.confirmMachine(id, name),
        forgetKey: () => native.forgetKey(),
        approve: async (request) => {
          const bytes = Base64.decode(request);
          return Result.isSuccess(bytes) ? native.approve(bytes.success) : { refusal: "malformed" };
        },
      };
