Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = if ($env:CA_REPO_ROOT) {
  $env:CA_REPO_ROOT
} else {
  (Resolve-Path (Join-Path $PSScriptRoot "..\..\..")).Path
}

$targetDir = if ($env:CA_SHORTCUT_DIR) {
  $env:CA_SHORTCUT_DIR
} else {
  [Environment]::GetFolderPath("Desktop")
}

$iconPath = if ($env:CA_ICON_PATH) {
  $env:CA_ICON_PATH
} else {
  Join-Path $repoRoot "arsenal\assets\icons\career-arsenal.ico"
}

if (-not (Test-Path -LiteralPath $targetDir)) {
  New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
}

$launcherCmd = Join-Path $repoRoot "arsenal\desktop\windows\Career Arsenal.cmd"
$shortcutPath = Join-Path $targetDir "Career Arsenal.lnk"

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = $launcherCmd
$shortcut.Arguments = "open"
$shortcut.WorkingDirectory = $repoRoot
$shortcut.Description = "Career Arsenal local-first job search command center"
$shortcut.WindowStyle = 7
if (Test-Path -LiteralPath $iconPath) {
  $shortcut.IconLocation = "$iconPath,0"
}
$shortcut.Save()
