import { createRootRequestAtoms } from "@t3tools/client-runtime/state/root-request";

import { environmentCatalog } from "./environmentCatalog.ts";
import { environmentPresentations } from "./environments.ts";
import { environmentThreadDetails } from "./threads.ts";

export const rootRequestAtoms = createRootRequestAtoms({
  connectionStateAtom: environmentCatalog.stateAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  threadStateAtom: environmentThreadDetails.stateAtom,
});
