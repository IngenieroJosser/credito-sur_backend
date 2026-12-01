$BASE = "http://localhost:3001/api-credisur"
$TOKEN = $null

function Get-Health {
    return Invoke-RestMethod -Uri "$BASE/health" -TimeoutSec 10
}

function Write-Snap([string]$etiqueta) {
    $r = Get-Health
    $m = $r.memoria; $p = $r.pool
    Write-Host "[$etiqueta] RSS=$($m.rss)MB heap=$($m.heapUsed)MB anon=$($m.stat.anonMB)MB cg=$($m.contenedor.usadaMB)/512MB peak=$($m.contenedor.picaMB)MB pool.total=$($p.total) pool.wait=$($p.waiting)"
    return $r
}

function Run-Scenario([string]$id, [string]$nombre, [scriptblock]$fn) {
    Write-Host ""
    Write-Host "--- $id : $nombre ---"
    $antes = Write-Snap "antes"
    $t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    try { & $fn } catch { Write-Host "  ERROR: $_" }
    $ms = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $t0
    $despues = Write-Snap "despues"
    $dr = $despues.memoria.rss - $antes.memoria.rss
    $da = $despues.memoria.stat.anonMB - $antes.memoria.stat.anonMB
    Write-Host "RESULTADO ${ms}ms delta_rss=${dr}MB delta_anon=${da}MB"
}

Write-Host "=== MEDICION BACKEND NESTJS COMPLETO ==="
Write-Snap "baseline" | Out-Null

# PERF-001: Reposo
Run-Scenario "PERF-001" "Reposo 60 segundos" { Start-Sleep -Seconds 60 }

# PERF-002: Login
Run-Scenario "PERF-002" "Login POST /auth/login" {
    $body = '{"identificador":"admin-test-001","contrasena":"x"}'
    try {
        $r = Invoke-RestMethod -Uri "$BASE/auth/login" -Method POST -Body $body -ContentType "application/json" -TimeoutSec 15
        $script:TOKEN = $r.access_token
        Write-Host "  Login OK token obtenido: $($script:TOKEN.Substring(0,20))..."
    } catch { Write-Host "  Login fallo (password dummy no valido): esperado" }
}

$HEADERS = if ($TOKEN) { @{ Authorization="Bearer $TOKEN" } } else { @{} }

# PERF-003: Incremental clientes
Run-Scenario "PERF-003" "GET /clients incremental" {
    $desde = [Uri]::EscapeDataString("2026-01-01T00:00:00.000Z")
    $r = Invoke-RestMethod -Uri "$BASE/clients?desde=$desde&limit=100" -Headers $HEADERS -TimeoutSec 30
    $n = if ($r.clientes) { $r.clientes.Count } else { 0 }
    Write-Host "  Clientes devueltos: $n"
}

# PERF-004: Incremental creditos
Run-Scenario "PERF-004" "GET /loans incremental" {
    $desde = [Uri]::EscapeDataString("2026-01-01T00:00:00.000Z")
    $r = Invoke-RestMethod -Uri "$BASE/loans?desde=$desde&limit=100" -Headers $HEADERS -TimeoutSec 30
    $n = if ($r.prestamos) { $r.prestamos.Count } else { 0 }
    Write-Host "  Prestamos devueltos: $n"
}

# PERF-005: Listado normal creditos
Run-Scenario "PERF-005" "GET /loans normal (8 registros + stats)" {
    $r = Invoke-RestMethod -Uri "$BASE/loans?page=1&limit=8&excluirEstados=PAGADO" -Headers $HEADERS -TimeoutSec 30
    $n = if ($r.prestamos) { $r.prestamos.Count } else { 0 }
    Write-Host "  Prestamos p1: $n, total: $($r.paginacion.total)"
}

# PERF-005b: Listado clientes normal
Run-Scenario "PERF-005b" "GET /clients normal (100 registros)" {
    $r = Invoke-RestMethod -Uri "$BASE/clients?limit=100" -Headers $HEADERS -TimeoutSec 30
    $n = if ($r.clientes) { $r.clientes.Count } else { 0 }
    Write-Host "  Clientes devueltos: $n"
}

# PERF-006: Mora
Run-Scenario "PERF-006" "POST /loans/mora/procesar" {
    try {
        $r = Invoke-RestMethod -Uri "$BASE/loans/mora/procesar" -Method POST -Headers $HEADERS -TimeoutSec 60
        Write-Host "  Mora OK: $($r | ConvertTo-Json -Compress -Depth 2)"
    } catch { Write-Host "  Error mora: $_" }
}

# PERF-007: 10 health concurrentes
Run-Scenario "PERF-007" "10 requests concurrentes a /health" {
    $jobs = 1..10 | ForEach-Object {
        Start-Job { Invoke-RestMethod -Uri "http://localhost:3001/api-credisur/health" -TimeoutSec 10 | Out-Null }
    }
    $jobs | Wait-Job -Timeout 20 | Out-Null
    $jobs | Remove-Job -Force
    Write-Host "  10 health OK"
}

# PERF-009: 5 dashboard concurrentes
Run-Scenario "PERF-009" "5 GET /dashboard concurrentes" {
    $h = $HEADERS; $b = $BASE
    $jobs = 1..5 | ForEach-Object {
        Start-Job -ScriptBlock {
            param($base,$headers)
            try { Invoke-RestMethod -Uri "$base/dashboard?timeFilter=today" -Headers $headers -TimeoutSec 20 | Out-Null } catch {}
        } -ArgumentList $b,$h
    }
    $jobs | Wait-Job -Timeout 30 | Out-Null
    $jobs | Remove-Job -Force
    Write-Host "  5 dashboard OK"
}

# PERF-013: 10 usuarios concurrentes
Run-Scenario "PERF-013" "10 usuarios concurrentes (loans+clients+health)" {
    $h = $HEADERS; $b = $BASE
    $jobs = 1..10 | ForEach-Object {
        $n = $_
        Start-Job -ScriptBlock {
            param($base,$headers,$n)
            if ($n % 3 -eq 0) {
                try { Invoke-RestMethod -Uri "$base/loans?page=1&limit=8" -Headers $headers -TimeoutSec 20 | Out-Null } catch {}
            } elseif ($n % 3 -eq 1) {
                try { Invoke-RestMethod -Uri "$base/clients?limit=100" -Headers $headers -TimeoutSec 20 | Out-Null } catch {}
            } else {
                try { Invoke-RestMethod -Uri "$base/health" -TimeoutSec 10 | Out-Null } catch {}
            }
        } -ArgumentList $b,$h,$n
    }
    $jobs | Wait-Job -Timeout 30 | Out-Null
    $jobs | Remove-Job -Force
    Write-Host "  10 usuarios concurrentes OK"
}

Write-Host ""
Write-Host "=== RESULTADO FINAL ==="
$final = Write-Snap "final"
Write-Host "Peak cgroup: $($final.memoria.contenedor.picaMB)MB de 512MB"
