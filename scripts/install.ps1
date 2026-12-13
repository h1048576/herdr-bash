param(
  [string]$LayoutName = "me",
  [string]$HerdrAppHome = (Join-Path $env:USERPROFILE ".config\herdr-app")
)

$ErrorActionPreference = "Stop"

$repoRoot = Split-Path -Parent $PSScriptRoot
$srcModDir = Join-Path $repoRoot "mods\herdr-bash"
$dstModDir = Join-Path $HerdrAppHome "mods\herdr-bash"
$layoutPath = Join-Path $HerdrAppHome "layouts\$LayoutName.json"
$keysPath = Join-Path $HerdrAppHome "keys.json"

if (-not (Test-Path $srcModDir)) {
  throw "Source mod folder not found: $srcModDir"
}

if (-not (Test-Path $HerdrAppHome)) {
  throw "Herdr app home not found: $HerdrAppHome"
}

function Find-NodeById($node, $targetId) {
  if ($null -eq $node) { return $null }
  if ($node.id -eq $targetId) { return $node }
  if ($node.children) {
    foreach ($child in $node.children) {
      $found = Find-NodeById $child $targetId
      if ($null -ne $found) { return $found }
    }
  }
  return $null
}

$backupDir = Join-Path $env:USERPROFILE (".config\herdr-app-backups\herdr-bash-" + (Get-Date -Format "yyyyMMdd-HHmmss"))

# 1. Sync mod files
New-Item -ItemType Directory -Force -Path $dstModDir | Out-Null
Copy-Item -Path (Join-Path $srcModDir "*") -Destination $dstModDir -Recurse -Force
Write-Host "Copied mod to $dstModDir"

# 2. Patch layout JSON (cleanly replaces status block only; no layout reflow)
if (Test-Path $layoutPath) {
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  Copy-Item -Path $layoutPath -Destination (Join-Path $backupDir "$LayoutName.json") -Force
  Write-Host "Backed up $layoutPath to $backupDir"

  $layout = Get-Content -Path $layoutPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $work = Find-NodeById $layout "work"
  if ($null -eq $work -or $null -eq $work.children) {
    throw "Could not find 'work' column in $layoutPath"
  }

  $statusNode = [ordered]@{
    id = "status"
    type = "block"
    content = [ordered]@{
      mod = "herdr-bash"
      props = [ordered]@{
        role = "status"
      }
    }
    size = [ordered]@{
      px = 28
    }
  }

  $newChildren = [System.Collections.ArrayList]@()
  $insertedStatus = $false
  foreach ($child in $work.children) {
    if ($child.id -eq "bash-drawer") {
      continue
    }
    if ($child.id -eq "status") {
      [void]$newChildren.Add($statusNode)
      $insertedStatus = $true
      continue
    }
    [void]$newChildren.Add($child)
  }

  if (-not $insertedStatus) {
    [void]$newChildren.Add($statusNode)
  }

  $work.children = @($newChildren)
  $jsonText = $layout | ConvertTo-Json -Depth 30
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($layoutPath, $jsonText + "`n", $utf8NoBom)
  Write-Host "Updated layout: $layoutPath"
} else {
  Write-Warning "Layout file not found: $layoutPath (skipped layout patch)"
}

# 3. Bind Alt+L in keys.json only if herdr-bash.toggle is not already bound (idempotent, preserves user customization)
if (Test-Path $keysPath) {
  $keys = Get-Content -Path $keysPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($null -eq $keys.global) {
    $keys | Add-Member -MemberType NoteProperty -Name "global" -Value ([PSCustomObject]@{})
  }
  $alreadyBound = $false
  foreach ($prop in $keys.global.PSObject.Properties) {
    if ($prop.Value -eq "herdr-bash.toggle") {
      $alreadyBound = $true
      Write-Host "herdr-bash.toggle already bound to $($prop.Name) in $keysPath (preserved)"
      break
    }
  }
  if (-not $alreadyBound) {
    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
    Copy-Item -Path $keysPath -Destination (Join-Path $backupDir "keys.json") -Force
    Write-Host "Backed up $keysPath to $backupDir"

    if ($null -eq $keys.global.PSObject.Properties["alt-l"]) {
      $keys.global | Add-Member -MemberType NoteProperty -Name "alt-l" -Value "herdr-bash.toggle"
    } else {
      $keys.global."alt-l" = "herdr-bash.toggle"
    }

    $keysJson = $keys | ConvertTo-Json -Depth 10
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($keysPath, $keysJson + "`n", $utf8NoBom)
    Write-Host "Bound alt-l -> herdr-bash.toggle in $keysPath"
  }
} else {
  Write-Warning "keys.json not found: $keysPath (skipped keybinding)"
}

# 4. Validate mod via herdr-app check
$herdrExe = Join-Path $env:LOCALAPPDATA "Programs\herdr-app\herdr-app.exe"
if (-not (Test-Path $herdrExe)) {
  $cmd = Get-Command "herdr-app" -ErrorAction SilentlyContinue
  if ($cmd) { $herdrExe = $cmd.Source }
}

if ($herdrExe -and (Test-Path $herdrExe)) {
  Write-Host "Running herdr-app check..."
  $checkOut = & $herdrExe check $dstModDir 2>&1
  $checkCode = $LASTEXITCODE
  $checkOut | ForEach-Object { Write-Host $_ }
  if ($checkCode -and $checkCode -ne 0) {
    throw "herdr-app check failed with exit code $checkCode"
  }
  Write-Host "herdr-app check passed!"
} else {
  Write-Warning "herdr-app executable not found; skipped check."
}
