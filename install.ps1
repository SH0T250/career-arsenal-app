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

function Test-SameOrNestedPath {
    param(
        [string]$PathA,
        [string]$PathB
    )
    $a = (Resolve-NormalizedPath $PathA).ToLowerInvariant()
    $b = (Resolve-NormalizedPath $PathB).ToLowerInvariant()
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

function Resolve-NodeTools {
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

function Get-GitHubHeaders {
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
    Invoke-WebRequest -Uri $ChecksumUrl -Headers (Get-GitHubHeaders -IncludeAuth $false) -OutFile $sumPath -UseBasicParsing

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

    $matches = @($entries | Where-Object { $_.File -eq $archiveName -or $_.File.EndsWith("/$archiveName") })
    if ($matches.Count -eq 0) {
        throw "Release $TagLabel published checksum asset $ChecksumName, but it did not list $archiveName. Aborting."
    }
    if ($matches.Count -gt 1) {
        throw "Release $TagLabel checksum asset $ChecksumName contains duplicate entries for $archiveName. Aborting."
    }

    if ($matches[0].Hash -ne $actualHash) {
        throw "SHA-256 checksum mismatch for $TagLabel. Expected $($matches[0].Hash), got $actualHash."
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
    $excludeDirs = @(".git", "node_modules", ".arsenal", "graft")

    foreach ($f in $allowFiles) {
        $srcFile = Join-Path $SourceDir $f
        if (Test-Path -LiteralPath $srcFile) {
            Copy-Item -LiteralPath $srcFile -Destination (Join-Path $DestDir $f) -Force
        }
    }

    $robocopy = Get-Command robocopy.exe -ErrorAction SilentlyContinue
    foreach ($d in $allowDirs) {
        $srcSub = Join-Path $SourceDir $d
        if (-not (Test-Path -LiteralPath $srcSub)) { continue }
        $dstSub = Join-Path $DestDir $d
        if ($null -ne $robocopy) {
            $argsList = @($srcSub, $dstSub, "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/XD") + $excludeDirs + @("/XF", ".env", ".env.*")
            & robocopy.exe @argsList | Out-Null
            if ($LASTEXITCODE -ge 8) {
                throw "Failed to copy '$d' from local checkout (robocopy exit code $LASTEXITCODE)."
            }
            $global:LASTEXITCODE = 0
        } else {
            Copy-Item -LiteralPath $srcSub -Destination $dstSub -Recurse -Force
        }
    }
}

function Stop-ManagedServers {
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
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

function buildEnv() {
  const env = { ...process.env };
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

    $cmdPath = Join-Path $binDir "career-arsenal.cmd"
    $cmdContent = "@echo off`r`nnode `"%~dp0career-arsenal.mjs`" %*`r`n"
    Write-Utf8NoBom -Path $cmdPath -Content $cmdContent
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

    $meta = $null
    $recordedData = ""
    $recordedAddedPath = $false
    if (Test-Path -LiteralPath $InstallRoot) {
        $meta = Read-InstallMeta $InstallRoot
        if ($null -eq $meta) {
            throw "Refusing to delete $($InstallRoot): it does not appear to be a Career Arsenal installation (install-meta.json missing)."
        }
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

    if (Test-SameOrNestedPath $InstallRoot $UserDataDir) {
        throw "Refusing to uninstall because install directory ($InstallRoot) and user data directory ($UserDataDir) overlap."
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
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ((Test-Path -LiteralPath $appDir) -and ($null -ne $nodeCmd)) {
        Write-Info "Stopping Career Arsenal if it is running..."
        Stop-ManagedServers -AppDir $appDir -UserDataDir $UserDataDir -NodeExe $nodeCmd.Source
    }

    if (Test-Path -LiteralPath $InstallRoot) {
        Remove-Item -LiteralPath $InstallRoot -Recurse -Force
        Write-Ok "Removed app files: $InstallRoot"
    } else {
        Write-Info "App directory not found at $InstallRoot (already removed)."
    }

    if ($null -ne $meta -and -not $SkipShortcut -and -not [string]::IsNullOrWhiteSpace($LinkPath) -and (Test-Path -LiteralPath $LinkPath)) {
        Remove-Item -LiteralPath $LinkPath -Force
        Write-Ok "Removed Start Menu shortcut: $LinkPath"
    }

    $binDir = Join-Path $InstallRoot "bin"
    if (-not $SkipPath -and $recordedAddedPath) {
        [void](Update-UserPath -Entry $binDir -Action "Remove")
    }

    if ($shouldPurge) {
        Remove-Item -LiteralPath $UserDataDir -Recurse -Force
        Write-Ok "Permanently removed user data: $UserDataDir"
    } elseif (-not $DoPurge) {
        Write-Info "User data was kept at: $UserDataDir"
        Write-Info "To delete user data too, run again with -Uninstall -Purge."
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

    $nodeTools = Resolve-NodeTools
    if ($null -eq $nodeTools) {
        $script:ExitCode = 1
        return
    }

    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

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
            $apiHeaders = Get-GitHubHeaders -IncludeAuth $true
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
            Invoke-WebRequest -Uri ([string]$rel.zipball_url) -Headers (Get-GitHubHeaders -IncludeAuth $false) -OutFile $zipPath -UseBasicParsing

            $checksumAsset = $null
            if ($rel.assets) {
                $assetList = if ($rel.assets -is [System.Array]) { $rel.assets } else { @($rel.assets) }
                foreach ($a in $assetList) {
                    if ($null -ne $a -and ([string]$a.name -match "^(SHA256SUMS(\.txt)?|checksums\.txt)$")) {
                        $checksumAsset = $a
                        break
                    }
                }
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
        Write-Utf8NoBom -Path (Join-Path $stageSrc "engine\.career-ops-data") -Content ($resolvedDataDir + "`n")

        $appDir = Join-Path $resolvedInstallDir "app"
        $appBackup = Join-Path $resolvedInstallDir (".app.prev-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        $prevDataForStop = if ($null -ne $existingMeta -and $existingMeta.PSObject.Properties["dataDir"] -and -not [string]::IsNullOrWhiteSpace([string]$existingMeta.dataDir)) {
            Resolve-NormalizedPath ([string]$existingMeta.dataDir)
        } else {
            $resolvedDataDir
        }
        $wasUpgrade = Test-Path -LiteralPath $appDir

        if ($wasUpgrade) {
            Stop-ManagedServers -AppDir $appDir -UserDataDir $prevDataForStop -NodeExe $nodeTools.NodeExe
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
                }
            }

            $meta = [ordered]@{
                app          = "career-arsenal"
                version      = $resolvedVersion
                source       = $sourceDesc
                installDir   = $resolvedInstallDir
                dataDir      = $resolvedDataDir
                shortcutPath = if ($NoShortcut) { "" } else { $resolvedShortcutPath }
                addedPath    = $addedPath
                installedAt  = (Get-Date).ToUniversalTime().ToString("o")
            }
            $metaPath = Join-Path $resolvedInstallDir "install-meta.json"
            Write-Utf8NoBom -Path $metaPath -Content (($meta | ConvertTo-Json -Depth 4) + "`n")
        } catch {
            if ($wasUpgrade -and (Test-Path -LiteralPath $appBackup)) {
                if (Test-Path -LiteralPath $appDir) {
                    Remove-Item -LiteralPath $appDir -Recurse -Force -ErrorAction SilentlyContinue
                }
                Move-Item -LiteralPath $appBackup -Destination $appDir -ErrorAction SilentlyContinue
            }
            throw
        }

        if (Test-Path -LiteralPath $appBackup) {
            Remove-Item -LiteralPath $appBackup -Recurse -Force -ErrorAction SilentlyContinue
        }

        # Create user data dir and mark it as installer-created ONLY if newly created or empty.
        $dataMarker = Join-Path $resolvedDataDir ".career-arsenal-data"
        if (-not (Test-Path -LiteralPath $resolvedDataDir)) {
            New-Item -ItemType Directory -Path $resolvedDataDir -Force | Out-Null
            Write-Utf8NoBom -Path $dataMarker -Content "career-arsenal-data`n"
        } elseif (@(Get-ChildItem -LiteralPath $resolvedDataDir -Force -ErrorAction SilentlyContinue).Count -eq 0) {
            Write-Utf8NoBom -Path $dataMarker -Content "career-arsenal-data`n"
        }

        $cmdPath = Join-Path $binDir "career-arsenal.cmd"
        if (-not $NoShortcut -and -not [string]::IsNullOrWhiteSpace($resolvedShortcutPath)) {
            $iconPath = Join-Path $appDir "arsenal\assets\icons\career-arsenal.ico"
            try {
                Write-StartMenuShortcut -LinkPath $resolvedShortcutPath -TargetCmd $cmdPath -WorkingDir $appDir -IconPath $iconPath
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
            & $nodeTools.NodeExe (Join-Path $appDir "arsenal\scripts\demo.ts") | Out-Host
            if ($LASTEXITCODE -ne 0) {
                $script:ExitCode = [int]$LASTEXITCODE
            }
        }
    } finally {
        if (Test-Path -LiteralPath $workDir) {
            Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

$script:ExitCode = 0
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
}
