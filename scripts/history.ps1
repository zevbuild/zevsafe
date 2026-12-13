<#
.SYNOPSIS
    Release history, comparison, and live deployment inspector for ZevSafe.
.DESCRIPTION
    Lists sequential vYYYY.MM.DD.N release tags (or all tags with -All),
    inspects tag metadata and embedded version.json, compares tags/refs,
    and checks live deployed version.json on Cloudflare Pages.
#>

[CmdletBinding()]
param(
    [string]$Tag = '',
    [string]$CompareWith = '',
    [switch]$CheckLive,
    [string]$LiveUrl = 'https://zevsafe.pages.dev/version.json',
    [switch]$All
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'lib\release-common.ps1')

function Get-LocalVersionJson {
    param([string]$RepoRoot)

    $path = Join-Path $RepoRoot 'version.json'
    if (-not [System.IO.File]::Exists($path)) {
        return $null
    }
    try {
        $raw = Read-Utf8Text -Path $path
        return ($raw | ConvertFrom-Json)
    }
    catch {
        return $null
    }
}

function Show-TagDetails {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$TargetTag
    )

    $resolved = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', '--verify', "refs/tags/$TargetTag") -Capture -AllowFailure
    if ([string]::IsNullOrWhiteSpace($resolved)) {
        throw "Tag '$TargetTag' not found in local repository."
    }

    $objType = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('cat-file', '-t', "refs/tags/$TargetTag") -Capture).Trim()
    $commitSha = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', "$TargetTag^{commit}") -Capture).Trim()
    $metaRaw = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @(
        'for-each-ref',
        '--format=%(creatordate:iso8601)|%(taggername)|%(subject)',
        "refs/tags/$TargetTag"
    ) -Capture).Trim()
    $metaParts = $metaRaw -split '\|', 3
    $tagDate = if ($metaParts.Count -ge 1) { $metaParts[0] } else { '' }
    $tagger = if ($metaParts.Count -ge 2 -and -not [string]::IsNullOrWhiteSpace($metaParts[1])) { $metaParts[1] } else { '(lightweight/commit)' }
    $subject = if ($metaParts.Count -ge 3) { $metaParts[2] } else { '' }

    $commitSubject = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('log', '-1', '--format=%s', $commitSha) -Capture).Trim()

    Write-Host ''
    Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host "  Release Tag Details: $TargetTag" -ForegroundColor White
    Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host "  Type          : $objType"
    Write-Host "  Date          : $tagDate"
    Write-Host "  Tagger        : $tagger"
    Write-Host "  Tag Subject   : $subject"
    Write-Host "  Commit SHA    : $commitSha"
    Write-Host "  Commit Msg    : $commitSubject"

    $verJsonRaw = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('show', "${TargetTag}:version.json") -Capture -AllowFailure
    if ([string]::IsNullOrWhiteSpace($verJsonRaw)) {
        Write-Host ''
        Write-Host "  version.json  : (not present in $TargetTag)" -ForegroundColor Yellow
    }
    else {
        Write-Host ''
        Write-Host '  Embedded version.json:' -ForegroundColor Cyan
        try {
            $verObj = $verJsonRaw | ConvertFrom-Json
            Write-Host "    tag        : $($verObj.tag)"
            Write-Host "    branch     : $($verObj.branch)"
            Write-Host "    commit     : $($verObj.commit)"
            Write-Host "    releasedAt : $($verObj.releasedAt)"
            Write-Host "    summary    : $($verObj.summary)"
        }
        catch {
            Write-Host $verJsonRaw
        }
    }
    Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
}

