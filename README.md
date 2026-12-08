# Vinted Schede

Browser extension for **Brave** (Manifest V3) designed to manage a collection of item cards (text, attributes, and photos) and speed up listing creation and relisting workflows on Vinted.

## Key Features

- **Item Card Manager**: create, search, edit, and delete item cards with title, description, category, brand, size, condition, color, material, price, optional minimum price, parcel size, and personal notes.
- **Photo Management**: add multiple images, remove photos, set the cover image, and reorder via drag-and-drop or arrow buttons, with automatic local resizing and compression.
- **Listing Linking**: on profile/listing pages (`/member/`), displays badges and controls on item cards to link or quickly open the associated card.
- **Form Filling & Relisting**: supports filling out the sell form as well as single and batch relisting workflows with automatic selection based on view and favorite thresholds, plus options to keep, lower, or raise the price by a percentage.
- **Local Backup**: export and import cards in JSON format (`chrome.storage.local` / `unlimitedStorage`).

## Project Structure

- `manifest.json` — Manifest V3 configuration, storage permissions, and content script matching for Vinted domains.
- `content.js` — Shadow DOM UI, card management, form filling, relisting, and backup/import logic.
- `content.css` — Styles for controls injected onto item cards.

## Installation on Brave (Developer Mode)

1. Download or clone the repository into a folder on your computer.
2. Open Brave and go to `brave://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the project folder.

## Notes

- Card data and images are stored locally in the browser via `chrome.storage.local`.
- Automation interacts directly with Vinted's web interface, which may change over time.
---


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
