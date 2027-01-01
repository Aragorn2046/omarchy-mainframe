# Mainframe

[![CI](https://github.com/Aragorn2046/omarchy-mainframe/actions/workflows/ci.yml/badge.svg)](https://github.com/Aragorn2046/omarchy-mainframe/actions/workflows/ci.yml)

**A beautiful, theme-aware system monitor for [Omarchy](https://omarchy.org).** Every core, memory, GPU, disk,
network, battery and your busiest apps, on one screen, at once. Other machines get a tab. No 1991 terminal look.

![Mainframe on Omarchy](docs/screenshot.png)

## Why

Omarchy ships `btop`, which is powerful but looks like a terminal from another era. Task-manager style apps make you
click between CPU, memory and GPU pages. Mainframe shows everything you care about in equal tiles on a single
screen, and it wears your Omarchy theme: switch themes and Mainframe follows within two seconds.

## Features

- **Every logical core** as its own meter with its percentage (a compact heat-map mode exists for 32+ cores)
- **CPU** total, package temperature, frequency and history
  The CPU chart also plots package temperature and its recent peak, with amber text at 85 °C and red at 95 °C.
- **Memory** used / available / cached and swap, with history
- **GPU** busy % and frequency from the Linux kernel driver (code paths for Intel `xe`, Intel `i915` and AMD `amdgpu`;
  Linux NVIDIA shows "not supported"). Native Windows can also report GPU memory and temperature.
- **Disk** read / write rates, root filesystem usage, drive temperature
- **Network** download / upload with history, per interface
- **Battery** charge, state and power draw (hidden gracefully on desktops)
- **Top apps** by live CPU and by memory, grouped by name (`chromium ×42`)
- **Follows your Omarchy theme live**, dark and light, using your Omarchy font
- **Other machines as tabs.** Point Mainframe at an SSH host and it gets the same cards. Linux, macOS and WSL
  hosts need no installed sampler. A small usage index remains in the remote user’s `~/.cache/mainframe`.
  When the connection closes, their sampler stops its helper processes before exiting. Native Windows uses an installed probe.
- **Light**: about 2% of one CPU core and ~180 MB RAM while open on a real Wayland session (measured on a 16-thread laptop); nothing runs when it is
  closed. No root, no daemons, no compiled code: plain QML, JavaScript and Python.

## Styles

Choose Classic (the default) or Cyberpunk in settings. Cyberpunk follows the active theme. Each switch defaults to on and can be turned off independently.

- **HUD frames:** corner brackets and uppercase headings.
- **Neon glow:** soft highlights under chart lines and on meter edges.
- **Grid backdrop:** a static grid and scanline texture.
- **Display font:** Orbitron headings and large figures, with a monospace fallback.
- **Segmented meters:** LED-style bars.
- **Data animations:** step changing figures, meters and new chart points.
- **Title glitch:** briefly shifts card headings at intervals.
- **Scanline sweep:** a faint CRT-style band rolls slowly down the window over about 8 seconds, once every 30 seconds. It does not run while the window is hidden.
- **Pulsing status dots:** changes indicator opacity with each sample.
- **Boot sequence:** shows a short opening screen. Press any key or click to skip it.

## Requirements

- Omarchy (Arch Linux + Hyprland), which already includes Quickshell (`qs`) and Python 3
- Linux `/proc` and `/sys` (that's it)

## Tested on

Omarchy laptops and a mini PC: an Intel Core Ultra with Intel Arc graphics (`xe` driver), an AMD Ryzen 9 7940HS with
Radeon 780M and an AMD Ryzen AI Max+ 395 with Radeon 8060S (both `amdgpu`), all with NVMe drives. The `i915`,
SATA/eMMC and 32+ core paths are written and unit-tested with sample data, but have not run on real hardware. If you run
Mainframe on something else, an issue with a screenshot helps.

## Omarchy bar plugin

Mainframe also ships as a small widget for the Omarchy bar: one icon sits in the bar, and hovering or giving it
keyboard focus opens a panel with CPU, per-core load, temperature, memory, GPU, network, disk and battery. It reads
`/proc` and `/sys` only while the panel is open (and checks root disk usage with `df`). Network counts hardware
interfaces only, so traffic through a bridge or VPN is not counted twice. Enable the `showCpu` setting to show the CPU
percentage beside the icon on a horizontal bar; while the panel is closed, that reads `/proc/stat` every 5 seconds. A
vertical bar shows no percentage and reads nothing while the panel is closed. With more than one battery, the panel
shows the first.

Install the plugin:

```bash
omarchy plugin add https://github.com/Aragorn2046/omarchy-mainframe --enable
```

The full window is optional. Run this once to link it; after that, clicking the icon opens it as its own window
outside the shell. Without that link, or when it leads to another copy of Mainframe, clicking toggles the panel:

```bash
~/.config/omarchy/plugins/io.github.aragorn2046.mainframe/install.sh
```

To remove it, run `uninstall.sh` first only if you installed the full window from the plugin, then remove the plugin:

```bash
~/.config/omarchy/plugins/io.github.aragorn2046.mainframe/uninstall.sh  # only if installed from the plugin
omarchy plugin remove io.github.aragorn2046.mainframe
```

Dependencies: Omarchy 4.6 or newer. Nothing else is downloaded or installed, and it needs no root and no services.

**What it can reach.** Like every Omarchy plugin it runs unsandboxed, as your user.

- The bar panel makes no network connection.
- The full window connects over SSH only to machines that you add to `hosts.json`.
- Its Agents page runs Omarchy's own usage collectors for the coding agents that you use. Those ask the provider for
  your plan limits. It also reads the local records of those agents (Claude and Codex transcripts, the account name in
  `.claude.json`) to count tokens. Account commands run only when you add them yourself.
- Its Storage page measures folder sizes, only when you ask for it.

This plugin and its tests were written with AI coding tools, directed by the author, who uses it on his own machines.

## Install the full window by hand

```bash
git clone https://github.com/Aragorn2046/omarchy-mainframe.git ~/.local/share/omarchy-mainframe
~/.local/share/omarchy-mainframe/install.sh
```

The installer links `~/.config/quickshell/mainframe` to the cloned `mainframe/` folder. It replaces only an older
Mainframe link or a broken link at that path, and refuses anything else (a real folder, a file, or a link to another
app). Run it:

```bash
env -u QT_QPA_PLATFORMTHEME qs -c mainframe
```

This skips Omarchy's GTK platform theme plugin, which Mainframe does not need for its dashboard and which slows startup.

### Put it on a key

Add this to `~/.config/hypr/bindings.lua` (this example replaces Omarchy's btop key, Super+Ctrl+T):

```lua
hl.unbind("SUPER + CTRL + T")
o.bind("SUPER + CTRL + T", "Activity", "omarchy-launch-or-focus mainframe 'uwsm-app -- env -u QT_QPA_PLATFORMTHEME qs -c mainframe'")
```

Press the key again to bring an open Mainframe window to the front instead of opening a second one.

### Update

```bash
git -C ~/.local/share/omarchy-mainframe pull --ff-only
```

Close and reopen Mainframe to load the new version.

### Uninstall

```bash
~/.local/share/omarchy-mainframe/uninstall.sh && rm -rf ~/.local/share/omarchy-mainframe
```

The uninstaller removes only the Mainframe link (or a broken link at that path); the folder is deleted only if that
succeeds. Remove the key binding from `bindings.lua` if you added one.

## Keys

| Key | Action |
|---|---|
| `Left` / `h` | Previous tab; close Storage while Storage is open |
| `Right` / `l` / `Ctrl+Tab` / `Ctrl+PgDown` | Next tab; inactive while Storage is open |
| `Ctrl+Shift+Tab` / `Ctrl+Backtab` / `Ctrl+PgUp` | Previous tab; inactive while Storage is open |
| `1` / `2` / `3` / `4` / `5` / `6` / `7` / `8` / `9` | Select the corresponding tab |
| `s` / `d` / `a` | Select Systems (s or d) or Agents (a) in Overview |
| `Tab` / `Shift+Tab` / `Backtab` | Cycle Overview views |
| `o` | Open the arrange panel on the Agents page |
| `m` | Open all model lists on the Agents page, or close them when all are open |
| `Backspace` / `Alt+Left` | Close Storage while Storage is open, or go back from a machine tab |
| `Down` / `j` / `Up` / `k` | Scroll one step; pick a row while Storage is open |
| `PgDown` / `Space` / `PgUp` / `Shift+Space` | Scroll one page |
| `Home` / `g` / `End` / `G` | Jump to the top or bottom |
| `Enter` / `Return` | Open the selected row in the folder viewer while Storage is open |
| `?` / `F1` | Toggle keyboard help |
| `Escape` | Close help, the arrange panel, settings, Storage, or the window |
| `q` / `Q` | Close Storage while Storage is open, or close the window |
| `t` / `T` | Open the theme picker |
| `r` / `R` | Refresh Agents or restart the current machine collector |
| `,` / `Ctrl+,` | Open settings; Ctrl+, also closes settings |

`Right`, `l`, `Ctrl+Tab`, `Ctrl+Shift+Tab`, `Ctrl+Backtab`, `Ctrl+PgUp`, and `Ctrl+PgDown` are inactive while Storage is open. The help overlay scrolls with the scroll keys listed above.

## How it works

`mainframe/shell.qml` is a Quickshell app that opens one normal Hyprland window. A small Python sampler
(`mainframe/collect.py`) reads `/proc` and `/sys` once per second and streams compact JSON to the window. It exits
with the window (parent-death signal plus end-of-input), so nothing is left running. Colours come from
`~/.local/state/omarchy/current/theme/colors.toml`, the same file the Omarchy shell uses.

## Development

The smoke idle CPU gates disable the usage scan and gate the scan separately.

```bash
node --test mainframe/tests/        # unit tests for the metrics logic
scripts/mainframe-smoke.sh                    # headless load, layout, CPU and cleanup checks
MAINFRAME_SMOKE_LIVE=1 scripts/mainframe-smoke.sh   # also measures CPU on a real window (opens it for ~40 s)
```

## Value at API prices

The Agents page estimates the API value of Claude Code and Codex token usage on this machine and configured SSH machines. It includes input, output and cache tokens from recent local transcripts. Public Anthropic and OpenAI API list prices are stored in `mainframe/prices.json`; the date and source appear in that file. You can override individual model rates in `~/.config/mainframe/prices.json` using the same provider and model structure. This is an estimate, and subscription fees are not included. Unknown prices and machines that have not reported make the result partial.

Some requests cost more than the listed rates, and the token data does not show which: long prompts on some models, and OpenAI cache writes. Models with `"at_least": true` in the price file have such requests. A total that includes one of these models shows `at least` before the amount. When models without a price have more than 5% of all tokens in a period, the card names them below that total.

Below the estimate, `Real API spend` shows the money that was spent: the API credits used since the start of each credit pool and the cost of Jev in this month, as two separate amounts that are not part of the estimate, with `at least` before an amount when data is missing.

The scan checks `~/.claude/projects`, `~/.claude-accounts/*/projects`, `$CLAUDE_CONFIG_DIR/projects` when set, `~/.config/claude/projects`, `~/.codex/sessions`, and `$CODEX_HOME/sessions` when set. The scan also reads the optional account log for account attribution.

## Monitor your other machines

Mainframe watches the computer it is running on. To keep an eye on another one, open settings with `,` and add its name and SSH alias.
You can also edit `$XDG_CONFIG_HOME/mainframe/hosts.json` (that is `~/.config/mainframe/hosts.json` when
`XDG_CONFIG_HOME` is unset):

```json
{
  "hosts": [
    {"name": "Host A", "ssh": "host-a"},
    {"name": "Host B", "ssh": "host-b"},
    {"name": "Host C", "ssh": "host-c"}
  ]
}
```

Each `ssh` value is the Host alias from your SSH config, the same name you would pass to `ssh`.
The name is the tab label and can be shared by multiple machines. SSH aliases must be unique.
Mainframe re-reads this file when it changes. It skips invalid entries with a warning and keeps
the other machines. If the file becomes unreadable while Mainframe is running, the previous
machine list remains until the file is fixed. A missing file at startup shows this machine only.

Optional `user`, `port`, and `identity` fields set the SSH login name, port, and private-key path
for that host. `identity` must be an absolute path or start with `~/`. SSH expands the home path.

For a Windows entry, set `"share": true` on a Linux monitor to share one Windows
SSH stream across its Mainframe windows. To use that same stream from another
monitor, add the Linux host and point the Windows entry at its SSH alias.

```json
{
  "hosts": [
    {"name": "Hub", "ssh": "hub"},
    {"name": "Atlas", "ssh": "atlas", "os": "windows", "via": "hub"}
  ]
}
```

The hub needs its own Windows entry with SSH key access to `atlas`. Set
`"share": true` there if Mainframe also runs on the hub. Use the same hub login
for both paths. On the other monitor, use an active Linux entry for the hub.
If the hub entry is missing, pending, or unsuitable, Settings shows a warning
and the Windows tab uses its own SSH settings.

Both shared routes fail after 30 seconds without a first accepted reading,
20 seconds without another accepted reading, or an exit before 60 seconds of
readings. After two failures, Mainframe goes direct and tries the shared route
once after 10 minutes. A failed retry doubles the previous wait, up to 4 hours,
if the direct route gave an accepted reading in the 60 seconds before the retry
began. Otherwise the wait returns to 10 minutes. The wait starts at the failure.
A shared stream that gives 60 seconds of readings resets the wait and the failure count.

When the hub is away for 30 seconds, Mainframe goes direct. It can return once
the hub has been connected for 60 seconds and the retry wait has ended.
An idle hub leaves the route as it is.

When rolling back, older releases ignore `os`, `user`, `port`, `identity`, and `pending`. Before
checking out an earlier release, remove the affected host entries or those keys from `hosts.json`.

For Linux, macOS and WSL, requirements are key login (`BatchMode`, no password prompt) and `python3` on the host.
Mainframe does not install anything there and does not open a port. While a remote tab is selected
it runs `ssh … exec python3 -u - --remote` and sends its own sampler on stdin. Switch away and that
connection stays up for a minute, so coming back is instant, then it closes. Closing the window
stops every connection. A failed connection is tried again every 30 seconds while its tab or the
overview is open.

A machine that answered before keeps its last reading and shows `Slow answer · last seen N min ago`
after a failed attempt or five silent seconds. It becomes unreachable ("Can't reach …") after three
failed attempts in a row and 180 seconds without a reading, whichever is later, and still says when
it was last seen. A machine that has not answered since Mainframe started is unreachable after its
first failed attempt. An invalid host key or a refused login is an error at once.

What you see depends on the host:

- **Linux** uses the same `/proc` numbers as this machine, including GPU and temperatures when the
  host exposes them.
- **macOS** shows per-core CPU, memory, swap, disk throughput, root disk usage, network, battery and
  the busiest processes. CPU temperature shows on Apple Silicon Macs when the sensors can be read; GPU and disk temperatures show "n/a". The process CPU
  figure is the decayed average `ps` already reports.
- **WSL** (a Linux kernel that says `microsoft` or `WSL`) shows Windows host memory and CPU when PowerShell is available, with a WSL memory breakdown.
  If the Windows sample fails, the card falls back to WSL figures. CPU temperature appears when HWiNFO64 runs on Windows with Gadget reporting enabled for a CPU temperature such as CPU (Tctl/Tdie) or CPU Package; otherwise it shows "n/a". The GPU usually shows "n/a".

A sensor the host cannot provide says "n/a". It does not take the rest of the cards down with it.

### Windows (native, no WSL)

Follow the setup in [the native Windows guide](mainframe/windows/README.md), then add its SSH
endpoint. Replace the placeholders with your own port and private-key file:

```json
{
  "hosts": [
    {"name": "Windows PC", "ssh": "windows-host", "os": "windows", "user": "mainframe", "port": 2222, "identity": "~/.config/mainframe/ssh/example-key"}
  ]
}
```

Native Windows uses the installed Windows probe. The WSL route described above remains available.

### Machines you have not set up yet

Add `"pending": true` to a host entry to show it neutrally until its first valid sample arrives.
Mainframe keeps trying while its tab or the overview is open. After the first sample, it remembers
the host and shows ordinary connection errors if it goes offline later.
The sample needs a numeric timestamp and either valid CPU ticks or a memory total. After three
failed connection attempts, the pending card shows the last SSH error in neutral text.
The host's `os` is explicit configuration. If a pending host comes online as native Windows,
set `"os": "windows"` in its entry. Mainframe does not auto-detect it because the Windows
account only runs the probe. Leave `os` absent for Linux, macOS and WSL.
Pending machines and native Windows machines do not count as missing agent-usage reports.
If an alias previously reported usage before switching to Windows, its cached history remains
visible for up to eight days without affecting coverage. Cached reports are stored by SSH alias.

## Related

[mainframe-cpp](https://github.com/jrimmer/mainframe-cpp) by Jason Rimmer ports the sampler to C++ and keeps these screens; it starts faster and uses less memory.

## Contributing

Mainframe is a community project: issues, fixes, hardware support and design ideas are welcome. See
[CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately ([SECURITY.md](SECURITY.md)).

## Overview

Overview has Systems and Agents views. Systems shows CPU, memory, and every reported drive for each machine. Select a machine card to open its dashboard, or choose `Storage ›` on the local card for the detailed local storage scan. Collectors run independently for all machines while Overview is open.

## Agents and AI subscriptions

### Supported agents

- Configured Claude and Codex accounts, plus every Omarchy usage record.
- **Grok Build (formerly Cursor)** from the Omarchy `cursor` record and `cursor-agent` process.
- Running now detects `claude`, `codex`, `gemini`, `qwen`, `qwen-code`, `grok`, `cursor-agent`, `opencode`, `aider`, and `crush` processes.

### Connect other machines

Add each Linux, macOS or WSL machine in settings or in `$XDG_CONFIG_HOME/mainframe/hosts.json`. Each needs SSH key login with `BatchMode`, no password prompt, and `python3` on the host. Native Windows hosts provide system metrics but do not report agent usage. See [Monitor your other machines](#monitor-your-other-machines) for connection details.

### Add AI subscriptions

Add Claude and Codex accounts in the settings overlay or `$XDG_CONFIG_HOME/mainframe/accounts.json`. When `XDG_CONFIG_HOME` is unset, use `~/.config/mainframe/accounts.json`. Each account needs an `id`, `name`, `provider` and `dir`:

```json
{
  "accounts": [
    {"id": "personal", "name": "Personal", "provider": "claude", "dir": "~/.claude"},
    {"id": "work", "name": "Work", "provider": "claude", "dir": "~/.claude-work"},
    {"id": "codex", "name": "Codex", "provider": "codex", "dir": "~/.codex"},
    {"id": "custom", "name": "Custom", "provider": "command", "command": ["python3", "/absolute/path/to/usage.py"]}
  ]
}
```

For a second Claude account, use a separate configuration folder. Start Claude with `CLAUDE_CONFIG_DIR=~/.claude-work claude` and sign in there. Use that folder in the account record. Claude and Codex use the Omarchy collectors with an isolated cache for each account. Mainframe does not store or send provider credentials.

A command account runs a JSON argument list. The command prints one usage JSON record. For example, save this complete script as `/absolute/path/to/usage.py`. Replace the example URL and response field names with those of your provider. Set `PROVIDER_USAGE_TOKEN` in Mainframe's environment before starting it. Keep the token out of the script and account configuration.

```python
#!/usr/bin/env python3
import datetime
import json
import os
import urllib.request

request = urllib.request.Request(
    "https://api.example.com/usage",
    headers={"Authorization": "Bearer " + os.environ["PROVIDER_USAGE_TOKEN"]},
)
with urllib.request.urlopen(request, timeout=10) as response:
    usage = json.load(response)

print(json.dumps({
    "name": "Custom",
    "limits": [{"label": "Monthly", "percent": usage["percent_used"],
                "resetsAt": usage["resets_at"]}],
    "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "category": "llm",
}))
```

For command accounts, `percent` uses a 0–100 scale. Omarchy collectors and usage files use fractions from 0–1. The optional `provider` identifies the Agents section. If the command omits it, Mainframe checks the collector ID. Set `billing` to `api` for a pay-per-token account or `subscription` for a plan. The optional `category` can be `llm`, `video`, `image`, `voice` or `other`.

Records refresh every ten minutes while Mainframe runs. On opening Agents, Omarchy collector records older than one minute also refresh, except for providers covered by a Mainframe account or disabled in the Omarchy agents widget. Press `r` to force a refresh. Existing Omarchy usage files also appear. Unavailable providers are hidden unless enabled in Display settings.

Mainframe keeps the Omarchy record and process keys unchanged.

### Gemini Team Premium on Linux

1. Add this entry to `accounts` in `$XDG_CONFIG_HOME/mainframe/accounts.json` or `~/.config/mainframe/accounts.json` if `XDG_CONFIG_HOME` is unset. Keep your other account entries.
2. Replace the sample path with the absolute path to `mainframe/gemini_team_plan.py` in your installed Mainframe checkout.
3. Open Agents and press `r` to reread the existing display cache. Omarchy supplies fresh Gemini readings independently.

```json
{
  "id": "gemini-team-premium",
  "name": "Gemini Team Premium",
  "provider": "command",
  "command": ["python3", "/absolute/path/to/omarchy-mainframe/mainframe/gemini_team_plan.py"]
}
```

By default, the reader opens the private usage export at `~/.cache/mainframe/gemini-fleet-usage.json` on the local machine. Append `"--tars-ssh", "your-alias"` to read both the usage export and the optional quota snapshot from one SSH host. The alias needs an existing trusted host key and working noninteractive SSH access.

The card shows known token counts by Amsterdam calendar day and flags partial or stale data. Missing days have no count. The optional USD estimate covers the export's seven-day window and appears while that window ends today.

The reader checks Omarchy's existing `agy.json` display file at `${XDG_STATE_HOME:-~/.local/state}/omarchy/agents/usage/agy.json` and the optional quota snapshot at `~/.cache/mainframe/gemini-plan-quota.json`. It uses the reading with more valid limits, or the newer reading if they have the same number. Both cache files must be regular files owned by the reading user, with mode `0600` and no symlinks in their cache paths.

The quota snapshot has `version: 1` and a `latest` object. Set `latest.state` to `ok` for usable readings. States `signed_out` and `unreadable` yield no limits. `weekly_used` and `five_hour_used` give percentages used from 0 to 100. `ts` gives the reading time and `reset` gives the weekly reset. `five_hour_reset` is optional and may be null. Use ISO 8601 timestamps with a time zone. The reader ignores `pace` when it builds the meters.

The reader uses the local clock to discard snapshots more than two hours old or more than five minutes ahead. It shows the weekly limit if the reset is still ahead and no more than seven days and five minutes after the reading. A session reset can be up to five hours and five minutes after the reading. If it has passed, the session limit disappears. If the session reset is missing or unusable, the reader shows the limit without a reset time for up to 30 minutes after the reading.

With the command account configured, Mainframe passes `--except agy` to the Omarchy updater. Other eligible providers still refresh.

The configured account displays one card with the name Gemini and the tier Team Premium. Its limits show the percentage used. If you remove the `gemini-team-premium` entry, Agents can show one fallback Gemini card from existing `agy`, `gemini`, `gemini-shelby`, or `gemini-google` reports. Those records retain their provider quotas and local message history.

### Per-account usage across machines

Account bars show daily transcript tokens from every reporting machine. Claude counts input, output, cache read and cache write tokens. Codex counts input + output tokens (cached input is part of input). Days are UTC calendar days, and the label shows `TOKENS · N DAYS (UTC) · <scope>`, where N is the number of days from the first day with data, at most 14, so every desktop shows the same numbers.

Mainframe decides the account in this order:

1. The account log decides first. It records the active account at every session start and prompt, so it sees automatic account switches.
2. Without a log line, Claude Code's `session-owner` records decide. They name the account that created the session, even after it resumes under another account. Without the log, a switch is not visible. Sub-agent transcripts inherit their session's owner.
3. A configuration folder whose `projects` folder belongs to exactly one configuration folder decides for tokens written after Mainframe first saw that folder's identity. Mainframe checks for other folders, including symlinks elsewhere in your home.
4. Otherwise, **account unknown**.

Evidence must exist when Mainframe scans the tokens, so run the hook from the start. A log line added later does not change tokens already counted. Delete `usage-index-v9.json` to recount them. Deleting it also resets when Mainframe first saw each config folder's identity, so folder-based attribution then applies only to tokens written after the next scan. History without log or session-owner evidence becomes **account unknown**. Codex is attributed per Codex home folder, `~/.codex` or `CODEX_HOME`. The same folder on several machines is treated as one Codex account.

The account log uses one JSON object per line, format version 1:

| Field | Required | Meaning |
|---|---|---|
| `v` | Yes | Format version, `1` |
| `ts` | Yes | UTC timestamp in RFC 3339 format with `Z` |
| `event` | Yes | `start` or `prompt` |
| `provider` | Yes | `claude` or `codex` |
| `session_id` | Yes | Transcript session ID |
| `account_id` | No | Stable account ID |
| `account` | No | Account email or another stable label |
| `host`, `harness`, `source` | No | Optional informational strings; `source` can be `backfill` |

If both account fields are absent or null, the account is unknown from that time. The default path is `${XDG_STATE_HOME:-$HOME/.local/state}/mainframe/account-log.jsonl`. Set `MAINFRAME_ACCOUNT_LOG` to an absolute path to override it. Set any `MAINFRAME_ACCOUNT_LOG` or `XDG_STATE_HOME` override for non-interactive SSH sessions on that machine too, because the collector runs there over SSH. Otherwise it reads the default path. The writer rotates a log over 4 MiB to the same path with `.1` appended. Mainframe reads both files. Each log file must be owned by you and must not be group- or world-writable. The hook creates private files and directories.

Install `scripts/claude-account-log.py` on each machine where you switch accounts. Register both hooks in `settings.json` in every Claude config folder, merging them with existing settings and hooks. A slot folder whose `settings.json` is a symlink to the main one is covered by that registration. With a partial install, an account switch is not visible and later tokens go to the session’s creator account. Replace the placeholder with the absolute path to the script on that machine:

```json
{
  "hooks": {
    "SessionStart": [{"hooks": [{"type": "command", "command": "python3 -I -S /absolute/path/to/claude-account-log.py"}]}],
    "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "python3 -I -S /absolute/path/to/claude-account-log.py"}]}]
  }
}
```

The hook logs every session start or resume and every prompt. This typically produces a few hundred short lines per day. It records no prompts, tokens or credentials.

One card owns each account. A second card for the same account shows `Same account as …`.

The per-account scope label can show `ALL MACHINES`, `N OF M MACHINES`, or `THIS MACHINE ONLY`. While a machine reports incomplete data, every card with account identity (except `Same account as …` cards) shows `incomplete: <machines>`, naming each such machine; usage from those machines may be undercounted. Each chart starts at the first day with data in the last 14 UTC days; a later day without usage shows as a zero bar.

The index is `$XDG_CACHE_HOME/mainframe/usage-index-v9.json`, defaulting to `~/.cache/mainframe/usage-index-v9.json`. The hook’s `account-log.state.json` is a small private cache of tab-separated text with hex-encoded values, not JSON. An older Mainframe keeps its own `usage-index.json`, so mixed versions do not reset each other. The first scan after updating reads recent transcripts again, up to 1 GB per pass, every ten minutes. Totals show **partial** until the scan catches up. When two Mainframes scan one machine, an index lock makes them take turns, with up to 60 seconds of waiting.

### Jev decisions (optional)

The Jev card shows month-to-date spend and verified monthly caps across fresh machines that report the current UTC day and month. Only those machines contribute to the totals, today's decisions, provider calls, cached and denied decisions, and seven UTC days of decisions. Incomplete scans contribute their available values and are marked `PARTIAL`, with the reason by machine. Machines with clocks more than five minutes ahead, or with a future UTC day, do not contribute. Other machine rows show dated last values. The card appears after a machine reports Jev in this Mainframe session. It clears when every current machine either reports Jev absent or has waited 90 seconds without a Jev record, provided at least one machine has explicitly reported absence this session. Offline, stale, error, partial and still-waiting machines keep the card visible. A connected machine that has not sent a Jev record shows as waiting for 90 seconds, then counts as absent until a record arrives. `ALL MACHINES` means every configured machine, except absent machines, contributes. Otherwise `N OF M MACHINES` shows how many contribute and the card names the others with their states.

Mainframe looks for `JEV_LEDGER` first, then `ledger` in the manifest. Otherwise it looks for `ledger.jsonl` in `JEV_STATE_DIR`, then the manifest's `state_dir`. Paths must be absolute or start with `~/`. Put the manifest at `~/.config/mainframe/jev.json`, or under `$XDG_CONFIG_HOME/mainframe/jev.json`:

```json
{
  "state_dir": "~/path/to/jev-state"
}
```

SSH sessions do not get your shell environment. Configure the manifest on each remote machine. Cap precedence is `JEV_MONTHLY_CAP_USD` → the state directory's `config.json` → the manifest → the default. A `config.json` cap wins over the manifest because that is Jev's own order. A cap set through `JEV_MONTHLY_CAP_USD` is invisible over SSH. When Jev gets its cap from the environment, put the same `monthly_cap_usd` in the manifest. The default is $10.00 when the state directory is known. Write `"monthly_cap_usd": 10` in the manifest to confirm that value explicitly, if no `config.json` cap overrides it. A default cap is unverified: its machine row shows the value, but the fleet cap and percentage remain unknown. Unknown caps have the same fleet effect. The headline level also reflects the worst verified machine, and names machines at their own cap. Jev enforces its cap separately on each machine.

The manifest, `config.json`, and ledger must be owned by the user and must not be group- or world-writable. For example, run `chmod 600 ~/.config/mainframe/jev.json` and `chmod 600 <ledger>` for the chosen ledger path. The card shows a fixed error code when discovery or scanning fails.

Days use UTC. Mock rows count in daily totals but do not count toward month-to-date spend. The collector refreshes every five minutes. Its `skipped_lines` field counts invalid timestamps, invalid costs on counted rows, and unreadable complete ledger lines next to the window. An incomplete scan reports `incomplete_reason`: `truncated` when the read limit discards leading bytes, `group_limit` when there are too many decision groups, `overflow` when a cost total overflows, or `unreadable_lines` for skipped lines. When several apply, they take precedence in that order. Older collectors may omit the reason. The reason is null when no scan ran, such as an error or an unconfigured host. An unfinished final line is ignored. Only aggregate counts and dollar amounts leave the machine. Paths, callers and prompts never leave it.

Set `MAINFRAME_JEV_SCAN=0` in the collector's environment on a machine to disable its Jev probe. For a remote host, set it in that host's environment for non-interactive SSH. Removing a machine's manifest removes its manifest configuration and stops scans based on that manifest. The card can still show a `setup` row if the `jev` CLI is found, and scanning continues if `JEV_LEDGER` or `JEV_STATE_DIR` is set in that machine's non-interactive SSH environment. Run `python3 mainframe/collect.py --jev-once` to print one local summary. To check a remote host with the environment the SSH collector sees, run:

```bash
ssh <host> env -i HOME="\$HOME" PATH=/usr/bin:/bin python3 - --jev-once < mainframe/collect.py
```

To disable Jev for the whole fleet, roll back from the repository directory to the previous release, run the refresh, and restart Mainframe:

```bash
git checkout v1.9.0
python3 mainframe/config_manager.py refresh
```

To return later, check out the current release and refresh again, then restart Mainframe:

```bash
git checkout main && git pull --ff-only
python3 mainframe/config_manager.py refresh
```

### What each number means and where it comes from

| Number | Source |
|---|---|
| Limit percentages | Provider endpoint through the account collector; unchanged by transcript scanning |
| Paid allowances | The Claude monthly spend cap and Codex credit balance reported by the same provider probes |
| Forecasts | Local history of limit percentages |
| Token bars | Transcripts across reporting hosts |
| Value at API prices | The same transcript scan, priced at API list rates |
| Running now | Process scan on each reporting machine |

The Agents page starts with a full-width Running now bar. Anthropic, OpenAI Codex and Google Gemini subscriptions fill the next layer. Grok, other services, pay-per-token accounts and separate API credits fill the layer below. Each layer uses balanced rows. Paid allowance rows sit below the plan meters on their account cards. A failed check keeps the last reading and marks it as last known.
Credit balances can appear without plan meters. Mainframe marks balances older than two hours or of unknown age as `Last known`.

When multiple reports match the same meter, Mainframe shows the meter once and names the other reports and their values on the card. Every report grouped on a card must match every other report in that group. A report with local activity keeps its own card and names its meters and the card that shows them. A card named as another visible card's shared-stats partner stays visible and takes priority as the meter's primary card when it covers the matching reports. A match requires the same family and category, the same warning level band, a matching future reset, and fresh readings taken within 15 minutes that agree. Two whole-number readings must match exactly. A whole-number and a fractional reading agree when the whole number is the fractional value rounded or rounded down. Two fractional readings may differ by at most 0.1 percentage point. Older or stale readings stay on their own cards with their age.

Limit readings older than two hours, marked stale by the source, or with an unknown age show their last reading age and source, defaulting to this machine. Their text keeps the warning level, but their bars use a muted fill without critical styling. They do not produce forecasts. A window that has ended shows no percentage.

### Arrange the cards

Select `Arrange` or press `o` on the Agents page to choose which cards you see and in what order. Drag a card by its handle, or use the arrow buttons. A provider heading stands above each run of cards of that provider in a row. In a single column, one heading covers the whole run. Main subscriptions stay in the upper layer, and other cards stay in the lower layer. Your order applies within each layer. Moving Running now places it above, between or below the card layers. Hidden cards still count in all totals, and a line at the bottom of the page shows how many cards are hidden. Reports that share one card move and hide together. The value card always stays below the other cards. `Reset to default` restores the normal page. The choice is stored as `agentArrangement` in `settings.json` on this computer only.

A card with two or more models folds them under a `Models` line. Select the line to open or close the list, or press `m` for all visible cards; each card remembers its state in `agentArrangement`, and `Reset to default` leaves it as it is.

### Running now

Running now counts supported coding-agent CLI processes, including separate worker sessions. It lists this machine first, then the reporting machines in settings order. Select a machine to see its sessions. The bar lists missing reports under the machine cells. The sampler checks process names, command lines, terminals, the working folder name, and only these environment variable names: `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `CODEX_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `DASHSCOPE_API_KEY`, and `QWEN_API_KEY`. Command lines and terminal identifiers are never sent. The environment is read on the machine itself, only the listed names are looked at, and no credential value is stored, shown or sent. Set `MAINFRAME_AGENTS_SCAN=0` to disable the scan. For a remote machine, passing it through SSH works only if its sshd accepts it via `AcceptEnv` or `SetEnv`. Otherwise set it in the remote user's shell startup for non-interactive sessions, or leave the scan on. Processes owned by other users appear without account details. A fresh report is sent about every 10 seconds, only when a new probe result is available. macOS does not show account, billing or project details. A different program named exactly `grok` or `crush` is also counted. Cloud agents and plain API scripts are not counted.

Agents inside containers with a different PID namespace are not counted separately when both namespace links are readable. Billing shows “API key” only when a key variable is set; other sessions are not labelled.

An agent started directly by an agent of the same tool counts once.

Optional limits and account mapping can be added to `hosts.json` and `settings.json`:

```json
{"hosts":[{"name":"laptop","ssh":"laptop","agentCap":3,"agentAccounts":{"~/.claude-work":"work"}}]}
```

```json
{"localAgentCap":4}
```

The mapping value is an account ID from `accounts.json`. A machine stops contributing to the total when its report is over 60 seconds old, its answer is slow or it is unreachable.

Write directories inside the home directory as `~/...` in `agentAccounts`. Remote directories use their host override and do not use local account mappings.
API key rows include only unmapped sessions with a key variable set.

Agents forecasts when a limit may fill or roughly where it will end at the current pace. Mainframe keeps a local history of limit percentages only, with no tokens, prompts or credentials, in `~/.local/state/mainframe/usage-history.json`. Forecasts need a few hours of data or a known window length.

Mainframe stores settings, hosts and accounts under `$XDG_CONFIG_HOME/mainframe/`. Account records use `$XDG_CACHE_HOME/mainframe/agents/`. Storage reports mounted filesystems and Windows drives when available.

Run the offline view checks with `python3 mainframe/tests/v16-smoke.py`. They use temporary XDG directories and fixture hosts.

## License

MIT
