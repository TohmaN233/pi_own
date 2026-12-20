[CmdletBinding()]
param(
	[switch] $CheckOnly,
	[switch] $NoOpen,
	[switch] $Demo,
	[string[]] $Modules
)

$ErrorActionPreference = "Stop"

$repositoryRoot = $PSScriptRoot
$piWebDirectory = Join-Path $repositoryRoot "apps\pi-web"
$baseUrl = "http://127.0.0.1:30141"
$minimumNodeVersion = [Version]"22.19.0"
. (Join-Path $repositoryRoot "scripts\startup-mode-switch.ps1")

function Test-LocalPortOpen {
	$client = [System.Net.Sockets.TcpClient]::new()
	try {
		$connection = $client.BeginConnect("127.0.0.1", 30141, $null, $null)
		if (-not $connection.AsyncWaitHandle.WaitOne(500)) {
			return $false
		}
		$client.EndConnect($connection)
		return $true
	} catch {
		return $false
	} finally {
		$client.Dispose()
	}
}

function Get-HealthyHarnessStatus {
	try {
		$response = Invoke-WebRequest -Uri "$baseUrl/api/bootstrap" -UseBasicParsing -TimeoutSec 10
		if ($response.StatusCode -ne 200) {
			return $null
		}
		$status = $response.Content | ConvertFrom-Json
        if ($status.ready -ne $true -or -not $status.startup.fingerprint) { return $null }
        return $status
	} catch {
		return $null
	}
}

function Get-OwnedHarnessProcess {
    $listeners = @(Get-NetTCPConnection -LocalPort 30141 -State Listen -ErrorAction Stop | Where-Object { $_.LocalAddress -eq '127.0.0.1' })
    if ($listeners.Count -ne 1) { throw 'Cannot identify the unique local Pi Host listener.' }
    $server = Get-CimInstance Win32_Process -Filter "ProcessId=$($listeners[0].OwningProcess)"
    if (-not $server -or $server.Name -ne 'node.exe' -or -not $server.CommandLine) { throw 'Cannot identify the Pi Host server process.' }
    $serverEntry = Join-Path $piWebDirectory 'node_modules\next\dist\server\lib\start-server.js'
    if ($server.CommandLine.IndexOf($serverEntry, [StringComparison]::OrdinalIgnoreCase) -lt 0) { throw 'Port 30141 belongs to a different application or installation.' }
    $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($server.ParentProcessId)"
    if (-not $parent -or $parent.Name -ne 'node.exe' -or -not $parent.CommandLine -or
        $parent.CommandLine.IndexOf($piWebDirectory, [StringComparison]::OrdinalIgnoreCase) -lt 0 -or
        $parent.CommandLine -notmatch 'next[\\/]+dist[\\/]+bin[\\/]+next') {
        throw 'Cannot prove the Pi Host supervisor belongs to this installation.'
    }
    return @{ serverPid = $server.ProcessId; parentPid = $parent.ProcessId }
}

function Switch-IdleHarnessStartup {
    Write-Host "Switching the idle Pi Host to the selected startup modules..."
    Invoke-SafeStartupModeSwitch -GetOwnedHost { Get-OwnedHarnessProcess } -PrepareHost {
        try {
            Invoke-RestMethod -Uri "$baseUrl/api/agent/prepare-host-upgrade" -Method Post -ContentType 'application/json' -Body '{"confirm":true}' -TimeoutSec 30
        } catch {
            $reason = $_.ErrorDetails.Message
            if (-not $reason) { $reason = $_.Exception.Message }
            throw "Pi Host refused the mode switch; active work or shutdown failure must be resolved first: $reason"
        }
    } -SignalHost { param($processId)
        & $nodeCommand.Source -e "process.kill(Number(process.argv[1]), 'SIGTERM')" ([string]$processId)
        if ($LASTEXITCODE -ne 0) { throw "Failed to signal the drained Pi Host supervisor (exit $LASTEXITCODE)." }
    } -PortOpen { Test-LocalPortOpen } -Delay { Start-Sleep -Milliseconds 250 }
}

function Save-StartupSelection {
    if ($rememberSelection) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $selectionPath) | Out-Null
        @{ modules = $startupConfig.modules } | ConvertTo-Json | Set-Content -LiteralPath $selectionPath -Encoding utf8
    }
}

