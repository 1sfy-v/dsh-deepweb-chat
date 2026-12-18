param(
  [string]$Python = "python"
)
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$target = Join-Path $root ".pydeps"
New-Item -ItemType Directory -Force -Path $target | Out-Null
& $Python -m pip install --disable-pip-version-check --no-warn-script-location --target $target pillow "winsdk==1.0.0b10"
Write-Output "OCR runtime dependencies installed to: $target"
