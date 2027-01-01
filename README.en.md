<p align="center"><img src="assets/icon.png" width="128" alt="Fire Ring"></p>

<h1 align="center">Fire Ring</h1>

<p align="center">Your AI coding agents, in the Mac notch. See at a glance which task needs you, which is still running, and which is done.</p>

<p align="center">Works with Claude Code · Codex · Antigravity · Grok Build (formerly Cursor) · Grok · DeepSeek Harness　|　<a href="README.md">中文</a></p>

---

## Four states

| State | Mark | Meaning |
| --- | --- | --- |
| Needs you | Red flame | The agent asked a question, wants a plan approved, or is waiting for permission. It stays until you answer, archive the conversation or clear it, for up to 8 days; opening the conversation is not an answer |
| Running | Blue flame (flickers) | Working right now, background tasks included |
| Done | Green check | This turn has finished; open it in its own app and it clears itself |
| On hold | Grey pause | A used-up limit or an error stopped it halfway; it shows when the limit resets if Fire Ring can tell, and goes away once the task runs again. Claude Code, Codex and Antigravity for now (Antigravity’s untitled command line runs are not listed) |

## What it does

- **Notch alerts**: when a task needs you or finishes, the notch drops down. Point at it to see every task; click one to jump back to that conversation (for Antigravity and the Grok desktop app this only opens the app; pick the conversation there). “Clear all” burns finished tasks away in a shower of sparks. The notch steps aside in full-screen apps.
- **Sounds and notifications**: a sound and a system notification when a task needs you or finishes; a reminder if you have not responded, pause and per-tool switches, and a one-time alert when a Claude Code, Codex, Antigravity or Grok limit or the DeepSeek balance is used up, with the reset time, and another when the limit resets; Codex limits and the DeepSeek balance also warn you when they run low.
- **Things on your plate**: jot something down in the menu-bar panel, or set a shortcut and write it from any app in a line that drops out of the notch. One thing is “doing now”; the ones you put down get a reminder at the interval you choose, and reminders within 3 minutes of each other may be combined and arrive a little early. Times written in Chinese (“3点”, “半小时后”, “明早”) become a reminder time.
- **Menu-bar panel**: see every task by Needs you / Running / Done / On hold and click one to jump back to it. The speaker at the bottom mutes the sounds. Right-click the flame to pause alerts, open Settings or quit.
- **Limits and balance**: what is left of Codex’s 5-hour and weekly limits; what is left of Grok’s (SuperGrok) current period; what is left of Antigravity’s 5-hour and weekly limits (asked through its own command line tool, `agy`; without it, local usage); local usage for Grok Build; your DeepSeek balance, roughly what you spent today and a 24-hour balance curve; when a used-up Claude limit resets (optional). Click “Customize” in the menu-bar panel to choose which to show and in what order.
- **Connect what you use**: Claude Code, Codex, Antigravity, Grok Build, Grok and DeepSeek Harness connect one by one; using just one is fine. A tool you have not connected is never read and never shown.
- **Light and dark**: pick Dark (default), Light or Match system in Settings. The notch itself always stays black.
- **Open at login**: the menu-bar panel asks you once; change it any time in Settings → General.

## Install

Needs macOS 14 or later on Apple silicon (M-series).

1. Download the latest `.dmg` installer from [Releases](../../releases) (not the `.zip`).
2. Open the dmg and drag Fire Ring into Applications.
3. First open: Fire Ring is not yet signed with an Apple developer certificate, so macOS says it cannot verify the developer. Dismiss that alert, then open System Settings → Privacy & Security and click “Open Anyway” near the bottom. Only once.
4. On first launch, Settings opens on a short guide (“使用教程”, in Chinese). Its last step takes you to Connections: connect the tools you use, and you are done. The guide stays in Settings.

## Privacy and network

- Task titles and states are read from the records each tool keeps on your Mac and shown only there. No conversation content is uploaded.
- Online for four things only: checking the DeepSeek balance (once when you save a key or recheck by hand, and every 10 minutes while it is shown in the panel); checking what is left of Antigravity’s limits (only with Antigravity connected and its command line tool `agy` installed; `agy` asks with its own sign-in, and Fire Ring never touches your account); checking for updates; and downloading them.
- Choose the route under Settings → Network: follow the system proxy, set one HTTP proxy, connect directly, or go fully offline.
- Checks for a new version every 6 hours; downloads are verified before Fire Ring replaces itself and restarts, keeping your settings.

## Questions

**Does it use up my limits?**
No. Task states come from records on your Mac, and Fire Ring never calls a model. Antigravity’s remaining limits and the DeepSeek balance are looked up online, but those lookups only read usage and start no conversation.

**How do I show my DeepSeek balance?**
Connect DeepSeek Harness, then follow the steps under Settings → Connections → DeepSeek balance to paste your own API key. The key stays only in your Mac’s keychain, is used only to check the balance (every 10 minutes), and is never shown or logged.

**Why no Claude usage percentages?**
The Claude desktop app keeps no live usage data on your Mac, and Fire Ring will not borrow your sign-in to ask for it. So there is no running percentage; it only alerts you when a limit is used up, with the reset time, and again when it resets.

**Intel Macs?**
Apple silicon only for now.

**How do I uninstall it?**
Quit Fire Ring from Settings and delete it from Applications. If you connected DeepSeek Harness, Grok Build or Grok, click “Disconnect” in Settings first to remove what Fire Ring added to them.

---

## Contributing

Fire Ring is open source under the [MIT License](LICENSE). Issues and pull requests are welcome: start with [CONTRIBUTING.md](CONTRIBUTING.md), and see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) to build from source.

Third-party components bundled in the app, and the trademarks of the tool logos, are listed in [LICENSES.md](LICENSES.md).
