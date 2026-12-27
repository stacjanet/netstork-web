#!/bin/bash
# Podłącza katalog Documents programu NetStork z NAS-a i wgrywa nową wersję netstork-web.
# Użycie (root): bash zdjecia-nas.sh '//NAS/Udzial/…/OnlineConfig/Documents'
# Można uruchomić ponownie, np. po zmianie hasła. Nowa wersja trafia do /opt dopiero, gdy NAS działa.
set -euo pipefail

SHARE=${1:?Podaj ścieżkę do katalogu Documents na NAS-ie}
APP=/opt/netstork-web
MNT=/mnt/netstork-docs
CRED=/etc/netstork-web/nas.cred
SRC=$(cd "$(dirname "$0")" && pwd)

fail() { echo "BŁĄD: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail "uruchom jako root"
[ -f "$APP/NetstorkWeb.dll" ] || fail "nie ma $APP/NetstorkWeb.dll, więc to inna instalacja niż oczekiwana"
RUN_AS=$(systemctl show -p User --value netstork-web)
RUN_AS=${RUN_AS:-root}

HOST=${SHARE#//}; HOST=${HOST%%/*}
timeout 5 bash -c "</dev/tcp/$HOST/445" 2>/dev/null || fail "serwer nie ma połączenia z NAS-em $HOST (port 445)"
command -v mount.cifs >/dev/null || { apt-get update -q && apt-get install -y -q cifs-utils; }

read -rp "Login na NAS-ie: " NAS_USER
read -rsp "Hasło (nie widać go podczas pisania): " NAS_PASS; echo
mkdir -p "$MNT" "$(dirname "$CRED")"
(umask 077; printf 'username=%s\npassword=%s\n' "$NAS_USER" "$NAS_PASS" > "$CRED")
chmod 600 "$CRED"

[ -e /root/fstab-przed-nas ] || cp -a /etc/fstab /root/fstab-przed-nas
LINE="${SHARE// /\\040} $MNT cifs credentials=$CRED,uid=$RUN_AS,gid=$RUN_AS,file_mode=0660,dir_mode=0770,iocharset=utf8,soft,nofail,_netdev,x-systemd.automount,x-systemd.mount-timeout=15 0 0"
{ awk -v m="$MNT" '$2 != m' /etc/fstab; printf '%s\n' "$LINE"; } > /etc/fstab.nowy
cat /etc/fstab.nowy > /etc/fstab
rm /etc/fstab.nowy
systemctl daemon-reload
if mountpoint -q "$MNT"; then umount "$MNT"; fi
mount "$MNT" || fail "NAS odrzucił połączenie. Sprawdź login, hasło i ścieżkę: $SHARE"

COUNT=$(find "$MNT" -maxdepth 1 -name '*_docs' | wc -l)
[ "$COUNT" -gt 0 ] || fail "w $SHARE nie ma katalogów *_docs, więc to nie jest katalog Documents"
TEST="$MNT/.test-netstork-web"
runuser -u "$RUN_AS" -- touch "$TEST" && rm "$TEST" || fail "konto $NAS_USER nie może zapisywać w tym katalogu"
echo "NAS działa, obiektów ze zdjęciami lub dokumentami: $COUNT"

mkdir -p /etc/systemd/system/netstork-web.service.d
printf '[Service]\nEnvironment=Documents__Path=%s\n' "$MNT" > /etc/systemd/system/netstork-web.service.d/zdjecia.conf
systemctl daemon-reload

# Bez tego nginx odrzuca pliki większe niż 1 MB.
LIMIT=/etc/nginx/conf.d/netstork-zdjecia.conf
if [ "$(nginx -T 2>/dev/null | grep -c '^[^#]*client_max_body_size' || true)" = 0 ]; then
    echo 'client_max_body_size 20m;' > "$LIMIT"
    nginx -t -q || { rm "$LIMIT"; fail "nginx nie przyjął ustawienia client_max_body_size"; }
    systemctl reload nginx
fi

BACKUP=/root/netstork-web-kopia-$(date +%Y%m%d-%H%M%S)
cp -a "$APP" "$BACKUP"
if [ "$SRC" != "$(cd "$APP" && pwd)" ]; then # paczka rozpakowana wprost w katalogu programu jest już na miejscu
    cp "$SRC/NetstorkWeb.dll" "$APP/"
    cp -r "$SRC/wwwroot/." "$APP/wwwroot/"
fi
systemctl restart netstork-web
sleep 4
if ! systemctl is-active -q netstork-web; then
    cp -a "$BACKUP/." "$APP/"
    systemctl restart netstork-web
    fail "nowa wersja się nie uruchomiła, przywrócono poprzednią. Szczegóły: journalctl -u netstork-web -n 50"
fi
echo "Gotowe. Kopia poprzedniej wersji: $BACKUP"
