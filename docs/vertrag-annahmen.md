# Getroffene Annahmen zum Server-Vertrag

Sechs Stellen des Vertrags waren nicht eindeutig oder haben sich geändert. Alle
sind gegen den Server geprüft; so steht es jetzt:

1. **`source` in `POST /research`** trägt die Herkunfts-URL als String
   (die normalisierte Fassung). Dieselbe Adresse steht zusätzlich als erster
   Eintrag in `urls: [{ url, label }]`, dahinter weitere Links wie das PDF: nur
   `urls[]` ist in der App ein Verweis und zählt für `EMPTY` als Inhalt. **Bestätigt:** das Feld ist serverseitig Freitext
   bis 1000 Zeichen und wird mitindexiert; eine URL darin ist vertragsgemäß.
2. **`book_id` in `POST /sources`** wird **nicht** mitgeschickt; die Verknüpfung
   erfolgt im eigenen `POST /sources/:id/link`. **Geklärt:** `POST /sources`
   nimmt ein `book_id` entgegen und verknüpft dann direkt. Der getrennte Weg
   bleibt trotzdem — er ist der Ablauf, den die Warteschlange schrittweise
   wiederaufnehmen kann, und er kostet nur auf dem Fallback-Pfad einen Request,
   den der Normalfall (`POST /capture`) ohnehin nicht geht.

3. **Die Dublettenprüfung sagt nie „nicht vorhanden“, wenn sie es nicht wissen
   kann.** Sie fragt `GET /research` nach dem Buch und vergleicht die URL gegen
   `urls[].url` der Antwort. Der Server liefert höchstens 200 Zeilen je Antwort;
   die Erweiterung blättert mit `offset` (Vertrag `api 8`) höchstens fünf Seiten
   weit. Ein älterer Server ignoriert `offset` und schickt die erste Seite noch
   einmal — daran wird er erkannt. Mit einem Suchbegriff schnitte außerdem der
   FTS5-Vorfilter schon bei 500 Treffern ab, deshalb wird keiner benutzt. Ist
   nicht alles gelesen, meldet das Popup „nur die zuletzt geänderten Einträge geprüft“ statt
   Entwarnung. Ein *gefundener* Treffer ist dagegen immer belastbar.

4. **`POST /capture` nimmt keinen `citekey`.** Der dokumentierte Körper führt das
   Feld nicht auf — obwohl `409 CITEKEY_TAKEN` als Fehlercode dieses Endpunkts
   dasteht. **Geklärt:** der Endpunkt nimmt bewusst keinen; der Zitierschlüssel
   ist Sache der Autorin oder des Autors, und `409 CITEKEY_TAKEN` deckt dort nur
   den Wettlauf zweier gleichzeitiger Anfragen ab. Ein Auftrag mit eigenem
   Zitierschlüssel nimmt deshalb dauerhaft nicht den Ein-Request-Pfad, sondern
   den Fallback, wo `POST /sources` den `citekey` annimmt. Kein erfundenes Feld,
   kein stiller Verlust — ein Request mehr, und das bleibt so. Ist der Schlüssel
   dort schon vergeben, sendet die Erweiterung vertragsgemäß ohne ihn erneut und
   der Server vergibt einen eigenen; **auch das steht dann in der Quittung**,
   sonst wäre der Verlust an der letzten Stelle doch noch still geworden.

5. **Ein zweites Fundstück zur selben Seite ist gewollt.** `POST /research`
   antwortet seit Server v4.15.0 auf eine URL, die im Buch schon an einem
   Fundstück hängt, mit `409 DUPLICATE_URL`. Auf dem Fallback-Pfad sendet die
   Erweiterung dann **einmal** mit `allow_duplicate: true` nach — zwei Zitate aus
   derselben Seite sind zwei Funde, genau wie bei `POST /capture`, und das Popup
   hat vorher schon auf den Bestand hingewiesen. Das Feld geht nur im zweiten
   Anlauf mit, ein älterer Server bekommt es also nie zu sehen.
   Beide Anläufe tragen die Auftrags-ID als `Idempotency-Key` (Vertrag `api 8`),
   damit eine verlorene Antwort kein zweites Fundstück erzeugt.

6. **`POST /capture` mit `urls[]` und `Idempotency-Key`** (Vertrag `api 21`).
   Am 2026-12-26 im Mutterprojekt gebaut und getestet, aber noch nicht
   ausgeliefert. Ein älterer Server übersieht beides ohne Fehler, die Verweise
   wären also still weg. Die Erweiterung schickt `urls[]` darum erst, wenn eine
   Probe ohne Nebenwirkung das Feld bestätigt hat (`probeCaptureUrls`); sonst
   geht ein Fund mit weiteren Verweisen den langen Weg.

Die erste und die vierte stecken in [`src/shared/payloads.js`](../src/shared/payloads.js), die
zweite und die fünfte in [`src/background/capture-runner.js`](../src/background/capture-runner.js), die
dritte in [`src/background/duplicate-check.js`](../src/background/duplicate-check.js) und
[`src/shared/duplicates.js`](../src/shared/duplicates.js), die sechste in
[`src/background/capabilities.js`](../src/background/capabilities.js); alle sind mit Tests in
[`test/integration.test.js`](../test/integration.test.js) (dazu [`test/duplicates.test.js`](../test/duplicates.test.js),
[`test/duplicate-check.test.js`](../test/duplicate-check.test.js) und
[`test/capabilities.test.js`](../test/capabilities.test.js)) festgenagelt — eine
Änderung ist an einer Stelle erledigt.
