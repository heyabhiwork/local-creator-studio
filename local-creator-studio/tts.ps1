param(
  [string]$OutputPath,
  [switch]$List
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$request = $null
if (-not $List) {
  $raw = [Console]::In.ReadToEnd()
  $request = ConvertFrom-Json -InputObject $raw
}

$speaker = New-Object -ComObject SAPI.SpVoice
$voices = $speaker.GetVoices()

if ($List) {
  $names = @()
  for ($i = 0; $i -lt $voices.Count; $i++) {
    $names += [string]$voices.Item($i).GetDescription()
  }
  ConvertTo-Json -InputObject $names -Compress
  exit 0
}

if ([string]::IsNullOrWhiteSpace($OutputPath)) {
  throw 'An output WAV path is required.'
}

$index = [int]$request.voiceIndex
if ($index -lt 0 -or $index -ge $voices.Count) {
  throw 'The selected local voice is unavailable.'
}

$speaker.Voice = $voices.Item($index)
$speaker.Rate = [Math]::Max(-10, [Math]::Min(10, [int]$request.rate))
$speaker.Volume = 100
$wave = New-Object -ComObject SAPI.SpFileStream
$wave.Open($OutputPath, 3, $false)
$speaker.AudioOutputStream = $wave
try {
  # SVSFIsNotXML keeps narration literal, including text that starts with "<".
  $speaker.Speak([string]$request.text, 16) | Out-Null
} finally {
  $wave.Close()
}
