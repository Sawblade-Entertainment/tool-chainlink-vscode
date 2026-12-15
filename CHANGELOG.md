# Changelog

## Unreleased

- Preview animations with `blade animate`: a clip (`*.clip.json`) poses the rig beside it (`*.rig.json`) as a filmstrip of 1–8 moments, from any view, with a wireframe on request; a rig on its own shows its rest pose. Pick another clip (or rig) in the folder from the toolbar. **Play** runs the clip at 30 fps, looped without a seam as Roblox loops it. The footer gives the clip's length, looping, priority, joints, keys and markers, and the warnings are `blade animate check`'s (loops that snap, short-way turns, joints past their limits, keys for missing joints, markers outside the clip).
- Preview texture specs (`tools/textures/*.json`) with `blade texture render`: every set on 3x3 tiles, a sphere and a Block part with the set as its MaterialVariant, lit or one map at a time, with `blade texture check`'s warnings (seams, half-metal, colors out of range).
- Preview effect specs (`tools/vfx/*.json`) with `blade vfx render`: a filmstrip on a night and a daylight sky beside a 5-stud character, from the front, side, top or low, or the flipbook sheets. **Play** runs the effect from when it fires until its last particle dies. The footer gives its length, emitters and particles, and the warnings are `blade vfx check`'s (particles that pop, too many particles, static flipbooks).
- A rig, clip or spec outside those names and folders previews too, told apart by what it holds.
- **ChainLink: Run blade Checks** runs `blade check` over the project (blade ui on its stories, blade world on its prefabs and builders, blade animate on its clips, blade texture and blade vfx on their specs) and lists what it finds in the Problems panel. A stale file (maps, flipbooks, a MaterialVariant or a baked effect that isn't what its spec makes now) has a quick fix that runs the blade command that remakes it. Once a project has been checked, saving a story, clip, rig, spec or builder checks that kind again.

## 0.1.3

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
