[Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSReviewUnusedParameter', '', Justification = 'Script parameters are read inside Invoke-CareerArsenalInstaller.')]
[CmdletBinding()]
param(
    [string]$Version = "",
    [string]$Ref = "",
    [string]$FromDir = "",
    [string]$InstallDir = "",
    [string]$DataDir = "",
    [string]$ShortcutPath = "",
    [switch]$Demo,
    [switch]$Uninstall,
    [switch]$Purge,
    [switch]$Yes,
    [switch]$NoPath,
    [switch]$NoShortcut,
    [switch]$Help
)

# Career Arsenal installer for Windows PowerShell (5.1 and 7+).
# Installs per-user without administrator privileges, keeps app code separate
# from user data, checks Node.js prerequisites before downloading, and verifies
# installation ownership before modifying or removing directories.

$script:RepoSlug = "SH0T250/career-arsenal-app"
$script:ApiBase = "https://api.github.com/repos/$($script:RepoSlug)"
$script:ArchiveBase = "https://github.com/$($script:RepoSlug)/archive/refs/heads"

function Write-Info {
    param([string]$Message)
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Write-Ok {
    param([string]$Message)
    Write-Host "[ok] $Message" -ForegroundColor Green
}

function Write-WarnLine {
    param([string]$Message)
    Write-Host "[warn] $Message" -ForegroundColor Yellow
}

function Write-FailLine {
    param([string]$Message)
    Write-Host "[error] $Message" -ForegroundColor Red
}

function Show-Usage {
    @"
Career Arsenal Installer (Windows PowerShell)

Usage:
  install.ps1 [options]

Options:
  -Version <tag>        Install a specific release tag (for example, v0.2.0)
  -Ref <branch>         Install from an unpinned git branch (for example, main)
  -FromDir <path>       Install from a local Career Arsenal checkout directory
  -InstallDir <path>    App install directory (default: %LOCALAPPDATA%\CareerArsenal)
  -DataDir <path>       User data directory (default: %USERPROFILE%\CareerArsenal)
  -ShortcutPath <path>  Start Menu shortcut path (default: user Start Menu Programs)
  -Demo                 Launch Demo Mode after installing
  -Uninstall            Remove Career Arsenal app code, PATH entry, and shortcut (keeps user data)
  -Purge                With -Uninstall, also permanently delete the user data directory
  -Yes                  Skip the interactive confirmation prompt for -Purge
  -NoPath               Do not modify the user PATH environment variable
  -NoShortcut           Do not create or remove the Start Menu shortcut
  -Help                 Show this help text

Examples:
  irm https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1 | iex
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1))) -Demo
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.ps1))) -Uninstall
"@ | Write-Host
}

