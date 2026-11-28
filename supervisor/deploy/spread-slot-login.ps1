# Copy one slot's authenticated account file to every other fleet slot.
#
# A portable folder that has never authenticated boots MT5's "open an account"
# wizard, and that wizard owns the folder's IPC pipe: every program login then
# answers `-10005 IPC timeout`. MT5 accepts that first login only from a person,
# so the runbook asks for one hand login. Doing it in one slot and copying the
# file it wrote is the same login for the rest of the fleet, without thirteen
# more of them.
#
#   powershell -ExecutionPolicy Bypass -File spread-slot-login.ps1 -Source C:\MT5-Fleet\slot-01
#
# The login alone is not always enough. `config\servers.dat` is the list of
# broker servers the folder can resolve; a slot that has never held that broker
# answers every login with `IPC timeout` even with the right account file,
# because the server name is looked up locally before anything reaches the
# network. So the seed login's server list is carried across as well - that is
# what makes a broker the fleet has never served work on all slots at once.
#
# The fleet must be stopped: MT5 writes accounts.dat when it exits, so copying
# under a live terminal either misses the login or corrupts the file.

param(
    [Parameter(Mandatory = $true)][string]$Source,
    [string]$FleetDir = 'C:\MT5-Fleet',
    [switch]$Force
)

$ErrorActionPreference = 'Stop'

$sourceDir = (Resolve-Path -LiteralPath $Source).Path
$sourceFile = Join-Path $sourceDir 'config\accounts.dat'
if (-not (Test-Path -LiteralPath $sourceFile)) {
    throw "No account file at $sourceFile - log that slot in once by hand first."
}
if ((Get-Item -LiteralPath $sourceFile).Length -eq 0) {
    throw "$sourceFile is empty - that slot has not authenticated yet."
}

$sourceServers = Join-Path $sourceDir 'config\servers.dat'
if (-not (Test-Path -LiteralPath $sourceServers)) {
    Write-Warning "No servers.dat in $(Split-Path $sourceDir -Leaf). The other slots keep their own server list, so only a broker they already know can log in there."
    $sourceServers = ''
}

$slots = @(Get-ChildItem -Path $FleetDir -Directory |
    Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'terminal64.exe') })
if ($slots.Count -eq 0) { throw "No slot folders under $FleetDir" }

$running = @(Get-Process terminal64 -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -like "$FleetDir\*" })
if ($running.Count -gt 0 -and -not $Force) {
    $ids = ($running | ForEach-Object { $_.Id }) -join ', '
    throw "$($running.Count) fleet terminal(s) are running ($ids). Stop the task and let them close, or pass -Force if you know the folders are idle."
}

# The source keeps the login it just made: its own seed must move on to it too,
# otherwise the first failed attempt there restores the older, unauthenticated
# file and the slot is back on the wizard.
Copy-Item -LiteralPath $sourceFile -Destination (Join-Path $sourceDir 'config\accounts.dat.seed') -Force
"  {0}  (source, seed refreshed)" -f (Split-Path $sourceDir -Leaf)

$copied = 0
foreach ($slot in $slots) {
    if ($slot.FullName -eq $sourceDir) { continue }
    $config = Join-Path $slot.FullName 'config'
    $account = Join-Path $config 'accounts.dat'
    $seed = Join-Path $config 'accounts.dat.seed'
    Copy-Item -LiteralPath $sourceFile -Destination $account -Force
    # The seed is what a failed attempt restores, so it has to carry the login
    # as well or the very first failure puts the wizard back.
    Copy-Item -LiteralPath $sourceFile -Destination $seed -Force
    if ($sourceServers) {
        # The source folder learned this broker's servers with its hand login.
        # Without the file the copied account logs in to a name this slot has
        # never heard of, which reads as `IPC timeout` on every attempt.
        Copy-Item -LiteralPath $sourceServers -Destination (Join-Path $config 'servers.dat') -Force
    }
    $copied++
    "  {0}  accounts.dat + seed ({1} bytes){2}" -f $slot.Name, (Get-Item -LiteralPath $account).Length, $(if ($sourceServers) { ', servers.dat' } else { '' })
}

"copied the login from $(Split-Path $sourceDir -Leaf) to $copied slot(s)"
