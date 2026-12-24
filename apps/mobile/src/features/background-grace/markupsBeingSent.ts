import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../../state/atom-registry";

/** Page markups go straight to the server, past the outbox that saves other messages. */
export const markupsBeingSentAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:background-grace:markups-being-sent"),
);

export async function whileSendingMarkup<A>(delivery: Promise<A>): Promise<A> {
  appAtomRegistry.update(markupsBeingSentAtom, (count) => count + 1);
  try {
    return await delivery;
  } finally {
    appAtomRegistry.update(markupsBeingSentAtom, (count) => count - 1);
  }
}
