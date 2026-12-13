<#
.SYNOPSIS
  话里有事 · Windows 纯原生群聊自动滚屏长截屏伴侣脚本（零外部依赖）
.DESCRIPTION
  不读取/解密任何微信或 QQ 数据库，不注入客户端进程。
  通过 Windows 原生 .NET WinForms/GDI+ 与 Win32 滚轮事件：
  1) 全屏半透明遮罩拖拽框选群聊消息区（避开侧边栏与输入框）
  2) 自动模拟滚轮连续截屏，基于相邻帧像素差分自动判停，按 Esc 随时中止
  3) 向上滚翻历史时自动反转为时间正序（旧 -> 新）
  4) 若本机「话里有事」服务在线则直推 /api/ingest 自动提取入库；否则降级拼接长图并写入系统剪贴板
#>
param(
  [ValidateSet('up', 'down')]
  [string]$Direction = 'up',
  [ValidateRange(1, 12)]
  [int]$MaxPages = 6,
  [ValidateRange(2, 16)]
  [int]$WheelSteps = 5,
  [ValidateRange(250, 3000)]
  [int]$DelayMs = 600,
  [string]$ServerUrl = 'http://127.0.0.1:3000',
  [string]$GroupId = '',
  [string]$IngestToken = '',
  [switch]$ClipboardOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class NativeScrollCapture {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern short GetAsyncKeyState(int vKey);

    public const uint MOUSEEVENTF_WHEEL = 0x0800;
    public const int VK_ESCAPE = 0x1B;
}
"@

[void][NativeScrollCapture]::SetProcessDPIAware()
[System.Windows.Forms.Application]::EnableVisualStyles()

function Select-ScreenRegion {
  $vScreen = [System.Windows.Forms.SystemInformation]::VirtualScreen

  $form = New-Object System.Windows.Forms.Form
  $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
  $form.Location = New-Object System.Drawing.Point($vScreen.X, $vScreen.Y)
  $form.Size = New-Object System.Drawing.Size($vScreen.Width, $vScreen.Height)
  $form.TopMost = $true
  $form.Opacity = 0.28
  $form.BackColor = [System.Drawing.Color]::FromArgb(20, 20, 20)
  $form.Cursor = [System.Windows.Forms.Cursors]::Cross
  $form.KeyPreview = $true
  $form.ShowInTaskbar = $false

  $state = [hashtable]::Synchronized(@{
    Dragging = $false
    StartX = 0
    StartY = 0
    CurX = 0
    CurY = 0
    Selected = $null
  })

  $hintLabel = New-Object System.Windows.Forms.Label
  $hintLabel.Text = "请按住鼠标左键拖拽框选群聊消息区（避开侧边栏与输入框），松手开始自动滚屏；按 Esc 取消"
  $hintLabel.AutoSize = $true
  $hintLabel.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 12, [System.Drawing.FontStyle]::Bold)
  $hintLabel.ForeColor = [System.Drawing.Color]::White
  $hintLabel.BackColor = [System.Drawing.Color]::FromArgb(220, 24, 24, 24)
  $hintLabel.Padding = New-Object System.Windows.Forms.Padding(12, 8, 12, 8)
  $hintLabel.Location = New-Object System.Drawing.Point(32, 28)
  $form.Controls.Add($hintLabel)

  $form.Add_KeyDown({
    param($s, $e)
    if ($e.KeyCode -eq [System.Windows.Forms.Keys]::Escape) {
      $state.Selected = $null
      $s.Close()
    }
  })

  $form.Add_MouseDown({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) {
      $state.Selected = $null
      $s.Close()
      return
    }
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
      $state.Dragging = $true
      $state.StartX = $e.X
      $state.StartY = $e.Y
      $state.CurX = $e.X
      $state.CurY = $e.Y
      $s.Invalidate()
    }
  })

  $form.Add_MouseMove({
    param($s, $e)
    if ($state.Dragging) {
      $state.CurX = $e.X
      $state.CurY = $e.Y
      $s.Invalidate()
    }
  })

  $form.Add_MouseUp({
    param($s, $e)
    if (-not $state.Dragging) { return }
    $state.Dragging = $false
    $x = [Math]::Min($state.StartX, $e.X)
    $y = [Math]::Min($state.StartY, $e.Y)
    $w = [Math]::Abs($e.X - $state.StartX)
    $h = [Math]::Abs($e.Y - $state.StartY)
    if ($w -ge 80 -and $h -ge 80) {
      $state.Selected = New-Object System.Drawing.Rectangle(($vScreen.X + $x), ($vScreen.Y + $y), $w, $h)
    }
    $s.Close()
  })

  $form.Add_Paint({
    param($s, $e)
    if (-not $state.Dragging) { return }
    $x = [Math]::Min($state.StartX, $state.CurX)
    $y = [Math]::Min($state.StartY, $state.CurY)
    $w = [Math]::Abs($state.CurX - $state.StartX)
    $h = [Math]::Abs($state.CurY - $state.StartY)
    if ($w -gt 2 -and $h -gt 2) {
      $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(255, 255, 210, 60), 3)
      $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(90, 255, 255, 255))
      $e.Graphics.FillRectangle($brush, $x, $y, $w, $h)
      $e.Graphics.DrawRectangle($pen, $x, $y, $w, $h)
      $pen.Dispose()
      $brush.Dispose()
    }
  })

  [void]$form.ShowDialog()
  $form.Dispose()
  return $state.Selected
}

