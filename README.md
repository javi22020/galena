# Galena

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/logo-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/logo-light.svg">
  <img alt="Galena icon" src=".github/logo-light.svg">
</picture>

A local Markdown notes editor in the spirit of Obsidian, with coding agents
(Claude, Codex, Gemini CLI and others) built in through the
[Agent Client Protocol](https://agentclientprotocol.com).

```sh
npx galena [vault-folder] [--port <port>] [--no-open]
```

Galena starts a server on `127.0.0.1`, opens the app in your browser and stops
with Ctrl+C. Without a folder it shows a home screen with your recent vaults
and a folder browser to pick another.
It needs Node 22.22+, 24.11+ or 26+; nothing else is installed. Version control uses
the Git already on your machine, if there is one.

## What it does

- **Vault on disk.** Notes are plain `.md` files, compatible with an existing
  Obsidian vault. Galena keeps its own data in `.galena/` inside the vault.
- **Editor.** CodeMirror 6 with Markdown, frontmatter, `[[wikilinks]]` with
  autocompletion (Ctrl/Cmd+click to follow), tabs, autosave and backlinks.
  Links, tables, LaTeX math (`$…$`, `$$…$$`) and Mermaid diagrams
  (```` ```mermaid ```` blocks) are rendered in place and turn back into
  source under the cursor; fenced code is syntax-highlighted.
  Tab and Shift+Tab nest and unnest list items, keeping numbered lists
  counting. Font size, fonts for headings, text and code, and line wrapping
  are set in Settings; a light or dark theme, from the theme toggle.
- **Explorer, search and graph.** File tree with create, rename, drag-and-drop
  move and delete (deleted notes go to `.galena/trash`, so they can be
  recovered); a quick switcher (Ctrl/Cmd+K) with full-text search and commands;
  a graph of notes and links, filtered by folder or tag. All of them follow
  changes made outside the app.
- **Agents.** Enable agents from the ACP registry, or add your own with the
  command that starts it in ACP mode, and chat with them about your vault:
  streaming answers with their Mermaid diagrams drawn, tool calls, plans and
  permission requests. Mention notes with `@`, attach the open note, or send
  the current selection with Ctrl/Cmd+L. Pick the mode, the model, the effort
  and whatever else the agent offers; new chats start with the last mode, model
  and effort you picked for each agent. The agent asks for permission as the
  mode chosen in the chat says.
- **Git.** A Git tab next to the files can initialize a repository for the
  vault, or use the one the vault folder is part of, and add a remote. It shows
  what changed since the last commit, with diffs; one Sync button that commits,
  merges what the remote has and pushes (just Commit while there is no remote);
  and a view to resolve the conflicts a merge leaves, one by one. Changes are
  committed whole. `.galena/` stays out of the repository unless you say
  otherwise in Settings; its trash always does.
- **Dictation.** With a Google AI Studio API key and one of Gemini's
  transcription models picked in Settings, a microphone in the corner of the
  editor and another beside the agent's Send button record from the
  microphone (Ctrl+Shift+Space starts it, into the agent's message if that
  has the focus, and pressed again ends it). While recording, the microphone
  becomes a capsule that pauses without finishing, discards, or inserts: it
  transcribes with that model and types the text at the cursor, if the cursor
  is still in the note the dictation started in, or in the agent's message;
  otherwise it goes to the clipboard.
  Long recordings are sent in pieces of up to 30 minutes, cut at a pause, and
  transcribed while you keep talking.

The only credential Galena stores is that API key, kept in
`~/.config/galena/transcription.json` (or under `XDG_CONFIG_HOME`), readable
only by you on macOS and Linux, outside every vault and never sent to the
browser. Recordings go from Galena's server to Google's Gemini API, asking it
not to keep them. Each agent
uses the login or API key of its own CLI, and Git uses the credential helper or
SSH keys it is already set up with.
Agents published as npm or PyPI packages run through `npx`/`uvx`; the rest,
and the ones you add yourself, need a launch command, set in Settings.

## Development

```sh
pnpm install
GALENA_VAULT=/path/to/a/vault pnpm dev   # Vite + the API, with hot reload
pnpm build                               # dist/cli.mjs and dist/client
pnpm lint                                # Oxlint
pnpm typecheck
pnpm test                                # Vitest, unit tests only
```

In PowerShell, set the vault with `$env:GALENA_VAULT = 'C:\path\to\a\vault'`
before `pnpm dev`. Without it, the dev server opens on the home screen.

## Layout

| Path                      | What lives there                                            |
| ------------------------- | ----------------------------------------------------------- |
| `src/cli.ts`              | The `galena` command (citty)                                |
| `src/server/app.ts`       | HTTP API, WebSocket and request security (Hono)             |
| `src/server/dev.ts`       | Development entry for Vite; reads `GALENA_VAULT`            |
| `src/server/workspace.ts` | An open vault: file watcher, settings, agent access rules   |
| `src/server/vault.ts`     | File access confined to the vault                           |
| `src/server/folders.ts`   | Folder listings for choosing a vault                        |
| `src/server/notes.ts`     | In-memory index: wikilinks, tags, backlinks, graph, search  |
| `src/server/agents.ts`    | Agent processes: one per agent, shared by its chats         |
| `src/server/sessions.ts`  | Chats and their ACP sessions                                |
| `src/server/git*.ts`      | The vault's Git repository, through the installed `git`     |
| `src/server/registry.ts`  | The ACP agent registry                                      |
| `src/server/transcription`| Dictation: speech-to-text providers (Gemini) and their key  |
| `src/shared`              | Types, transcript reducer and config option helpers         |
| `src/client`              | The React app                                               |

## Security

The server listens only on `127.0.0.1`, by default on port 3535 (or any free
port if that one is taken). Its API has no login or token, so any program or
user on the same machine can do everything it allows: read and write the vault,
open any folder, launch agents and push the vault's Git repository. That is why
Galena is meant for a personal machine.

Browsers are kept out by the `Origin` and `Host` checks. Requests must carry a
loopback `Host`, so DNS rebinding cannot reach the server, and every request
that can change something, as well as the WebSocket, a same-origin `Origin`, so
other sites cannot use the API. GET requests from other sites can arrive
without `Origin`, but they change nothing and the site cannot read the answer.

Agents are ordinary local processes started in the vault folder, one per agent,
kept until the vault is closed. The chats with an agent share its process, so
if the process ends, all of its chats stop. A chat left alone for five minutes
has its ACP session closed to free the agent's memory, if the agent supports
it, and resumed when used again. The file access Galena gives them over ACP is
limited to the vault, minus folders and files whose name starts with a dot,
such as `.git` and `.galena`. An agent's own tools, such as its
shell or search, do not go through Galena, so they reach whatever the agent's
process can.

Git is run without a shell, with fixed arguments and paths taken literally. A
remote added from the app cannot be an option or a `transport::` helper, and
only files Git itself reports as changed in the vault can be diffed, discarded
or resolved.
