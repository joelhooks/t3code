# Context in portable handoffs

When you switch providers mid-thread, continue after a portable restart, or fork a thread the provider cannot resume natively, T3 Code gives the new provider session its own record of the conversation.

## What transfers

- Short conversations transfer intact.
- In longer conversations your messages and decisions go in first: everything you typed, the cards you confirmed and the questions you answered. Then comes open work, such as an unfinished task list or a command without a result. The newest answers fill what is left.
- Line comments, page annotations, picked elements, and terminal excerpts transfer with the message they were attached to. Your comments come right after your messages; the captured diffs, terminal output, HTML, and styles follow and may be shortened.
- Messages from other agents, commands and tool calls only get the remaining room. In a thread an agent delegated, that agent's messages are kept like yours, marked as coming from an agent.
- A very long message, such as a pasted log, keeps its beginning and end.
- Each message says when it was sent and whether its turn finished, stopped or failed. The new model is told that finished requests are done, and that an earlier yes covers nothing new: expect it to ask again.
- Your new prompt is never shortened to make history fit.
- Reasoning traces, raw tool-call state, attachments, messages you withdrew and secret cards are not copied.

Known kinds of secrets are taken out of the text on its way to the new model: private keys, keys with a recognizable beginning, bearer tokens, addresses with a login in them, and values after names such as `password:` or `token =`. The new model sees `[secret removed; ask for it again if you need it]`, and your chat stays as it was. This cannot catch everything: a password in an ordinary sentence, a key of an unknown kind or a secret inside an image is not recognized. Use a secret card for those, which is never handed over.

When you come back to a model that missed part of the chat, it gets only the turns it missed. If that is the same model, the row reads "Caught up on this chat" instead of naming a switch.

The line under the handoff says what came along and what was left out. The new model gets the same information, and can look up the rest with T3 Code's thread-reading tool.

A promise an agent made only in its prose is not recognized as open work. If one matters, repeat it in your next message.

## What happens to the previous agent

Background commands it started keep running, but it no longer works on the thread by itself. Claude also loses its tools until you switch back, and subagents it still had running are stopped. The thread says what was stopped and what Claude left running. The new model is told what still runs, so it does not start a second copy of your dev server.

If you move a running turn to another model while a message of yours is still waiting to be read, the message keeps waiting. T3 Code sends it to the new model once the turn is over. **Stop** holds it back like any other queued message.

## Context limits and configuration

If the target session doesn't have enough context room, T3 Code automatically starts a fresh provider session with a bounded history selection and sends your request—no manual `/compact` needed. If your request and attachments alone exceed the model's window, shorten the message or choose a larger-context model.

- **History budget**: Operators can set `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP` (default `16000`, range `1024`–`64000`) to adjust the history allowance, up to 64,000 bytes. Your messages, decisions and open work may use as much again.
- **Fallback estimates**: When a model doesn't report capacity, T3 Code assumes a 128,000-token window, reserves at least 16,000 tokens (or 25%) for instructions/tools/work, and conservatively estimates 1 token per UTF-8 byte, 8,192 tokens per image, and 4,096 tokens per other attachment.
- Running background work stays intact during recovery—let it finish or stop it before retrying a handoff.
