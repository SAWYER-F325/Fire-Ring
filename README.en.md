<p align="center"><img src="assets/icon.png" width="128" alt="Fire Ring"></p>

<h1 align="center">Fire Ring</h1>

<p align="center">Your AI coding agents, in the Mac notch. See at a glance which task needs you, which is still running, and which is done.</p>

<p align="center">Works with Claude Code · Codex · Antigravity · Cursor · Grok · DeepSeek Harness　|　<a href="README.md">中文</a></p>

---

## Three states

| State | Mark | Meaning |
| --- | --- | --- |
| Needs you | Red flame | The agent asked a question, wants a plan approved, or is waiting for permission |
| Running | Blue flame (flickers) | Working right now, background tasks included |
| Done | Green check | This turn has finished; open it in its own app and it clears itself |

## What it does

- **Notch alerts**: when a task needs you or finishes, the notch drops down. Point at it to see every task; click one to jump back to that conversation. “Clear all” burns finished tasks away in a shower of sparks. The notch steps aside in full-screen apps.
- **Sounds and notifications**: a sound and a system notification when a task needs you or finishes; a reminder if you have not responded, pause and per-tool switches, and a one-time alert when Codex usage or the DeepSeek balance runs low.
- **Things on your plate**: jot something down in the menu-bar panel, or set a shortcut and write it from any app in a line that drops out of the notch. One thing is “doing now”; the ones you put down get a reminder at the interval you choose, and reminders within 3 minutes of each other may be combined and arrive a little early. Times written in Chinese (“3点”, “半小时后”, “明早”) become a reminder time.
- **Menu-bar panel**: see every task by Needs you / Running / Done and click one to jump back to it. Right-click the flame to pause alerts, open Settings or quit.
- **Limits and balance**: what is left of Codex’s 5-hour and weekly limits; what is left of Grok’s (SuperGrok) current period; local usage for Antigravity and Cursor; your DeepSeek balance, today’s spending and a 24-hour balance curve; an optional reminder of when a used-up Claude limit resets. Click “Customize” in the menu-bar panel to choose which to show and in what order.
- **Connect what you use**: Claude Code, Codex, Antigravity, Cursor, Grok and DeepSeek Harness connect one by one; using just one is fine. A tool you have not connected is never read and never shown.
- **Light and dark**: pick Dark (default), Light or Match system in Settings. The notch itself always stays black.
- **Open at login**: the menu-bar panel asks you once; change it any time in Settings → General.

## Install

Needs macOS 14 or later on Apple silicon (M-series).

1. Download the latest `.dmg` installer from [Releases](../../releases) (not the `.zip`).
2. Open the dmg and drag Fire Ring into Applications.
3. First open: Fire Ring is not yet signed with an Apple developer certificate, so macOS says it cannot verify the developer. Dismiss that alert, then open System Settings → Privacy & Security and click “Open Anyway” near the bottom. Only once.
4. On first launch, Settings opens on Connections. Connect the tools you use, and you are done.

## Privacy and network

- Task titles and states are read from the records each tool keeps on your Mac and shown only there. No conversation content is uploaded.
- Online for three things only: checking the DeepSeek balance (only with a key and with it shown), checking for updates, and downloading them.
- Choose the route under Settings → Network: follow the system proxy, set one HTTP proxy, connect directly, or go fully offline.
- Checks for a new version every 6 hours; downloads are verified before Fire Ring replaces itself and restarts, keeping your settings.

## Questions

**Does it use up my limits?**
No. Fire Ring only reads records on your Mac and never calls a model. Checking the DeepSeek balance is free too.

**How do I show my DeepSeek balance?**
Connect DeepSeek Harness, then follow the steps under Settings → Connections → DeepSeek balance to paste your own API key. The key stays only in your Mac’s keychain, is used only to check the balance (every 10 minutes), and is never shown or logged.

**Why no Claude usage percentages?**
The Claude desktop app keeps no live usage data on your Mac, and Fire Ring will not borrow your sign-in to ask for it. So it only reminds you when a used-up limit resets, and that is off by default.

**Intel Macs?**
Apple silicon only for now.

**How do I uninstall it?**
Quit Fire Ring from Settings and delete it from Applications. If you connected DeepSeek Harness, Cursor or Grok, click “Disconnect” in Settings first to remove what Fire Ring added to them.

---

## Contributing

Fire Ring is open source under the [MIT License](LICENSE). Issues and pull requests are welcome: start with [CONTRIBUTING.md](CONTRIBUTING.md), and see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) to build from source.

Third-party components bundled in the app, and the trademarks of the tool logos, are listed in [LICENSES.md](LICENSES.md).
