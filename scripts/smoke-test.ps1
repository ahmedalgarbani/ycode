# Installs YCode like a user would, starts it, and checks that the agent extension loads.
$ErrorActionPreference = 'Stop'
$out = Join-Path $PWD 'smoke-test'
New-Item -ItemType Directory -Force $out | Out-Null
$app = Join-Path $env:RUNNER_TEMP 'YCode'

$setup = Start-Process -Wait -PassThru 'dist/YCodeSetup-x64.exe' "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /MERGETASKS=!runcode /DIR=`"$app`" /LOG=`"$out\setup.log`""
if ($setup.ExitCode -ne 0) { throw "Setup failed with $($setup.ExitCode)" }

$data = Join-Path $env:RUNNER_TEMP 'data'
Start-Process (Join-Path $app 'YCode.exe') "--user-data-dir=`"$data`" --disable-workspace-trust --skip-release-notes `"$PWD\scripts`""
Start-Sleep 45

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$area = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$image = New-Object System.Drawing.Bitmap $area.Width, $area.Height
[System.Drawing.Graphics]::FromImage($image).CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size)
$image.Save("$out\screen.png")
Copy-Item -Recurse "$data\logs" $out

if (-not (Get-Process YCode -ErrorAction SilentlyContinue)) { throw 'YCode is not running.' }
if (-not (Get-ChildItem -Recurse $data\logs -Filter 'exthost.log' | Select-String 'ycode.ycode-agents')) { throw 'The agent extension did not load.' }
Get-Process YCode | Stop-Process -Force
