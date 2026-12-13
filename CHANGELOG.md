# Changelog

## Unreleased

- IntelliSense for members, as deep as you go: `RunService.Heartbeat:` offers `Connect`, `Once` and `Wait` with the callback's arguments, and chains are followed through properties, method results (`game:GetService("Players")`, `Instance.new("Part")`), locals assigned from them and typed locals and parameters. Module, Service, Controller and package locals offer the functions, methods and fields their module returns, with parameters and doc comments.
- IntelliSense for globals: `Enum.` and `Enum.KeyCode.`, `game`, `workspace`, datatypes such as `Vector3` and `CFrame`, `task`, and Luau's libraries (`math`, `string`, `table`, …). Plain words offer the file's locals and functions and these globals.

## 0.1.2

- Preview GUIs and models with blade, when it is in the project's `[Tools]` or installed: `.fbx` files open in a `blade model render` preview you rotate by dragging and zoom by scrolling (shading, wireframe, plus size and triangle counts from `blade model info`), and `.rbxmx` GUIs and Vide stories (`*.story.luau`) render with `blade ui render` (a module the stories `use`, such as `Hud.luau`, previews through one of them) on any mix of devices, with element outlines and animation filmstrips. **Play** runs a story's animation (1–5 seconds at 30 fps, rendered by blade in parallel runs) with pause, a scrubber and frame stepping; it re-renders when the story or its options change. Warning and error counts in the toolbar open a list of blade's warnings, a model's surface problems and failed renders. Run **ChainLink: Preview with blade** from the editor title, the Explorer or the Command Palette; previews redraw on change. New setting: `chainlink.blade.path`.

## 0.1.1

- Install the ChainLink CLI from VS Code: when `chainlink` isn't found, the extension offers to download the latest release for your platform, verify its SHA-256 and run `chainlink self-install` (installs to `~/.chainlink/bin`, adds it to PATH and installs the Studio plugin). Also available as **ChainLink: Install ChainLink CLI**.
- Keep ChainLink up to date: once a day (in ChainLink projects) the extension checks GitHub for a newer CLI release and asks whether to update, then runs `chainlink update` (restarting a sync server it started). Choose **Skip This Version** to stop being asked about that release, run **ChainLink: Check for ChainLink CLI Updates** any time, or turn it off with `chainlink.cli.checkForUpdates`.
- Licensed under MIT.

## 0.1.0

- Lint Luau with `chainlink check`, start/stop `chainlink serve` from the status bar, manage packages and tools, upload assets.
