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

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

# Career Arsenal installer for Windows PowerShell (5.1 and 7+).
# Installs per-user with no administrator privileges, keeps app code separate
# from user data, and checks Node.js prerequisites before downloading.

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

function Resolve-NormalizedPath {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        return ""
    }
    $expanded = [Environment]::ExpandEnvironmentVariables($PathValue.Trim())
    $full = [System.IO.Path]::GetFullPath($expanded)
    $root = [System.IO.Path]::GetPathRoot($full)
    if ($full.Length -gt $root.Length) {
        $full = $full.TrimEnd("\", "/")
    }
    return $full
}

function Test-SameOrNestedPath {
    param(
        [string]$PathA,
        [string]$PathB
    )
    $a = $PathA.ToLowerInvariant()
    $b = $PathB.ToLowerInvariant()
    if ($a -eq $b) { return $true }
    $sep = [System.IO.Path]::DirectorySeparatorChar
    if ($a.StartsWith($b + $sep) -or $b.StartsWith($a + $sep)) { return $true }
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
    return $false
}

function Show-NodeHelp {
    Write-Host ""
    Write-Host "Install a supported Node.js version, then re-run this installer:" -ForegroundColor Yellow
    Write-Host "  winget:   winget install OpenJS.NodeJS.LTS"
    Write-Host "  Website:  https://nodejs.org/"
    Write-Host "After installing Node.js, open a new PowerShell window and run this installer again."
}

function Test-NodePrerequisite {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if ($null -eq $nodeCmd -or $null -eq $npmCmd) {
        Write-WarnLine "Node.js 22.18+ (22.x) or 24+ is required, but node/npm was not found on PATH."
        Show-NodeHelp
        exit 1
    }

    $rawVersion = (& node -v 2>$null)
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($rawVersion)) {
        Write-WarnLine "Could not read Node.js version."
        Show-NodeHelp
        exit 1
    }

    $trimmed = $rawVersion.Trim()
    if ($trimmed -notmatch "^v(\d+)\.(\d+)\.(\d+)") {
        Write-WarnLine "Could not parse Node.js version: $trimmed"
        Show-NodeHelp
        exit 1
    }

    $major = [int]$Matches[1]
    $minor = [int]$Matches[2]
    if (($major -eq 22 -and $minor -ge 18) -or ($major -ge 24)) {
        Write-Ok "Node.js $trimmed meets requirement (>=22.18.0 <23 || >=24)."
        return
    }

    Write-WarnLine "Node.js $trimmed is not supported. Career Arsenal requires Node.js 22.18+ (22.x) or 24+ (Node 23 is not supported)."
    Show-NodeHelp
    exit 1
}

function Get-GitHubHeaders {
    $headers = @{
        "Accept"     = "application/vnd.github+json"
        "User-Agent" = "career-arsenal-installer"
    }
    if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_TOKEN)) {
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
    Invoke-WebRequest -Uri $ChecksumUrl -Headers (Get-GitHubHeaders) -OutFile $sumPath -UseBasicParsing

    $actualHash = (Get-FileHash -Path $ArchivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    $archiveName = [System.IO.Path]::GetFileName($ArchivePath)
    $lines = Get-Content -Path $sumPath -ErrorAction Stop | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }

    $entries = @()
    foreach ($line in $lines) {
        $t = $line.Trim()
        if ($t -match "^([a-fA-F0-9]{64})(?:\s+\*?(.+))?$") {
            $entries += [pscustomobject]@{
                Hash = $Matches[1].ToLowerInvariant()
                File = if ($Matches[2]) { $Matches[2].Trim() } else { "" }
            }
        }
    }

    if ($entries.Count -eq 0) {
        Write-Info "Checksum asset $ChecksumName did not list this source archive; downloaded over HTTPS for tag $TagLabel."
        return
    }

    $matched = $entries | Where-Object { $_.File -eq $archiveName -or $_.File.EndsWith("/$archiveName") } | Select-Object -First 1
    if ($null -eq $matched -and $entries.Count -eq 1) {
        $matched = $entries[0]
    }
    if ($null -eq $matched) {
        Write-Info "Checksum asset $ChecksumName did not list this source archive; downloaded over HTTPS for tag $TagLabel."
        return
    }

    if ($matched.Hash -ne $actualHash) {
        throw "SHA-256 checksum mismatch for $TagLabel. Expected $($matched.Hash), got $actualHash."
    }

    Write-Ok "Verified SHA-256 checksum ($($actualHash.Substring(0, 12))...)."
}

