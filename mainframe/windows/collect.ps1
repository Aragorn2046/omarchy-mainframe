# Mainframe's read-only, session-zero Windows collector. PowerShell 5.1+.
# Cadence: CPU, memory, disk and network at 1 Hz; processes on samples 1, 2,
# and every 10th; GPU and HWiNFO every 5 s; inventory every 60 s.
# The cost budget is at most
# 1% of one core averaged over 60 s after excluding the first 15 s of startup.
param([string]$Mode = '', [string]$Marker = '')

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[System.Threading.Thread]::CurrentThread.CurrentCulture = [System.Globalization.CultureInfo]::InvariantCulture
[System.Threading.Thread]::CurrentThread.CurrentUICulture = [System.Globalization.CultureInfo]::InvariantCulture
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
$utf8 = New-Object System.Text.UTF8Encoding($false)
$output = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
$output.AutoFlush = $true

$asciiEscape = [System.Text.RegularExpressions.MatchEvaluator]{
    param($Match)
    return ('\u{0:x4}' -f [int][char]$Match.Value[0])
}
function ConvertTo-AsciiJson([string]$Json) {
    # .NET regex matches UTF-16 code units, including each half of a surrogate pair.
    return [regex]::Replace($Json, '[^\x00-\x7e]', $asciiEscape)
}
function Send-Json($Value) {
    $line = ConvertTo-Json -InputObject $Value -Compress -Depth 8
    $output.WriteLine((ConvertTo-AsciiJson $line))
    $output.Flush()
}

