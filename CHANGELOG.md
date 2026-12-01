# Changelog

## 0.1.1

- Install the ChainLink CLI from VS Code: when `chainlink` isn't found, the extension offers to download the latest release for your platform, verify its SHA-256 and run `chainlink self-install` (installs to `~/.chainlink/bin`, adds it to PATH and installs the Studio plugin). Also available as **ChainLink: Install ChainLink CLI**.
- Keep ChainLink up to date: once a day (in ChainLink projects) the extension checks GitHub for a newer CLI release and asks whether to update, then runs `chainlink update` (restarting a sync server it started). Choose **Skip This Version** to stop being asked about that release, run **ChainLink: Check for ChainLink CLI Updates** any time, or turn it off with `chainlink.cli.checkForUpdates`.
- Licensed under MIT.

## 0.1.0

- Lint Luau with `chainlink check`, start/stop `chainlink serve` from the status bar, manage packages and tools, upload assets.
