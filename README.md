# Sessions panel for the Herdr desktop app

All your closed agent sessions in one list: Claude Code, Codex, Grok, OpenCode and Pi. See what you worked on and how it ended, then resume right where you left off.

![The Herdr desktop app with the Sessions panel open next to a terminal](https://github.com/user-attachments/assets/bb0fa508-c6b7-4889-a414-a372dde0dcee)

> [!NOTE]
> This is a mod for the Herdr **desktop app** (`herdr-app`), not for Herdr in the terminal (`herdr`).

## Remote spaces

The panel follows the selected space's machine. **All spaces** lists closed sessions on that machine only. Resume checks the session there and opens a tab on the same machine, creating a space there if necessary.

Install the mod on the computer running the Herdr window. Each remote core needs Python 3, Git for worktree matching, and the agent CLI for resuming. The window runs its bundled reader through Herdr's `exec` with `on` set to the machine name. No remote mod installation is required.

## Session settings

Choose **Session History** in the command palette to open the session list. Resuming a session closes the dialog. To change settings, open the gear beside Refresh in the session list. The machine shown at the top owns these settings, even when you open the dialog from another computer.

- **Missing folders** controls sessions whose original directory is unavailable, including deleted worktrees. **All spaces only** (default) keeps them out of This folder and This space. **Hide** hides them everywhere. **Show** includes them wherever they match. Hidden rows are excluded from background summaries. Nothing is deleted.
- Choose **Claude**, **Codex**, **Agy** or **Off**. Off shows recaps, saved summaries and descriptions without new generation.
- Pick a model returned by that machine’s CLI. **CLI default** omits the model override. The panel remembers a separate selection per agent and never switches providers on failure.
- Models come from Claude's initialization response, visible entries in `codex debug models`, or `agy models`. Refresh bypasses the ten-minute cache. A failed refresh preserves the last list and selection.
- **Summary language** selects the prompt and output language for Claude, Codex and Agy. Choose **中文** (Simplified Chinese) or **English** (default). Generated summaries are cached separately by language. Existing agent recaps and saved descriptions stay in their original language.
- Turn off **Auto-generate summaries** for on-demand generation only. When enabled, choose 1–100 recent sessions. The defaults are Claude Haiku and 20 sessions.
- Save writes `data/sessions-history/config.json` under the host’s Herdr app home. Keep this file and `models-cache.json` out of dotfiles sync. Reset restores defaults after Save. If the file is damaged, resetting also preserves a backup.

## What it does

- **Lists your closed sessions**, newest first, each with where it ran and its branch when that isn't `main`: from this folder, this space (its repository with all its worktrees) or all spaces.
- **Opens a session** with a summary and its details, such as the branch, cost, models and pull requests.
- **Resumes a session** in a new tab, in its own folder and in the mode it started in.
- **A right-click** resumes a session, or copies its ID, resume command, transcript path or folder.

<p>
  <img src="https://github.com/user-attachments/assets/a0e112e9-01e1-4c9f-b8a4-681ab3ab1a6f" height="420" alt="An open session with its summary and details">
  <img src="https://github.com/user-attachments/assets/7a26eb6f-260f-41e2-9745-71ad0c8006ca" height="420" alt="The menu after a right-click on a session: resume it or copy its details">
</p>

## Install

Ask an agent in the Herdr desktop app:

> Add the Herdr mod from https://github.com/HRXWEB/herdr-sessions, with an "Agents" button in the tab bar that opens it in the side panel.

<details>
<summary>Or install it by hand</summary>

1. Copy the mod into Herdr and check it:

   ```sh
   git clone https://github.com/HRXWEB/herdr-sessions
   cp -R herdr-sessions/mods/sessions-history ~/.config/herdr-app/mods/
   herdr-app check ~/.config/herdr-app/mods/sessions-history
   ```

2. Make your own copies of Herdr's layout and tab bar:

   ```sh
   herdr-app do layout.clone '{"name":"main","as":"my-layout"}'
   herdr-app do mod.clone '{"name":"tabs","as":"my-tabs"}'
   ```

3. In `~/.config/herdr-app/layouts/my-layout.json`, change the `tabs` block's content to `{ "mod": "my-tabs" }`, and add this block to the children of the `panel-body` stack:

   ```json
   { "id": "session-history-panel", "type": "block", "content": { "mod": "sessions-history" } }
   ```

4. In `~/.config/herdr-app/mods/my-tabs/main.js`, add the panel to the enabled panels, and give it a button after the Changes button:

   ```js
   const enabled = [...(shared("workspace.panels") ?? ["files", "changes"]), "session-history-panel"];
   ```

   ```js
   .child(panelButton("session-history-panel", "Agents", "mods/sessions-history/history.svg"))
   ```

5. Switch to your layout: `herdr-app do layout.switch '{"name":"my-layout"}'`.

To update, copy the new `mods/sessions-history` folder over the old one. To remove it, delete that folder and `~/.config/herdr-app/data/sessions-history`.

</details>

## Requirements

- The Herdr desktop app, on macOS or Linux. Tested with herdr-app 0.1.18.
- Python 3 and `git`.
- A signed-in CLI on the session host for generation (`claude`, `codex` or `agy`).

## Privacy

Remote sessions are parsed on their host. The panel receives metadata including titles, descriptions, paths and context measurements. The metadata cache lives at `~/.cache/herdr-sessions-history/meta.json` on that host. The session host also runs the selected CLI and stores summaries under its Herdr app home in `data/sessions-history/summaries`. Local and remote viewers share a per-session file lock and cache. The browsing machine receives the summary without fetching the full transcript.

When generation is enabled and no matching cache entry or recap is available, the selected CLI receives the conversation text without tool output on standard input. This uses the account and quota on the session host. Provider retention policies apply. Codex runs in an ephemeral read-only session, Claude with tools and session persistence disabled, and Agy in sandboxed print mode. Agy may retain its own conversation history.

## License

[MIT](LICENSE). The icons are from [Lucide](https://lucide.dev) (ISC) and [Herdr](https://github.com/herdrdev/herdr-app) (Apache 2.0); see [ICONS-LICENSE.txt](mods/sessions-history/ICONS-LICENSE.txt).
