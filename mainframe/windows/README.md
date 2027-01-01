# Mainframe for Windows

The Windows collector sends one read-only metrics sample per second over SSH.
The installer creates a standard local account and gives it access to Windows
performance counters. OpenSSH forces this account to run only the collector.
It cannot request a shell, a terminal, or SSH forwarding through this account.
Use a separate SSH key for each monitoring machine and keep private keys there.

## Prerequisites

- Windows with OpenSSH Server installed and running.
- An administrator PowerShell session for setup. The collector itself is not
  an administrator and uses Windows PowerShell 5.1 or PowerShell 7.
- A reachable SSH port. Setup does not change Windows Firewall or network rules.
- The public SSH key for every monitoring machine that should connect.

Place `setup.ps1` and `collect.ps1` in the same directory. In an elevated
PowerShell session on the Windows host, run:

```powershell
.\setup.ps1 -Account mainframe -AuthorizedKey '<your-public-key>'
```

To allow more machines, pass all their public keys on every run. Setup replaces
the account's entire authorized keys file on each run:

```powershell
.\setup.ps1 -Account mainframe -AuthorizedKey '<first-public-key>','<second-public-key>'
```

Use `-WhatIf` to preview the operation. `-InstallDir` and `-SshdConfig` can
select other paths. Every ancestor of the installation directory must already
exist as a real directory, not a junction or symbolic link. Its owner must be
SYSTEM, Administrators or TrustedInstaller. Other principals must not be able
to delete it, change its permissions or ownership, or delete its children. The
check ignores entries that apply only to descendants and expands generic rights.
Permission to create files or directories or change attributes in an ancestor
is allowed. Standard `C:\` and `C:\ProgramData` permissions are supported. An
existing non-empty installation directory must contain `install-state.json`. Setup never
replaces the ACL of an existing directory it did not create. An existing
directory and state file must have a trusted owner and prevent writes by other
principals. The install path cannot contain quotes,
line breaks, backticks, `$`, `%`, `!`, or `^`. Paths without whitespace also
cannot contain shell operators such as `&`, `|`, `(`, `)` or `;`. If an earlier
installation used another account, uninstall it before selecting a new account.
Account names are converted to lowercase and must contain only ASCII letters,
digits, periods, underscores, or hyphens, with at most 20 characters.

If the account's authorized keys file already exists but install state does not
record it as owned, setup refuses to replace it. Pass `-AdoptExistingKeys` to
save its contents and permissions before replacing it. The protected
`.mainframe-orig` backup remains until uninstall, which restores the original
file and permissions. Do not remove that backup while the installation is active.

To share HWiNFO temperatures, sign in as the local user running HWiNFO and
enable **Reporting to Gadget** in HWiNFO. Then run setup with that account:

```powershell
.\setup.ps1 -Account mainframe -AuthorizedKey '<your-public-key>' -SensorUser '<local-user>'
```

The switch grants the monitor account permission to query values, enumerate
subkeys, receive change notifications, and read the permissions on that user's
HWiNFO Gadget registry key. It does not grant write access or inheritance.
Setup records the original permissions and the ACE it adds. Re-running setup
with the switch is safe. Without the switch, setup leaves sensor access as it is.
If the key is missing, setup continues and temperatures remain off. HWiNFO must
keep **Reporting to Gadget** enabled. If HWiNFO re-creates the key, run setup
again with `-SensorUser` to restore access.

Setup refuses an existing account whose description is not the Mainframe
description unless you explicitly add `-AdoptExistingAccount`. It never grants
administrator membership. Built-in accounts with RIDs 500, 501, 503 or 504
cannot be adopted. Accounts in Administrators, Backup Operators, Remote Desktop
Users, Remote Management Users or Hyper-V Administrators are refused, including
nested membership. The account is hidden from the sign-in screen. Setup records
the adopted account's original enabled state and Performance Monitor Users
membership in the protected `install-state.json` file.

Setup uses `Inline` restart locally and chooses `Deferred` automatically over
SSH. Explicit `-Restart Inline` over SSH requires `-Force`. A deferred one-shot
SYSTEM task runs about one minute later, with a ten-minute time limit. It validates the restart, restores the
backed-up configuration if needed,
and writes its result to `C:\ProgramData\Mainframe\setup-last.json`, or to the
chosen installation directory. The SSH session may disconnect during restart.
Check the result after reconnecting. Setup retains an SSH configuration backup.
Setup reads OpenSSH's `DefaultShell` and chooses a compatible forced command.
If set, `DefaultShell` must be `cmd.exe`, `powershell.exe`, or `pwsh.exe`.
Setup logs the command form and tests both status and the first stream sample.
After restart, both modes generate a temporary key and test the actual SSH
connection. They check two stream samples, status, sensor access when requested,
command refusal, shell refusal and forwarding refusal. The temporary key is
removed even if a check fails or times out. The installer refuses an OpenSSH
configuration containing an `Include` directive unless `-AllowInclude` is
passed. The end-to-end checks remain mandatory with `-AllowInclude` and run
from the host itself. An included file may contain address-dependent `Match`
blocks that apply different rules to remote clients. Check those rules for each
remote client before allowing the connection.
On failure, setup attempts to restore the previous collector, keys, account
state, and SSH configuration. The deferred task applies the same rollback after
restart failure. Any rollback failure is reported in the setup result.

## Upgrading

Run setup again with all intended `-AuthorizedKey` values. An older install
state may incorrectly record a Mainframe-created account as adopted and omit its
original enabled state or group membership. If the account SID matches the
state, its description exactly matches:
`Mainframe monitor (read-only metrics over SSH)`. The built-in and privileged
account checks above must also pass. Setup then records the account as
Mainframe-created.

A foreign description, a missing account, or a refused account cannot use this
upgrade path. Old adopted accounts missing the original state still need manual
restoration before migration. Uninstall applies the same checks to establish
ownership of an older account state.

## Connect

On each monitoring machine, add an entry to
`~/.config/mainframe/hosts.json`. Replace every value in angle brackets. The
`identity` value is the path to that machine's **private** key. The public half
of that key must be included in `-AuthorizedKey` during setup.

```json
{
  "hosts": [
    {
      "name": "Windows",
      "ssh": "<account>@<host>",
      "os": "windows",
      "user": "<account>",
      "port": 22,
      "identity": "<path-to-private-key>"
    }
  ]
}
```

Windows host selection on the Mainframe client is implemented separately.
This collector and its setup do not change the client.

First verify the connection from a monitoring machine:

```sh
ssh -p <port> -i <key> <account>@<host> status
```

It returns one JSON line with `status` set to `ok`, `collector` set to
`win-1`, and `sensors` set to `hwinfo` or `none`. Use `stream` to receive samples. The exact commands `mainframe status`
and `mainframe stream` are accepted too. Every other SSH command, including an
empty command or a plain shell request, returns `{"status":"refused"}`. It exits
with status 2 when run directly. With a PowerShell `DefaultShell` wrapper, the
SSH exit status may be 1 instead.
Disconnect to stop the collector. If the SSH parent is unclear at startup,
the collector checks again every 10 seconds. A stream also stops after 24 hours.
Without a forced command, a collector whose connection drops during startup can run until the 24-hour limit.

### Share a stream

On a Linux host such as `hub`, add `"share": true` to the Windows entry in its
own `hosts.json`.

```json
{"name": "Atlas", "ssh": "atlas", "os": "windows", "share": true}
```

Other monitors can use that reader by setting `"via": "hub"` on their
`atlas` entry and adding a Linux entry with `"ssh": "hub"`. Set one route
per entry. The hub needs its own Windows entry and its own SSH key to reach
`atlas`. Use the same login for readers sharing the hub. Keep direct SSH
access on each monitor for fallback. The reader uses the Linux runtime
directory from `XDG_RUNTIME_DIR` or `/run/user/<uid>`. One reader per alias
holds the SSH connection. Holders and followers exit after 30 seconds without
a first complete line or 15 seconds without another. Each output line has 3 seconds to
reach its monitor. The holder gives SSH up to 2 seconds to exit after EOF and
checks for changes to its SSH options every 5 seconds. If it cannot save the
latest reading, it keeps sending readings to its own monitor.

Mainframe [switches to direct SSH](../../README.md#monitor-your-other-machines) after two
failed shared attempts. It retries the shared route with a wait that starts at
10 minutes. A failed retry doubles the previous wait, up to 4 hours, if the direct
route gave an accepted reading in the 60 seconds before the retry began. Otherwise
the wait returns to 10 minutes. The wait starts at the failure.

## Metrics and limits

The collector reports CPU, memory, fixed disks, network interfaces, and the
largest process groups. The first sample targets delivery within 3 seconds.
It uses two process sweeps about one second apart during CPU pre-sampling. It
waits up to 1.5 seconds for the first NVIDIA reading. If no reading arrives,
GPU is unavailable without an error until the first 15-second timeout.
Timing depends on the host. CPU, memory,
disk, and network update every second.
Uptime uses the first available `System Up Time` counter reading, then advances
with a monotonic stopwatch. Uptime is null until the counter is available.
Processes update on the first two samples and every tenth sample thereafter.
Filesystems, pagefile sizes and network interfaces are read before the first
sample and refreshed every 60 seconds. Pagefile usage updates every second.
The collector avoids WMI because the restricted SSH account receives a
network-logon token that causes WMI queries to time out. It uses registry,
.NET and performance counters instead. The installer still uses WMI while
running as an administrator. The collector reports NVIDIA
GPU readings when `nvidia-smi.exe` is installed in a standard NVIDIA or Windows
location. On multi-GPU systems it consistently reports NVIDIA device index 0.
Other GPU types are unavailable.

CPU usage uses Processor Information `% Processor Utility`, capped at 100%,
to match Task Manager. Process CPU time is scaled to that total utility.

If Processor Information is unavailable, the collector uses the Processor
category's `% Processor Time` for total and per-core usage. It retries the
utility source every 60 seconds and switches back when it works. `cpu.source`
identifies the active source as `utility` or `processor_time`. Process CPU uses
the active total source for scaling. During fallback, the total MHz value comes
from the processor's one-time registry base MHz value, once available.
It may become stale. Per-core MHz is unavailable. CPU is marked n/a only when
neither source can supply a sample.

Memory used follows Task Manager's "In use" definition: physical memory minus
available bytes and modified page-list bytes. If the pagefile query fails,
RAM stays visible and swap values are unavailable.

The probe and its GPU child use `BelowNormal` priority to stay responsive under
full CPU load. Measured cost is about 1% of one core per connected client. Each
client keeps one `nvidia-smi` process running and reads it every five seconds.
A GPU reading is stale after six seconds. If no line arrives for 15 seconds,
the collector stops the GPU process and retries after 15, 30, then 60
seconds. It reports the GPU unavailable while waiting for a retry.
Counter names are English. On non-English Windows, CPU, disk, or network metrics
may show n/a, and early uptime may be null. This is a known limitation.

CPU, drive and liquid temperatures are available when HWiNFO publishes matching
Gadget values in a loaded user hive that the monitor account can read. The
collector checks those values at most every five seconds. It does not start
HWiNFO or poll hardware sensors itself. Battery and agent sessions are not
reported.

The example `../tests/fixtures/windows-sample.json` is synthetic. It illustrates
the shape of a 16-logical-CPU, 128 GiB, RTX 5090 sample, not a live recording.

## Uninstall

Run in an elevated PowerShell session:

```powershell
.\setup.ps1 -Account mainframe -Uninstall
```

This removes the managed SSH block and collector. It removes the public keys
only when install state records ownership. Adopted keys are restored from the
original backup, including their permissions. It disables
an account when the install state records that setup created it, or when an
older state meets the ownership checks above. An adopted account's original
enabled state and Performance Monitor Users membership are
restored. Setup restores the previous sign-in visibility
value, or removes the value it created. It leaves unrelated files alone.
Uninstall removes only the sensor ACE that setup added and leaves other
permissions intact. If the sensor user's hive is not loaded, uninstall finishes
the other steps and records the remaining ACE in `setup-last.json`. Sign in as
the sensor user, then re-run `-Uninstall` to remove it. Setup retains the sensor
cleanup state for this retry. You can also remove that ACE manually in the key's
security settings. Its original SDDL is recorded in `install-state.json` for
reference until cleanup completes.

For `-Uninstall -Restart Deferred`, the directory remains with `setup-last.json`
so you can inspect the task result. Once verified, you may remove that file and
its otherwise empty directory yourself. A deferred failure attempts to restore
files and account state. It restores the SSH configuration unless that file
changed after setup.

## Rolling back

On the Windows host, run `setup.ps1 -Uninstall` in an elevated PowerShell
session, using the same account name if you changed it from `mainframe`.
On each desktop, check out the previous release and edit
`~/.config/mainframe/hosts.json`. Remove the `os`, `user`, `port`, `identity`,
and `pending` keys from the Windows or pending host entries, or remove those
entries entirely. Older releases ignore these keys and may interpret a retained
entry differently.
