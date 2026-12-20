# Coordinate an explicitly requested mode switch without interrupting active work.
# The caller validates that GetOwnedHost resolves the listener to this installation.
function Invoke-SafeStartupModeSwitch {
    param(
        [Parameter(Mandatory = $true)][scriptblock] $GetOwnedHost,
        [Parameter(Mandatory = $true)][scriptblock] $PrepareHost,
        [Parameter(Mandatory = $true)][scriptblock] $SignalHost,
        [Parameter(Mandatory = $true)][scriptblock] $PortOpen,
        [Parameter(Mandatory = $true)][scriptblock] $Delay
    )

    $before = & $GetOwnedHost
    if (-not $before -or [int]$before.serverPid -le 0 -or [int]$before.parentPid -le 0) {
        throw 'Cannot prove the running Pi Host owner; refusing to change startup modes.'
    }
    $receipt = & $PrepareHost
    if ($null -eq $receipt -or $null -eq $receipt.remainingSessionCount -or $receipt.remainingSessionCount -ne 0) {
        throw 'The Pi Host did not confirm that all sessions drained; refusing to stop it.'
    }
    $after = & $GetOwnedHost
    if (-not $after -or $after.serverPid -ne $before.serverPid -or $after.parentPid -ne $before.parentPid) {
        throw 'Pi Host ownership changed during the mode switch; refusing to stop it.'
    }
    & $SignalHost $before.parentPid
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        if (-not (& $PortOpen)) { return }
        & $Delay
    }
    throw 'The drained Pi Host did not release port 30141; refusing to start another Host.'
}
