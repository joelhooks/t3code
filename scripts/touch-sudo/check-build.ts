#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- reads a built app, synchronously
// Proves that an app built for a real phone has the native piece and not the simulator's key.
//   node scripts/touch-sudo/check-build.ts <path to T3Code.app>
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** From SudoSheet.swift. Without it the search below would prove nothing. */
export const PIECE = "Scroll through the whole command to approve it.";
/** From SudoSimulator.swift. */
export const SIMULATOR = "SIMULATOR, NO REAL KEY: ";

export const checkBuild = (app: string) => {
  const files = NodeFS.statSync(app).isDirectory()
    ? NodeFS.readdirSync(app, { recursive: true, encoding: "utf8" })
        .map((name) => NodePath.join(app, name))
        .filter((file) => NodeFS.statSync(file).isFile())
    : [app];
  const holding = (text: string) =>
    files.filter((file) => NodeFS.readFileSync(file).includes(Buffer.from(text)));
  const simulator = holding(SIMULATOR);
  if (simulator.length > 0)
    return { ok: false, say: `The simulator's key is in this build: ${simulator.join(", ")}` };
  const piece = holding(PIECE);
  return piece.length === 0
    ? { ok: false, say: "The native piece is not in this build, so this proves nothing." }
    : { ok: true, say: `The native piece is in ${piece.join(", ")}, without the simulator's key.` };
};

if (import.meta.main) {
  const app = process.argv[2];
  const { ok, say } =
    app === undefined ? { ok: false, say: "Name the built app." } : checkBuild(app);
  process.stdout.write(`${say}\n`);
  process.exitCode = ok ? 0 : 1;
}
