/** The program that hands out the GitHub app's tokens for agents' work. */
export const AGENT_GITHUB_SETTING = "T3CODE_AGENT_GITHUB_CREDENTIAL_COMMAND";
/**
 * Names the JSON file that says what the generic rules for a public push cannot, on a server whose
 * agents push as a GitHub app. Without a usable one, nothing is pushed for them to a public
 * repository.
 */
export const PUSH_RULES_SETTING = "T3CODE_AGENT_GITHUB_PUSH_RULES";
/** What the server signs in to the decision inbox with, where it speaks for the person. */
const DECISION_INBOX_LOGIN = [
  "T3CODE_DECISION_INBOX_TOKEN",
  "T3CODE_DECISION_INBOX_ACCESS_CLIENT_ID",
  "T3CODE_DECISION_INBOX_ACCESS_CLIENT_SECRET",
  "T3CODE_DECISION_INBOX_SIDE_CHAT_SECRET",
];
/**
 * Where the person's inbox and phone alerts are. An agent that starts T3 Code to test it would
 * otherwise read and answer the real inbox, and put its made-up threads on the person's phone.
 */
const PERSONAL_SERVICES = [
  "T3CODE_DECISION_INBOX_URL",
  "T3CODE_DECISION_INBOX_COMMAND",
  "T3CODE_DECISION_INBOX_FILE",
  "T3CODE_DECISION_INBOX_ANSWERS_FILE",
  "T3CODE_DECISION_INBOX_ANSWER_COMMAND",
  "T3CODE_AGENT_AWARENESS_MIRROR_URL",
];
/**
 * Where this server listens. A test server that took them over would be open to the same network,
 * and keep the real one from starting again. `t3` reads the address from the T3 home instead.
 */
const ADDRESS = ["T3CODE_PORT", "T3CODE_HOST", "T3CODE_LAN"];
export const SERVER_ONLY_VARIABLES = [
  AGENT_GITHUB_SETTING,
  PUSH_RULES_SETTING,
  ...DECISION_INBOX_LOGIN,
  ...PERSONAL_SERVICES,
  ...ADDRESS,
  // Whoever holds it can send alerts to the person's phone.
  "T3CODE_AGENT_AWARENESS_MIRROR_TOKEN",
];

/**
 * Unsets what only the server acts on, for a program an agent has a say in. Undefined rather than
 * left out, since a launch that extends the server's environment adds what is missing.
 */
export const unsetServerOnlyVariables = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv =>
  Object.fromEntries(
    SERVER_ONLY_VARIABLES.filter((name) => environment[name] !== undefined).map((name) => [
      name,
      undefined,
    ]),
  );
