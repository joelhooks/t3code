import * as Context from "effect/Context";

/**
 * A tool's own answer to a call with arguments it does not list, such as names it had before. When it
 * has none, the call gets the general one.
 */
export const ArgumentHelp = Context.Reference<
  (input: Readonly<Record<string, unknown>>) => string | undefined
>("t3/mcp/ArgumentHelp", { defaultValue: () => () => undefined });
