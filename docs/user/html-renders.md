# Visual replies and MCP apps

Agents can render self-contained HTML visuals (charts, diagrams, tables, image collages, mockups) and interactive MCP Apps inline in a thread on web, desktop, and mobile.

## Visual replies (HTML renders)

Ask an agent for a visual (e.g. "show this as a chart" or "make a collage of these screenshots"). The rendered page appears above the agent's reply, adapts to your light/dark theme, and runs sandboxed away from your T3 Code session.

- **Local images**: Embedded when published so they stay intact even if the original files move or are deleted. Only threads with Full access can reference a local image by path; other threads embed it as a `data:` URI.
- **Preview browser**: Before publishing, agents verify their visual with T3 Code's bundled headless Chromium (~120 MB one-time download, shared with [remote browser tabs](./remote-access.md#browser-host-setup)).
- **Network restrictions**: Previews can load public CDN assets but block private/local-network IPs. If Clash/Mihomo fake-IP DNS causes CDN loads to fail, inline the resource, add the host to `fake-ip-filter`, or switch proxy DNS to `redir-host`.

### Mark up a visual reply on mobile

Open a visual reply full screen in a writable thread. Tap **Markup** to draw without recording. Tap the mic to record narration, either at the start or after you’ve drawn something. Use a finger or supported stylus to circle a detail or draw an arrow. Tap the hand to scroll again. Your marks travel with the page. Tap the timer or chevron to move the controls out of the way.

Tap **Stop recording and review** or, for drawings alone, the checkmark. Recording stops automatically after five minutes. On a long page the app keeps up to 16 views, favoring those you marked. Tap a screenshot to inspect it, remove unwanted views, or discard the entire take.

**Send markup** adds the reviewed screenshots and any narration to the thread shown in review. Timestamps count from when you open Markup, even if you turn on the microphone later. Speech timing depends on your [voice input](./voice-input.md) settings. Your agent gets images and a transcript. Your draft stays in the composer.

To point out something in the conversation itself, use [screen annotation](./voice-input.md#annotate-a-screen-on-mobile).

## MCP apps

MCP servers supporting the [MCP Apps](https://github.com/modelcontextprotocol/ext-apps) standard render interactive UIs directly below their tool calls (supported on Codex and Claude Code 2.1.301+ on up-to-date T3 servers).

- **Safety**: T3 Code asks before an MCP app runs non-read-only server tools, posts messages to the thread, opens links (mobile), or saves files. Navigating away from its own page stops the app.
- **Session requirement**: Apps remain viewable after a turn ends, but interacting with them requires the thread's agent session to be running.
- **Full screen**: Expand an app full screen and press `Esc` (or the corner button) to return to the thread.