function Capture-RegionBitmap {
  param([System.Drawing.Rectangle]$Rect)
  $bmp = New-Object System.Drawing.Bitmap($Rect.Width, $Rect.Height, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($Rect.X, $Rect.Y, 0, 0, $Rect.Size, [System.Drawing.CopyPixelOperation]::SourceCopy)
  $g.Dispose()
  return $bmp
}

function Get-FrameSignature {
  param([System.Drawing.Bitmap]$Bmp)
  $grid = 20
  $sig = New-Object double[] ($grid * $grid)
  $idx = 0
  for ($gy = 0; $gy -lt $grid; $gy++) {
    $py = [Math]::Min($Bmp.Height - 1, [int](($gy + 0.5) * $Bmp.Height / $grid))
    for ($gx = 0; $gx -lt $grid; $gx++) {
      $px = [Math]::Min($Bmp.Width - 1, [int](($gx + 0.5) * $Bmp.Width / $grid))
      $c = $Bmp.GetPixel($px, $py)
      $sig[$idx] = 0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B
      $idx++
    }
  }
  return $sig
}

function Get-SignatureDiff {
  param([double[]]$A, [double[]]$B)
  if ($null -eq $A -or $null -eq $B -or $A.Length -ne $B.Length) { return 999.0 }
  $sum = 0.0
  for ($i = 0; $i -lt $A.Length; $i++) {
    $sum += [Math]::Abs($A[$i] - $B[$i])
  }
  return $sum / $A.Length
}

function Convert-BitmapToJpegDataUrl {
  param(
    [System.Drawing.Bitmap]$Bmp,
    [int]$MaxWidth = 1120,
    [long]$Quality = 84
  )
  $target = $Bmp
  $disposeTarget = $false
  if ($Bmp.Width -gt $MaxWidth) {
    $scale = $MaxWidth / [double]$Bmp.Width
    $newH = [Math]::Max(1, [int][Math]::Round($Bmp.Height * $scale))
    $target = New-Object System.Drawing.Bitmap($MaxWidth, $newH)
    $g = [System.Drawing.Graphics]::FromImage($target)
    $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $g.DrawImage($Bmp, 0, 0, $MaxWidth, $newH)
    $g.Dispose()
    $disposeTarget = $true
  }

  $codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
  $encParams = New-Object System.Drawing.Imaging.EncoderParameters(1)
  $encParams.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, $Quality)

  $ms = New-Object System.IO.MemoryStream
  $target.Save($ms, $codec, $encParams)
  $b64 = [Convert]::ToBase64String($ms.ToArray())
  $ms.Dispose()
  if ($disposeTarget) { $target.Dispose() }
  return "data:image/jpeg;base64,$b64"
}

