import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const modulePath = fileURLToPath(new URL("./startup-mode-switch.ps1", import.meta.url)).replaceAll("'", "''");
const launcherPath = fileURLToPath(new URL("../start-learning-harness.ps1", import.meta.url)).replaceAll("'", "''");
const powershell = process.platform === "win32" ? "powershell.exe" : "pwsh";
const shellAvailable = !spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { windowsHide: true }).error;

function runPowerShell(body) {
  const script = `$ErrorActionPreference = 'Stop'\n. '${modulePath}'\n${body}`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout.trim());
}

test("switches a different idle startup selection only after strict Host drain and ownership recheck", { skip: !shellAvailable }, () => {
  const result = runPowerShell(`
$events = [Collections.Generic.List[string]]::new()
$script:checks = 0
Invoke-SafeStartupModeSwitch -GetOwnedHost { $events.Add('owner'); @{ serverPid = 10; parentPid = 11 } } -PrepareHost { $events.Add('drain'); @{ remainingSessionCount = 0 } } -SignalHost { param($id) $events.Add("signal:$id") } -PortOpen { $script:checks++; $script:checks -lt 2 } -Delay { $events.Add('wait') }
@{ events = $events; checks = $script:checks } | ConvertTo-Json -Compress
`);
  assert.deepEqual(result.events, ["owner", "drain", "owner", "signal:11", "wait"]);
  assert.equal(result.checks, 2);
});

test("does not stop a busy Host or one whose owner changes during admission", { skip: !shellAvailable }, () => {
  const result = runPowerShell(`
$script:signals = 0
$script:checks = 0
$busyError = ''
try { Invoke-SafeStartupModeSwitch -GetOwnedHost { @{ serverPid = 10; parentPid = 11 } } -PrepareHost { throw 'HOST_UPGRADE_BUSY' } -SignalHost { $script:signals++ } -PortOpen { $false } -Delay {} } catch { $busyError = $_.Exception.Message }
$changedError = ''
try { Invoke-SafeStartupModeSwitch -GetOwnedHost { $script:checks++; if ($script:checks -eq 1) { @{ serverPid = 10; parentPid = 11 } } else { @{ serverPid = 12; parentPid = 13 } } } -PrepareHost { @{ remainingSessionCount = 0 } } -SignalHost { $script:signals++ } -PortOpen { $false } -Delay {} } catch { $changedError = $_.Exception.Message }
@{ signals = $script:signals; busy = $busyError; changed = $changedError } | ConvertTo-Json -Compress
`);
  assert.equal(result.signals, 0);
  assert.match(result.busy, /HOST_UPGRADE_BUSY/);
  assert.match(result.changed, /ownership changed/i);
});

test("refuses unverified owners and incomplete drain receipts before signalling", { skip: !shellAvailable }, () => {
  const result = runPowerShell(`
$script:drains = 0
$script:signals = 0
$ownerError = ''
try { Invoke-SafeStartupModeSwitch -GetOwnedHost { throw 'foreign listener' } -PrepareHost { $script:drains++; @{ remainingSessionCount = 0 } } -SignalHost { $script:signals++ } -PortOpen { $false } -Delay {} } catch { $ownerError = $_.Exception.Message }
$receiptError = ''
try { Invoke-SafeStartupModeSwitch -GetOwnedHost { @{ serverPid = 10; parentPid = 11 } } -PrepareHost { $script:drains++; @{ remainingSessionCount = 1 } } -SignalHost { $script:signals++ } -PortOpen { $false } -Delay {} } catch { $receiptError = $_.Exception.Message }
@{ drains = $script:drains; signals = $script:signals; owner = $ownerError; receipt = $receiptError } | ConvertTo-Json -Compress
`);
  assert.equal(result.drains, 1);
  assert.equal(result.signals, 0);
  assert.match(result.owner, /foreign listener/);
  assert.match(result.receipt, /all sessions drained/);
});

test("does not launch a replacement if the drained Host still owns the port", { skip: !shellAvailable }, () => {
  const result = runPowerShell(`
$script:signals = 0
$script:waits = 0
$message = ''
try { Invoke-SafeStartupModeSwitch -GetOwnedHost { @{ serverPid = 10; parentPid = 11 } } -PrepareHost { @{ remainingSessionCount = 0 } } -SignalHost { $script:signals++ } -PortOpen { $true } -Delay { $script:waits++ } } catch { $message = $_.Exception.Message }
@{ signals = $script:signals; waits = $script:waits; message = $message } | ConvertTo-Json -Compress
`);
  assert.equal(result.signals, 1);
  assert.equal(result.waits, 40);
  assert.match(result.message, /did not release port/);
});

test("the real launcher asks the Host to drain before signalling its verified supervisor", { skip: !shellAvailable }, () => {
  const result = runPowerShell(`
$tokens = $null; $errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile('${launcherPath}', [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw $errors[0].Message }
$definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Switch-IdleHarnessStartup' }, $true)
. ([scriptblock]::Create($definition.Extent.Text))
$script:events = [Collections.Generic.List[string]]::new()
function Write-Host { }
function Get-OwnedHarnessProcess { $script:events.Add('owner'); @{ serverPid = 10; parentPid = 11 } }
function Invoke-RestMethod { param($Uri, $Method, $ContentType, $Body, $TimeoutSec) $script:events.Add("$Method $Uri $Body"); @{ remainingSessionCount = 0 } }
function fakeNode { $script:events.Add("signal:$($args[-1])"); $global:LASTEXITCODE = 0 }
function Test-LocalPortOpen { $false }
$baseUrl = 'http://127.0.0.1:30141'
$nodeCommand = @{ Source = 'fakeNode' }
Switch-IdleHarnessStartup
@{ events = $script:events } | ConvertTo-Json -Compress
`);
  assert.deepEqual(result.events, [
    "owner",
    'Post http://127.0.0.1:30141/api/agent/prepare-host-upgrade {"confirm":true}',
    "owner",
    "signal:11",
  ]);
});