function Write-Utf8NoBom {
    param(
        [string]$Path,
        [string]$Content
    )
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Resolve-NormalizedPath {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        return ""
    }
    $trimmed = $PathValue.Trim()
    if ($trimmed -eq "~") {
        $trimmed = $HOME
    } elseif ($trimmed.StartsWith("~/") -or $trimmed.StartsWith("~\")) {
        $trimmed = Join-Path $HOME $trimmed.Substring(2)
    }
    $expanded = [Environment]::ExpandEnvironmentVariables($trimmed)
    if (-not [System.IO.Path]::IsPathRooted($expanded)) {
        $cwd = (Get-Location -PSProvider FileSystem).ProviderPath
        $expanded = Join-Path $cwd $expanded
    }
    $full = [System.IO.Path]::GetFullPath($expanded)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) {
        $full = $full.TrimEnd("\", "/")
    }
    return $full
}

function Resolve-PhysicalPath {
    param([string]$PathValue)
    $full = Resolve-NormalizedPath $PathValue
    if ([string]::IsNullOrWhiteSpace($full)) { return "" }
    $tail = New-Object System.Collections.Generic.List[string]
    $cur = $full
    while (-not (Test-Path -LiteralPath $cur)) {
        $parent = [System.IO.Path]::GetDirectoryName($cur)
        if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $cur) { break }
        $tail.Insert(0, [System.IO.Path]::GetFileName($cur))
        $cur = $parent
    }
    # Resolve reparse points (junctions and symlinks) on every existing ancestor.
    for ($depth = 0; $depth -lt 40; $depth++) {
        $root = [System.IO.Path]::GetPathRoot($cur)
        $rel = $cur.Substring($root.Length)
        $segments = @($rel -split "[\\/]" | Where-Object { $_ -ne "" })
        $walk = $root
        $changed = $false
        foreach ($seg in $segments) {
            $walk = Join-Path $walk $seg
            if (-not (Test-Path -LiteralPath $walk)) { break }
            $item = Get-Item -LiteralPath $walk -Force -ErrorAction SilentlyContinue
            if ($null -ne $item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
                $target = $null
                if ($item.PSObject.Properties["Target"]) { $target = $item.Target }
                if ($target -is [System.Array]) { $target = $target[0] }
                if (-not [string]::IsNullOrWhiteSpace([string]$target)) {
                    $t = [string]$target
                    if ($t.StartsWith("\??\")) { $t = $t.Substring(4) }
                    if (-not [System.IO.Path]::IsPathRooted($t)) {
                        $t = Join-Path ([System.IO.Path]::GetDirectoryName($walk)) $t
                    }
                    $rest = $cur.Substring($walk.Length).TrimStart("\", "/")
                    if ([string]::IsNullOrEmpty($rest)) { $cur = $t } else { $cur = Join-Path $t $rest }
                    $cur = Resolve-NormalizedPath $cur
                    $changed = $true
                    break
                }
            }
        }
        if (-not $changed) { break }
    }
    foreach ($seg in $tail) {
        $cur = Join-Path $cur $seg
    }
    # Resolve SUBST drive aliases by asking Windows for the final path of the deepest existing ancestor.
    try {
        $probe = $cur
        $probeTail = New-Object System.Collections.Generic.List[string]
        while (-not (Test-Path -LiteralPath $probe)) {
            $parent = [System.IO.Path]::GetDirectoryName($probe)
            if ([string]::IsNullOrWhiteSpace($parent) -or $parent -eq $probe) { break }
            $probeTail.Insert(0, [System.IO.Path]::GetFileName($probe))
            $probe = $parent
        }
        if (Test-Path -LiteralPath $probe) {
            $final = Resolve-FinalPathFromHandle $probe
            if (-not [string]::IsNullOrWhiteSpace($final)) {
                foreach ($seg in $probeTail) { $final = Join-Path $final $seg }
                $cur = $final
            }
        }
    } catch {
        Write-Verbose "Final path resolution skipped: $_"
    }
    return (Resolve-NormalizedPath $cur)
}

function Resolve-FinalPathFromHandle {
    param([string]$ExistingPath)
    if (-not ("CareerArsenal.PathMethods" -as [type])) {
        Add-Type -Namespace CareerArsenal -Name PathMethods -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern Microsoft.Win32.SafeHandles.SafeFileHandle CreateFile(
    string lpFileName, uint dwDesiredAccess, uint dwShareMode, System.IntPtr lpSecurityAttributes,
    uint dwCreationDisposition, uint dwFlagsAndAttributes, System.IntPtr hTemplateFile);

[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern uint GetFinalPathNameByHandle(
    Microsoft.Win32.SafeHandles.SafeFileHandle hFile, System.Text.StringBuilder lpszFilePath,
    uint cchFilePath, uint dwFlags);
'@
    }
    # FILE_FLAG_BACKUP_SEMANTICS lets CreateFile open directories. Access 0 avoids needing read rights.
    $handle = [CareerArsenal.PathMethods]::CreateFile($ExistingPath, 0, 7, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
    if ($handle.IsInvalid) { return $null }
    try {
        $sb = New-Object System.Text.StringBuilder 4096
        $len = [CareerArsenal.PathMethods]::GetFinalPathNameByHandle($handle, $sb, 4096, 0)
        if ($len -eq 0 -or $len -ge 4096) { return $null }
        $final = $sb.ToString()
        if ($final.StartsWith("\\?\UNC\")) { return "\\" + $final.Substring(8) }
        if ($final.StartsWith("\\?\")) { return $final.Substring(4) }
        return $final
    } finally {
        $handle.Dispose()
    }
}

function Test-ReparsePoint {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return $false }
    if (-not (Test-Path -LiteralPath $PathValue)) { return $false }
    $item = Get-Item -LiteralPath $PathValue -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { return $false }
    return [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
}

function Assert-NotReparsePoint {
    param(
        [string]$PathValue,
        [string]$Label
    )
    if (Test-ReparsePoint $PathValue) {
        throw "Refusing to use $Label $($PathValue): it is a junction or symbolic link. Pass the real directory instead."
    }
}

function Test-TreeHasReparsePoint {
    param([string]$RootDir)
    if (-not (Test-Path -LiteralPath $RootDir -PathType Container)) { return $false }
    $stack = New-Object System.Collections.Stack
    $stack.Push($RootDir)
    while ($stack.Count -gt 0) {
        $dir = [string]$stack.Pop()
        foreach ($item in @(Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue)) {
            if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $true }
            if ($item.PSIsContainer) { $stack.Push($item.FullName) }
        }
    }
    return $false
}

function Remove-OwnedTree {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '')]
    param([string]$TargetPath)
    if (-not (Test-Path -LiteralPath $TargetPath)) { return }
    Assert-NotReparsePoint -PathValue $TargetPath -Label "directory"
    if (Test-TreeHasReparsePoint $TargetPath) {
        throw "Refusing to delete $($TargetPath): it contains a junction or symbolic link. Remove that link manually, then retry."
    }
    Remove-Item -LiteralPath $TargetPath -Recurse -Force
}

function Enter-InstallLock {
    param([string]$InstallRoot)
    $lockPath = "$InstallRoot.install-lock"
    $parent = [System.IO.Path]::GetDirectoryName($lockPath)
    if (-not [string]::IsNullOrWhiteSpace($parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    try {
        New-Item -ItemType Directory -Path $lockPath -ErrorAction Stop | Out-Null
    } catch {
        $ownerFile = Join-Path $lockPath "pid"
        $stale = $false
        if (Test-Path -LiteralPath $ownerFile) {
            $owner = (Get-Content -LiteralPath $ownerFile -Raw -ErrorAction SilentlyContinue)
            if ($null -ne $owner) { $owner = $owner.Trim() }
            $ownerPid = 0
            if ([int]::TryParse([string]$owner, [ref]$ownerPid)) {
                $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
                if ($null -eq $proc) { $stale = $true }
            }
        }
        if ($stale) {
            throw "A stale install lock from an interrupted run exists for $InstallRoot (lock: $lockPath). Make sure no installer is running, delete that lock folder, and retry."
        }
        throw "Another Career Arsenal install or uninstall is running for $InstallRoot (lock: $lockPath). If none is running, delete that lock folder and retry."
    }
    Set-Content -LiteralPath (Join-Path $lockPath "pid") -Value ([string]$PID) -Encoding ASCII
    return $lockPath
}

function Exit-InstallLock {
    param([string]$LockPath)
    if (-not [string]::IsNullOrWhiteSpace($LockPath) -and (Test-Path -LiteralPath $LockPath)) {
        Remove-Item -LiteralPath $LockPath -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-SameOrNestedPath {
    param(
        [string]$PathA,
        [string]$PathB
    )
    $a = (Resolve-PhysicalPath $PathA).ToLowerInvariant()
    $b = (Resolve-PhysicalPath $PathB).ToLowerInvariant()
    if ($a -eq $b) { return $true }
    $sep = [System.IO.Path]::DirectorySeparatorChar
    $aPrefix = if ($a.EndsWith($sep)) { $a } else { $a + $sep }
    $bPrefix = if ($b.EndsWith($sep)) { $b } else { $b + $sep }
    if ($a.StartsWith($bPrefix) -or $b.StartsWith($aPrefix)) { return $true }
    return $false
}

function Test-UnsafeDeleteTarget {
    param([string]$TargetPath)
    if ([string]::IsNullOrWhiteSpace($TargetPath)) { return $true }
    $norm = (Resolve-NormalizedPath $TargetPath).ToLowerInvariant()
    $root = ([System.IO.Path]::GetPathRoot($norm)).ToLowerInvariant()
    if ($norm -eq $root) { return $true }

    $protected = @(
        $HOME,
        $env:USERPROFILE,
        $env:LOCALAPPDATA,
        $env:APPDATA,
        $env:ProgramFiles,
        $env:SystemRoot,
        $env:TEMP
    )
    foreach ($entry in $protected) {
        if (-not [string]::IsNullOrWhiteSpace($entry)) {
            $pNorm = (Resolve-NormalizedPath $entry).ToLowerInvariant()
            if ($norm -eq $pNorm) { return $true }
        }
    }
    # Never allow deleting an ancestor of HOME (for example C:\Users).
    if (-not [string]::IsNullOrWhiteSpace($HOME)) {
        $homeNorm = (Resolve-NormalizedPath $HOME).ToLowerInvariant()
        $sep = [System.IO.Path]::DirectorySeparatorChar
        if ($homeNorm.StartsWith($norm + $sep)) { return $true }
    }
    return $false
}

function Read-InstallMeta {
    param([string]$InstallRoot)
    $metaPath = Join-Path $InstallRoot "install-meta.json"
    if (-not (Test-Path -LiteralPath $metaPath)) { return $null }
    try {
        $raw = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8
        if ($null -eq $raw) { return $null }
        $raw = $raw.TrimStart([char]0xFEFF)
        $obj = $raw | ConvertFrom-Json
        if ($null -ne $obj -and $obj.PSObject.Properties["app"] -and $obj.app -eq "career-arsenal") {
            return $obj
        }
    } catch {
        return $null
    }
    return $null
}

function Show-NodeHelp {
    Write-Host ""
    Write-Host "Install a supported Node.js version, then re-run this installer:" -ForegroundColor Yellow
    Write-Host "  winget:   winget install OpenJS.NodeJS.LTS"
    Write-Host "  Website:  https://nodejs.org/"
    Write-Host "After installing Node.js, open a new PowerShell window and run this installer again."
}

function Resolve-NodeTool {
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd) {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    }
    $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if ($null -eq $npmCmd) {
        $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    }
    if ($null -eq $nodeCmd -or $null -eq $npmCmd) {
        Write-WarnLine "Node.js 22.18+ (22.x) or 24+ is required, but node/npm was not found on PATH."
        Show-NodeHelp
        return $null
    }

    $rawVersion = (& $nodeCmd.Source -v 2>$null)
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($rawVersion)) {
        Write-WarnLine "Could not read Node.js version."
        Show-NodeHelp
        return $null
    }

    $trimmed = $rawVersion.Trim()
    if ($trimmed -notmatch "^v(\d+)\.(\d+)\.(\d+)") {
        Write-WarnLine "Could not parse Node.js version: $trimmed"
        Show-NodeHelp
        return $null
    }

    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if (($major -eq 22 -and $minor -ge 18) -or ($major -ge 24)) {
        Write-Ok "Node.js $trimmed meets requirement (>=22.18.0 <23 || >=24)."
        return [pscustomobject]@{
            NodeExe = $nodeCmd.Source
            NpmCmd  = $npmCmd.Source
        }
    }

    Write-WarnLine "Node.js $trimmed is not supported. Career Arsenal requires Node.js 22.18+ (22.x) or 24+ (Node 23 is not supported)."
    Show-NodeHelp
    return $null
}

function Get-GitHubHeader {
    param([bool]$IncludeAuth = $false)
    $headers = @{
        "Accept"     = "application/vnd.github+json"
        "User-Agent" = "career-arsenal-installer"
    }
    if ($IncludeAuth -and -not [string]::IsNullOrWhiteSpace($env:GITHUB_TOKEN)) {
        $headers["Authorization"] = "Bearer $($env:GITHUB_TOKEN)"
    }
    return $headers
}

function Test-ArchiveChecksum {
    param(
        [string]$ArchivePath,
        [string]$ChecksumUrl,
        [string]$ChecksumName,
        [string]$TagLabel,
        [string]$WorkDir
    )

    if ([string]::IsNullOrWhiteSpace($ChecksumUrl)) {
        Write-Info "Note: Release $TagLabel does not publish a SHA-256 checksum asset. Archive was downloaded over HTTPS from GitHub for tag $TagLabel."
        return
    }

    $sumPath = Join-Path $WorkDir "checksums.txt"
    Write-Info "Downloading checksum asset ($ChecksumName)..."
    Invoke-WebRequest -Uri $ChecksumUrl -Headers (Get-GitHubHeader -IncludeAuth $false) -OutFile $sumPath -UseBasicParsing

    $actualHash = (Get-FileHash -LiteralPath $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $archiveName = [System.IO.Path]::GetFileName($ArchivePath)
    $lines = @(Get-Content -LiteralPath $sumPath -ErrorAction Stop | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($lines.Count -eq 0) {
        throw "Release $TagLabel published checksum asset $ChecksumName, but it was empty. Aborting."
    }

    $entries = @()
    foreach ($line in $lines) {
        $t = $line.Trim()
        if ($t -notmatch "^([a-fA-F0-9]{64})\s+\*?(.+)$") {
            throw "Release $TagLabel published checksum asset $ChecksumName, but it could not be parsed. Aborting."
        }
        $entries += [pscustomobject]@{
            Hash = $Matches[1].ToLowerInvariant()
            File = $Matches[2].Trim()
        }
    }

    $checksumHits = @($entries | Where-Object { $_.File -eq $archiveName -or $_.File.EndsWith("/$archiveName") })
    if ($checksumHits.Count -eq 0) {
        throw "Release $TagLabel published checksum asset $ChecksumName, but it did not list $archiveName. Aborting."
    }
    if ($checksumHits.Count -gt 1) {
        throw "Release $TagLabel checksum asset $ChecksumName contains duplicate entries for $archiveName. Aborting."
    }

    if ($checksumHits[0].Hash -ne $actualHash) {
        throw "SHA-256 checksum mismatch for $TagLabel. Expected $($checksumHits[0].Hash), got $actualHash."
    }

    Write-Ok "Verified SHA-256 checksum ($($actualHash.Substring(0, 12))...)."
}

function Test-RuntimeLayout {
    param([string]$RootDir)
    $required = @(
        "package.json",
        "package-lock.json",
        "arsenal\scripts\serve.ts",
        "arsenal\scripts\launch.ts",
        "arsenal\scripts\demo.ts",
        "engine"
    )
    foreach ($rel in $required) {
        if (-not (Test-Path -LiteralPath (Join-Path $RootDir $rel))) {
            throw "Source is missing required runtime file '$rel'. This release may predate installer support (v0.2.0 or newer is required)."
        }
    }
}

function Test-PersonalSourcePath {
    param([string]$RelativePath)
    $rel = $RelativePath.Replace("\", "/").ToLowerInvariant()
    $leaf = [System.IO.Path]::GetFileName($rel)
    if ($leaf -eq ".career-ops-data" -or $leaf -eq ".env" -or $leaf.StartsWith(".env.")) { return $true }
    # Any other secrets file ending in .env (never .env.example, which is a template).
    if ($leaf.EndsWith(".env")) { return $true }
    if ($leaf -eq "applications.md" -or $leaf -eq ".pii-token-map.json" -or $leaf -eq ".mcp.json") { return $true }
    $parts = @($rel -split "/")
    if ($parts -contains ".git" -or $parts -contains "node_modules" -or $parts -contains ".arsenal" -or $parts -contains "graft") { return $true }
    $personal = @(
        "engine/cv.md",
        "engine/article-digest.md",
        "engine/portals.yml",
        "engine/voice-dna.md",
        "engine/config/profile.yml",
        "engine/config/cv-facts.json",
        "engine/config/benchmarks.yml",
        "engine/config/privacy.yml",
        "engine/config/local-paths.txt",
        "engine/config/system-overlay.txt",
        "engine/config/plugins.yml",
        "engine/modes/_profile.md"
    )
    if ($personal -contains $rel) { return $true }
    foreach ($dir in @("engine/data/", "engine/reports/", "engine/output/", "engine/jds/", "engine/documents/", "engine/interview-prep/", "engine/writing-samples/", "engine/local/")) {
        if ($rel.StartsWith($dir)) {
            # Keep tracked placeholder files so the runtime layout stays complete.
            if ($leaf -eq ".gitkeep" -or $leaf -eq "readme.md") { return $false }
            return $true
        }
    }
    return $false
}

function Copy-LocalCheckout {
    param(
        [string]$SourceDir,
        [string]$DestDir
    )
    Test-RuntimeLayout $SourceDir
    New-Item -ItemType Directory -Path $DestDir -Force | Out-Null

    # Copy only runtime allowlisted entries so local .env or personal data in a checkout are never copied.
    $allowFiles = @("package.json", "package-lock.json", "LICENSE", "NOTICE", "README.md", "SECURITY.md", "CHANGELOG.md")
    $allowDirs = @("arsenal", "engine", "demo")

    $files = New-Object System.Collections.Generic.List[string]
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    if ($null -eq $git) { $git = Get-Command git -ErrorAction SilentlyContinue }
    $usedGit = $false
    $isGitCheckout = Test-Path -LiteralPath (Join-Path $SourceDir ".git")
    if ($isGitCheckout -and $null -eq $git) {
        throw "$SourceDir is a git checkout, but git was not found. Install Git for Windows and retry, or install from a release."
    }
    if ($null -ne $git) {
        $inside = ""
        try {
            $inside = (& $git.Source -C $SourceDir rev-parse --is-inside-work-tree 2>$null | Out-String).Trim()
        } catch {
            $inside = ""
        }
        if ($isGitCheckout -and -not ($LASTEXITCODE -eq 0 -and $inside -eq "true")) {
            $global:LASTEXITCODE = 0
            throw "Could not list tracked files in git checkout $SourceDir. Fix git and retry, or install from a release."
        }
        if ($LASTEXITCODE -eq 0 -and $inside -eq "true") {
            # A developer checkout can hold personal files (cv.md, config/profile.yml, reports).
            # Copy only files tracked by git, limited to the runtime allowlist.
            $listed = @(& $git.Source -C $SourceDir -c core.quotepath=false ls-files -- @allowFiles @allowDirs 2>$null)
            if ($LASTEXITCODE -eq 0) {
                foreach ($f in $listed) {
                    if (-not [string]::IsNullOrWhiteSpace($f)) { $files.Add($f.Trim()) }
                }
                $usedGit = $true
            }
        }
        $global:LASTEXITCODE = 0
    }
    if ($isGitCheckout -and -not $usedGit) {
        throw "Could not list tracked files in git checkout $SourceDir. Fix git and retry, or install from a release."
    }
    if (-not $usedGit) {
        foreach ($f in $allowFiles) {
            if (Test-Path -LiteralPath (Join-Path $SourceDir $f) -PathType Leaf) { $files.Add($f) }
        }
        foreach ($d in $allowDirs) {
            $srcSub = Join-Path $SourceDir $d
            if (-not (Test-Path -LiteralPath $srcSub -PathType Container)) { continue }
            if (Test-ReparsePoint $srcSub) {
                throw "Refusing to install: '$d' is a junction or symbolic link in $SourceDir."
            }
            $prefixLen = (Resolve-NormalizedPath $SourceDir).Length + 1
            foreach ($item in @(Get-ChildItem -LiteralPath $srcSub -Recurse -File -Force -ErrorAction SilentlyContinue)) {
                if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
                $files.Add($item.FullName.Substring($prefixLen))
            }
        }
    }

    $copied = 0
    foreach ($rel in $files) {
        $relNorm = $rel.Replace("/", "\")
        if (Test-PersonalSourcePath $relNorm) { continue }
        $srcFile = Join-Path $SourceDir $relNorm
        if (-not (Test-Path -LiteralPath $srcFile -PathType Leaf)) { continue }
        if (Test-ReparsePoint $srcFile) { continue }
        $dstFile = Join-Path $DestDir $relNorm
        $dstParent = [System.IO.Path]::GetDirectoryName($dstFile)
        if (-not (Test-Path -LiteralPath $dstParent)) {
            New-Item -ItemType Directory -Path $dstParent -Force | Out-Null
        }
        Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force
        $copied++
    }
    if ($copied -eq 0) {
        throw "No Career Arsenal files found in $SourceDir."
    }
    $engineDest = Join-Path $DestDir "engine"
    if ((Test-ReparsePoint $engineDest) -or -not (Test-Path -LiteralPath $engineDest -PathType Container)) {
        throw "Staged source has no regular engine directory."
    }
}

function Assert-AppHasNoUserDatabase {
    param([string]$AppDir)
    if (-not (Test-Path -LiteralPath $AppDir -PathType Container)) { return }
    $hit = Get-ChildItem -LiteralPath $AppDir -Recurse -Force -File -Filter "arsenal.db" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $hit) {
        throw "Refusing to replace or remove $AppDir because it contains Career Arsenal data ($($hit.FullName)). This can happen when CAREER_OPS_ROOT or CAREER_OPS_DATA_DIR pointed inside the app folder. Move that data out, then retry."
    }
}

function Stop-ServersFromApp {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '')]
    param([string]$AppDir)
    $serve = Join-Path $AppDir "arsenal\scripts\serve.ts"
    $procs = @()
    try {
        # Match the script only as a whole argument (quoted or separated by spaces).
        $pattern = '(^|[\s"])' + [regex]::Escape($serve) + '($|[\s"])'
        $procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'node.exe'" -ErrorAction Stop | Where-Object { $_.CommandLine -and [regex]::IsMatch($_.CommandLine, $pattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase) })
    } catch {
        Write-Verbose "Process scan skipped: $_"
        return
    }
    if ($procs.Count -eq 0) { return }
    foreach ($proc in $procs) {
        try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop } catch { Write-Verbose "Stop $($proc.ProcessId) failed: $_" }
    }
    $deadline = (Get-Date).AddSeconds(5)
    foreach ($proc in $procs) {
        while ((Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) {
            Start-Sleep -Milliseconds 100
        }
        if (Get-Process -Id $proc.ProcessId -ErrorAction SilentlyContinue) {
            throw "A Career Arsenal server started from $AppDir is still running. Stop it and retry."
        }
    }
}

function Stop-ManagedServer {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '')]
    param(
        [string]$AppDir,
        [string]$UserDataDir,
        [string]$NodeExe
    )
    $launchScript = Join-Path $AppDir "arsenal\scripts\launch.ts"
    if (-not (Test-Path -LiteralPath $launchScript) -or [string]::IsNullOrWhiteSpace($NodeExe)) {
        return
    }

    $ports = @()
    $stateDir = Join-Path $UserDataDir ".arsenal"
    if (Test-Path -LiteralPath $stateDir) {
        Get-ChildItem -LiteralPath $stateDir -Filter "launcher-state-*.json" -File -ErrorAction SilentlyContinue | ForEach-Object {
            if ($_.Name -match "^launcher-state-(\d+)\.json$") {
                $ports += $Matches[1]
            }
        }
    }
    if ($ports.Count -eq 0) {
        $ports = @("7777")
    }

    $prevRoot = $env:CAREER_OPS_ROOT
    try {
        $env:CAREER_OPS_ROOT = $UserDataDir
        foreach ($p in $ports) {
            try {
                & $NodeExe $launchScript "stop" "--port" $p *> $null
            } catch {
                Write-Verbose "Stop on port $p ignored: $_"
            }
        }
    } finally {
        if ($null -eq $prevRoot) {
            Remove-Item Env:CAREER_OPS_ROOT -ErrorAction SilentlyContinue
        } else {
            $env:CAREER_OPS_ROOT = $prevRoot
        }
    }
}

function Write-LauncherShim {
    param(
        [string]$InstallRoot,
        [string]$NodeExe
    )
    $binDir = Join-Path $InstallRoot "bin"
    New-Item -ItemType Directory -Path $binDir -Force | Out-Null

    # UTF-8 Node dispatcher handles Unicode paths and forwards unlimited arguments cleanly.
    $mjsPath = Join-Path $binDir "career-arsenal.mjs"
    $mjsContent = @'
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const binDir = dirname(fileURLToPath(import.meta.url));
const installDir = resolve(binDir, "..");
const appDir = join(installDir, "app");
const metaPath = join(installDir, "install-meta.json");

function readMeta() {
  if (!existsSync(metaPath)) return {};
  try {
    const raw = readFileSync(metaPath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

if (!existsSync(join(appDir, "arsenal", "scripts", "launch.ts"))) {
  console.error("Career Arsenal app files not found. Re-run the installer.");
  process.exit(1);
}

const meta = readMeta();
const args = process.argv.slice(2);
const cmd = args.length > 0 ? args[0] : "open";
const rest = args.length > 0 ? args.slice(1) : [];

function overrideInsideInstall(value) {
  // Relative overrides resolve from the engine folder, inside the app.
  // Upgrades and uninstall replace the app folder, so refuse such overrides.
  const real = (p) => {
    let cur = resolve(p);
    const tail = [];
    for (;;) {
      try {
        cur = realpathSync.native(cur);
        break;
      } catch {}
      const parent = dirname(cur);
      if (parent === cur) break;
      tail.unshift(basename(cur));
      cur = parent;
    }
    return join(cur, ...tail);
  };
  const root = real(installDir);
  const target = real(resolve(root, "app", "engine", value));
  const rel = relative(root, target);
  const outside = rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel);
  return !outside;
}

function buildEnv() {
  const env = { ...process.env };
  const override = (env.CAREER_OPS_ROOT || "").trim() || (env.CAREER_OPS_DATA_DIR || "").trim();
  if (override && overrideInsideInstall(override)) {
    console.error("Career Arsenal refused a data folder override inside the app install folder " + installDir + ". Unset CAREER_OPS_ROOT and CAREER_OPS_DATA_DIR, or point them outside that folder.");
    process.exit(1);
  }
  if (!env.CAREER_OPS_ROOT && !env.CAREER_OPS_DATA_DIR && typeof meta.dataDir === "string" && meta.dataDir) {
    mkdirSync(meta.dataDir, { recursive: true });
    env.CAREER_OPS_ROOT = meta.dataDir;
  }
  return env;
}

if (cmd === "version" || cmd === "--version" || cmd === "-v") {
  let ver = typeof meta.version === "string" ? meta.version : "";
  if (!ver) {
    const pkg = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
    ver = pkg.version || "unknown";
  }
  console.log("Career Arsenal " + ver);
  process.exit(0);
}

if (cmd === "help" || cmd === "--help" || cmd === "-h") {
  console.log([
    "Career Arsenal CLI",
    "",
    "Usage:",
    "  career-arsenal [command] [options]",
    "",
    "Commands:",
    "  open      Start the War Room on 127.0.0.1 and open your browser (default)",
    "  start     Start the War Room server in the background",
    "  stop      Stop the managed War Room server",
    "  status    Check whether the War Room server is running",
    "  toggle    Start if stopped, or stop if running",
    "  serve     Run the War Room server in the foreground",
    "  demo      Launch Demo Mode with fictional sample data",
    "  shortcut  Create a desktop application shortcut",
    "  version   Print the installed version",
    "  help      Show this help text",
  ].join("\n"));
  process.exit(0);
}

let scriptArgs;
let env = process.env;
if (["open", "start", "stop", "status", "toggle", "shortcut"].includes(cmd)) {
  scriptArgs = [join(appDir, "arsenal", "scripts", "launch.ts"), cmd, ...rest];
  env = buildEnv();
} else if (cmd === "serve") {
  scriptArgs = [join(appDir, "arsenal", "scripts", "serve.ts"), ...rest];
  env = buildEnv();
} else if (cmd === "demo") {
  scriptArgs = [join(appDir, "arsenal", "scripts", "demo.ts"), ...rest];
} else {
  console.error("Unknown command: " + cmd + '. Run "career-arsenal help" for usage.');
  process.exit(2);
}

const child = spawnSync(process.execPath, scriptArgs, { stdio: "inherit", env });
if (child.error) {
  console.error(child.error.message);
  process.exit(1);
}
process.exit(child.status === null ? 1 : child.status);
'@
    Write-Utf8NoBom -Path $mjsPath -Content $mjsContent

    if ($NodeExe -match '["%]') {
        throw "Node.js path contains unsupported characters: $NodeExe"
    }
    # cmd.exe reads .cmd files in the OEM code page, so store a non-ASCII Node path
    # in its 8.3 short form when Windows provides one.
    if ($NodeExe -match '[^\x00-\x7F]') {
        try {
            $fso = New-Object -ComObject Scripting.FileSystemObject
            $short = [string]$fso.GetFile($NodeExe).ShortPath
            if (-not [string]::IsNullOrWhiteSpace($short) -and $short -notmatch '[^\x00-\x7F]' -and (Test-Path -LiteralPath $short)) {
                $NodeExe = $short
            }
        } catch {
            Write-Verbose "Short path lookup skipped: $_"
        }
    }
    $cmdPath = Join-Path $binDir "career-arsenal.cmd"
    # Bind the verified Node.js executable so cmd.exe never picks a different node
    # from the current directory. If it moved, ask the user to re-run the installer.
    $cmdContent = "@echo off`r`nsetlocal DisableDelayedExpansion`r`nset `"CA_NODE=$NodeExe`"`r`nif exist `"%CA_NODE%`" goto ca_run`r`necho Career Arsenal cannot find its Node.js executable. Re-run the Career Arsenal installer to repair the launcher. 1>&2`r`nexit /b 1`r`n:ca_run`r`n`"%CA_NODE%`" `"%~dp0career-arsenal.mjs`" %*`r`nexit /b %ERRORLEVEL%`r`n"
    # cmd.exe reads .cmd files in the OEM code page. Write that code page so a
    # non-ASCII Node path without an ASCII short name still resolves.
    $cmdEncoding = $null
    try {
        if (-not ("CareerArsenal.CodePage" -as [type])) {
            Add-Type -Namespace CareerArsenal -Name CodePage -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern uint GetOEMCP();'
        }
        $oemCp = [int][CareerArsenal.CodePage]::GetOEMCP()
        $cmdEncoding = [System.Text.Encoding]::GetEncoding($oemCp, (New-Object System.Text.EncoderExceptionFallback), (New-Object System.Text.DecoderExceptionFallback))
        [void]$cmdEncoding.GetBytes($cmdContent)
    } catch {
        $cmdEncoding = $null
    }
    if ($null -eq $cmdEncoding) {
        if ($NodeExe -match '[^\x00-\x7F]') {
            throw "Node.js path $NodeExe contains characters that the Windows console code page cannot store in the launcher. Install Node.js in a folder with an ASCII path and re-run."
        }
        Write-Utf8NoBom -Path $cmdPath -Content $cmdContent
    } else {
        [System.IO.File]::WriteAllText($cmdPath, $cmdContent, $cmdEncoding)
    }
    return $binDir
}

function Send-EnvironmentChangeNotice {
    try {
        if (-not ("CareerArsenal.NativeMethods" -as [type])) {
            Add-Type -Namespace CareerArsenal -Name NativeMethods -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true, CharSet = System.Runtime.InteropServices.CharSet.Auto)]
public static extern System.IntPtr SendMessageTimeout(
    System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);
'@
        }
        $result = [UIntPtr]::Zero
        [void][CareerArsenal.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 2, 2000, [ref]$result)
    } catch {
        Write-Verbose "Environment broadcast skipped: $_"
    }
}

function Update-UserPath {
    [Diagnostics.CodeAnalysis.SuppressMessageAttribute('PSUseShouldProcessForStateChangingFunctions', '')]
    param(
        [string]$Entry,
        [ValidateSet("Add", "Remove")]
        [string]$Action
    )
    $normEntry = (Resolve-NormalizedPath $Entry).ToLowerInvariant()
    $regKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
    if ($null -eq $regKey) {
        return $false
    }
    try {
        $rawVal = $regKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -eq $rawVal) { $rawVal = "" }
        $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        try {
            $kind = $regKey.GetValueKind("Path")
        } catch {
            $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
        }

        $parts = @([string]$rawVal -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        $matchedIndex = -1
        for ($i = 0; $i -lt $parts.Count; $i++) {
            try {
                if ((Resolve-NormalizedPath $parts[$i]).ToLowerInvariant() -eq $normEntry) {
                    $matchedIndex = $i
                    break
                }
            } catch {
                if ($parts[$i].Trim().ToLowerInvariant() -eq $normEntry) {
                    $matchedIndex = $i
                    break
                }
            }
        }

        if ($Action -eq "Add") {
            $added = $false
            if ($matchedIndex -lt 0) {
                $newParts = $parts + $Entry
                $regKey.SetValue("Path", ($newParts -join ";"), $kind)
                Send-EnvironmentChangeNotice
                Write-Ok "Added $Entry to your user PATH."
                $added = $true
            }
            $procParts = @($env:Path -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
            $inProc = $false
            foreach ($p in $procParts) {
                if ($p.Trim().TrimEnd("\").ToLowerInvariant() -eq $normEntry) {
                    $inProc = $true
                    break
                }
            }
            if (-not $inProc) {
                $env:Path = "$Entry;$env:Path"
            }
            return $added
        } else {
            if ($matchedIndex -ge 0) {
                $kept = @()
                for ($i = 0; $i -lt $parts.Count; $i++) {
                    if ($i -ne $matchedIndex) { $kept += $parts[$i] }
                }
                $regKey.SetValue("Path", ($kept -join ";"), $kind)
                Send-EnvironmentChangeNotice
                $procKept = @($env:Path -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) -and ($_.Trim().TrimEnd("\").ToLowerInvariant() -ne $normEntry) })
                $env:Path = $procKept -join ";"
                Write-Ok "Removed $Entry from your user PATH."
                return $true
            }
            return $false
        }
    } finally {
        $regKey.Close()
    }
}

function Get-ShortcutTarget {
    param([string]$LinkPath)
    if (-not (Test-Path -LiteralPath $LinkPath -PathType Leaf)) { return $null }
    try {
        $shell = New-Object -ComObject WScript.Shell
        $sc = $shell.CreateShortcut($LinkPath)
        return [string]$sc.TargetPath
    } catch {
        return $null
    }
}

function Test-ShortcutOwnedBy {
    param(
        [string]$LinkPath,
        [string]$ExpectedCmd
    )
    $target = Get-ShortcutTarget $LinkPath
    if ([string]::IsNullOrWhiteSpace($target) -or [string]::IsNullOrWhiteSpace($ExpectedCmd)) { return $false }
    try {
        return ((Resolve-NormalizedPath $target).ToLowerInvariant() -eq (Resolve-NormalizedPath $ExpectedCmd).ToLowerInvariant())
    } catch {
        return $false
    }
}

function Write-StartMenuShortcut {
    param(
        [string]$LinkPath,
        [string]$TargetCmd,
        [string]$WorkingDir,
        [string]$IconPath
    )
    $parentDir = Split-Path -Path $LinkPath -Parent
    if (-not [string]::IsNullOrWhiteSpace($parentDir)) {
        New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
    }
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($LinkPath)
    $shortcut.TargetPath = $TargetCmd
    $shortcut.Arguments = "open"
    $shortcut.WorkingDirectory = $WorkingDir
    $shortcut.WindowStyle = 7
    $shortcut.Description = "Launch Career Arsenal War Room"
    if (Test-Path -LiteralPath $IconPath) {
        $shortcut.IconLocation = "$IconPath,0"
    }
    $shortcut.Save()
    Write-Ok "Created Start Menu shortcut: $LinkPath"
}

function Invoke-Uninstall {
    param(
        [string]$InstallRoot,
        [string]$UserDataDir,
        [string]$LinkPath,
        [bool]$DataDirExplicit,
        [bool]$ShortcutExplicit,
        [bool]$SkipPath,
        [bool]$SkipShortcut,
        [bool]$DoPurge,
        [bool]$AssumeYes
    )

    if (Test-UnsafeDeleteTarget $InstallRoot) {
        throw "Refusing to delete unsafe install directory: $InstallRoot"
    }
    Assert-NotReparsePoint -PathValue $InstallRoot -Label "install directory"

    $meta = $null
    $recordedData = ""
    $recordedAddedPath = $false
    $haveMeta = $false
    if (Test-Path -LiteralPath $InstallRoot) {
        $meta = Read-InstallMeta $InstallRoot
        if ($null -eq $meta) {
            throw "Refusing to delete $($InstallRoot): it does not appear to be a Career Arsenal installation (install-meta.json missing)."
        }
        $haveMeta = $true
        if ($meta.PSObject.Properties["dataDir"] -and -not [string]::IsNullOrWhiteSpace([string]$meta.dataDir)) {
            $recordedData = Resolve-NormalizedPath ([string]$meta.dataDir)
            if (-not $DataDirExplicit) { $UserDataDir = $recordedData }
        }
        if (-not $ShortcutExplicit -and $meta.PSObject.Properties["shortcutPath"] -and -not [string]::IsNullOrWhiteSpace([string]$meta.shortcutPath)) {
            $LinkPath = Resolve-NormalizedPath ([string]$meta.shortcutPath)
        }
        if ($meta.PSObject.Properties["addedPath"]) {
            $recordedAddedPath = [bool]$meta.addedPath
        }
    }

    # Without metadata and without an explicit data path, the default data folder
    # might belong to a different installation. Never guess for -Purge.
    if ($DoPurge -and -not $haveMeta -and -not $DataDirExplicit) {
        throw "Cannot purge: no Career Arsenal installation metadata was found at $InstallRoot. Re-run with -DataDir <your data folder> to name the data folder explicitly."
    }

    if ($DoPurge -and $haveMeta -and -not $DataDirExplicit -and [string]::IsNullOrWhiteSpace($recordedData)) {
        throw "Cannot purge: the installation at $InstallRoot does not record its data folder. Re-run with -DataDir <your data folder> to name the data folder explicitly."
    }

    if (Test-SameOrNestedPath $InstallRoot $UserDataDir) {
        throw "Refusing to uninstall because install directory ($InstallRoot) and user data directory ($UserDataDir) overlap."
    }
    if ($DoPurge) {
        Assert-NotReparsePoint -PathValue $UserDataDir -Label "data directory"
    }

    # Validate and confirm purge BEFORE deleting app files.
    $shouldPurge = $false
    if ($DoPurge) {
        if (Test-UnsafeDeleteTarget $UserDataDir) {
            throw "Refusing to purge unsafe data directory: $UserDataDir"
        }
        if (Test-Path -LiteralPath $UserDataDir) {
            $hasMarker = Test-Path -LiteralPath (Join-Path $UserDataDir ".career-arsenal-data")
            if (-not $hasMarker) {
                throw "Refusing to purge $($UserDataDir): directory was not created by the Career Arsenal installer."
            }
            if (-not $AssumeYes) {
                if (-not [Environment]::UserInteractive) {
                    throw "Refusing to purge $UserDataDir in non-interactive mode without -Yes."
                }
                Write-Host "This will permanently delete your Career Arsenal data at:" -ForegroundColor Yellow
                Write-Host "  $UserDataDir"
                $reply = Read-Host "Type YES to confirm"
                if ($reply -eq "YES") {
                    $shouldPurge = $true
                } else {
                    Write-Info "Purge cancelled. User data will be kept at $UserDataDir."
                }
            } else {
                $shouldPurge = $true
            }
        }
    }

    $appDir = Join-Path $InstallRoot "app"
    Assert-AppHasNoUserDatabase -AppDir $InstallRoot
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ((Test-Path -LiteralPath $appDir) -and ($null -ne $nodeCmd)) {
        Write-Info "Stopping Career Arsenal if it is running..."
        Stop-ManagedServer -AppDir $appDir -UserDataDir $UserDataDir -NodeExe $nodeCmd.Source
    }
    if (Test-Path -LiteralPath $appDir) {
        Stop-ServersFromApp -AppDir $appDir
    }

    $expectedCmd = Join-Path $InstallRoot "bin\career-arsenal.cmd"
    if (Test-Path -LiteralPath $InstallRoot) {
        Remove-OwnedTree $InstallRoot
        Write-Ok "Removed app files: $InstallRoot"
    } else {
        Write-Info "App directory not found at $InstallRoot (already removed)."
    }

    if ($null -ne $meta -and -not $SkipShortcut -and -not [string]::IsNullOrWhiteSpace($LinkPath) -and (Test-Path -LiteralPath $LinkPath)) {
        if (Test-ShortcutOwnedBy -LinkPath $LinkPath -ExpectedCmd $expectedCmd) {
            Remove-Item -LiteralPath $LinkPath -Force
            Write-Ok "Removed Start Menu shortcut: $LinkPath"
        } else {
            Write-WarnLine "Left $LinkPath in place because it is not a Career Arsenal shortcut for this installation."
        }
    }

    $binDir = Join-Path $InstallRoot "bin"
    if (-not $SkipPath -and $recordedAddedPath) {
        [void](Update-UserPath -Entry $binDir -Action "Remove")
    }

    if ($shouldPurge) {
        Remove-OwnedTree $UserDataDir
        Write-Ok "Permanently removed user data: $UserDataDir"
    } elseif (-not $DoPurge) {
        Write-Info "User data was kept at: $UserDataDir"
        Write-Info "To delete user data too, run the uninstaller again with -Uninstall -Purge -InstallDir '$($InstallRoot.Replace("'", "''"))' -DataDir '$($UserDataDir.Replace("'", "''"))'."
    }
}

function Invoke-CareerArsenalInstaller {
    Set-StrictMode -Version Latest
    $ErrorActionPreference = "Stop"

    if ($Help) {
        Show-Usage
        return
    }

    if ($Purge -and -not $Uninstall) {
        throw "-Purge can only be used with -Uninstall."
    }
    if ($Uninstall -and $Demo) {
        throw "-Demo cannot be combined with -Uninstall."
    }

    $sourceCount = 0
    if (-not [string]::IsNullOrWhiteSpace($Version)) { $sourceCount++ }
    if (-not [string]::IsNullOrWhiteSpace($Ref)) { $sourceCount++ }
    if (-not [string]::IsNullOrWhiteSpace($FromDir)) { $sourceCount++ }
    if ($sourceCount -gt 1) {
        throw "Choose only one of -Version, -Ref, or -FromDir."
    }

    $defaultInstallBase = if (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) { $env:LOCALAPPDATA } else { Join-Path $HOME "AppData\Local" }
    $resolvedInstallDir = if (-not [string]::IsNullOrWhiteSpace($InstallDir)) {
        Resolve-NormalizedPath $InstallDir
    } elseif (-not [string]::IsNullOrWhiteSpace($env:CAREER_ARSENAL_INSTALL_DIR)) {
        Resolve-NormalizedPath $env:CAREER_ARSENAL_INSTALL_DIR
    } else {
        Resolve-NormalizedPath (Join-Path $defaultInstallBase "CareerArsenal")
    }

    $dataDirExplicit = (-not [string]::IsNullOrWhiteSpace($DataDir)) -or (-not [string]::IsNullOrWhiteSpace($env:CAREER_ARSENAL_DATA_DIR))
    $resolvedDataDir = if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
        Resolve-NormalizedPath $DataDir
    } elseif (-not [string]::IsNullOrWhiteSpace($env:CAREER_ARSENAL_DATA_DIR)) {
        Resolve-NormalizedPath $env:CAREER_ARSENAL_DATA_DIR
    } else {
        Resolve-NormalizedPath (Join-Path $HOME "CareerArsenal")
    }

    $shortcutExplicit = -not [string]::IsNullOrWhiteSpace($ShortcutPath)
    $resolvedShortcutPath = if ($shortcutExplicit) {
        Resolve-NormalizedPath $ShortcutPath
    } else {
        $programsDir = [Environment]::GetFolderPath("Programs")
        if (-not [string]::IsNullOrWhiteSpace($programsDir)) {
            Join-Path $programsDir "Career Arsenal.lnk"
        } else {
            ""
        }
    }

    if (Test-SameOrNestedPath $resolvedInstallDir $resolvedDataDir) {
        throw "Install directory ($resolvedInstallDir) and user data directory ($resolvedDataDir) must be separate and not nested."
    }
    Assert-NotReparsePoint -PathValue $resolvedInstallDir -Label "install directory"
    Assert-NotReparsePoint -PathValue $resolvedDataDir -Label "data directory"

    $lockPath = Enter-InstallLock $resolvedInstallDir
    $demoScript = $null
    try {
        $demoScript = Invoke-CareerArsenalLocked -ResolvedInstallDir $resolvedInstallDir -ResolvedDataDir $resolvedDataDir -ResolvedShortcutPath $resolvedShortcutPath -DataDirExplicit $dataDirExplicit -ShortcutExplicit $shortcutExplicit
    } finally {
        Exit-InstallLock $lockPath
    }

    # Run Demo Mode only after the lock and staging folder are released, so closing
    # the demo window can never leave a stale lock behind.
    if ($null -ne $demoScript -and $demoScript -is [pscustomobject]) {
        Write-Host ""
        Write-Info "Launching Career Arsenal Demo Mode..."
        & $demoScript.NodeExe $demoScript.Script | Out-Host
        if ($LASTEXITCODE -ne 0) {
            $script:ExitCode = [int]$LASTEXITCODE
        }
    }
}

function Invoke-CareerArsenalLocked {
    param(
        [string]$ResolvedInstallDir,
        [string]$ResolvedDataDir,
        [string]$ResolvedShortcutPath,
        [bool]$DataDirExplicit,
        [bool]$ShortcutExplicit
    )

    if ($Uninstall) {
        Invoke-Uninstall -InstallRoot $resolvedInstallDir -UserDataDir $resolvedDataDir -LinkPath $resolvedShortcutPath -DataDirExplicit $dataDirExplicit -ShortcutExplicit $shortcutExplicit -SkipPath $NoPath.IsPresent -SkipShortcut $NoShortcut.IsPresent -DoPurge $Purge.IsPresent -AssumeYes $Yes.IsPresent
        return
    }

    # Refuse to clobber a pre-existing non-empty directory that is not owned by this installer.
    $existingMeta = $null
    if (Test-Path -LiteralPath $resolvedInstallDir) {
        $existingMeta = Read-InstallMeta $resolvedInstallDir
        $hasItems = @(Get-ChildItem -LiteralPath $resolvedInstallDir -Force -ErrorAction SilentlyContinue).Count -gt 0
        if ($hasItems -and $null -eq $existingMeta) {
            throw "Install directory $resolvedInstallDir already exists and is not a Career Arsenal installation. Choose an empty directory with -InstallDir."
        }
        if ($null -ne $existingMeta) {
            if (-not $dataDirExplicit -and $existingMeta.PSObject.Properties["dataDir"] -and -not [string]::IsNullOrWhiteSpace([string]$existingMeta.dataDir)) {
                $resolvedDataDir = Resolve-NormalizedPath ([string]$existingMeta.dataDir)
            }
            if (-not $shortcutExplicit -and $existingMeta.PSObject.Properties["shortcutPath"] -and -not [string]::IsNullOrWhiteSpace([string]$existingMeta.shortcutPath)) {
                $resolvedShortcutPath = Resolve-NormalizedPath ([string]$existingMeta.shortcutPath)
            }
            if (Test-SameOrNestedPath $resolvedInstallDir $resolvedDataDir) {
                throw "Install directory ($resolvedInstallDir) and user data directory ($resolvedDataDir) must be separate and not nested."
            }
        }
    }

    $nodeTools = Resolve-NodeTool
    if ($null -eq $nodeTools) {
        $script:ExitCode = 1
        return
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $script:CreatedInstallDir = -not (Test-Path -LiteralPath $resolvedInstallDir)
    New-Item -ItemType Directory -Path $resolvedInstallDir -Force | Out-Null

    # Stage inside InstallDir so directory promotion stays on the same volume (no cross-drive Move-Item error).
    $workDir = Join-Path $resolvedInstallDir (".stage-" + [guid]::NewGuid().ToString("N").Substring(0, 10))
    New-Item -ItemType Directory -Path $workDir -Force | Out-Null

    try {
        $stageSrc = Join-Path $workDir "src"
        $resolvedVersion = ""
        $sourceDesc = ""

        if (-not [string]::IsNullOrWhiteSpace($FromDir)) {
            $normFrom = Resolve-NormalizedPath $FromDir
            Write-Info "Installing Career Arsenal from local directory: $normFrom"
            Copy-LocalCheckout -SourceDir $normFrom -DestDir $stageSrc
            $pkg = Get-Content -LiteralPath (Join-Path $stageSrc "package.json") -Raw | ConvertFrom-Json
            $resolvedVersion = if ($pkg.version) { [string]$pkg.version } else { "local" }
            $sourceDesc = "local:$normFrom"
        } elseif (-not [string]::IsNullOrWhiteSpace($Ref)) {
            if ($Ref -notmatch "^[A-Za-z0-9._/-]+$" -or $Ref.Contains("..") -or $Ref.StartsWith("/") -or $Ref.EndsWith("/")) {
                throw "Invalid branch ref: $Ref"
            }
            Write-WarnLine "Installing unpinned branch '$Ref'. For reproducible installs, omit -Ref or pin -Version <tag>."
            $zipPath = Join-Path $workDir "branch.zip"
            $extractDir = Join-Path $workDir "extract"
            Write-Info "Downloading branch archive for $Ref..."
            Invoke-WebRequest -Uri "$($script:ArchiveBase)/$Ref.zip" -Headers @{ "User-Agent" = "career-arsenal-installer" } -OutFile $zipPath -UseBasicParsing
            Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
            $innerDirs = @(Get-ChildItem -LiteralPath $extractDir -Directory)
            if ($innerDirs.Count -ne 1) {
                throw "Unexpected archive layout for branch '$Ref'."
            }
            Move-Item -LiteralPath $innerDirs[0].FullName -Destination $stageSrc
            Test-RuntimeLayout $stageSrc
            $resolvedVersion = "ref:$Ref"
            $sourceDesc = "branch:$Ref"
        } else {
            $apiHeaders = Get-GitHubHeader -IncludeAuth $true
            $rel = $null
            if (-not [string]::IsNullOrWhiteSpace($Version)) {
                if ($Version -notmatch "^[A-Za-z0-9._-]+$") {
                    throw "Invalid release tag: $Version"
                }
                Write-Info "Fetching release metadata for tag $Version..."
                $rel = Invoke-RestMethod -Uri "$($script:ApiBase)/releases/tags/$Version" -Headers $apiHeaders -UseBasicParsing
                if ($null -ne $rel -and $rel.draft) {
                    throw "Release tag $Version is a draft and cannot be installed."
                }
            } else {
                Write-Info "Checking latest Career Arsenal release..."
                try {
                    $rel = Invoke-RestMethod -Uri "$($script:ApiBase)/releases/latest" -Headers $apiHeaders -UseBasicParsing
                } catch {
                    $rel = $null
                }
                if ($null -eq $rel) {
                    $resp = Invoke-RestMethod -Uri "$($script:ApiBase)/releases?per_page=30" -Headers $apiHeaders -UseBasicParsing
                    # Unwrap explicitly for Windows PowerShell 5.1 array-pipeline compatibility.
                    $allReleases = if ($resp -is [System.Array]) { $resp } elseif ($null -ne $resp) { @($resp) } else { @() }
                    foreach ($item in $allReleases) {
                        if ($null -ne $item -and (-not $item.draft) -and (-not $item.prerelease)) {
                            $rel = $item
                            break
                        }
                    }
                    if ($null -eq $rel) {
                        foreach ($item in $allReleases) {
                            if ($null -ne $item -and (-not $item.draft)) {
                                $rel = $item
                                break
                            }
                        }
                    }
                }
            }

            if ($null -eq $rel -or [string]::IsNullOrWhiteSpace([string]$rel.tag_name)) {
                throw "No published GitHub release found for $($script:RepoSlug)."
            }
            $tagName = [string]$rel.tag_name
            if (-not [string]::IsNullOrWhiteSpace($Version) -and $tagName -ne $Version) {
                throw "Resolved tag $tagName did not match requested tag $Version."
            }
            if ($tagName -notmatch "^v?[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$") {
                throw "Unexpected release tag format: $tagName"
            }
            $assetList = @()
            if ($rel.assets) {
                $assetList = if ($rel.assets -is [System.Array]) { $rel.assets } else { @($rel.assets) }
            }
            $uploadedName = "career-arsenal-$tagName.zip"
            $uploadedAsset = $null
            foreach ($a in $assetList) {
                if ($null -ne $a -and ([string]$a.name -ceq $uploadedName)) {
                    $uploadedAsset = $a
                    break
                }
            }
            $useUploaded = $null -ne $uploadedAsset
            if (-not $useUploaded -and [string]::IsNullOrWhiteSpace([string]$rel.zipball_url)) {
                throw "Release $tagName has no source zipball URL."
            }

            if ($rel.prerelease) {
                Write-Info "Resolved release $tagName (early preview pre-release)."
            } else {
                Write-Info "Resolved release $tagName."
            }

            $checksumAsset = $null
            $checksumFallback = $null
            foreach ($a in $assetList) {
                if ($null -ne $a -and ([string]$a.name -match "^(SHA256SUMS(\.txt)?|checksums\.txt)$")) {
                    if ([string]$a.name -ceq "SHA256SUMS") {
                        $checksumAsset = $a
                        break
                    }
                    if ($null -eq $checksumFallback) { $checksumFallback = $a }
                }
            }
            if ($null -eq $checksumAsset) { $checksumAsset = $checksumFallback }

            $zipPath = Join-Path $workDir "career-arsenal-$tagName.zip"
            if ($useUploaded) {
                if ([string]$uploadedAsset.state -cne "uploaded") {
                    throw "Release $tagName has $uploadedName, but that file is not fully uploaded. Aborting."
                }
                $uploadedUrl = [string]$uploadedAsset.browser_download_url
                if ([string]::IsNullOrWhiteSpace($uploadedUrl) -or -not $uploadedUrl.StartsWith("https://")) {
                    throw "Release $tagName has $uploadedName without a valid HTTPS download URL. Aborting."
                }
                if ($null -eq $checksumAsset) {
                    throw "Release $tagName publishes $uploadedName but no SHA256SUMS checksum asset. Aborting."
                }
                $checksumUrl = [string]$checksumAsset.browser_download_url
                if ([string]::IsNullOrWhiteSpace($checksumUrl) -or -not $checksumUrl.StartsWith("https://")) {
                    throw "Release $tagName advertised checksum asset $($checksumAsset.name) without a valid HTTPS download URL. Aborting."
                }
                Write-Info "Downloading $tagName release archive..."
                Invoke-WebRequest -Uri $uploadedUrl -Headers (Get-GitHubHeader -IncludeAuth $false) -OutFile $zipPath -UseBasicParsing
            } else {
                Write-Info "Downloading $tagName source archive..."
                Invoke-WebRequest -Uri ([string]$rel.zipball_url) -Headers (Get-GitHubHeader -IncludeAuth $false) -OutFile $zipPath -UseBasicParsing
            }
            $sumUrl = if ($null -ne $checksumAsset) { [string]$checksumAsset.browser_download_url } else { "" }
            $sumName = if ($null -ne $checksumAsset) { [string]$checksumAsset.name } else { "" }
            Test-ArchiveChecksum -ArchivePath $zipPath -ChecksumUrl $sumUrl -ChecksumName $sumName -TagLabel $tagName -WorkDir $workDir

            $extractDir = Join-Path $workDir "extract"
            Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
            $innerDirs = @(Get-ChildItem -LiteralPath $extractDir -Directory)
            if ($innerDirs.Count -ne 1) {
                throw "Unexpected archive layout for release $tagName."
            }
            Move-Item -LiteralPath $innerDirs[0].FullName -Destination $stageSrc
            Test-RuntimeLayout $stageSrc
            $resolvedVersion = $tagName
            $sourceDesc = "release:$tagName"
        }

        Write-Info "Installing production dependencies (npm ci --omit=dev --ignore-scripts)..."
        Push-Location -LiteralPath $stageSrc
        try {
            & $nodeTools.NpmCmd ci --omit=dev --ignore-scripts --no-audit --no-fund | Out-Host
            if ($LASTEXITCODE -ne 0) {
                throw "npm ci --omit=dev failed with exit code $LASTEXITCODE."
            }
        } finally {
            Pop-Location
        }

        # Point the installed copy's engine marker at the separate user data folder so
        # every entrypoint (including desktop shortcuts) uses the same data directory.
        $stageEngine = Join-Path $stageSrc "engine"
        if ((Test-ReparsePoint $stageEngine) -or -not (Test-Path -LiteralPath $stageEngine -PathType Container)) {
            throw "Staged source has no regular engine directory. Aborting before writing the data marker."
        }
        $stageMarker = Join-Path $stageEngine ".career-ops-data"
        if (Test-Path -LiteralPath $stageMarker) {
            Remove-Item -LiteralPath $stageMarker -Force
        }
        Write-Utf8NoBom -Path $stageMarker -Content ($resolvedDataDir + "`n")

        # Prepare the data directory before touching the active install, so a bad
        # data path can never leave the previous version half-replaced.
        if ((Test-Path -LiteralPath $resolvedDataDir) -and -not (Test-Path -LiteralPath $resolvedDataDir -PathType Container)) {
            throw "User data path $resolvedDataDir exists and is not a directory."
        }
        $dataMarker = Join-Path $resolvedDataDir ".career-arsenal-data"
        if (-not (Test-Path -LiteralPath $resolvedDataDir)) {
            New-Item -ItemType Directory -Path $resolvedDataDir -Force | Out-Null
            Write-Utf8NoBom -Path $dataMarker -Content "career-arsenal-data`n"
        } elseif (@(Get-ChildItem -LiteralPath $resolvedDataDir -Force -ErrorAction SilentlyContinue).Count -eq 0) {
            Write-Utf8NoBom -Path $dataMarker -Content "career-arsenal-data`n"
        }

        $appDir = Join-Path $resolvedInstallDir "app"
        $appBackup = Join-Path $resolvedInstallDir (".app.prev-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        $prevDataForStop = if ($null -ne $existingMeta -and $existingMeta.PSObject.Properties["dataDir"] -and -not [string]::IsNullOrWhiteSpace([string]$existingMeta.dataDir)) {
            Resolve-NormalizedPath ([string]$existingMeta.dataDir)
        } else {
            $resolvedDataDir
        }
        $wasUpgrade = Test-Path -LiteralPath $appDir
        $createdInstallDir = $script:CreatedInstallDir
        $binDir = Join-Path $resolvedInstallDir "bin"
        $metaPath = Join-Path $resolvedInstallDir "install-meta.json"
        $metaBackup = Join-Path $resolvedInstallDir (".meta.prev-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        $binBackup = Join-Path $resolvedInstallDir (".bin.prev-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        $hadMeta = Test-Path -LiteralPath $metaPath
        $hadBin = Test-Path -LiteralPath $binDir
        $prevShortcut = ""
        if ($null -ne $existingMeta -and $existingMeta.PSObject.Properties["shortcutPath"]) {
            $prevShortcut = [string]$existingMeta.shortcutPath
        }
        $shortcutCreated = $false
        $script:KeepBackups = $false
        $expectedCmd = Join-Path $binDir "career-arsenal.cmd"
        $pathAddedThisRun = $false
        $shortcutExistedBefore = (-not [string]::IsNullOrWhiteSpace($resolvedShortcutPath)) -and (Test-Path -LiteralPath $resolvedShortcutPath)
        $shortcutBackup = Join-Path ([System.IO.Path]::GetTempPath()) ("career-arsenal-lnk.prev-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        $shortcutBackedUp = $false

        Assert-AppHasNoUserDatabase -AppDir $appDir
        if ($shortcutExistedBefore) {
            Copy-Item -LiteralPath $resolvedShortcutPath -Destination $shortcutBackup -Force
            $shortcutBackedUp = $true
        }

        # Take every backup before changing the live install.
        if ($hadMeta) { Copy-Item -LiteralPath $metaPath -Destination $metaBackup -Force }
        if ($hadBin) { Copy-Item -LiteralPath $binDir -Destination $binBackup -Recurse -Force }
        if ($wasUpgrade) {
            Stop-ManagedServer -AppDir $appDir -UserDataDir $prevDataForStop -NodeExe $nodeTools.NodeExe
            Stop-ServersFromApp -AppDir $appDir
            Write-Info "Upgrading existing installation at $appDir (keeping user data untouched)..."
            Move-Item -LiteralPath $appDir -Destination $appBackup
        }

        try {
            Move-Item -LiteralPath $stageSrc -Destination $appDir
            $binDir = Write-LauncherShim -InstallRoot $resolvedInstallDir -NodeExe $nodeTools.NodeExe

            $addedPath = $false
            if ($null -ne $existingMeta -and $existingMeta.PSObject.Properties["addedPath"]) {
                $addedPath = [bool]$existingMeta.addedPath
            }
            if (-not $NoPath) {
                if (Update-UserPath -Entry $binDir -Action "Add") {
                    $addedPath = $true
                    $pathAddedThisRun = $true
                }
            }

            # Create the shortcut before writing metadata, and record it only if it exists
            # and points at this installation's launcher.
            if (-not $NoShortcut -and -not [string]::IsNullOrWhiteSpace($resolvedShortcutPath)) {
                $iconPath = Join-Path $appDir "arsenal\assets\icons\career-arsenal.ico"
                if ((Test-Path -LiteralPath $resolvedShortcutPath) -and -not (Test-ShortcutOwnedBy -LinkPath $resolvedShortcutPath -ExpectedCmd $expectedCmd)) {
                    Write-WarnLine "Left existing file $resolvedShortcutPath in place because it is not a Career Arsenal shortcut for this installation."
                    $resolvedShortcutPath = ""
                } else {
                    try {
                        Write-StartMenuShortcut -LinkPath $resolvedShortcutPath -TargetCmd $expectedCmd -WorkingDir $appDir -IconPath $iconPath
                    } catch {
                        Write-WarnLine "Could not create Start Menu shortcut: $_"
                    }
                }
            }
            if (-not $NoShortcut -and -not [string]::IsNullOrWhiteSpace($resolvedShortcutPath) -and (Test-ShortcutOwnedBy -LinkPath $resolvedShortcutPath -ExpectedCmd $expectedCmd)) {
                $shortcutCreated = $true
            }
            $recordedShortcut = ""
            if ($shortcutCreated) {
                $recordedShortcut = $resolvedShortcutPath
            } elseif ($NoShortcut) {
                $recordedShortcut = $prevShortcut
            }

            $meta = [ordered]@{
                app          = "career-arsenal"
                version      = $resolvedVersion
                source       = $sourceDesc
                installDir   = $resolvedInstallDir
                dataDir      = $resolvedDataDir
                shortcutPath = $recordedShortcut
                addedPath    = $addedPath
                installedAt  = (Get-Date).ToUniversalTime().ToString("o")
            }
            Write-Utf8NoBom -Path $metaPath -Content (($meta | ConvertTo-Json -Depth 4) + "`n")
        } catch {
            if ($wasUpgrade) {
                if (Test-Path -LiteralPath $appBackup) {
                    if (Test-Path -LiteralPath $appDir) {
                        Remove-Item -LiteralPath $appDir -Recurse -Force -ErrorAction SilentlyContinue
                    }
                    Move-Item -LiteralPath $appBackup -Destination $appDir -ErrorAction SilentlyContinue
                }
                if (Test-Path -LiteralPath $metaBackup) {
                    Copy-Item -LiteralPath $metaBackup -Destination $metaPath -Force -ErrorAction SilentlyContinue
                }
                if ($hadBin -and (Test-Path -LiteralPath $binBackup)) {
                    Remove-Item -LiteralPath $binDir -Recurse -Force -ErrorAction SilentlyContinue
                    if (Test-Path -LiteralPath $binDir) {
                        $script:KeepBackups = $true
                        Write-WarnLine "Could not remove the new launcher folder $binDir. The previous launcher is kept at $binBackup."
                    } else {
                        Move-Item -LiteralPath $binBackup -Destination $binDir -ErrorAction SilentlyContinue
                        if (Test-Path -LiteralPath $binBackup) {
                            $script:KeepBackups = $true
                            Write-WarnLine "Could not restore the previous launcher. It is kept at $binBackup."
                        }
                    }
                }
                if ((Test-Path -LiteralPath $appBackup) -and -not (Test-Path -LiteralPath $appDir)) {
                    $script:KeepBackups = $true
                    Write-WarnLine "Could not restore the previous app folder. It is kept at $appBackup."
                }
                # Undo PATH and shortcut changes made by this run.
                if ($pathAddedThisRun) {
                    [void](Update-UserPath -Entry $binDir -Action "Remove")
                }
                if (-not [string]::IsNullOrWhiteSpace($resolvedShortcutPath)) {
                    if ($shortcutBackedUp -and (Test-Path -LiteralPath $shortcutBackup)) {
                        Copy-Item -LiteralPath $shortcutBackup -Destination $resolvedShortcutPath -Force -ErrorAction SilentlyContinue
                    } elseif (-not $shortcutExistedBefore -and (Test-Path -LiteralPath $resolvedShortcutPath) -and (Test-ShortcutOwnedBy -LinkPath $resolvedShortcutPath -ExpectedCmd $expectedCmd)) {
                        Remove-Item -LiteralPath $resolvedShortcutPath -Force -ErrorAction SilentlyContinue
                    }
                }
            } else {
                # Fresh install failed: remove partial app files, launcher, and metadata.
                foreach ($partial in @($appDir, $binDir)) {
                    if (Test-Path -LiteralPath $partial) {
                        Remove-Item -LiteralPath $partial -Recurse -Force -ErrorAction SilentlyContinue
                    }
                }
                if (Test-Path -LiteralPath $metaPath) {
                    Remove-Item -LiteralPath $metaPath -Force -ErrorAction SilentlyContinue
                }
                if ($shortcutCreated -and (Test-ShortcutOwnedBy -LinkPath $resolvedShortcutPath -ExpectedCmd $expectedCmd)) {
                    Remove-Item -LiteralPath $resolvedShortcutPath -Force -ErrorAction SilentlyContinue
                }
                if ($pathAddedThisRun) {
                    [void](Update-UserPath -Entry $binDir -Action "Remove")
                }
                if ($createdInstallDir -and (Test-Path -LiteralPath $resolvedInstallDir) -and @(Get-ChildItem -LiteralPath $resolvedInstallDir -Force -ErrorAction SilentlyContinue).Count -eq 0) {
                    Remove-Item -LiteralPath $resolvedInstallDir -Force -ErrorAction SilentlyContinue
                }
            }
            foreach ($leftover in @($metaBackup, $binBackup, $shortcutBackup)) {
                if (Test-Path -LiteralPath $leftover) {
                    Remove-Item -LiteralPath $leftover -Recurse -Force -ErrorAction SilentlyContinue
                }
            }
            throw
        }

        if (-not $script:KeepBackups) { foreach ($leftover in @($appBackup, $metaBackup, $binBackup, $shortcutBackup)) {
            if (Test-Path -LiteralPath $leftover) {
                Remove-Item -LiteralPath $leftover -Recurse -Force -ErrorAction SilentlyContinue
            }
        } }

        $cmdPath = Join-Path $binDir "career-arsenal.cmd"
        if ($wasUpgrade) {
            Write-Ok "Upgraded Career Arsenal to $resolvedVersion."
        } else {
            Write-Ok "Installed Career Arsenal $resolvedVersion."
        }

        Write-Host ""
        Write-Host "  App folder:  $appDir"
        Write-Host "  User data:   $resolvedDataDir"
        Write-Host "  Command:     $cmdPath"
        Write-Host ""
        Write-Host 'Run "career-arsenal" to start the War Room on http://127.0.0.1:7777'
        Write-Host 'Run "career-arsenal demo" to explore with fictional sample data.'
        Write-Host "(If this is your first install, open a new terminal so Windows picks up the updated PATH.)"

        if ($Demo) {
            return [pscustomobject]@{
                NodeExe = $nodeTools.NodeExe
                Script  = (Join-Path $appDir "arsenal\scripts\demo.ts")
            }
        }
        return $null
    } finally {
        if (Test-Path -LiteralPath $workDir) {
            Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

$script:ExitCode = 0
$global:LASTEXITCODE = 0
try {
    Invoke-CareerArsenalInstaller
} catch {
    Write-FailLine $_.Exception.Message
    $script:ExitCode = 1
}

if ($script:ExitCode -ne 0) {
    if (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) {
        exit $script:ExitCode
    }
    $global:LASTEXITCODE = $script:ExitCode
} else {
    # Do not leak a non-zero code from a helper such as "launch.ts stop".
    $global:LASTEXITCODE = 0
}
