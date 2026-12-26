<#
.SYNOPSIS
    Shared helper functions for ZevSafe Father-of-Main release, rollback, and history scripts.
.DESCRIPTION
    Compatible with Windows PowerShell 5.1 and PowerShell 7+.
    Writes all files as UTF-8 without BOM.
#>

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,
        [Parameter(Mandatory = $true)]
        [string]$Content
    )

    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Read-Utf8Text {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
    return [System.IO.File]::ReadAllText($Path, $utf8NoBom)
}

function ConvertTo-WindowsCommandLineArg {
    param(
        [AllowEmptyString()]
        [string]$Arg
    )

    if ($null -eq $Arg -or $Arg.Length -eq 0) {
        return '""'
    }

    if ($Arg -notmatch '[\s"]') {
        return $Arg
    }

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    $backslashCount = 0

    for ($i = 0; $i -lt $Arg.Length; $i++) {
        $ch = $Arg[$i]
        if ($ch -eq '\') {
            $backslashCount++
        }
        elseif ($ch -eq '"') {
            [void]$sb.Append('\', ($backslashCount * 2) + 1)
            [void]$sb.Append('"')
            $backslashCount = 0
        }
        else {
            if ($backslashCount -gt 0) {
                [void]$sb.Append('\', $backslashCount)
                $backslashCount = 0
            }
            [void]$sb.Append($ch)
        }
    }

    if ($backslashCount -gt 0) {
        [void]$sb.Append('\', $backslashCount * 2)
    }

    [void]$sb.Append('"')
    return $sb.ToString()
}

function Invoke-Git {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true, Position = 0)]
        [string[]]$GitArgs,
        [string]$WorkingDirectory = '',
        [switch]$Capture,
        [switch]$AllowFailure,
        [switch]$Quiet
    )

    $effectiveArgs = New-Object 'System.Collections.Generic.List[string]'
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
        [void]$effectiveArgs.Add('-C')
        [void]$effectiveArgs.Add($WorkingDirectory)
    }
    foreach ($a in $GitArgs) {
        [void]$effectiveArgs.Add($a)
    }

    if ($Capture -or $Quiet) {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = 'git'
        $escapedArgs = @()
        foreach ($arg in $effectiveArgs) {
            $escapedArgs += (ConvertTo-WindowsCommandLineArg -Arg $arg)
        }
        $psi.Arguments = $escapedArgs -join ' '
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        [void]$proc.Start()

        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $proc.WaitForExit()
        [System.Threading.Tasks.Task]::WaitAll(@($stdoutTask, $stderrTask))

        $exitCode = $proc.ExitCode
        $stdout = $stdoutTask.Result
        $stderr = $stderrTask.Result

        if ($exitCode -ne 0) {
            if ($AllowFailure) {
                return $null
            }
            $cmdPreview = 'git ' + ($effectiveArgs -join ' ')
            $errDetail = if ([string]::IsNullOrWhiteSpace($stderr)) { $stdout } else { $stderr }
            throw "Git command failed (exit $exitCode): $cmdPreview`n$($errDetail.Trim())"
        }

        if ($Capture) {
            return $stdout
        }
        return
    }

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & git @effectiveArgs | Out-Host
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevEap
    }

    if ($exitCode -ne 0) {
        if ($AllowFailure) {
            return
        }
        $cmdPreview = 'git ' + ($effectiveArgs -join ' ')
        throw "Git command failed (exit $exitCode): $cmdPreview"
    }
}

function Get-RepoRoot {
    param(
        [string]$StartPath = ''
    )

    if ([string]::IsNullOrWhiteSpace($StartPath)) {
        $StartPath = (Get-Location).Path
    }

    $raw = Invoke-Git -WorkingDirectory $StartPath -GitArgs @('rev-parse', '--show-toplevel') -Capture
    $trimmed = $raw.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) {
        throw 'Failed to resolve Git repository root.'
    }

    return [System.IO.Path]::GetFullPath($trimmed)
}

