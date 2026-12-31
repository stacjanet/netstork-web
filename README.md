# Netstork – podgląd sieci przez WWW

Nieoficjalna przeglądarka WWW dla bazy danych programu Globema NetStork
(MS SQL Server). Projekt nie jest związany z firmą Globema; NetStork jest jej znakiem towarowym.

Aplikacja ASP.NET Core 8. Z bazy tylko czyta, z jednym wyjątkiem: można zmienić „Oznaczenie” budynku. Dostęp po zalogowaniu (login/hasło z konfiguracji).

- **Mapa** (strona główna): kable, trasy podziemne i napowietrzne, studnie, mufy, szafy, słupy, budynki
  i inne obiekty z położeniem. Słupy i studnie bez muf są domyślnie ukryte, włączają je warstwy „Słupy bez muf” i „Studnie bez muf”.
  Budynki pojawiają się dopiero po przybliżeniu mapy, skalę wybiera się na liście warstw. Warstwy wykrywane są automatycznie z kolumn `geography` bazy NetStork.
  Kliknięcie obiektu otwiera jego kartę (typ, właściciel, początek/koniec, długości, daty, uwagi),
  z listą powiązań, np. kable w trasie albo trasy, którymi biegnie kabel. Kliknięcie powiązania przechodzi
  do tamtego obiektu i podświetla go na mapie. Wyszukiwarka szuka po etykietach.
  Podkład: OpenStreetMap albo ortofotomapa z Geoportalu, więc komputer klienta potrzebuje dostępu do internetu.
- **Schemat spawów**: na karcie mufy przycisk „Schemat spawów” pokazuje kable wchodzące i wychodzące
  z kolorami tub i włókien oraz linie połączeń (ciągła z kropką = spaw, przerywana = przelot).
  Jest też lista tekstowa i drukowanie. Włókna numerowane od 1.
- **Telefon**: „Gdzie jestem” na mapie.
- **Zdjęcia**: oglądanie i dodawanie zdjęć obiektu, na telefonie także prosto z aparatu.
- **Oznaczenie budynku**: przycisk „Zmień” na karcie budynku zapisuje pole „Oznaczenie” w bazie NetStork. Może to zrobić każdy zalogowany.
  Zapis nie dojdzie do skutku, jeśli ktoś w międzyczasie zmienił tę wartość. Kto, kiedy i co zmienił, z poprzednią wartością:
  `journalctl -u netstork-web | grep "Zmiana oznaczenia"`. Historia zmian w programie NetStork nie obejmuje tych wpisów.
- **Tabele**: surowy podgląd każdej tabeli bazy (stronicowanie, sortowanie, szukanie).

Paczka jest „self-contained”: na Debianie nie trzeba instalować .NET.

## 1. Sprawdź, jaka to baza (na netstork-baza, jako root)

    ss -ltnp | grep -E ':1433|:5432'

- port 1433 → MS SQL Server (`"Provider": "SqlServer"`); mapa działa tylko z MS SQL
- port 5432 → PostgreSQL (`"Provider": "PostgreSQL"`)

Jeśli baza stoi na innym serwerze, wpisz jego adres w connection stringu.

## 2. Użytkownik bazy z ograniczonymi prawami (zalecane)

MS SQL:

    CREATE LOGIN netstork_ro WITH PASSWORD = 'MocneHaslo!';
    USE NetStork;
    CREATE USER netstork_ro FOR LOGIN netstork_ro;
    ALTER ROLE db_datareader ADD MEMBER netstork_ro;
    GRANT UPDATE ON dbo.Building([label]) TO netstork_ro;   -- zmiana oznaczeń budynków; pomiń, jeśli ma być sam podgląd

PostgreSQL:

    CREATE ROLE netstork_ro LOGIN PASSWORD 'MocneHaslo!';
    GRANT CONNECT ON DATABASE netstork TO netstork_ro;
    \c netstork
    GRANT USAGE ON SCHEMA public TO netstork_ro;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO netstork_ro;

## 3. Instalacja aplikacji

    apt install nginx
    useradd -r -s /usr/sbin/nologin netstorkweb
    mkdir -p /opt/netstork-web
    tar xzf netstork-web-linux-x64.tar.gz -C /opt/netstork-web
    chmod +x /opt/netstork-web/NetstorkWeb

## 4. Konfiguracja – `/etc/netstork-web/appsettings.json`

Ustawienia serwera trzymamy poza katalogiem programu, więc aktualizacje ich nie ruszają.
Plik w `/etc` nadpisuje wartości domyślne z `/opt/netstork-web/appsettings.json`.

    mkdir -p /etc/netstork-web
    nano /etc/netstork-web/appsettings.json
    chown root:netstorkweb /etc/netstork-web/appsettings.json && chmod 640 /etc/netstork-web/appsettings.json

    "Database":          { "Provider": "SqlServer" },      // albo "PostgreSQL"
    "ConnectionStrings": { "Netstork": "..." },
    "Users":             { "admin": "MocneHaslo", "jan": "InneHaslo" }

Przykładowe connection stringi:

- MS SQL: `Server=127.0.0.1,1433;Database=NetStork;User Id=netstork;Password=...;TrustServerCertificate=True;Encrypt=False`
- PostgreSQL: `Host=127.0.0.1;Port=5432;Database=netstork;Username=netstork_ro;Password=...`

Potem:

    chown -R root:netstorkweb /opt/netstork-web
    cp netstork-web.service /etc/systemd/system/
    systemctl daemon-reload && systemctl enable --now netstork-web
    curl -I http://127.0.0.1:5000/      # oczekiwane: 302 na /Login

