**English** | [中文](README.md)

# @zhourenke/dsh-surface-clone

**Use `/surface-clone` to carry the context the model can still see into a new, independent DSH session without making a model call.**

When DSH compacts a long session, the model continues from a summary and may no longer see some earlier messages. To start a new session from that point, the plugin carries over the history the model still sees, including compaction summaries, recent messages, and tool calls paired with their results. The source session stays intact.

## Installation

```powershell
dsh plugin --profile web add "github:zhourenke/dsh-surface-clone"
```

A profile with hot reload enabled (the `web` profile has it by default) needs no restart; return to the Web interface. A profile without it needs a DSH restart. If you use a different profile, replace `web` with its name. The plugin is ready to use with no configuration. Run its commands in the chat input.

## Quick start

Open the session you want to continue. Wait for the current reply and tool calls to finish, then send this command on its own in the chat input.

```text
/surface-clone preview
```

`Preview only; nothing was written.` means the session passed the checks. It reports the same fields the command reports when it runs: the target session ID, the source session, the workspace, the working directory, the title, the permission and team settings that would carry over, and the counts of turns, steps, tool calls, and tool results. If this cut already has a clone, the preview says the command will reuse it instead of creating one. A preview writes nothing.

When you're ready, send this command on its own in the same session.

```text
/surface-clone
```

`/surface-clone apply` does the same thing. When you see `Created`, open the new session in the workspace named in the result and continue chatting there. If the new session doesn't appear in the list right away, refresh the page and look for the title or ID shown in the result. As long as what would be carried over hasn't changed, running the command again reuses the existing clone instead of creating another one; the record the command itself leaves in the source session doesn't count as a change.

## What carries over

- **History the model can still see.** The clone keeps tool results as they appear in the source session's model context. Offloaded images remain placeholders in that context.
- **Working directory, model selection, and session settings.** The clone keeps the source session's working directory and model selection, its permission preset together with the sandbox and approval policy that preset stands for, and whichever team-collaboration and plan-mode switches the source session recorded. A switch the source never recorded is not invented from a deployment default, so both sessions agree. Attachments still point to the original files in the current DSH installation.

Use this to start a separate conversation in the same workspace. Keep the source session if you need earlier messages excluded by compaction, tool retry history, or the current task state. The clone takes only the history it needs to continue and the session-level switches; goals, background jobs, and team tasks stay with the source.

## Troubleshooting

- **The session is still responding or has queued messages.** Wait for the current turn to finish and deal with any queued messages before running the preview again.
- **The session is empty, belongs to a subagent, or has no workspace.** Run the command from a top-level session with history to continue from and a workspace it belongs to.
- **The preview reports a missing attachment or history that can't be reconstructed.** Expand the error card to see the reason. If an attachment is missing, restore the file and run the preview again.
- **The clone was saved but couldn't be added to the workspace.** Run `/surface-clone attach <session-id>`, replacing `<session-id>` with the ID shown in the result. This retries adding the existing clone to the workspace.

## Uninstallation

If you installed the plugin using the command above, remove it from the profile with this command.

```powershell
dsh plugin --profile web remove @zhourenke/dsh-surface-clone
```

If you linked a local checkout manually, remove the plugin's entry under `dsh.profile.bundles` in the profile's `package.json`, then remove the plugin link. Restart DSH after uninstalling. You can still use sessions you already cloned.

## Compatibility

Tested with v0.3.0-rc.2 (December 2026).

This release targets the `0.3.0-rc.2` baseline only. A host outside that range (for example the previous `0.2.2-rc.5`) is judged incompatible and **skipped silently** — the plugin does not activate and reports no error.

## License

MIT