$hasOriginalCommand = [Environment]::GetEnvironmentVariables().Contains('SSH_ORIGINAL_COMMAND')
if (($Mode -ceq 'forced' -or $Marker -ceq 'forced') -and -not $hasOriginalCommand) {
    try { Send-Json ([ordered]@{status='refused'}) } catch { }
    exit 2
}
$requested = if ($hasOriginalCommand) { ([string]$env:SSH_ORIGINAL_COMMAND).Trim() } else { ([string]$Mode).Trim() }
if (-not $hasOriginalCommand -and $requested -ceq '') { $requested = 'stream' }
$selected = switch -CaseSensitive ($requested) {
    'mainframe stream' { if ($hasOriginalCommand) { 'stream' } }
    'mainframe status' { if ($hasOriginalCommand) { 'status' } }
    'stream' { 'stream' }
    'status' { 'status' }
}
if ($selected -cne 'stream' -and $selected -cne 'status') {
    try { Send-Json ([ordered]@{status='refused'}) } catch { }
    exit 2
}
# Idle priority can starve the probe under full load; BelowNormal still yields to interactive work.
try { [System.Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'BelowNormal' } catch { }

function Get-HwinfoSids {
    try {
        foreach ($name in [Microsoft.Win32.Registry]::Users.GetSubKeyNames()) {
            if ($name -match '^S-\d+(?:-\d+)+$' -and $name -notin @('S-1-5-18', 'S-1-5-19', 'S-1-5-20')) { $name }
        }
    } catch { }
}
function Open-HwinfoKey([string]$Sid) {
    try { return [Microsoft.Win32.Registry]::Users.OpenSubKey(($Sid + '\Software\HWiNFO64\VSB'), $false) }
    catch { return $null }
}
function Test-Hwinfo {
    foreach ($sid in @(Get-HwinfoSids)) {
        $key = Open-HwinfoKey $sid
        if ($null -ne $key) { $key.Dispose(); return $true }
    }
    return $false
}
if ($selected -eq 'status') {
    $info = [ordered]@{
        status = 'ok'; collector = 'win-1'; os = 'windows'; host = $env:COMPUTERNAME
        ps = [string]$PSVersionTable.PSVersion; user = [Environment]::UserName
        session = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
        sensors = $(if (Test-Hwinfo) { 'hwinfo' } else { 'none' })
    }
    try { Send-Json $info } catch { }
    exit 0
}

# PID plus creation time prevents reuse from keeping a disconnected probe alive.
$sshdPid = $null; $sshdStartTicks = $null
function Test-SshSession {
    if ($null -eq $sshdPid) { return $true }
    $process = $null
    try {
        $process = [Diagnostics.Process]::GetProcessById($sshdPid)
        if ($process.HasExited) { return $false }
        $ticks = $process.StartTime.ToUniversalTime().Ticks
        return (($ticks - ($ticks % 10000L)) -eq $sshdStartTicks)
    } catch { return $false }
    finally { if ($null -ne $process) { $process.Dispose() } }
}
$clock = [System.Diagnostics.Stopwatch]::StartNew()
$uptimeAtAnchor = $null
$uptimeAnchorMs = 0L
$osVersion = ''
$osCaption = ''
$cpuName = ''
$cpuClockMhz = $null
$ramTotal = 0L
$logicalCpus = [Environment]::ProcessorCount
$staticErrors = @{}

# Reuse category objects while they work. A failed read must allow a fresh
# object on the next attempt because categories can appear at runtime.
$categories = @{}
function Read-Category([string]$Name) {
    try {
        if (-not $categories.ContainsKey($Name)) {
            $categories[$Name] = New-Object System.Diagnostics.PerformanceCounterCategory($Name)
        }
        return $categories[$Name].ReadCategory()
    } catch { $null = $categories.Remove($Name); throw }
}
function Get-Datum($Snapshot, [string]$Counter, [string]$Instance) {
    $collection = $Snapshot[$Counter]
    if ($null -eq $collection) { throw 'counter unavailable' }
    if ($Instance -eq '') { $Instance = 'systemdiagnosticsperfcounterlibsingleinstance' }
    $datum = $collection[$Instance]
    if ($null -eq $datum) { throw 'counter instance unavailable' }
    return $datum
}
function Get-Raw($Snapshot, [string]$Counter, [string]$Instance) {
    return [long]((Get-Datum $Snapshot $Counter $Instance).RawValue)
}
function Get-OptionalRaw($Snapshot, [string]$Counter, [string]$Instance) {
    try { return (Get-Raw $Snapshot $Counter $Instance) } catch { return 0L }
}
function Get-Rate($Old, $New) {
    if ($null -eq $Old -or $null -eq $New) { return $null }
    $value = [double][System.Diagnostics.CounterSample]::Calculate($Old, $New)
    if ([double]::IsNaN($value) -or [double]::IsInfinity($value)) { return $null }
    return [Math]::Max(0.0, $value)
}
function Find-SshAncestor {
    $process = $null; $collector = $null
    try {
        $data = Read-Category 'Process'
        $ids = $data['ID Process']; $parents = $data['Creating Process ID']
        if ($null -eq $ids -or $null -eq $parents) { return 'unknown' }
        $byId = @{}
        foreach ($datum in $ids.Values) {
            $instance = [string]$datum.InstanceName
            $parent = $parents[$instance]
            if ($null -ne $parent) { $byId[[string]$datum.RawValue] = @{name=($instance -replace '#\d+$', ''); parent=[int]$parent.RawValue} }
        }
        $parentId = $PID
        while ($parentId -gt 0) {
            $key = [string]$parentId
            $entry = $byId[$key]
            if ($null -eq $entry) { break }
            # Reused parent PIDs can form a cycle in the snapshot.
            $byId.Remove($key)
            if ($parentId -ne $PID -and $entry.name -imatch '^sshd') {
                try { $process = [Diagnostics.Process]::GetProcessById($parentId) }
                catch [ArgumentException] { return 'gone' }
                try { $ticks = $process.StartTime.ToUniversalTime().Ticks }
                catch {
                    if ($process.HasExited) { return 'gone' }
                    return 'unknown'
                }
                $collector = [Diagnostics.Process]::GetCurrentProcess()
                if ($ticks -gt $collector.StartTime.ToUniversalTime().Ticks) { return 'gone' }
                $script:sshdStartTicks = $ticks - ($ticks % 10000L)
                $script:sshdPid = $parentId
                return 'found'
            }
            $parentId = $entry.parent
        }
        return 'gone'
    } catch { return 'unknown' }
    finally {
        if ($null -ne $process) { $process.Dispose() }
        if ($null -ne $collector) { $collector.Dispose() }
    }
}
function Read-Uptime {
    if ($null -ne $uptimeAtAnchor) {
        $elapsed = ($clock.ElapsedMilliseconds - $uptimeAnchorMs) / 1000.0
        return [long][Math]::Max(0, [Math]::Floor($uptimeAtAnchor + $elapsed))
    }
    try {
        $data = Read-Category 'System'
        $counter = (Get-Datum $data 'System Up Time' '').Sample
        if ($counter.CounterType -ne [System.Diagnostics.PerformanceCounterType]::ElapsedTime -or
            $counter.CounterFrequency -le 0 -or $counter.RawValue -le 0 -or
            $counter.CounterTimeStamp -lt $counter.RawValue) { return $null }
        # PERF_ELAPSED_TIME is current counter time minus start time, in ticks.
        $seconds = [double]($counter.CounterTimeStamp - $counter.RawValue) / $counter.CounterFrequency
        $script:uptimeAnchorMs = $clock.ElapsedMilliseconds
        $script:uptimeAtAnchor = $seconds
        return [long][Math]::Floor($seconds)
    } catch { return $null }
}
function Short-Error($Exception) {
    $message = [string]$Exception.Exception.Message
    $message = ($message -replace '[\r\n\t]+', ' ').Trim()
    if (-not $message) { $message = 'unavailable' }
    if ($message.Length -gt 120) { $message = $message.Substring(0, 120) }
    return $message
}
function Safe-Name([string]$Name) {
    $clean = $Name -replace '(?i)(?<![0-9a-f])(?:[0-9a-f]{2}[:.\-]){5}[0-9a-f]{2}(?![0-9a-f])', '[address]'
    $clean = $clean -replace '(?i)(?<![0-9a-f])(?:[0-9a-f]{4}\.){2}[0-9a-f]{4}(?![0-9a-f])', '[address]'
    return ($clean -replace '(?i)(?<![0-9a-f])[0-9a-f]{12}(?![0-9a-f])', '[address]')
}
$cpuStates = @{}
$previousTotalTime = $null
$totalUtility = $null; $totalTimePct = $null
$sweepUtility = 0.0; $sweepTime = 0.0
$previousPerformance = @{}
$cpuInstances = @()
$cpuInstanceCount = -1
$cpuInstanceSource = ''
$cpuSource = ''
$nextUtilityRetry = 0L
function Reset-CpuBaselines {
    # Preserve accumulated ticks while baselining a new counter source.
    foreach ($state in $cpuStates.Values) { $state.sample = $null; $state.utility = $null }
    $script:previousTotalTime = $null
    $script:previousPerformance = @{}
    $script:sweepUtility = 0.0; $script:sweepTime = 0.0
}
function Get-CpuTicks($UtilityDatum, $UserDatum, $SystemDatum, [string]$Instance) {
    $current = $UtilityDatum.Sample
    $userRaw = [long]$UserDatum.RawValue; $systemRaw = [long]$SystemDatum.RawValue
    if (-not $cpuStates.ContainsKey($Instance)) {
        $cpuStates[$Instance] = @{sample=$current; userRaw=$userRaw; systemRaw=$systemRaw; user=0.0; system=0.0; idle=0.0; utility=$null}
    } else {
        $state = $cpuStates[$Instance]
        if ($null -ne $state.sample) {
            $elapsedCs = [double]($current.TimeStamp100nSec - $state.sample.TimeStamp100nSec) / 100000.0
            $utility = Get-Rate $state.sample $current
            if ($null -ne $utility -and $elapsedCs -gt 0) {
                $utility = [Math]::Min(100.0, [Math]::Max(0.0, $utility))
                $userDelta = [Math]::Max(0.0, [double]$userRaw - [double]$state.userRaw)
                $systemDelta = [Math]::Max(0.0, [double]$systemRaw - [double]$state.systemRaw)
                $userRatio = if (($userDelta + $systemDelta) -gt 0) { $userDelta / ($userDelta + $systemDelta) } else { 1.0 }
                $busy = $elapsedCs * $utility / 100.0
                $state.user += $busy * $userRatio
                $state.system += $busy * (1.0 - $userRatio)
                $state.idle += $elapsedCs * (1.0 - $utility / 100.0)
                $state.utility = $utility
            } else { $state.utility = $null }
        } else { $state.utility = $null }
        $state.sample = $current; $state.userRaw = $userRaw; $state.systemRaw = $systemRaw
    }
    $state = $cpuStates[$Instance]
    return [ordered]@{
        user=[long][Math]::Floor($state.user); nice=0L; system=[long][Math]::Floor($state.system)
        idle=[long][Math]::Floor($state.idle); iowait=0L; irq=0L; softirq=0L; steal=0L; guest=0L; guestNice=0L
    }
}
function Read-CpuCounters([string]$Source) {
    $category = if ($Source -eq 'utility') { 'Processor Information' } else { 'Processor' }
    try {
        $data = Read-Category $category
        $users = $data['% User Time']
        $privileged = $data['% Privileged Time']
        $timeCounters = $data['% Processor Time']
        $utilities = $timeCounters
        if ($Source -eq 'utility') { $utilities = $data['% Processor Utility'] }
        if ($null -eq $users -or $null -eq $privileged -or $null -eq $utilities -or $null -eq $timeCounters) { throw 'processor counters unavailable' }
        if ($Source -ne $cpuInstanceSource -or $users.Count -ne $cpuInstanceCount) {
            $names = New-Object 'System.Collections.Generic.List[string]'
            $keys = New-Object 'System.Collections.Generic.List[long]'
            foreach ($datum in $users.Values) {
                $name = [string]$datum.InstanceName
                $groupNumber = 0; $coreNumber = 0
                if ($Source -eq 'utility') {
                    $comma = $name.IndexOf(',')
                    if ($comma -lt 1 -or $comma -ge $name.Length - 1 -or
                        -not [int]::TryParse($name.Substring(0, $comma), [ref]$groupNumber) -or
                        -not [int]::TryParse($name.Substring($comma + 1), [ref]$coreNumber) -or
                        $groupNumber -lt 0 -or $coreNumber -lt 0) { continue }
                } else {
                    if ($name -notmatch '^[0-9]+$' -or -not [int]::TryParse($name, [ref]$coreNumber)) { continue }
                }
                $names.Add($name)
                $keys.Add(([long]$groupNumber * 4294967296L) + [long]$coreNumber)
            }
            [long[]]$sortKeys = $keys.ToArray()
            [int[]]$sortIndices = New-Object int[] $sortKeys.Length
            for ($i = 0; $i -lt $sortIndices.Length; $i++) { $sortIndices[$i] = $i }
            [Array]::Sort($sortKeys, $sortIndices)
            [string[]]$sortedNames = New-Object string[] $sortIndices.Length
            for ($i = 0; $i -lt $sortIndices.Length; $i++) { $sortedNames[$i] = $names[$sortIndices[$i]] }
        } else { $sortedNames = $cpuInstances }
        if (-not $sortedNames.Count) { throw 'no logical processor counters' }
        if ($null -eq $utilities['_Total'] -or $null -eq $users['_Total'] -or $null -eq $privileged['_Total'] -or $null -eq $timeCounters['_Total']) { throw 'total processor counter unavailable' }
        foreach ($instance in $sortedNames) {
            if ($null -eq $users[$instance] -or $null -eq $privileged[$instance] -or $null -eq $utilities[$instance]) { throw 'logical processor counter disappeared' }
        }
        $script:cpuInstances = $sortedNames
        $script:cpuInstanceCount = $users.Count
        $script:cpuInstanceSource = $Source
        return [ordered]@{source=$Source; data=$data; users=$users; privileged=$privileged; utilities=$utilities; timeCounters=$timeCounters}
    } catch {
        $null = $categories.Remove($category)
        $script:cpuInstanceSource = ''
        throw
    }
}
function Read-CpuSample([string]$Source) {
    $snapshot = Read-CpuCounters $Source
    try {
        if ($snapshot.source -ne $cpuSource) {
            Reset-CpuBaselines
        }
        $data = $snapshot.data; $users = $snapshot.users; $privileged = $snapshot.privileged
        $utilities = $snapshot.utilities; $timeCounters = $snapshot.timeCounters
        $performanceCounters = $data['% Processor Performance']
        $frequencyCounters = $data['Processor Frequency']
        $cores = New-Object object[] $cpuInstances.Count
        $frequencies = New-Object object[] $cpuInstances.Count
        $oldUtilitySample = if ($cpuStates.ContainsKey('_Total')) { $cpuStates['_Total'].sample } else { $null }
        $total = Get-CpuTicks ($utilities['_Total']) ($users['_Total']) ($privileged['_Total']) '_Total'
        $script:totalUtility = $cpuStates['_Total'].utility
        $newTotalTime = $timeCounters['_Total'].Sample
        $timeRate = Get-Rate $previousTotalTime $newTotalTime
        $script:totalTimePct = $timeRate
        if ($null -ne $oldUtilitySample -and $null -ne $totalUtility -and $null -ne $timeRate) {
            $elapsed = [double]($utilities['_Total'].Sample.TimeStamp100nSec - $oldUtilitySample.TimeStamp100nSec)
            if ($elapsed -gt 0) {
                $script:sweepUtility += $totalUtility * $elapsed
                $script:sweepTime += $timeRate * $elapsed
            }
        }
        $script:previousTotalTime = $newTotalTime
        $newPerformance = @{}
        $frequencySum = 0.0; $frequencyCount = 0; $index = 0
        foreach ($instance in $cpuInstances) {
            $userDatum = $users[$instance]; $privilegedDatum = $privileged[$instance]
            $utilityDatum = $utilities[$instance]
            # Both category naming schemes map to the same sorted core index.
            $cores[$index] = Get-CpuTicks $utilityDatum $userDatum $privilegedDatum "core:$index"
            $mhz = $null
            if ($snapshot.source -eq 'utility') {
                try {
                    if ($null -eq $performanceCounters -or $null -eq $frequencyCounters) { throw 'processor frequency unavailable' }
                    $performanceDatum = $performanceCounters[$instance]
                    $frequencyDatum = $frequencyCounters[$instance]
                    if ($null -eq $performanceDatum -or $null -eq $frequencyDatum) { throw 'processor frequency unavailable' }
                    $performance = $performanceDatum.Sample
                    $newPerformance[$instance] = $performance
                    if ($previousPerformance.ContainsKey($instance)) {
                        $percent = [double][System.Diagnostics.CounterSample]::Calculate($previousPerformance[$instance], $performance)
                        if (-not [double]::IsNaN($percent) -and -not [double]::IsInfinity($percent)) {
                            $mhz = [Math]::Round([long]$frequencyDatum.RawValue * [Math]::Max(0.0, $percent) / 100.0, 1)
                            $frequencySum += $mhz; $frequencyCount++
                        }
                    }
                } catch { }
            }
            $frequencies[$index] = $mhz
            $index++
        }
        $script:previousPerformance = $newPerformance
        $average = if ($snapshot.source -eq 'processor_time') { $cpuClockMhz } elseif ($frequencyCount) { [Math]::Round($frequencySum / $frequencyCount, 1) } else { $null }
        $script:cpuSource = $snapshot.source
        return [ordered]@{source=$cpuSource; total=$total; cores=@($cores); mhz=$average; core_mhz=@($frequencies); busy_pct=$totalUtility}
    } catch {
        Reset-CpuBaselines
        throw
    }
}
function Read-Cpu {
    if ($cpuSource -ne 'processor_time' -or $clock.ElapsedMilliseconds -ge $nextUtilityRetry) {
        try { return (Read-CpuSample 'utility') }
        catch {
            $null = $categories.Remove('Processor Information')
            $script:cpuInstanceSource = ''
            $script:nextUtilityRetry = $clock.ElapsedMilliseconds + 60000L
        }
    }
    try { return (Read-CpuSample 'processor_time') }
    catch {
        $null = $categories.Remove('Processor')
        $script:cpuInstanceSource = ''
        Reset-CpuBaselines
        throw 'processor utility and time counters unavailable'
    }
}

$swapTotal = $null; $swapUsed = $null; $pageSizes = $null
$filesystemData = @()
$rootTotal = $null; $rootUsed = $null
$interfaceList = @()
$slowErrors = @{}; $filesystemsAttempted = $false
function Refresh-Static {
    try {
        $osInfo = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -ErrorAction Stop
        $product = [string]$osInfo.ProductName
        $build = [int]$osInfo.CurrentBuild
        if ($build -ge 22000) { $product = $product -replace 'Windows 10', 'Windows 11' }
        $script:osCaption = ($product + ' ' + [string]$osInfo.DisplayVersion).Trim()
        $script:osVersion = '10.0.{0}.{1}' -f $build, [int]$osInfo.UBR
    } catch { $staticErrors['static_os'] = 'operating system information unavailable' }
    try {
        $processor = Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0' -ErrorAction Stop
        $script:cpuName = ([string]$processor.ProcessorNameString).Trim()
        $speed = [double]$processor.'~MHz'
        if ($speed -gt 0) { $script:cpuClockMhz = $speed }
    } catch { $staticErrors['static_cpu'] = 'processor information unavailable' }
}
function Refresh-Inventory {
    try {
        $script:filesystemsAttempted = $true
        $items = New-Object 'System.Collections.Generic.List[object]'
        $newRootTotal = $null; $newRootUsed = $null
        foreach ($drive in [System.IO.DriveInfo]::GetDrives()) {
            try {
                if ($drive.DriveType -ne [System.IO.DriveType]::Fixed -or -not $drive.IsReady) { continue }
                $size = [long]$drive.TotalSize; $used = [Math]::Max(0L, $size - [long]$drive.TotalFreeSpace)
                $mount = [string]$drive.Name; $device = $mount.TrimEnd('\')
                $label = [string]$drive.VolumeLabel
                if (-not $label) { $label = 'Local Disk' }
                $items.Add([ordered]@{device=$device; mount=$mount; total=$size; used=$used; label=$label})
                if ($device -ieq $env:SystemDrive) { $newRootTotal = $size; $newRootUsed = $used }
            } catch { }
        }
        $script:filesystemData = @($items.ToArray())
        $script:rootTotal = $newRootTotal; $script:rootUsed = $newRootUsed
        $null = $slowErrors.Remove('filesystems')
    } catch { $slowErrors['filesystems'] = Short-Error $_; $script:rootTotal = $null; $script:rootUsed = $null }
    try {
        $data = Read-Category 'Paging File'
        $usage = $data['% Usage']
        if ($null -eq $usage) { throw 'pagefile counter unavailable' }
        $sizes = New-Object 'System.Collections.Generic.List[object]'
        foreach ($datum in $usage.Values) {
            $instance = [string]$datum.InstanceName
            if ($instance -eq '_Total') { continue }
            $path = $instance -replace '^\\\?\?\\', ''
            if ($path -notmatch '^[A-Za-z]:\\') { throw 'unsupported pagefile path' }
            $file = [System.IO.FileInfo]::new($path)
            $match = $null
            foreach ($candidate in $file.Directory.GetFiles($file.Name)) {
                if ($candidate.Name -ieq $file.Name) { $match = $candidate; break }
            }
            if ($null -eq $match) { throw 'pagefile metadata unavailable' }
            $sizes.Add(@{instance=$instance; size=[long]$match.Length})
        }
        $script:pageSizes = @($sizes.ToArray())
    } catch { $script:pageSizes = $null; $script:swapTotal = $null; $script:swapUsed = $null }
    try { $script:interfaceList = @([System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) }
    catch { $script:interfaceList = @(); $slowErrors['adapters'] = Short-Error $_; return }
    $null = $slowErrors.Remove('adapters')
}
function Read-PageFileUsage {
    $script:swapTotal = $null; $script:swapUsed = $null
    if ($null -eq $pageSizes) { return }
    try {
        $total = 0L; $used = 0L
        if ($pageSizes.Count -gt 0) {
            $data = Read-Category 'Paging File'
            foreach ($page in $pageSizes) {
                $datum = Get-Datum $data '% Usage' $page.instance
                $percent = [double][System.Diagnostics.CounterSample]::Calculate($datum.Sample)
                if ([double]::IsNaN($percent) -or [double]::IsInfinity($percent) -or $percent -lt 0 -or $percent -gt 100) { throw 'pagefile usage unavailable' }
                $total += [long]$page.size
                $used += [long][Math]::Round([double]$page.size * $percent / 100.0)
            }
        }
        $script:swapTotal = $total; $script:swapUsed = $used
    } catch { }
}
function Read-Memory {
    $data = Read-Category 'Memory'
    # Windows exposes no total-physical-memory counter in this category.
    if ($ramTotal -le 0) { throw 'physical memory unavailable' }
    $available = Get-Raw $data 'Available Bytes' ''
    $free = Get-Raw $data 'Free & Zero Page List Bytes' ''
    $cached = 0L
    foreach ($counter in @('Standby Cache Normal Priority Bytes', 'Standby Cache Reserve Bytes', 'Standby Cache Core Bytes', 'Modified Page List Bytes')) {
        $cached += Get-OptionalRaw $data $counter ''
    }
    $modified = Get-Raw $data 'Modified Page List Bytes' ''
    $swapFree = if ($null -ne $swapTotal -and $null -ne $swapUsed) { [Math]::Max(0L, $swapTotal - $swapUsed) } else { $null }
    return [ordered]@{total=$ramTotal; available=$available; free=$free; cached=$cached; buffers=0L; used=[Math]::Max(0L, $ramTotal - $available - $modified); swapTotal=$swapTotal; swapUsed=$swapUsed; swapFree=$swapFree}
}
function Read-Disk {
    $data = Read-Category 'PhysicalDisk'
    return [ordered]@{device='_Total'; sectors_read=[long][Math]::Floor((Get-Raw $data 'Disk Read Bytes/sec' '_Total') / 512.0); sectors_written=[long][Math]::Floor((Get-Raw $data 'Disk Write Bytes/sec' '_Total') / 512.0); root_used=$rootUsed; root_total=$rootTotal}
}
function Read-Network {
    $ifaces = New-Object 'System.Collections.Generic.List[object]'
    $virtual = New-Object 'System.Collections.Generic.List[string]'
    $firstPhysical = $null; $firstGateway = $null
    foreach ($adapter in $interfaceList) {
        try {
            if ($adapter.NetworkInterfaceType -in @([System.Net.NetworkInformation.NetworkInterfaceType]::Loopback, [System.Net.NetworkInformation.NetworkInterfaceType]::Tunnel)) { continue }
            $name = Safe-Name ([string]$adapter.Name)
            $description = [string]$adapter.Description
            $isVirtual = "$description $name" -match '(?i)hyper-v|virtual|vethernet|wsl|vpn|tailscale|tap|wintun|wireguard|loopback'
            $stats = $adapter.GetIPStatistics()
            $ifaces.Add([ordered]@{name=$name; rx=[long]$stats.BytesReceived; tx=[long]$stats.BytesSent})
            if ($isVirtual) { $virtual.Add($name) }
            if ($adapter.OperationalStatus -ne [System.Net.NetworkInformation.OperationalStatus]::Up) { continue }
            foreach ($gateway in $adapter.GetIPProperties().GatewayAddresses) {
                if ($null -ne $gateway.Address -and $gateway.Address.AddressFamily -eq [System.Net.Sockets.AddressFamily]::InterNetwork -and -not $gateway.Address.Equals([System.Net.IPAddress]::Any)) {
                    if ($null -eq $firstGateway) { $firstGateway = $name }
                    if (-not $isVirtual -and $null -eq $firstPhysical) { $firstPhysical = $name }
                    break
                }
            }
        } catch { }
    }
    $defaultInterface = if ($null -ne $firstPhysical) { $firstPhysical } else { $firstGateway }
    return [ordered]@{ifaces=@($ifaces.ToArray()); virtual=@($virtual.ToArray()); default_iface=$defaultInterface}
}
$nvidiaPath = $null
foreach ($candidate in @((Join-Path $env:SystemRoot 'System32\nvidia-smi.exe'), (Join-Path $env:ProgramFiles 'NVIDIA Corporation\NVSMI\nvidia-smi.exe'))) {
    if ([System.IO.File]::Exists($candidate)) { $nvidiaPath = $candidate; break }
}
$gpuData = [ordered]@{present=$false; na=$true}
$gpuLastLineAt = -1L; $gpuStartedAt = 0L; $gpuRetryAt = 0L; $gpuFailures = 0
$gpuFirstTimeoutAt = -1L; $gpuEverReceived = $false
$gpuError = $null; $gpuChild = $null; $gpuLineTask = $null; $gpuErrorTask = $null
function Parse-Number([string]$Text) {
    $value = 0.0
    if ([double]::TryParse($Text.Trim(), [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$value) -and -not [double]::IsNaN($value) -and -not [double]::IsInfinity($value)) { return $value }
    return $null
}
function Start-Gpu {
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $nvidiaPath
    $start.Arguments = '-i 0 --query-gpu=name,driver_version,utilization.gpu,memory.used,memory.total,temperature.gpu,clocks.gr,power.draw --format=csv,noheader,nounits -lms 5000'
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $child = New-Object System.Diagnostics.Process
    $child.StartInfo = $start
    try {
        if (-not $child.Start()) { throw 'GPU process could not start' }
        try { $child.PriorityClass = 'BelowNormal' } catch { }
        $script:gpuChild = $child
        $script:gpuLineTask = $child.StandardOutput.ReadLineAsync()
        $script:gpuErrorTask = $child.StandardError.ReadLineAsync()
    } catch {
        try { if (-not $child.HasExited) { $child.Kill() } } catch { }
        $child.Dispose(); throw
    }
}
function Stop-Gpu {
    if ($null -ne $gpuChild) {
        try {
            if (-not $gpuChild.HasExited) { $gpuChild.Kill() }
        } catch { try { if (-not $gpuChild.HasExited) { $gpuChild.Kill() } } catch { } }
        $gpuChild.Dispose()
        $script:gpuChild = $null; $script:gpuLineTask = $null; $script:gpuErrorTask = $null
    }
}
function Set-GpuDown([long]$Now, [string]$Reason) {
    Stop-Gpu
    $script:gpuData = [ordered]@{present=$true; na=$true}
    $script:gpuError = $Reason; $script:gpuLastLineAt = -1L
    $script:gpuFailures++
    $delay = if ($gpuFailures -eq 1) { 15000L } elseif ($gpuFailures -eq 2) { 30000L } else { 60000L }
    $script:gpuRetryAt = $Now + $delay
}
function Poll-Gpu([long]$Now) {
    if (-not $nvidiaPath) { return }
    if ($gpuFirstTimeoutAt -lt 0) { $script:gpuFirstTimeoutAt = $Now + 15000L }
    if ($null -eq $gpuChild -and $Now -ge $gpuRetryAt) {
        try { Start-Gpu; $script:gpuStartedAt = $Now; $script:gpuLastLineAt = -1L }
        catch { Set-GpuDown $Now (Short-Error $_) }
    }
    if ($null -eq $gpuChild) { return }
    try {
        $parsed = $false
        for ($i = 0; $i -lt 64 -and $null -ne $gpuLineTask -and $gpuLineTask.IsCompleted; $i++) {
            $line = $gpuLineTask.GetAwaiter().GetResult()
            if ($null -eq $line) { $script:gpuLineTask = $null; break }
            $script:gpuLineTask = $gpuChild.StandardOutput.ReadLineAsync()
            if (-not $line.Trim()) { continue }
            $script:gpuLastLineAt = $Now
            if ($parsed) { continue }
            $parts = @($line -split '\s*,\s*')
            if ($parts.Count -ne 8) { throw 'invalid GPU response' }
            $used = Parse-Number $parts[3]; $total = Parse-Number $parts[4]
            $script:gpuData = [ordered]@{present=$true; name=$parts[0].Trim(); driver=$parts[1].Trim(); busy_pct=(Parse-Number $parts[2]); mhz=(Parse-Number $parts[6]); vram_used=$(if ($null -ne $used) { [long]($used * 1MB) } else { $null }); vram_total=$(if ($null -ne $total) { [long]($total * 1MB) } else { $null }); temp_c=(Parse-Number $parts[5]); power_w=(Parse-Number $parts[7]); runtime_status='active'}
            $script:gpuEverReceived = $true
            $script:gpuError = $null; $script:gpuFailures = 0; $parsed = $true
        }
        for ($i = 0; $i -lt 64 -and $null -ne $gpuErrorTask -and $gpuErrorTask.IsCompleted; $i++) {
            $line = $gpuErrorTask.GetAwaiter().GetResult()
            if ($null -eq $line) { $script:gpuErrorTask = $null; break }
            $script:gpuErrorTask = $gpuChild.StandardError.ReadLineAsync()
            if ($line.Trim()) { $script:gpuError = 'GPU query reported an error' }
        }
        if ($gpuChild.HasExited) { Set-GpuDown $Now 'GPU query exited'; return }
        $freshSince = if ($gpuLastLineAt -ge 0) { $gpuLastLineAt } else { $gpuStartedAt }
        if ($Now - $freshSince -ge 15000) { Set-GpuDown $Now 'GPU query timed out' }
    } catch { Set-GpuDown $Now (Short-Error $_) }
}
function Valid-Temperature($Value) {
    if ($null -eq $Value) { return $null }
    $number = Parse-Number (([string]$Value).Replace(',', '.'))
    if ($null -ne $number -and $number -ge 1 -and $number -le 130) { return $number }
    return $null
}
function Read-Temperature {
    $values = @{}
    $disk = $null
    foreach ($sid in @(Get-HwinfoSids)) {
        $key = Open-HwinfoKey $sid
        if ($null -eq $key) { continue }
        try {
            foreach ($name in $key.GetValueNames()) {
                if ($name -notmatch '^Label(\d+)$') { continue }
                $index = $Matches[1]
                $label = [string]$key.GetValue($name)
                if (-not $label -or $values.ContainsKey($label)) { continue }
                $value = Valid-Temperature ($key.GetValue("ValueRaw$index"))
                if ($null -ne $value) {
                    $values[$label] = $value
                    if ($null -eq $disk -and $label -like 'Drive Temperature*') { $disk = $value }
                }
            }
        } catch { }
        finally { $key.Dispose() }
    }
    $package = $null; $liquid = $null
    foreach ($wanted in @('CPU Package', 'CPU (Tctl/Tdie)', 'CPU Die (average)', 'CPU (Tctl)', 'CPU (Tdie)', 'Core Max', 'CPU')) {
        if ($values.ContainsKey($wanted)) { $package = $values[$wanted]; break }
    }
    if ($values.ContainsKey('Liquid Temperature')) { $liquid = $values['Liquid Temperature'] }
    if ($null -eq $package -and $null -eq $disk -and $null -eq $liquid) { return [ordered]@{na=$true} }
    return [ordered]@{source='hwinfo'; package_c=$package; disk_c=$disk; liquid_c=$liquid}
}
$lastTemp = -5000L; $temperature = [ordered]@{na=$true}

$previousProcesses = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([System.StringComparer]::OrdinalIgnoreCase)
function Format-Percent($Number) {
    if ($null -eq $Number -or [double]::IsNaN([double]$Number) -or [double]::IsInfinity([double]$Number)) { return [string][char]0x2014 }
    if ([Math]::Abs([double]$Number) -ge 100) { return ('{0:0}%' -f [Math]::Floor([double]$Number + 0.5)) }
    return ('{0:F1}%' -f [double]$Number)
}
function Sort-EqualRanks([double[]]$Keys, [int[]]$Indices, [int]$Count) {
    # Array.Sort is not stable. Restore input order among equal values.
    [int]$start = 0
    while ($start -lt $Count) {
        $end = $start + 1
        while ($end -lt $Count -and $Keys[$end] -eq $Keys[$start]) { $end++ }
        if ($end -gt $start + 1) { [Array]::Sort($Indices, $start, ($end - $start)) }
        $start = $end
    }
}
function Read-Processes {
    $started = $clock.Elapsed.TotalMilliseconds
    $data = Read-Category 'Process'
    $ids = $data['ID Process']
    $privateSets = $data['Working Set - Private']
    $processorTimes = $data['% Processor Time']
    if ($null -eq $ids -or $null -eq $privateSets -or $null -eq $processorTimes) { throw 'process counters unavailable' }
    $groups = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([System.StringComparer]::OrdinalIgnoreCase)
    $newPrevious = New-Object 'System.Collections.Generic.Dictionary[string,object]' ([System.StringComparer]::OrdinalIgnoreCase)
    $cpuScale = [Math]::Max(1, $logicalCpus)
    $utilityRatio = if ($sweepTime -gt 0) { $sweepUtility / $sweepTime } else { $null }
    $memoryScale = if ($ramTotal -gt 0) { 100.0 / $ramTotal } else { 0.0 }
    $count = 0
    # InstanceDataCollection.Keys are lowercased by .NET; the values retain case.
    foreach ($idDatum in $ids.get_Values()) {
        $instance = [string]$idDatum.InstanceName
        if ($instance -eq '_Total' -or $instance -eq 'Idle') { continue }
        $privateDatum = $privateSets[$instance]
        $processorDatum = $processorTimes[$instance]
        if ($null -eq $privateDatum -or $null -eq $processorDatum) { throw 'process counter instance unavailable' }
        $processId = [long]$idDatum.RawValue
        $privateBytes = [long]$privateDatum.RawValue
        $sample = $processorDatum.Sample
        $key = "$instance|$processId"
        $oldSample = $null; $cpu = 0.0; $known = $false
        if ($null -ne $utilityRatio -and $previousProcesses.TryGetValue($key, [ref]$oldSample) -and $sample.RawValue -ge $oldSample.RawValue) {
            $rate = [double][System.Diagnostics.CounterSample]::Calculate($oldSample, $sample)
            if (-not [double]::IsNaN($rate) -and -not [double]::IsInfinity($rate)) {
                # Scale process time by the active total busy / total time ratio.
                $cpu = [Math]::Min(100.0, ([Math]::Max(0.0, $rate) / $cpuScale) * $utilityRatio)
                $known = $true
            }
        }
        $newPrevious[$key] = $sample
        $name = $instance
        $suffix = $instance.LastIndexOf('#')
        if ($suffix -ge 0 -and $suffix -lt $instance.Length - 1) {
            $digits = $true
            for ($n = $suffix + 1; $n -lt $instance.Length; $n++) {
                if ($instance[$n] -lt '0' -or $instance[$n] -gt '9') { $digits = $false; break }
            }
            if ($digits) { $name = $instance.Substring(0, $suffix) }
        }
        $group = $null
        if (-not $groups.TryGetValue($name, [ref]$group)) {
            # name, count, CPU, memory, known CPU; preserve first-seen casing.
            $group = @($name, 0, 0.0, 0.0, $false)
            $groups.Add($name, $group)
        }
        $group[1] = [int]$group[1] + 1
        if ($known) { $group[2] = [double]$group[2] + $cpu; $group[4] = $true }
        if ($privateBytes -ge 0) { $group[3] = [double]$group[3] + $memoryScale * $privateBytes }
        $count++
    }
    $script:previousProcesses = $newPrevious
    $script:sweepUtility = 0.0; $script:sweepTime = 0.0
    $groupCount = $groups.get_Count()
    [double[]]$cpuKeys = New-Object double[] $groupCount
    [double[]]$memKeys = New-Object double[] $groupCount
    [object[]]$cpuGroups = New-Object object[] $groupCount
    [object[]]$memGroups = New-Object object[] $groupCount
    [int[]]$cpuIndices = New-Object int[] $groupCount
    [int[]]$memIndices = New-Object int[] $groupCount
    $cpuCount = 0; $memCount = 0
    foreach ($group in $groups.get_Values()) {
        $memKeys[$memCount] = -[double]$group[3]; $memGroups[$memCount] = $group; $memIndices[$memCount] = $memCount; $memCount++
        if ($group[4]) {
            $cpuKeys[$cpuCount] = -[double]$group[2]; $cpuGroups[$cpuCount] = $group; $cpuIndices[$cpuCount] = $cpuCount; $cpuCount++
        }
    }
    for ($i = $cpuCount; $i -lt $cpuKeys.Length; $i++) { $cpuKeys[$i] = [double]::PositiveInfinity }
    [Array]::Sort($cpuKeys, $cpuIndices)
    [Array]::Sort($memKeys, $memIndices)
    Sort-EqualRanks $cpuKeys $cpuIndices $cpuCount
    Sort-EqualRanks $memKeys $memIndices $memCount
    $byCpu = @(); $byMem = @()
    for ($i = 0; $i -lt [Math]::Min(8, $cpuCount); $i++) {
        $group = $cpuGroups[$cpuIndices[$i]]; $label = [string]$group[0]
        if ($group[1] -gt 1) { $label = '{0} {1}{2}' -f $label, [char]0x00D7, $group[1] }
        $byCpu += [ordered]@{name=$label; text=(Format-Percent $group[2])}
    }
    for ($i = 0; $i -lt [Math]::Min(8, $memCount); $i++) {
        $group = $memGroups[$memIndices[$i]]; $label = [string]$group[0]
        if ($group[1] -gt 1) { $label = '{0} {1}{2}' -f $label, [char]0x00D7, $group[1] }
        $byMem += [ordered]@{name=$label; text=(Format-Percent $group[3])}
    }
    return [ordered]@{presented=[ordered]@{byCpu=$byCpu; byMem=$byMem}; sweep_ms=[Math]::Round($clock.Elapsed.TotalMilliseconds-$started, 3); count=$count}
}
$processData = [ordered]@{na=$true}
$processError = $null
$sampleIndex = 0
$nextTick = 0L
try {
if ($hasOriginalCommand) {
    $sshAncestor = Find-SshAncestor
    if ($sshAncestor -eq 'gone') { exit 0 }
}
# The framework exposes physical memory without a synchronous CIM inventory.
try {
    $null = [Reflection.Assembly]::LoadWithPartialName('Microsoft.VisualBasic')
    $ramTotal = [long](New-Object Microsoft.VisualBasic.Devices.ComputerInfo).TotalPhysicalMemory
} catch { }
Poll-Gpu $clock.ElapsedMilliseconds
# Read cheap inventory before the first sample, then refresh it once a minute.
Refresh-Static
Refresh-Inventory
$nextInventory = $clock.ElapsedMilliseconds + 60000L
# Establish CPU and process baselines over the same interval.
try { $null = Read-Cpu } catch { }
try { $null = Read-Processes } catch { }
$processReadyAt = $clock.ElapsedMilliseconds + 1000L
$firstGpuWaitUntil = $gpuStartedAt + 1500L
while ($true) {
    $now = $clock.ElapsedMilliseconds
    if ($null -ne $gpuChild -and -not $gpuEverReceived -and $now -lt $firstGpuWaitUntil) { Poll-Gpu $now }
    $waitingForGpu = $null -ne $gpuChild -and -not $gpuEverReceived -and $now -lt $firstGpuWaitUntil
    if ($now -ge $processReadyAt -and -not $waitingForGpu) { break }
    Start-Sleep -Milliseconds 25
}
while ($clock.ElapsedMilliseconds -lt 86400000L) {
    $now = $clock.ElapsedMilliseconds
    if ($now -ge $nextInventory) {
        if ($hasOriginalCommand -and $sshAncestor -eq 'unknown') {
            $sshAncestor = Find-SshAncestor
            if ($sshAncestor -eq 'gone') { break }
        }
        Refresh-Inventory
        $nextInventory = $clock.ElapsedMilliseconds + 60000L
    }
    if (-not (Test-SshSession)) { break }
    $sampleIndex++
    $errors = @{}
    foreach ($key in $staticErrors.Keys) { $errors[$key] = $staticErrors[$key] }
    foreach ($key in $slowErrors.Keys) { $errors[$key] = $slowErrors[$key] }
    Poll-Gpu $now
    if ($gpuError -and ($gpuEverReceived -or $now -ge $gpuFirstTimeoutAt)) { $errors['gpu'] = $gpuError }
    if ($now - $lastTemp -ge 5000) { $lastTemp = $now; $temperature = Read-Temperature }
    $timestamp = [long]([datetimeoffset]::UtcNow.ToUnixTimeMilliseconds())
    $uptime = Read-Uptime
    $sample = [ordered]@{t_ms=$timestamp; mono_ms=$clock.ElapsedMilliseconds; host=$env:COMPUTERNAME; os='windows'; kernel=$osVersion; os_name=$osCaption; collector='win-1'; uptime_s=$uptime; battery=$null}
    try { $sample['cpu'] = Read-Cpu } catch { $sample['cpu'] = @{na=$true}; $errors['cpu'] = Short-Error $_ }
    if ($sampleIndex -le 2 -or $sampleIndex % 10 -eq 0) {
        try { $processData = Read-Processes; $processError = $null }
        catch { $processData = [ordered]@{na=$true}; $processError = Short-Error $_ }
    }
    if ($processError) { $errors['procs'] = $processError }
    Read-PageFileUsage
    try { $sample['mem'] = Read-Memory } catch { $sample['mem'] = @{na=$true}; $errors['mem'] = Short-Error $_ }
    try { $sample['disk'] = Read-Disk } catch { $sample['disk'] = @{na=$true}; $errors['disk'] = Short-Error $_ }
    $sample['filesystems'] = if (-not $filesystemsAttempted -or $slowErrors.ContainsKey('filesystems')) { @{na=$true} } else { ,@($filesystemData) }
    try { $sample['net'] = Read-Network } catch { $sample['net'] = @{na=$true}; $errors['net'] = Short-Error $_ }
    $publishedGpu = [ordered]@{}
    foreach ($key in $gpuData.Keys) { $publishedGpu[$key] = $gpuData[$key] }
    if ($null -ne $gpuChild -and $gpuLastLineAt -ge 0) {
        $gpuAge = $clock.ElapsedMilliseconds - $gpuLastLineAt
        if ($gpuAge -ge 6000 -and $gpuAge -lt 15000) { $publishedGpu['stale'] = $true }
    }
    $sample['gpu'] = $publishedGpu
    $sample['temps'] = $temperature
    $sample['procs'] = $processData
    $sample['agents_live'] = [ordered]@{at=$timestamp; sessions=@(); truncated=$false; supported=$false}
    if ($errors.Count) { $sample['errors'] = $errors }
    try { Send-Json $sample } catch { break }
    $nextTick += 1000
    $remaining = $nextTick - $clock.ElapsedMilliseconds
    if ($remaining -le 0) { $nextTick = $clock.ElapsedMilliseconds + 1000; $remaining = 1000 }
    if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int]$remaining) }
}
} finally { Stop-Gpu }
exit 0