function Get-ExistingDemoSeed {
	param([string] $dataDirectory)
	$demoOutput = & $nodeCommand.Source --experimental-strip-types (Join-Path $repositoryRoot "scripts\seed-learning-harness-demo.mjs") --lookup-only --data-dir $dataDirectory
	if ($LASTEXITCODE -ne 0) {
		throw "The running Learning Harness cannot safely use Demo because no compatible seeded demo was found. Stop the current server and run start-learning-harness.ps1 -Demo again."
	}
	$demoLookupResult = ($demoOutput | Select-Object -Last 1 | ConvertFrom-Json)
	if (-not $demoLookupResult.sessionId -or -not $demoLookupResult.courseVersionId) {
		throw "The running Learning Harness cannot safely use Demo because its seeded demo result is incomplete. Stop the current server and run start-learning-harness.ps1 -Demo again."
	}
	return $demoLookupResult
}

function Assert-RunningDemoSession {
	param([string] $sessionId, [string] $courseVersionId)
	try {
		$response = Invoke-WebRequest -Uri "$baseUrl/api/harness/status?sessionId=$([uri]::EscapeDataString($sessionId))" -UseBasicParsing -TimeoutSec 10
		$status = $response.Content | ConvertFrom-Json
		if (
			$response.StatusCode -ne 200 -or
			$status.ready -ne $true -or
			-not $status.session -or
			$status.session.sessionId -ne $sessionId -or
			$status.session.courseVersionId -ne $courseVersionId
		) {
			throw "The running Learning Harness does not recognize the seeded demo session."
		}
	} catch {
		throw "The running Learning Harness cannot safely use Demo because it does not recognize the seeded demo session. Stop the current server and run start-learning-harness.ps1 -Demo again."
	}
}

function Resolve-PdfToTextPath {
	if ($env:PI_PDFTOTEXT_PATH) {
		if (-not (Test-Path -LiteralPath $env:PI_PDFTOTEXT_PATH -PathType Leaf)) {
			throw "PI_PDFTOTEXT_PATH does not point to a file: $env:PI_PDFTOTEXT_PATH"
		}
		return (Resolve-Path -LiteralPath $env:PI_PDFTOTEXT_PATH).Path
	}

	$pathCommand = Get-Command pdftotext -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
	if ($pathCommand -and (Test-Path -LiteralPath $pathCommand.Source -PathType Leaf)) {
		return (Resolve-Path -LiteralPath $pathCommand.Source).Path
	}

	$fallbackPath = "C:\texlive\2020\bin\win32\pdftotext.exe"
	if (Test-Path -LiteralPath $fallbackPath -PathType Leaf) {
		return $fallbackPath
	}

	throw "pdftotext.exe was not found. Set PI_PDFTOTEXT_PATH, add pdftotext to PATH, or install it at $fallbackPath."
}

if (-not (Test-Path -LiteralPath $piWebDirectory -PathType Container)) {
	throw "Pi Web directory was not found: $piWebDirectory"
}

$healthyHarnessAlreadyRunning = $false
$nodeCommand = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
$nodeVersionText = (& $nodeCommand.Source --version).Trim()
if ($LASTEXITCODE -ne 0) {
	throw "node --version failed with exit code $LASTEXITCODE"
}
$nodeVersion = [Version]($nodeVersionText.TrimStart("v").Split("-")[0])
if ($nodeVersion -lt $minimumNodeVersion) {
	throw "Node.js $minimumNodeVersion or newer is required; found $nodeVersionText."
}

$selectionPath = Join-Path $repositoryRoot ".learning-harness-data\startup-modules.json"
$educationModules = "general,course-builder,study-research"
$rawModules = if ($Modules) { $Modules -join "," } elseif ($env:PI_ENABLED_MODE_MODULES) { $env:PI_ENABLED_MODE_MODULES } elseif (Test-Path -LiteralPath $selectionPath -PathType Leaf) { (Get-Content -LiteralPath $selectionPath -Raw | ConvertFrom-Json).modules -join "," } else { $educationModules }
$rememberSelection = $false
if (-not $Modules -and -not $env:PI_ENABLED_MODE_MODULES -and -not $CheckOnly -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected) {
    Write-Host "1=General  2=Course Builder  3=General + Course Builder + Study & Research  4=Study & Research"
    $answer = Read-Host "Modules [$rawModules]"
    if ($answer.Trim()) { $rawModules = switch ($answer.Trim()) { "1" { "general" } "2" { "course-builder" } "3" { $educationModules } "4" { "study-research" } default { $answer.Trim() } } }
    $rememberSelection = $true
}
$configOutput = & $nodeCommand.Source --experimental-strip-types (Join-Path $repositoryRoot "scripts\startup-config.mjs") $rawModules
if ($LASTEXITCODE -ne 0) { throw "Invalid startup module selection (exit $LASTEXITCODE)." }
$startupConfig = $configOutput | ConvertFrom-Json
$env:PI_ENABLED_MODE_MODULES = $startupConfig.modules -join ","
if ($Demo -and -not $startupConfig.capabilities.learningHarness) { throw "Demo requires study-research in startup modules." }
Write-Host "Startup modules: $env:PI_ENABLED_MODE_MODULES ($($startupConfig.fingerprint))"

