function Test-Api($name, $url, $model) {
  $body = @{ model = $model; messages = @(@{ role = "user"; content = "reply with the single word: ok" }); max_tokens = 8 } | ConvertTo-Json -Depth 5
  $t = Measure-Command {
    $script:res = $null
    try {
      $script:res = Invoke-RestMethod -Uri $url -Method Post -ContentType "application/json" -Body $body -TimeoutSec 45
    } catch {
      $script:res = $null
      $script:err = $_.Exception.Message
    }
  }
  if ($script:res) {
    Write-Host ("$name : " + [math]::Round($t.TotalSeconds,2) + "s -> " + $script:res.choices[0].message.content)
  } else {
    Write-Host ("$name : FAILED -> " + $script:err)
  }
}
Test-Api "llama.cpp:8080 (qwen4-35b)" "http://127.0.0.1:8080/v1/chat/completions" "qwen4-35b-a3b-gsq-rco-iq3_xxs"
Test-Api "port:20128 (qwen)" "http://127.0.0.1:20128/v1/chat/completions" "qwen"
Test-Api "port:31415 (auto:faster)" "http://127.0.0.1:31415/v1/chat/completions" "auto:faster"