function Copy-LocalCheckout {
    param(
        [string]$SourceDir,
        [string]$DestDir
    )
    $pkgPath = Join-Path $SourceDir "package.json"
    $servePath = Join-Path $SourceDir "arsenal\scripts\serve.ts"
    if (-not (Test-Path -LiteralPath $pkgPath) -or -not (Test-Path -LiteralPath $servePath)) {
        throw "-FromDir does not look like a Career Arsenal checkout: $SourceDir"
    }

    New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
    $excludeDirs = @(".git", "node_modules", ".arsenal", "coverage", "test-results", "playwright-report", "blob-report", "graft")

    $robocopy = Get-Command robocopy.exe -ErrorAction SilentlyContinue
    if ($null -ne $robocopy) {
        $argsList = @($SourceDir, $DestDir, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/XD") + $excludeDirs
        & robocopy.exe @argsList | Out-Null
        if ($LASTEXITCODE -ge 8) {
            throw "Failed to copy local checkout (robocopy exit code $LASTEXITCODE)."
        }
        $global:LASTEXITCODE = 0
        return
    }

    Get-ChildItem -LiteralPath $SourceDir -Force | ForEach-Object {
        if ($excludeDirs -notcontains $_.Name) {
            Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $DestDir $_.Name) -Recurse -Force
        }
    }
}

function New-LauncherShim {
    param(
        [string]$InstallRoot,
        [string]$DefaultDataDir
    )
    $binDir = Join-Path $InstallRoot "bin"
    New-Item -ItemType Directory -Path $binDir -Force | Out-Null

    $cmdPath = Join-Path $binDir "career-arsenal.cmd"
    $cmdContent = @"
@echo off
setlocal EnableExtensions

set "INSTALL_DIR=$InstallRoot"
set "APP_DIR=%INSTALL_DIR%\app"
set "DEFAULT_DATA_DIR=$DefaultDataDir"

if not exist "%APP_DIR%\arsenal\scripts\launch.ts" (
  echo Career Arsenal app files not found at "%APP_DIR%". Re-run the installer. 1>&2
  exit /b 1
)

set "CMD=%~1"
if "%CMD%"=="" (
  set "CMD=open"
) else (
  shift
)

if /I "%CMD%"=="demo" goto :run_demo
if /I "%CMD%"=="version" goto :run_version
if /I "%CMD%"=="--version" goto :run_version
if /I "%CMD%"=="-v" goto :run_version
if /I "%CMD%"=="help" goto :run_help
if /I "%CMD%"=="--help" goto :run_help
if /I "%CMD%"=="-h" goto :run_help
if /I "%CMD%"=="serve" goto :run_serve
if /I "%CMD%"=="open" goto :run_launch
if /I "%CMD%"=="start" goto :run_launch
if /I "%CMD%"=="stop" goto :run_launch
if /I "%CMD%"=="status" goto :run_launch
if /I "%CMD%"=="toggle" goto :run_launch
if /I "%CMD%"=="shortcut" goto :run_launch

echo Unknown command: %CMD%. Run "career-arsenal help" for usage. 1>&2
exit /b 2

:ensure_data
if "%CAREER_OPS_ROOT%"=="" if "%CAREER_OPS_DATA_DIR%"=="" (
  if not exist "%DEFAULT_DATA_DIR%" mkdir "%DEFAULT_DATA_DIR%"
  set "CAREER_OPS_ROOT=%DEFAULT_DATA_DIR%"
)
exit /b 0

:run_launch
call :ensure_data
node "%APP_DIR%\arsenal\scripts\launch.ts" %CMD% %1 %2 %3 %4 %5 %6 %7 %8 %9
exit /b %ERRORLEVEL%

:run_serve
call :ensure_data
node "%APP_DIR%\arsenal\scripts\serve.ts" %1 %2 %3 %4 %5 %6 %7 %8 %9
exit /b %ERRORLEVEL%

:run_demo
node "%APP_DIR%\arsenal\scripts\demo.ts" %1 %2 %3 %4 %5 %6 %7 %8 %9
exit /b %ERRORLEVEL%

:run_version
if exist "%INSTALL_DIR%\install-meta.json" (
  node -e "const m=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'));console.log('Career Arsenal '+(m.version||'unknown'));" "%INSTALL_DIR%\install-meta.json"
) else (
  node -e "const p=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8'));console.log('Career Arsenal '+(p.version||'unknown'));" "%APP_DIR%\package.json"
)
exit /b %ERRORLEVEL%

:run_help
echo Career Arsenal CLI
echo.
echo Usage:
echo   career-arsenal [command] [options]
echo.
echo Commands:
echo   open      Start the War Room on 127.0.0.1 and open your browser (default)
echo   start     Start the War Room server in the background
echo   stop      Stop the managed War Room server
echo   status    Check whether the War Room server is running
echo   toggle    Start if stopped, or stop if running
echo   serve     Run the War Room server in the foreground
echo   demo      Launch Demo Mode with fictional sample data
echo   shortcut  Create a desktop application shortcut
echo   version   Print the installed version
echo   help      Show this help text
exit /b 0
"@
    Set-Content -LiteralPath $cmdPath -Value $cmdContent -Encoding Ascii
    return $binDir
}