if (Test-LocalPortOpen) {
	$runningStatus = Get-HealthyHarnessStatus
	if (-not $runningStatus) {
		throw "Port 30141 is already occupied by a service that is not a healthy Learning Harness. Stop that service before starting Pi Web."
	}
	if ($runningStatus.startup.fingerprint -ne $startupConfig.fingerprint) {
        if ($CheckOnly) {
            throw "STARTUP_CONFIG_MISMATCH: port 30141 runs modules [$($runningStatus.startup.modules -join ',')], requested [$($startupConfig.modules -join ',')]."
        }
        Switch-IdleHarnessStartup
	} else {
        Save-StartupSelection
		Write-Host "A healthy Learning Harness is already running at $baseUrl."
		$healthyHarnessAlreadyRunning = $true
		if ($Demo) {
			$existingHarnessDataDirectory = if ($env:PI_LEARNING_HARNESS_DIR) {
				$env:PI_LEARNING_HARNESS_DIR
			} else {
				Join-Path $repositoryRoot ".learning-harness-data"
			}
			$demoLookupResult = Get-ExistingDemoSeed $existingHarnessDataDirectory
			Assert-RunningDemoSession $demoLookupResult.sessionId $demoLookupResult.courseVersionId
			$launchUrl = "$baseUrl/?session=$($demoLookupResult.sessionId)"
			Write-Host "Demo course: $($demoLookupResult.courseVersionId)"
			Write-Host "Demo session: $($demoLookupResult.sessionId)"
			if ($CheckOnly) {
				Write-Host "Learning Harness startup checks passed."
				return
			}
			Write-Host "Reusing the healthy Learning Harness at $baseUrl."
			if (-not $NoOpen) {
				Start-Process $launchUrl
			}
			return
		}
		if (-not $Demo -and -not $CheckOnly) {
			if (-not $NoOpen) {
				Start-Process $baseUrl
			}
			return
		}
	}
}

$npmCommand = Get-Command npm -CommandType Application -ErrorAction Stop | Select-Object -First 1
$nextEntry = Join-Path $piWebDirectory "node_modules\next\dist\bin\next"
function Ensure-LockedDependencies([string] $directory, [string[]] $requiredEntries) {
	$lockPath = Join-Path $directory "package-lock.json"
	$lockHash = (Get-FileHash -LiteralPath $lockPath -Algorithm SHA256).Hash
	$markerPath = Join-Path $directory "node_modules\.pi-own-install-lock-sha256"
	$installedHash = if (Test-Path -LiteralPath $markerPath -PathType Leaf) { (Get-Content -LiteralPath $markerPath -Raw).Trim() } else { "" }
	$missing = @($requiredEntries | Where-Object { -not (Test-Path -LiteralPath (Join-Path $directory $_) -PathType Leaf) })
	if ($missing.Count -eq 0 -and $installedHash -eq $lockHash) { return }
	Write-Host "Installing locked dependencies in $directory..."
	Push-Location $directory
	try {
		& $npmCommand.Source ci --ignore-scripts
		if ($LASTEXITCODE -ne 0) {
			throw "npm ci --ignore-scripts failed in $directory with exit code $LASTEXITCODE"
		}
		foreach ($entry in $requiredEntries) {
			if (-not (Test-Path -LiteralPath (Join-Path $directory $entry) -PathType Leaf)) { throw "Installed dependency is missing: $entry" }
		}
		Set-Content -LiteralPath $markerPath -Value $lockHash -Encoding utf8
	} finally {
		Pop-Location
	}
}
Ensure-LockedDependencies $repositoryRoot @("node_modules\esbuild\package.json", "node_modules\jiti\package.json")
Ensure-LockedDependencies $piWebDirectory @("node_modules\next\dist\bin\next", "node_modules\@earendil-works\pi-coding-agent\package.json")