Logi: `journalctl -u netstork-web -f`

## 5. HTTPS dla netstork.example.pl

Domena wskazuje na adres prywatny (10.0.0.10), więc zwykły Let's Encrypt (HTTP-01) nie zadziała.
Do wyboru:

- **Let's Encrypt przez DNS-01** – certbot z wtyczką Twojego dostawcy DNS
  (np. `certbot certonly --manual --preferred-challenges dns -d netstork.example.pl`;
  wersja manual wymaga ręcznego odnawiania co 90 dni, wtyczka DNS robi to sama).
- **Posiadany certyfikat** (np. wildcard `*.example.pl`) – wgraj go do `/etc/ssl/netstork/`.
- **Na szybki test** – certyfikat self-signed (przeglądarka pokaże ostrzeżenie):

      mkdir -p /etc/ssl/netstork
      openssl req -x509 -nodes -newkey rsa:2048 -days 825 \
        -keyout /etc/ssl/netstork/privkey.pem -out /etc/ssl/netstork/fullchain.pem \
        -subj "/CN=netstork.example.pl" -addext "subjectAltName=DNS:netstork.example.pl"

Następnie:

    cp nginx-netstork.conf /etc/nginx/sites-available/netstork
    ln -s /etc/nginx/sites-available/netstork /etc/nginx/sites-enabled/
    nginx -t && systemctl reload nginx

Jeśli na serwerze działa firewall, otwórz 80 i 443 dla sieci VPN.

## 6. Zdjęcia obiektów (opcjonalnie)

Karta obiektu pokazuje zdjęcia z katalogu dokumentów NetStork
(`OnlineConfig/Documents/{Tabela}_{id}_docs`) i pozwala dodać nowe. Niczego nie zmienia ani nie usuwa,
a program na PC widzi te same pliki. Katalog wskazuje ustawienie `Documents:Path`; puste = bez zdjęć.

Katalog z NAS-a podłącza skrypt (obok niego muszą leżeć `NetstorkWeb.dll` i `wwwroot` z nowej wersji):

    bash zdjecia-nas.sh '//nas.example.pl/Udzial/NetStork/OnlineConfig/Documents'

Najlepiej założyć na NAS-ie osobne konto z dostępem tylko do tego katalogu.

## 7. ONT z GPON Monitor (opcjonalnie)

Warstwa „ONT” pokazuje przy budynkach stan ONT z aplikacji
[GPON Monitor](https://github.com/stacjanet/gpon-monitor): online, zły sygnał, brak zasilania, offline.
Kliknięcie ikony otwiera tabelkę z portem, opisem, modelem, mocą na ONT i na OLT oraz stanem i od kiedy trwa.

W NetStork wpisz numer seryjny ONT w polu **Oznaczenie** budynku. Działa zapis `485754431A2B3C4D` i `HWTC1A2B3C4D`.
Kilka ONT w jednym budynku oddziel przecinkiem albo spacją. Budynek musi mieć położenie (punkt albo obszar).

W `/etc/netstork-web/appsettings.json` dopisz (potem `systemctl restart netstork-web`):

    "Gpon": { "Url": "http://10.0.0.20:5000" }

Ustawienia dodatkowe: `User` i `Password` (gdy GPON Monitor stoi za `auth_basic`), `AllowInvalidCertificate: true`
(certyfikat self-signed), `RefreshSeconds` (domyślnie 60), `LinkUrl` (adres GPON Monitor dla przeglądarki, gdy jest
inny niż `Url`). Pusty `Url` = bez warstwy ONT. Dane są tylko czytane, i to tylko wtedy, gdy ktoś ma otwartą mapę z tą warstwą.

## Pierwsze uruchomienie mapy

Mapa otwiera się na obszarze, na którym leżą studnie i mufy. Potem zapamiętuje ostatni widok.
Obiekty sieci pojawiają się dopiero po przybliżeniu (skala ok. 1:35 000 i bliżej), żeby nie ładować całej sieci naraz.
Po zmianie struktury bazy (np. aktualizacji NetStork) zrestartuj usługę: `systemctl restart netstork-web`.

## Aktualizacja

Konfiguracja leży w `/etc/netstork-web/appsettings.json`, więc paczka jej nie dotyka.

    systemctl stop netstork-web
    tar xzf netstork-web-linux-x64.tar.gz -C /opt/netstork-web
    systemctl start netstork-web

## Budowanie ze źródeł

    cd src
    dotnet publish -c Release -r linux-x64 --self-contained true -o ../publish/netstork-web
    cd ../publish/netstork-web && cp appsettings.json appsettings.example.json
    tar czf ../netstork-web-linux-x64.tar.gz --exclude=./appsettings.json .

`src/appsettings.json` zawiera tylko wartości przykładowe (`ZMIEN_MNIE`). Prawdziwe hasła trzymaj
wyłącznie na serwerze w `/etc/netstork-web/appsettings.json` – nigdy w repozytorium.

Struktura:
- `src/` – aplikacja (Razor Pages + API mapy, Leaflet w `wwwroot/lib`)
  - `Data/MapRepo.cs` – warstwy, karty obiektów, wyszukiwarka
  - `Data/Gpon.cs` – odczyt ONT z GPON Monitor
  - `Data/PhotoStore.cs` – zdjęcia obiektów z katalogu dokumentów NetStork
  - `Data/SpliceRepo.cs` – spawy w mufie (Connection.spec, splittery, kolory włókien)
- `deploy/` – plik usługi systemd, konfiguracja nginx, zapytanie o strukturę bazy