function Add-UserPathEntry {
    param([string]$Entry)
    $normEntry = (Resolve-NormalizedPath $Entry).ToLowerInvariant()
    $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($null -eq $currentUserPath) { $currentUserPath = "" }
    $parts = @($currentUserPath -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $exists = $false
    foreach ($part in $parts) {
        try {
            if ((Resolve-NormalizedPath $part).ToLowerInvariant() -eq $normEntry) {
                $exists = $true
                break
            }
        } catch {
            if ($part.Trim().ToLowerInvariant() -eq $normEntry) {
                $exists = $true
                break
            }
        }
    }
    if (-not $exists) {
        $newPath = if ($parts.Count -gt 0) { ($parts + $Entry) -join ";" } else { $Entry }
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        Write-Ok "Added $Entry to your user PATH."
    }

    $procParts = @($env:Path -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $inProc = $false
    foreach ($part in $procParts) {
        if ($part.Trim().TrimEnd("\").ToLowerInvariant() -eq $normEntry) {
            $inProc = $true
            break
        }
    }
    if (-not $inProc) {
        $env:Path = "$Entry;$env:Path"
    }
}

function Remove-UserPathEntry {
    param([string]$Entry)
    $normEntry = (Resolve-NormalizedPath $Entry).ToLowerInvariant()
    $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ([string]::IsNullOrWhiteSpace($currentUserPath)) { return }
    $parts = @($currentUserPath -split ";" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    $kept = @()
    $removed = $false
    foreach ($part in $parts) {
        $matchesEntry = $false
        try {
            if ((Resolve-NormalizedPath $part).ToLowerInvariant() -eq $normEntry) {
                $matchesEntry = $true
            }
        } catch {
            if ($part.Trim().ToLowerInvariant() -eq $normEntry) {
                $matchesEntry = $true
            }
        }
        if ($matchesEntry) {
            $removed = $true
        } else {
            $kept += $part
        }
    }
    if ($removed) {
        [Environment]::SetEnvironmentVariable("Path", ($kept -join ";"), "User")
        Write-Ok "Removed $Entry from your user PATH."
    }
}

function New-StartMenuShortcut {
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
        [bool]$SkipPath,
        [bool]$SkipShortcut,
        [bool]$DoPurge,
        [bool]$AssumeYes
    )

    if (Test-UnsafeDeleteTarget $InstallRoot) {
        throw "Refusing to delete unsafe install directory: $InstallRoot"
    }

    $binDir = Join-Path $InstallRoot "bin"
    $cmdPath = Join-Path $binDir "career-arsenal.cmd"
    if ((Test-Path -LiteralPath $cmdPath) -and ($null -ne (Get-Command node -ErrorAction SilentlyContinue))) {
        Write-Info "Stopping Career Arsenal if it is running..."
        try {
            & cmd.exe /c "`"$cmdPath`" stop" *> $null
        } catch {
            Write-Verbose "Stop during uninstall ignored: $_"
        }
    }

    if (-not $SkipShortcut -and -not [string]::IsNullOrWhiteSpace($LinkPath) -and (Test-Path -LiteralPath $LinkPath)) {
        Remove-Item -LiteralPath $LinkPath -Force
        Write-Ok "Removed Start Menu shortcut: $LinkPath"
    }

    if (-not $SkipPath) {
        Remove-UserPathEntry $binDir
    }

    if (Test-Path -LiteralPath $InstallRoot) {
        Remove-Item -LiteralPath $InstallRoot -Recurse -Force
        Write-Ok "Removed app files: $InstallRoot"
    } else {
        Write-Info "App directory not found at $InstallRoot (already removed)."
    }

    if ($DoPurge) {
        if (Test-UnsafeDeleteTarget $UserDataDir) {
            throw "Refusing to purge unsafe data directory: $UserDataDir"
        }
        if (-not (Test-Path -LiteralPath $UserDataDir)) {
            Write-Info "User data directory not found at $UserDataDir."
            return
        }
        if (-not $AssumeYes) {
            if (-not [Environment]::UserInteractive) {
                throw "Refusing to purge $UserDataDir in non-interactive mode without -Yes."
            }
            Write-Host "This will permanently delete your Career Arsenal data at:" -ForegroundColor Yellow
            Write-Host "  $UserDataDir"
            $reply = Read-Host "Type YES to confirm"
            if ($reply -ne "YES") {
                Write-Info "Purge cancelled. User data was kept at $UserDataDir."
                return
            }
        }
        Remove-Item -LiteralPath $UserDataDir -Recurse -Force
        Write-Ok "Permanently removed user data: $UserDataDir"
    } else {
        Write-Info "User data was kept at: $UserDataDir"
        Write-Info "To delete user data too, run again with -Uninstall -Purge."
    }
}

function Invoke-CareerArsenalInstaller {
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

    $resolvedDataDir = if (-not [string]::IsNullOrWhiteSpace($DataDir)) {
        Resolve-NormalizedPath $DataDir
    } elseif (-not [string]::IsNullOrWhiteSpace($env:CAREER_ARSENAL_DATA_DIR)) {
        Resolve-NormalizedPath $env:CAREER_ARSENAL_DATA_DIR
    } else {
        Resolve-NormalizedPath (Join-Path $HOME "CareerArsenal")
    }

    $resolvedShortcutPath = if (-not [string]::IsNullOrWhiteSpace($ShortcutPath)) {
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

    if ($Uninstall) {
        Invoke-Uninstall -InstallRoot $resolvedInstallDir -UserDataDir $resolvedDataDir -LinkPath $resolvedShortcutPath -SkipPath $NoPath.IsPresent -SkipShortcut $NoShortcut.IsPresent -DoPurge $Purge.IsPresent -AssumeYes $Yes.IsPresent
        return
    }

    Test-NodePrerequisite

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("career-arsenal-install-" + [guid]::NewGuid().ToString("N").Substring(0, 10))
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
            $resolvedVersion = "ref:$Ref"
            $sourceDesc = "branch:$Ref"
        } else {
            $headers = Get-GitHubHeaders
            $rel = $null
            if (-not [string]::IsNullOrWhiteSpace($Version)) {
                if ($Version -notmatch "^[A-Za-z0-9._-]+$") {
                    throw "Invalid release tag: $Version"
                }
                Write-Info "Fetching release metadata for tag $Version..."
                $rel = Invoke-RestMethod -Uri "$($script:ApiBase)/releases/tags/$Version" -Headers $headers -UseBasicParsing
            } else {
                Write-Info "Checking latest Career Arsenal release..."
                $allReleases = @(Invoke-RestMethod -Uri "$($script:ApiBase)/releases?per_page=10" -Headers $headers -UseBasicParsing)
                $rel = $allReleases | Where-Object { -not $_.draft -and -not $_.prerelease } | Select-Object -First 1
                if ($null -eq $rel) {
                    $rel = $allReleases | Where-Object { -not $_.draft } | Select-Object -First 1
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
            if ([string]::IsNullOrWhiteSpace([string]$rel.zipball_url)) {
                throw "Release $tagName has no source zipball URL."
            }

            if ($rel.prerelease) {
                Write-Info "Resolved release $tagName (early preview pre-release)."
            } else {
                Write-Info "Resolved release $tagName."
            }

            $zipPath = Join-Path $workDir "career-arsenal-$tagName.zip"
            Write-Info "Downloading $tagName source archive..."
            Invoke-WebRequest -Uri ([string]$rel.zipball_url) -Headers $headers -OutFile $zipPath -UseBasicParsing

            $checksumAsset = $null
            if ($rel.assets) {
                $checksumAsset = @($rel.assets) | Where-Object { $_.name -match "(sha256|checksum)" } | Select-Object -First 1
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
            $resolvedVersion = $tagName
            $sourceDesc = "release:$tagName"
        }

        if (-not (Test-Path -LiteralPath (Join-Path $stageSrc "package.json")) -or -not (Test-Path -LiteralPath (Join-Path $stageSrc "arsenal\scripts\serve.ts"))) {
            throw "Downloaded archive is missing expected Career Arsenal files."
        }

        New-Item -ItemType Directory -Path $resolvedInstallDir -Force | Out-Null
        New-Item -ItemType Directory -Path $resolvedDataDir -Force | Out-Null

        $appDir = Join-Path $resolvedInstallDir "app"
        $appNew = Join-Path $resolvedInstallDir "app.new"
        $appOld = Join-Path $resolvedInstallDir "app.old"
        $wasUpgrade = Test-Path -LiteralPath $appDir

        if (Test-Path -LiteralPath $appNew) { Remove-Item -LiteralPath $appNew -Recurse -Force }
        if (Test-Path -LiteralPath $appOld) { Remove-Item -LiteralPath $appOld -Recurse -Force }

        Move-Item -LiteralPath $stageSrc -Destination $appNew

        Write-Info "Installing production dependencies (npm ci --omit=dev)..."
        Push-Location -LiteralPath $appNew
        try {
            & npm ci --omit=dev --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) {
                throw "npm ci --omit=dev failed with exit code $LASTEXITCODE."
            }
        } finally {
            Pop-Location
        }

        if ($wasUpgrade) {
            $existingCmd = Join-Path $resolvedInstallDir "bin\career-arsenal.cmd"
            if (Test-Path -LiteralPath $existingCmd) {
                try {
                    & cmd.exe /c "`"$existingCmd`" stop" *> $null
                } catch {
                    Write-Verbose "Stop during upgrade ignored: $_"
                }
            }
            Write-Info "Upgrading existing installation at $appDir (keeping user data untouched)..."
            Move-Item -LiteralPath $appDir -Destination $appOld
            try {
                Move-Item -LiteralPath $appNew -Destination $appDir
            } catch {
                if (Test-Path -LiteralPath $appOld) {
                    Move-Item -LiteralPath $appOld -Destination $appDir -ErrorAction SilentlyContinue
                }
                throw
            }
            Remove-Item -LiteralPath $appOld -Recurse -Force
        } else {
            Move-Item -LiteralPath $appNew -Destination $appDir
        }

        $meta = [ordered]@{
            version     = $resolvedVersion
            source      = $sourceDesc
            installDir  = $resolvedInstallDir
            dataDir     = $resolvedDataDir
            installedAt = (Get-Date).ToUniversalTime().ToString("o")
        }
        $metaPath = Join-Path $resolvedInstallDir "install-meta.json"
        Set-Content -LiteralPath $metaPath -Value ($meta | ConvertTo-Json -Depth 4) -Encoding UTF8

        $binDir = New-LauncherShim -InstallRoot $resolvedInstallDir -DefaultDataDir $resolvedDataDir
        if (-not $NoPath) {
            Add-UserPathEntry $binDir
        }

        $cmdPath = Join-Path $binDir "career-arsenal.cmd"
        if (-not $NoShortcut -and -not [string]::IsNullOrWhiteSpace($resolvedShortcutPath)) {
            $iconPath = Join-Path $appDir "arsenal\assets\icons\career-arsenal.ico"
            try {
                New-StartMenuShortcut -LinkPath $resolvedShortcutPath -TargetCmd $cmdPath -WorkingDir $appDir -IconPath $iconPath
            } catch {
                Write-WarnLine "Could not create Start Menu shortcut: $_"
            }
        }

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
            Write-Host ""
            Write-Info "Launching Career Arsenal Demo Mode..."
            & cmd.exe /c "`"$cmdPath`" demo"
        }
    } finally {
        if (Test-Path -LiteralPath $workDir) {
            Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

try {
    Invoke-CareerArsenalInstaller
} catch {
    Write-FailLine $_.Exception.Message
    exit 1
}
