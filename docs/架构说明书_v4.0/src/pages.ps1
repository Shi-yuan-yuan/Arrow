$ErrorActionPreference = "Stop"
$path = "D:/Files/v5_build/manual_tmp.docx"
$outJson = "D:/Files/v5_build/pages.json"
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $doc = $word.Documents.Open($path, $false, $true)
    $list = New-Object System.Collections.ArrayList
    foreach ($p in $doc.Paragraphs) {
        $lv = $p.OutlineLevel
        if ($lv -le 2) {
            $t = $p.Range.Text
            $t = $t -replace "[\r\n\a\x07]", ""
            $t = $t.Trim()
            $pg = $p.Range.Information(3)
            [void]$list.Add([pscustomobject]@{ level = [int]$lv; text = $t; page = [int]$pg })
        }
    }
    $json = ConvertTo-Json -InputObject $list -Depth 3
    [System.IO.File]::WriteAllText($outJson, $json, (New-Object System.Text.UTF8Encoding($false)))
    $pages = $doc.ComputeStatistics(2)
    $words = $doc.ComputeStatistics(0)
    "HEADINGS=" + $list.Count
    "PAGES=" + $pages
    "WORDS=" + $words
    $doc.Close($false)
} finally {
    $word.Quit()
    [System.Runtime.Interopservices.Marshal]::ReleaseComObject($word) | Out-Null
}