function Join-BitmapsVertically {
  param([System.Collections.ArrayList]$Bitmaps)
  $maxW = 0
  $totalH = 0
  foreach ($b in $Bitmaps) {
    if ($b.Width -gt $maxW) { $maxW = $b.Width }
    $totalH += $b.Height
  }
  $canvas = New-Object System.Drawing.Bitmap($maxW, $totalH, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $g = [System.Drawing.Graphics]::FromImage($canvas)
  $g.Clear([System.Drawing.Color]::White)
  $y = 0
  foreach ($b in $Bitmaps) {
    $g.DrawImage($b, 0, $y, $b.Width, $b.Height)
    $y += $b.Height
  }
  $g.Dispose()
  return $canvas
}

Write-Host ""
Write-Host "=== 话里有事 · 群聊自动长截屏伴侣 ===" -ForegroundColor Cyan
Write-Host "方向: $Direction | 最大页数: $MaxPages | 按 Esc 可随时停止" -ForegroundColor Gray

$region = Select-ScreenRegion
if ($null -eq $region) {
  Write-Host "已取消框选。" -ForegroundColor Yellow
  exit 0
}

Write-Host "已选定区域: $($region.Width)x$($region.Height) @ ($($region.X), $($region.Y))" -ForegroundColor Green
Start-Sleep -Milliseconds 380

# 将光标移至选区中心，确保滚轮作用在聊天窗口上
$centerX = [int]($region.X + $region.Width / 2)
$centerY = [int]($region.Y + $region.Height / 2)
[void][NativeScrollCapture]::SetCursorPos($centerX, $centerY)
Start-Sleep -Milliseconds 120

$frames = New-Object System.Collections.ArrayList
$prevSig = $null
$wheelDelta = if ($Direction -eq 'up') { 120 * $WheelSteps } else { -120 * $WheelSteps }

try {
  for ($page = 1; $page -le $MaxPages; $page++) {
    if (([NativeScrollCapture]::GetAsyncKeyState([NativeScrollCapture]::VK_ESCAPE) -band 0x8000) -ne 0) {
      Write-Host "检测到 Esc，提前结束滚屏。" -ForegroundColor Yellow
      break
    }

    $bmp = Capture-RegionBitmap -Rect $region
    $sig = Get-FrameSignature -Bmp $bmp

    if ($null -ne $prevSig) {
      $diff = Get-SignatureDiff -A $prevSig -B $sig
      if ($diff -lt 1.8) {
        $bmp.Dispose()
        Write-Host "第 $page 帧画面未发生变化（已滚到底/顶），自动停止。" -ForegroundColor Yellow
        break
      }
    }

    [void]$frames.Add($bmp)
    $prevSig = $sig
    Write-Host "已捕获第 $($frames.Count) 帧..." -ForegroundColor Cyan

    if ($page -lt $MaxPages) {
      [void][NativeScrollCapture]::SetCursorPos($centerX, $centerY)
      [NativeScrollCapture]::mouse_event([NativeScrollCapture]::MOUSEEVENTF_WHEEL, 0, 0, $wheelDelta, [UIntPtr]::Zero)
      Start-Sleep -Milliseconds $DelayMs
    }
  }

  if ($frames.Count -eq 0) {
    Write-Host "未捕获到任何画面。" -ForegroundColor Yellow
    exit 1
  }

  # 微信/QQ 向上翻看历史时，第 1 帧为最新消息；反转为时间正序（旧 -> 新）以支持跨屏延期变更检测
  if ($Direction -eq 'up' -and $frames.Count -gt 1) {
    $frames.Reverse()
    Write-Host "已按时间正序（旧 -> 新）重排 $($frames.Count) 帧。" -ForegroundColor Gray
  }

  $pushedToServer = $false
  if (-not $ClipboardOnly) {
    $baseUrl = $ServerUrl.TrimEnd('/')
    try {
      $health = Invoke-RestMethod -Uri "$baseUrl/api/health" -Method Get -TimeoutSec 2
      if ($health -and $health.ok) {
        Write-Host "检测到本机「话里有事」服务在线，正在推送 $($frames.Count) 帧进行视觉识别与入库..." -ForegroundColor Green
        $dataUrls = @()
        foreach ($f in $frames) {
          $dataUrls += Convert-BitmapToJpegDataUrl -Bmp $f
        }
        $bodyObj = @{
          images = $dataUrls
          source = '自动长截屏伴侣'
        }
        if ($GroupId) { $bodyObj.groupId = $GroupId }
        $headers = @{ 'Content-Type' = 'application/json; charset=utf-8' }
        if ($IngestToken) { $headers.Authorization = "Bearer $IngestToken" }

        $jsonBytes = [System.Text.Encoding]::UTF8.GetBytes(($bodyObj | ConvertTo-Json -Depth 4 -Compress))
        $resp = Invoke-RestMethod -Uri "$baseUrl/api/ingest" -Method Post -Headers $headers -Body $jsonBytes -TimeoutSec 180
        if ($resp -and $resp.ok) {
          $pushedToServer = $true
          Write-Host ""
          Write-Host "推送并识别成功！" -ForegroundColor Green
          Write-Host "  目标群组: $($resp.groupId)" -ForegroundColor White
          Write-Host "  提取待办: $($resp.extracted) 条（新增 $($resp.added) 条，去重跳过 $($resp.skipped) 条）" -ForegroundColor White
          Write-Host "  切换回浏览器刷新页面即可查看最新待办与原文转写。" -ForegroundColor Cyan
        }
      }
    } catch {
      Write-Host "本机服务直推未完成（$($_.Exception.Message)），自动降级为长图拼接 + 剪贴板模式..." -ForegroundColor Yellow
    }
  }

  if (-not $pushedToServer) {
    $stitched = Join-BitmapsVertically -Bitmaps $frames
    try {
      [System.Windows.Forms.Clipboard]::SetImage($stitched)
      $outDir = Join-Path (Split-Path -Parent $PSScriptRoot) 'captures'
      if (-not (Test-Path $outDir)) {
        New-Item -ItemType Directory -Path $outDir -Force | Out-Null
      }
      $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
      $outPath = Join-Path $outDir "chat-long-$stamp.png"
      $stitched.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
      Write-Host ""
      Write-Host "已将 $($frames.Count) 帧拼接为长图并复制到系统剪贴板！" -ForegroundColor Green
      Write-Host "  本地备份: $outPath" -ForegroundColor Gray
      Write-Host "  切回「话里有事」网页按 Ctrl+V，前端会自动无损分片并提取待办。" -ForegroundColor Cyan
    } finally {
      $stitched.Dispose()
    }
  }
} finally {
  foreach ($f in $frames) {
    if ($null -ne $f) { $f.Dispose() }
  }
}
