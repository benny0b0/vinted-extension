# Vinted Schede

Estensione per **Brave** (Manifest V3) pensata per gestire un raccoglitore di schede articolo (testi, attributi e foto) e velocizzare la compilazione e la ripubblicazione degli annunci su Vinted.

## Funzionalità principali

* **Raccoglitore schede**: crea, cerca, modifica ed elimina schede con titolo, descrizione, categoria, brand, taglia, condizioni, colore, materiale, prezzo, prezzo minimo facoltativo, dimensione del pacco e note personali.
* **Gestione foto**: aggiunta multipla di immagini, rimozione, impostazione della copertina e riordinamento tramite drag-and-drop o pulsanti freccia, con ridimensionamento/compressione automatica in locale.
* **Collegamento agli annunci**: sulle pagine profilo/annunci (`/member/`) mostra badge e controlli sulle card per collegare o aprire rapidamente la scheda associata.
* **Compilazione e ripubblicazione**: supporta la compilazione del modulo di vendita e flussi di ripubblicazione (singola e multipla/batch) con selezione automatica in base a soglie di visualizzazioni e preferiti, oltre alla possibilità di mantenere, abbassare o alzare il prezzo in percentuale.
* **Backup locale**: esportazione e importazione delle schede in formato JSON (`chrome.storage.local` / `unlimitedStorage`).

## Struttura del progetto

* `manifest.json` — Configurazione Manifest V3, permessi di storage e content script sui domini Vinted.
* `content.js` — Interfaccia in Shadow DOM, gestione schede, compilazione form, ripubblicazione e backup/import.
* `content.css` — Stili per i controlli iniettati sulle card degli articoli.

## Installazione su Brave (modalità sviluppatore)

1. Scarica o clona il repository in una cartella sul tuo computer.
2. Apri Brave e vai su `brave://extensions`.
3. Attiva **Modalità sviluppatore** in alto a destra.
4. Clicca su **Carica estensione non pacchettizzata** e seleziona la cartella del progetto.

## Note

* I dati delle schede e le relative immagini vengono salvati localmente nel browser tramite `chrome.storage.local`.
* L'automazione interagisce direttamente con l'interfaccia web di Vinted, che può variare nel tempo.
