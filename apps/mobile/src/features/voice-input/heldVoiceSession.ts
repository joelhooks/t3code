import * as Option from "effect/Option";
import type * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";
import { voiceInputAtom } from "./VoiceInputProvider";

/** Looked up, not read: reading would create a recorder for someone who never dictated. */
export function heldVoiceSession() {
  const held = appAtomRegistry.getNodes().get(voiceInputAtom)?.valueOption() as
    | Option.Option<Atom.Type<typeof voiceInputAtom>>
    | undefined;
  return held && Option.isSome(held) ? held.value.session : null;
}
