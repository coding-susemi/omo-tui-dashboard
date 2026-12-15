# One-Click / One-Command Mod Install (`omo-herdr-dashboard`)

Install the unified `omo-herdr-dashboard` extension (Todo, Workers, Workflow DAG, Collab, and the right-docked 2x2 split TUI) in **one command** with **zero npm registry access**.

## Prerequisites

- **Node.js `>= 24`**
- **Senpi `>= 2026.12.13`** for the right-docked 2x2 split TUI (`Todo` | `Collab` / `Workers` | `DAG`)
  - Older `omo` / `pi` hosts automatically fall back to the passive summary panel and 4-tab modal overlay (`Alt+G` / `/dashboard`).

---

## Option A: Install from Standalone Mod Release ZIP (Recommended)

1. Download and extract `omo-herdr-dashboard-v0.1.0-split.zip` (verify integrity with `SHA256SUMS` if desired).
2. Run **one command** inside the extracted folder:

**Windows (`cmd` / PowerShell):**

```powershell
.\install-mod.cmd --lang ko
```

**macOS / Linux / Git Bash / Windows (`node`):**

```bash
node install-mod.mjs --lang ko
```

### Common Options

- `--agent-dir <path>` — target a custom agent directory (defaults to `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR`, or `~/.omo/agent`)
- `--lang en|ko|zh-cn` — dashboard UI language (default: `en`)
- `--dry-run` — inspect target paths and backup plan without modifying any files
- `--json` — print machine-readable JSON output

Example dry-run & custom `--agent-dir`:

```bash
node install-mod.mjs --agent-dir /path/to/agent --lang en --dry-run
node install-mod.mjs --agent-dir /path/to/agent --lang en
```

---

## Option B: Install from Git Clone

```bash
git clone https://github.com/coding-susemi/omo-herdr-dashboard.git
cd omo-herdr-dashboard
node scripts/install-mod.mjs --lang ko
```

If `dist/` has not been built yet, `scripts/install-mod.mjs` automatically runs the local offline build (`scripts/build.mjs`) before installing.

---

## After Installing

1. Restart or run `/reload` in your parent OmO / Senpi session.
2. Open or toggle the dashboard:
   - **`/dashboard`** or **`Alt+O`** — toggles the right-docked 2x2 split TUI (on `Senpi >= 2026.12.13`)
   - **`Alt+G`** — toggles the dashboard command binding (dock on split-capable hosts, 4-tab modal overlay on fallback hosts)
   - **`Alt+M`** — cycles `/tui-mode` presets
   - **Auto-fold `< 120` columns** — terminals narrower than `120` columns (or shorter than `19` rows) automatically hide the side split to keep chat readable.

## Safety & Rollback

- Registers only `<agent-dir>/extensions/omo-herdr-dashboard.js`.
- Retains every previous `generation-NNNNNN` snapshot under `<agent-dir>/herdr-dashboard/integration/`.
- Preserves existing Todo/DAG/Coordination runtime state and refuses to overwrite foreign extension files.

---

## 한국어 요약

- **요구 사항**: `Node >= 24`, 4분할(Todo · Collab · Workers · DAG) 오른쪽 도킹 TUI는 `Senpi >= 2026.12.13` 지원(구버전 `omo`/`pi`에서는 요약 패널·오버레이 폴백 동작).
- **1-커맨드 설치 (ZIP 압축 해제 후 npm 접속 불필요)**:
  - Windows: `.\install-mod.cmd --lang ko`
  - 공통: `node install-mod.mjs --lang ko` (경로 지정 시 `--agent-dir <경로>`, 미리보기는 `--dry-run`)
- **설치 후 사용**:
  - 부모 OmO/Senpi 세션을 재시작하거나 `/reload` 실행
  - `/dashboard`, `Alt+O`, `Alt+G`로 대시보드 토글 (터미널 너비 `120`칸 미만에서는 자동으로 접힘)
