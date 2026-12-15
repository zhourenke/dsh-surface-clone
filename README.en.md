# Surface Clone

[中文](https://github.com/zhourenke/dsh-surface-clone/blob/main/README.md)

Use `/surface-clone` in DeepSeek Harness (DSH) to explore a different approach in a new session. The plugin copies the context the model can still see without calling the model or rerunning any tools.

New messages stay in their own session, but both sessions share a working directory. Editing or deleting files in the clone affects the original session too.

## Install and verify

In the DSH sidebar, open **Plugins → Add plugin**, enter `github:zhourenke/dsh-surface-clone`, select **Install**, then **Enable now**.

You can also install from a terminal with `dsh`, `pnpm`, and Git. The examples use the `web` profile. If you use another profile, replace `web` in the commands below.

```sh
dsh plugin --profile web add "github:zhourenke/dsh-surface-clone"
```

Run `/surface-clone help` in the chat input. If you see `Usage:` and a list of commands, the plugin is active. No configuration is needed. DSH Web supports hot reload by default, so a restart is usually unnecessary.

## Continue in a new session

Suppose you’ve discussed page numbers in a session called “API design” and want to explore cursor-based pagination separately. Wait for the current response and tool calls to finish, then run this command in “API design”:

```text
/surface-clone
```

When you see `Created`, open “API design (1)” in the same workspace and ask, “How would the API change if we switched to cursor-based pagination?”

To check whether you’ll create or reuse a clone, run `/surface-clone preview` first. The result starts with `Preview only` and lists the workspace, working directory, permissions, and tool call counts. No session is created. To proceed, run `/surface-clone` or its equivalent, `/surface-clone apply`.

## What carries over

- **Conversation and tool results:** The clone keeps messages and summaries still in context. It won’t restore text replaced by a summary. Each tool call stays paired with its full result as seen by the model.
- **Attachments:** The clone references the original files rather than copying them. If the model sees only a placeholder for an image, the clone also keeps just the placeholder.
- **Session settings:** The clone keeps the recorded model selection, agent preset, working directory, permission preset, sandbox and approval policies, and settings for team collaboration and plan mode.

For example, the clone keeps the team collaboration setting, but not the team members or their tasks. Goals, background jobs, schedules, and the history of approvals and retries stay in the original session.

## FAQ

**Why didn’t running the command again create “API design (2)”?** If the content and settings to copy from the original session haven’t changed, the plugin reuses “API design (1)” and reports `Reused`. It won’t overwrite your discussion of cursor-based pagination in the clone.

**The result says `Created`. Where’s the clone?** Expand the result to check the workspace (`Workspace`) and session ID (`Target`). The title (`Title`) appears when available. If a name is taken, the clone gets the next available number. Refresh the page if the session list hasn’t updated.

**Why did cloning fail?** Only top-level sessions with messages in a workspace can be cloned. Subagent sessions aren’t supported. Wait for replies, tool calls, and context compaction to finish, then send or clear any queued messages. If you still see `Surface clone failed`, expand the result for details:

- Missing attachment: Restore the file and run the preview again.
- Unmatched tool calls and results or incomplete context: The plugin won’t make a partial copy. Continue in the original session.

**The clone was saved but not added to the workspace. What should I do?** Run the `/surface-clone attach <session-id>` command from the error message. It already includes the clone’s ID. You don’t need to make another copy.

**Why isn’t the command listed when I type `/`?** DSH Web only suggests `/surface-clone` at the start of the entire message. Starting a new line after other text doesn’t count. If the command is missing even in an empty input, check that **Surface Clone** is on under **Plugins → Installed plugins** and look for a loading error or restart notice.

**How do I mention a command without running it?** Put your question first, as in “What does `/surface-clone preview` do?”

If you insert the command before existing text, DSH offers completion but passes the rest of the draft to the plugin too. `/surface-clone preview` runs a preview; `/surface-clone preview please explain` does not. In the latter case, the plugin tries to send the entire draft as a regular message. If you see only a command card and no outgoing message, expand the card to copy the original text.

## Disable or uninstall

Open **Surface Clone** under **Plugins → Installed plugins**. Turn off the switch to disable the plugin or select **Uninstall** to remove it. Neither action deletes existing sessions. You can also uninstall from a terminal:

```sh
dsh plugin --profile web remove "@zhourenke/dsh-surface-clone"
```

## DSH compatibility

Tested with v0.3.0-rc.2 (December 2026).

[MIT License](https://github.com/zhourenke/dsh-surface-clone/blob/main/LICENSE)