function Show-RefComparison {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$LeftRef,
        [Parameter(Mandatory = $true)][string]$RightRef
    )

    $leftSha = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', '--verify', "$LeftRef^{commit}") -Capture -AllowFailure
    if ([string]::IsNullOrWhiteSpace($leftSha)) {
        throw "Reference '$LeftRef' could not be resolved to a commit."
    }
    $rightSha = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', '--verify', "$RightRef^{commit}") -Capture -AllowFailure
    if ([string]::IsNullOrWhiteSpace($rightSha)) {
        throw "Reference '$RightRef' could not be resolved to a commit."
    }

    Write-Host ''
    Write-Host '===============================================================' -ForegroundColor Cyan
    Write-Host "  Comparison: $LeftRef -> $RightRef" -ForegroundColor Cyan
    Write-Host '===============================================================' -ForegroundColor Cyan
    Write-Host "  Left  ($LeftRef)  : $($leftSha.Trim())"
    Write-Host "  Right ($RightRef) : $($rightSha.Trim())"

    $forwardLog = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('log', '--oneline', "$LeftRef..$RightRef") -Capture
    $forwardLines = @($forwardLog -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })

    Write-Host ''
    if ($forwardLines.Count -gt 0) {
        Write-Host "  Commits in $RightRef not in $LeftRef ($($forwardLines.Count)):" -ForegroundColor Green
        foreach ($line in $forwardLines) {
            Write-Host "    $line"
        }
    }
    else {
        $reverseLog = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('log', '--oneline', "$RightRef..$LeftRef") -Capture
        $reverseLines = @($reverseLog -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($reverseLines.Count -gt 0) {
            Write-Host "  Commits in $LeftRef not in $RightRef ($($reverseLines.Count)):" -ForegroundColor Yellow
            foreach ($line in $reverseLines) {
                Write-Host "    $line"
            }
        }
        else {
            Write-Host '  No commit difference between refs.' -ForegroundColor Gray
        }
    }

    Write-Host ''
    Write-Host "  File diff stat ($LeftRef -> $RightRef):" -ForegroundColor Cyan
    $diffStat = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('diff', '--stat', $LeftRef, $RightRef) -Capture
    if ([string]::IsNullOrWhiteSpace($diffStat)) {
        Write-Host '    (no file differences)' -ForegroundColor Gray
    }
    else {
        foreach ($line in ($diffStat -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })) {
            Write-Host "    $line"
        }
    }
}

function Show-LiveVersionCheck {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [Parameter(Mandatory = $true)][string]$Url
    )

    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    }
    catch {
        # Ignore on platforms where SecurityProtocol is managed automatically
    }

    $epoch = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $sep = if ($Url.Contains('?')) { '&' } else { '?' }
    $requestUrl = "$Url${sep}t=$epoch"

    Write-Host ''
    Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host "  Live Deployment Check: $Url" -ForegroundColor Cyan
    Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan

    $headers = @{
        'Cache-Control' = 'no-cache'
        'Pragma'        = 'no-cache'
    }

    $response = $null
    try {
        $response = Invoke-WebRequest -Uri $requestUrl -Headers $headers -UseBasicParsing -TimeoutSec 15
    }
    catch {
        $statusCode = $null
        if ($null -ne $_.Exception.Response) {
            try {
                $statusCode = [int]$_.Exception.Response.StatusCode
            }
            catch {
                $statusCode = $null
            }
        }

        if ($statusCode -eq 404) {
            Write-Host "  [WARN] Live version.json returned HTTP 404 (not yet deployed at $Url)." -ForegroundColor Yellow
            Write-Host '  Run a release via .\scripts\release.cmd to publish version.json.' -ForegroundColor Gray
            Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
            return
        }

        Write-Host "  [WARN] Unable to reach live endpoint ($Url): $($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
        return
    }

    try {
        $live = $response.Content | ConvertFrom-Json
    }
    catch {
        Write-Host "  [WARN] Live response from $Url is not valid JSON." -ForegroundColor Yellow
        Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
        return
    }

    Write-Host "  Live tag        : $($live.tag)" -ForegroundColor Green
    Write-Host "  Live branch     : $($live.branch)"
    Write-Host "  Live commit     : $($live.commit)"
    Write-Host "  Live releasedAt : $($live.releasedAt)"
    Write-Host "  Live summary    : $($live.summary)"

    $localVer = Get-LocalVersionJson -RepoRoot $RepoRoot
    $headSha = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', 'HEAD') -Capture).Trim()
    $latestTagRaw = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('for-each-ref', '--sort=-creatordate', '--count=1', '--format=%(refname:short)', 'refs/tags/v[0-9][0-9][0-9][0-9].*') -Capture -AllowFailure
    $latestLocalTag = if ($null -eq $latestTagRaw) { '' } else { $latestTagRaw.Trim() }

    Write-Host ''
    Write-Host '  Local Comparison:' -ForegroundColor Cyan
    Write-Host "    Local HEAD    : $headSha"
    if (-not [string]::IsNullOrWhiteSpace($latestLocalTag)) {
        Write-Host "    Latest Tag    : $latestLocalTag"
    }
    if ($null -ne $localVer) {
        Write-Host "    Local version : $($localVer.tag) (base commit $($localVer.commit))"
        if ($live.tag -eq $localVer.tag) {
            Write-Host '    Status        : Live deployment matches local version.json tag.' -ForegroundColor Green
        }
        else {
            Write-Host "    Status        : Live ($($live.tag)) differs from local version.json ($($localVer.tag))." -ForegroundColor Yellow
        }
    }
    Write-Host '---------------------------------------------------------------' -ForegroundColor Cyan
}

