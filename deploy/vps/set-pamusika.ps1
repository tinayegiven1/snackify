<#
.SYNOPSIS
  Connects the live Snackify to Pamusika (orders in, bills back).

.DESCRIPTION
  Asks for Pamusika's Supabase address, its public (anon) key, the secret API key Pamusika gave
  Snackify (hidden as you type) and Snackify's business number in Pamusika. Writes them to
  /etc/snackify/snackify.env on the server (root only), restarts Snackify and checks it came
  back. The keys go to the server over SSH and are never printed or saved on this computer.
  Run it again to replace them (e.g. after Pamusika gives a new key).

  Run from the project folder:
    powershell -ExecutionPolicy Bypass -File deploy\vps\set-pamusika.ps1
#>
param(
  [string]$Server = 'root@187.77.98.21',
  [string]$Key = "$HOME\.ssh\snackify_vps"
)
$ErrorActionPreference = 'Stop'

function Read-Hidden([string]$prompt) {
  $secure = Read-Host $prompt -AsSecureString
  [Runtime.InteropServices.Marshal]::PtrToStringBSTR(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)).Trim()
}

$url = (Read-Host 'Pamusika address (e.g. https://abc.supabase.co)').Trim().TrimEnd('/')
if ($url -notmatch '^https://[a-z0-9.-]+$') {
  Write-Host 'That is not an address like https://abc.supabase.co' -ForegroundColor Red
  exit 1
}
$anon = Read-Hidden 'Pamusika public (anon) key (hidden)'
if ($anon.Length -lt 20 -or $anon -match '\s') {
  Write-Host 'That does not look like a Supabase key.' -ForegroundColor Red
  exit 1
}
$apiKey = Read-Hidden 'Pamusika secret API key for Snackify (hidden)'
if ($apiKey.Length -lt 8 -or $apiKey -match '\s') {
  Write-Host 'That does not look like an API key.' -ForegroundColor Red
  exit 1
}
$business = (Read-Host "Snackify's business number in Pamusika").Trim()
if ($business -notmatch '^[0-9]{1,9}$') {
  Write-Host 'The business number is digits only, e.g. 36.' -ForegroundColor Red
  exit 1
}

# The values travel on the SSH connection's input, never on a command line.
$remote = @'
set -eu
IFS= read -r url; url=${url%$'\r'}
IFS= read -r anon; anon=${anon%$'\r'}
IFS= read -r key; key=${key%$'\r'}
IFS= read -r business; business=${business%$'\r'}
env=/etc/snackify/snackify.env
sed -i '/^PAMUSIKA_URL=/d;/^PAMUSIKA_ANON_KEY=/d;/^PAMUSIKA_API_KEY=/d;/^PAMUSIKA_BUSINESS_ID=/d' "$env"
printf 'PAMUSIKA_URL=%s\nPAMUSIKA_ANON_KEY=%s\nPAMUSIKA_API_KEY=%s\nPAMUSIKA_BUSINESS_ID=%s\n' \
  "$url" "$anon" "$key" "$business" >> "$env"
chmod 600 "$env"
cd /opt/snackify
docker compose -f deploy/vps/docker-compose.yml --env-file "$env" up -d app >/dev/null 2>&1
for i in $(seq 1 30); do curl -fs http://127.0.0.1:3020/api/v1/health >/dev/null && break; sleep 2; done
if curl -fs http://127.0.0.1:3020/api/v1/health >/dev/null; then
  echo "Snackify restarted with Pamusika connected. It fetches orders every few minutes."
else
  echo "Snackify did not come back. Recent log:"; docker logs --tail 20 snackify-app-1 2>&1 | grep -v PAMUSIKA_
  exit 1
fi
'@ -replace "`r", ''

$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($remote))
$run = "echo $encoded | base64 -d > /root/.snackify-pamusika.sh && bash /root/.snackify-pamusika.sh; status=`$?; rm -f /root/.snackify-pamusika.sh; exit `$status"
"$url`n$anon`n$apiKey`n$business`n" | ssh -i $Key -o ConnectTimeout=15 $Server $run
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host 'Done. In Snackify, open Orders > From Pamusika to see what arrived.' -ForegroundColor Green
