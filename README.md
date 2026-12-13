# ChainLink for VS Code

VS Code support for [ChainLink](https://github.com/Sawblade-Entertainment/tool-chainlink) projects (folders with a `chain.toml`).

## Features

- **Installs ChainLink for you** — if the `chainlink` CLI isn't on your system, the extension offers to install it: it downloads the latest [release](https://github.com/Sawblade-Entertainment/tool-chainlink/releases) for your OS and CPU, checks its SHA-256 against GitHub's and runs `chainlink self-install`, which puts it in `~/.chainlink/bin`, adds that to your PATH and installs the Studio plugin. Run **ChainLink: Install ChainLink CLI** to install or reinstall it at any time.
- **Keeps ChainLink up to date** — once a day, in a ChainLink project, the extension compares `chainlink version` with the latest release and, when there's a newer one, asks whether to update (**Update**, **Release Notes**, **Skip This Version**). Updating runs `chainlink update`, which also refreshes the Studio plugin; a sync server started from VS Code is restarted on the new version. Check by hand with **ChainLink: Check for ChainLink CLI Updates**.
- **Syntax highlighting** — a Luau grammar for `.luau` files covering type annotations, generics, `type`/`export type`, `::` casts, interpolated strings, attributes and `--!` directives, plus ChainLink's own syntax: the `use`/`new`/`asset` macros (services, packages, module paths, instance classes and asset paths each get their own color), `mod`, `mod.priority` and the lifecycle hooks (`mod:init`, `mod:start`, `mod:playerAdded`, …). The macros are also highlighted in `.lua` files. If another extension (such as luau-lsp) also provides a Luau grammar, VS Code uses one of the two; the ChainLink macro highlighting is injected either way.
- **IntelliSense for ChainLink macros** (Tab or Enter accepts):
  - `use "` → Roblox services (common ones first, the one matching `local Players = use "` preselected), your packages from `chain.toml`, and module paths: `./` and `../` siblings, `/shared/…` and `/packages/…` under ReplicatedStorage (from the sync roots, including `chainlink.json`), and `@alias/…` from `.luaurc`. Scripts (`.server.luau`/`.client.luau`) and init files are left out since they can't be required.
  - `new "` → creatable Instance classes.
  - `asset "` → files in `assets/`, showing the uploaded `rbxassetid://` or a warning when the file isn't uploaded yet, with an image preview.
  - `function mod:` → the bootstrapper hooks (`init`, `start`, `step`, `beat`, `draw`, `input`, `playerAdded`, …) with their parameters, writing the whole function. Only hooks for the file's side (client/server) that aren't already defined are offered. `mod.` offers `priority`.
  - Members, as deep as you go: after `local RunService = use "RunService"`, `RunService.` offers its properties and events, `RunService:` its methods, and `RunService.Heartbeat:` the signal's `Connect`, `Once` and `Wait` with the callback's arguments filled in. Chains are followed through properties and method results (`Players.LocalPlayer.Character.`, `game:GetService("Players").`, `Instance.new("Part").Touched:`), through locals assigned from them (`local player = Players.LocalPlayer`), and through type annotations on locals and parameters (`function mod:playerAdded(player: Player)`). Inherited members are included and deprecated ones come last. For a module or package, `X.` and `X:` offer the functions, methods and fields it defines on the table it returns, with the `--` comment above each as its documentation. That works for `./`, `../`, `/…` and `@alias/…` modules, Services and Controllers (minus the bootstrapper hooks), and packages installed by `chainlink install`, following a module that returns what it requires (as vide does).
  - Globals: `Enum.` lists the enums and `Enum.KeyCode.` their items; `game`, `workspace`, `script`, datatypes (`Vector3.new`, `CFrame.`, `TweenInfo.`), `task`, `debug`, `utf8` and Luau's libraries (`math`, `string`, `table`, `os`, `coroutine`, `bit32`, `buffer`, `vector`) complete too. Plain words offer the file's locals and functions and these globals.
  - Services and classes come from the Roblox API cache `chainlink check` downloads (`~/.chainlink/cache/luau-lsp`), with a built-in list until it exists. For type checking and the rest of Luau, install the Luau Language Server extension; `chainlink init` already configures it.
- **Linting** — runs `chainlink check --json` (luau-lsp type checking plus selene, with `use`/`new` resolved) when the workspace opens and whenever a `.luau`/`.lua` file, `chain.toml` or `selene.toml` is saved. Results appear as squiggles and in the Problems panel; selene codes link to their docs. Run it by hand with **ChainLink: Check Project**.
- **Sync server** — a status bar item on the bottom left starts and stops `chainlink serve` with one click and shows whether Studio is in sync (*Waiting for Studio*, *Syncing*, *Synced*, *Sync error*), polling `chainlink status --json`. A server started in a terminal is detected too. Server output goes to the **ChainLink Serve** output channel.
- **Packages and tools** — a ChainLink view in the activity bar lists `[Packages]` and `[Tools]` from `chain.toml`:
  - **Add** a package: the razor packages (`vibeonline/razor*`) are suggested before you type, with their latest version and whether they are installed; typing searches the Wally registry. Add a tool from GitHub (popular Roblox tools suggested), then pick a version.
  - See available updates (badge + yellow icon), **Update**, **Update All**, **Change Version…**, **Remove**, **Open Homepage**.
  - Every change runs `chainlink add` / `remove` followed by `chainlink install -y`.
- **Assets** — the Assets view shows each file in `assets/` as uploaded (with its ID), changed, new or skipped, based on `assets.lock.json`. The **Upload** button (in the view and the status bar, with a count of pending files) runs `chainlink assets --dry-run`, asks you to confirm the list, then uploads. Copy an asset's `rbxassetid://` or its `asset "path"` reference from the context menu. **Set Open Cloud API Key…** saves a key with `chainlink login-cloud`.
- **blade previews** — when [blade](https://github.com/Sawblade-Entertainment/blade) is in the project's `[Tools]` or installed (`~/.chainlink/bin`, PATH or `chainlink.blade.path`), GUIs and models can be looked at without leaving VS Code:
  - **`.fbx` models** open in a preview drawn by `blade model render`. **Drag to rotate** the camera and scroll to zoom: blade renders each step (about 15 frames a second, small while dragging and full size when you let go), so what you see is blade's own render. Double-click or the reset button goes back to the starting angle. Pick the shading (lit, or one channel such as `uv` or `normal`) and turn on the wireframe from the toolbar. The footer gives the model's size and its triangle, vertex and part counts from `blade model info`.
  - **GUIs** drawn by `blade ui render`, as Roblox lays them out, on desktop, laptop, tablet, phone and console screens, with an outline of every element on request. Click the image to switch between fit and actual size. Works for `.rbxmx` files (**Open With… › blade UI Preview**) and Vide stories (`*.story.luau`), which can also be drawn at points in their animations (`0,0.1,0.2` makes a filmstrip) or **played**: **Play** renders 1–5 seconds of the story from when it mounts (pick the length beside it) at 30 fps on every chosen device and loops it. Space pauses, the scrubber or ←/→ step through frames, and the frames render again when the story or an option changes. A component module that isn't a story itself (such as `Hud.luau`) previews through the stories that `use` it, directly or through other modules: pick one from the list, best match first (a story named after the module, then the most direct).
  - **Warning and error counts** in the toolbar: click one to see the list. Warnings are blade's (text that spills, small touch targets, UI in the notch or under the thumbstick, low contrast, overlaps); errors are a model's surface problems, which show as holes in Roblox, and renders that failed, in which case the last image stays, faded.
  - Run **ChainLink: Preview with blade** from the editor title bar, the Explorer's context menu or the Command Palette. Previews redraw when the file changes; a story's also redraws when any Luau file in its project is saved.
  - If `chain.toml` lists blade but it isn't installed yet, the preview offers **Install Tools and Packages**.

## Settings

| Setting | Default | |
|---|---|---|
| `chainlink.path` | `chainlink` | Executable; `~/.chainlink/bin` is checked when left as `chainlink` |
| `chainlink.cli.checkForUpdates` | `true` | Check once a day for a newer ChainLink CLI and offer to update |
| `chainlink.check.enabled` | `true` | Lint with `chainlink check` |
| `chainlink.check.onSave` | `true` | Check on save |
| `chainlink.check.onStartup` | `true` | Check when the workspace opens |
| `chainlink.serve.autoStart` | `false` | Start `chainlink serve` with the workspace |
| `chainlink.serve.pollInterval` | `2000` | ms between `chainlink status` polls while serving |
| `chainlink.blade.path` | `blade` | blade executable for previews; `~/.chainlink/bin`, then PATH, are checked when left as `blade` |
| `chainlink.dependencies.checkForUpdates` | `true` | Look up the latest tool/package versions (GitHub, Wally). Set `GITHUB_TOKEN` to raise GitHub's rate limit |

## Development

```bash
npm install
npm test          # builds, then tests the parsers (captured chainlink output) and the grammar (vscode-textmate)
npm run package   # chainlink-vscode-<version>.vsix
```

Press F5 in VS Code with this folder open to launch an Extension Development Host.
