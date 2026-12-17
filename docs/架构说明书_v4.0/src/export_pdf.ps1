$ErrorActionPreference = "Stop"
$path = "D:/Files/v5_build/manual_tmp.docx"
$pdf = "D:/Files/v5_build/manual_tmp.pdf"
if (Test-Path $pdf) { Remove-Item $pdf -Force }
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
    $doc = $word.Documents.Open($path, $false, $true)
    $doc.ExportAsFixedFormat($pdf, 17)
    "EXPORTED " + (Test-Path $pdf)
    $doc.Close($false)
} finally {
    $word.Quit()
    [System.Runtime.Interopservices.Marshal]::ReleaseComObject($word) | Out-Null
}
