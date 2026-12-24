/** The program that hands out the GitHub app's tokens for agents' work. */
export const AGENT_GITHUB_SETTING = "T3CODE_AGENT_GITHUB_CREDENTIAL_COMMAND";
/**
 * Names the JSON file that says what the generic rules for a public push cannot, on a server whose
 * agents push as a GitHub app. Without a usable one, nothing is pushed for them to a public
 * repository.
 */
export const PUSH_RULES_SETTING = "T3CODE_AGENT_GITHUB_PUSH_RULES";

/**
 * Unsets what only the server acts on, for a program an agent has a say in. Undefined rather than
 * left out, since a launch that extends the server's environment adds what is missing.
 */
export const unsetServerOnlyVariables = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    [AGENT_GITHUB_SETTING, PUSH_RULES_SETTING]
      .filter((name) => environment[name] !== undefined)
      .map((name) => [name, undefined]),
  );
