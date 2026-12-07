$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# Install or upgrade to the Question History Desktop release for Windows x64.
# Subsequent updates are handled inside OpenCode Desktop via GitHub Releases (igorch-dev/opencode).
$repo = 'igorch-dev/opencode'
$asset = 'opencode-desktop-win-x64.exe'

$release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -Headers @{ 'User-Agent' = 'opencode-question-history-installer' }
$tag = [string]$release.tag_name
if ($tag -notmatch '^v\d+\.\d+\.\d+-question\.\d+$') {
  throw "Unexpected release tag: $tag"
}

$base = "https://github.com/$repo/releases/download/$tag"
$temp = Join-Path ([System.IO.Path]::GetTempPath()) ("opencode-desktop-install-" + [System.Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $temp -Force | Out-Null

try {
  $installerPath = Join-Path $temp $asset
  $sumsText = Invoke-RestMethod -Uri "$base/SHA256SUMS" -Headers @{ 'User-Agent' = 'opencode-question-history-installer' }
  $expectedLine = ($sumsText -split "`r?`n") | Where-Object { $_ -match "\s+\*?$([regex]::Escape($asset))$" } | Select-Object -First 1
  if (-not $expectedLine) {
    throw "SHA256SUMS does not contain $asset for $tag"
  }
  $expectedHash = ($expectedLine -split '\s+')[0].ToLowerInvariant()

  Write-Host "Downloading OpenCode Desktop $tag..."
  Invoke-WebRequest -Uri "$base/$asset" -OutFile $installerPath -UseBasicParsing
  $actualHash = (Get-FileHash -Path $installerPath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne $expectedHash) {
    throw "Checksum mismatch for ${asset}: expected $expectedHash, got $actualHash"
  }

  Write-Host "Running installer for OpenCode Desktop $tag..."
  $proc = Start-Process -FilePath $installerPath -Wait -PassThru
  if ($proc.ExitCode -ne 0) {
    throw "Installer exited with code $($proc.ExitCode)"
  }
  Write-Host "Installed OpenCode Desktop $tag. Future updates arrive automatically via GitHub Releases."
} finally {
  Remove-Item -Path $temp -Recurse -Force -ErrorAction SilentlyContinue
}
