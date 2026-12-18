$BASE = "http://localhost:3099"
$TS = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
$A_RAW = "+234991" + ($TS % 1000000).ToString("D6")
$B_RAW = "+234992" + ($TS % 1000000).ToString("D6")
$A_ENC = [uri]::EscapeDataString($A_RAW)
$B_ENC = [uri]::EscapeDataString($B_RAW)

Write-Output "Merchant A: $A_RAW  ($A_ENC)"
Write-Output "Merchant B: $B_RAW  ($B_ENC)"

function Chat {
    param([string]$phone, [string]$body)
    try {
        $r = Invoke-RestMethod -Uri "$BASE/api/chat?phone=$phone" -Method POST -ContentType "application/json" -Body $body -ErrorAction Stop
        return $r.bodyText
    } catch {
        $resp = $_.ErrorDetails.Message
        if ($resp) { return "ERROR: $resp" }
        return "ERROR: $_"
    }
}

Write-Output ""
Write-Output "=== MERCHANT A ONBOARDING ==="

$t = Chat $A_ENC '{"text":"Hello"}'
Write-Output ("A1 Hello            -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $A_ENC '{"text":"Amaka Obi"}'
Write-Output ("A2 Name: Amaka Obi  -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $A_ENC '{"text":"Amaka Provisions"}'
Write-Output ("A3 Shop             -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $A_ENC '{"text":"Alaba Market, Lagos"}'
Write-Output ("A4 Location         -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

Write-Output ""
Write-Output "=== MERCHANT A SALE ==="

$t = Chat $A_ENC '{"buttonId":"SALE_NEW"}'
Write-Output ("A5 SALE_NEW         -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $A_ENC '{"text":"2 RICE-PAINT"}'
Write-Output ("A6 2 RICE-PAINT     -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $A_ENC '{"buttonId":"PAY:CASH"}'
Write-Output ("A7 PAY:CASH         -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $A_ENC '{"buttonId":"SALE_CONFIRM"}'
Write-Output ("A8 SALE_CONFIRM     -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

Write-Output ""
Write-Output "=== MERCHANT B ONBOARDING ==="

$t = Chat $B_ENC '{"text":"Hello"}'
Write-Output ("B1 Hello            -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $B_ENC '{"text":"Bello Yusuf"}'
Write-Output ("B2 Name: Bello Yusuf-> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $B_ENC '{"text":"Bello Grains Store"}'
Write-Output ("B3 Shop             -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $B_ENC '{"text":"Kofar Wambai, Kano"}'
Write-Output ("B4 Location         -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

$t = Chat $B_ENC '{"buttonId":"MENU_TALLY"}'
Write-Output ("B5 MENU_TALLY       -> " + ($t -replace "`n", " | ").Substring(0, [Math]::Min(80, $t.Length)))

Write-Output ""
Write-Output "=== B STATE (RICE-PAINT stock) ==="

$state = Invoke-RestMethod -Uri "$BASE/api/state?phone=$B_ENC" -Method GET
$riceStock = ($state.products | Where-Object { $_.sku -eq "RICE-PAINT" }).stock
Write-Output "B RICE-PAINT stock: $riceStock"

Write-Output ""
Write-Output "=== PHONES USED ==="
Write-Output "A: $A_RAW"
Write-Output "B: $B_RAW"