function Assert-MainBranchSynced {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot
    )

    $branch = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', '--abbrev-ref', 'HEAD') -Capture).Trim()
    if ($branch -ne 'main') {
        throw "Operation must run on branch 'main', but HEAD is currently on '$branch'."
    }

    Write-Host '[git] Fetching origin main and tags...' -ForegroundColor Cyan
    Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('fetch', 'origin', 'main', '--tags')

    $countsRaw = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-list', '--left-right', '--count', 'HEAD...origin/main') -Capture).Trim()
    $parts = @($countsRaw -split '\s+' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($parts.Count -lt 2) {
        throw "Unexpected output from 'git rev-list --left-right --count HEAD...origin/main': '$countsRaw'"
    }

    $ahead = [int]$parts[0]
    $behind = [int]$parts[1]

    if ($ahead -gt 0 -and $behind -gt 0) {
        throw "Local 'main' has diverged from 'origin/main' ($ahead commit(s) ahead, $behind commit(s) behind). Reconcile manually before releasing."
    }
    if ($behind -gt 0) {
        throw "Local 'main' is behind 'origin/main' by $behind commit(s). Pull/fast-forward first (git pull --ff-only origin main)."
    }

    return [PSCustomObject]@{
        Branch = $branch
        Ahead  = $ahead
        Behind = $behind
    }
}

function Get-NextReleaseTag {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot,
        [datetime]$Date = (Get-Date),
        [switch]$SkipRemoteQuery
    )

    $datePrefix = $Date.ToString('yyyy.MM.dd')
    $pattern = '^v' + [regex]::Escape($datePrefix) + '\.(\d+)$'

    $allTags = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::Ordinal)

    $localRaw = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('tag', '-l') -Capture
    if ($null -ne $localRaw) {
        foreach ($line in ($localRaw -split "`r?`n")) {
            $tag = $line.Trim()
            if (-not [string]::IsNullOrEmpty($tag)) {
                [void]$allTags.Add($tag)
            }
        }
    }

    if (-not $SkipRemoteQuery) {
        $remoteRaw = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('ls-remote', '--tags', 'origin') -Capture -AllowFailure
        if ($null -ne $remoteRaw) {
            foreach ($line in ($remoteRaw -split "`r?`n")) {
                if ($line -match 'refs/tags/([^\s^]+)') {
                    $tag = $Matches[1].Trim()
                    if (-not [string]::IsNullOrEmpty($tag)) {
                        [void]$allTags.Add($tag)
                    }
                }
            }
        }
    }

    $maxSeq = 0
    foreach ($tag in $allTags) {
        if ($tag -match $pattern) {
            $seq = [int]$Matches[1]
            if ($seq -gt $maxSeq) {
                $maxSeq = $seq
            }
        }
    }

    return "v$datePrefix.$($maxSeq + 1)"
}

function Invoke-NodeScript {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot,
        [Parameter(Mandatory = $true)]
        [string[]]$NodeArgs,
        [Parameter(Mandatory = $true)]
        [string]$Label
    )

    Write-Host "[audit] Running $Label (node $($NodeArgs -join ' '))..." -ForegroundColor Cyan
    Push-Location $RepoRoot
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        & node @NodeArgs | Out-Host
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $prevEap
        Pop-Location
    }

    if ($exitCode -ne 0) {
        throw "Audit step '$Label' failed with exit code $exitCode."
    }
}

function Invoke-PreReleaseAudit {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot,
        [switch]$AllowMissingTools
    )

    $steps = @(
        @{ RelPath = 'test/run-all.js'; Args = @('test/run-all.js', '--core'); Label = 'Core regression suite' },
        @{ RelPath = 'tools/build-sw.js'; Args = @('tools/build-sw.js', '--check'); Label = 'Service Worker sync check' },
        @{ RelPath = 'tools/build-dist.js'; Args = @('tools/build-dist.js'); Label = 'Production dist build' },
        @{ RelPath = 'test/security/test-security-csp-audit.js'; Args = @('test/security/test-security-csp-audit.js'); Label = 'Security CSP & headers audit' },
        @{ RelPath = 'test/pwa/test-dist-completeness.js'; Args = @('test/pwa/test-dist-completeness.js'); Label = 'Distribution completeness check' }
    )

    $executed = 0
    foreach ($step in $steps) {
        $fullPath = Join-Path $RepoRoot ($step.RelPath -replace '/', '\')
        if (-not [System.IO.File]::Exists($fullPath)) {
            if ($AllowMissingTools) {
                Write-Host "[audit] Skipping $($step.Label) ($($step.RelPath) not present in target tree)." -ForegroundColor Yellow
                continue
            }
            throw "Required audit script not found: $($step.RelPath)"
        }
        Invoke-NodeScript -RepoRoot $RepoRoot -NodeArgs $step.Args -Label $step.Label
        $executed++
    }

    if ($executed -eq 0 -and -not $AllowMissingTools) {
        throw 'No audit steps executed.'
    }
    Write-Host "[audit] All $executed verification step(s) passed." -ForegroundColor Green
}

