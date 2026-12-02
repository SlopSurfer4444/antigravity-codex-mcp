param(
    [Parameter(Mandatory = $true)][int]$RootProcessId,
    [long]$ExpectedStartTime,
    [long]$SpawnedAfter,
    [long]$SpawnedBefore
)

$ErrorActionPreference = 'Stop'
try {
    $root = [Diagnostics.Process]::GetProcessById($RootProcessId)
} catch [ArgumentException] {
    exit 0
}

function Stop-LegacyTree([Diagnostics.Process]$Parent) {
    $parentCreated = $Parent.StartTime.ToUniversalTime()
    foreach ($entry in Get-CimInstance Win32_Process -Filter ('ParentProcessId=' + $Parent.Id)) {
        if (-not $entry.CreationDate -or $entry.ProcessId -eq $Parent.Id -or $entry.CreationDate.ToUniversalTime().AddTicks(9) -lt $parentCreated) { continue }
        try {
            $child = [Diagnostics.Process]::GetProcessById($entry.ProcessId)
        } catch [ArgumentException] {
            continue
        }
        try {
            $null = $child.SafeHandle
            if ($child.HasExited) { continue }
            # CIM timestamps have microsecond precision, one decimal less than FILETIME.
            $born = $child.StartTime.ToUniversalTime()
            if ($born -ge $parentCreated -and [Math]::Abs($born.Ticks - $entry.CreationDate.ToUniversalTime().Ticks) -lt 10) {
                Stop-LegacyTree $child
            }
        } finally {
            $child.Dispose()
        }
    }
    if (-not $Parent.HasExited) { $Parent.Kill() }
}

try {
    # Keep the verified OS handle for both identity checks and termination.
    try {
        $null = $root.SafeHandle
    } catch [InvalidOperationException] {
        if ($root.HasExited) { exit 0 }
        throw
    }
    if ($root.HasExited) { exit 0 }
    if ($ExpectedStartTime) {
        if ($root.StartTime.ToFileTimeUtc() -ne $ExpectedStartTime) { exit 0 }
    } else {
        $created = ([DateTimeOffset]$root.StartTime).ToUnixTimeMilliseconds()
        if ($created -lt $SpawnedAfter -or $created -gt $SpawnedBefore) { exit 0 }
    }

    if ($PSVersionTable.PSVersion.Major -ge 7) {
        # .NET validates the parent PID and creation order for each child.
        $root.Kill($true)
    } else {
        Stop-LegacyTree $root
    }
    if (-not $root.WaitForExit(1000)) { throw ('Process ' + $RootProcessId + ' is still running') }
} finally {
    $root.Dispose()
}
