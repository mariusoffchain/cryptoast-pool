#!/bin/bash
# Run on the Mac. Asks for the Telegram bot token without showing it, finds the
# chat id (send /start to the bot first), writes both to the pool .env on the
# Umbrel and to /etc/cryptoast/vps.env on the relay, and sends a test message.
# The token never appears on screen, in the shell history or in a file on the Mac.
set -eu
UMBREL=${UMBREL:-umbrel}
VPS=${VPS:-root@5.222.37.66}

printf "Jeton du bot (collé, il ne s'affiche pas) : "
read -r -s TOKEN; echo
[[ "$TOKEN" =~ ^[0-9]+:[A-Za-z0-9_-]{30,}$ ]] || { echo "Ce n'est pas un jeton Telegram (forme attendue 123456789:AA…)."; exit 1; }

UPD=$(curl -s -m 15 "https://api.telegram.org/bot$TOKEN/getUpdates")
CHAT=$(printf '%s' "$UPD" | python3 -c 'import sys,json
d=json.load(sys.stdin)
ids=[u["message"]["chat"]["id"] for u in d.get("result",[]) if "message" in u]
print(ids[-1] if ids else "")')
[ -n "$CHAT" ] || { echo "Aucune discussion trouvée. Envoie /start à ton bot dans Telegram, puis relance."; exit 1; }
echo "Discussion trouvée (identifiant $CHAT)."

printf '%s\n%s\n' "$TOKEN" "$CHAT" | ssh "$UMBREL" 'read -r T; read -r C; f=~/cryptoast-live/.env
  sed -i -e "s|^TELEGRAM_BOT_TOKEN=.*|TELEGRAM_BOT_TOKEN=$T|" -e "s|^TELEGRAM_CHAT_ID=.*|TELEGRAM_CHAT_ID=$C|" "$f" && echo "Umbrel : écrit dans ~/cryptoast-live/.env"'
printf '%s\n%s\n' "$TOKEN" "$CHAT" | ssh "$VPS" 'read -r T; read -r C; f=/etc/cryptoast/vps.env
  sed -i -e "s|^TELEGRAM_BOT_TOKEN=.*|TELEGRAM_BOT_TOKEN=$T|" -e "s|^TELEGRAM_CHAT_ID=.*|TELEGRAM_CHAT_ID=$C|" "$f" && echo "Relais : écrit dans /etc/cryptoast/vps.env"'

OK=$(curl -s -m 15 "https://api.telegram.org/bot$TOKEN/sendMessage" --data-urlencode "chat_id=$CHAT" --data-urlencode "text=Cryptoast-Live : alertes branchées (message de test)." | python3 -c 'import sys,json; print(json.load(sys.stdin).get("ok"))')
echo "Message de test envoyé : $OK"