function ConvertTo-JsonEscapedString {
    param(
        [AllowEmptyString()]
        [string]$Value
    )

    if ($null -eq $Value) {
        return '""'
    }

    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    for ($i = 0; $i -lt $Value.Length; $i++) {
        $ch = $Value[$i]
        $code = [int][char]$ch
        switch ($ch) {
            '"'  { [void]$sb.Append('\"'); break }
            '\'  { [void]$sb.Append('\\'); break }
            "`b" { [void]$sb.Append('\b'); break }
            "`f" { [void]$sb.Append('\f'); break }
            "`n" { [void]$sb.Append('\n'); break }
            "`r" { [void]$sb.Append('\r'); break }
            "`t" { [void]$sb.Append('\t'); break }
            default {
                if ($code -lt 32) {
                    [void]$sb.AppendFormat('\u{0:x4}', $code)
                }
                else {
                    [void]$sb.Append($ch)
                }
            }
        }
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Update-VersionJson {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot,
        [Parameter(Mandatory = $true)]
        [string]$Tag,
        [string]$Branch = 'main',
        [Parameter(Mandatory = $true)]
        [string]$Commit,
        [Parameter(Mandatory = $true)]
        [string]$Summary,
        [string]$ReleasedAt = ''
    )

    if ([string]::IsNullOrWhiteSpace($ReleasedAt)) {
        $ReleasedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    }

    $jsonLines = @(
        '{',
        ("  `"tag`": " + (ConvertTo-JsonEscapedString -Value $Tag) + ','),
        ("  `"branch`": " + (ConvertTo-JsonEscapedString -Value $Branch) + ','),
        ("  `"commit`": " + (ConvertTo-JsonEscapedString -Value $Commit) + ','),
        ("  `"releasedAt`": " + (ConvertTo-JsonEscapedString -Value $ReleasedAt) + ','),
        ("  `"summary`": " + (ConvertTo-JsonEscapedString -Value $Summary)),
        '}'
    )
    $jsonText = ($jsonLines -join "`n") + "`n"

    $versionPath = Join-Path $RepoRoot 'version.json'
    Write-Utf8NoBom -Path $versionPath -Content $jsonText
    Write-Host "[sync] Updated version.json -> $Tag" -ForegroundColor Green
}

function Sync-ServiceWorkerVersion {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot,
        [Parameter(Mandatory = $true)]
        [string]$Tag,
        [switch]$SkipBuildSw
    )

    $swPath = Join-Path $RepoRoot 'sw.js'
    if (-not [System.IO.File]::Exists($swPath)) {
        Write-Host '[sync] sw.js not found; skipping Service Worker version sync.' -ForegroundColor Yellow
        return $false
    }

    $swContent = Read-Utf8Text -Path $swPath
    $cacheVersion = "zevsafe-$Tag"
    $updated = $swContent

    $hasVersionConst = $updated -match '(?m)^\s*const\s+VERSION\s*='
    $hasAppVersionConst = $updated -match '(?m)^\s*const\s+APP_VERSION\s*='
    $hasCacheVersionConst = $updated -match '(?m)^\s*const\s+CACHE_VERSION\s*='

    if ($hasVersionConst) {
        $updated = [regex]::Replace(
            $updated,
            '(?m)^(\s*const\s+VERSION\s*=\s*)[''"][^''"]*[''"](;.*)$',
            "`${1}'$Tag'`${2}"
        )
    }
    else {
        Write-Host '[sync] Warning: const VERSION not found in sw.js; leaving VERSION unchanged.' -ForegroundColor Yellow
    }

    if ($hasAppVersionConst) {
        $updated = [regex]::Replace(
            $updated,
            '(?m)^(\s*const\s+APP_VERSION\s*=\s*)[''"][^''"]*[''"](;.*)$',
            "`${1}'$Tag'`${2}"
        )
    }

    if ($hasCacheVersionConst) {
        $updated = [regex]::Replace(
            $updated,
            '(?m)^(\s*const\s+CACHE_VERSION\s*=\s*)[''"][^''"]*[''"](;.*)$',
            "`${1}'$cacheVersion'`${2}"
        )
    }
    else {
        Write-Host '[sync] Warning: const CACHE_VERSION not found in sw.js; leaving CACHE_VERSION unchanged.' -ForegroundColor Yellow
    }

    if ($updated -ne $swContent) {
        Write-Utf8NoBom -Path $swPath -Content $updated
        Write-Host "[sync] Updated sw.js -> VERSION='$Tag', APP_VERSION='$Tag', CACHE_VERSION='$cacheVersion'" -ForegroundColor Green
    }

    $buildSwPath = Join-Path $RepoRoot 'tools\build-sw.js'
    if (-not $SkipBuildSw -and [System.IO.File]::Exists($buildSwPath)) {
        Invoke-NodeScript -RepoRoot $RepoRoot -NodeArgs @('tools/build-sw.js') -Label 'Service Worker manifest refresh'
    }

    return $true
}

function Prepend-ChangelogEntry {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot,
        [Parameter(Mandatory = $true)]
        [string]$Tag,
        [Parameter(Mandatory = $true)]
        [string]$Summary,
        [string]$Date = ''
    )

    if ([string]::IsNullOrWhiteSpace($Date)) {
        $Date = (Get-Date).ToString('yyyy-MM-dd')
    }

    $changelogPath = Join-Path $RepoRoot 'CHANGELOG.md'
    $newline = "`n"

    if ([System.IO.File]::Exists($changelogPath)) {
        $existing = Read-Utf8Text -Path $changelogPath
        if ($existing.Contains("`r`n")) {
            $newline = "`r`n"
        }

        $entryBlock = "## [$Tag] - $Date$newline$newline- $Summary"
        $headerRegex = [regex]'(?m)^#[ \t]+Changelog[ \t]*\r?$'
        $match = $headerRegex.Match($existing)

        if ($match.Success) {
            $afterHeaderIndex = $match.Index + $match.Length
            $before = $existing.Substring(0, $afterHeaderIndex).TrimEnd("`r", "`n")
            $after = $existing.Substring($afterHeaderIndex).TrimStart("`r", "`n")
            if ([string]::IsNullOrEmpty($after)) {
                $newContent = "$before$newline$newline$entryBlock$newline"
            }
            else {
                $newContent = "$before$newline$newline$entryBlock$newline$newline$after"
            }
        }
        else {
            $trimmed = $existing.TrimStart("`r", "`n")
            $newContent = "# Changelog$newline$newline$entryBlock$newline$newline$trimmed"
        }
    }
    else {
        $newContent = "# Changelog$newline$newline## [$Tag] - $Date$newline$newline- $Summary$newline"
    }

    Write-Utf8NoBom -Path $changelogPath -Content $newContent
    Write-Host "[sync] Prepended CHANGELOG.md entry for [$Tag]" -ForegroundColor Green
}

function ConvertTo-HtmlEncodedText {
    param(
        [AllowEmptyString()]
        [string]$Value
    )

    if ($null -eq $Value) {
        return ''
    }

    return [System.Net.WebUtility]::HtmlEncode($Value)
}

function Get-FileNewline {
    param(
        [AllowEmptyString()]
        [string]$Content
    )

    if ($null -ne $Content -and $Content.Contains("`r`n")) {
        return "`r`n"
    }
    return "`n"
}

function Sync-PortalVersionReferences {
    param(
        [Parameter(Mandatory = $true)]
        [string]$RepoRoot,
        [Parameter(Mandatory = $true)]
        [string]$Tag,
        [Parameter(Mandatory = $true)]
        [string]$Summary,
        [string]$Date = ''
    )

    if ([string]::IsNullOrWhiteSpace($Date)) {
        $Date = (Get-Date).ToString('yyyy-MM-dd')
    }

    $plainVersion = $Tag.TrimStart('v')
    $shieldsTag = $Tag -replace '-', '--'
    $safeSummary = ConvertTo-HtmlEncodedText -Value $Summary
    $safeTag = ConvertTo-HtmlEncodedText -Value $Tag

    $displayDate = $Date
    $parsedDate = [datetime]::MinValue
    if ([datetime]::TryParseExact($Date, 'yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::None, [ref]$parsedDate)) {
        $displayDate = $parsedDate.ToString('MMMM d, yyyy', [System.Globalization.CultureInfo]::InvariantCulture)
    }
    $safeDisplayDate = ConvertTo-HtmlEncodedText -Value $displayDate

    # Read SW APP_VERSION (synced to Father-of-Main tag) for README/PROJECT_MEMORY labels
    $swAppVersion = $Tag
    $swPath = Join-Path $RepoRoot 'sw.js'
    if ([System.IO.File]::Exists($swPath)) {
        $swText = Read-Utf8Text -Path $swPath
        if ($swText -match '(?m)^\s*const\s+APP_VERSION\s*=\s*[''"]([^''"]+)[''"]\s*;') {
            $swAppVersion = $Matches[1]
        }
    }

    # 1. index.html
    $indexPath = Join-Path $RepoRoot 'index.html'
    if ([System.IO.File]::Exists($indexPath)) {
        $text = Read-Utf8Text -Path $indexPath
        $updated = $text

        $updated = [regex]::Replace(
            $updated,
            '("softwareVersion"\s*:\s*")[^"]*(")',
            "`${1}$plainVersion`${2}",
            1
        )
        $updated = [regex]::Replace(
            $updated,
            '(title="View Release Changelog \()[^)]*(\)")',
            "`${1}$safeTag`${2}",
            1
        )
        $updated = [regex]::Replace(
            $updated,
            '(<span class="nav-badge-pill nav-badge-pill--muted">)[^<]*(</span>)',
            "`${1}$safeTag`${2}",
            1
        )
        $updated = [regex]::Replace(
            $updated,
            '(<a href="\./change-log/" class="mobile-nav-link">[\s\S]*?<span class="mn-badge">)[^<]*(</span>)',
            "`${1}$safeTag`${2}",
            1
        )
        $updated = [regex]::Replace(
            $updated,
            '(<a href="\./change-log/">Changelog \()[^)]*(\)</a>)',
            "`${1}$safeTag`${2}",
            1
        )
        $updated = [regex]::Replace(
            $updated,
            '(<a href="\./change-log/" class="footer-version-btn"[^>]*>)[^<]*(</a>)',
            "`${1}$safeTag`${2}",
            1
        )

        if ($updated -ne $text) {
            Write-Utf8NoBom -Path $indexPath -Content $updated
            Write-Host "[sync] Updated index.html -> $Tag" -ForegroundColor Green
        }
    }

    # 2. veracrypt/index.html
    $vcIndexPath = Join-Path $RepoRoot 'veracrypt\index.html'
    if ([System.IO.File]::Exists($vcIndexPath)) {
        $text = Read-Utf8Text -Path $vcIndexPath
        $updated = [regex]::Replace(
            $text,
            '("softwareVersion"\s*:\s*")[^"]*(")',
            "`${1}$plainVersion`${2}",
            1
        )
        if ($updated -ne $text) {
            Write-Utf8NoBom -Path $vcIndexPath -Content $updated
            Write-Host "[sync] Updated veracrypt/index.html -> $Tag" -ForegroundColor Green
        }
    }

    # 3. README.md
    $readmePath = Join-Path $RepoRoot 'README.md'
    if ([System.IO.File]::Exists($readmePath)) {
        $text = Read-Utf8Text -Path $readmePath
        $updated = $text

        $updated = [regex]::Replace(
            $updated,
            '\[!\[Release:[^\]]*\]\(https://img\.shields\.io/badge/Release-[^)]*\)\]\(CHANGELOG\.md\)',
            "[![Release: $Tag](https://img.shields.io/badge/Release-$shieldsTag-06b6d4?style=for-the-badge)](CHANGELOG.md)",
            1
        )
        $updated = [regex]::Replace(
            $updated,
            '(?m)^(> [^\r\n]*?\*\*Current release \u2014 `)[^`]+(`\s*\(SW internal `)[^`]+(`\):\*\*)',
            "`${1}$Tag`${2}$swAppVersion`${3}",
            1
        )

        if ($updated -ne $text) {
            Write-Utf8NoBom -Path $readmePath -Content $updated
            Write-Host "[sync] Updated README.md -> $Tag" -ForegroundColor Green
        }
    }

    # 4. PROJECT_MEMORY.md
    $memoryPath = Join-Path $RepoRoot 'PROJECT_MEMORY.md'
    if ([System.IO.File]::Exists($memoryPath)) {
        $text = Read-Utf8Text -Path $memoryPath
        $emDash = [char]0x2014
        $updated = [regex]::Replace(
            $text,
            '(?m)^> \*\*Web Portal Version:\*\* `[^`]+`[^\r\n]*\r?$',
            "> **Web Portal Version:** ``$Tag`` (Service Worker internal ``$swAppVersion``) $emDash **PRODUCTION RELEASE**  ",
            1
        )
        if ($updated -ne $text) {
            Write-Utf8NoBom -Path $memoryPath -Content $updated
            Write-Host "[sync] Updated PROJECT_MEMORY.md -> $Tag" -ForegroundColor Green
        }
    }

    # 5. change-log/index.html
    $clPath = Join-Path $RepoRoot 'change-log\index.html'
    if ([System.IO.File]::Exists($clPath)) {
        $text = Read-Utf8Text -Path $clPath
        $newline = Get-FileNewline -Content $text
        $updated = $text

        # Update hero stat Latest Version
        $updated = [regex]::Replace(
            $updated,
            '(<span class="cl-stat-val cl-stat-val--teal">)[^<]*(</span>)',
            "`${1}$safeTag`${2}",
            1
        )

        # Skip card prepend if this release tag card already exists (idempotent)
        $escapedTagAttr = [regex]::Escape("data-release-tag=`"$Tag`"")
        if ($updated -notmatch $escapedTagAttr) {
            # Demote existing cl-card--latest cards and remove their "Latest Release" badge
            $updated = $updated -replace 'class="cl-card cl-card--latest"', 'class="cl-card"'
            $updated = [regex]::Replace(
                $updated,
                '[ \t]*<span class="cl-badge cl-badge--latest">[^<]*Latest Release</span>\r?\n?',
                ''
            )

            $boxRule = ([string][char]0x2500) + ([string][char]0x2500)
            $emDash = [char]0x2014
            $rocketEmoji = [char]::ConvertFromUtf32(0x1F680)
            $cardLines = @(
                "",
                "            <!-- $boxRule RELEASE $safeTag $boxRule -->",
                "            <article class=`"cl-card cl-card--latest`" data-version=`"v2026`" data-release-tag=`"$safeTag`">",
                "                <div class=`"cl-marker`">$rocketEmoji</div>",
                "                <div class=`"cl-content`">",
                "                    <header class=`"cl-card-header`">",
                "                        <div class=`"cl-card-title-group`">",
                "                            <h2 class=`"cl-version-title`">$safeTag $emDash $safeSummary</h2>",
                "                            <span class=`"cl-badge cl-badge--latest`">Latest Release</span>",
                "                            <span class=`"cl-badge cl-badge--date`">$safeDisplayDate</span>",
                "                        </div>",
                "                        <div class=`"cl-tags`">",
                "                            <span class=`"cl-tag`">Release</span>",
                "                        </div>",
                "                    </header>",
                "                    <ul class=`"cl-bullets`">",
                "                        <li>",
                "                            <span class=`"cl-bullet cl-bullet--new`">Release</span>",
                "                            <div>",
                "                                <strong>${safeTag}:</strong> $safeSummary",
                "                            </div>",
                "                        </li>",
                "                    </ul>",
                "                </div>",
                "            </article>"
            )
            $cardBlock = ($cardLines -join $newline) + $newline

            $mainAnchor = '<main id="main-content" tabindex="-1" class="cl-timeline">'
            $anchorIdx = $updated.IndexOf($mainAnchor, [System.StringComparison]::Ordinal)
            if ($anchorIdx -ge 0) {
                $insertPos = $anchorIdx + $mainAnchor.Length
                $updated = $updated.Insert($insertPos, $newline + $cardBlock)
            }
            else {
                Write-Host '[sync] Warning: cl-timeline anchor not found in change-log/index.html; card not prepended.' -ForegroundColor Yellow
            }
        }

        if ($updated -ne $text) {
            Write-Utf8NoBom -Path $clPath -Content $updated
            Write-Host "[sync] Updated change-log/index.html -> $Tag" -ForegroundColor Green
        }
    }
}

function Confirm-ReleaseAction {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Prompt
    )

    $answer = Read-Host "$Prompt [y/N]"
    if ($null -eq $answer) {
        return $false
    }
    return ($answer.Trim() -match '^(y|yes)$')
}
