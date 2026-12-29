# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your T3 Code environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use T3 Code in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts.

- Cloud assistants (like ChatGPT or Claude) require **T3 Connect** enabled on the environment.
- To also reach other machines through the same connection, [link them](./remote-access.md#link-another-environment).
- On a headless host, run `t3 mcp url` to print the running server's MCP endpoint. Use `t3 mcp url --json` to also see whether the URL uses T3 Connect.
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the T3 Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running T3 thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** T3 Code.

- Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run and follow work.
- If a launch reply is lost, call `t3_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t3_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread send "$id" "Start over: review the diff" --fresh
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread settle "$id"
t3 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- Without `--worktree`, a thread starts where the project's new threads do by default. Pass `--local` to start it in the project folder even when that default is a new worktree.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t3 thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `t3_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- To start a fresh provider session in the same thread, pass `--fresh` to `t3 thread send`. The composer's `/clear` does not work here: `t3 thread send` passes it to the provider as ordinary message text.
- `t3 thread list` shows a thread that asked a question as `needs input`. A plain `t3 thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered. Adding a sender label, reply reference, or CC sends a separate message.
- `t3 thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `t3 thread unsettle`.
- `t3 thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. The Nitro mobile trial uses `mobile` for new chats and `web` for follow-ups. `mcp` covers sends from another thread, an outside agent, or a `t3 thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender. A sender on a linked machine is not shown.
- `t3 thread list --json` and `t3 thread show --json` have `asleepUntil` while a running agent sleeps. `t3 thread send` wakes it: the message reports `queued` and moves into the running turn. Its `runId` names that turn, or its place in the queue, which then ends `cancelled`. `--wait` follows it there. An agent with an open question does not wake.

### Leave a note or message several threads

```sh
t3 thread send "$id" "Use the staging database" --quiet
t3 thread send "$id" "Build passed" --wake never --sender-label CI
t3 thread send "$id" "Check the fix" --cc "$reviewer" --reply-to "$message"
t3 thread broadcast --to "$id" --to "$reviewer" "The staging database is ready"
```

`--quiet` means `--wake next`. It wakes nobody: the agent gets the note as context when something else starts its next turn, which may be hours later. Leave it out when the message needs action. Use `--wake never` to keep it in history only: the agent isn't shown it, not even on a later turn. Both leave pending questions untouched, even if the message matches an answer. Neither accepts `--wait`, `--fresh`, or `--output-schema`.

Repeat `--cc` for copies. T3 sends them only after the primary message succeeds. Like `--quiet`, a copy wakes nobody: the agent sees it on its next turn. A broadcast takes 1–32 distinct threads in one environment and defaults to `--wake next`. Add `--wake now` to start or steer work immediately, or `--environment <id>` to reach a linked environment. Check each result with `--json`. A failed recipient leaves other deliveries intact.

The MCP tools `t3_thread_send` and `t3_thread_broadcast` accept the same wake values and an optional `sender` with a `label`. Pass `cc` or `recipients` as a list of objects with a `threadId` each.

## Relay mail in a thread

An outside agent can send a batch of quoted messages with a JSON header for each one. Send a batch like this one through `t3_thread_send` or `t3 thread send`.

```text
Relay batch
> {"id":"review-7","sender":"Design","summary":"Ready to ship?","askState":"open"}
> Please confirm the release date.
>
> {"id":"notes-2","sender":"Docs","summary":"Release notes updated","role":"copy"}
> The notes include the new keyboard shortcuts.
```

Open a card to read the full message. Copies and quiet updates stay folded together until you expand them. Your thread's agent handles delivery.

For live status, set `T3CODE_RELAY_MAIL_VIEW_COMMAND` on the server to a trusted read-only executable path or JSON argument array such as `["mail-view","--json"]`. Restart the server. The command runs with the server's permissions and receives `T3CODE_THREAD_ID`. It must only read mail, without claiming messages or taking a delivery lease. Print a JSON array to standard output.

```json
[
  {
    "threadId": "thread-1",
    "mailId": "review-7",
    "sender": "Design",
    "verdict": "Now",
    "askState": "answered"
  }
]
```

Use the requested thread ID and match `mailId` to the quoted header's `id`. To identify an individual agent message without a header, include its `messageId` or `runId`. The verdict can be `Now`, `Next`, `Later` or `Never`. Without the command, T3 Code uses the quoted headers and the thread's delivery settings.
