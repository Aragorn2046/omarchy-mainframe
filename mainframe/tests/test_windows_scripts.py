"""Offline contracts for the Windows probe and its installer.

These tests do not execute PowerShell. A Windows host must validate runtime,
permissions, actual SSH behavior, sensor access, and performance separately.
"""

import json
import re
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
WINDOWS = ROOT / "windows"
FIXTURE = ROOT / "tests" / "fixtures" / "windows-sample.json"


def function_body(source, name):
    """Extract a top-level PowerShell function, including indented nested blocks."""
    pattern = (rf"(?ms)^function {re.escape(name)}(?:\([^\n]*\))?\s*\{{"
               rf"(?:(?P<inline>[^\n]*?)\}}[ \t]*$|(?P<block>.*?)^\}})")
    match = re.search(pattern, source)
    if match is None:
        raise AssertionError(f"missing function {name}")
    return match.group("inline") if match.group("inline") is not None else match.group("block")


class WindowsScriptTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.collect = (WINDOWS / "collect.ps1").read_text(encoding="utf-8")
        cls.setup = (WINDOWS / "setup.ps1").read_text(encoding="utf-8")
        cls.sample = json.loads(FIXTURE.read_text(encoding="utf-8"))

    def test_artifacts_exist_and_are_portable_text(self):
        for path in (WINDOWS / "collect.ps1", WINDOWS / "setup.ps1", WINDOWS / "README.md", FIXTURE):
            with self.subTest(path=path.name):
                self.assertTrue(path.is_file())
                self.assertTrue(path.read_text(encoding="utf-8").strip())
        # All deliverables, including unmarked PS 5.1 scripts, are ASCII.
        for path in (WINDOWS / "collect.ps1", WINDOWS / "setup.ps1", WINDOWS / "README.md", FIXTURE, Path(__file__)):
            with self.subTest(path=path.name):
                path.read_bytes().decode("ascii")

    def test_probe_forbidden_operations_are_absent(self):
        forbidden = (
            r"Invoke-Expression", r"\biex\s", r"Add-Type", r"Start-Process",
            r"Win32_PerfFormattedData", r"MSAcpi", r"StorageReliability",
            r"Set-ItemProperty", r"New-Item", r"Out-File", r"(?:^|[;&|]\s*)wsl(?:\.exe)?(?:\s|$)",
        )
        for pattern in forbidden:
            with self.subTest(pattern=pattern):
                self.assertIsNone(re.search(pattern, self.collect, re.IGNORECASE))

    def test_probe_modes_are_only_status_and_stream(self):
        section = self.collect.split("$hasOriginalCommand =", 1)[1].split("# Idle priority", 1)[0]
        self.assertIn("GetEnvironmentVariables().Contains('SSH_ORIGINAL_COMMAND')", self.collect)
        self.assertIn("$env:SSH_ORIGINAL_COMMAND", section)
        self.assertIn("$Mode", section)
        self.assertIn("switch -CaseSensitive ($requested)", section)
        for command in ("mainframe stream", "mainframe status", "stream", "status"):
            self.assertIn("'" + command + "'", section)
        self.assertIn("-not $hasOriginalCommand -and $requested -ceq ''", section)
        self.assertIn("status='refused'", section)
        self.assertIn("exit 2", section)

    def test_probe_uses_counter_snapshots_and_bounded_gpu_child(self):
        for name in ("Processor Information", "Memory", "PhysicalDisk", "Paging File", "Process", "System"):
            with self.subTest(category=name):
                self.assertIn("'" + name + "'", self.collect)
        for token in (
            ".ReadCategory()", "[System.Diagnostics.CounterSample]::Calculate($Old, $New)",
            "systemdiagnosticsperfcounterlibsingleinstance", ".ReadLineAsync()",
            ".IsCompleted", "CreateNoWindow = $true", "UseShellExecute = $false",
            "PriorityClass = 'BelowNormal'", "-lms 5000", "$output.Flush()", "86400000L",
        ):
            with self.subTest(token=token):
                self.assertIn(token, self.collect)

    def test_uptime_uses_counter_then_monotonic_anchor(self):
        uptime = function_body(self.collect, "Read-Uptime")
        self.assertIn("if ($null -ne $uptimeAtAnchor)", uptime)
        self.assertIn("$clock.ElapsedMilliseconds - $uptimeAnchorMs", uptime)
        self.assertIn("[Math]::Floor($uptimeAtAnchor + $elapsed)", uptime)
        self.assertIn("(Get-Datum $data 'System Up Time' '').Sample", uptime)
        self.assertIn("[System.Diagnostics.PerformanceCounterType]::ElapsedTime", uptime)
        for token in ("$counter.CounterFrequency -le 0", "$counter.RawValue -le 0",
                      "$counter.CounterTimeStamp -lt $counter.RawValue",
                      "($counter.CounterTimeStamp - $counter.RawValue) / $counter.CounterFrequency",
                      "$script:uptimeAnchorMs = $clock.ElapsedMilliseconds",
                      "$script:uptimeAtAnchor = $seconds", "catch { return $null }"):
            self.assertIn(token, uptime)
        self.assertNotIn("[datetime]::", uptime)
        self.assertNotIn("$boot", uptime)
        loop = self.collect.split("while ($clock.ElapsedMilliseconds -lt 86400000L)", 1)[1]
        self.assertLess(loop.index("$uptime = Read-Uptime"), loop.index("Send-Json $sample"))
        self.assertIn("uptime_s=$uptime", loop)

    def test_cpu_uses_utility_and_monotonic_centisecond_ticks(self):
        cpu = function_body(self.collect, "Read-CpuSample")
        counters = function_body(self.collect, "Read-CpuCounters")
        ticks = function_body(self.collect, "Get-CpuTicks")
        self.assertIn("$data['% Processor Utility']", counters)
        self.assertIn("$data['% Processor Time']", counters)
        self.assertIn("Get-CpuTicks ($utilities['_Total'])", cpu)
        self.assertIn('Get-CpuTicks $utilityDatum $userDatum $privilegedDatum "core:$index"', cpu)
        for token in (
            "TimeStamp100nSec", "/ 100000.0", "Get-Rate $state.sample $current",
            "[Math]::Min(100.0, [Math]::Max(0.0, $utility))", "$userDelta", "$systemDelta",
            "$userDelta / ($userDelta + $systemDelta)", "else { 1.0 }", "$elapsedCs * $utility / 100.0",
            "$state.user +=", "$state.system +=", "$state.idle +=", "[Math]::Floor($state.user)",
        ):
            with self.subTest(token=token):
                self.assertIn(token, ticks)
        self.assertIn("busy_pct=$totalUtility", cpu)
        processes = function_body(self.collect, "Read-Processes")
        self.assertIn("$sweepUtility / $sweepTime", processes)
        self.assertIn("[Math]::Min(100.0", processes)

    def test_cpu_fallback_order_retry_and_failure_reporting(self):
        cpu = function_body(self.collect, "Read-Cpu")
        sample = function_body(self.collect, "Read-CpuSample")
        counters = function_body(self.collect, "Read-CpuCounters")
        self.assertIn("'Processor Information' } else { 'Processor'", counters)
        self.assertIn("$data['% User Time']", counters)
        self.assertIn("$data['% Privileged Time']", counters)
        self.assertIn("$data['% Processor Time']", counters)
        self.assertIn("$utilities = $timeCounters", counters)
        self.assertIn("if ($Source -eq 'utility') { $utilities = $data['% Processor Utility'] }", counters)
        for collection in ("$users", "$privileged", "$utilities", "$timeCounters"):
            self.assertIn(collection + "['_Total']", counters)
        self.assertIn("$cpuSource -ne 'processor_time' -or $clock.ElapsedMilliseconds -ge $nextUtilityRetry", cpu)
        self.assertIn("$script:nextUtilityRetry = $clock.ElapsedMilliseconds + 60000L", cpu)
        self.assertLess(cpu.index("Read-CpuSample 'utility'"), cpu.index("Read-CpuSample 'processor_time'"))
        self.assertIn("catch {", cpu)
        self.assertIn("throw 'processor utility and time counters unavailable'", cpu)
        self.assertIn("source=$cpuSource", sample)
        self.assertIn("$script:cpuSource = $snapshot.source", sample)
        self.assertIn("try { $sample['cpu'] = Read-Cpu } catch { $sample['cpu'] = @{na=$true}; $errors['cpu']", self.collect)
        self.assertNotIn("$errors['cpu']", cpu)

    def test_cpu_switch_preserves_ticks_and_evicts_failed_categories(self):
        cpu = function_body(self.collect, "Read-CpuSample")
        selector = function_body(self.collect, "Read-Cpu")
        counters = function_body(self.collect, "Read-CpuCounters")
        category = function_body(self.collect, "Read-Category")
        reset = function_body(self.collect, "Reset-CpuBaselines")
        ticks = function_body(self.collect, "Get-CpuTicks")
        self.assertIn("$categories.Remove($Name)", category)
        self.assertIn("$categories.Remove($category)", counters)
        self.assertIn("$categories.Remove('Processor Information')", selector)
        self.assertIn("$categories.Remove('Processor')", selector)
        self.assertIn("$script:cpuInstanceSource = ''", counters)
        retry_failure = selector.split("catch {", 1)[1].split("Read-CpuSample 'processor_time'", 1)[0]
        self.assertNotIn("Reset-CpuBaselines", retry_failure)
        self.assertLess(cpu.index("$snapshot = Read-CpuCounters $Source"), cpu.index("try {"))
        self.assertIn("} catch {\n        Reset-CpuBaselines\n        throw", cpu)
        self.assertIn("$name -notmatch '^[0-9]+$'", counters)
        self.assertIn("$name.IndexOf(',')", counters)
        self.assertIn("[Array]::Sort($sortKeys, $sortIndices)", counters)
        self.assertIn("$sortedNames[$i] = $names[$sortIndices[$i]]", counters)
        self.assertIn('"core:$index"', cpu)
        self.assertIn("if ($snapshot.source -ne $cpuSource)", cpu)
        self.assertLess(cpu.index("Reset-CpuBaselines", cpu.index("if ($snapshot.source")), cpu.index("$script:cpuSource = $snapshot.source"))
        self.assertIn("$state.sample = $null", reset)
        self.assertIn("$script:previousTotalTime = $null", reset)
        self.assertIn("$script:previousPerformance = @{}", reset)
        self.assertIn("$script:sweepUtility = 0.0; $script:sweepTime = 0.0", reset)
        for field in ("user", "system", "idle"):
            self.assertNotIn(f"$state.{field} =", reset)
        self.assertIn("if ($null -ne $state.sample)", ticks)
        self.assertIn("$state.sample = $current", ticks)

    def test_cpu_fallback_frequency_uses_static_inventory(self):
        cpu = function_body(self.collect, "Read-CpuSample")
        inventory = function_body(self.collect, "Refresh-Static")
        self.assertIn("$processor.'~MHz'", inventory)
        self.assertIn("$script:cpuClockMhz", inventory)
        self.assertIn("$snapshot.source -eq 'processor_time') { $cpuClockMhz }", cpu)
        self.assertIn("if ($snapshot.source -eq 'utility')", cpu)
        self.assertIn("$frequencies[$index] = $mhz", cpu)

    def test_ram_survives_pagefile_errors(self):
        memory = function_body(self.collect, "Read-Memory")
        self.assertIn("Get-Raw $data 'Modified Page List Bytes' ''", memory)
        self.assertIn("$ramTotal - $available - $modified", memory)
        self.assertIn("$null -ne $swapTotal -and $null -ne $swapUsed", memory)
        page = function_body(self.collect, "Read-PageFileUsage")
        self.assertIn("$script:swapTotal = $null; $script:swapUsed = $null", page)
        self.assertIn("catch { }", page)
        self.assertNotIn("$errors", page)
        self.assertIn("try { $sample['mem'] = Read-Memory }", self.collect)

    def test_gpu_is_long_lived_nonblocking_and_cleaned_up(self):
        start = function_body(self.collect, "Start-Gpu")
        poll = function_body(self.collect, "Poll-Gpu")
        self.assertIn("-lms 5000", start)
        self.assertIn("PriorityClass = 'BelowNormal'", start)
        self.assertIn(".ReadLineAsync()", start)
        self.assertIn("$gpuLineTask.IsCompleted", poll)
        self.assertIn("$gpuErrorTask.IsCompleted", poll)
        self.assertIn("$Now -ge $gpuRetryAt", poll)
        self.assertNotIn("WaitForExit", self.collect)
        self.assertNotIn("PriorityClass = 'Idle'", self.collect)
        self.assertIn("$Now - $freshSince -ge 15000", poll)
        self.assertIn("} finally { Stop-Gpu }", self.collect)
        self.assertIn("$gpuChild.Kill()", function_body(self.collect, "Stop-Gpu"))

    def test_no_wmi_or_cim_in_probe_and_ssh_ancestor_is_checked(self):
        self.assertNotRegex(self.collect, r"(?i)\b(?:Get-CimInstance|Get-WmiObject|CimSession|Invoke-CimMethod)\b")
        self.assertNotRegex(self.collect, r"(?i)\b(?:Add-Type|taskkill(?:\.exe)?)\b")
        self.assertNotRegex(self.setup, r"(?i)\bAdd-Type\b")
        for line in self.setup.splitlines():
            if re.search(r"\bGet-CimInstance\b", line):
                self.assertRegex(line, r"-OperationTimeoutSec\s+(?:2|5)\b")
        ancestor = function_body(self.collect, "Find-SshAncestor")
        for token in ("Read-Category 'Process'", "$data['ID Process']", "$data['Creating Process ID']",
                      "while ($true)",
                      "[Diagnostics.Process]::GetProcessById($parentId)", "$process.StartTime"):
            self.assertIn(token, ancestor)
        pattern = re.search(r"-imatch '([^']+)'", ancestor)[1]
        name_check = re.compile(pattern.replace(r"\z", r"\Z"), re.IGNORECASE)
        for name in ("sshd", "SSHD-session", "sshd#1", "sshd_1234", "sshd-session#2", "sshd-session_5678"):
            self.assertRegex(name, name_check)
        for name in ("notsshd", "sshd_", "sshd_abc", "sshd_123#4", "sshd_1234\n"):
            self.assertNotRegex(name, name_check)
        check = function_body(self.collect, "Test-SshSession")
        self.assertIn("[Diagnostics.Process]::GetProcessById($sshdPid)", check)
        self.assertIn("$process.StartTime", check)
        self.assertIn("-eq $sshdStartTicks", check)
        self.assertIn("if (-not (Test-SshSession)) { break }", self.collect)

    def test_ssh_ancestor_distinguishes_found_gone_and_unknown(self):
        ancestor = " ".join(function_body(self.collect, "Find-SshAncestor").split())
        self.assertTrue(ancestor.startswith("$process = $null try {"))
        self.assertIn("if ($null -eq $ids -or $null -eq $parents) { return 'unknown' }", ancestor)
        self.assertIn('foreach ($datum in $ids.Values) { $byId[[int]$datum.RawValue] = [string]$datum.InstanceName }', ancestor)
        self.assertIn("if ($null -eq $instance) { return 'unknown' }", ancestor)
        self.assertIn("if ($null -eq $parent) { return 'unknown' }", ancestor)
        self.assertIn("if ($seen.ContainsKey($parentId)) { return 'unknown' }", ancestor)
        self.assertIn("if (-not $byId.ContainsKey($parentId)) { return 'gone' }", ancestor)
        reused = "if ($ticks -gt $childTicks) { return 'gone' }"
        self.assertLess(ancestor.index('while ($true)'), ancestor.index(reused))
        self.assertLess(ancestor.index(reused), ancestor.index("-imatch"))
        self.assertIn("$script:sshdPid = $parentId return 'found'", ancestor)
        self.assertIn("$childId = $parentId $childTicks = $ticks } } catch { return 'unknown' }", ancestor)
        self.assertEqual(ancestor.count("return 'gone'"), 2)

    def test_ssh_stream_exits_cleanly_if_ancestor_is_gone_at_startup(self):
        stream = self.collect.split("$nextTick = 0L\ntry {\n", 1)[1]
        self.assertTrue(" ".join(stream.split()).startswith(
            "$sshAncestor = Find-SshAncestor if ($hasOriginalCommand -and $sshAncestor -eq 'gone') { exit 0 }"))
        for token in ("TotalPhysicalMemory", "Poll-Gpu", "Refresh-Static", "Refresh-Inventory", "Send-Json $sample"):
            self.assertLess(stream.index("exit 0"), stream.index(token))
        self.assertTrue(stream.endswith("} finally { Stop-Gpu }\nexit 0\n"))

    def test_ssh_stream_retries_unknown_ancestor_every_ten_seconds(self):
        loop = self.collect.split("while ($clock.ElapsedMilliseconds -lt 86400000L)", 1)[1]
        self.assertIn("if ($sshAncestor -eq 'unknown' -and $now -ge $nextAncestorSearch) { "
                      "$sshAncestor = Find-SshAncestor "
                      "if ($hasOriginalCommand -and $sshAncestor -eq 'gone') { break } "
                      "$nextAncestorSearch = $clock.ElapsedMilliseconds + 10000L }", " ".join(loop.split()))
        self.assertLess(loop.index("$now -ge $nextAncestorSearch"), loop.index("$now -ge $nextInventory"))
        self.assertLess(loop.index("if ($hasOriginalCommand -and $sshAncestor -eq 'gone')"), loop.index("Send-Json $sample"))
        self.assertLess(loop.index("if (-not (Test-SshSession))"), loop.index("Refresh-Inventory"))
        self.assertEqual(self.collect.count("$sshAncestor = Find-SshAncestor"), 2)

    def test_collector_limits_optional_probes(self):
        self.assertIn("$nextInventory = $clock.ElapsedMilliseconds + 60000L", self.collect)
        self.assertIn("$Now -ge $gpuRetryAt", self.collect)
        self.assertIn("$now - $lastTemp -ge 5000", self.collect)
        self.assertIn("$sampleIndex -le 2 -or $sampleIndex % 10 -eq 0", self.collect)
        self.assertNotIn("Refresh-Lhm", self.collect)
        self.assertIn("supported=$false", self.collect)

    def test_hot_paths_avoid_pipeline_cmdlets(self):
        forbidden = r"\b(?:Where-Object|Sort-Object|ForEach-Object|Select-Object|Measure-Object)\b"
        for name in ("Read-Processes", "Read-Cpu", "Read-CpuSample", "Read-CpuCounters", "Read-Network"):
            with self.subTest(function=name):
                body = function_body(self.collect, name)
                self.assertNotRegex(body, forbidden)
                expected = 1 if name in ("Read-Processes", "Read-CpuCounters") else 0
                self.assertEqual(body.count("Read-Category "), expected)
        counters = function_body(self.collect, "Read-CpuCounters")
        self.assertIn("$users.Count -ne $cpuInstanceCount", counters)
        self.assertIn("[Array]::Sort($sortKeys, $sortIndices)", counters)
        self.assertIn("foreach ($instance in $cpuInstances)", function_body(self.collect, "Read-CpuSample"))

    def test_array_sorts_use_primitive_indices(self):
        # PowerShell 5.1 can pass a converted copy of an object array to Sort.
        pattern = re.compile(
            r"(?i)\[array\]::sort\s*\(\s*(\$\w+)\s*,\s*(\$\w+)\s*([,)])"
        )
        for name, script in (("collect.ps1", self.collect), ("setup.ps1", self.setup)):
            with self.subTest(script=name):
                calls = list(pattern.finditer(script))
                self.assertEqual(len(calls), len(re.findall(r"(?i)\[array\]::sort\s*\(", script)))
                for call in calls:
                    items = re.escape(call.group(2)) + r"(?!\w)"
                    array_type = r"\[\s*(?:int|int32|system\.int32)\s*\[\s*\]\s*\]"
                    scalar_type = r"\[\s*(?:int|int32|system\.int32)\s*\]"
                    allowed_type = array_type if call.group(3) == ")" else rf"(?:{array_type}|{scalar_type})"
                    self.assertIsNotNone(re.search(rf"(?i){allowed_type}\s*{items}", script),
                                         f"{name}: unsupported sort argument {call.group(2)}")
                    self.assertIsNone(re.search(rf"(?i)\[\s*(?:system\.)?object\s*\[\s*\]\s*\]\s*{items}", script),
                                      f"{name}: object array passed to Sort: {call.group(2)}")

    def test_process_groups_keep_instance_casing_and_rank_eight(self):
        body = function_body(self.collect, "Read-Processes")
        for token in (
            "$ids = $data['ID Process']", "$privateSets = $data['Working Set - Private']",
            "$processorTimes = $data['% Processor Time']", "foreach ($idDatum in $ids.get_Values())",
            "$instance = [string]$idDatum.InstanceName", "[System.StringComparer]::OrdinalIgnoreCase",
            "$instance.LastIndexOf('#')", "$name = $instance.Substring(0, $suffix)",
            "$group = @($name, 0, 0.0, 0.0, $false)", "[char]0x00D7",
            "[int[]]$cpuIndices", "[int[]]$memIndices",
            "$cpuKeys[$cpuCount] = -[double]$group[2]", "$memKeys[$memCount] = -[double]$group[3]",
            "$cpuIndices[$cpuCount] = $cpuCount", "$memIndices[$memCount] = $memCount",
            "[Array]::Sort($cpuKeys, $cpuIndices)", "[Array]::Sort($memKeys, $memIndices)",
            "$cpuGroups[$cpuIndices[$i]]", "$memGroups[$memIndices[$i]]",
            "Sort-EqualRanks $cpuKeys $cpuIndices $cpuCount", "Sort-EqualRanks $memKeys $memIndices $memCount",
            "$cpuKeys[$i] = [double]::PositiveInfinity",
            "[Math]::Min(8, $cpuCount)", "[Math]::Min(8, $memCount)",
        ):
            with self.subTest(token=token):
                self.assertIn(token, body)
        for prefix in ("cpu", "mem"):
            fill = f"${prefix}Indices[${prefix}Count] = ${prefix}Count"
            sort = f"[Array]::Sort(${prefix}Keys, ${prefix}Indices)"
            ties = f"Sort-EqualRanks ${prefix}Keys ${prefix}Indices ${prefix}Count"
            read = f"${prefix}Groups[${prefix}Indices[$i]]"
            self.assertLess(body.index(fill), body.index(sort))
            self.assertLess(body.index(sort), body.index(ties))
            self.assertLess(body.index(ties), body.index(read))
        self.assertNotIn("foreach ($instance in $ids.Keys)", body)
        self.assertNotIn("[ordered]@{", body.split("foreach ($group in $groups.get_Values())", 1)[0])

    def test_equal_process_ranks_preserve_input_order(self):
        body = function_body(self.collect, "Sort-EqualRanks")
        for token in ("[int]$start = 0", "$end -lt $Count -and $Keys[$end] -eq $Keys[$start]",
                      "[Array]::Sort($Indices, $start, ($end - $start))", "$start = $end"):
            self.assertIn(token, body)

    def test_json_is_ascii_escaped_after_serialization(self):
        self.assertIn("[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)", self.collect)
        escape = function_body(self.collect, "ConvertTo-AsciiJson")
        pattern = re.search(r"\[regex\]::Replace\(\$Json, '([^']+)', \$asciiEscape\)", escape).group(1)
        self.assertEqual(pattern, r"[^\x00-\x7e]")
        self.assertIn(r"return ('\u{0:x4}' -f [int][char]$Match.Value[0])", self.collect)
        send = function_body(self.collect, "Send-Json")
        self.assertLess(send.index("ConvertTo-Json"), send.index("ConvertTo-AsciiJson $line"))

        # Model .NET's UTF-16 regex matching for BMP and supplementary characters.
        value = {"name": "Code \u00d78", "astral": "\U0001f680", "control": "\n"}
        serialized = json.dumps(value, ensure_ascii=False)
        utf16 = serialized.encode("utf-16-le", "surrogatepass")
        units = "".join(chr(int.from_bytes(utf16[i:i + 2], "little")) for i in range(0, len(utf16), 2))
        escaped = re.sub(pattern, lambda match: r"\u%04x" % ord(match.group()), units)
        self.assertTrue(escaped.isascii())
        self.assertIn(r"\u00d7", escaped)
        self.assertIn(r"\ud83d\ude80", escaped)
        self.assertEqual(json.loads(escaped), value)

    def test_force_command_uses_the_openssh_default_shell(self):
        self.assertIn("'HKLM:\\SOFTWARE\\OpenSSH' -Name 'DefaultShell'", self.setup)
        self.assertIn("[IO.Path]::GetFileName($defaultShell)", self.setup)
        self.assertIn("if ($psExe -notmatch '\\s' -and $probePath -notmatch '\\s')", self.setup)
        self.assertIn('$forceCommand = "$psExe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $probePath forced"', self.setup)
        self.assertIn("$shellName -imatch '^(powershell|pwsh)\\.exe$'", self.setup)
        self.assertIn('$forceCommand = "& `"$psExe`" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probePath`" forced"', self.setup)
        self.assertIn('$forceCommand = "`"$psExe`" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probePath`" forced"', self.setup)
        self.assertIn('"    ForceCommand $forceCommand"', self.setup)
        self.assertIn("Unquoted paths cannot contain shell metacharacters.", self.setup)
        self.assertEqual(self.setup.count("Log 'ForceCommand form:"), 3)

    def test_installer_restricts_user_and_validates_configuration(self):
        for token in (
            "# BEGIN mainframe-monitor", "# END mainframe-monitor", "S-1-5-32-558",
            "S-1-5-32-544", "S-1-5-18", "Test-RestrictedMember", "SetAccessRuleProtection($true, $false)",
            "AuthorizedKeysFile", "ForceCommand", "PermitTTY no", "AllowTcpForwarding no",
            "AllowAgentForwarding no", "AllowStreamLocalForwarding no", "X11Forwarding no",
            "PermitTunnel no", "PasswordAuthentication no", "KbdInteractiveAuthentication no",
            "-t -f $Path", "Restore-Config", "ShouldProcess", "Disable-LocalUser",
        ):
            with self.subTest(token=token):
                self.assertIn(token, self.setup)
        self.assertNotRegex(self.setup, r"(?im)^\s*Add-LocalGroupMember\b[^\r\n]*Administrators")
        self.assertIn("$firstMatch.Index", self.setup)
        self.assertIn("-cnotmatch", self.setup)
        self.assertIn("[Security.Cryptography.RandomNumberGenerator]::Create()", self.setup)
        self.assertIn("UTF8Encoding($false)", self.setup)

    def test_deferred_restart_and_uninstall_have_recovery(self):
        for token in (
            "ValidateSet('Inline','Deferred')", "New-ScheduledTaskPrincipal -UserId 'SYSTEM'",
            "Register-ScheduledTask", "Unregister-ScheduledTask", "setup-last.json",
            "Get-FileHash", "Get-NetTCPConnection -State Listen", "OwningProcess",
            "Copy-Item -LiteralPath $backup -Destination $config -Force",
        ):
            with self.subTest(token=token):
                self.assertIn(token, self.setup)

    def test_deferred_helpers_serialize_function_definitions(self):
        serialization = self.setup.split("$helpers = @(", 1)[1].split("$txJson =", 1)[0]
        self.assertIn('if (-not (Test-Path ("Function:\\" + $name)))', serialization)
        self.assertIn('"function " + $name + " {"', serialization)
        self.assertIn('(Get-Item ("Function:\\" + $name)).Definition', serialization)
        self.assertIn("[Environment]::NewLine", serialization)
        self.assertNotIn("FunctionDefinitionAst", serialization)

    def test_deferred_runner_includes_transitive_helpers(self):
        declared = re.search(r"\$helperNames\s*=\s*@\(([^)]*)\)", self.setup)
        self.assertIsNotNone(declared)
        helper_names = re.findall(r"'([^']+)'", declared.group(1))
        self.assertTrue(helper_names)
        self.assertEqual(len(helper_names), len({name.lower() for name in helper_names}))

        functions = re.findall(r"(?m)^function ([\w-]+)(?:\([^\n]*\))?\s*\{", self.setup)
        function_names = {name.lower(): name for name in functions}
        self.assertEqual(len(function_names), len(functions))
        self.assertTrue({name.lower() for name in helper_names} <= function_names.keys())
        commands = re.compile(
            r"(?:^|[({;|=&]|\breturn\b|\bthrow\b)\s*("
            + "|".join(map(re.escape, functions)) + r")(?=$|[\s(])",
            re.IGNORECASE | re.MULTILINE,
        )

        def called_by(source):
            return {match.lower() for match in commands.findall(source)}

        template = self.setup.split("$template = @'", 1)[1].split("'@", 1)[0]
        direct_calls = called_by(template)
        self.assertTrue({"remove-installation", "restore-transaction", "test-sshendtoend"} <= direct_calls)
        pending = list(direct_calls)
        reachable = set()
        while pending:
            name = pending.pop()
            if name in reachable:
                continue
            reachable.add(name)
            pending.extend(called_by(function_body(self.setup, function_names[name])) - reachable)
        self.assertSetEqual({name.lower() for name in helper_names}, reachable)

    def test_existing_account_ownership_and_lowercase(self):
        for token in (
            "[switch]$AdoptExistingAccount", "$Account.ToLowerInvariant()",
            r"\A[A-Za-z0-9._-]{1,20}\z", r"\A[a-z0-9._-]{1,20}\z",
            "$user.Description -cne $description -and -not $AdoptExistingAccount",
            "install-state.json", "accountCreated=$transaction.accountOwned", "accountSid=$user.SID.Value",
            "$oldState.accountCreated -eq $true", "Protect-Path $statePath $false $user.SID",
            "keysOwned=($keysRecorded -and -not $cleanupOnly)", "$oldState.keysOwned -eq $true",
        ):
            with self.subTest(token=token):
                self.assertIn(token, self.setup)
        removal = function_body(self.setup, "Remove-Installation")
        self.assertIn("if ($Transaction.keysOwned", removal)
        self.assertIn("if ($Transaction.accountOwned) { Disable-LocalUser", removal)
        self.assertIn("$accountObject.SID.Value -ne $Transaction.accountSid", removal)
        self.assertIn("Disable-LocalUser", removal)

    def test_legacy_account_ownership_upgrade_requires_matching_safe_account(self):
        legacy = self.setup.split("    $upgradeAccountOwned = $false\n", 1)[1].split(
            "    if (-not $Uninstall -and -not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'collect.ps1')))", 1
        )[0]
        outer = re.search(r"(?ms)^    if \((?P<condition>.*?)\) \{\n(?P<body>.*?)^    \}", legacy)
        self.assertIsNotNone(outer)
        self.assertEqual(
            outer.group("condition"),
            "-not $cleanupOnly -and $null -ne $oldState -and $oldState.accountCreated -ne $true -and "
            "($null -eq $oldState.adoptedEnabled -or $null -eq $oldState.adoptedMonitorMember)",
        )
        branch = re.search(
            r"(?ms)^        if \((?P<condition>.*?)\) \{\n(?P<owned>.*?)"
            r"^        \} else \{\n(?P<foreign>.*?)^        \}",
            outer.group("body"),
        )
        self.assertIsNotNone(branch)
        self.assertRegex(
            branch.group("condition"),
            r"(?s)^\$null -ne \$user\s+-and\s+\$user\.Description -ceq \$description\s+-and\s+"
            r"\$user\.SID\.Value -notmatch '-\(500\|501\|503\|504\)\$'\s+-and\s+"
            r"-not \(Test-RestrictedMember \$user\.SID\)$",
        )
        self.assertEqual(branch.group("owned").strip(), "$upgradeAccountOwned = $true")
        self.assertEqual(
            branch.group("foreign").strip(),
            "Fail 'The existing adopted account state does not record its original enabled state "
            "and group membership. Restore them manually before migration.'",
        )
        self.assertLess(self.setup.index("$oldState.accountSid -ne $user.SID.Value"), self.setup.index(legacy))
        self.assertIn(
            "$accountOwned = -not $cleanupOnly -and $null -ne $user -and ($upgradeAccountOwned -or "
            "($null -ne $oldState -and $oldState.accountCreated -eq $true))",
            self.setup,
        )
        self.assertIn("accountOwned=$accountOwned", self.setup)
        self.assertIn("accountCreated=$transaction.accountOwned", self.setup)
        log = "Recorded the existing Mainframe-created account as owned (upgrade from an older installation)."
        self.assertEqual(self.setup.count(log), 1)
        self.assertLess(self.setup.index("[IO.File]::WriteAllText($statePath"), self.setup.index(log))

    def test_readme_explains_legacy_account_upgrade(self):
        readme = (WINDOWS / "README.md").read_text(encoding="ascii")
        upgrade = readme.split("## Upgrading\n", 1)[1].split("\n## ", 1)[0]
        for phrase in ("account SID matches", "description exactly matches", "built-in and privileged",
                       "foreign description", "manual", "Uninstall applies the same checks"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, upgrade)

    def test_rollback_covers_files_groups_and_both_restart_modes(self):
        backup = function_body(self.setup, "Backup-ManagedFile")
        self.assertIn(".mainframe-prev", backup)
        self.assertIn("[IO.File]::Copy($Path, $backup, $false)", backup)
        self.assertLess(self.setup.index("Backup-ManagedFile $probePath"), self.setup.index("Copy-Item -LiteralPath $source -Destination $probePath"))
        self.assertLess(self.setup.index("Backup-ManagedFile $keysPath"), self.setup.index("[IO.File]::WriteAllText($keysPath"))
        rollback = function_body(self.setup, "Restore-Transaction")
        for token in (
            "Copy-Item -LiteralPath $file.backup -Destination $file.path", "Remove-Item -LiteralPath $file.path",
            "SetSecurityDescriptorSddlForm($file.acl)", "Remove-LocalGroupMember", "Add-LocalGroupMember",
            "Enable-LocalUser", "Disable-LocalUser", "$Transaction.monitorMember", "$Transaction.enabled",
            "Restore-HiddenValue $Transaction.user $Transaction.hiddenBefore",
        ):
            with self.subTest(token=token):
                self.assertIn(token, rollback)
        self.assertGreaterEqual(self.setup.count("Restore-Transaction $transaction"), 2)
        self.assertIn("'Restore-Transaction'", self.setup.split("$helperNames =", 1)[1])
        self.assertIn("ConvertTo-Json -InputObject $transaction", self.setup)

    def test_group_lookup_uses_sid_resolved_adsi_fallback(self):
        members = function_body(self.setup, "Get-GroupMembers")
        self.assertIn("Get-LocalGroupMember -SID $GroupSid", members)
        self.assertIn("catch {", members)
        self.assertIn("$GroupSid.Translate([Security.Principal.NTAccount])", members)
        self.assertIn('[ADSI]"WinNT://$env:COMPUTERNAME/$groupName,group"', members)
        self.assertIn("InvokeMember('objectSid'", members)
        self.assertIn("Get-GroupMembers $groupSid", function_body(self.setup, "Test-RestrictedMember"))
        self.assertNotIn("function Is-AdminMember", self.setup)
        self.assertIn("Get-GroupMembers $monitorSid", self.setup)

    def test_hidden_account_default_shell_and_stream_self_test(self):
        self.assertIn(r"Winlogon\SpecialAccounts\UserList", self.setup)
        self.assertIn("-Name $Account -PropertyType DWord -Value 0", self.setup)
        self.assertIn("hiddenOriginal", self.setup)
        self.assertIn("$Transaction.hiddenManaged", function_body(self.setup, "Remove-Installation"))
        self.assertIn("$shellName -inotmatch '^(cmd|powershell|pwsh)\\.exe$'", self.setup)
        self.assertIn("OpenSSH DefaultShell must be cmd.exe, powershell.exe or pwsh.exe", self.setup)
        check = function_body(self.setup, "Self-Test")
        for token in (
            "-File $Probe status", "CreateNoWindow = $true", "UseShellExecute = $false", "stream'",
            ".ReadLineAsync()", ".IsCompleted", ".AddSeconds(15)", "$sample.cpu", "$sample.mem",
            "$sample.cpu.na", "$sample.mem.na", "Stop-ProcessTree $child.Id",
        ):
            with self.subTest(token=token):
                self.assertIn(token, check)

    def test_status_checks_only_registry_before_stream_inventory(self):
        status = self.collect.split("if ($selected -eq 'status')", 1)[1].split("# PID plus creation", 1)[0]
        self.assertIn("sensors = $(if (Test-Hwinfo) { 'hwinfo' } else { 'none' })", status)
        self.assertIn("exit 0", status)
        self.assertNotIn("Read-Category", status)
        self.assertLess(self.collect.index("if ($selected -eq 'status')"), self.collect.index("$sshAncestor = Find-SshAncestor"))

    def test_inventory_and_static_data_are_ready_for_first_sample(self):
        initial = self.collect.split("# Read cheap inventory before the first sample", 1)[1]
        before_loop = initial.split("while ($clock.ElapsedMilliseconds -lt 86400000L)", 1)[0]
        for token in ("Refresh-Static", "Refresh-Inventory", "60000L"):
            self.assertIn(token, before_loop)
        loop = initial.split("while ($clock.ElapsedMilliseconds -lt 86400000L)", 1)[1]
        self.assertLess(loop.index("Read-PageFileUsage"), loop.index("$sample['mem'] = Read-Memory"))
        self.assertLess(loop.index("$uptime = Read-Uptime"), loop.index("Send-Json $sample"))
        self.assertIn("$now -ge $nextInventory", loop)
        self.assertIn("$nextInventory = $clock.ElapsedMilliseconds + 60000L", loop)
        for obsolete in ("Advance-Inventory", "$slowCursor", "$slowNext", "$staticCursor"):
            self.assertNotIn(obsolete, self.collect)
        for token in ("[Environment]::ProcessorCount", "TotalPhysicalMemory"):
            self.assertIn(token, self.collect)

    def test_cpu_priming_and_process_ratio_cover_same_sweep(self):
        warmup = self.collect.split("# Establish CPU and process baselines", 1)[1]
        self.assertLess(warmup.index("Read-Cpu"), warmup.index("Read-Processes"))
        self.assertLess(warmup.index("Read-Processes"), warmup.index("$processReadyAt = $clock.ElapsedMilliseconds + 1000L"))
        self.assertLess(warmup.index("$processReadyAt = $clock.ElapsedMilliseconds + 1000L"), warmup.index("Send-Json $sample"))
        self.assertIn("$now -ge $processReadyAt -and -not $waitingForGpu", warmup)
        ticks = function_body(self.collect, "Get-CpuTicks")
        self.assertIn("utility=$null", ticks)
        self.assertIn("$state.utility = $null", ticks)
        cpu = function_body(self.collect, "Read-CpuSample")
        self.assertIn("$script:sweepUtility += $totalUtility * $elapsed", cpu)
        self.assertIn("$script:sweepTime += $timeRate * $elapsed", cpu)
        procs = function_body(self.collect, "Read-Processes")
        self.assertIn("$sweepUtility / $sweepTime", procs)
        self.assertLess(procs.index("$sweepUtility / $sweepTime"), procs.index("$script:sweepUtility = 0.0"))
        self.assertIn("$script:sweepTime = 0.0", procs)
        self.assertNotIn("[datetime]::UtcNow - $boot", self.collect)

    def test_gpu_hang_marks_unavailable_and_uses_bounded_backoff(self):
        down = function_body(self.collect, "Set-GpuDown")
        for token in ("Stop-Gpu", "present=$true; na=$true", "$script:gpuError = $Reason", "15000L", "30000L", "60000L", "$script:gpuRetryAt = $Now + $delay"):
            self.assertIn(token, down)
        poll = function_body(self.collect, "Poll-Gpu")
        self.assertIn("$Now - $freshSince -ge 15000", poll)
        self.assertIn("Set-GpuDown $Now 'GPU query timed out'", poll)
        self.assertIn("$gpuAge -ge 6000 -and $gpuAge -lt 15000", self.collect)
        self.assertIn("$gpuChild.Kill()", function_body(self.collect, "Stop-Gpu"))
        self.assertNotIn("taskkill", self.collect)

    def test_forced_marker_refuses_shell_but_local_argument_mode_remains(self):
        section = self.collect.split("$hasOriginalCommand =", 1)[1].split("# Idle priority", 1)[0]
        marker = section.split("$requested =", 1)[0]
        self.assertIn("$Mode -ceq 'forced'", marker)
        self.assertIn("$Marker -ceq 'forced'", marker)
        self.assertIn("-not $hasOriginalCommand", marker)
        self.assertIn("status='refused'", marker)
        self.assertIn("exit 2", marker)
        self.assertIn("else { ([string]$Mode).Trim() }", section)
        self.assertIn("$requested = 'stream'", section)
        self.assertEqual(len(re.findall(r'^\s*\$forceCommand = .* forced"$', self.setup, re.M)), 3)

    def test_include_requires_opt_in_and_does_not_skip_verification(self):
        self.assertIn("[switch]$AllowInclude", self.setup)
        include_check = self.setup.index("-not $AllowInclude -and [regex]::IsMatch")
        self.assertLess(include_check, self.setup.index("$PSCmdlet.ShouldProcess"))
        pattern = re.search(r"-not \$AllowInclude -and \[regex\]::IsMatch\(\$text, '([^']+)'\)", self.setup).group(1)
        for text, expected in (("Include sshd_config.d/*.conf\n", True), ("  include=other.conf\n", True), ("# Include ignored.conf\n", False), ("Match User include\n", False)):
            with self.subTest(text=text):
                self.assertEqual(bool(re.search(pattern, text)), expected)
        self.assertIn("Test-SshEndToEnd $sshdExe $ports[0] $Account $keysPath", self.setup)
        self.assertIn("Test-SshEndToEnd $sshd $ports[0] $transaction.user $transaction.keysPath", self.setup)

    def test_supplied_keys_are_validated_before_changes_and_cleaned_up(self):
        validate = function_body(self.setup, "Assert-AuthorizedKeys")
        self.assertIn("Join-Path (Split-Path -Parent $Sshd) 'ssh-keygen.exe'", validate)
        self.assertIn("for ($i = 0; $i -lt $Keys.Count; $i++)", validate)
        self.assertIn("$Keys[$i] -cnotmatch $keyPattern", validate)
        self.assertIn("[IO.Path]::GetTempFileName()", validate)
        self.assertIn('[IO.File]::WriteAllText($temporary, $Keys[$i] + "`n", $utf8NoBom)', validate)
        self.assertIn("Invoke-HiddenProcess $keygen @('-l', '-f', $temporary) 10000", validate)
        self.assertIn("$result.timedOut -or $result.exitCode -ne 0", validate)
        self.assertIn('"Authorized key {0} failed validation." -f ($i + 1)', validate)
        self.assertIn('"Authorized key {0} has an invalid format." -f ($i + 1)', validate)
        self.assertIn('"Could not remove the temporary file for authorized key {0}." -f ($i + 1)', validate)
        self.assertNotRegex(validate, r'(?m)^\s*(?:Fail|throw|Log|Write-\w+).*\$Keys\[')
        self.assertLess(validate.index("finally {"), validate.index("[IO.File]::Delete($temporary)"))
        self.assertLess(validate.index("Invoke-HiddenProcess $keygen"), validate.index("$Keys[$i] -cnotmatch $keyPattern"))
        preflight = self.setup.index("Assert-AuthorizedKeys $sshdExe $AuthorizedKey")
        self.assertLess(self.setup.index("$sshdExe = Get-SshdPath"), preflight)
        self.assertLess(preflight, self.setup.index("$PSCmdlet.ShouldProcess"))
        self.assertLess(preflight, self.setup.index("New-LocalUser -Name $Account"))
        self.assertLess(preflight, self.setup.index("[IO.File]::WriteAllText($keysPath"))

    def test_account_is_enabled_only_after_restricted_sshd_restart(self):
        install = self.setup.split("    if (-not $Uninstall) {\n        $transaction.accountTouched = $true", 1)[1]
        before_restart = install.split("    if ($Restart -eq 'Inline') {", 1)[0]
        self.assertRegex(before_restart, r"New-LocalUser -Name \$Account[^\n]* -Disabled\s*\}")
        self.assertNotIn("Enable-LocalUser", before_restart)
        self.assertNotIn("Enable-InstallAccount", before_restart)
        self.assertIn("enabled=($null -ne $user -and $user.Enabled)", self.setup)

        enable = function_body(self.setup, "Enable-InstallAccount")
        lookup = function_body(self.setup, "Get-TransactionAccount")
        self.assertIn("Get-LocalUser -ErrorAction Stop", lookup)
        self.assertIn("$_.Name -ieq $Transaction.user", lookup)
        self.assertIn("Get-TransactionAccount $Transaction", enable)
        self.assertIn("if ($null -eq $accountObject)", enable)
        self.assertIn("$accountObject.SID.Value -ne $Transaction.accountSid", enable)
        self.assertIn("if (-not $accountObject.Enabled) { Enable-LocalUser", enable)
        inline = install.split("    if ($Restart -eq 'Inline') {", 1)[1].split("# The protected SYSTEM task", 1)[0]
        self.assertLess(self.setup.index("Write-Encoded $SshdConfig $newText $encoding"), self.setup.index("Restart-AndVerify $ports"))
        self.assertLess(inline.index("Restart-AndVerify $ports"), inline.index("Enable-InstallAccount $transaction"))
        self.assertLess(inline.index("Enable-InstallAccount $transaction"), inline.index("Test-SshEndToEnd"))
        self.assertIn("else { Enable-InstallAccount $transaction; Test-SshEndToEnd", inline)

        deferred = self.setup.split("$template = @'", 1)[1].split("'@", 1)[0]
        self.assertLess(deferred.index("Restart-Service -Name sshd"), deferred.index("if (-not $ready)"))
        self.assertLess(deferred.index("if (-not $ready)"), deferred.index("Enable-InstallAccount $transaction"))
        self.assertLess(deferred.index("Enable-InstallAccount $transaction"), deferred.index("Test-SshEndToEnd"))
        self.assertIn("else { Enable-InstallAccount $transaction; Test-SshEndToEnd", deferred)

    def test_rollback_secures_initially_disabled_account_before_old_ssh_config(self):
        secure = function_body(self.setup, "Disable-RollbackAccount")
        for token in ("$Transaction.accountTouched", "$Transaction.accountCreatedNow",
                      "$Transaction.accountExisted", "$Transaction.enabled",
                      "$accountObject.SID.Value -ne $Transaction.accountSid",
                      "if ($accountObject.Enabled) { Disable-LocalUser"):
            with self.subTest(token=token):
                self.assertIn(token, secure)
        rollback = function_body(self.setup, "Restore-Transaction")
        self.assertIn("Get-TransactionAccount $Transaction", secure)
        self.assertIn("Get-TransactionAccount $Transaction", rollback)
        self.assertIn("$null -eq $accountObject -and $Transaction.accountExisted", rollback)
        self.assertIn("if ($Transaction.enabled -and -not $accountObject.Enabled) { Enable-LocalUser", rollback)
        self.assertIn("if (-not $Transaction.enabled -and $accountObject.Enabled) { Disable-LocalUser", rollback)
        deferred = self.setup.split("$template = @'", 1)[1].split("'@", 1)[0]
        deferred_catch = deferred.split("} catch {\n    $result.status = 'failed'", 1)[1]
        inline_catch = self.setup.rsplit("} catch {\n    $reason = $_.Exception.Message", 1)[1]
        for section, restore in ((deferred_catch, "Copy-Item -LiteralPath $backup -Destination $config"),
                                 (inline_catch, "Restore-Config $backup $newHash")):
            with self.subTest(path=restore):
                self.assertLess(section.index("Disable-RollbackAccount $transaction"), section.index(restore))
                self.assertLess(section.index("if (-not $accountSafeForRollback)"), section.index(restore))
                self.assertLess(section.index(restore), section.index("Restore-Transaction $transaction"))

    def test_ssh_verification_checks_all_operations_and_always_cleans_key(self):
        verify = function_body(self.setup, "Test-SshEndToEnd")
        for token in ("'ssh-keygen.exe'", "'ssh.exe'", "Protect-Path $directory $true $null", "'ed25519'", "'-N', ''", "$append.Write($keyBytes", "$append.SetLength($length)", "BatchMode=yes", "StrictHostKeyChecking=accept-new", "UserKnownHostsFile=", "IdentitiesOnly=yes", "'mainframe status'", "'cmd /c whoami'", "@('-T') + $base", "Test-ForwardDenied $ssh $base", "finally", "current.Remove($index, $segment.Length)", "Remove-Item -LiteralPath $directory -Recurse"):
            with self.subTest(token=token):
                self.assertIn(token, verify)
        invoke = function_body(self.setup, "Invoke-HiddenProcess")
        self.assertIn("WaitForExit($TimeoutMs)", invoke)
        self.assertIn("[int]$TimeoutMs = 20000", self.setup)
        start = function_body(self.setup, "New-HiddenProcess")
        self.assertIn("UseShellExecute = $false", start)
        self.assertIn("CreateNoWindow = $true", start)
        forward = function_body(self.setup, "Test-ForwardDenied")
        for token in ("'-N', '-L', '127.0.0.1:1:127.0.0.1:1'", "-OwningProcess $process.Id", "ConnectAsync('127.0.0.1', 1)", "administratively prohibited", "AddSeconds(20)"):
            self.assertIn(token, forward)
        address = function_body(self.setup, "Get-VerificationAddress")
        self.assertIn("foreach ($listener in $listeners)", address)
        inline = self.setup.split("if ($Restart -eq 'Inline')", 1)[1].split("# The protected SYSTEM task", 1)[0]
        self.assertLess(inline.index("Restart-AndVerify"), inline.index("Test-SshEndToEnd"))
        self.assertLess(inline.index("Test-SshEndToEnd"), inline.index("Remove-TransactionBackups"))
        deferred = self.setup.split("$template = @'", 1)[1].split("'@", 1)[0]
        self.assertLess(deferred.index("Restart-Service"), deferred.index("Test-SshEndToEnd"))
        self.assertLess(deferred.index("Test-SshEndToEnd"), deferred.index("Remove-TransactionBackups"))
        self.assertIn("Restore-Transaction $transaction", deferred)

    def test_ssh_refusals_require_nonzero_exit_and_a_matching_response(self):
        verify = function_body(self.setup, "Test-SshEndToEnd")
        command = re.search(r"if \(([^\n]+)\) \{ throw 'SSH command refusal check failed\.'", verify)
        self.assertIsNotNone(command)
        self.assertEqual(set(command.group(1).split(" -or ")), {
            "$refused.timedOut", "$refused.exitCode -eq 0", "$null -eq $parsed",
            "$parsed.status -isnot [string]", "$parsed.status -cne 'refused'",
        })
        self.assertIn("$refused.stdout.Trim() | ConvertFrom-Json -ErrorAction Stop", verify)

        shell = re.search(r"(?m)^\s*\$refusedShell = (.+)$", verify)
        self.assertIsNotNone(shell)
        self.assertEqual(set(shell.group(1).split(" -and ")), {
            "$null -ne $parsed", "$parsed.status -is [string]",
            "$parsed.status -ceq 'refused'", "$shell.exitCode -ne 0",
        })
        self.assertIn("$shell.stdout.Trim() | ConvertFrom-Json -ErrorAction Stop", verify)
        self.assertIn("$closedShell = -not $shell.stdout.Trim() -and $shell.exitCode -ne 0", verify)
        self.assertIn("if ($shell.timedOut -or -not ($refusedShell -or $closedShell))", verify)

    def test_self_test_terminates_and_verifies_descendants(self):
        tree = function_body(self.setup, "Stop-ProcessTree")
        self.assertIn('"ParentProcessId=$ProcessId"', tree)
        self.assertLess(tree.index("Stop-ProcessTree ([int]$descendant.ProcessId)"), tree.index("$process.Kill()"))
        self.assertGreaterEqual(tree.count('"ParentProcessId=$ProcessId"'), 3)
        self.assertIn("Children of process $ProcessId remain", tree)
        self.assertIn("Stop-ProcessTree $child.Id", function_body(self.setup, "Self-Test"))

    def test_directory_and_adopted_account_safety(self):
        self.assertIn("-not (Test-Path -LiteralPath $statePath) -and @(Get-ChildItem", self.setup)
        self.assertIn("if ($directoryOwned) { $transaction.dirTouched = $true; Protect-Path $InstallDir", self.setup)
        self.assertIn("-not $transaction.dirTouched -and $transaction.directoryOwned", self.setup)
        self.assertIn("Assert-SafeDirectory $InstallDir", self.setup)
        self.assertIn("Assert-SafeDirectory $statePath", self.setup)
        self.assertIn("-(500|501|503|504)$", self.setup)
        groups = function_body(self.setup, "Test-RestrictedMember")
        self.assertIn("@(544, 551, 555, 580, 578)", groups)
        self.assertIn("$pending.Enqueue($member.SID)", groups)
        self.assertIn("adoptedEnabled=$transaction.adoptedEnabled", self.setup)
        self.assertIn("adoptedMonitorMember=$transaction.adoptedMonitorMember", self.setup)
        removal = function_body(self.setup, "Remove-Installation")
        for token in ("$Transaction.adoptedEnabled", "$Transaction.adoptedMonitorMember", "Add-LocalGroupMember", "Remove-LocalGroupMember", "Enable-LocalUser", "Disable-LocalUser"):
            self.assertIn(token, removal)

    def test_ssh_restart_defaults_to_deferred_and_explicit_inline_needs_force(self):
        self.assertIn("$PSBoundParameters.ContainsKey('Restart')", self.setup)
        self.assertIn("$env:SSH_CONNECTION -or $env:SSH_CLIENT", self.setup)
        self.assertIn("$overSsh = Test-SshAncestor", self.setup)
        self.assertIn("$overSsh -and -not $explicitRestart) { $Restart = 'Deferred'", self.setup)
        self.assertIn("$overSsh -and $explicitRestart -and $Restart -eq 'Inline' -and -not $Force", self.setup)

    def test_readme_covers_first_sample_and_installer_boundaries(self):
        readme = (WINDOWS / "README.md").read_text(encoding="ascii")
        for phrase in ("3 seconds", "one second apart", "before the first", "every 60 seconds", "network-logon token", "15, 30, then 60", "temporary key", "forwarding", "-AllowInclude", "Backup Operators", "Remote Desktop", "Remote Management", "Hyper-V", "-Restart Inline", "-Force", "plain shell request", "original enabled state"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, readme)

    def test_readme_covers_address_dependent_includes_and_rollback(self):
        readme = (WINDOWS / "README.md").read_text(encoding="ascii")
        for phrase in ("from the host itself", "address-dependent `Match`",
                       "different rules to remote clients", "Check those rules"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, readme)
        rollback = readme.split("## Rolling back\n", 1)[1].split("\n## ", 1)[0]
        for phrase in ("setup.ps1 -Uninstall", "On each desktop", "check out the previous release",
                       "hosts.json", "`os`", "`user`", "`port`", "`identity`", "`pending`",
                       "remove those", "Older releases ignore these keys"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, rollback)

    def test_readme_explains_refusal_exit_codes_and_uptime_sources(self):
        readme = (WINDOWS / "README.md").read_text(encoding="ascii")
        for phrase in ("status 2 when run directly", "PowerShell `DefaultShell` wrapper",
                       "SSH exit status may be 1", "`System Up Time` counter reading",
                       "monotonic stopwatch", "Uptime is null until the counter is available"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, readme)

    def test_readme_explains_metrics_cost_commands_and_ownership(self):
        readme = (WINDOWS / "README.md").read_text(encoding="utf-8")
        for token in (
            "BelowNormal", "1% of one core", "one `nvidia-smi`", "refused", "-AdoptExistingAccount",
            "hidden from the sign-in screen", "% Processor Utility", '"In use"', "modified page-list bytes",
            "Counter names are English", "non-English Windows", "known limitation",
        ):
            with self.subTest(token=token):
                self.assertIn(token, readme)

    def test_readme_explains_cpu_fallback(self):
        readme = (WINDOWS / "README.md").read_text(encoding="ascii")
        for token in ("`% Processor Time`", "every 60 seconds", "`cpu.source`", "`processor_time`",
                      "registry base MHz", "Per-core MHz is unavailable"):
            with self.subTest(token=token):
                self.assertIn(token, readme)

    def test_managed_block_patterns_handle_supported_line_endings(self):
        # Extract the installer's patterns so this checks the actual expressions.
        block_pattern = re.search(r"\$blockPattern = '([^']+)'", self.setup).group(1)
        first_match = re.search(r"\$firstMatch = \[regex\]::Match\(\$without, '([^']+)'\)", self.setup).group(1)
        block_pattern = block_pattern.replace(r"\z", r"\Z")
        for newline in ("\n", "\r\n", "\r"):
            with self.subTest(newline=repr(newline)):
                previous = newline.join((
                    "Port 2222", "# BEGIN mainframe-monitor (managed by Mainframe setup.ps1)",
                    "Match User mainframe", "    PermitTTY no", "# END mainframe-monitor",
                    "Match Group admins", "    AllowTcpForwarding yes", "",
                ))
                without = re.sub(block_pattern, "", previous)
                self.assertNotIn("mainframe-monitor", without)
                match = re.search(first_match, without)
                self.assertIsNotNone(match)
                self.assertEqual(without[match.start():].splitlines()[0], "Match Group admins")
                self.assertEqual(without[:match.start()], "Port 2222" + newline)

    def test_managed_block_preserves_comments_attached_to_match(self):
        block_pattern = re.search(r"\$blockPattern = '([^']+)'", self.setup).group(1).replace(r"\z", r"\Z")
        match_pattern = re.search(r"\$firstMatch = \[regex\]::Match\(\$without, '([^']+)'\)", self.setup).group(1)
        for newline in ("\n", "\r\n", "\r"):
            for prefix in ("Port 22" + newline + "# Global" + newline + newline, ""):
                with self.subTest(newline=repr(newline), prefix=repr(prefix)):
                    comments = "# Admin rules" + newline + "  # Keep with admins" + newline
                    original = prefix + comments + "Match Group administrators" + newline + "    PermitTTY yes" + newline
                    match = re.search(match_pattern, original)
                    self.assertIsNotNone(match)
                    self.assertEqual(match.start(), len(prefix))
                    managed = newline.join((
                        "# BEGIN mainframe-monitor (managed by Mainframe setup.ps1)",
                        "Match User mainframe", "    PermitTTY no", "# END mainframe-monitor", "",
                    ))
                    installed = original[:match.start()] + managed + original[match.start():]
                    removed = re.sub(block_pattern, "", installed)
                    self.assertEqual(removed, original)
                    self.assertEqual(re.search(match_pattern, removed).start(), len(prefix))

    def test_fixed_drive_inventory_uses_directory_metadata(self):
        inventory = function_body(self.collect, "Refresh-Inventory")
        for token in (
            "[System.IO.DriveInfo]::GetDrives()", "[System.IO.DriveType]::Fixed", "$drive.IsReady",
            "$drive.TotalSize", "$drive.TotalFreeSpace", "$drive.Name", "$drive.VolumeLabel",
            "$label = 'Local Disk'", "device=$device; mount=$mount; total=$size; used=$used; label=$label",
            "$device -ieq $env:SystemDrive", "$script:rootTotal = $newRootTotal",
        ):
            with self.subTest(token=token):
                self.assertIn(token, inventory)

    def test_pagefile_uses_counter_and_locked_file_directory_metadata(self):
        inventory = function_body(self.collect, "Refresh-Inventory")
        page = function_body(self.collect, "Read-PageFileUsage")
        for token in ("Read-Category 'Paging File'", "$data['% Usage']", "$instance -eq '_Total'",
                      "[System.IO.FileInfo]::new($path)", "$file.Directory.GetFiles($file.Name)",
                      "$candidate.Name -ieq $file.Name", "size=[long]$match.Length"):
            self.assertIn(token, inventory)
        pattern = re.search(r"\$instance -replace '([^']+)'", inventory).group(1)
        self.assertEqual(re.sub(pattern, '', r'\??\C:\pagefile.sys'), r'C:\pagefile.sys')
        for token in ("Get-Datum $data '% Usage' $page.instance", "CounterSample]::Calculate($datum.Sample)",
                      "$total += [long]$page.size", "$page.size * $percent / 100.0",
                      "$percent -lt 0 -or $percent -gt 100", "catch { }"):
            self.assertIn(token, page)
        self.assertNotRegex(inventory, r'(?i)FileStream|OpenRead|ReadAllBytes')
        self.assertNotIn("$slowErrors['pagefile']", self.collect)

    def test_network_interfaces_use_ipv4_gateways_and_byte_totals(self):
        inventory = function_body(self.collect, "Refresh-Inventory")
        network = function_body(self.collect, "Read-Network")
        self.assertIn("[System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()", inventory)
        for token in ("[System.Net.NetworkInformation.NetworkInterfaceType]::Loopback",
                      "[System.Net.NetworkInformation.NetworkInterfaceType]::Tunnel", "$adapter.Description",
                      "$adapter.Name", "$adapter.GetIPStatistics()", "$stats.BytesReceived", "$stats.BytesSent",
                      "[System.Net.NetworkInformation.OperationalStatus]::Up", "$adapter.GetIPProperties().GatewayAddresses",
                      "[System.Net.Sockets.AddressFamily]::InterNetwork", "$gateway.Address.Equals([System.Net.IPAddress]::Any)",
                      "if ($null -eq $firstGateway) { $firstGateway = $name }",
                      "if (-not $isVirtual -and $null -eq $firstPhysical) { $firstPhysical = $name }",
                      "if ($null -ne $firstPhysical) { $firstPhysical } else { $firstGateway }"):
            self.assertIn(token, network)
        pattern = re.search(r'\$isVirtual = "\$description \$name" -match \'([^\']+)\'', network).group(1)
        for name in ('Hyper-V', 'Virtual adapter', 'vEthernet', 'WSL', 'VPN', 'Tailscale', 'TAP', 'Wintun', 'WireGuard', 'Loopback'):
            with self.subTest(name=name):
                self.assertIsNotNone(re.search(pattern, name))
        self.assertIsNone(re.search(pattern, 'Intel Ethernet'))

    def test_static_registry_inventory_has_windows_version_and_cpu(self):
        static = function_body(self.collect, "Refresh-Static")
        for token in (r'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion', "$osInfo.ProductName",
                      "$osInfo.DisplayVersion", "$osInfo.CurrentBuild", "$osInfo.UBR", "$build -ge 22000",
                      "-replace 'Windows 10', 'Windows 11'", "'10.0.{0}.{1}' -f $build",
                      r'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0', "$processor.ProcessorNameString",
                      "$processor.'~MHz'"):
            self.assertIn(token, static)
        self.assertEqual(self.collect.count("\nRefresh-Static\n"), 1)
        self.assertIn("[Environment]::ProcessorCount", self.collect)
        self.assertIn("Microsoft.VisualBasic.Devices.ComputerInfo", self.collect)

    def test_hwinfo_hives_label_priority_range_and_status(self):
        sids = function_body(self.collect, "Get-HwinfoSids")
        self.assertIn("[Microsoft.Win32.Registry]::Users.GetSubKeyNames()", sids)
        self.assertIn("'S-1-5-18', 'S-1-5-19', 'S-1-5-20'", sids)
        pattern = re.search(r"\$name -match '([^']+)'", sids).group(1)
        for sid in ('S-1-5-21-1-2-3-1001', 'S-1-12-1-123'):
            self.assertRegex(sid, pattern)
        for name in ('.DEFAULT', 'S-1-5-21-1-2-3-1001_Classes'):
            self.assertNotRegex(name, pattern)
        opener = function_body(self.collect, "Open-HwinfoKey")
        self.assertIn(r'\Software\HWiNFO64\VSB', opener)
        self.assertIn('$false', opener)
        self.assertIn('catch { return $null }', opener)
        temp = function_body(self.collect, "Read-Temperature")
        expected = ["CPU Package", "CPU (Tctl/Tdie)", "CPU Die (average)", "CPU (Tctl)", "CPU (Tdie)", "Core Max", "CPU"]
        wanted_line = next(line for line in temp.splitlines() if 'foreach ($wanted in @(' in line)
        self.assertEqual(re.findall(r"'([^']+)'", wanted_line), expected)
        for token in ("$key.GetValueNames()", "'^Label(\\d+)$'", '$key.GetValue("ValueRaw$index")',
                      "'Drive Temperature*'", "'Liquid Temperature'", "source='hwinfo'", "package_c=$package",
                      "disk_c=$disk", "liquid_c=$liquid", "@{na=$true}", "finally { $key.Dispose() }"):
            self.assertIn(token, temp)
        valid = function_body(self.collect, "Valid-Temperature")
        self.assertIn('$number -ge 1 -and $number -le 130', valid)
        number = function_body(self.collect, "Parse-Number")
        self.assertIn('[double]::IsNaN', number)
        self.assertIn('[double]::IsInfinity', number)
        self.assertNotIn("$errors['temps']", self.collect)
        self.assertIn("$now - $lastTemp -ge 5000", self.collect)

    def test_sensor_ace_uses_ps51_safe_inheritance(self):
        for name, script in (('setup.ps1', self.setup), ('collect.ps1', self.collect)):
            with self.subTest(script=name):
                self.assertIsNone(re.search(r'\bAceFlags\s*-(?:band|bor)\b', script, re.IGNORECASE))
        ace = function_body(self.setup, 'Set-SensorAce')
        self.assertIn('if ($insert -eq $acl.Count -and $acl[$i].IsInherited) { $insert = $i }', ace)

    def test_sensor_access_is_one_exact_non_inherited_ace_with_rollback(self):
        self.assertIn('[string]$SensorUser', self.setup)
        setup = self.setup.split('if ($SensorUser) {', 1)[1].split("$hiddenPath =", 1)[0]
        for token in ('Get-LocalUser -Name $SensorUser', 'Open-SensorKey $sensorSid $false $false',
                      'HWiNFO sensor key not found for $SensorUser; temperatures stay off.',
                      'userSid=$sensorSid; monitorSid=$user.SID.Value; originalSddl=$null; added=$false',
                      'Set-SensorAce $existing $true $transaction', '$transaction.requireSensors = $true'):
            self.assertIn(token, setup)
        ace = function_body(self.setup, 'Set-SensorAce')
        exact = function_body(self.setup, 'Test-SensorAce')
        for token in ('QueryValues, EnumerateSubKeys, Notify, ReadPermissions',
                      'GetSecurityDescriptorSddlForm', 'RawSecurityDescriptor', 'CommonAce',
                      '[Security.AccessControl.AceFlags]::None', '[Security.AccessControl.AceQualifier]::AccessAllowed',
                      '$acl.InsertAce($insert, $ace)', '$acl.RemoveAce($found)',
                      'AccessControlSections]::Access', '$key.SetAccessControl($security)',
                      '$Transaction.sensorChanges +=', '$null -eq $acl'):
            self.assertIn(token, ace)
        for token in ('AceFlags]::None', '$Ace.AccessMask -eq $Mask', '$Ace.SecurityIdentifier.Value -eq $Sid.Value',
                      '-not $Ace.IsCallback', 'AceQualifier]::AccessAllowed'):
            self.assertIn(token, exact)
        for token in ('FullControl', 'SetAccessRuleProtection', 'SetSecurityDescriptorSddlForm'):
            self.assertNotIn(token, ace)
        self.assertIn('sensorAccess=$transaction.sensorAccess', self.setup)
        self.assertIn('Set-SensorAce $Transaction.sensorAccess $false $Transaction', function_body(self.setup, 'Remove-Installation'))
        rollback = function_body(self.setup, 'Restore-Transaction')
        self.assertIn('Set-SensorAce $change.access (-not $change.added) $null', rollback)
        self.assertIn('$i = $sensorChanges.Count - 1', rollback)
        self.assertIn('sensor permissions:', rollback)
        self.assertIn('sensor user must sign in', function_body(self.setup, 'Open-SensorKey'))

    def test_sensor_status_is_enforced_by_both_restart_modes(self):
        verify = function_body(self.setup, 'Test-SshEndToEnd')
        self.assertIn("$parsed.sensors -cnotin @('hwinfo', 'none')", verify)
        self.assertIn("$RequireSensors -and $parsed.sensors -cne 'hwinfo'", verify)
        self.assertIn('SSH HWiNFO sensor access check failed', verify)
        self.assertIn('$Account $keysPath $transaction.requireSensors', self.setup)
        self.assertIn('$transaction.user $transaction.keysPath $transaction.requireSensors', self.setup)
        readme = (WINDOWS / 'README.md').read_text(encoding='ascii')
        for text in ('-SensorUser', 'Reporting to Gadget', 'query values', 'enumerate', 'notifications',
                     'does not grant write access', 're-creates the key', 'Uninstall removes only the sensor ACE',
                     'original SDDL', 'network-logon token'):
            with self.subTest(text=text):
                self.assertIn(text, readme)

    def test_ssh_stream_requires_two_bounded_valid_samples_and_closes_client(self):
        verify = function_body(self.setup, 'Test-SshEndToEnd')
        stream = verify.split("$verifyStream = New-HiddenProcess", 1)[1].split(
            "$refused = Invoke-HiddenProcess", 1)[0]
        for token in (
            "$ssh ($base + @('mainframe stream'))", 'StandardError.ReadToEndAsync()',
            'StandardOutput.ReadLineAsync()', '[Diagnostics.Stopwatch]::StartNew()',
            '$samples -lt 2 -and $streamClock.ElapsedMilliseconds -lt 20000',
            'ConvertFrom-Json -InputObject $line -ErrorAction Stop',
            "$sample.os -cne 'windows'", '$sample -isnot [pscustomobject]',
            '$sample.cpu -isnot [pscustomobject]', "$null -ne $sample.cpu.PSObject.Properties['na']",
            '$sample.mem -isnot [pscustomobject]', '[Convert]::GetTypeCode($total)',
            '[TypeCode]::Int64', '[TypeCode]::Double', '[double]::IsNaN',
            '[double]::IsInfinity', '[double]$total -le 0', '$samples++',
            "if ($samples -lt 2) { throw", 'finally {', '$verifyStream.Kill()',
            '$verifyStream.WaitForExit(5000)', '$verifyStream.Dispose()',
        ):
            with self.subTest(token=token):
                self.assertIn(token, stream)
        self.assertIn('$process.StandardInput.Close()', function_body(self.setup, 'New-HiddenProcess'))
        self.assertLess(verify.index("'mainframe status'"), verify.index("'mainframe stream'"))
        self.assertLess(verify.index("'mainframe stream'"), verify.index('current.Remove($index, $segment.Length)'))
        self.assertIn('if ($added)', verify)
        self.assertIn('$append.SetLength($length)', verify)
        self.assertIn('Remove-Item -LiteralPath $directory -Recurse', verify)
        self.assertIn('FromMinutes(10)', self.setup)
        self.assertNotIn('FromMinutes(3)', self.setup)

    def test_install_ancestors_refuse_unsafe_owners_links_and_delete_rights(self):
        check = function_body(self.setup, 'Assert-SafeAncestors')
        for token in (
            '[IO.Directory]::GetParent($Path)', '$ancestor = $ancestor.Parent',
            '$item -isnot [IO.DirectoryInfo]', '[IO.FileAttributes]::ReparsePoint',
            '$adminSid.Value', '$systemSid.Value',
            'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
            '$owner.Value -notin $trusted', '$null -eq $descriptor.DiscretionaryAcl',
            'Delete, ChangePermissions, TakeOwnership, DeleteSubdirectoriesAndFiles',
            'if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }',
            'if ($rule.IdentityReference.Value -in $trusted) { continue }',
            '$acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])',
            'PropagationFlags]::InheritOnly', 'if ($inheritOnly) { continue }',
            'Convert-AncestorRights ([int]$rule.FileSystemRights)',
            '$rights -band $danger', "Unsafe InstallDir ancestor '$name'",
        ):
            with self.subTest(token=token):
                self.assertIn(token, check)
        rights = re.search(r"\$danger = \[int\]\[Security.AccessControl.FileSystemRights\]'([^']+)'", check)
        self.assertIsNotNone(rights)
        self.assertNotIn('WriteData', rights.group(1))
        self.assertNotIn('AppendData', rights.group(1))
        self.assertLess(check.index('if ($inheritOnly) { continue }'),
                        check.index('Convert-AncestorRights ([int]$rule.FileSystemRights)'))
        self.assertLess(self.setup.index('Assert-SafeAncestors $InstallDir'),
                        self.setup.index("$probePath = Join-Path $InstallDir"))
        self.assertIn("$installItem -isnot [IO.DirectoryInfo]", self.setup)
        self.assertIn("$stateItem -isnot [IO.FileInfo]", self.setup)

    def test_install_ancestor_effective_acl_examples(self):
        check = function_body(self.setup, 'Assert-SafeAncestors')
        convert = function_body(self.setup, 'Convert-AncestorRights')
        retained = re.search(r'\$mapped = \$Mask -band (0x[0-9A-Fa-f]+)', convert)
        self.assertIsNotNone(retained)
        self.assertEqual(int(retained.group(1), 16), 0x0FFFFFFF)
        mappings = re.findall(
            r'if \(\(\$Mask -band (0x[0-9A-Fa-f]+|-?\d+)\) -ne 0\) '
            r'\{ \$mapped = \$mapped -bor (0x[0-9A-Fa-f]+) \}', convert)
        self.assertEqual(len(mappings), 4)
        mappings = {int(bit, 0) & 0xFFFFFFFF: int(value, 16) for bit, value in mappings}
        self.assertEqual(mappings, {
            0x10000000: 0x1F01FF,  # GENERIC_ALL
            0x40000000: 0x120116,  # GENERIC_WRITE
            0x20000000: 0x1200A0,  # GENERIC_EXECUTE
            0x80000000: 0x120089,  # GENERIC_READ
        })
        self.assertIn('return $mapped', convert)
        rights = re.search(r"\$danger = \[int\]\[Security.AccessControl.FileSystemRights\]'([^']+)'", check)
        self.assertIsNotNone(rights)
        bits = {'Delete': 0x10000, 'ChangePermissions': 0x40000,
                'TakeOwnership': 0x80000, 'DeleteSubdirectoriesAndFiles': 0x40}
        danger = 0
        for right in rights.group(1).split(', '):
            danger |= bits[right]
        self.assertEqual(danger, 0xD0040)

        admins = 'S-1-5-32-544'
        system = 'S-1-5-18'
        installer = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
        users = 'S-1-5-32-545'
        authenticated = 'S-1-5-11'
        trusted = {admins, system, installer}

        def ace(principal, mask, inheritance=(), propagation=(), access='Allow'):
            return {'principal': principal, 'mask': mask, 'inheritance': inheritance,
                    'propagation': propagation, 'access': access}

        both = ('ContainerInherit', 'ObjectInherit')
        inherit_only = ('InheritOnly',)
        # The capability SID's suffix is a placeholder for the reported host SID.
        root = {'owner': installer, 'protected': True, 'aces': [
            ace(authenticated, 0x4),
            ace(authenticated, 0xE0010000, both, inherit_only),
            ace(system, 0x1F01FF, both), ace(admins, 0x1F01FF, both),
            ace(users, 0x200A9, both), ace('S-1-15-3-65536-1234', 0xA1),
        ]}
        program_data = {'owner': system, 'protected': True, 'aces': [
            ace('S-1-3-0', 0x10000000, both, inherit_only),
            ace(system, 0x1F01FF, both), ace(admins, 0x1F01FF, both),
            ace(users, 0x200A9, both), ace(users, 0x116, ('ContainerInherit',)),
        ]}

        # Reproduce the check from the extracted mask and mappings without PowerShell.
        def safe(acl):
            if acl['owner'] not in trusted or acl['aces'] is None:
                return False
            for entry in acl['aces']:
                if (entry['access'] != 'Allow' or 'InheritOnly' in entry['propagation']
                        or entry['principal'] in trusted):
                    continue
                mask = entry['mask']
                mapped = mask & int(retained.group(1), 16)
                for bit, value in mappings.items():
                    if mask & bit:
                        mapped |= value
                if mapped & danger:
                    return False
            return True

        for name, acl in (('C root', root), ('ProgramData', program_data)):
            with self.subTest(directory=name):
                self.assertTrue(acl['protected'])
                self.assertTrue(safe(acl))
            for right, mask in (('delete', 0x10000), ('delete child', 0x40),
                                ('change permissions', 0x40000), ('take ownership', 0x80000),
                                ('generic all', 0x10000000), ('generic rights with delete', 0xE0010000)):
                with self.subTest(directory=name, unsafe=right):
                    self.assertFalse(safe({**acl, 'aces': acl['aces'] + [ace(users, mask)]}))
        for mask in (0x80000000, 0x20000000, 0x40000000, 0xE0000000, 0x116):
            with self.subTest(allowed_mask=hex(mask)):
                self.assertTrue(safe({**root, 'aces': root['aces'] + [ace(users, mask)]}))
        self.assertTrue(safe({**root, 'aces': root['aces'] + [ace(users, 0x1F01FF, access='Deny')]}))
        self.assertFalse(safe({**root, 'owner': users}))
        self.assertFalse(safe({**root, 'aces': None}))
        direct = list(root['aces'])
        direct[1] = {**direct[1], 'propagation': ()}
        self.assertFalse(safe({**root, 'aces': direct}))
        self.assertTrue(safe({**root, 'aces': root['aces'] + [
            ace(users, 0x10000, both, ('NoPropagateInherit', 'InheritOnly'))]}))
        self.assertFalse(safe({**root, 'aces': root['aces'] + [
            ace(users, 0x10000, both, ('NoPropagateInherit',))]}))
        strict = function_body(self.setup, 'Assert-SafeDirectory')
        for right in ('WriteData', 'AppendData', 'WriteExtendedAttributes', 'WriteAttributes'):
            self.assertIn(right, strict)

    def test_existing_keys_require_adoption_and_restore_contents_and_acl(self):
        self.assertIn('[switch]$AdoptExistingKeys', self.setup)
        self.assertIn('$oldState.keysOwned -eq $true', self.setup)
        self.assertIn('$adoptKeysNow -and -not $AdoptExistingKeys', self.setup)
        self.assertIn("$keysOriginalPath = $keysPath + '.mainframe-orig'", self.setup)
        self.assertIn('An original authorized keys backup already exists', self.setup)
        self.assertIn('$keysOriginalAcl = (Get-Acl -LiteralPath $keysPath -ErrorAction Stop).Sddl', self.setup)
        self.assertLess(self.setup.index('$adoptKeysNow -and -not $AdoptExistingKeys'),
                        self.setup.index('$transaction.accountTouched = $true'))
        for token in (
            'Backup-ManagedFile $keysOriginalPath', '[IO.File]::Copy($keysPath, $keysOriginalPath, $false)',
            'Protect-Path $keysOriginalPath $false $null', 'keysAdopted=$transaction.keysAdopted',
            'keysOriginalAcl=$transaction.keysOriginalAcl', 'Assert-SafeDirectory $keysOriginalPath',
            'keysOwned=($keysRecorded -and -not $cleanupOnly)',
        ):
            with self.subTest(token=token):
                self.assertIn(token, self.setup)
        remove = function_body(self.setup, 'Remove-Installation')
        for token in (
            '$Transaction.keysOwned -and $Transaction.keysAdopted',
            'Copy-Item -LiteralPath $Transaction.keysOriginalPath -Destination $Transaction.keysPath',
            'SetSecurityDescriptorSddlForm($Transaction.keysOriginalAcl)',
            'Set-Acl -LiteralPath $Transaction.keysPath',
            'Remove-Item -LiteralPath $Transaction.keysOriginalPath',
            'elseif ($Transaction.keysOwned -and',
        ):
            with self.subTest(token=token):
                self.assertIn(token, remove)
        self.assertLess(remove.index('Set-Acl -LiteralPath $Transaction.keysPath'),
                        remove.index('Remove-Item -LiteralPath $Transaction.keysOriginalPath'))

    def test_signed_out_sensor_cleanup_retains_retry_state_and_reports_both_modes(self):
        remove = function_body(self.setup, 'Remove-Installation')
        for token in (
            'Users.OpenSubKey([string]$Transaction.sensorAccess.userSid, $false)',
            'if ($null -eq $hive) { $sensorPending = $true }',
            'Set-SensorAce $Transaction.sensorAccess $false $Transaction',
            'keysOwned=$false', 'sensorAccess=$Transaction.sensorAccess',
            'sensorCleanupPending=$true', 'WriteAllText($Transaction.statePath',
            'sensor ACE left in place (user signed out); re-run -Uninstall while signed in',
        ):
            with self.subTest(token=token):
                self.assertIn(token, remove)
        self.assertLess(remove.index('$sensorPending = $true'), remove.index('$Transaction.keysOwned'))
        self.assertIn('$oldState.sensorCleanupPending -eq $true', self.setup)
        self.assertIn('$cleanupOnly -and -not $Uninstall', self.setup)
        self.assertIn('$adoptedManaged = -not $cleanupOnly', self.setup)
        inline = self.setup.split("if ($Restart -eq 'Inline') {", 1)[1].split('# The protected SYSTEM task', 1)[0]
        self.assertIn('$warning = Remove-Installation $transaction', inline)
        self.assertIn("Join-Path $InstallDir 'setup-last.json'", inline)
        self.assertIn('message=$message', inline)
        self.assertIn("'Sensor ACE cleanup completed.'", inline)
        deferred = self.setup.split("$template = @'", 1)[1].split("'@", 1)[0]
        self.assertIn('$warning = Remove-Installation $transaction', deferred)
        self.assertIn("$result.message += ' ' + $warning", deferred)
        self.assertIn('[IO.File]::WriteAllText($statusPath', deferred)

    def test_first_sample_primes_processes_and_bounds_gpu_wait(self):
        initial = self.collect.split('$sampleIndex = 0', 1)[1]
        before_loop, loop = initial.split('while ($clock.ElapsedMilliseconds -lt 86400000L)', 1)
        self.assertLess(before_loop.index('Poll-Gpu $clock.ElapsedMilliseconds'),
                        before_loop.index('Refresh-Static'))
        self.assertLess(before_loop.index('$null = Read-Cpu'), before_loop.index('$null = Read-Processes'))
        self.assertIn('$processReadyAt = $clock.ElapsedMilliseconds + 1000L', before_loop)
        self.assertIn('$firstGpuWaitUntil = $gpuStartedAt + 1500L', before_loop)
        self.assertIn('$now -lt $firstGpuWaitUntil', before_loop)
        self.assertIn('Start-Sleep -Milliseconds 25', before_loop)
        self.assertLess(loop.index("$sample['cpu'] = Read-Cpu"), loop.index('$processData = Read-Processes'))
        self.assertLess(loop.index('$processData = Read-Processes'), loop.index('Send-Json $sample'))
        self.assertIn('$gpuError -and ($gpuEverReceived -or $now -ge $gpuFirstTimeoutAt)', loop)
        self.assertIn('$script:gpuFirstTimeoutAt = $Now + 15000L', function_body(self.collect, 'Poll-Gpu'))
        self.assertIn('$script:gpuEverReceived = $true', function_body(self.collect, 'Poll-Gpu'))
        self.assertIn("$start.Arguments = '-i 0 --query-gpu=", function_body(self.collect, 'Start-Gpu'))

    def test_fixture_metadata_and_arrays(self):
        sample = self.sample
        self.assertEqual(sample["os"], "windows")
        self.assertEqual(sample["collector"], "win-1")
        self.assertGreater(sample["t_ms"], 0)
        self.assertGreater(sample["mono_ms"], 0)
        self.assertGreater(sample["uptime_s"], 0)
        self.assertIsNone(sample["battery"])
        self.assertFalse(sample["agents_live"]["supported"])
        self.assertFalse(sample["agents_live"]["truncated"])
        self.assertEqual(sample["agents_live"]["sessions"], [])
        self.assertEqual(sample["agents_live"]["at"], sample["t_ms"])
        self.assertEqual(len(sample["cpu"]["cores"]), 16)
        self.assertEqual(len(sample["cpu"]["core_mhz"]), 16)
        self.assertIsInstance(sample["filesystems"], list)
        self.assertIsInstance(sample["net"]["ifaces"], list)
        self.assertIsInstance(sample["net"]["virtual"], list)

    def test_fixture_cpu_ticks_are_synthetic_centiseconds(self):
        cpu = self.sample["cpu"]
        fields = {"user", "nice", "system", "idle", "iowait", "irq", "softirq", "steal", "guest", "guestNice"}
        self.assertEqual(set(cpu["total"]), fields)
        for field in fields:
            with self.subTest(field=field):
                self.assertTrue(all(isinstance(core[field], int) and core[field] >= 0 for core in cpu["cores"]))
                self.assertIsInstance(cpu["total"][field], int)
                self.assertGreaterEqual(cpu["total"][field], 0)
        self.assertLessEqual(sum(cpu["total"].values()), self.sample["mono_ms"] // 10)
        self.assertEqual(cpu["total"]["irq"], 0)
        self.assertTrue(0 <= cpu["busy_pct"] <= 100)

    def test_fixture_memory_gpu_disks_network_and_processes(self):
        sample = self.sample
        mem = sample["mem"]
        self.assertEqual(mem["total"], 128 * 1024 ** 3)
        self.assertEqual(mem["total"] - mem["available"] - mem["used"], 2 * 1024 ** 3)
        self.assertEqual(mem["swapFree"], mem["swapTotal"] - mem["swapUsed"])
        self.assertEqual(mem["buffers"], 0)
        gpu = sample["gpu"]
        self.assertTrue(gpu["present"])
        self.assertIn("RTX 5090", gpu["name"])
        self.assertEqual(gpu["vram_total"], 32 * 1024 ** 3)
        self.assertGreater(gpu["temp_c"], 0)
        self.assertLessEqual(gpu["vram_used"], gpu["vram_total"])
        self.assertEqual(sample["temps"]["source"], "hwinfo")
        self.assertEqual(sample["temps"]["disk_c"], 39.0)
        self.assertEqual(sample["temps"]["liquid_c"], 32.0)
        self.assertEqual(sample["disk"]["root_total"], sample["filesystems"][0]["total"])
        self.assertEqual(sample["disk"]["root_used"], sample["filesystems"][0]["used"])
        self.assertEqual(sample["filesystems"][0]["mount"], "C:\\")
        self.assertIn(sample["net"]["default_iface"], [iface["name"] for iface in sample["net"]["ifaces"]])
        for iface in sample["net"]["ifaces"]:
            self.assertGreaterEqual(iface["rx"], 0)
            self.assertGreaterEqual(iface["tx"], 0)
        for kind in ("byCpu", "byMem"):
            rows = sample["procs"]["presented"][kind]
            self.assertGreater(len(rows), 0)
            self.assertLessEqual(len(rows), 8)
            for row in rows:
                self.assertEqual(set(row), {"name", "text"})
                self.assertRegex(row["text"], r"^\d+(?:\.\d)?%$")
        names = {row["name"] for row in sample["procs"]["presented"]["byMem"]}
        self.assertIn("vmmemWSL", names)
        self.assertIn("Code \u00d78", names)


if __name__ == "__main__":
    unittest.main()
