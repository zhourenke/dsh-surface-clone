# Surface Clone

[中文](https://github.com/zhourenke/dsh-surface-clone/blob/main/README.md)

In DeepSeek Harness (DSH), `/surface-clone` copies the context the model can still see into a new session so you can try a different approach. It doesn’t call the model or rerun tools.

**Separate conversations, shared files.** New messages stay in their own session, but both sessions use the same working directory. Editing or deleting files in the clone affects the original session too.

## What carries over

- **Conversation:** Messages and summaries still in context carry over. Cloning won’t restore the text a summary replaced.
- **Tool history:** Each call stays paired with its result, including the full output still visible to the model.
- **Attachments:** The clone references the original files. Images already replaced with placeholders remain placeholders.
- **Session settings:** The clone keeps the recorded model selection, agent preset, working directory, permission preset, sandbox and approval policies, and settings for team collaboration and plan mode.

Goals, background jobs, schedules, team members and tasks, and the history of approvals and retries stay in the original session.

## Install and enable

In the DSH Web sidebar, open **Plugins → Add plugin**. Paste `github:zhourenke/dsh-surface-clone` into the package field, select **Install**, then **Enable now**.

Alternatively, install from a terminal with `dsh` and `pnpm` available. If you use a different profile, replace `web` in both the install and uninstall commands.

```sh
dsh plugin --profile web add "github:zhourenke/dsh-surface-clone"
```

No configuration is needed. Send `/surface-clone help` on its own in the chat input. If you see `Usage:` and a list of commands, the plugin is active.

## Continue in the clone

Open a top-level session with existing messages in your workspace. Subagent sessions can’t be cloned. Wait for replies, tool calls, and context compaction to finish, and send or clear any queued messages.

**Send each command on its own in the chat input.** If you mistype an argument or add a comment, the entire line may go to the model as a regular message.

**Preview (optional):** Send `/surface-clone preview`. `Preview only` means no session was created. Expand the result to see whether you’d create or reuse a clone and check the workspace, working directory, permissions, and tool call counts.

**Clone:** Send this in the original session (equivalent to `/surface-clone apply`):

```text
/surface-clone
```

Expand the result and open the clone in the listed `Workspace` before continuing. `Target` is the clone’s session ID. `Title` gives its name when available.

- `Created`: A new session is ready. If the original has a title, the clone gets a numbered one, e.g. “API design” → “API design (1)”.
- `Reused`: The content and settings to copy haven’t changed. The command reuses the existing clone without overwriting messages you’ve added there.

## FAQ

- **Command unavailable?** Check that **Surface Clone** is on under **Plugins → Installed plugins** and look for a loading error or restart notice.
- **Preview failed?** Expand `Surface clone failed` for the reason. Restore any missing attachments and try again. If tool calls and results don’t match or the context can’t be reproduced in full, cloning stops. Continue in the original session.
- **Can’t find the clone?** Refresh the page and look for the title or ID in the listed workspace. If you see `Reused`, look for an existing session.
- **Saved but not added to the workspace?** Send the `/surface-clone attach <session-id>` command from the error message. It includes the clone’s ID and adds the saved session to its workspace without creating another copy.

## Disable or uninstall

To disable the plugin, switch off **Surface Clone** under **Plugins → Installed plugins**. To uninstall it, open the plugin details and confirm removal, or run:

```sh
dsh plugin --profile web remove @zhourenke/dsh-surface-clone
```

Disabling or uninstalling the plugin leaves existing sessions intact.

---

Tested with v0.3.0-rc.2 (December 2026).

[MIT License](https://github.com/zhourenke/dsh-surface-clone/blob/main/LICENSE)