$pdfToTextPath = if ($startupConfig.capabilities.courseWorkspace -or $startupConfig.capabilities.studyWorkspace) { Resolve-PdfToTextPath } else { $null }
$requestedHarnessDataDirectory = if ($env:PI_LEARNING_HARNESS_DIR) {
	$env:PI_LEARNING_HARNESS_DIR
} else {
	Join-Path $repositoryRoot ".learning-harness-data"
}
New-Item -ItemType Directory -Force -Path $requestedHarnessDataDirectory | Out-Null
$harnessDataDirectory = (Resolve-Path -LiteralPath $requestedHarnessDataDirectory).Path
$env:PI_LEARNING_HARNESS_DIR = $harnessDataDirectory
$requestedPiAgentDirectory = if ($env:PI_CODING_AGENT_DIR) {
	$env:PI_CODING_AGENT_DIR
} else {
	Join-Path $harnessDataDirectory "pi-agent"
}
New-Item -ItemType Directory -Force -Path $requestedPiAgentDirectory | Out-Null
$env:PI_CODING_AGENT_DIR = (Resolve-Path -LiteralPath $requestedPiAgentDirectory).Path
if ($pdfToTextPath) { $env:PI_PDFTOTEXT_PATH = $pdfToTextPath }
Write-Host "Node.js: $nodeVersionText"
if ($pdfToTextPath) { Write-Host "PDF extractor: $pdfToTextPath" }
Write-Host "Harness data directory: $harnessDataDirectory"
Write-Host "Pi agent directory: $env:PI_CODING_AGENT_DIR"

$launchUrl = $baseUrl
if ($Demo) {
	$demoOutput = & $nodeCommand.Source --experimental-strip-types (Join-Path $repositoryRoot "scripts\seed-learning-harness-demo.mjs") --data-dir $harnessDataDirectory
	if ($LASTEXITCODE -ne 0) {
		throw "Learning Harness demo seed failed with exit code $LASTEXITCODE"
	}
	$demoSeedResult = ($demoOutput | Select-Object -Last 1 | ConvertFrom-Json)
	if (-not $demoSeedResult.sessionId) {
		throw "Learning Harness demo seed did not return a Pi session ID"
	}
	$launchUrl = "$baseUrl/?session=$($demoSeedResult.sessionId)"
	Write-Host "Demo course: $($demoSeedResult.courseVersionId)"
	Write-Host "Demo session: $($demoSeedResult.sessionId)"
}

if ($CheckOnly) {
	Write-Host "Learning Harness startup checks passed."
	return
}

if ($healthyHarnessAlreadyRunning) {
	Write-Host "Reusing the healthy Learning Harness at $baseUrl."
	if (-not $NoOpen) {
		Start-Process $launchUrl
	}
	return
}

Save-StartupSelection
Write-Host "Starting Pi Web at $baseUrl ..."
$browserHelper = $null
if (-not $NoOpen) {
	$browserHelper = Start-Job -ArgumentList $baseUrl, $launchUrl, $startupConfig.fingerprint -ScriptBlock {
		param([string] $healthUrl, [string] $openUrl, [string] $expectedFingerprint)
		while ($true) {
			try {
				$response = Invoke-WebRequest -Uri "$healthUrl/api/bootstrap" -UseBasicParsing -TimeoutSec 3
				if ($response.StatusCode -eq 200 -and ($response.Content | ConvertFrom-Json).ready -eq $true -and ($response.Content | ConvertFrom-Json).startup.fingerprint -eq $expectedFingerprint) {
					Start-Process $openUrl
					return
				}
			} catch {
				# The development server is not ready yet; keep waiting while npm owns it in the foreground.
			}
			Start-Sleep -Seconds 1
		}
	}
}

Push-Location $piWebDirectory
$previousLauncherPid = $env:PI_WEB_LAUNCHER_PID
if (-not $previousLauncherPid) { $env:PI_WEB_LAUNCHER_PID = [string]$PID }
try {
	& $npmCommand.Source run dev
	if ($LASTEXITCODE -ne 0) {
		throw "Pi Web exited with code $LASTEXITCODE."
	}
} finally {
	$env:PI_WEB_LAUNCHER_PID = $previousLauncherPid
	Pop-Location
	if ($browserHelper) {
		if ($browserHelper.State -eq "Running") {
			Stop-Job -Job $browserHelper
		}
		Remove-Job -Job $browserHelper
	}
}
