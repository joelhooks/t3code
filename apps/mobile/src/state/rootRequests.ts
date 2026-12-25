import { createRootRequestAtoms } from "@t3tools/client-runtime/state/root-request";
import * as Atom from "effect/reactivity/Atom";
import { AppState } from "react-native";

import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "./presentation";
import { environmentThreadDetails } from "./threads";

const leftAtAtom = Atom.make<number | null>((get) => {
  const subscription = AppState.addEventListener("change", (state) => {
    if (state === "background") get.setSelf(Date.now());
  });
  get.addFinalizer(() => subscription.remove());
  return null;
}).pipe(Atom.withLabel("mobile:left-at"));

export const rootRequestAtoms = createRootRequestAtoms({
  connectionStateAtom: environmentCatalog.stateAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  threadStateAtom: environmentThreadDetails.stateAtom,
  leftAtAtom,
});
