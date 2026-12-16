# OmO TUI Dashboard (`omo-tui-dashboard`)

One extension, one command, one repository for native Todo, ordinary workers, workflow DAGs, the collaboration pane, usage quota limits, and the responsive TUI modes surface. *(Formerly `omo-herdr-dashboard`.)*

## Split TUI & Controls (`Senpi >= 2026.12.13`)

On **Senpi `>= 2026.12.13`** in fullscreen mode, `omo-tui-dashboard` mounts a **right-docked 2x2 split TUI** alongside your live chat transcript and editor without stealing input focus:

```
┌─────────────────────────┬───────────────┬───────────────┐
│                         │ Todo          │ Collab        │
│   Chat Transcript       ├───────────────┼───────────────┤
│   & Editor (focus)      │ Workers       │ DAG           │
└─────────────────────────┴───────────────┴───────────────┘
```

- **Top-left**: `Todo` — phased checklist and current active step
- **Top-right**: `Collab` — live coordination flow, replies, and advisor status
- **Bottom-left**: `Workers` — active and chronological historical worker roots
- **Bottom-right**: `DAG` — active workflow graph / stages with live status
- **Per-pane wheel scroll**: scroll any of the four panes independently with the mouse wheel; scrolling back to the follow anchor restores automatic tracking
- **Auto-fold below `120` columns**: when terminal width drops under `120` columns (or height under `19` rows), the right-docked 2x2 split automatically folds away so the chat pane keeps full width, and reappears automatically when widened
- **Prompt & modal suppression**: automatically yields during `ui_prompt_start`, blocking `ask_user_question` prompts, host block overlays, and the modal overlay

### Older `omo` / `pi` Fallback

On hosts older than `Senpi 2026.12.13` (without fullscreen `setLayoutRoot` / `getMountedRoots` support), the extension automatically falls back to the **non-capturing passive summary panel** and **interactive 4-tab modal overlay** (`Todo`, `Workers`, `DAG`, `Collab`), while retaining multi-pane Herdr `/dashboard` coordination where supported.

### Commands & Shortcuts

- `/dashboard` — toggles the right-docked 2x2 split (or opens the 4-tab modal overlay on fallback hosts, and triggers legacy Herdr four-pane recovery when applicable); `/dashboard <preset>` switches `/tui-mode` preset
- `Alt+O` — toggles the right-docked 2x2 split (or passive summary side panel)
- `Alt+G` — toggles the dashboard command binding (right-docked split on dock-capable hosts, 4-tab modal overlay on fallback hosts)
- `Alt+M` — cycles `/tui-mode` presets (`standard`, `minimal`, `compact`, `verbose`, `side-panel`, `overlay`)
- `/tui-mode <list|current|set <preset>|next|prev|reload|panel on|off|renderer <preset>|theme <preset>>` — inspects or switches TUI mode presets, panel state, tool renderers, and themes

## Requirements

- **Node.js `>= 24`** (no runtime npm dependencies needed for installation)
- **Senpi `>= 2026.12.13`** for the right-docked 2x2 split TUI (older `omo` / `pi` hosts use the passive fallback summary / overlay)
- Terminals supporting SGR mouse and focus reporting for mouse-wheel pane scrolling

## 1-Command Install

See [INSTALL-ONECLICK.md](INSTALL-ONECLICK.md) for full one-command / one-click setup instructions (English + Korean summary).

### From Standalone Release ZIP (No npm registry access needed)

Extract `omo-herdr-dashboard-v0.1.0-split.zip` and run one command inside the extracted folder:

```powershell
# Windows (cmd / PowerShell)
.\install-mod.cmd --lang ko
```

```bash
# Cross-platform Node >= 24
node install-mod.mjs --lang ko
```

Use `--agent-dir <path>` to target a specific agent directory (defaults to `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR`, or `~/.omo/agent`), `--lang en|ko|zh-cn` (default `en`), and `--dry-run` to preview exact paths.

### From Git Clone

```bash
git clone https://github.com/coding-susemi/omo-tui-dashboard.git
cd omo-tui-dashboard
node scripts/install-mod.mjs --lang ko
```

Or build and run the CLI directly:

```bash
npm run build
node bin/omo-herdr-dashboard.mjs install --agent-dir <your-agent-directory> --lang ko
```

Restart or run `/reload` in your parent OmO / Senpi session after installation.

## Installer Safety & Architecture

The installer registers only `extensions/omo-herdr-dashboard.js`, retains prior `generation-NNNNNN` backups under `<agent-dir>/herdr-dashboard/integration/`, safely backs up and migrates managed legacy Todo/DAG entries, preserves runtime state directories, and refuses to overwrite foreign extension files.

Source is maintained under `packages/todo`, `packages/dag`, `packages/coordination`, and `packages/tui-modes`. Root build and packaging checks:

- `npm run build` — builds `dist/` and syntax/import-checks all runtime modules
- `npm run test:package` — verifies `npm pack`, offline tarball install, and module SHA-256 integrity
- `npm run package:mod` — builds a standalone redistributable mod ZIP + `SHA256SUMS`

See [VERIFICATION.md](VERIFICATION.md) for historical verification records and baseline details.
