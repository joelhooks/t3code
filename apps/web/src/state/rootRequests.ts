import { createRootRequestAtoms } from "@t3tools/client-runtime/state/root-request";

import { environmentCatalog } from "../connection/catalog";
import { environmentPresentations } from "./presentation";
import { environmentThreadDetails } from "./threads";

export const rootRequestAtoms = createRootRequestAtoms({
  connectionStateAtom: environmentCatalog.stateAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  threadStateAtom: environmentThreadDetails.stateAtom,
});
