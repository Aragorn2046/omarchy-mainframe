# Install a restricted Mainframe collector on Windows. Run in an elevated shell.
[CmdletBinding(SupportsShouldProcess=$true, ConfirmImpact='Medium')]
param(
    [string]$Account = 'mainframe',
    [string]$SensorUser = '',
    [string[]]$AuthorizedKey = @(),
    [string]$InstallDir = (Join-Path $env:ProgramData 'Mainframe'),
    [string]$SshdConfig = (Join-Path $env:ProgramData 'ssh\sshd_config'),
    [ValidateSet('Inline','Deferred')][string]$Restart = 'Inline',
    [switch]$AdoptExistingAccount,
    [switch]$AdoptExistingKeys,
    [switch]$AllowInclude,
    [switch]$Force,
    [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$adminSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$monitorSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-558')
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole($adminSid)) {
    [Console]::Error.WriteLine('Run setup.ps1 from an elevated administrator PowerShell.')
    exit 2
}
function Log([string]$Message) { Write-Host $Message }
function Fail([string]$Message) { throw $Message }
function Quote-Literal([string]$Value) { return "'" + $Value.Replace("'", "''") + "'" }
function Open-SensorKey([string]$Sid, [bool]$Writable, [bool]$RequireHive) {
    if ($Sid -notmatch '^S-\d+(?:-\d+)+$') { throw 'Invalid sensor user SID.' }
    $users = [Microsoft.Win32.Registry]::Users
    $hive = $users.OpenSubKey($Sid, $false)
    if ($null -eq $hive) {
        if ($RequireHive) { throw 'The sensor user must sign in before sensor access can be removed.' }
        return $null
    }
    $hive.Dispose()
    $path = $Sid + '\Software\HWiNFO64\VSB'
    if (-not $Writable) { return $users.OpenSubKey($path, $false) }
    $rights = [Security.AccessControl.RegistryRights]'ReadPermissions, ChangePermissions, QueryValues, EnumerateSubKeys, Notify'
    return $users.OpenSubKey($path, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, $rights)
}
function Test-SensorAce($Ace, $Sid, [int]$Mask) {
    return ($Ace -is [Security.AccessControl.CommonAce] -and
        $Ace.AceQualifier -eq [Security.AccessControl.AceQualifier]::AccessAllowed -and
        -not $Ace.IsCallback -and $Ace.AceFlags -eq [Security.AccessControl.AceFlags]::None -and
        $Ace.AccessMask -eq $Mask -and $Ace.SecurityIdentifier.Value -eq $Sid.Value)
}
function Set-SensorAce($Access, [bool]$Add, $Transaction) {
    $key = Open-SensorKey $Access.userSid $true (-not $Add -or $null -eq $Transaction)
    if ($null -eq $key) { return $false }
    try {
        $security = $key.GetAccessControl()
        if (-not $Access.originalSddl) {
            $Access.originalSddl = $security.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::All)
        }
        $descriptor = New-Object Security.AccessControl.RawSecurityDescriptor($security.GetSecurityDescriptorBinaryForm(), 0)
        $acl = $descriptor.DiscretionaryAcl
        # A null DACL already allows access. Never replace it with a restrictive ACL.
        if ($null -eq $acl) { return $false }
        $sid = New-Object Security.Principal.SecurityIdentifier($Access.monitorSid)
        $mask = [int][Security.AccessControl.RegistryRights]'QueryValues, EnumerateSubKeys, Notify, ReadPermissions'
        $found = -1; $insert = $acl.Count
        for ($i = 0; $i -lt $acl.Count; $i++) {
            if ($found -lt 0 -and (Test-SensorAce $acl[$i] $sid $mask)) { $found = $i }
            if ($insert -eq $acl.Count -and $acl[$i].IsInherited) { $insert = $i }
        }
        if (($Add -and $found -ge 0) -or (-not $Add -and $found -lt 0)) { return $false }
        if ($Add) {
            $ace = New-Object Security.AccessControl.CommonAce([Security.AccessControl.AceFlags]::None, [Security.AccessControl.AceQualifier]::AccessAllowed, $mask, $sid, $false, $null)
            $acl.InsertAce($insert, $ace)
        } else { $acl.RemoveAce($found) }
        $bytes = New-Object byte[] $descriptor.BinaryLength
        $descriptor.GetBinaryForm($bytes, 0)
        $security.SetSecurityDescriptorBinaryForm($bytes, [Security.AccessControl.AccessControlSections]::Access)
        $key.SetAccessControl($security)
        if ($null -ne $Transaction) { $Transaction.sensorChanges += ,@{access=$Access; added=$Add} }
        return $true
    } finally { $key.Dispose() }
}
function Protect-Path([string]$Path, [bool]$Directory, $UserSid) {
    $acl = if ($Directory) { New-Object System.Security.AccessControl.DirectorySecurity } else { New-Object System.Security.AccessControl.FileSecurity }
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($adminSid)
    $inherit = if ($Directory) { [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' } else { [System.Security.AccessControl.InheritanceFlags]::None }
    $none = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    foreach ($sid in @($systemSid, $adminSid)) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', $inherit, $none, $allow)
        $acl.AddAccessRule($rule)
    }
    if ($null -ne $UserSid) {
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($UserSid, 'ReadAndExecute', $inherit, $none, $allow)
        $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
}
function Get-GroupMembers($GroupSid) {
    try { return @(Get-LocalGroupMember -SID $GroupSid -ErrorAction Stop) }
    catch {
        # LocalAccounts can fail for unresolved members. ADSI exposes their SIDs directly.
        $groupName = ($GroupSid.Translate([Security.Principal.NTAccount]).Value -split '\\')[-1]
        $group = [ADSI]"WinNT://$env:COMPUTERNAME/$groupName,group"
        foreach ($member in @($group.psbase.Invoke('Members'))) {
            $rawSid = $member.GetType().InvokeMember('objectSid', 'GetProperty', $null, $member, $null)
            $kind = $member.GetType().InvokeMember('Class', 'GetProperty', $null, $member, $null)
            [pscustomobject]@{SID=[Security.Principal.SecurityIdentifier]::new([byte[]]$rawSid, 0); ObjectClass=[string]$kind}
        }
    }
}
function Test-RestrictedMember($UserSid) {
    # Well-known alias SIDs are independent of the Windows display language.
    foreach ($rid in @(544, 551, 555, 580, 578)) {
        $alias = New-Object Security.Principal.SecurityIdentifier("S-1-5-32-$rid")
        if ($null -eq (Get-LocalGroup -SID $alias -ErrorAction SilentlyContinue)) { continue }
        $pending = New-Object 'System.Collections.Generic.Queue[object]'
        $visited = New-Object 'System.Collections.Generic.HashSet[string]'
        $pending.Enqueue($alias)
        while ($pending.Count -gt 0) {
            $groupSid = $pending.Dequeue()
            if (-not $visited.Add($groupSid.Value)) { continue }
            foreach ($member in @(Get-GroupMembers $groupSid)) {
                if ($member.SID.Value -eq $UserSid.Value) { return $true }
                if ($member.ObjectClass -eq 'Group' -and ($member.SID.Value -like 'S-1-5-32-*' -or ($null -ne $member.SID.AccountDomainSid -and $member.SID.AccountDomainSid.Value -eq $UserSid.AccountDomainSid.Value))) { $pending.Enqueue($member.SID) }
            }
        }
    }
    return $false
}
function Test-SshAncestor {
    $parentId = $PID
    for ($depth = 0; $depth -lt 6 -and $parentId -gt 0; $depth++) {
        $parent = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$parentId" -OperationTimeoutSec 2 -ErrorAction Stop
        if ($null -eq $parent) { break }
        if ($depth -gt 0 -and [string]$parent.Name -imatch '^sshd') { return $true }
        $parentId = [int]$parent.ParentProcessId
    }
    return $false
}
function Convert-AncestorRights([int]$Mask) {
    # Expand the Windows generic bits to their file-system rights.
    $mapped = $Mask -band 0x0FFFFFFF
    if (($Mask -band 0x10000000) -ne 0) { $mapped = $mapped -bor 0x1F01FF } # GENERIC_ALL
    if (($Mask -band 0x40000000) -ne 0) { $mapped = $mapped -bor 0x120116 } # GENERIC_WRITE
    if (($Mask -band 0x20000000) -ne 0) { $mapped = $mapped -bor 0x1200A0 } # GENERIC_EXECUTE
    if (($Mask -band -2147483648) -ne 0) { $mapped = $mapped -bor 0x120089 } # GENERIC_READ, signed Int32
    return $mapped
}
function Assert-SafeAncestors([string]$Path) {
    $trusted = @($adminSid.Value, $systemSid.Value, 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $danger = [int][Security.AccessControl.FileSystemRights]'Delete, ChangePermissions, TakeOwnership, DeleteSubdirectoriesAndFiles'
    $ancestor = [IO.Directory]::GetParent($Path)
    if ($null -eq $ancestor) { Fail "Unsafe InstallDir ancestor for '$Path': no parent directory." }
    while ($null -ne $ancestor) {
        $name = $ancestor.FullName
        try { $item = Get-Item -LiteralPath $name -Force -ErrorAction Stop }
        catch { Fail "Unsafe InstallDir ancestor '$name': directory is missing or inaccessible." }
        if ($item -isnot [IO.DirectoryInfo] -or (([int]$item.Attributes -band [int][IO.FileAttributes]::ReparsePoint) -ne 0)) {
            Fail "Unsafe InstallDir ancestor '$name': not a real directory."
        }
        try { $acl = Get-Acl -LiteralPath $name -ErrorAction Stop; $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]) }
        catch { Fail "Unsafe InstallDir ancestor '$name': cannot read its security descriptor." }
        if ($owner.Value -notin $trusted) { Fail "Unsafe InstallDir ancestor '$name': untrusted owner." }
        try {
            $descriptor = New-Object Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorBinaryForm(), 0)
            $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
        } catch { Fail "Unsafe InstallDir ancestor '$name': cannot inspect its permissions." }
        if ($null -eq $descriptor.DiscretionaryAcl) { Fail "Unsafe InstallDir ancestor '$name': unrestricted permissions." }
        foreach ($rule in $rules) {
            if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
            # Inherit-only entries apply to descendants, not this directory.
            $inheritOnly = (([int]$rule.PropagationFlags -band [int][Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0)
            if ($inheritOnly) { continue }
            if ($rule.IdentityReference.Value -in $trusted) { continue }
            $rights = Convert-AncestorRights ([int]$rule.FileSystemRights)
            # This directory is also the parent of the next protected path.
            if (($rights -band $danger) -ne 0) {
                Fail "Unsafe InstallDir ancestor '$name': untrusted principal can remove or change it or its children."
            }
        }
        $ancestor = $ancestor.Parent
    }
}
function Assert-SafeDirectory([string]$Path) {
    # A deferred runner executes as SYSTEM, so no untrusted principal may edit it.
    $write = [Security.AccessControl.FileSystemRights]'WriteData, AppendData, WriteExtendedAttributes, WriteAttributes, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership'
    $acl = Get-Acl -LiteralPath $Path
    $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
    $trusted = @($adminSid.Value, $systemSid.Value, 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    if ($owner.Value -notin $trusted) { Fail 'The existing InstallDir or state file has an untrusted owner.' }
    $descriptor = New-Object Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorBinaryForm(), 0)
    if ($null -eq $descriptor.DiscretionaryAcl) { Fail 'The existing InstallDir or state file has unrestricted permissions.' }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
        if (($rule.FileSystemRights -band $write) -and $rule.IdentityReference.Value -notin $trusted) {
            Fail 'The existing InstallDir permits another principal to write. Choose a protected directory.'
        }
    }
}
function Get-ConfigEncoding([byte[]]$Bytes) {
    if ($Bytes.Length -ge 4 -and $Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE -and $Bytes[2] -eq 0 -and $Bytes[3] -eq 0) { return New-Object System.Text.UTF32Encoding($false, $true) }
    if ($Bytes.Length -ge 4 -and $Bytes[0] -eq 0 -and $Bytes[1] -eq 0 -and $Bytes[2] -eq 0xFE -and $Bytes[3] -eq 0xFF) { return New-Object System.Text.UTF32Encoding($true, $true) }
    if ($Bytes.Length -ge 3 -and $Bytes[0] -eq 0xEF -and $Bytes[1] -eq 0xBB -and $Bytes[2] -eq 0xBF) { return New-Object System.Text.UTF8Encoding($true) }
    if ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) { return New-Object System.Text.UnicodeEncoding($false, $true) }
    if ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFE -and $Bytes[1] -eq 0xFF) { return New-Object System.Text.UnicodeEncoding($true, $true) }
    $strictUtf8 = New-Object System.Text.UTF8Encoding($false, $true)
    try { $null = $strictUtf8.GetString($Bytes); return $utf8NoBom }
    catch { return [System.Text.Encoding]::GetEncoding([Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage) }
}
function Write-Encoded([string]$Path, [string]$Text, $Encoding) {
    $preamble = $Encoding.GetPreamble()
    $body = $Encoding.GetBytes($Text)
    $bytes = New-Object byte[] ($preamble.Length + $body.Length)
    [Array]::Copy($preamble, 0, $bytes, 0, $preamble.Length)
    [Array]::Copy($body, 0, $bytes, $preamble.Length, $body.Length)
    [IO.File]::WriteAllBytes($Path, $bytes)
}
function Get-SshdPath {
    $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='sshd'" -OperationTimeoutSec 5 -ErrorAction Stop
    if ($null -eq $service) { Fail 'OpenSSH Server service was not found.' }
    $image = [string]$service.PathName
    if ($image -match '^\s*"([^"]+\.exe)"') { $path = $Matches[1] }
    elseif ($image -match '^\s*(.+?\.exe)(?:\s|$)') { $path = $Matches[1] }
    else { Fail 'Cannot find sshd.exe in the service ImagePath.' }
    $path = [Environment]::ExpandEnvironmentVariables($path)
    if (-not [IO.File]::Exists($path)) { Fail 'The sshd service executable does not exist.' }
    return $path
}
function Test-Config([string]$Executable, [string]$Path) {
    $output = @(& $Executable -t -f $Path 2>&1)
    if ($LASTEXITCODE -ne 0) { Fail ('sshd rejected the configuration: ' + (($output | Out-String).Trim())) }
}
function Get-Ports([string]$Executable, [string]$Path) {
    $output = @(& $Executable -T -f $Path 2>&1)
    if ($LASTEXITCODE -ne 0) { Fail 'Could not read the configured sshd ports.' }
    $ports = @($output | ForEach-Object { if ([string]$_ -match '^port\s+(\d+)\s*$') { [int]$Matches[1] } })
    if (-not $ports.Count) { Fail 'No configured sshd port was found.' }
    return $ports
}
function Restart-AndVerify([int[]]$Ports) {
    Restart-Service -Name sshd -ErrorAction Stop
    $deadline = [datetime]::UtcNow.AddSeconds(30)
    do {
        $running = (Get-Service -Name sshd -ErrorAction Stop).Status -eq 'Running'
        $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='sshd'" -OperationTimeoutSec 5 -ErrorAction Stop
        $serviceProcess = [int]$service.ProcessId
        $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.OwningProcess -eq $serviceProcess } | ForEach-Object { $_.LocalPort })
        $missing = @($Ports | Where-Object { $_ -notin $listeners })
        if ($running -and -not $missing.Count) { return }
        Start-Sleep -Seconds 1
    } while ([datetime]::UtcNow -lt $deadline)
    Fail 'sshd did not become running and listen on every configured port within 30 seconds.'
}
function Restore-Config([string]$Backup, [string]$ExpectedHash) {
    $actual = (Get-FileHash -LiteralPath $SshdConfig -Algorithm SHA256).Hash
    if ($actual -ne $ExpectedHash) { Fail "Configuration changed after setup; automatic rollback was withheld. Backup: $Backup" }
    Copy-Item -LiteralPath $Backup -Destination $SshdConfig -Force
}
function Stop-ProcessTree([int]$ProcessId) {
    $children = @(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$ProcessId" -OperationTimeoutSec 5 -ErrorAction Stop)
    foreach ($descendant in $children) { Stop-ProcessTree ([int]$descendant.ProcessId) }
    try { $process = [Diagnostics.Process]::GetProcessById($ProcessId) }
    catch [ArgumentException] { $process = $null }
    if ($null -ne $process) {
        try {
            if (-not $process.HasExited) { $process.Kill(); if (-not $process.WaitForExit(5000)) { throw "Process $ProcessId did not stop." } }
        } finally { $process.Dispose() }
    }
    # Check again for a child created while the first traversal was in progress.
    $remaining = @(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$ProcessId" -OperationTimeoutSec 5 -ErrorAction Stop)
    foreach ($descendant in $remaining) { Stop-ProcessTree ([int]$descendant.ProcessId) }
    if (@(Get-CimInstance -ClassName Win32_Process -Filter "ParentProcessId=$ProcessId" -OperationTimeoutSec 5 -ErrorAction Stop).Count) { throw "Children of process $ProcessId remain." }
}
function Self-Test([string]$PowerShellPath, [string]$Probe) {
    $hadOriginal = [Environment]::GetEnvironmentVariables().Contains('SSH_ORIGINAL_COMMAND')
    $original = $env:SSH_ORIGINAL_COMMAND
    $child = $null; $childStarted = $false
    try {
        Remove-Item Env:SSH_ORIGINAL_COMMAND -ErrorAction SilentlyContinue
        $result = @(& $PowerShellPath -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Probe status)
        if ($LASTEXITCODE -ne 0 -or $result.Count -ne 1) { Fail 'Collector self-test did not return one JSON line.' }
        $parsed = $result[0] | ConvertFrom-Json -ErrorAction Stop
        if ($parsed.status -ne 'ok' -or $parsed.collector -ne 'win-1') { Fail 'Collector self-test returned the wrong status.' }
        $start = New-Object Diagnostics.ProcessStartInfo
        $start.FileName = $PowerShellPath
        $start.Arguments = '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $Probe + '" stream'
        $start.UseShellExecute = $false; $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
        $child = New-Object Diagnostics.Process
        $child.StartInfo = $start
        if (-not $child.Start()) { Fail 'Collector stream self-test could not start.' }
        $childStarted = $true
        $lineTask = $child.StandardOutput.ReadLineAsync()
        $stderrTask = $child.StandardError.ReadToEndAsync()
        $deadline = [datetime]::UtcNow.AddSeconds(15)
        while (-not $lineTask.IsCompleted -and -not $child.HasExited -and [datetime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 100 }
        if (-not $lineTask.IsCompleted) { Fail 'Collector stream self-test did not return a sample within 15 seconds.' }
        $line = $lineTask.GetAwaiter().GetResult()
        if (-not $line) { Fail 'Collector stream self-test returned no sample.' }
        $sample = $line | ConvertFrom-Json -ErrorAction Stop
        if ($sample.cpu -isnot [pscustomobject] -or $sample.mem -isnot [pscustomobject] -or $sample.cpu.na -or $sample.mem.na) {
            Fail 'Collector stream self-test requires available cpu and mem objects.'
        }
    } finally {
        try {
            if ($null -ne $child) { try { if ($childStarted) { Stop-ProcessTree $child.Id } } finally { $child.Dispose() } }
        } finally {
            if ($hadOriginal) { $env:SSH_ORIGINAL_COMMAND = $original }
            else { Remove-Item Env:SSH_ORIGINAL_COMMAND -ErrorAction SilentlyContinue }
        }
    }
}
function Quote-NativeArgument([string]$Value) {
    # Windows CommandLineToArgvW quoting, including trailing backslashes.
    $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}
function New-HiddenProcess([string]$Executable, [string[]]$Arguments) {
    $start = New-Object Diagnostics.ProcessStartInfo
    $start.FileName = $Executable
    $start.Arguments = (@($Arguments | ForEach-Object { Quote-NativeArgument $_ }) -join ' ')
    $start.UseShellExecute = $false; $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true; $start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
    $process = New-Object Diagnostics.Process
    $process.StartInfo = $start
    $started = $false
    try {
        if (-not $process.Start()) { throw 'Could not start verification process.' }
        $started = $true
        $process.StandardInput.Close()
        return $process
    } catch {
        try { if ($started -and -not $process.HasExited) { $process.Kill(); if (-not $process.WaitForExit(5000)) { throw 'Verification process did not stop.' } } }
        finally { $process.Dispose() }
        throw
    }
}
function Invoke-HiddenProcess([string]$Executable, [string[]]$Arguments, [int]$TimeoutMs = 20000) {
    $process = New-HiddenProcess $Executable $Arguments
    try {
        $stdout = $process.StandardOutput.ReadToEndAsync(); $stderr = $process.StandardError.ReadToEndAsync()
        $finished = $process.WaitForExit($TimeoutMs)
        if (-not $finished) {
            $process.Kill()
            if (-not $process.WaitForExit(5000)) { throw 'Verification process did not stop after timeout.' }
        }
        return [pscustomobject]@{timedOut=(-not $finished); exitCode=$process.ExitCode; stdout=$stdout.GetAwaiter().GetResult(); stderr=$stderr.GetAwaiter().GetResult()}
    } finally {
        try {
            if (-not $process.HasExited) { $process.Kill(); if (-not $process.WaitForExit(5000)) { throw 'Verification process did not stop.' } }
        } finally { $process.Dispose() }
    }
}
function Assert-AuthorizedKeys([string]$Sshd, [string[]]$Keys) {
    if (-not $Keys.Count) { return }
    $keygen = Join-Path (Split-Path -Parent $Sshd) 'ssh-keygen.exe'
    if (-not [IO.File]::Exists($keygen)) { Fail 'ssh-keygen.exe was not found beside sshd.exe.' }
    $keyPattern = '^(ssh-ed25519|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|ssh-rsa) [A-Za-z0-9+/=]+( [^\r\n]{0,200})?$'
    for ($i = 0; $i -lt $Keys.Count; $i++) {
        $temporary = $null
        try {
            $temporary = [IO.Path]::GetTempFileName()
            [IO.File]::WriteAllText($temporary, $Keys[$i] + "`n", $utf8NoBom)
            $result = Invoke-HiddenProcess $keygen @('-l', '-f', $temporary) 10000
            if ($result.timedOut -or $result.exitCode -ne 0) { throw 'Key validation failed.' }
        } catch {
            Fail ("Authorized key {0} failed validation." -f ($i + 1))
        } finally {
            if ($null -ne $temporary) {
                try { [IO.File]::Delete($temporary) }
                catch { Fail ("Could not remove the temporary file for authorized key {0}." -f ($i + 1)) }
            }
        }
        if ($Keys[$i] -match '[\r\n]' -or $Keys[$i] -cnotmatch $keyPattern) { Fail ("Authorized key {0} has an invalid format." -f ($i + 1)) }
    }
}
function Get-VerificationAddress([int]$Port) {
    $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='sshd'" -OperationTimeoutSec 5 -ErrorAction Stop
    $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop | Where-Object { $_.OwningProcess -eq [int]$service.ProcessId })
    foreach ($address in @('127.0.0.1', '0.0.0.0', '::1', '::')) {
        if (@($listeners | Where-Object { $_.LocalAddress -eq $address }).Count) {
            if ($address -eq '0.0.0.0') { return '127.0.0.1' }
            if ($address -eq '::') { return '::1' }
            return $address
        }
    }
    foreach ($listener in $listeners) {
        if ($listener.LocalAddress -and $listener.LocalAddress -notmatch '%') { return [string]$listener.LocalAddress }
    }
    throw "No usable sshd listener for port $Port."
}
function Test-ForwardDenied([string]$Ssh, [string[]]$BaseArguments) {
    if (@(Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort 1 -ErrorAction SilentlyContinue).Count) {
        throw 'SSH forwarding check cannot use 127.0.0.1:1 because it is already listening.'
    }
    $arguments = @('-vv', '-o', 'ExitOnForwardFailure=yes', '-N', '-L', '127.0.0.1:1:127.0.0.1:1') + $BaseArguments
    $process = New-HiddenProcess $Ssh $arguments
    $client = $null; $sawListener = $false; $denied = $false; $authenticated = $false; $naturalExit = $false; $requests = 0
    $lines = New-Object Text.StringBuilder
    try {
        $output = $process.StandardOutput.ReadToEndAsync()
        $lineTask = $process.StandardError.ReadLineAsync()
        $deadline = [datetime]::UtcNow.AddSeconds(20)
        while (-not $process.HasExited -and [datetime]::UtcNow -lt $deadline) {
            while ($null -ne $lineTask -and $lineTask.IsCompleted) {
                $line = $lineTask.GetAwaiter().GetResult()
                if ($null -eq $line) { $lineTask = $null; break }
                $null = $lines.AppendLine($line)
                if ($line -match '(?i)Authenticated to ') { $authenticated = $true }
                if ($line -match '(?i)administratively prohibited|forwarding (?:disabled|refused)') { $denied = $true }
                if ($line -match '(?i)Connection to port 1 forwarding') { $requests++ }
                if ($requests -gt 1 -or $line -match '(?i)channel \d+: open confirm') { throw 'SSH forwarding check failed: the server accepted a forward.' }
                $lineTask = $process.StandardError.ReadLineAsync()
            }
            if ($denied) { break }
            if ($process.HasExited) { $naturalExit = $true; break }
            if (-not $sawListener -and @(Get-NetTCPConnection -State Listen -LocalAddress '127.0.0.1' -LocalPort 1 -OwningProcess $process.Id -ErrorAction SilentlyContinue).Count) {
                $sawListener = $true
                $client = New-Object Net.Sockets.TcpClient
                $connect = $client.ConnectAsync('127.0.0.1', 1)
                if (-not $connect.Wait(1000)) { throw 'SSH forwarding check could not connect to its listener.' }
                $connect.GetAwaiter().GetResult()
            }
            Start-Sleep -Milliseconds 25
        }
        if ($process.HasExited) { $naturalExit = $true }
        $exitCode = if ($naturalExit) { $process.ExitCode } else { $null }
        if (-not $process.HasExited) {
            $process.Kill()
            if (-not $process.WaitForExit(5000)) { throw 'SSH forwarding check did not stop after timeout.' }
        }
        if ($null -ne $lineTask) {
            $last = $lineTask.GetAwaiter().GetResult()
            if ($null -ne $last) { $null = $lines.AppendLine($last) }
        }
        $null = $lines.Append($process.StandardError.ReadToEnd())
        $log = $lines.ToString()
        if ($log -match '(?i)administratively prohibited|forwarding (?:disabled|refused)') { $denied = $true }
        if ($log -match '(?i)Authenticated to ') { $authenticated = $true }
        if ($denied) { return }
        if ($log -match '(?i)cannot listen|address already in use|bind:|permission denied|could not request local forwarding') { throw 'SSH forwarding check could not establish its local test listener.' }
        if (-not $sawListener -and $authenticated -and (($naturalExit -and $exitCode -ne 0) -or -not $naturalExit)) { return }
        throw 'SSH forwarding check failed: a forward was not refused.'
    } finally {
        if ($null -ne $client) { $client.Dispose() }
        try {
            if (-not $process.HasExited) { $process.Kill(); if (-not $process.WaitForExit(5000)) { throw 'SSH forwarding client did not stop.' } }
        } finally { $process.Dispose() }
    }
}
function Test-SshEndToEnd([string]$Sshd, [int]$Port, [string]$User, [string]$KeysPath, [bool]$RequireSensors) {
    $directory = Join-Path $env:ProgramData ('Mainframe-verify-' + [guid]::NewGuid().ToString('N'))
    $added = $false; $segment = $null; $createdDirectory = $false
    try {
        $null = New-Item -ItemType Directory -Path $directory -ErrorAction Stop
        $createdDirectory = $true
        Protect-Path $directory $true $null
        $key = Join-Path $directory 'identity'; $knownHosts = Join-Path $directory 'known_hosts'
        $ssh = Join-Path (Split-Path -Parent $Sshd) 'ssh.exe'
        $keygen = Join-Path (Split-Path -Parent $Sshd) 'ssh-keygen.exe'
        if (-not [IO.File]::Exists($ssh) -or -not [IO.File]::Exists($keygen)) { throw 'SSH verification executables are missing beside sshd.' }
        $generated = Invoke-HiddenProcess $keygen @('-q', '-t', 'ed25519', '-N', '', '-f', $key)
        if ($generated.timedOut -or $generated.exitCode -ne 0) { throw 'SSH verification key generation failed.' }
        $parts = @(([IO.File]::ReadAllText($key + '.pub')).Trim() -split '\s+')
        if ($parts.Count -lt 2 -or $parts[0] -cne 'ssh-ed25519') { throw 'SSH verification public key is invalid.' }
        $line = $parts[0] + ' ' + $parts[1] + ' mainframe-verify-' + [guid]::NewGuid().ToString('N')
        # If an append fails partway through, restore the original length while
        # still holding the write lock. The outer finally removes a complete key.
        $append = [IO.File]::Open($KeysPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
        try {
            $length = $append.Length; $last = -1
            if ($length -gt 0) { $append.Position = $length - 1; $last = $append.ReadByte() }
            $prefix = if ($length -gt 0 -and $last -ne 10 -and $last -ne 13) { "`n" } else { '' }
            $segment = $prefix + $line + "`n"
            $keyBytes = $utf8NoBom.GetBytes($segment)
            try {
                $append.Position = $length; $append.Write($keyBytes, 0, $keyBytes.Length); $append.Flush(); $added = $true
            } catch { $append.SetLength($length); $append.Flush(); throw }
        } finally { $append.Dispose() }
        $address = Get-VerificationAddress $Port
        $base = @('-F', 'NUL', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', ('UserKnownHostsFile=' + $knownHosts), '-i', $key, '-o', 'IdentitiesOnly=yes', '-o', 'ConnectTimeout=10', '-o', 'ConnectionAttempts=1', '-p', [string]$Port, '-l', $User, $address)
        $status = Invoke-HiddenProcess $ssh ($base + @('mainframe status'))
        try { $parsed = $status.stdout.Trim() | ConvertFrom-Json -ErrorAction Stop } catch { $parsed = $null }
        if ($status.timedOut -or $status.exitCode -ne 0 -or $null -eq $parsed -or $parsed.status -cne 'ok' -or $parsed.collector -cne 'win-1' -or $parsed.sensors -cnotin @('hwinfo', 'none')) { throw 'SSH status check failed.' }
        if ($RequireSensors -and $parsed.sensors -cne 'hwinfo') { throw 'SSH HWiNFO sensor access check failed.' }
        $verifyStream = New-HiddenProcess $ssh ($base + @('mainframe stream'))
        try {
            $stderr = $verifyStream.StandardError.ReadToEndAsync()
            $lineTask = $verifyStream.StandardOutput.ReadLineAsync()
            $streamClock = [Diagnostics.Stopwatch]::StartNew()
            $samples = 0
            $numericTypes = @([TypeCode]::Byte, [TypeCode]::SByte, [TypeCode]::Int16, [TypeCode]::UInt16, [TypeCode]::Int32, [TypeCode]::UInt32, [TypeCode]::Int64, [TypeCode]::UInt64, [TypeCode]::Single, [TypeCode]::Double, [TypeCode]::Decimal)
            while ($samples -lt 2 -and $streamClock.ElapsedMilliseconds -lt 20000) {
                if (-not $lineTask.IsCompleted) { Start-Sleep -Milliseconds 25; continue }
                $line = $lineTask.GetAwaiter().GetResult()
                if ($null -eq $line) { break }
                try { $sample = ConvertFrom-Json -InputObject $line -ErrorAction Stop } catch { $sample = $null }
                if ($null -ne $sample) {
                    if (-not $line.TrimStart().StartsWith('{') -or $sample -isnot [pscustomobject] -or $sample.os -cne 'windows' -or $sample.cpu -isnot [pscustomobject] -or $null -ne $sample.cpu.PSObject.Properties['na'] -or $sample.mem -isnot [pscustomobject]) { throw 'SSH stream sample has invalid OS, CPU or memory.' }
                    $total = $sample.mem.total
                    if ([Convert]::GetTypeCode($total) -notin $numericTypes -or [double]::IsNaN([double]$total) -or [double]::IsInfinity([double]$total) -or [double]$total -le 0) { throw 'SSH stream sample has invalid total memory.' }
                    $samples++
                }
                if ($samples -lt 2) { $lineTask = $verifyStream.StandardOutput.ReadLineAsync() }
            }
            if ($samples -lt 2) { throw 'SSH stream check did not receive two valid samples within 20 seconds.' }
        } finally {
            try {
                if (-not $verifyStream.HasExited) { $verifyStream.Kill(); if (-not $verifyStream.WaitForExit(5000)) { throw 'SSH stream client did not stop.' } }
            } finally { $verifyStream.Dispose() }
        }
        $refused = Invoke-HiddenProcess $ssh ($base + @('cmd /c whoami'))
        try { $parsed = $refused.stdout.Trim() | ConvertFrom-Json -ErrorAction Stop } catch { $parsed = $null }
        if ($refused.timedOut -or $refused.exitCode -eq 0 -or $null -eq $parsed -or $parsed.status -isnot [string] -or $parsed.status -cne 'refused') { throw 'SSH command refusal check failed.' }
        $shell = Invoke-HiddenProcess $ssh (@('-T') + $base)
        try { $parsed = $shell.stdout.Trim() | ConvertFrom-Json -ErrorAction Stop } catch { $parsed = $null }
        $refusedShell = $null -ne $parsed -and $parsed.status -is [string] -and $parsed.status -ceq 'refused' -and $shell.exitCode -ne 0
        $closedShell = -not $shell.stdout.Trim() -and $shell.exitCode -ne 0
        if ($shell.timedOut -or -not ($refusedShell -or $closedShell)) { throw 'SSH shell refusal check failed.' }
        Test-ForwardDenied $ssh $base
    } finally {
        try {
            if ($added) {
                # Deny concurrent writers while removing only our unique key.
                $stream = [IO.File]::Open($KeysPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::Read)
                try {
                    $bytes = New-Object byte[] ([int]$stream.Length); $offset = 0
                    while ($offset -lt $bytes.Length) {
                        $read = $stream.Read($bytes, $offset, $bytes.Length - $offset)
                        if ($read -le 0) { throw 'SSH verification key cleanup could not read the keys file.' }
                        $offset += $read
                    }
                    $current = $utf8NoBom.GetString($bytes)
                    $index = $current.IndexOf($segment, [StringComparison]::Ordinal)
                    if ($index -lt 0 -or $current.IndexOf($segment, $index + $segment.Length, [StringComparison]::Ordinal) -ge 0) { throw 'SSH verification key cleanup could not identify its temporary key.' }
                    $remaining = $utf8NoBom.GetBytes($current.Remove($index, $segment.Length))
                    $stream.Position = 0; $stream.SetLength(0); $stream.Write($remaining, 0, $remaining.Length); $stream.Flush()
                } finally { $stream.Dispose() }
            }
        } finally {
            if ($createdDirectory -and (Test-Path -LiteralPath $directory)) { Remove-Item -LiteralPath $directory -Recurse -Force -ErrorAction Stop }
        }
    }
}
function Get-HiddenValue([string]$User) {
    $path = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
    $key = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
    if ($null -ne $key -and $key.GetValueNames() -icontains $User) {
        return [pscustomobject]@{existed=$true; value=$key.GetValue($User, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); kind=[string]$key.GetValueKind($User)}
    }
    return [pscustomobject]@{existed=$false; value=$null; kind=$null}
}
function Restore-HiddenValue([string]$User, $Previous) {
    $path = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
    if ($Previous.existed) {
        if (-not (Test-Path -LiteralPath $path)) { $null = New-Item -Path $path -Force }
        $null = New-ItemProperty -LiteralPath $path -Name $User -PropertyType $Previous.kind -Value $Previous.value -Force
    } elseif (Test-Path -LiteralPath $path) {
        $key = Get-Item -LiteralPath $path -ErrorAction Stop
        if ($key.GetValueNames() -icontains $User) { Remove-ItemProperty -LiteralPath $path -Name $User -ErrorAction Stop }
    }
}
function Backup-ManagedFile([string]$Path) {
    $backup = $Path + '.mainframe-prev'
    if (Test-Path -LiteralPath $backup) { throw "Previous rollback file exists: $backup" }
    $exists = Test-Path -LiteralPath $Path
    $acl = $null
    if ($exists) {
        $acl = (Get-Acl -LiteralPath $Path).Sddl
        $backupCreated = $false
        try {
            [IO.File]::Copy($Path, $backup, $false)
            $backupCreated = $true
            Protect-Path $backup $false $null
        } catch {
            if ($backupCreated) { Remove-Item -LiteralPath $backup -Force -ErrorAction SilentlyContinue }
            throw
        }
    }
    return [pscustomobject]@{path=$Path; backup=$backup; existed=$exists; acl=$acl}
}
function Remove-TransactionBackups($Transaction) {
    foreach ($file in @($Transaction.files)) {
        if ($file.existed -and (Test-Path -LiteralPath $file.backup)) { Remove-Item -LiteralPath $file.backup -Force -ErrorAction SilentlyContinue }
    }
}
function Get-TransactionAccount($Transaction) {
    $accounts = @(Get-LocalUser -ErrorAction Stop | Where-Object { $_.Name -ieq $Transaction.user })
    if ($accounts.Count -gt 1) { throw 'More than one local account matches; account changes withheld.' }
    if ($accounts.Count) { return $accounts[0] }
    return $null
}
function Enable-InstallAccount($Transaction) {
    $accountObject = Get-TransactionAccount $Transaction
    if ($null -eq $accountObject) { throw 'Account not found; account enable withheld.' }
    if ($accountObject.SID.Value -ne $Transaction.accountSid) { throw 'Account SID changed; account enable withheld.' }
    if (-not $accountObject.Enabled) { Enable-LocalUser -Name $Transaction.user -ErrorAction Stop }
}
function Disable-RollbackAccount($Transaction) {
    if (-not $Transaction.accountTouched -or (-not $Transaction.accountCreatedNow -and (-not $Transaction.accountExisted -or $Transaction.enabled))) { return }
    $accountObject = Get-TransactionAccount $Transaction
    if ($null -eq $accountObject) { return }
    if (-not $Transaction.accountSid -or $accountObject.SID.Value -ne $Transaction.accountSid) { throw 'Account SID changed; account disable withheld.' }
    if ($accountObject.Enabled) { Disable-LocalUser -Name $Transaction.user -ErrorAction Stop }
}
function Restore-Transaction($Transaction) {
    $failures = New-Object 'System.Collections.Generic.List[string]'
    $sensorChanges = @($Transaction.sensorChanges)
    for ($i = $sensorChanges.Count - 1; $i -ge 0; $i--) {
        $change = $sensorChanges[$i]
        if ($null -eq $change) { continue }
        try { $null = Set-SensorAce $change.access (-not $change.added) $null }
        catch { $failures.Add('sensor permissions: ' + $_.Exception.Message) }
    }
    $files = @($Transaction.files)
    for ($i = $files.Count - 1; $i -ge 0; $i--) {
        $file = $files[$i]
        try {
            if ($file.existed) {
                Copy-Item -LiteralPath $file.backup -Destination $file.path -Force -ErrorAction Stop
                $acl = New-Object Security.AccessControl.FileSecurity
                $acl.SetSecurityDescriptorSddlForm($file.acl)
                Set-Acl -LiteralPath $file.path -AclObject $acl -ErrorAction Stop
            } elseif (Test-Path -LiteralPath $file.path) { Remove-Item -LiteralPath $file.path -Force -ErrorAction Stop }
        } catch { $failures.Add('file ' + $file.path + ': ' + $_.Exception.Message) }
    }
    if ($Transaction.hiddenTouched) {
        try { Restore-HiddenValue $Transaction.user $Transaction.hiddenBefore }
        catch { $failures.Add('sign-in visibility: ' + $_.Exception.Message) }
    }
    if ($Transaction.accountTouched) {
        try {
            $accountObject = Get-TransactionAccount $Transaction
            if ($null -eq $accountObject -and $Transaction.accountExisted) { throw 'Original account not found; account rollback withheld.' }
            if ($null -ne $accountObject -and $Transaction.accountSid -and $accountObject.SID.Value -ne $Transaction.accountSid) { throw 'Account SID changed; account rollback withheld.' }
            if ($Transaction.accountCreatedNow) {
                if ($null -ne $accountObject) { Remove-LocalUser -Name $Transaction.user -ErrorAction Stop }
            } elseif ($null -ne $accountObject -and $Transaction.accountExisted) {
                $monitorSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-558')
                $member = @((Get-GroupMembers $monitorSid) | Where-Object { $_.SID.Value -eq $accountObject.SID.Value }).Count -gt 0
                if ($Transaction.monitorMember -and -not $member) { Add-LocalGroupMember -SID $monitorSid -Member $accountObject -ErrorAction Stop }
                if (-not $Transaction.monitorMember -and $member) { Remove-LocalGroupMember -SID $monitorSid -Member $accountObject -ErrorAction Stop }
                if ($Transaction.enabled -and -not $accountObject.Enabled) { Enable-LocalUser -Name $Transaction.user -ErrorAction Stop }
                if (-not $Transaction.enabled -and $accountObject.Enabled) { Disable-LocalUser -Name $Transaction.user -ErrorAction Stop }
            }
        } catch { $failures.Add('account: ' + $_.Exception.Message) }
    }
    if ($Transaction.dirTouched -and $Transaction.dirExisted) {
        try {
            $acl = New-Object Security.AccessControl.DirectorySecurity
            $acl.SetSecurityDescriptorSddlForm($Transaction.dirAcl)
            Set-Acl -LiteralPath $Transaction.directory -AclObject $acl -ErrorAction Stop
        } catch { $failures.Add('directory permissions: ' + $_.Exception.Message) }
    }
    if ($failures.Count) { throw ($failures -join '; ') }
    Remove-TransactionBackups $Transaction
}
function Remove-Installation($Transaction) {
    $sensorPending = $false
    if ($null -ne $Transaction.sensorAccess -and $Transaction.sensorAccess.added) {
        $hive = [Microsoft.Win32.Registry]::Users.OpenSubKey([string]$Transaction.sensorAccess.userSid, $false)
        if ($null -eq $hive) { $sensorPending = $true }
        else { $hive.Dispose(); $null = Set-SensorAce $Transaction.sensorAccess $false $Transaction }
    }
    if ($Transaction.keysOwned -and $Transaction.keysAdopted) {
        if (-not (Test-Path -LiteralPath $Transaction.keysOriginalPath -PathType Leaf)) { throw 'The original authorized keys backup is missing.' }
        Copy-Item -LiteralPath $Transaction.keysOriginalPath -Destination $Transaction.keysPath -Force -ErrorAction Stop
        $acl = New-Object Security.AccessControl.FileSecurity
        $acl.SetSecurityDescriptorSddlForm($Transaction.keysOriginalAcl)
        Set-Acl -LiteralPath $Transaction.keysPath -AclObject $acl -ErrorAction Stop
        Remove-Item -LiteralPath $Transaction.keysOriginalPath -Force -ErrorAction Stop
    } elseif ($Transaction.keysOwned -and (Test-Path -LiteralPath $Transaction.keysPath)) {
        Remove-Item -LiteralPath $Transaction.keysPath -Force -ErrorAction Stop
    }
    if ($Transaction.installOwned -and (Test-Path -LiteralPath $Transaction.probe)) { Remove-Item -LiteralPath $Transaction.probe -Force -ErrorAction Stop }
    if ($Transaction.hiddenManaged) { Restore-HiddenValue $Transaction.user $Transaction.hiddenOriginal }
    $accountObject = Get-LocalUser -Name $Transaction.user -ErrorAction SilentlyContinue
    if (($Transaction.accountOwned -or $Transaction.adoptedManaged) -and $null -ne $accountObject) {
        if ($accountObject.SID.Value -ne $Transaction.accountSid) { throw 'Account SID changed; account removal withheld.' }
        if ($Transaction.accountOwned) { Disable-LocalUser -Name $Transaction.user -ErrorAction Stop }
        else {
            $monitorSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-558')
            $member = @((Get-GroupMembers $monitorSid) | Where-Object { $_.SID.Value -eq $accountObject.SID.Value }).Count -gt 0
            if ($Transaction.adoptedMonitorMember -and -not $member) { Add-LocalGroupMember -SID $monitorSid -Member $accountObject -ErrorAction Stop }
            if (-not $Transaction.adoptedMonitorMember -and $member) { Remove-LocalGroupMember -SID $monitorSid -Member $accountObject -ErrorAction Stop }
            if ($Transaction.adoptedEnabled -and -not $accountObject.Enabled) { Enable-LocalUser -Name $Transaction.user -ErrorAction Stop }
            if (-not $Transaction.adoptedEnabled -and $accountObject.Enabled) { Disable-LocalUser -Name $Transaction.user -ErrorAction Stop }
        }
    }
    if ($sensorPending) {
        # Keep only the information needed for a later sensor-only uninstall.
        $pendingState = [ordered]@{account=$Transaction.user; accountSid=$Transaction.accountSid; accountCreated=$false; keysOwned=$false; keysAdopted=$false; hiddenOriginal=$null; adoptedEnabled=$false; adoptedMonitorMember=$false; directoryCreated=$Transaction.directoryOwned; sensorAccess=$Transaction.sensorAccess; sensorCleanupPending=$true}
        [IO.File]::WriteAllText($Transaction.statePath, ((ConvertTo-Json -InputObject $pendingState -Compress -Depth 5) + [Environment]::NewLine), $utf8NoBom)
        Protect-Path $Transaction.statePath $false $null
        return 'sensor ACE left in place (user signed out); re-run -Uninstall while signed in'
    }
    if ($Transaction.stateOwned -and (Test-Path -LiteralPath $Transaction.statePath)) { Remove-Item -LiteralPath $Transaction.statePath -Force -ErrorAction Stop }
}

$transaction = $null; $backup = $null; $newHash = $null; $configTouched = $false; $restartAttempted = $false; $taskRegistered = $false
try {
    $explicitRestart = $PSBoundParameters.ContainsKey('Restart')
    $overSsh = [bool]($env:SSH_CONNECTION -or $env:SSH_CLIENT)
    if (-not $overSsh) { $overSsh = Test-SshAncestor }
    if ($overSsh -and -not $explicitRestart) { $Restart = 'Deferred' }
    if ($overSsh -and $explicitRestart -and $Restart -eq 'Inline' -and -not $Force) { Fail 'Inline restart over SSH requires -Force. Use -Restart Deferred to preserve the session.' }
    if ($Account -cnotmatch '\A[A-Za-z0-9._-]{1,20}\z') { Fail 'Account must contain 1 to 20 ASCII letters, digits, periods, underscores or hyphens.' }
    $Account = $Account.ToLowerInvariant()
    if ($Account -cnotmatch '\A[a-z0-9._-]{1,20}\z') { Fail 'Account must contain 1 to 20 ASCII letters, digits, periods, underscores or hyphens.' }
    if (-not $Uninstall -and -not $AuthorizedKey.Count) { Fail 'Supply at least one authorized public key.' }
    if ($InstallDir -match '["\r\n]' -or $SshdConfig -match '["\r\n]') { Fail 'Paths must not contain quotes or line breaks.' }
    if ($InstallDir -match '[$`%!^]') { Fail 'InstallDir contains characters that a command shell could expand.' }
    $InstallDir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    $SshdConfig = [IO.Path]::GetFullPath($SshdConfig)
    if ($InstallDir.Length -lt 4 -or $InstallDir -ieq [IO.Path]::GetPathRoot($InstallDir).TrimEnd('\')) { Fail 'InstallDir cannot be a drive root.' }
    Assert-SafeAncestors $InstallDir
    if (Test-Path -LiteralPath $InstallDir) {
        $installItem = Get-Item -LiteralPath $InstallDir -Force
        if ($installItem -isnot [IO.DirectoryInfo] -or ($installItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Fail "Unsafe InstallDir '$InstallDir': must be a real directory." }
    }
    $keysPath = Join-Path (Join-Path $env:ProgramData 'ssh') ($Account + '_authorized_keys')
    $keysOriginalPath = $keysPath + '.mainframe-orig'
    $probePath = Join-Path $InstallDir 'collect.ps1'
    $statePath = Join-Path $InstallDir 'install-state.json'
    $dirExisted = Test-Path -LiteralPath $InstallDir
    if (-not $Uninstall -and $dirExisted -and -not (Test-Path -LiteralPath $statePath) -and @(Get-ChildItem -LiteralPath $InstallDir -Force).Count) {
        Fail 'An existing non-empty InstallDir must contain install-state.json.'
    }
    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if ($psExe -notmatch '\s' -and $probePath -notmatch '\s' -and ($psExe -match '[&|();{},'']' -or $probePath -match '[&|();{},'']')) { Fail 'Unquoted paths cannot contain shell metacharacters.' }
    $sshdExe = Get-SshdPath
    Assert-AuthorizedKeys $sshdExe $AuthorizedKey
    if (-not [IO.File]::Exists($SshdConfig)) { Fail 'The sshd configuration file does not exist.' }
    $bytes = [IO.File]::ReadAllBytes($SshdConfig)
    $encoding = Get-ConfigEncoding $bytes
    $preambleLength = $encoding.GetPreamble().Length
    $text = $encoding.GetString($bytes, $preambleLength, $bytes.Length - $preambleLength)
    if (-not $Uninstall -and -not $AllowInclude -and [regex]::IsMatch($text, '(?im)^[ \t]*Include(?:[ \t=]|$)')) {
        Fail 'sshd_config contains Include. Pass -AllowInclude only after reviewing the included rules.'
    }
    $newline = if ($text.Contains("`r`n")) { "`r`n" } elseif ($text.Contains("`n")) { "`n" } elseif ($text.Contains("`r")) { "`r" } else { "`r`n" }
    $begin = '(?:\A|(?<=[\r\n]))[ \t]*# BEGIN mainframe-monitor[^\r\n]*'
    $end = '(?:\A|(?<=[\r\n]))[ \t]*# END mainframe-monitor[^\r\n]*'
    $begins = [regex]::Matches($text, $begin).Count; $ends = [regex]::Matches($text, $end).Count
    if ($begins -ne $ends -or $begins -gt 1) { Fail 'The existing managed block is malformed or duplicated.' }
    if ($begins) {
        $oldAccount = [regex]::Match($text, '(?i)(?:\A|(?<=[\r\n]))[ \t]*# BEGIN mainframe-monitor[^\r\n]*(?:\r\n|\n|\r)[ \t]*Match[ \t]+User[ \t]+([^\s]+)')
        if (-not $oldAccount.Success -or $oldAccount.Groups[1].Value -ine $Account) { Fail 'The existing managed block belongs to another account. Uninstall that account first.' }
    }
    $blockPattern = '(?s)(?:\A|(?<=[\r\n]))[ \t]*# BEGIN mainframe-monitor[^\r\n]*(?:\r\n|\n|\r).*?(?:\A|(?<=[\r\n]))[ \t]*# END mainframe-monitor[^\r\n]*(?:\r\n|\n|\r|\z)'
    $without = [regex]::Replace($text, $blockPattern, '')
    if ([regex]::IsMatch($without, $begin) -or [regex]::IsMatch($without, $end)) { Fail 'Could not remove the existing managed block safely.' }
    if (-not $Uninstall) {
        $shellConfig = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\OpenSSH' -Name 'DefaultShell' -ErrorAction SilentlyContinue
        $defaultShell = [Environment]::ExpandEnvironmentVariables(([string]$shellConfig.DefaultShell).Trim().Trim('"'))
        $shellName = [IO.Path]::GetFileName($defaultShell)
        if ($defaultShell -and $shellName -inotmatch '^(cmd|powershell|pwsh)\.exe$') { Fail 'OpenSSH DefaultShell must be cmd.exe, powershell.exe or pwsh.exe.' }
        if ($psExe -notmatch '\s' -and $probePath -notmatch '\s') {
            $forceCommand = "$psExe -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $probePath forced"
            Log 'ForceCommand form: unquoted paths.'
        } elseif ($shellName -imatch '^(powershell|pwsh)\.exe$') {
            $forceCommand = "& `"$psExe`" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probePath`" forced"
            Log 'ForceCommand form: PowerShell call operator with quoted paths.'
        } else {
            $forceCommand = "`"$psExe`" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probePath`" forced"
            Log 'ForceCommand form: quoted paths.'
        }
        $block = @(
            '# BEGIN mainframe-monitor (managed by Mainframe setup.ps1)',
            "Match User $Account",
            "    AuthorizedKeysFile __PROGRAMDATA__/ssh/${Account}_authorized_keys",
            "    ForceCommand $forceCommand",
            '    PermitTTY no',
            '    AllowTcpForwarding no',
            '    AllowAgentForwarding no',
            '    AllowStreamLocalForwarding no',
            '    X11Forwarding no',
            '    PermitTunnel no',
            '    PasswordAuthentication no',
            '    KbdInteractiveAuthentication no',
            '# END mainframe-monitor'
        ) -join $newline
        $firstMatch = [regex]::Match($without, '(?i)(?:\A|(?<=[\r\n]))(?:[ \t]*#[^\r\n]*(?:\r\n|\n|\r))*[ \t]*Match[ \t]+')
        if ($firstMatch.Success) { $newText = $without.Insert($firstMatch.Index, $block + $newline) }
        else {
            $separator = if ($without.Length -and -not $without.EndsWith("`n") -and -not $without.EndsWith("`r")) { $newline } else { '' }
            $newText = $without + $separator + $block + $newline
        }
    } else { $newText = $without }
    if (-not $PSCmdlet.ShouldProcess("$env:COMPUTERNAME / $Account", $(if ($Uninstall) { 'Uninstall Mainframe monitor' } else { 'Install Mainframe monitor' }))) {
        [ordered]@{status='whatif'; account=$Account; action=$(if ($Uninstall) {'uninstall'} else {'install'}); restart=$Restart} | ConvertTo-Json -Compress
        exit 0
    }
    $taskName = 'Mainframe-Setup-' + $Account
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { Fail 'A deferred setup task is already pending for this account.' }
    $user = Get-LocalUser -Name $Account -ErrorAction SilentlyContinue
    $description = 'Mainframe monitor (read-only metrics over SSH)'
    if (-not $Uninstall -and $null -ne $user -and $user.Description -cne $description -and -not $AdoptExistingAccount) {
        Fail 'This account was not created for Mainframe. Pass -AdoptExistingAccount to use it.'
    }
    if (-not $Uninstall -and $null -ne $user -and $user.SID.Value -match '-(500|501|503|504)$') { Fail 'Built-in accounts cannot be adopted.' }
    if (-not $Uninstall -and $null -ne $user -and (Test-RestrictedMember $user.SID)) { Fail 'The probe account belongs to a restricted privileged group.' }
    $oldState = $null
    # Validate the state directory and file before trusting any ownership claim.
    if ($dirExisted) {
        Assert-SafeDirectory $InstallDir
        if (Test-Path -LiteralPath $statePath) {
            $stateItem = Get-Item -LiteralPath $statePath -Force
            if ($stateItem -isnot [IO.FileInfo] -or ($stateItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Fail 'install-state.json must be a real file.' }
            Assert-SafeDirectory $statePath
        }
    }
    if (Test-Path -LiteralPath $statePath) {
        try { $oldState = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json -ErrorAction Stop }
        catch { Fail 'The Mainframe install-state.json is unreadable. Resolve it before setup.' }
        if ($oldState.account -ine $Account -or ($null -ne $user -and $oldState.accountSid -ne $user.SID.Value)) {
            Fail 'The Mainframe install state belongs to another account or SID.'
        }
    }
    $cleanupOnly = $null -ne $oldState -and $oldState.sensorCleanupPending -eq $true
    if ($cleanupOnly -and -not $Uninstall) { Fail 'Complete the pending sensor cleanup with -Uninstall while the sensor user is signed in before installing again.' }
    $keysRecorded = $null -ne $oldState -and $oldState.keysOwned -eq $true
    $keysAdopted = $keysRecorded -and $oldState.keysAdopted -eq $true
    $keysOriginalAcl = if ($keysAdopted) { [string]$oldState.keysOriginalAcl } else { $null }
    if (Test-Path -LiteralPath $keysPath) {
        $keysItem = Get-Item -LiteralPath $keysPath -Force
        if ($keysItem -isnot [IO.FileInfo] -or ($keysItem.Attributes -band [IO.FileAttributes]::ReparsePoint)) { Fail 'The authorized keys file must be a real file.' }
    }
    $adoptKeysNow = -not $Uninstall -and (Test-Path -LiteralPath $keysPath) -and -not $keysRecorded
    if ($adoptKeysNow -and -not $AdoptExistingKeys) { Fail 'The existing authorized keys file is not recorded as owned. Pass -AdoptExistingKeys to preserve and replace it.' }
    if ($adoptKeysNow) {
        if (Test-Path -LiteralPath $keysOriginalPath) { Fail 'An original authorized keys backup already exists. Resolve it before adopting keys.' }
        $keysOriginalAcl = (Get-Acl -LiteralPath $keysPath -ErrorAction Stop).Sddl
        $keysAdopted = $true
    }
    if ($keysAdopted) {
        if (-not $keysOriginalAcl) { Fail 'The original authorized keys permissions are missing from install state.' }
        if (-not $adoptKeysNow) {
            if (-not (Test-Path -LiteralPath $keysOriginalPath -PathType Leaf)) { Fail 'The original authorized keys backup is missing.' }
            if (((Get-Item -LiteralPath $keysOriginalPath -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { Fail 'The original authorized keys backup cannot be a reparse point.' }
            Assert-SafeDirectory $keysOriginalPath
        }
    }
    $upgradeAccountOwned = $false
    if (-not $cleanupOnly -and $null -ne $oldState -and $oldState.accountCreated -ne $true -and ($null -eq $oldState.adoptedEnabled -or $null -eq $oldState.adoptedMonitorMember)) {
        if ($null -ne $user -and $user.Description -ceq $description -and
            $user.SID.Value -notmatch '-(500|501|503|504)$' -and
            -not (Test-RestrictedMember $user.SID)) {
            $upgradeAccountOwned = $true
        } else {
            Fail 'The existing adopted account state does not record its original enabled state and group membership. Restore them manually before migration.'
        }
    }
    if (-not $Uninstall -and -not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'collect.ps1'))) { Fail 'collect.ps1 was not found beside setup.ps1.' }
    $beforeMember = $false
    if ($null -ne $user) { $beforeMember = @((Get-GroupMembers $monitorSid) | Where-Object { $_.SID.Value -eq $user.SID.Value }).Count -gt 0 }
    $beforeHidden = Get-HiddenValue $Account
    $dirAcl = if ($dirExisted) { (Get-Acl -LiteralPath $InstallDir).Sddl } else { $null }
    $accountOwned = -not $cleanupOnly -and $null -ne $user -and ($upgradeAccountOwned -or ($null -ne $oldState -and $oldState.accountCreated -eq $true))
    $directoryOwned = (-not $dirExisted) -or ($null -ne $oldState -and $oldState.directoryCreated -eq $true)
    $adoptedManaged = -not $cleanupOnly -and $null -ne $user -and -not $accountOwned
    $transaction = [ordered]@{
        user=$Account; accountSid=$(if ($null -ne $user) { $user.SID.Value } elseif ($null -ne $oldState) { $oldState.accountSid } else { '' })
        accountExisted=($null -ne $user); accountCreatedNow=$false; accountTouched=$false
        enabled=($null -ne $user -and $user.Enabled); monitorMember=$beforeMember
        keysPath=$keysPath; keysOriginalPath=$keysOriginalPath; keysOriginalAcl=$keysOriginalAcl; keysAdopted=$keysAdopted
        probe=$probePath; statePath=$statePath; directory=$InstallDir
        keysOwned=($keysRecorded -and -not $cleanupOnly)
        installOwned=(-not $cleanupOnly -and ($begins -gt 0 -or $null -ne $oldState)); stateOwned=($null -ne $oldState)
        accountOwned=$accountOwned; hiddenBefore=$beforeHidden; hiddenTouched=$false
        adoptedManaged=$adoptedManaged
        adoptedEnabled=$(if ($null -ne $oldState -and $null -ne $oldState.adoptedEnabled) { [bool]$oldState.adoptedEnabled } else { $null -ne $user -and $user.Enabled })
        adoptedMonitorMember=$(if ($null -ne $oldState -and $null -ne $oldState.adoptedMonitorMember) { [bool]$oldState.adoptedMonitorMember } else { $beforeMember })
        directoryOwned=$directoryOwned
        hiddenOriginal=$(if ($null -ne $oldState -and $null -ne $oldState.hiddenOriginal) { $oldState.hiddenOriginal } else { $beforeHidden })
        hiddenManaged=(-not $cleanupOnly -and $null -ne $oldState -and $null -ne $oldState.hiddenOriginal)
        dirExisted=$dirExisted; dirAcl=$dirAcl; dirTouched=$false; files=@()
        sensorAccess=$(if ($null -ne $oldState) { $oldState.sensorAccess } else { $null }); sensorChanges=@(); requireSensors=$false
    }
    if (-not $Uninstall) {
        $transaction.accountTouched = $true
        if ($null -eq $user) {
            $random = New-Object byte[] 48
            $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
            try { $rng.GetBytes($random) } finally { $rng.Dispose() }
            $password = ConvertTo-SecureString ([Convert]::ToBase64String($random) + '!aA1') -AsPlainText -Force
            [Array]::Clear($random, 0, $random.Length)
            try { $user = New-LocalUser -Name $Account -Password $password -PasswordNeverExpires -UserMayNotChangePassword -Description $description -Disabled }
            finally { $password.Dispose() }
            $transaction.accountCreatedNow = $true
            $transaction.accountOwned = $true
            $transaction.accountSid = $user.SID.Value
        }
        if ($user.SID.Value -match '-(500|501|503|504)$' -or (Test-RestrictedMember $user.SID)) { Fail 'The probe account is built-in or belongs to a restricted privileged group.' }
        if (-not $beforeMember) { Add-LocalGroupMember -SID $monitorSid -Member $user -ErrorAction Stop }
        if ($SensorUser) {
            $sensorUsers = @(Get-LocalUser -Name $SensorUser -ErrorAction Stop)
            if ($sensorUsers.Count -ne 1 -or $sensorUsers[0].Name -ine $SensorUser) { Fail 'SensorUser must be one local account name.' }
            $sensorSid = $sensorUsers[0].SID.Value
            $sensorKey = Open-SensorKey $sensorSid $false $false
            if ($null -eq $sensorKey) {
                Log "HWiNFO sensor key not found for $SensorUser; temperatures stay off."
            } else {
                $sensorKey.Dispose()
                $existing = $transaction.sensorAccess
                if ($null -ne $existing -and $existing.userSid -ne $sensorSid -and $existing.added) {
                    $null = Set-SensorAce $existing $false $transaction
                }
                if ($null -eq $existing -or $existing.userSid -ne $sensorSid) {
                    $existing = [ordered]@{userSid=$sensorSid; monitorSid=$user.SID.Value; originalSddl=$null; added=$false}
                }
                if ($existing.monitorSid -ne $user.SID.Value) { Fail 'The sensor access record belongs to another monitor SID.' }
                if (Set-SensorAce $existing $true $transaction) { $existing.added = $true }
                $transaction.sensorAccess = $existing
                $transaction.requireSensors = $true
            }
        }
        $hiddenPath = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon\SpecialAccounts\UserList'
        $transaction.hiddenTouched = $true
        if (-not (Test-Path -LiteralPath $hiddenPath)) { $null = New-Item -Path $hiddenPath -Force }
        $null = New-ItemProperty -LiteralPath $hiddenPath -Name $Account -PropertyType DWord -Value 0 -Force
        $transaction.hiddenManaged = $true
        Log 'Account and performance access are ready.'
        if (-not $dirExisted) { $null = New-Item -ItemType Directory -Path $InstallDir }
        if ($directoryOwned) { $transaction.dirTouched = $true; Protect-Path $InstallDir $true $user.SID }
        $source = Join-Path $PSScriptRoot 'collect.ps1'
        $transaction.files += ,(Backup-ManagedFile $probePath)
        if ([IO.Path]::GetFullPath($source) -ine [IO.Path]::GetFullPath($probePath)) { Copy-Item -LiteralPath $source -Destination $probePath -Force }
        Protect-Path $probePath $false $user.SID
        if ($adoptKeysNow) {
            $transaction.files += ,(Backup-ManagedFile $keysOriginalPath)
            [IO.File]::Copy($keysPath, $keysOriginalPath, $false)
            Protect-Path $keysOriginalPath $false $null
        }
        $transaction.files += ,(Backup-ManagedFile $keysPath)
        [IO.File]::WriteAllText($keysPath, (($AuthorizedKey -join "`n") + "`n"), $utf8NoBom)
        Protect-Path $keysPath $false $null
        $transaction.keysOwned = $true; $transaction.installOwned = $true
        $transaction.files += ,(Backup-ManagedFile $statePath)
        $state = [ordered]@{account=$Account; accountSid=$user.SID.Value; accountCreated=$transaction.accountOwned; keysOwned=$true; keysAdopted=$transaction.keysAdopted; keysOriginalAcl=$transaction.keysOriginalAcl; hiddenOriginal=$transaction.hiddenOriginal; adoptedEnabled=$transaction.adoptedEnabled; adoptedMonitorMember=$transaction.adoptedMonitorMember; directoryCreated=$directoryOwned; sensorAccess=$transaction.sensorAccess}
        [IO.File]::WriteAllText($statePath, ((ConvertTo-Json -InputObject $state -Compress -Depth 5) + [Environment]::NewLine), $utf8NoBom)
        Protect-Path $statePath $false $user.SID
        $transaction.stateOwned = $true
        if ($upgradeAccountOwned) { Log 'Recorded the existing Mainframe-created account as owned (upgrade from an older installation).' }
        Self-Test $psExe $probePath
        Log 'Collector status and stream self-tests passed.'
    } else {
        # Snapshot every file that uninstall may remove before changing sshd_config.
        if ($transaction.installOwned) { $transaction.files += ,(Backup-ManagedFile $probePath) }
        if ($transaction.keysOwned) { $transaction.files += ,(Backup-ManagedFile $keysPath) }
        if ($transaction.keysOwned -and $transaction.keysAdopted) { $transaction.files += ,(Backup-ManagedFile $keysOriginalPath) }
        if ($transaction.stateOwned) { $transaction.files += ,(Backup-ManagedFile $statePath) }
        if ($Restart -eq 'Inline') { $transaction.files += ,(Backup-ManagedFile (Join-Path $InstallDir 'setup-last.json')) }
        $transaction.accountTouched = $transaction.accountOwned -or $transaction.adoptedManaged
        $transaction.hiddenTouched = $transaction.hiddenManaged
    }
    $backup = $SshdConfig + '.mainframe-bak-' + (Get-Date -Format 'yyyyMMddHHmmss')
    if (Test-Path -LiteralPath $backup) { Fail 'A backup with this timestamp already exists. Retry in a second.' }
    $currentBytes = [IO.File]::ReadAllBytes($SshdConfig)
    if ([Convert]::ToBase64String($currentBytes) -ne [Convert]::ToBase64String($bytes)) { Fail 'The SSH configuration changed during setup. Retry with its current contents.' }
    Copy-Item -LiteralPath $SshdConfig -Destination $backup
    $configTouched = $true
    Write-Encoded $SshdConfig $newText $encoding
    $newHash = (Get-FileHash -LiteralPath $SshdConfig -Algorithm SHA256).Hash
    Test-Config $sshdExe $SshdConfig
    $ports = @(Get-Ports $sshdExe $SshdConfig)
    Log 'SSH configuration backed up and validated.'
    if ($Restart -eq 'Inline') {
        if ((Get-FileHash -LiteralPath $SshdConfig -Algorithm SHA256).Hash -ne $newHash) { Fail 'The SSH configuration changed before restart. Review the current configuration.' }
        $restartAttempted = $true
        Restart-AndVerify $ports
        if ($Uninstall) {
            $warning = Remove-Installation $transaction
            if ($warning -or $cleanupOnly) {
                $statusPath = Join-Path $InstallDir 'setup-last.json'
                $message = if ($warning) { $warning } else { 'Sensor ACE cleanup completed.' }
                $result = [ordered]@{status='ok'; action='uninstall'; account=$Account; backup=$backup; message=$message}
                [IO.File]::WriteAllText($statusPath, ((ConvertTo-Json -InputObject $result -Compress) + [Environment]::NewLine), $utf8NoBom)
                Protect-Path $statusPath $false $null
                Log $message
            }
        }
        else { Enable-InstallAccount $transaction; Test-SshEndToEnd $sshdExe $ports[0] $Account $keysPath $transaction.requireSensors; Log 'End-to-end SSH checks passed after restart.' }
        Remove-TransactionBackups $transaction
        Log 'SSH service restarted and is listening.'
        [ordered]@{status='ok'; action=$(if ($Uninstall) {'uninstall'} else {'install'}); account=$Account; restart='Inline'; backup=$backup} | ConvertTo-Json -Compress
        exit 0
    }
    # The protected SYSTEM task owns the snapshots until it commits or rolls back.
    if (-not (Test-Path -LiteralPath $InstallDir)) { $null = New-Item -ItemType Directory -Path $InstallDir }
    if (-not $transaction.dirTouched -and $transaction.directoryOwned) {
        $transaction.dirTouched = $true
        if ($Uninstall) { Protect-Path $InstallDir $true $null } else { Protect-Path $InstallDir $true $user.SID }
    }
    $runner = Join-Path $InstallDir 'setup-deferred.ps1'
    $statusPath = Join-Path $InstallDir 'setup-last.json'
    if (Test-Path -LiteralPath $runner) { Fail 'A deferred setup runner already exists. Resolve it before retrying.' }
    $transaction.files += ,(Backup-ManagedFile $runner)
    $transaction.files += ,(Backup-ManagedFile $statusPath)
    $helperNames = @('Protect-Path', 'Quote-NativeArgument', 'New-HiddenProcess', 'Invoke-HiddenProcess', 'Get-VerificationAddress', 'Test-ForwardDenied', 'Test-SshEndToEnd', 'Get-GroupMembers', 'Restore-HiddenValue', 'Open-SensorKey', 'Test-SensorAce', 'Set-SensorAce', 'Remove-TransactionBackups', 'Get-TransactionAccount', 'Enable-InstallAccount', 'Disable-RollbackAccount', 'Restore-Transaction', 'Remove-Installation')
    $helpers = @($helperNames | ForEach-Object {
        $name = $_
        if (-not (Test-Path ("Function:\" + $name))) { Fail "Cannot serialize deferred helper $name." }
        "function " + $name + " {" + [Environment]::NewLine + (Get-Item ("Function:\" + $name)).Definition + [Environment]::NewLine + "}"
    }) -join [Environment]::NewLine
    $txJson = ConvertTo-Json -InputObject $transaction -Compress -Depth 8
    $txBase64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($txJson))
    $template = @'
$ErrorActionPreference = 'Stop'
__HELPERS__
$adminSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$systemSid = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$config = __CONFIG__
$sshd = __SSHD__
$backup = __BACKUP__
$expected = __HASH__
$ports = @(__PORTS__)
$task = __TASK__
$statusPath = __STATUS__
$uninstall = __UNINSTALL__
$transaction = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__TX__')) | ConvertFrom-Json
$result = [ordered]@{status='failed'; action=$(if ($uninstall) {'uninstall'} else {'install'}); account=$transaction.user; backup=$backup; message=''}
try {
    if ((Get-FileHash -LiteralPath $config -Algorithm SHA256).Hash -ne $expected) { throw 'The SSH configuration changed before restart.' }
    Restart-Service -Name sshd -ErrorAction Stop
    $deadline = [datetime]::UtcNow.AddSeconds(30)
    $ready = $false
    do {
        $running = (Get-Service -Name sshd -ErrorAction Stop).Status -eq 'Running'
        $service = Get-CimInstance -ClassName Win32_Service -Filter "Name='sshd'" -OperationTimeoutSec 5 -ErrorAction Stop
        $serviceProcess = [int]$service.ProcessId
        $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object { $_.OwningProcess -eq $serviceProcess } | ForEach-Object { $_.LocalPort })
        $missing = @($ports | Where-Object { $_ -notin $listeners })
        if ($running -and -not $missing.Count) { $ready = $true; break }
        Start-Sleep -Seconds 1
    } while ([datetime]::UtcNow -lt $deadline)
    if (-not $ready) { throw 'sshd did not become running and listen on every configured port within 30 seconds.' }
    $warning = $null
    if ($uninstall) { $warning = Remove-Installation $transaction }
    else { Enable-InstallAccount $transaction; Test-SshEndToEnd $sshd $ports[0] $transaction.user $transaction.keysPath $transaction.requireSensors }
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction Stop
    Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction Stop
    $result.status = 'ok'
    $result.message = if ($uninstall) { 'sshd restarted and listens on every configured port.' } else { 'sshd restarted and all end-to-end SSH checks passed.' }
    if ($warning) { $result.message += ' ' + $warning }
    $json = ConvertTo-Json -InputObject $result -Compress
    [IO.File]::WriteAllText($statusPath, $json + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    Remove-TransactionBackups $transaction
} catch {
    $result.status = 'failed'; $result.message = $_.Exception.Message
    $accountSafeForRollback = $true
    try { Disable-RollbackAccount $transaction }
    catch { $accountSafeForRollback = $false; $result.message += ' Account rollback safety failed: ' + $_.Exception.Message }
    try {
        if (-not $accountSafeForRollback) { throw 'SSH rollback withheld because the account could not be secured.' }
        if ((Get-FileHash -LiteralPath $config -Algorithm SHA256).Hash -ne $expected) { throw 'Configuration changed after setup; automatic rollback withheld.' }
        Copy-Item -LiteralPath $backup -Destination $config -Force
        Restart-Service -Name sshd -ErrorAction Stop
        $result.message += ' The previous SSH configuration was restored.'
    } catch { $result.message += ' SSH rollback failed: ' + $_.Exception.Message }
    try { Restore-Transaction $transaction; $result.message += ' Files and account state were restored.' }
    catch { $result.message += ' File or account rollback failed: ' + $_.Exception.Message }
    try { Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue } catch { }
    try { Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue } catch { }
    try {
        $json = ConvertTo-Json -InputObject $result -Compress
        [IO.File]::WriteAllText($statusPath, $json + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}
if ($result.status -ne 'ok') { exit 1 }
'@
    $replacements = @{
        '__CONFIG__'=(Quote-Literal $SshdConfig); '__BACKUP__'=(Quote-Literal $backup); '__HASH__'=(Quote-Literal $newHash)
        '__SSHD__'=(Quote-Literal $sshdExe)
        '__PORTS__'=($ports -join ','); '__TASK__'=(Quote-Literal $taskName); '__STATUS__'=(Quote-Literal $statusPath)
        '__UNINSTALL__'=$(if ($Uninstall) { '$true' } else { '$false' }); '__TX__'=$txBase64; '__HELPERS__'=$helpers
    }
    foreach ($placeholder in $replacements.Keys) { $template = $template.Replace($placeholder, $replacements[$placeholder]) }
    [IO.File]::WriteAllText($runner, $template, $utf8NoBom)
    Protect-Path $runner $false $null
    $pending = [ordered]@{status='pending'; account=$Account; backup=$backup} | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($statusPath, $pending + [Environment]::NewLine, $utf8NoBom)
    Protect-Path $statusPath $false $null
    $action = New-ScheduledTaskAction -Execute $psExe -Argument "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$runner`""
    $trigger = New-ScheduledTaskTrigger -Once -At ([datetime]::Now.AddMinutes(1))
    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([timespan]::FromMinutes(10))
    $taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $null = Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $taskPrincipal -ErrorAction Stop
    $taskRegistered = $true
    Log 'Deferred restart scheduled for approximately one minute from now.'
    [ordered]@{status='pending'; action=$(if ($Uninstall) {'uninstall'} else {'install'}); account=$Account; restart='Deferred'; result=$statusPath; backup=$backup} | ConvertTo-Json -Compress
    exit 0
} catch {
    $reason = $_.Exception.Message
    if ($taskRegistered) {
        try { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop }
        catch { $reason += '; scheduled task cancellation failed: ' + $_.Exception.Message }
    }
    $accountSafeForRollback = $true
    if ($null -ne $transaction) {
        try { Disable-RollbackAccount $transaction }
        catch { $accountSafeForRollback = $false; $reason += '; account rollback safety failed: ' + $_.Exception.Message }
    }
    if ($configTouched) {
        try {
            if (-not $accountSafeForRollback) { throw 'SSH rollback withheld because the account could not be secured.' }
            if ($null -eq $newHash) { Copy-Item -LiteralPath $backup -Destination $SshdConfig -Force }
            else { Restore-Config $backup $newHash }
            if ($restartAttempted) { Restart-Service -Name sshd -ErrorAction Stop }
        } catch { $reason += '; SSH rollback failed: ' + $_.Exception.Message }
    }
    if ($null -ne $transaction) {
        try { Restore-Transaction $transaction }
        catch { $reason += '; file or account rollback failed: ' + $_.Exception.Message }
    }
    [Console]::Error.WriteLine($reason)
    [ordered]@{status='error'; account=$Account; message=$reason} | ConvertTo-Json -Compress
    exit 1
}
