/**
 * What the real credential helper grants, by its owner's list. Anything else is refused, and the
 * agent's whole call with it.
 */
const GRANTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  contents: ["read", "write"],
  pull_requests: ["read", "write"],
  issues: ["read", "write"],
  actions: ["read"],
  checks: ["read"],
  metadata: ["read"],
  statuses: ["read"],
};

const TOOLS = [
  "pull_request_create",
  "pull_request_update",
  "pull_request_merge",
  "pull_request_respond",
  "pull_request_review",
  "ci_rerun",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "workflow.issue.comment",
  "workflow.issue.create",
  "workflow.issue.set_state",
  "workflow.pull_request.comment",
  "workflow.pull_request.act",
];

export const FAKE_APP_TOKEN = "ghs_made-up-app-";

export interface FakeAppTokenRequest {
  readonly version: number;
  readonly tool: string;
  readonly host: string;
  readonly repository: string;
  readonly permissions: Readonly<Record<string, string>>;
}

/** Why the real helper would refuse this request, or null when it would mint a token. */
export function refusalOf(request: FakeAppTokenRequest): string | null {
  if (request.version !== 1) return "version";
  const known = ["version", "tool", "host", "repository", "permissions"];
  const other = Object.keys(request).find((field) => !known.includes(field));
  if (other !== undefined) return `field ${other}`;
  if (!/^[a-z][a-z0-9_.:-]{0,63}$/.test(request.tool) || !TOOLS.includes(request.tool)) {
    return `tool ${request.tool}`;
  }
  if (request.host !== "github.com") return `host ${request.host}`;
  if (!/^[\w.-]+\/[\w.-]+$/.test(request.repository)) return "repository";
  for (const [name, level] of Object.entries(request.permissions)) {
    const levels = GRANTS[name] ?? [];
    const rerun = request.tool === "ci_rerun" && name === "actions" && level === "write";
    if (!levels.includes(level) && !rerun) return `${name}: ${level} for ${request.tool}`;
  }
  return null;
}

/** A program that answers as the real helper does, and writes each request it grants to `log`. */
export const fakeAppTokenHelper = (log: string): string => `#!${process.execPath}
const fs = require("node:fs");
const GRANTS = ${JSON.stringify(GRANTS)};
const TOOLS = ${JSON.stringify(TOOLS)};
${refusalOf.toString()}
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const refusal = refusalOf(request);
if (refusal !== null) {
  console.error("refused " + refusal);
  process.exit(1);
}
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(request) + "\\n");
const nth = fs.readFileSync(${JSON.stringify(log)}, "utf8").trim().split("\\n").length;
process.stdout.write(JSON.stringify({ token: "${FAKE_APP_TOKEN}" + nth, expiresAt: "2999-01-01T00:00:00Z" }));
`;
