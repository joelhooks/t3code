import type { AwakesArmInput } from "@t3tools/contracts/awakes";

import { checkPublicPush, publicPushRules } from "../sourceControl/publicPushRules.ts";

const secretRules = publicPushRules().filter(({ secret }) => secret);
const shaped = checkPublicPush(secretRules);
/** The rule for keys without a shape of their own, which goes by the name before them. */
const named = checkPublicPush(secretRules.filter(({ inFile }) => inFile !== undefined));

/** That rule expects a settings file's lines, and a command can set a variable anywhere in one. */
const assignmentsIn = (text: string): ReadonlyArray<string> =>
  [...text.split("\n"), ...text.split(/[\s;&|()?]+/u)]
    .map((piece) => piece.replace(/^(?:--?[a-z-]+=)?["'`]*/u, ""))
    .filter((piece) => piece.includes("="));

/** `DEPLOY_KEY=~/.ssh/deploy` says where a secret is, which is what a watch should do. */
const namesFile = (assignment: string): boolean =>
  /^[^=]*=\s*["']?(?:(?:~|\.{1,2})\/|\/[\w.@-]+\/)[\w.@/-]*(?:["'\s]|$)/u.test(assignment);

const secretIn = (text: string): string | undefined => {
  const [found] = shaped.message("", text);
  if (found !== undefined) return found.why;
  return assignmentsIn(text).some(
    (piece) => !namesFile(piece) && named.addedLine("", ".env", 0, piece).length > 0,
  )
    ? "a secret set as a variable's value"
    : undefined;
};

type Field = readonly [name: string, text: string | undefined];

const machineFields = ({
  machine,
}: Extract<AwakesArmInput, { action: "machine" }>): ReadonlyArray<Field> => {
  const states = Object.entries(machine.states);
  const sensors = Object.entries(machine.sensors);
  return [
    // First, since the fields after these are called by them.
    ["machine.initial", machine.initial],
    ...sensors.map(([name]): Field => ["machine.sensors", name]),
    ...states.flatMap(([name, { on, after }]): ReadonlyArray<Field> => [
      ["machine.states", name],
      ...Object.entries(on ?? {})
        .flat()
        .map((text): Field => ["machine.states", text]),
      ["machine.states", after?.target],
    ]),
    ...sensors.map(([name, { condition }]): Field => [
      `machine.sensors.${name}.condition`,
      condition,
    ]),
    ...states.flatMap(([name, { entry }]) =>
      (entry ?? []).map((action, index): Field => [
        `machine.states.${name}.entry[${index}]`,
        "wake" in action ? action.wake : action.notify,
      ]),
    ),
  ];
};

/**
 * Why a watch may not be armed with this text, if any of it looks like a credential: T3 Code saves
 * it and shows it. Names the field and the kind of secret, and never repeats the text.
 */
export const secretRefusal = (input: AwakesArmInput): string | undefined => {
  const fields: ReadonlyArray<Field> = [
    ["label", input.label],
    ["cwd", input.cwd],
    ...(input.action === "machine"
      ? machineFields(input)
      : ([
          ["command", input.command],
          ["instruction", input.instruction],
        ] as const)),
  ];
  for (const [field, text] of fields) {
    const kind = text === undefined ? undefined : secretIn(text);
    if (kind === undefined) continue;
    return `\`${field}\` looks like it contains ${kind}, so the watch was not armed. T3 Code saves this text and shows it in the thread. Leave the secret out and read it at run time: a command can get it from a secret store or a private file, and an instruction can say where it is kept.`;
  }
  return undefined;
};