function Show-ReleaseHistoryTable {
    param(
        [Parameter(Mandatory = $true)][string]$RepoRoot,
        [switch]$IncludeLegacy
    )

    $raw = Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @(
        'for-each-ref',
        '--sort=-creatordate',
        '--format=%(refname:short)|%(creatordate:short)|%(objectname:short)|%(contents:subject)',
        'refs/tags'
    ) -Capture

    $fatherTags = New-Object 'System.Collections.Generic.List[object]'
    $legacyTags = New-Object 'System.Collections.Generic.List[object]'

    foreach ($line in ($raw -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $parts = $line -split '\|', 4
        if ($parts.Count -lt 4) { continue }
        $tName = $parts[0].Trim()
        $row = [PSCustomObject]@{
            Tag      = $tName
            Date     = $parts[1].Trim()
            Commit   = $parts[2].Trim()
            Summary  = $parts[3].Trim()
            IsFather = ($tName -match '^v\d{4}\.\d{2}\.\d{2}\.\d+$')
        }
        if ($row.IsFather) {
            [void]$fatherTags.Add($row)
        }
        else {
            [void]$legacyTags.Add($row)
        }
    }

    $rows = New-Object 'System.Collections.Generic.List[object]'
    foreach ($r in $fatherTags) { [void]$rows.Add($r) }
    if ($IncludeLegacy) {
        foreach ($r in $legacyTags) { [void]$rows.Add($r) }
    }

    Write-Host ''
    Write-Host '===============================================================' -ForegroundColor Cyan
    Write-Host '  ZevSafe Release History' -ForegroundColor Cyan
    Write-Host '===============================================================' -ForegroundColor Cyan

    $localVer = Get-LocalVersionJson -RepoRoot $RepoRoot
    $branch = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', '--abbrev-ref', 'HEAD') -Capture).Trim()
    $headShort = (Invoke-Git -WorkingDirectory $RepoRoot -GitArgs @('rev-parse', '--short', 'HEAD') -Capture).Trim()
    Write-Host "  Current Branch : $branch ($headShort)"
    if ($null -ne $localVer) {
        Write-Host "  version.json   : $($localVer.tag) | $($localVer.releasedAt) | $($localVer.summary)"
    }
    else {
        Write-Host '  version.json   : (not present in working tree)' -ForegroundColor Yellow
    }

    Write-Host ''
    if ($rows.Count -eq 0) {
        Write-Host '  No sequential Father-of-Main release tags (vYYYY.MM.DD.N) found yet.' -ForegroundColor Yellow
        if (-not $IncludeLegacy -and $legacyTags.Count -gt 0) {
            Write-Host "  ($($legacyTags.Count) legacy tag(s) exist; run with -All to display them.)" -ForegroundColor Gray
        }
    }
    else {
        Write-Host ("  {0,-4} {1,-18} {2,-12} {3,-10} {4}" -f '#', 'Tag', 'Date', 'Ref', 'Summary') -ForegroundColor White
        Write-Host ('  ' + ('-' * 74)) -ForegroundColor DarkGray
        for ($i = 0; $i -lt $rows.Count; $i++) {
            $r = $rows[$i]
            Write-Host ("  {0,-4} {1,-18} {2,-12} {3,-10} {4}" -f ($i + 1), $r.Tag, $r.Date, $r.Commit, $r.Summary)
        }
        if (-not $IncludeLegacy -and $legacyTags.Count -gt 0) {
            Write-Host ''
            Write-Host "  Tip: $($legacyTags.Count) legacy tag(s) omitted. Pass -All to include them." -ForegroundColor Gray
        }
    }
    Write-Host ''
}

function Main {
    $repoRoot = Get-RepoRoot -StartPath (Split-Path $PSScriptRoot -Parent)

    if (-not [string]::IsNullOrWhiteSpace($CompareWith)) {
        $left = if ([string]::IsNullOrWhiteSpace($Tag)) { 'HEAD' } else { $Tag.Trim() }
        Show-RefComparison -RepoRoot $repoRoot -LeftRef $left -RightRef $CompareWith.Trim()
        if ($CheckLive) {
            Show-LiveVersionCheck -RepoRoot $repoRoot -Url $LiveUrl
        }
        return
    }

    if (-not [string]::IsNullOrWhiteSpace($Tag)) {
        Show-TagDetails -RepoRoot $repoRoot -TargetTag $Tag.Trim()
        if ($CheckLive) {
            Show-LiveVersionCheck -RepoRoot $repoRoot -Url $LiveUrl
        }
        return
    }

    if ($CheckLive) {
        Show-LiveVersionCheck -RepoRoot $repoRoot -Url $LiveUrl
        return
    }

    Show-ReleaseHistoryTable -RepoRoot $repoRoot -IncludeLegacy:$All
}

try {
    Main
}
catch {
    Write-Host ''
    Write-Host "[ERROR] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
