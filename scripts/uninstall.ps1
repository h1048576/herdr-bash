param(
  [string]$LayoutName = "me",
  [string]$HerdrAppHome = (Join-Path $env:USERPROFILE ".config\herdr-app")
)

$ErrorActionPreference = "Stop"

$dstModDir = Join-Path $HerdrAppHome "mods\herdr-bash"
$layoutPath = Join-Path $HerdrAppHome "layouts\$LayoutName.json"
$keysPath = Join-Path $HerdrAppHome "keys.json"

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

$backupDir = Join-Path $env:USERPROFILE (".config\herdr-app-backups\herdr-bash-uninstall-" + (Get-Date -Format "yyyyMMdd-HHmmss"))

# 1. Restore layout JSON
if (Test-Path $layoutPath) {
  New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
  Copy-Item -Path $layoutPath -Destination (Join-Path $backupDir "$LayoutName.json") -Force

  $layout = Get-Content -Path $layoutPath -Raw -Encoding UTF8 | ConvertFrom-Json
  $work = Find-NodeById $layout "work"
  if ($null -ne $work -and $null -ne $work.children) {
    $newChildren = [System.Collections.ArrayList]@()
    foreach ($child in $work.children) {
      if ($child.id -eq "bash-drawer") {
        continue
      }
      if ($child.id -eq "status" -and $child.content.mod -eq "herdr-bash") {
        $child.content = [ordered]@{ mod = "workspace-status" }
      }
      [void]$newChildren.Add($child)
    }
    $work.children = @($newChildren)
    $jsonText = $layout | ConvertTo-Json -Depth 30
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($layoutPath, $jsonText + "`n", $utf8NoBom)
    Write-Host "Restored layout: $layoutPath"
  }
}

# 2. Remove any binding pointing to herdr-bash.toggle
if (Test-Path $keysPath) {
  $keys = Get-Content -Path $keysPath -Raw -Encoding UTF8 | ConvertFrom-Json
  if ($null -ne $keys.global) {
    $toRemove = @($keys.global.PSObject.Properties | Where-Object { $_.Value -eq "herdr-bash.toggle" } | Select-Object -ExpandProperty Name)
    if ($toRemove.Count -gt 0) {
      New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
      Copy-Item -Path $keysPath -Destination (Join-Path $backupDir "keys.json") -Force
      foreach ($k in $toRemove) {
        $keys.global.PSObject.Properties.Remove($k)
      }
      $keysJson = $keys | ConvertTo-Json -Depth 10
      $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
      [System.IO.File]::WriteAllText($keysPath, $keysJson + "`n", $utf8NoBom)
      Write-Host "Removed herdr-bash.toggle binding(s) ($($toRemove -join ', ')) from $keysPath"
    }
  }
}

# 3. Remove mod folder
if (Test-Path $dstModDir) {
  Remove-Item -Path $dstModDir -Recurse -Force
  Write-Host "Removed mod folder: $dstModDir"
}
