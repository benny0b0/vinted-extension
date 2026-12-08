(() => {
  'use strict';

  // Evita doppie esecuzioni se il content script viene iniettato più volte nella stessa pagina
  if (window.__vskLoaded) return;
  window.__vskLoaded = true;

  // =========================================================================
  // 1. CONFIGURAZIONE GENERALE
  // =========================================================================

  // Percorsi URL in cui mostrare i controlli sulle card degli articoli (es. profilo /member/)
  const BADGE_PAGES_REGEX = /\/member\//;

  // Automazione del flusso di ripubblicazione (elimina vecchio -> compila nuovo -> pubblica)
  const AUTO_DELETE_OLD_ITEM = true;     // Clicca automaticamente "Elimina/Cancella" e conferma
  const AUTO_PUBLISH_NEW_ITEM = true;    // Clicca automaticamente "Carica/Pubblica" a fine compilazione
  const AUTO_DISMISS_LATER_MODAL = true; // Chiude la modale "Articolo caricato" cliccando "Più tardi"

  // Regole di variazione percentuale automatica del prezzo a ogni ripubblicazione
  const PRICE_DROP_PERCENT = 0;     // Percentuale di sconto predefinita (0 = disattivato)
  const PRICE_INCREASE_PERCENT = 0; // Percentuale di aumento predefinita (0 = disattivato)
  const PRICE_FLOOR_EUR = 1;        // Soglia minima assoluta in euro (€) in caso di ribasso

  // Pausa tra un annuncio e il successivo quando si ripubblica in batch
  const BATCH_NEXT_ITEM_DELAY_MS = 2500;

  // Selettori generici per input testuali (escludendo file, hidden, checkbox, radio)
  const TEXT_INPUT_SELECTOR = 'input:not([type="file"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])';

  // Espressioni regolari per riconoscere i pulsanti dell'interfaccia di Vinted
  const DELETE_BUTTON_REGEX = /^(elimina|cancella)( (l[’']?)?(articolo|annuncio))?$/;
  const CONFIRM_DELETE_REGEX = /^(s[iì][, ]+)?(elimina|cancella|conferma|rimuovi)\b/;
  const CONFIRM_GENERIC_REGEX = /^(s[iì]|ok|continua|procedi)$/;
  const PUBLISH_BUTTON_REGEX = /^(carica|carica articolo|pubblica|pubblica articolo)$/;
  const LATER_BUTTON_REGEX = /^pi[uù] tardi$/;

  // Opzioni per campi a tendina della scheda
  const CONDITION_OPTIONS = [
    '',
    'Nuovo con cartellino',
    'Nuovo senza cartellino',
    'Ottime',
    'Buone condizioni',
    'Condizioni soddisfacenti',
  ];
  const PARCEL_SIZE_OPTIONS = ['', 'Piccola', 'Medio', 'Grande'];

  // Definizione dei campi di una scheda prodotto
  const SCHEDA_FIELDS = [
    { key: 'title', label: 'Titolo', type: 'text' },
    { key: 'description', label: 'Descrizione', type: 'area', rows: 7 },
    { key: 'category', label: 'Categoria', type: 'text' },
    { key: 'brand', label: 'Brand', type: 'text' },
    { key: 'size', label: 'Taglia', type: 'text' },
    { key: 'condition', label: 'Condizioni', type: 'select', options: CONDITION_OPTIONS },
    { key: 'color', label: 'Colore', type: 'text' },
    { key: 'material', label: 'Materiale', type: 'text' },
    { key: 'price', label: 'Prezzo (€)', type: 'text' },
    { key: 'minPrice', label: 'Prezzo minimo (€, facoltativo)', type: 'text', noCopy: true },
    { key: 'parcel', label: 'Dimensione pacco', type: 'select', options: PARCEL_SIZE_OPTIONS },
    { key: 'notes', label: 'Note personali (non vengono copiate)', type: 'area', rows: 3, noCopy: true },
  ];

  // =========================================================================
  // 2. STATO IN MEMORIA E STORAGE
  // =========================================================================

  const storageLocal = chrome.storage.local;

  // Mappa { [schedaId]: schedaMeta } (senza foto pesanti, salvate in "photos:<id>")
  let schedeById = {};

  // Stato della modale "Raccoglitore schede"
  const panelState = {
    open: false,
    view: 'list',      // 'list' | 'edit'
    query: '',
    pickItemId: null,  // Se valorizzato, cliccando una scheda la collega a questo itemId
    pickHint: null,    // Dati estratti dalla card per precompilare una nuova scheda
    draft: null,       // Scheda in modifica (include l'array `photos`)
    dirty: false,      // True se ci sono modifiche non ancora salvate
  };

  // Stato della selezione multipla (Batch Bar) e filtri al volo
  const selectedItemIds = new Set();
  let isBatchListExpanded = false;
  let maxViewsThreshold = '';
  let maxLikesThreshold = '';
  let customPriceDropPercent = String(PRICE_DROP_PERCENT);
  let customPriceIncreasePercent = String(PRICE_INCREASE_PERCENT);

  // Resolver della modale di scelta prezzo prima di avviare la ripubblicazione
  let pendingPriceModalResolver = null;

  function parsePercentInput(rawValue, fallbackValue) {
    const raw = String(rawValue ?? '').trim().replace(',', '.');
    if (raw === '') return Number(fallbackValue) || 0;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) {
      return Number(fallbackValue) || 0;
    }
    return parsed;
  }

  function getActivePriceDropPercent() {
    const val = parsePercentInput(customPriceDropPercent, PRICE_DROP_PERCENT);
    return val > 0 && val < 100 ? val : 0;
  }

  function getActivePriceIncreasePercent() {
    const val = parsePercentInput(customPriceIncreasePercent, PRICE_INCREASE_PERCENT);
    return val > 0 && val <= 1000 ? val : 0;
  }

  async function persistPriceRules(dropVal, incVal) {
    customPriceDropPercent = String(dropVal ?? '');
    customPriceIncreasePercent = String(incVal ?? '');
    await storageLocal.set({
      priceDropPct: customPriceDropPercent,
      priceIncreasePct: customPriceIncreasePercent,
    });
  }

  // Buffer diagnostico per tracciare compilazione ed eliminazione
  const debugEntries = [];
  let activeJobToken = 0;
  let lastLaterModalClickAt = 0;

  // =========================================================================
  // 3. UTILITY GENERALI, PREZZI E IMMAGINI
  // =========================================================================

  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  const generateId = () => (
    crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}${Math.random().toString(16).slice(2)}`
  );

  const createEmptyFields = () => Object.fromEntries(SCHEDA_FIELDS.map(field => [field.key, '']));

  const isVisible = el => Boolean(el && el.getClientRects().length > 0);

  // Normalizza stringhe per confronti case-insensitive e privi di spazi multipli
  const normalizeText = text => (text || '').replace(/\s+/g, ' ').trim().toLowerCase();

  // Normalizza un prezzo in formato numerico-stringa compatto per confronti rapidi
  const normalizePriceKey = price => String(price || '')
    .replace(',', '.')
    .replace(/[^\d.]/g, '')
    .replace(/\.0+$/, '');

  // Converte una stringa prezzo ("7,99", "7.99", "7,99 €") in numero float valido o null
  function parsePrice(rawPrice) {
    let cleaned = String(rawPrice == null ? '' : rawPrice).replace(/[^\d.,]/g, '');
    cleaned = cleaned.includes(',')
      ? cleaned.replace(/\./g, '').replace(',', '.')
      : cleaned;
    const parsed = parseFloat(cleaned);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }

  // Formatta un numero come prezzo italiano con virgola e 2 decimali (es. 7.5 -> "7,50")
  function formatPrice(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return null;
    return num.toFixed(2).replace('.', ',');
  }

  function formatPercentLabel(pct) {
    if (!Number.isFinite(pct) || pct <= 0) return '';
    return Number.isInteger(pct) ? String(pct) : String(pct).replace('.', ',');
  }

  // Calcola il nuovo prezzo per una singola scheda data modalità ('keep' | 'drop' | 'increase') e percentuale
  function computePriceForChoice(scheda, mode, percent) {
    const basePrice = parsePrice(scheda && scheda.price);
    const oldFormatted = basePrice !== null ? formatPrice(basePrice) : ((scheda && scheda.price) || '');
    const pct = Number(percent) || 0;

    if (basePrice === null || mode === 'keep' || pct <= 0) {
      return {
        price: oldFormatted,
        oldPrice: oldFormatted,
        deltaLabel: '',
      };
    }

    if (mode === 'drop') {
      const customFloor = parsePrice(scheda && scheda.minPrice);
      const effectiveFloor = Math.max(
        Number(PRICE_FLOOR_EUR) || 1,
        Number.isFinite(customFloor) ? customFloor : 0
      );
      const discounted = Math.max(
        effectiveFloor,
        Math.round(basePrice * (1 - pct / 100) * 100) / 100
      );
      if (Number.isFinite(discounted) && discounted > 0 && discounted !== basePrice) {
        return {
          price: formatPrice(discounted),
          oldPrice: oldFormatted,
          deltaLabel: `-${formatPercentLabel(pct)}%`,
        };
      }
      return {
        price: oldFormatted,
        oldPrice: oldFormatted,
        deltaLabel: '',
      };
    }

    if (mode === 'increase') {
      const increased = Math.round(basePrice * (1 + pct / 100) * 100) / 100;
      if (Number.isFinite(increased) && increased > basePrice) {
        return {
          price: formatPrice(increased),
          oldPrice: oldFormatted,
          deltaLabel: `+${formatPercentLabel(pct)}%`,
        };
      }
    }

    return {
      price: oldFormatted,
      oldPrice: oldFormatted,
      deltaLabel: '',
    };
  }

  function computeAdjustedPrice(scheda) {
    const dropPercent = getActivePriceDropPercent();
    if (dropPercent > 0) {
      const res = computePriceForChoice(scheda, 'drop', dropPercent);
      return res.deltaLabel ? { price: parsePrice(res.price), deltaLabel: res.deltaLabel } : null;
    }

    const increasePercent = getActivePriceIncreasePercent();
    if (increasePercent > 0) {
      const res = computePriceForChoice(scheda, 'increase', increasePercent);
      return res.deltaLabel ? { price: parsePrice(res.price), deltaLabel: res.deltaLabel } : null;
    }

    return null;
  }

  function resolveTargetPriceForScheda(scheda) {
    const adjusted = computeAdjustedPrice(scheda);
    if (adjusted) {
      return {
        price: formatPrice(adjusted.price),
        oldPrice: formatPrice(parsePrice(scheda.price)) || scheda.price || '',
        deltaLabel: adjusted.deltaLabel,
      };
    }

    const parsedBase = parsePrice(scheda && scheda.price);
    return {
      price: parsedBase !== null ? formatPrice(parsedBase) : (scheda && scheda.price) || '',
      oldPrice: parsedBase !== null ? formatPrice(parsedBase) : (scheda && scheda.price) || '',
      deltaLabel: '',
    };
  }

  // Helper DOM sicuro (niente innerHTML su testi utente)
  function createElement(tag, props = {}, ...children) {
    const el = document.createElement(tag);
    let initialValue;

    for (const [key, val] of Object.entries(props)) {
      if (val == null || val === false) continue;
      if (key === 'class') el.className = val;
      else if (key === 'value') initialValue = val;
      else if (key.startsWith('on')) el.addEventListener(key.slice(2), val);
      else el.setAttribute(key, val === true ? '' : val);
    }

    children
      .flat()
      .filter(child => child != null && child !== false)
      .forEach(child => el.append(child));

    if (initialValue !== undefined) el.value = initialValue;
    return el;
  }

  function dataUrlToBlob(dataUrl) {
    const [header, base64Body] = dataUrl.split(',');
    const mimeMatch = (header.match(/:(.*?);/) || [])[1] || 'image/jpeg';
    const binary = atob(base64Body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeMatch });
  }

  // Ridimensiona e comprime un Blob o DataURL in JPEG per non saturare lo storage locale
  async function resizeImageToJpeg(source, maxDimension, quality) {
    const blob = source instanceof Blob ? source : dataUrlToBlob(source);
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);

    if (bitmap.close) bitmap.close();
    return canvas.toDataURL('image/jpeg', quality);
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const textarea = createElement('textarea', { style: 'position:fixed;opacity:0' });
      textarea.value = text;
      document.body.append(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
  }

  function logDebug(...args) {
    debugEntries.push(args.join(' '));
    console.log('[Vinted Schede]', ...args);
  }

  function describeElement(el) {
    if (!el) return 'nessuno';
    const attrs = ['id', 'name', 'placeholder', 'readonly', 'role', 'aria-expanded', 'data-testid']
      .filter(attr => el.hasAttribute(attr))
      .map(attr => ` ${attr}="${el.getAttribute(attr)}"`)
      .join('');
    return `<${el.tagName.toLowerCase()}${attrs}>`;
  }

  // =========================================================================
  // 4. GESTIONE SCHEDE E COLLEGAMENTO AGLI ANNUNCI VINTED
  // =========================================================================

  // Registra un itemId corrente e storico sulla scheda per riconoscerla dopo le ripubblicazioni
  function attachItemIdToScheda(scheda, itemId) {
    if (!scheda || !itemId) return scheda;
    const previousHistory = Array.isArray(scheda.itemHistory) ? scheda.itemHistory : [];
    const updatedHistory = [...new Set([...previousHistory, scheda.itemId, String(itemId)].filter(Boolean))];
    return {
      ...scheda,
      itemId: String(itemId),
      itemHistory: updatedHistory,
    };
  }

  // Cerca una scheda tramite itemId attuale o storico degli id associati
  function findSchedaByItemId(itemId) {
    if (!itemId) return null;
    const targetId = String(itemId);

    const directMatch = Object.values(schedeById).find(s => String(s.itemId || '') === targetId);
    if (directMatch) return directMatch;

    return Object.values(schedeById).find(
      s => Array.isArray(s.itemHistory) && s.itemHistory.includes(targetId)
    ) || null;
  }

  // Tenta di abbinare una card Vinted a una scheda tramite titolo e (se presente) prezzo
  function matchSchedaByCardHint(hint = {}) {
    const wantedTitle = normalizeText(hint.title);
    const wantedPrice = normalizePriceKey(hint.price);
    if (!wantedTitle || wantedTitle.length < 4) return null;

    const matches = Object.values(schedeById).filter(scheda => {
      const schedaTitle = normalizeText(scheda.title);
      if (!schedaTitle) return false;

      const sameTitle = (
        schedaTitle === wantedTitle ||
        schedaTitle.startsWith(wantedTitle) ||
        wantedTitle.startsWith(schedaTitle)
      );
      if (!sameTitle) return false;

      if (!wantedPrice) return true;
      const schedaPrice = normalizePriceKey(scheda.price);
      return !schedaPrice || schedaPrice === wantedPrice;
    });

    // Restituisce il risultato solo se univoco per evitare abbinamenti ambigui
    return matches.length === 1 ? matches[0] : null;
  }

  // Risolve la scheda per un articolo Vinted e, se richiesto, persiste il collegamento
  async function resolveSchedaForItem(itemId, hint = {}, { persist = true } = {}) {
    const linkedScheda = findSchedaByItemId(itemId);
    if (linkedScheda) {
      if (persist && String(linkedScheda.itemId || '') !== String(itemId)) {
        schedeById[linkedScheda.id] = attachItemIdToScheda(linkedScheda, itemId);
        await storageLocal.set({ meta: schedeById });
      }
      return schedeById[linkedScheda.id];
    }

    const guessedScheda = matchSchedaByCardHint(hint);
    if (!guessedScheda) return null;

    const updated = attachItemIdToScheda(guessedScheda, itemId);
    if (persist) {
      schedeById[guessedScheda.id] = updated;
      await storageLocal.set({ meta: schedeById });
    }
    return updated;
  }

  // Salva la bozza attiva (metadati in `meta`, foto separate in `photos:<id>`)
  async function saveDraftScheda() {
    const draft = panelState.draft;
    const { photos, ...metadataOnly } = draft;
    const thumbnail = photos[0] ? await resizeImageToJpeg(photos[0], 160, 0.7) : '';

    const previous = schedeById[draft.id];
    const mergedHistory = [...new Set([
      ...(Array.isArray(previous && previous.itemHistory) ? previous.itemHistory : []),
      ...(Array.isArray(metadataOnly.itemHistory) ? metadataOnly.itemHistory : []),
      previous && previous.itemId,
      metadataOnly.itemId,
    ].filter(Boolean))];

    schedeById[draft.id] = {
      ...metadataOnly,
      itemHistory: mergedHistory,
      thumb: thumbnail,
      updatedAt: Date.now(),
    };

    await storageLocal.set({
      meta: schedeById,
      ['photos:' + draft.id]: photos,
    });

    panelState.dirty = false;
    updateFabBadgeCount();
    refreshCardControls();
  }

  async function removeScheda(schedaId) {
    delete schedeById[schedaId];
    await storageLocal.set({ meta: schedeById });
    await storageLocal.remove('photos:' + schedaId);
    updateFabBadgeCount();
    refreshCardControls();
  }

  // =========================================================================
  // 5. LETTURA CARD, STATISTICHE (VIS/LIKE) E CRITERI DI SELEZIONE
  // =========================================================================

  const extractItemIdFromLink = anchor => ((anchor.getAttribute('href') || '').match(/\/items\/(\d+)/) || [])[1];

  function extractCardHint(cardElement, linkElement) {
    const img = cardElement && cardElement.querySelector('img');
    const cardText = (cardElement && cardElement.innerText) || '';
    const priceMatch = cardText.match(/(\d+(?:[.,]\d{1,2})?)\s*€/);

    return {
      title: ((img && img.alt) || (linkElement && linkElement.title) || '').slice(0, 80),
      price: priceMatch ? priceMatch[1] : '',
    };
  }

  // Risale fino al contenitore completo dell'annuncio per leggere visualizzazioni e preferiti
  function extractCardStats(cardElement) {
    if (!cardElement) return { views: null, likes: null };

    let container = cardElement;
    for (let depth = 0; depth < 4 && container && container.parentElement; depth++) {
      const textLower = (container.innerText || container.textContent || '').toLowerCase();
      if (/visualizz|preferit|like/.test(textLower) && /€|\d/.test(textLower)) break;
      container = container.parentElement;
    }

    const rawText = ((container && (container.innerText || container.textContent)) || '')
      .replace(/\s+/g, ' ')
      .trim();
    const lowerText = rawText.toLowerCase();

    const viewsMatch = lowerText.match(/(?:^|\s|[^\d])(\d+)\s*(?:visualizz\w*|vis\b|view\w*)/i);
    const likesMatch = lowerText.match(/(?:^|\s|[^\d])(\d+)\s*(?:preferit\w*|like\w*|fav\w*)/i);

    return {
      views: viewsMatch ? parseInt(viewsMatch[1], 10) : null,
      likes: likesMatch ? parseInt(likesMatch[1], 10) : null,
    };
  }

  // Verifica se un candidato rispetta i limiti inseriti dall'utente (strettamente minori: `<`)
  function matchesSelectionCriteria(candidate) {
    const rawViews = String(maxViewsThreshold ?? '').trim();
    const rawLikes = String(maxLikesThreshold ?? '').trim();
    const hasViewsFilter = rawViews !== '';
    const hasLikesFilter = rawLikes !== '';

    if (!hasViewsFilter && !hasLikesFilter) return false;

    const viewsLimit = hasViewsFilter ? Number(rawViews) : Infinity;
    const likesLimit = hasLikesFilter ? Number(rawLikes) : Infinity;

    if (hasViewsFilter) {
      if (typeof candidate.views !== 'number' || Number.isNaN(candidate.views) || Number.isNaN(viewsLimit)) {
        return false;
      }
      if (candidate.views >= viewsLimit) return false;
    }

    if (hasLikesFilter) {
      if (typeof candidate.likes !== 'number' || Number.isNaN(candidate.likes) || Number.isNaN(likesLimit)) {
        return false;
      }
      if (candidate.likes >= likesLimit) return false;
    }

    return true;
  }

  // =========================================================================
  // 6. COMPILAZIONE AUTOMATICA DEL MODULO "VENDI UN ARTICOLO"
  // =========================================================================

  function getFieldDescriptor(el) {
    const labelText = el.labels && el.labels[0] ? el.labels[0].textContent : '';
    return [
      el.id,
      el.name,
      el.getAttribute('data-testid'),
      el.getAttribute('aria-label'),
      el.placeholder,
      labelText,
    ]
      .join(' ')
      .toLowerCase();
  }

  function findFormField(keywords, selector) {
    return [...document.querySelectorAll(selector)].find(el => {
      if (el.type === 'file' || el.type === 'hidden') return false;
      const descriptor = getFieldDescriptor(el);
      return keywords.some(word => descriptor.includes(word));
    });
  }

  // Aggiorna input/textarea usando il setter nativo così React rileva il cambiamento
  function setReactInputValue(el, value) {
    const safeValue = value == null || Number.isNaN(value) || String(value).trim().toLowerCase() === 'nan'
      ? ''
      : String(value);

    const prototype = el.tagName === 'TEXTAREA'
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;

    el.focus();
    const nativeSetter = Object.getOwnPropertyDescriptor(prototype, 'value');
    if (nativeSetter && nativeSetter.set) {
      nativeSetter.set.call(el, safeValue);
    } else {
      el.value = safeValue;
    }
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: safeValue }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.blur();
  }

  function typeIntoSearchBox(el, value) {
    el.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function snapshotDropdownArea(trigger, beforeSet) {
    const rect = trigger.getBoundingClientRect();
    const visibleEls = [...document.querySelectorAll('body *')].filter(isVisible);
    const freshCount = visibleEls.filter(el => !beforeSet.has(el)).length;

    const nearbyTexts = visibleEls
      .filter(el => {
        const r = el.getBoundingClientRect();
        return (
          el.children.length === 0 &&
          normalizeText(el.textContent) &&
          r.top >= rect.top - 2 &&
          r.top < rect.bottom + 700 &&
          r.left >= rect.left - 40 &&
          r.right <= rect.right + 40
        );
      })
      .slice(0, 14)
      .map(el => normalizeText(el.textContent).slice(0, 30));

    return `nuovi elementi visibili: ${freshCount}; testi sotto la casella: ${nearbyTexts.join(' | ') || 'nessuno'}`;
  }

  // Simula un clic completo evitando link o pulsanti "Salva bozza"
  function simulateRealClick(el) {
    const parentLink = el.closest && el.closest('a[href]');
    if (parentLink) {
      logDebug('clic BLOCCATO su un link:', parentLink.getAttribute('href'));
      return;
    }
    if (/^(salva bozza)$/.test(normalizeText(el.textContent))) {
      logDebug('clic BLOCCATO su', normalizeText(el.textContent));
      return;
    }

    const fireEvent = (eventType, EventClass, extra = {}) => {
      el.dispatchEvent(new EventClass(eventType, {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...extra,
      }));
    };

    fireEvent('pointerdown', PointerEvent, { pointerType: 'mouse', isPrimary: true, buttons: 1 });
    fireEvent('mousedown', MouseEvent, { buttons: 1 });
    if (el.focus) el.focus();
    fireEvent('pointerup', PointerEvent, { pointerType: 'mouse', isPrimary: true });
    fireEvent('mouseup', MouseEvent, {});
    fireEvent('click', MouseEvent, {});
  }

  // Simula un clic alle coordinate centrali dell'elemento
  function simulateClickAtCenter(el) {
    const rect = el.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const hitEl = document.elementFromPoint(x, y);
    const target = hitEl && (hitEl === el || el.contains(hitEl)) ? hitEl : el;

    const mouseInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      detail: 1,
    };
    const pointerInit = { ...mouseInit, pointerType: 'mouse', isPrimary: true, pointerId: 1 };

    target.dispatchEvent(new PointerEvent('pointerover', pointerInit));
    target.dispatchEvent(new MouseEvent('mouseover', mouseInit));
    target.dispatchEvent(new PointerEvent('pointermove', pointerInit));
    target.dispatchEvent(new MouseEvent('mousemove', mouseInit));
    target.dispatchEvent(new PointerEvent('pointerdown', { ...pointerInit, buttons: 1 }));
    target.dispatchEvent(new MouseEvent('mousedown', { ...mouseInit, buttons: 1 }));
    if (el.focus) el.focus();
    target.dispatchEvent(new PointerEvent('pointerup', pointerInit));
    target.dispatchEvent(new MouseEvent('mouseup', mouseInit));
    target.dispatchEvent(new MouseEvent('click', mouseInit));
  }

  function findDropdownTrigger(keywords) {
    const matches = [...document.querySelectorAll('input, select, button, [role="combobox"], [role="button"], [data-testid]')].filter(el => {
      if (el.type === 'file' || el.type === 'hidden' || !isVisible(el)) return false;
      const desc = getFieldDescriptor(el);
      return keywords.some(w => desc.includes(w)) && !/package|pacco|parcel/.test(desc);
    });

    const outermost = matches.find(el => !matches.some(other => other !== el && el.contains(other)));
    if (outermost) {
      return outermost.matches('input, select')
        ? outermost
        : (outermost.querySelector(TEXT_INPUT_SELECTOR) || outermost);
    }

    const labels = [...document.querySelectorAll('label, span, div, p, h1, h2, h3, h4')].filter(
      el => el.children.length === 0 && isVisible(el) && keywords.some(w => normalizeText(el.textContent).startsWith(w))
    );

    for (const label of labels) {
      let ancestor = label.parentElement;
      for (let level = 0; level < 6 && ancestor; level++, ancestor = ancestor.parentElement) {
        const inputs = [...ancestor.querySelectorAll(TEXT_INPUT_SELECTOR)].filter(isVisible);
        if (inputs.length === 1) return inputs[0];
        if (inputs.length > 1) break;
      }
    }
    return null;
  }

  function findDropdownOption(wantedValue, beforeSet, trigger, referenceEl = trigger) {
    const refRect = referenceEl.getBoundingClientRect();
    const escaped = wantedValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const compactText = s => s.replace(/[^a-z0-9à-ü]/g, '');
    const compactWanted = compactText(wantedValue);
    const isNumeric = /^\d+([.,]\d+)?$/.test(wantedValue);

    const startRegex = new RegExp(`^${escaped}(?![a-z0-9à-ü])`);
    const wordRegex = new RegExp(`(^|[^a-z0-9à-ü])${escaped}([^a-z0-9à-ü]|$)`);
    const numberRegex = new RegExp(`(^|[^0-9])${escaped}([^0-9]|$)`);

    const matchTiers = [
      t => t === wantedValue,
      t => startRegex.test(t),
      t => t.length <= 40 && (isNumeric ? numberRegex : wordRegex).test(t),
      t => compactWanted.length >= 3 && t.length <= 40 && compactText(t).includes(compactWanted),
      t => wantedValue.length > 3 && t.startsWith(wantedValue),
    ];

    const isNearTrigger = el => {
      const r = el.getBoundingClientRect();
      return r.top >= refRect.top - 2 && r.left >= refRect.left - 40 && r.right <= refRect.right + 40;
    };

    const candidateEls = [...document.querySelectorAll('body *')].filter(
      el => isVisible(el) &&
        el !== trigger &&
        !trigger.contains(el) &&
        el.querySelectorAll('*').length <= 15 &&
        !el.matches('input, textarea, script, style')
    );

    for (const [onlyNew, onlyNear] of [[true, true], [true, false], [false, true]]) {
      const pool = candidateEls.filter(
        el => (!onlyNew || !beforeSet.has(el)) && (!onlyNear || isNearTrigger(el))
      );

      for (const testFn of matchTiers) {
        const hits = pool.filter(el => testFn(normalizeText(el.textContent)));
        const deepestHits = hits.filter(el => !hits.some(other => other !== el && el.contains(other)));
        if (deepestHits.length) return deepestHits[0];
      }
    }

    return null;
  }

  // Spunta una eventuale checkbox/radio associata alla voce scelta (senza mai deselezionarla)
  async function ensureOptionCheckboxChecked(optionEl) {
    await sleep(250);
    let node = optionEl;
    for (let level = 0; level < 4 && node; level++, node = node.parentElement) {
      const boxes = node.querySelectorAll('input[type="checkbox"], input[type="radio"], [role="checkbox"]');
      if (boxes.length === 1) {
        const box = boxes[0];
        const isUnchecked = box.matches('input')
          ? !box.checked
          : box.getAttribute('aria-checked') === 'false';
        if (isUnchecked) simulateRealClick(box);
        return;
      }
      if (boxes.length > 1) return;
    }
  }

  function closeOpenMenu() {
    const active = document.activeElement;
    if (active) {
      active.dispatchEvent(new KeyboardEvent('keydown', {
        key: 'Escape',
        code: 'Escape',
        keyCode: 27,
        bubbles: true,
      }));
      if (active.blur) active.blur();
    }
  }

  function findTriggerByHint(regex) {
    return (
      [...document.querySelectorAll(TEXT_INPUT_SELECTOR)].find(
        input => isVisible(input) && regex.test(input.placeholder || '')
      ) ||
      [...document.querySelectorAll('body *')]
        .filter(el => isVisible(el) && el.children.length === 0 && regex.test(normalizeText(el.textContent)))
        .map(el => el.closest('input, button, [role="combobox"], [role="button"]') || el.parentElement)[0] ||
      null
    );
  }

  // Seleziona una o più voci in un menu a tendina di Vinted; ritorna null se ok o stringa di errore
  async function selectDropdownOption(
    keywords,
    rawValue,
    { search = false, multi = false, max = 5, aliases = {}, isSize = false, hintRegex = null } = {}
  ) {
    let trigger = null;
    if (hintRegex) {
      for (let i = 0; i < 8 && !(trigger = findTriggerByHint(hintRegex)); i++) await sleep(500);
    }
    if (!trigger) trigger = findDropdownTrigger(keywords);
    for (let i = 0; i < 8 && !trigger; i++) {
      await sleep(500);
      trigger = findDropdownTrigger(keywords);
    }

    if (!trigger) {
      logDebug(keywords[0], '-> casella NON trovata');
      return 'campo non trovato';
    }

    logDebug(keywords[0], '-> casella trovata:', describeElement(trigger));
    trigger.style.outline = '3px solid #e53935';
    setTimeout(() => { trigger.style.outline = ''; }, 3000);

    const desiredList = (multi ? rawValue.split(/[,;/]+/) : [rawValue])
      .map(normalizeText)
      .filter(Boolean)
      .slice(0, max);

    if (trigger.tagName === 'SELECT') {
      const matchedOpt = [...trigger.options].find(
        opt => normalizeText(opt.textContent).startsWith(desiredList[0])
      );
      if (!matchedOpt) return `voce "${desiredList[0]}" non trovata`;
      trigger.value = matchedOpt.value;
      trigger.dispatchEvent(new Event('change', { bubbles: true }));
      return null;
    }

    trigger.scrollIntoView({ block: 'center' });
    await sleep(200);

    const beforeDomSet = new Set(document.querySelectorAll('*'));
    const openMenu = async () => {
      simulateRealClick(trigger);
      await sleep(800);
    };

    await openMenu();
    logDebug(keywords[0], '-> dopo il clic:', snapshotDropdownArea(trigger, beforeDomSet));

    if (search) {
      const searchBox = (trigger.tagName === 'INPUT' && !trigger.readOnly)
        ? trigger
        : [...document.querySelectorAll(TEXT_INPUT_SELECTOR)].find(
            input => input !== trigger && !beforeDomSet.has(input) && isVisible(input)
          );
      if (searchBox) {
        typeIntoSearchBox(searchBox, rawValue);
        await sleep(1000);
      }
    }

    const findSizeTab = tabLabel => {
      const tr = trigger.getBoundingClientRect();
      const hits = [...document.querySelectorAll('body *')].filter(el => {
        if (!isVisible(el) || el === trigger || trigger.contains(el)) return false;
        if (el.querySelectorAll('*').length > 5 || normalizeText(el.textContent) !== tabLabel) return false;
        const r = el.getBoundingClientRect();
        return r.top >= tr.top && r.left >= tr.left - 40 && r.right <= tr.right + 40;
      });
      return hits.find(el => !hits.some(other => other !== el && el.contains(other)));
    };

    for (const [index, wanted] of desiredList.entries()) {
      const candidateNames = [wanted, ...(aliases[wanted] || [])];
      if (isSize && /^\d+$/.test(wanted)) candidateNames.unshift(`it ${wanted}`);

      const lookupOption = () => {
        for (const name of candidateNames) {
          const found = findDropdownOption(name, beforeDomSet, trigger);
          if (found) return found;
        }
        return null;
      };

      let optionEl = lookupOption();
      if (!optionEl && index > 0) {
        await openMenu();
        optionEl = lookupOption();
      }

      if (!optionEl && isSize) {
        for (const tabCode of ['it', 'eu', 'fr', 'uk', 'us']) {
          const tabEl = findSizeTab(tabCode);
          if (!tabEl) continue;
          logDebug(keywords[0], '-> provo la scheda', tabCode.toUpperCase());
          simulateRealClick(tabEl);
          await sleep(500);
          optionEl = lookupOption();
          if (optionEl) break;
        }
      }

      if (!optionEl && !search && trigger.tagName === 'INPUT' && !trigger.readOnly) {
        typeIntoSearchBox(trigger, wanted);
        await sleep(900);
        optionEl = lookupOption();
      }

      if (!optionEl) {
        logDebug(keywords[0], `-> voce "${wanted}" NON trovata;`, snapshotDropdownArea(trigger, beforeDomSet));
        return `voce "${wanted}" non trovata`;
      }

      logDebug(keywords[0], '-> clic su', describeElement(optionEl), `"${normalizeText(optionEl.textContent).slice(0, 30)}"`);
      optionEl.scrollIntoView({ block: 'nearest' });
      simulateRealClick(optionEl);
      await ensureOptionCheckboxChecked(optionEl);
      await sleep(400);
    }

    logDebug(keywords[0], '-> valore dopo la scelta:', trigger.value || normalizeText(trigger.textContent).slice(0, 40));

    const confirmBtn = [...document.querySelectorAll('button')].find(
      btn => !beforeDomSet.has(btn) && isVisible(btn) && /^(conferma|applica|ok|fatto|salva|chiudi)$/.test(normalizeText(btn.textContent))
    );
    if (confirmBtn) simulateRealClick(confirmBtn);
    else closeOpenMenu();

    await sleep(300);
    return null;
  }

  // Seleziona la categoria seguendo i passaggi separati da ">"
  async function selectCategoryPath(categoryPath) {
    const steps = categoryPath.split('>').map(normalizeText).filter(Boolean);
    const findCategoryLeaf = () => (
      [...document.querySelectorAll('body *')].find(
        el => isVisible(el) && el.children.length === 0 && /^seleziona una categoria$/.test(normalizeText(el.textContent))
      ) ||
      [...document.querySelectorAll('input')].find(
        input => isVisible(input) && /seleziona una categoria/i.test(input.placeholder)
      )
    );

    let leaf = findCategoryLeaf();
    for (let i = 0; i < 8 && !leaf; i++) {
      await sleep(500);
      leaf = findCategoryLeaf();
    }

    if (!leaf) {
      logDebug('categoria -> casella NON trovata');
      return 'campo non trovato o già scelto';
    }

    let container = leaf;
    for (let i = 0; i < 6 && container.parentElement && container.getBoundingClientRect().width < 300; i++) {
      container = container.parentElement;
    }

    logDebug('categoria -> casella trovata:', describeElement(container));
    leaf.scrollIntoView({ block: 'center' });
    await sleep(200);

    const beforeDomSet = new Set(document.querySelectorAll('*'));
    simulateRealClick(container);
    await sleep(900);
    logDebug('categoria -> dopo il clic:', snapshotDropdownArea(container, beforeDomSet));

    for (const step of steps) {
      const optionEl = findDropdownOption(step, beforeDomSet, leaf, container);
      if (!optionEl) {
        logDebug(`categoria -> voce "${step}" NON trovata;`, snapshotDropdownArea(container, beforeDomSet));
        return `voce "${step}" non trovata`;
      }
      logDebug('categoria -> clic su', describeElement(optionEl), `"${normalizeText(optionEl.textContent).slice(0, 30)}"`);
      optionEl.scrollIntoView({ block: 'nearest' });
      simulateRealClick(optionEl);
      await sleep(800);
    }

    return null;
  }

  // Compila il modulo "Vendi un articolo" a partire da una scheda completa di foto
  async function fillSellForm(schedaData, { silent = false } = {}) {
    debugEntries.length = 0;
    const completedFields = [];
    const missingFields = [];

    const fileInput = document.querySelector('input[type="file"]');
    const titleInput = findFormField(['title', 'titolo'], 'input');

    if (!fileInput && !titleInput) {
      if (!silent) showToast('Questa non sembra la pagina "Vendi un articolo". Aprila e riprova.');
      return null;
    }

    // Inserisce prima le foto perché il upload può far aggiornare il DOM del form
    if (schedaData.photos.length) {
      if (fileInput) {
        const dataTransfer = new DataTransfer();
        schedaData.photos.forEach((photoDataUrl, idx) => {
          const file = new File(
            [dataUrlToBlob(photoDataUrl)],
            `foto-${idx + 1}.jpg`,
            { type: 'image/jpeg' }
          );
          dataTransfer.items.add(file);
        });
        fileInput.files = dataTransfer.files;
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        completedFields.push('foto');
        await sleep(800);
      } else {
        missingFields.push('foto');
      }
    }

    const fillTextField = (fieldName, value, targetEl) => {
      if (!value) return;
      if (targetEl) {
        setReactInputValue(targetEl, value);
        completedFields.push(fieldName);
      } else {
        missingFields.push(fieldName);
      }
    };

    fillTextField('titolo', schedaData.title, findFormField(['title', 'titolo'], 'input'));
    fillTextField(
      'descrizione',
      schedaData.description,
      findFormField(['description', 'descrizione'], 'textarea') || findFormField(['description', 'descrizione'], 'input')
    );

    const priceEl = findFormField(['price', 'prezzo'], 'input');
    fillTextField('prezzo', schedaData.price, priceEl);
    if (priceEl && schedaData.price) {
      await sleep(200);
      if (normalizePriceKey(priceEl.value) !== normalizePriceKey(schedaData.price)) {
        setReactInputValue(priceEl, schedaData.price);
      }
      logDebug('prezzo impostato su modulo:', priceEl.value);
    }

    if (schedaData.category) {
      let categoryError;
      try {
        categoryError = await selectCategoryPath(schedaData.category);
      } catch (err) {
        console.error('[Vinted Schede] categoria', err);
        categoryError = `errore: ${err.message}`;
      }
      if (categoryError) {
        missingFields.push(`categoria (${categoryError})`);
        closeOpenMenu();
        await sleep(300);
      } else {
        completedFields.push('categoria');
      }
      await sleep(1500); // Attende che compaiano i campi dipendenti dalla categoria (brand, taglia, ecc.)
    }

    const dropdownSpecs = [
      ['brand', schedaData.brand, ['brand', 'marca'], { search: true }],
      ['taglia', schedaData.size, ['taglia', 'size'], { isSize: true, hintRegex: /seleziona una taglia/i }],
      ['condizioni', schedaData.condition, ['condizion', 'condition'], {
        aliases: {
          'nuovo con cartellino': ['nuovo con etichetta'],
          'nuovo senza cartellino': ['nuovo senza etichetta'],
          'ottime condizioni': ['ottimo', 'ottima'],
          'buone condizioni': ['buono', 'buona'],
          'condizioni soddisfacenti': ['soddisfacente', 'soddisfacenti'],
        },
      }],
      ['colore', schedaData.color, ['colori', 'color'], { multi: true, max: 2 }],
      ['materiale', schedaData.material, ['material'], { multi: true }],
    ];

    for (const [fieldName, value, keywords, options] of dropdownSpecs) {
      if (!value) continue;
      let pickerError;
      try {
        pickerError = await selectDropdownOption(keywords, value, options);
      } catch (err) {
        console.error('[Vinted Schede]', fieldName, err);
        pickerError = `errore: ${err.message}`;
      }
      if (pickerError) {
        missingFields.push(`${fieldName} (${pickerError})`);
        closeOpenMenu();
        await sleep(300);
      } else {
        completedFields.push(fieldName);
      }
      await sleep(400);
    }

    if (!silent) {
      const doneMsg = completedFields.length
        ? `Compilati: ${completedFields.join(', ')}.`
        : 'Nessun campo compilato.';
      const missingMsg = missingFields.length
        ? ` Da fare a mano: ${missingFields.join(', ')}. Rapporto copiato negli appunti: incollalo in chat.`
        : '';
      showToast(`${doneMsg}${missingMsg}`, 20000);
    }

    await copyToClipboard(debugEntries.join('\n'));
    return { done: completedFields, missing: missingFields };
  }

  // =========================================================================
  // 7. INTERFACCIA: SHADOW DOM, MODALE PREZZO, SCHEDE, BATCH BAR E JOB BAR
  // =========================================================================

  const CARD_CONTROLS_CSS = `
    .vsk-card-actions {
      position: absolute;
      top: 8px;
      left: 8px;
      z-index: 6;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    .vsk-badge,
    .vsk-repub {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      height: 24px;
      padding: 0 8px;
      border-radius: 7px;
      border: 1px solid rgba(255, 255, 255, .14);
      background: rgba(15, 20, 22, .62);
      backdrop-filter: blur(6px);
      -webkit-backdrop-filter: blur(6px);
      color: rgba(255, 255, 255, .92);
      font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
      font-size: 11px;
      font-weight: 500;
      line-height: 1;
      letter-spacing: .005em;
      white-space: nowrap;
      cursor: pointer;
      opacity: .84;
      transition: opacity .15s ease, transform .15s ease, background .15s ease, border-color .15s ease, color .15s ease;
    }

    *:hover > .vsk-card-actions .vsk-badge,
    *:hover > .vsk-card-actions .vsk-repub,
    .vsk-card-actions:hover .vsk-badge,
    .vsk-card-actions:hover .vsk-repub,
    .vsk-badge:focus-visible,
    .vsk-repub:focus-visible {
      opacity: 1;
    }

    .vsk-badge:hover {
      background: rgba(15, 20, 22, .86);
      border-color: rgba(255, 255, 255, .28);
      color: #ffffff;
    }

    .vsk-badge.vsk-has::before {
      content: "";
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: #38d9a9;
      flex: none;
    }

    .vsk-badge.vsk-has:hover {
      border-color: rgba(56, 217, 169, .55);
    }

    .vsk-repub {
      color: rgba(224, 247, 250, .9);
    }

    .vsk-repub:hover {
      background: rgba(0, 119, 130, .88);
      border-color: rgba(128, 222, 234, .5);
      color: #ffffff;
    }

    .vsk-badge:active,
    .vsk-repub:active {
      transform: scale(.96);
    }
  `;

  function ensureCardControlsStyle() {
    if (!document.head) return;
    if (!document.getElementById('vsk-card-styles')) {
      document.head.append(createElement('style', { id: 'vsk-card-styles' }, CARD_CONTROLS_CSS));
    }
  }

  const PANEL_CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    [hidden] { display: none !important; }
    button { font: inherit; cursor: pointer; }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible { outline: 2px solid #26c6da; outline-offset: 2px; }

    .fab { position: fixed; right: 20px; bottom: 20px; z-index: 2147483000;
           display: inline-flex; align-items: center; gap: 9px;
           padding: 11px 16px 11px 14px; border: 1px solid rgba(124, 214, 222, .42); border-radius: 999px;
           background: linear-gradient(135deg, #008996 0%, #005c65 100%); color: #fff;
           font-size: 13.5px; font-weight: 700; letter-spacing: .01em;
           box-shadow: 0 8px 24px rgba(0, 0, 0, .34), 0 0 0 1px rgba(255, 255, 255, .08) inset;
           transition: transform .18s cubic-bezier(.22,1,.36,1), box-shadow .18s ease, filter .18s ease; }
    .fab:hover { transform: translateY(-2px); filter: brightness(1.07);
                 box-shadow: 0 12px 28px rgba(0, 92, 101, .45), 0 0 0 1px rgba(178, 235, 242, .45) inset; }
    .fab:active { transform: translateY(0) scale(.98); }
    .fab-icon { display: inline-flex; align-items: center; justify-content: center;
                width: 24px; height: 24px; border-radius: 999px;
                background: rgba(255, 255, 255, .16); font-size: 13px; line-height: 1; }
    .fab-label { line-height: 1; }
    .fab-count { display: inline-flex; align-items: center; justify-content: center;
                 min-width: 22px; height: 22px; padding: 0 6px; border-radius: 999px;
                 background: rgba(12, 24, 27, .42); border: 1px solid rgba(255, 255, 255, .22);
                 color: #e0f7fa; font-size: 11.5px; font-weight: 700; line-height: 1; }

    .drawer-backdrop { position: fixed; inset: 0; z-index: 2147483000;
                       background: rgba(10, 18, 20, .52); backdrop-filter: blur(3px); }

    .drawer { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
              z-index: 2147483001; display: flex; flex-direction: column;
              width: min(640px, 94vw); height: min(86vh, 820px); max-width: 94vw; max-height: 90vh;
              overflow: hidden; border-radius: 18px; border: 1px solid #d8e4e6;
              background: #f8fbfb; color: #162022;
              box-shadow: 0 20px 54px rgba(0, 0, 0, .38), 0 2px 10px rgba(0, 0, 0, .12); }

    .head { display: flex; align-items: center; justify-content: space-between; gap: 10px;
            padding: 15px 20px; border-bottom: 1px solid #e2ecee; background: #fff; user-select: none; }
    .head-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .head-badge { display: inline-flex; align-items: center; justify-content: center;
                  width: 34px; height: 34px; border-radius: 10px;
                  background: #e6f4f5; border: 1px solid #b8dfe3; font-size: 16px; line-height: 1; }
    .head-titles { min-width: 0; }
    .head h2 { margin: 0; font-size: 16.5px; font-weight: 700; color: #132224; line-height: 1.25; }
    .head-sub { margin-top: 2px; font-size: 12px; color: #617477; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .head-actions { display: flex; align-items: center; gap: 4px; }
    .icon { display: inline-flex; align-items: center; justify-content: center;
            width: 32px; height: 32px; border: 1px solid transparent; border-radius: 9px;
            background: transparent; font-size: 16px; line-height: 1; color: #485b5e;
            transition: background .15s ease, color .15s ease, border-color .15s ease; }
    .icon:hover { background: #eef5f6; border-color: #d6e5e7; color: #132224; }

    .body { flex: 1; overflow-y: auto; padding: 18px 20px; }
    .foot { display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
            padding: 13px 20px; border-top: 1px solid #e2ecee; background: #fff; }

    .btn { padding: 8px 14px; border: 1px solid #c9d7d9; border-radius: 10px; background: #fff;
           color: #162022; font-size: 13px; font-weight: 600;
           transition: background .15s ease, border-color .15s ease, transform .12s ease; }
    .btn:hover { background: #eef5f6; border-color: #b1c6c9; }
    .btn:active { transform: scale(.98); }
    .btn.primary { border-color: #007782; background: linear-gradient(135deg, #008591 0%, #006670 100%); color: #fff; }
    .btn.primary:hover { filter: brightness(1.06); }
    .btn.danger { margin-left: auto; border-color: #e3b8b8; background: #fff8f8; color: #b12626; }
    .btn.danger:hover { background: #fdeaea; border-color: #d49898; }
    .link { border: 0; background: none; padding: 0; color: #007782; font-size: inherit; font-weight: 600; text-decoration: underline; }

    .toolbar { display: flex; gap: 8px; margin-bottom: 12px; }
    .bk { align-items: center; flex-wrap: wrap; padding: 10px 12px; border-radius: 12px;
          background: #fff; border: 1px solid #e2ecee; }
    .bk .hint { margin: 0 0 0 auto; font-size: 12px; color: #647679; }
    .search { flex: 1; padding: 9px 12px; border: 1px solid #c9d7d9; border-radius: 10px;
              background: #fff; color: #162022; font-size: 13.5px; transition: border-color .15s ease, box-shadow .15s ease; }
    .search:focus { border-color: #007782; box-shadow: 0 0 0 3px rgba(0, 119, 130, .14); outline: none; }
    .banner { margin-bottom: 14px; padding: 11px 14px; border-radius: 12px;
              background: #e6f4f5; border: 1px solid #b6dde1; color: #123539; font-size: 13px; line-height: 1.5; }
    .empty { padding: 40px 16px; text-align: center; color: #607275; font-size: 13.5px; line-height: 1.6;
             background: #fff; border: 1px dashed #cddadd; border-radius: 14px; }

    .row { display: flex; align-items: center; gap: 12px; width: 100%; margin-bottom: 8px; padding: 9px 11px;
           border: 1px solid #e2ecee; border-radius: 12px; background: #fff; text-align: left;
           transition: border-color .15s ease, background .15s ease, transform .12s ease; }
    .row:hover { border-color: #007782; background: #f4fafb; transform: translateY(-1px); }
    .thumb { flex: none; width: 54px; height: 54px; border-radius: 10px; background: #e8eff0; object-fit: cover; border: 1px solid #dde7e9; }
    .row-info { min-width: 0; flex: 1; }
    .row .t { font-size: 13.5px; font-weight: 700; color: #162022; line-height: 1.35; }
    .row .s { margin-top: 3px; font-size: 12px; color: #65777a; }
    .row .s.linked { color: #007782; font-weight: 600; }

    .link-info { margin: 0 0 14px; padding: 9px 12px; border-radius: 10px;
                 background: #fff; border: 1px solid #e2ecee; font-size: 12.5px; color: #526467; }

    .field { margin-bottom: 13px; padding: 11px 13px; border-radius: 12px; background: #fff; border: 1px solid #e2ecee; }
    .field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
    .field label { font-size: 12.5px; font-weight: 700; color: #1e2e31; }
    .field-actions { display: inline-flex; align-items: center; gap: 6px; }
    .copy { padding: 3px 9px; border: 1px solid #c9d7d9; border-radius: 7px; background: #f8fbfb;
            color: #2d4043; font-size: 11.5px; font-weight: 600; transition: background .15s ease, border-color .15s ease; }
    .copy:hover { background: #e8f2f3; border-color: #9dc0c4; }
    .field input, .field select, .field textarea { width: 100%; padding: 8px 10px; border: 1px solid #cfdce0;
                                                   border-radius: 8px; background: #fcfefe; color: #162022;
                                                   font-size: 13.5px; transition: border-color .15s ease, box-shadow .15s ease; }
    .field input:focus, .field select:focus, .field textarea:focus { border-color: #007782; box-shadow: 0 0 0 3px rgba(0, 119, 130, .12); outline: none; background: #fff; }
    .field textarea { resize: vertical; line-height: 1.45; }

    .photos-box { margin-top: 14px; padding: 12px 13px; border-radius: 12px; background: #fff; border: 1px solid #e2ecee; }
    .photos-title { margin: 0 0 8px; font-size: 12.5px; font-weight: 700; color: #1e2e31; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(94px, 1fr)); gap: 8px;
            padding: 8px; border: 2px dashed #c6d6d8; border-radius: 10px; background: #f8fbfb; }
    .grid.over { border-color: #007782; background: #e8f4f5; }
    .ph { position: relative; aspect-ratio: 1; overflow: hidden; border-radius: 8px; background: #e6eef0; cursor: grab; user-select: none; }
    .ph:active { cursor: grabbing; }
    .ph.dragging { opacity: .45; }
    .ph.drop-target { outline: 2px solid #007782; outline-offset: -2px; }
    .ph img { width: 100%; height: 100%; object-fit: cover; display: block; pointer-events: none; }
    .ph .idx { position: absolute; top: 4px; left: 4px; padding: 2px 6px; border-radius: 999px; background: rgba(0,0,0,.68); color: #fff; font-size: 11px; font-weight: 600; line-height: 1.2; }
    .ph .x { position: absolute; top: 4px; right: 4px; border: 0; border-radius: 999px; background: rgba(0,0,0,.68); color: #fff; font-size: 12px; line-height: 1; padding: 4px 7px; }
    .ph .cover { position: absolute; bottom: 4px; left: 4px; border: 0; border-radius: 999px; background: rgba(0,0,0,.68); color: #fff; font-size: 11px; line-height: 1.2; padding: 3px 8px; }
    .ph .cover:hover { background: rgba(0,0,0,.88); }
    .ph .cover.is { background: #007782; cursor: default; }
    .ph .move-bar { position: absolute; bottom: 4px; right: 4px; display: flex; gap: 2px; }
    .ph .mv { border: 0; border-radius: 6px; background: rgba(0,0,0,.68); color: #fff; font-size: 11px; line-height: 1; padding: 3px 6px; }
    .ph .mv:hover { background: rgba(0,0,0,.88); }
    .add { display: flex; align-items: center; justify-content: center; aspect-ratio: 1; border: 1px solid #c6d6d8;
           border-radius: 8px; background: #fff; color: #3c5053; font-size: 12.5px; font-weight: 600; text-align: center; padding: 6px; }
    .add:hover { background: #eef5f6; border-color: #007782; color: #006670; }
    .hint { margin: 8px 0 0; font-size: 12px; color: #647679; line-height: 1.4; }

    /* Modale scelta ribasso/rialzo % al clic su Ripubblica */
    .repub-backdrop { position: fixed; inset: 0; z-index: 2147483004;
                      background: rgba(8, 14, 16, .62); backdrop-filter: blur(3px); }
    .repub-modal { position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
                   z-index: 2147483005; width: min(440px, 92vw);
                   border-radius: 18px; border: 1px solid #2e3d42;
                   background: linear-gradient(165deg, #1b2225 0%, #13181a 100%); color: #f2f7f8;
                   padding: 20px 22px;
                   box-shadow: 0 24px 60px rgba(0, 0, 0, .65), 0 0 0 1px rgba(255, 255, 255, .05) inset; }
    .repub-modal-title { margin: 0; font-size: 16.5px; font-weight: 700; color: #fff; }
    .repub-modal-sub { margin: 4px 0 16px; font-size: 12.5px; color: #9db4ba;
                       white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .repub-modes { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin-bottom: 14px; }
    .repub-mode-btn { display: flex; flex-direction: column; align-items: center; gap: 3px;
                      padding: 10px 8px; border-radius: 11px; border: 1px solid #334247;
                      background: #1d2528; color: #d5e2e5; font-size: 12px; font-weight: 600;
                      transition: background .15s ease, border-color .15s ease, color .15s ease; }
    .repub-mode-btn:hover { background: #253034; border-color: #485d63; }
    .repub-mode-btn.active.keep { background: rgba(38, 198, 218, .15); border-color: #26c6da; color: #fff; }
    .repub-mode-btn.active.drop { background: rgba(56, 217, 169, .18); border-color: #38d9a9; color: #fff; }
    .repub-mode-btn.active.increase { background: rgba(251, 191, 36, .16); border-color: #fbbf24; color: #fff; }
    .repub-pct-box { display: flex; flex-direction: column; gap: 6px; margin-bottom: 12px; }
    .repub-pct-box label { font-size: 12px; font-weight: 700; color: #9db4ba; }
    .repub-pct-row { display: flex; align-items: center; gap: 8px; }
    .repub-pct-input { flex: 1; padding: 9px 12px; border-radius: 10px; border: 1px solid #39484d;
                       background: #121719; color: #fff; font-size: 14.5px; font-weight: 700; }
    .repub-pct-input:focus { border-color: #26c6da; box-shadow: 0 0 0 3px rgba(38, 198, 218, .18); outline: none; }
    .repub-pct-unit { font-size: 14px; font-weight: 700; color: #9db4ba; }
    .repub-preview { padding: 10px 12px; border-radius: 11px; margin-bottom: 16px;
                     background: rgba(255, 255, 255, .04); border: 1px solid #2a373b;
                     font-size: 12.5px; line-height: 1.45; color: #c7d9dd; }
    .repub-preview strong { color: #fff; font-size: 13.5px; }
    .repub-modal-foot { display: flex; justify-content: flex-end; gap: 8px; }
    .repub-cancel-btn { padding: 9px 14px; border-radius: 10px; border: 1px solid #364549;
                        background: #232c2f; color: #e2ecef; font-size: 13px; font-weight: 600; }
    .repub-cancel-btn:hover { background: #2d393d; }
    .repub-confirm-btn { padding: 9px 16px; border-radius: 10px; border: 1px solid #008996;
                         background: linear-gradient(135deg, #008c99 0%, #00646e 100%); color: #fff;
                         font-size: 13px; font-weight: 700; box-shadow: 0 4px 14px rgba(0, 119, 130, .35); }
    .repub-confirm-btn:hover { filter: brightness(1.08); }

    .toast { position: fixed; right: 24px; bottom: 84px; z-index: 2147483002; width: min(410px, calc(100vw - 48px));
             overflow: hidden; border-radius: 14px; border: 1px solid rgba(0, 119, 130, .55);
             background: linear-gradient(145deg, #1b2226 0%, #14181b 100%); color: #f4f7f8;
             box-shadow: 0 12px 32px rgba(0, 0, 0, .42); }
    .toast-inner { display: flex; align-items: flex-start; gap: 12px; padding: 13px 14px 12px; }
    .toast-badge { flex: none; display: flex; align-items: center; justify-content: center; width: 32px; height: 32px;
                   border-radius: 10px; background: rgba(0, 119, 130, .24); border: 1px solid rgba(45, 190, 204, .45);
                   font-size: 16px; line-height: 1; margin-top: 1px; }
    .toast-content { flex: 1; min-width: 0; }
    .toast-title { font-size: 13px; font-weight: 700; letter-spacing: .01em; color: #fff; line-height: 1.3; }
    .toast-msg { margin-top: 3px; font-size: 12.5px; line-height: 1.45; color: #c7d2d6; word-break: break-word; }
    .toast-sub { margin-top: 6px; font-size: 11.5px; color: #7cd6de; font-weight: 600; line-height: 1.35; }
    .toast-close { flex: none; border: 0; background: transparent; color: #9aa8ae; font-size: 15px; line-height: 1;
                   padding: 2px 6px; border-radius: 6px; }
    .toast-close:hover { background: rgba(255, 255, 255, .1); color: #fff; }
    .toast-progress-wrap { height: 3px; width: 100%; background: rgba(255, 255, 255, .08); }
    .toast-progress { height: 100%; width: 100%; background: linear-gradient(90deg, #007782, #26c6da);
                      transform-origin: left center; transition: transform linear; }
  `;

  const JOB_BAR_CSS = `
    .jobbar { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); z-index: 2147483003; display: flex; align-items: center; gap: 10px;
              width: max-content; max-width: min(680px, 94vw); padding: 10px 14px; border-radius: 10px; background: #be82ff; color: #fff;
              font-size: 13px; line-height: 1.4; box-shadow: 0 4px 14px rgba(0,0,0,.35); }
    .jobbar span { flex: 1; }
    .jobbar button { flex: none; padding: 6px 12px; border: 1px solid #fff; border-radius: 8px; background: transparent; color: #fff; font-size: 13px; font-weight: 600; }
    .jobbar button.go { border-color: #007782; background: #007782; }
  `;

  const BATCH_BAR_CSS = `
    .batch-backdrop { position: fixed; inset: 0; z-index: 2147483000;
                      background: rgba(8, 14, 16, .58); backdrop-filter: blur(3px); }

    .batchbar { position: fixed; left: 20px; bottom: 20px; z-index: 2147483001;
                display: inline-flex; align-items: center; gap: 9px;
                padding: 11px 16px; border-radius: 999px;
                border: 1px solid rgba(255, 255, 255, .14);
                background: linear-gradient(145deg, #21292c 0%, #161c1e 100%); color: #f2f7f8;
                font-size: 13.5px; font-weight: 700; letter-spacing: .01em;
                box-shadow: 0 10px 26px rgba(0, 0, 0, .38);
                transition: transform .18s cubic-bezier(.22,1,.36,1), box-shadow .18s ease, border-color .18s ease; }
    .batchbar:not(.modal):hover { transform: translateY(-2px); border-color: rgba(124, 214, 222, .45);
                                  box-shadow: 0 14px 30px rgba(0, 0, 0, .46); }
    .batchbar:not(.modal):active { transform: translateY(0) scale(.98); }

    .batchbar.modal { left: 50%; top: 50%; bottom: auto; transform: translate(-50%, -50%);
                      display: flex; flex-direction: column; align-items: stretch;
                      width: min(900px, 95vw); max-height: 85vh; padding: 20px 22px;
                      border-radius: 18px; border: 1px solid #2d3c40;
                      background: linear-gradient(165deg, #1b2225 0%, #13181a 100%); color: #f2f7f8;
                      box-shadow: 0 24px 60px rgba(0, 0, 0, .62), 0 0 0 1px rgba(255, 255, 255, .05) inset; }

    .batchbar button { display: inline-flex; align-items: center; justify-content: center; gap: 6px;
                       border: 1px solid #364549; border-radius: 10px; padding: 8px 13px;
                       font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer;
                       background: #242e31; color: #e8f0f2;
                       transition: background .15s ease, border-color .15s ease, filter .15s ease, transform .12s ease; }
    .batchbar:not(.modal) button { border: 0; border-radius: 999px; padding: 0; background: transparent; color: inherit; font-size: 13.5px; font-weight: 700; }
    .batchbar.modal button:hover { background: #2d3a3e; border-color: #4b6066; }
    .batchbar.modal button:active { transform: scale(.98); }
    .batchbar.modal button.go { border-color: #008996; background: linear-gradient(135deg, #008c99 0%, #00646e 100%); color: #fff;
                               box-shadow: 0 4px 14px rgba(0, 119, 130, .35); }
    .batchbar.modal button.go:hover { filter: brightness(1.08); }

    .batch-head { display: flex; align-items: center; justify-content: space-between; gap: 12px;
                  padding-bottom: 14px; border-bottom: 1px solid #283438; }
    .batch-head-main { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; }
    .batch-title { font-size: 16.5px; font-weight: 700; color: #fff; letter-spacing: -.01em; }
    .batch-sub { font-size: 12.5px; color: #8da5ab; font-weight: 500; }
    .batch-head-actions { display: flex; align-items: center; gap: 8px; }

    .batch-controls-wrap { display: flex; align-items: flex-end; justify-content: space-between;
                           flex-wrap: wrap; gap: 12px; margin-top: 14px; }
    .batch-groups { display: flex; align-items: stretch; flex-wrap: wrap; gap: 10px; }
    .batch-group { display: flex; align-items: flex-end; gap: 9px; padding: 9px 12px;
                   border-radius: 12px; background: #1e2629; border: 1px solid #2d393d; }
    .batch-field { display: flex; flex-direction: column; gap: 4px; }
    .batch-field label { font-size: 11px; font-weight: 700; color: #9db4ba; letter-spacing: .03em; text-transform: uppercase; }
    .batch-field input { width: 84px; padding: 7px 9px; border-radius: 8px; border: 1px solid #39484d;
                         background: #13181a; color: #fff; font-size: 13px; font-weight: 600;
                         transition: border-color .15s ease, box-shadow .15s ease; }
    .batch-field input:focus { border-color: #26c6da; box-shadow: 0 0 0 3px rgba(38, 198, 218, .18); outline: none; }
    .batch-field input::placeholder { color: #697d82; font-weight: 400; }

    .batch-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }

    .batch-list { flex: 1; min-height: 140px; max-height: 48vh; overflow-y: auto;
                  display: flex; flex-direction: column; gap: 7px; width: 100%;
                  margin-top: 14px; padding-right: 4px; }
    .batch-item { display: flex; align-items: center; gap: 11px; width: 100%;
                  text-align: left; border-radius: 12px; padding: 8px 12px;
                  border: 1px solid #2a363a; background: #1e2629; color: #e8f0f2;
                  transition: background .15s ease, border-color .15s ease, transform .12s ease; }
    .batch-item:hover { background: #253034; border-color: #3d4f55; transform: translateY(-1px); }
    .batch-item.selected { background: linear-gradient(135deg, rgba(0, 137, 150, .28) 0%, rgba(0, 92, 101, .26) 100%);
                           border-color: #26c6da; color: #fff; }
    .batch-check { flex: none; display: inline-flex; align-items: center; justify-content: center;
                   width: 20px; height: 20px; border-radius: 6px;
                   border: 1.5px solid #566b70; background: #14191b;
                   color: #fff; font-size: 12px; font-weight: 700; line-height: 1; }
    .batch-item.selected .batch-check { border-color: #26c6da; background: #008996; }
    .batch-thumb { width: 40px; height: 40px; border-radius: 8px; object-fit: cover;
                   flex: none; background: #2c373b; border: 1px solid rgba(255, 255, 255, .1); }
    .batch-item-title { flex: 1; min-width: 0; font-size: 13px; font-weight: 600; line-height: 1.35;
                        overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .batch-empty { padding: 28px 16px; text-align: center; color: #8da5ab; font-size: 13px;
                   border: 1px dashed #2e3b40; border-radius: 12px; background: rgba(255, 255, 255, .02); }
  `;

  // Contenitore isolato tramite Shadow DOM per non subire conflitti con i fogli di stile di Vinted
  const shadowHost = createElement('div', { id: 'vsk-host' });
  const shadowRoot = shadowHost.attachShadow({ mode: 'open' });

  const fabCountEl = createElement('span', { class: 'fab-count' }, '0');

  function updateFabBadgeCount() {
    fabCountEl.textContent = String(Object.keys(schedeById).length);
  }

  const openPanelFab = createElement(
    'button',
    {
      class: 'fab',
      title: 'Apri il raccoglitore schede',
      onclick: () => {
        panelState.open = true;
        renderPanel();
      },
    },
    createElement('span', { class: 'fab-icon', 'aria-hidden': 'true' }, '📒'),
    createElement('span', { class: 'fab-label' }, 'Schede'),
    fabCountEl
  );

  const drawerBackdropEl = createElement('div', {
    class: 'drawer-backdrop',
    hidden: true,
    onclick: () => {
      closeDrawerPanel();
    },
  });

  const drawerEl = createElement('aside', {
    class: 'drawer',
    role: 'dialog',
    'aria-modal': 'true',
    hidden: true,
  });

  // Modale di scelta modalità e percentuale di prezzo al clic su "Ripubblica"
  const repubBackdropEl = createElement('div', {
    class: 'repub-backdrop',
    hidden: true,
    onclick: () => closeRepublishPriceModal(null),
  });
  const repubModalEl = createElement('div', {
    class: 'repub-modal',
    role: 'dialog',
    'aria-modal': 'true',
    hidden: true,
    onclick: e => e.stopPropagation(),
  });

  function closeRepublishPriceModal(result) {
    repubBackdropEl.hidden = true;
    repubModalEl.hidden = true;
    repubModalEl.replaceChildren();
    const resolver = pendingPriceModalResolver;
    pendingPriceModalResolver = null;
    if (resolver) resolver(result);
  }

  // Apre una modale per scegliere se mantenere, abbassare (-%) o alzare (+%) il prezzo prima di ripubblicare
  function promptRepublishPriceChoice({ title = '', basePrice = '', minPrice = '', count = 1 }) {
    if (pendingPriceModalResolver) {
      closeRepublishPriceModal(null);
    }

    return new Promise(resolve => {
      pendingPriceModalResolver = resolve;

      const activeDrop = getActivePriceDropPercent();
      const activeInc = getActivePriceIncreasePercent();
      let mode = activeDrop > 0 ? 'drop' : (activeInc > 0 ? 'increase' : 'keep');
      let pctValue = mode === 'drop'
        ? formatPercentLabel(activeDrop)
        : (mode === 'increase' ? formatPercentLabel(activeInc) : '');

      const previewScheda = { price: basePrice, minPrice };
      const parsedBase = parsePrice(basePrice);

      const pctInput = createElement('input', {
        type: 'number',
        class: 'repub-pct-input',
        min: '0.1',
        max: '1000',
        step: '0.5',
        placeholder: 'Es. 10',
        value: pctValue,
        onkeydown: e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            confirmBtn.click();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            closeRepublishPriceModal(null);
          }
        },
        oninput: e => {
          pctValue = e.target.value;
          updatePreview();
        },
      });

      const pctFieldBox = createElement(
        'div',
        { class: 'repub-pct-box' },
        createElement('label', {}, 'Percentuale di variazione'),
        createElement('div', { class: 'repub-pct-row' }, pctInput, createElement('span', { class: 'repub-pct-unit' }, '%'))
      );

      const previewEl = createElement('div', { class: 'repub-preview' });

      const modeButtons = [
        createElement('button', {
          type: 'button',
          class: 'repub-mode-btn keep',
          onclick: () => selectMode('keep'),
        }, '＝ Mantieni'),
        createElement('button', {
          type: 'button',
          class: 'repub-mode-btn drop',
          onclick: () => selectMode('drop'),
        }, '↓ Abbassa (%)'),
        createElement('button', {
          type: 'button',
          class: 'repub-mode-btn increase',
          onclick: () => selectMode('increase'),
        }, '↑ Alza (%)'),
      ];

      function updatePreview() {
        modeButtons.forEach((btn, idx) => {
          const m = idx === 0 ? 'keep' : (idx === 1 ? 'drop' : 'increase');
          btn.classList.toggle('active', mode === m);
        });

        pctFieldBox.hidden = mode === 'keep';

        const numericPct = parsePercentInput(pctValue, 0);
        if (mode === 'keep' || numericPct <= 0) {
          previewEl.replaceChildren(
            count > 1
              ? `Verrà mantenuto il prezzo attuale di ciascuno dei ${count} annunci selezionati.`
              : (parsedBase !== null
                ? 'Prezzo invariato: '
                : 'Verrà mantenuto il prezzo della scheda.'),
            count === 1 && parsedBase !== null ? createElement('strong', {}, `${formatPrice(parsedBase)} €`) : null
          );
          return;
        }

        if (count > 1) {
          const sign = mode === 'drop' ? '-' : '+';
          const floorNote = mode === 'drop' ? ` (minimo ${PRICE_FLOOR_EUR} € o soglia scheda)` : '';
          previewEl.replaceChildren(
            `Verrà applicato ${sign}${formatPercentLabel(numericPct)}% ai ${count} annunci selezionati${floorNote}.`
          );
          return;
        }

        if (parsedBase === null) {
          previewEl.replaceChildren('Prezzo base non rilevato: verrà mantenuto quello della scheda.');
          return;
        }

        const calc = computePriceForChoice(previewScheda, mode, numericPct);
        if (!calc.deltaLabel) {
          previewEl.replaceChildren(
            'Nessuna variazione applicata (prezzo già sul minimo o percentuale nulla): resterà ',
            createElement('strong', {}, `${calc.oldPrice} €`),
            '.'
          );
          return;
        }

        previewEl.replaceChildren(
          'Prezzo calcolato: ',
          createElement('strong', {}, `${calc.oldPrice} € → ${calc.price} €`),
          ` (${calc.deltaLabel})`
        );
      }

      function selectMode(nextMode) {
        mode = nextMode;
        if (mode !== 'keep' && (!pctValue || Number(String(pctValue).replace(',', '.')) <= 0)) {
          pctValue = '10';
          pctInput.value = '10';
        }
        updatePreview();
        if (mode !== 'keep') {
          setTimeout(() => {
            pctInput.focus();
            pctInput.select();
          }, 0);
        }
      }

      const confirmBtn = createElement(
        'button',
        {
          type: 'button',
          class: 'repub-confirm-btn',
          onclick: async () => {
            const numericPct = mode === 'keep' ? 0 : parsePercentInput(pctValue, 0);
            if (mode !== 'keep' && !(numericPct > 0)) {
              pctInput.focus();
              return;
            }
            if (mode === 'drop') {
              await persistPriceRules(formatPercentLabel(numericPct), '0');
            } else if (mode === 'increase') {
              await persistPriceRules('0', formatPercentLabel(numericPct));
            } else {
              await persistPriceRules('0', '0');
            }
            closeRepublishPriceModal({
              mode: numericPct > 0 ? mode : 'keep',
              percent: numericPct > 0 ? numericPct : 0,
            });
          },
        },
        'Conferma e ripubblica'
      );

      repubModalEl.replaceChildren(
        createElement('h3', { class: 'repub-modal-title' }, 'Imposta prezzo per la ripubblicazione'),
        createElement(
          'div',
          { class: 'repub-modal-sub' },
          count > 1 ? `${count} annunci selezionati` : (title || 'Articolo')
        ),
        createElement('div', { class: 'repub-modes' }, ...modeButtons),
        pctFieldBox,
        previewEl,
        createElement(
          'div',
          { class: 'repub-modal-foot' },
          createElement(
            'button',
            {
              type: 'button',
              class: 'repub-cancel-btn',
              onclick: () => closeRepublishPriceModal(null),
            },
            'Annulla'
          ),
          confirmBtn
        )
      );

      updatePreview();
      repubBackdropEl.hidden = false;
      repubModalEl.hidden = false;
      if (mode !== 'keep') {
        setTimeout(() => {
          pctInput.focus();
          pctInput.select();
        }, 0);
      }
    });
  }

  const toastIconEl = createElement('div', { class: 'toast-badge', 'aria-hidden': 'true' }, 'ℹ️');
  const toastTitleEl = createElement('div', { class: 'toast-title' }, 'Avviso');
  const toastMsgEl = createElement('div', { class: 'toast-msg' }, '');
  const toastSubEl = createElement('div', { class: 'toast-sub', hidden: true }, '');
  const toastProgressEl = createElement('div', { class: 'toast-progress' });

  const toastEl = createElement(
    'div',
    { class: 'toast', hidden: true, role: 'status' },
    createElement(
      'div',
      { class: 'toast-inner' },
      toastIconEl,
      createElement(
        'div',
        { class: 'toast-content' },
        toastTitleEl,
        toastMsgEl,
        toastSubEl
      ),
      createElement(
        'button',
        {
          type: 'button',
          class: 'toast-close',
          'aria-label': 'Chiudi avviso',
          onclick: () => {
            clearTimeout(toastTimeoutId);
            toastEl.hidden = true;
          },
        },
        '✕'
      )
    ),
    createElement('div', { class: 'toast-progress-wrap' }, toastProgressEl)
  );

  const jobBarEl = createElement('div', { class: 'jobbar', hidden: true, role: 'status' });
  const batchBackdropEl = createElement('div', {
    class: 'batch-backdrop',
    hidden: true,
    onclick: () => {
      selectedItemIds.clear();
      isBatchListExpanded = false;
      renderBatchBar();
    },
  });
  const batchBarEl = createElement('div', { class: 'batchbar', hidden: true });

  const backupFileInput = createElement('input', {
    type: 'file',
    accept: '.json,application/json',
    hidden: true,
    onchange: async e => {
      const file = e.target.files[0];
      e.target.value = '';
      if (file) await importSchedeFromFile(file);
    },
  });

  shadowRoot.append(
    createElement('style', {}, PANEL_CSS),
    createElement('style', {}, JOB_BAR_CSS),
    createElement('style', {}, BATCH_BAR_CSS),
    openPanelFab,
    drawerBackdropEl,
    drawerEl,
    repubBackdropEl,
    repubModalEl,
    jobBarEl,
    batchBackdropEl,
    batchBarEl,
    toastEl,
    backupFileInput
  );

  // Notifica temporanea curata in basso a destra con barra di durata
  let toastTimeoutId;
  function showToast(message, durationMs = 2600, options = {}) {
    const raw = String(message || '').trim();
    const nextMatch = raw.match(/^(.*?)(?:\s+Prossimo\s*\((\d+)\s*rimast[oi]\))\.{1,3}$/i);

    let icon = options.icon || 'ℹ️';
    let title = options.title || 'Vinted Schede';
    let bodyText = options.body != null ? options.body : raw;
    let subText = options.sub || '';

    if (nextMatch) {
      icon = options.icon || '⏳';
      title = options.title || 'Annuncio ripubblicato e collegato';
      bodyText = options.body != null ? options.body : nextMatch[1].trim();
      const remaining = Number(nextMatch[2]);
      const secText = `${(BATCH_NEXT_ITEM_DELAY_MS / 1000).toFixed(1).replace('.', ',')}s`;
      subText = options.sub || `Pausa di ${secText} prima di aprire il prossimo articolo (${remaining} ${remaining === 1 ? 'rimasto' : 'rimasti'} in coda)…`;
    } else if (!options.title) {
      if (/^ripubblicato/i.test(raw)) {
        icon = '✅';
        title = 'Ripubblicazione completata';
      } else if (/coda completata/i.test(raw)) {
        icon = '🎉';
        title = 'Coda batch completata';
      } else if (/saltato|annullat|errore|non trovat|scadut/i.test(raw)) {
        icon = '⚠️';
        title = 'Attenzione';
      }
    }

    toastIconEl.textContent = icon;
    toastTitleEl.textContent = title;
    toastMsgEl.textContent = bodyText;

    if (subText) {
      toastSubEl.textContent = subText;
      toastSubEl.hidden = false;
    } else {
      toastSubEl.textContent = '';
      toastSubEl.hidden = true;
    }

    toastEl.hidden = false;
    clearTimeout(toastTimeoutId);

    toastProgressEl.style.transition = 'none';
    toastProgressEl.style.transform = 'scaleX(1)';
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        toastProgressEl.style.transition = `transform ${durationMs}ms linear`;
        toastProgressEl.style.transform = 'scaleX(0)';
      });
    });

    toastTimeoutId = setTimeout(() => { toastEl.hidden = true; }, durationMs);
  }

  // --- Vista Elenco Schede ---
  function buildSchedeListView() {
    const rowsContainer = createElement('div');
    const totalCount = Object.keys(schedeById).length;

    const renderFilteredRows = () => {
      const query = panelState.query.trim().toLowerCase();
      const filtered = Object.values(schedeById)
        .filter(scheda => {
          if (!query) return true;
          const searchableText = [scheda.title, scheda.brand, scheda.category, scheda.notes]
            .join(' ')
            .toLowerCase();
          return searchableText.includes(query);
        })
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

      rowsContainer.replaceChildren();

      if (!filtered.length) {
        const emptyMsg = totalCount
          ? 'Nessuna scheda corrisponde alla ricerca.'
          : 'Nessuna scheda salvata. Crea la prima con "Nuova scheda": ci metti titolo, descrizione, prezzo e foto una volta sola.';
        rowsContainer.append(createElement('div', { class: 'empty' }, emptyMsg));
        return;
      }

      filtered.forEach(scheda => {
        const subtitleParts = [
          scheda.price ? `${scheda.price} €` : '',
          scheda.itemId ? `collegata all'articolo #${scheda.itemId}` : 'non collegata',
        ].filter(Boolean);

        rowsContainer.append(createElement(
          'button',
          {
            class: 'row',
            onclick: async () => {
              if (panelState.pickItemId) {
                schedeById[scheda.id] = attachItemIdToScheda(
                  { ...scheda, updatedAt: Date.now() },
                  panelState.pickItemId
                );
                await storageLocal.set({ meta: schedeById });
                refreshCardControls();
                showToast("Scheda collegata all'articolo");
              }
              await openSchedaEditor(scheda.id);
            },
          },
          scheda.thumb
            ? createElement('img', { class: 'thumb', src: scheda.thumb, alt: '' })
            : createElement('div', { class: 'thumb' }),
          createElement(
            'div',
            { class: 'row-info' },
            createElement('div', { class: 't' }, scheda.title || '(senza titolo)'),
            createElement('div', { class: `s${scheda.itemId ? ' linked' : ''}` }, subtitleParts.join(' · '))
          )
        ));
      });
    };

    const linkBanner = panelState.pickItemId && createElement(
      'div',
      { class: 'banner' },
      `L'articolo #${panelState.pickItemId} non ha ancora una scheda. Scegli una scheda esistente da collegare oppure `,
      createElement(
        'button',
        {
          class: 'link',
          onclick: () => openNewSchedaEditor(panelState.pickItemId, panelState.pickHint || {}),
        },
        'crea una nuova scheda da questo articolo'
      ),
      '.'
    );

    const searchInput = createElement('input', {
      class: 'search',
      type: 'search',
      placeholder: 'Cerca per titolo, brand, categoria…',
      value: panelState.query,
      oninput: e => {
        panelState.query = e.target.value;
        renderFilteredRows();
      },
    });

    renderFilteredRows();

    const backupStatusText = createElement('span', { class: 'hint' }, '');
    storageLocal.get('lastBackupAt').then(res => {
      const lastTs = res.lastBackupAt || 0;
      const isStale = !lastTs || Date.now() - lastTs > 7 * 86400000;
      const warningPrefix = isStale && totalCount ? '⚠ ' : '';
      backupStatusText.textContent = `${warningPrefix}Ultimo backup: ${formatRelativeDays(lastTs)}`;
    });

    const backupToolbar = createElement(
      'div',
      { class: 'toolbar bk' },
      createElement('button', { class: 'btn', onclick: exportSchedeToJson }, '⬇ Esporta schede'),
      createElement('button', { class: 'btn', onclick: () => backupFileInput.click() }, '⬆ Importa schede'),
      backupStatusText
    );

    return [
      createElement(
        'div',
        { class: 'head' },
        createElement(
          'div',
          { class: 'head-left' },
          createElement('span', { class: 'head-badge', 'aria-hidden': 'true' }, '📒'),
          createElement(
            'div',
            { class: 'head-titles' },
            createElement('h2', {}, 'Raccoglitore schede'),
            createElement('div', { class: 'head-sub' }, `${totalCount} ${totalCount === 1 ? 'scheda salvata' : 'schede salvate'}`)
          )
        ),
        createElement(
          'div',
          { class: 'head-actions' },
          createElement('button', { class: 'icon', 'aria-label': 'Chiudi', onclick: closeDrawerPanel }, '✕')
        )
      ),
      createElement(
        'div',
        { class: 'body' },
        linkBanner,
        createElement(
          'div',
          { class: 'toolbar' },
          searchInput,
          createElement('button', { class: 'btn primary', onclick: () => openNewSchedaEditor() }, '+ Nuova scheda')
        ),
        backupToolbar,
        rowsContainer
      ),
    ];
  }

  // --- Vista Modifica Scheda ---
  function buildSchedaEditView() {
    const draft = panelState.draft;
    const markDirty = () => { panelState.dirty = true; };

    const connectionInfo = createElement(
      'p',
      { class: 'link-info' },
      draft.itemId
        ? `Collegata all'articolo #${draft.itemId}. `
        : 'Non collegata ad alcun articolo attivo. ',
      draft.itemId && createElement(
        'button',
        {
          class: 'link',
          onclick: () => {
            draft.itemId = null;
            markDirty();
            renderPanel();
          },
        },
        'Scollega'
      )
    );

    const fieldElements = SCHEDA_FIELDS.map(field => {
      let inputControl;
      if (field.type === 'area') {
        inputControl = createElement('textarea', {
          rows: field.rows,
          value: draft[field.key],
          oninput: e => {
            draft[field.key] = e.target.value;
            markDirty();
          },
        });
      } else if (field.type === 'select') {
        inputControl = createElement(
          'select',
          {
            value: draft[field.key],
            onchange: e => {
              draft[field.key] = e.target.value;
              markDirty();
            },
          },
          field.options.map(opt => createElement('option', { value: opt }, opt || '—'))
        );
      } else {
        inputControl = createElement('input', {
          type: 'text',
          value: draft[field.key],
          oninput: e => {
            draft[field.key] = e.target.value;
            markDirty();
          },
        });
      }

      const copyButton = !field.noCopy && createElement(
        'button',
        {
          class: 'copy',
          type: 'button',
          onclick: async e => {
            if (!draft[field.key]) return showToast('Il campo è vuoto');
            await copyToClipboard(draft[field.key]);
            e.target.textContent = 'Copiato ✓';
            setTimeout(() => { e.target.textContent = 'Copia'; }, 1200);
          },
        },
        'Copia'
      );

      const fieldActions = copyButton
        ? createElement('div', { class: 'field-actions' }, copyButton)
        : null;

      return createElement(
        'div',
        { class: 'field' },
        createElement('div', { class: 'field-head' }, createElement('label', {}, field.label), fieldActions),
        inputControl
      );
    });

    // Gestione galleria foto: aggiunta, rimozione, copertina e riordinamento
    const photoGrid = createElement('div', { class: 'grid' });
    const photoFileInput = createElement('input', {
      type: 'file',
      accept: 'image/*',
      multiple: true,
      hidden: true,
      onchange: e => {
        const files = Array.from(e.target.files);
        e.target.value = '';
        appendPhotoFiles(files);
      },
    });

    let draggedPhotoIndex = null;

    const movePhoto = (fromIndex, toIndex) => {
      if (
        fromIndex === toIndex ||
        fromIndex < 0 ||
        toIndex < 0 ||
        fromIndex >= draft.photos.length ||
        toIndex >= draft.photos.length
      ) {
        return;
      }
      const [movedPhoto] = draft.photos.splice(fromIndex, 1);
      draft.photos.splice(toIndex, 0, movedPhoto);
      markDirty();
      renderPhotoGrid();
    };

    const renderPhotoGrid = () => {
      photoGrid.replaceChildren();

      draft.photos.forEach((photoSrc, idx) => {
        const orderButtons = [];
        if (idx > 0) {
          orderButtons.push(createElement('button', {
            class: 'mv',
            type: 'button',
            title: 'Sposta indietro',
            'aria-label': 'Sposta foto indietro',
            onclick: e => {
              e.stopPropagation();
              movePhoto(idx, idx - 1);
            },
          }, '◀'));
        }
        if (idx < draft.photos.length - 1) {
          orderButtons.push(createElement('button', {
            class: 'mv',
            type: 'button',
            title: 'Sposta avanti',
            'aria-label': 'Sposta foto avanti',
            onclick: e => {
              e.stopPropagation();
              movePhoto(idx, idx + 1);
            },
          }, '▶'));
        }

        const photoTile = createElement(
          'div',
          {
            class: 'ph',
            draggable: true,
            ondragstart: e => {
              draggedPhotoIndex = idx;
              photoTile.classList.add('dragging');
              if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = 'move';
                e.dataTransfer.setData('text/plain', String(idx));
              }
            },
            ondragend: () => {
              draggedPhotoIndex = null;
              photoTile.classList.remove('dragging');
              photoGrid.querySelectorAll('.ph.drop-target').forEach(el => el.classList.remove('drop-target'));
            },
            ondragover: e => {
              if (draggedPhotoIndex === null || draggedPhotoIndex === idx) return;
              e.preventDefault();
              e.stopPropagation();
              if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
              photoGrid.querySelectorAll('.ph.drop-target').forEach(el => el.classList.remove('drop-target'));
              photoTile.classList.add('drop-target');
            },
            ondrop: e => {
              if (draggedPhotoIndex === null) return;
              e.preventDefault();
              e.stopPropagation();
              const sourceIndex = draggedPhotoIndex;
              draggedPhotoIndex = null;
              photoTile.classList.remove('drop-target');
              movePhoto(sourceIndex, idx);
            },
          },
          createElement('img', { src: photoSrc, alt: `Foto ${idx + 1}` }),
          createElement('span', { class: 'idx' }, String(idx + 1)),
          createElement('button', {
            class: 'x',
            type: 'button',
            'aria-label': 'Rimuovi foto',
            onclick: e => {
              e.stopPropagation();
              draft.photos.splice(idx, 1);
              markDirty();
              renderPhotoGrid();
            },
          }, '✕'),
          idx === 0
            ? createElement('span', { class: 'cover is' }, 'Copertina')
            : createElement('button', {
              class: 'cover',
              type: 'button',
              title: 'Imposta come copertina',
              onclick: e => {
                e.stopPropagation();
                movePhoto(idx, 0);
              },
            }, 'Copertina'),
          orderButtons.length ? createElement('div', { class: 'move-bar' }, ...orderButtons) : null
        );

        photoGrid.append(photoTile);
      });

      photoGrid.append(createElement(
        'button',
        {
          class: 'add',
          type: 'button',
          onclick: () => photoFileInput.click(),
        },
        '+ Aggiungi foto'
      ));
    };

    const appendPhotoFiles = async fileList => {
      const imageFiles = [...fileList].filter(file => file.type.startsWith('image/'));
      const resizedPhotos = await Promise.all(
        imageFiles.map(file => resizeImageToJpeg(file, 1600, 0.85).catch(() => null))
      );
      resizedPhotos.forEach(photo => {
        if (photo) draft.photos.push(photo);
      });
      if (resizedPhotos.includes(null)) showToast('Qualche foto non è stata letta');
      markDirty();
      renderPhotoGrid();
    };

    photoGrid.addEventListener('dragover', e => {
      if (draggedPhotoIndex !== null) return;
      e.preventDefault();
      photoGrid.classList.add('over');
    });
    photoGrid.addEventListener('dragleave', () => photoGrid.classList.remove('over'));
    photoGrid.addEventListener('drop', e => {
      if (draggedPhotoIndex !== null) return;
      e.preventDefault();
      photoGrid.classList.remove('over');
      appendPhotoFiles(Array.from(e.dataTransfer.files));
    });

    renderPhotoGrid();

    const handleSaveClick = async () => {
      await saveDraftScheda();
      showToast('Scheda salvata');
    };

    const handleCopyAllClick = async () => {
      const extraLines = SCHEDA_FIELDS
        .filter(f => !f.noCopy && !['title', 'description'].includes(f.key) && draft[f.key])
        .map(f => `${f.label}: ${draft[f.key]}`);
      const fullText = [draft.title, '', draft.description, '', ...extraLines].join('\n').trim();
      await copyToClipboard(fullText);
      showToast('Scheda copiata negli appunti');
    };

    const handleRepublishClick = async () => {
      if (panelState.dirty) await saveDraftScheda();
      await startSingleRepublish(draft.itemId || null, null, draft.id);
    };

    const handleFillFormClick = () => fillSellForm(draft);

    const handleDeleteClick = async () => {
      if (!confirm('Eliminare questa scheda e le sue foto?')) return;
      await removeScheda(draft.id);
      panelState.dirty = false;
      panelState.view = 'list';
      panelState.draft = null;
      renderPanel();
    };

    return [
      createElement(
        'div',
        { class: 'head' },
        createElement(
          'div',
          { class: 'head-left' },
          createElement('button', { class: 'icon', 'aria-label': "Torna all'elenco", onclick: navigateBackToList }, '←'),
          createElement(
            'div',
            { class: 'head-titles' },
            createElement('h2', {}, draft.title ? 'Modifica scheda' : 'Nuova scheda'),
            createElement('div', { class: 'head-sub' }, draft.title || 'Compila i dettagli dell’articolo')
          )
        ),
        createElement(
          'div',
          { class: 'head-actions' },
          createElement('button', { class: 'icon', 'aria-label': 'Chiudi', onclick: closeDrawerPanel }, '✕')
        )
      ),
      createElement(
        'div',
        { class: 'body' },
        connectionInfo,
        ...fieldElements,
        createElement(
          'div',
          { class: 'photos-box' },
          createElement('div', { class: 'photos-title' }, `Foto (${draft.photos.length})`),
          photoGrid,
          photoFileInput,
          createElement('p', { class: 'hint' }, "Trascina una foto sopra un'altra (o usa ◀ / ▶) per ordinarla. La n. 1 è la copertina.")
        )
      ),
      createElement(
        'div',
        { class: 'foot' },
        createElement('button', { class: 'btn primary', onclick: handleSaveClick }, 'Salva'),
        createElement('button', { class: 'btn', onclick: handleRepublishClick }, 'Ripubblica'),
        createElement('button', { class: 'btn', onclick: handleCopyAllClick }, 'Copia tutto'),
        createElement('button', { class: 'btn', onclick: handleFillFormClick }, 'Compila modulo'),
        createElement('button', { class: 'btn danger', onclick: handleDeleteClick }, 'Elimina')
      ),
    ];
  }

  function renderPanel() {
    updateFabBadgeCount();
    drawerBackdropEl.hidden = !panelState.open;
    drawerEl.hidden = !panelState.open;
    openPanelFab.hidden = panelState.open;
    drawerEl.replaceChildren();
    if (!panelState.open) return;

    const viewChildren = panelState.view === 'list'
      ? buildSchedeListView()
      : buildSchedaEditView();
    drawerEl.append(...viewChildren);
  }

  async function autoSaveIfDirty() {
    if (panelState.view === 'edit' && panelState.dirty && (panelState.draft.title.trim() || panelState.draft.photos.length)) {
      await saveDraftScheda();
      showToast('Scheda salvata');
    }
  }

  async function closeDrawerPanel() {
    await autoSaveIfDirty();
    panelState.open = false;
    panelState.pickItemId = null;
    renderPanel();
  }

  async function navigateBackToList() {
    await autoSaveIfDirty();
    panelState.view = 'list';
    panelState.draft = null;
    renderPanel();
  }

  async function openSchedaEditor(schedaId) {
    const photosKey = `photos:${schedaId}`;
    const photos = (await storageLocal.get(photosKey))[photosKey] || [];
    panelState.draft = { ...createEmptyFields(), ...schedeById[schedaId], photos };
    panelState.dirty = false;
    panelState.pickItemId = null;
    panelState.view = 'edit';
    panelState.open = true;
    renderPanel();
  }

  function openNewSchedaEditor(itemId = null, hint = {}) {
    panelState.draft = {
      ...createEmptyFields(),
      id: generateId(),
      itemId,
      itemHistory: itemId ? [String(itemId)] : [],
      title: hint.title || '',
      price: hint.price || '',
      photos: [],
    };
    panelState.dirty = Boolean(hint.title || hint.price);
    panelState.pickItemId = null;
    panelState.view = 'edit';
    panelState.open = true;
    renderPanel();
  }

  // =========================================================================
  // 8. CONTROLLI SULLE CARD VINTED E BATCH BAR
  // =========================================================================

  function updateBadgeAppearance(badgeBtn) {
    const hasLinkedScheda = Boolean(findSchedaByItemId(badgeBtn.dataset.id));
    badgeBtn.textContent = hasLinkedScheda ? 'Scheda ✓' : 'Scheda';
    badgeBtn.classList.toggle('vsk-has', hasLinkedScheda);
  }

  function syncCardRepublishButtons() {
    document.querySelectorAll('.vsk-badge').forEach(badge => {
      const actionsBox = badge.parentElement;
      if (!actionsBox) return;
      const card = actionsBox.parentElement;
      if (!card) return;
      const link = card.querySelector('a[href*="/items/"]');
      const hint = extractCardHint(card, link);
      const hasScheda = Boolean(findSchedaByItemId(badge.dataset.id) || matchSchedaByCardHint(hint));

      let repubBtn = actionsBox.querySelector(':scope > .vsk-repub');
      if (hasScheda && !repubBtn) {
        repubBtn = createElement(
          'button',
          {
            class: 'vsk-repub',
            type: 'button',
            onclick: e => {
              e.preventDefault();
              e.stopPropagation();
              startSingleRepublish(badge.dataset.id, card);
            },
          },
          'Ripubblica'
        );
        actionsBox.append(repubBtn);
      } else if (!hasScheda && repubBtn) {
        repubBtn.remove();
      }
    });
  }

  function refreshCardControls() {
    ensureCardControlsStyle();
    document.querySelectorAll('.vsk-badge').forEach(updateBadgeAppearance);
    syncCardRepublishButtons();
    renderBatchBar();
  }

  async function handleBadgeClick(itemId, hint) {
    const scheda = await resolveSchedaForItem(itemId, hint, { persist: true });
    panelState.open = true;
    if (scheda) return openSchedaEditor(scheda.id);

    panelState.view = 'list';
    panelState.pickItemId = itemId;
    panelState.pickHint = hint;
    panelState.query = '';
    renderPanel();
  }

  // Scansiona le card degli articoli nella pagina per collegare schede e iniettare il badge
  async function scanPageItems() {
    if (!BADGE_PAGES_REGEX.test(location.pathname)) return;
    ensureCardControlsStyle();
    let hasUpdates = false;

    for (const anchor of document.querySelectorAll('a[href*="/items/"]')) {
      const itemId = extractItemIdFromLink(anchor);
      if (!itemId) continue;

      let card = anchor.closest('[data-testid^="product-item"], [data-testid="grid-item"], .feed-grid__item, article, li') || anchor.parentElement;
      const itemIdsInCard = new Set([...card.querySelectorAll('a[href*="/items/"]')].map(extractItemIdFromLink));
      if (itemIdsInCard.size > 1) card = anchor.parentElement;
      if (!card) continue;

      const hint = extractCardHint(card, anchor);
      const prevLinkedId = String((findSchedaByItemId(itemId) && findSchedaByItemId(itemId).itemId) || '');
      const resolved = await resolveSchedaForItem(itemId, hint, { persist: true });

      if (resolved && (prevLinkedId !== String(itemId) || !prevLinkedId)) {
        hasUpdates = true;
      }

      if (card.querySelector(':scope > .vsk-card-actions')) continue;
      if (getComputedStyle(card).position === 'static') card.style.position = 'relative';

      const badgeBtn = createElement(
        'button',
        {
          class: 'vsk-badge',
          type: 'button',
          'data-id': itemId,
          onclick: async e => {
            e.preventDefault();
            e.stopPropagation();
            await handleBadgeClick(itemId, hint);
          },
        }
      );

      card.append(createElement('div', { class: 'vsk-card-actions' }, badgeBtn));
      updateBadgeAppearance(badgeBtn);
    }

    if (hasUpdates) refreshCardControls();
    else syncCardRepublishButtons();
  }

  // Barra inferiore per selezione manuale/automatica e ripubblicazione multipla (modale al centro quando aperta)
  function renderBatchBar() {
    if (!BADGE_PAGES_REGEX.test(location.pathname)) {
      batchBarEl.hidden = true;
      batchBackdropEl.hidden = true;
      return;
    }

    const candidates = [...document.querySelectorAll('.vsk-badge')]
      .map(badge => {
        const actionsBox = badge.parentElement;
        const card = actionsBox && actionsBox.parentElement;
        const id = badge.dataset.id;
        const link = card && card.querySelector('a[href*="/items/"]');
        const hint = card ? extractCardHint(card, link) : {};
        const scheda = findSchedaByItemId(id) || (badge.dataset.sid && schedeById[badge.dataset.sid]) || matchSchedaByCardHint(hint);
        if (!scheda) return null;

        const cardImg = card && card.querySelector('img');
        const stats = extractCardStats(card);

        return {
          id,
          title: scheda.title || hint.title || `Articolo #${id}`,
          thumb: scheda.thumb || (cardImg && cardImg.currentSrc) || (cardImg && cardImg.src) || '',
          views: stats.views,
          likes: stats.likes,
          href: link ? link.getAttribute('href') : `/items/${id}`,
          hint,
        };
      })
      .filter(Boolean);

    const isModalOpen = isBatchListExpanded || selectedItemIds.size > 0;
    batchBarEl.classList.toggle('modal', isModalOpen);
    batchBackdropEl.hidden = !isModalOpen;

    if (!isModalOpen) {
      batchBarEl.replaceChildren(createElement(
        'button',
        {
          type: 'button',
          onclick: () => {
            isBatchListExpanded = true;
            renderBatchBar();
          },
        },
        `☑ Seleziona annunci (${candidates.length})`
      ));
      batchBarEl.hidden = false;
      return;
    }

    const listBox = createElement('div', { class: 'batch-list' });

    if (!candidates.length) {
      listBox.append(createElement(
        'div',
        { class: 'batch-empty' },
        'Nessun annuncio con scheda collegata trovato in questa pagina.'
      ));
    } else {
      for (const item of candidates) {
        const isChecked = selectedItemIds.has(item.id);
        const rowButton = createElement(
          'button',
          {
            type: 'button',
            class: `batch-item${isChecked ? ' selected' : ''}`,
            onclick: e => {
              e.preventDefault();
              e.stopPropagation();
              if (selectedItemIds.has(item.id)) selectedItemIds.delete(item.id);
              else selectedItemIds.add(item.id);
              renderBatchBar();
            },
          },
          createElement('span', { class: 'batch-check', 'aria-hidden': 'true' }, isChecked ? '✓' : ''),
          item.thumb
            ? createElement('img', {
              src: item.thumb,
              alt: '',
              class: 'batch-thumb',
            })
            : null,
          createElement('span', { class: 'batch-item-title' }, item.title)
        );
        listBox.append(rowButton);
      }
    }

    const allSelected = candidates.length > 0 && candidates.every(c => selectedItemIds.has(c.id));

    batchBarEl.replaceChildren(
      createElement(
        'div',
        { class: 'batch-head' },
        createElement(
          'div',
          { class: 'batch-head-main' },
          createElement(
            'span',
            { class: 'batch-title' },
            `${selectedItemIds.size} selezionat${selectedItemIds.size === 1 ? 'o' : 'i'}`
          ),
          createElement(
            'span',
            { class: 'batch-sub' },
            `su ${candidates.length} ${candidates.length === 1 ? 'annuncio con scheda' : 'annunci con scheda'}`
          )
        ),
        createElement(
          'div',
          { class: 'batch-head-actions' },
          candidates.length > 0 && createElement(
            'button',
            {
              type: 'button',
              onclick: () => {
                if (allSelected) {
                  selectedItemIds.clear();
                } else {
                  selectedItemIds.clear();
                  candidates.forEach(c => selectedItemIds.add(c.id));
                }
                renderBatchBar();
              },
            },
            allSelected ? 'Deseleziona tutti' : 'Seleziona tutti'
          )
        )
      ),
      createElement(
        'div',
        { class: 'batch-controls-wrap' },
        createElement(
          'div',
          { class: 'batch-groups' },
          createElement(
            'div',
            { class: 'batch-group' },
            createElement(
              'div',
              { class: 'batch-field' },
              createElement('label', { for: 'vsk-max-views' }, 'Vis <'),
              createElement('input', {
                id: 'vsk-max-views',
                type: 'number',
                min: '0',
                placeholder: 'Es. 5',
                value: maxViewsThreshold,
                oninput: e => { maxViewsThreshold = e.target.value; },
              })
            ),
            createElement(
              'div',
              { class: 'batch-field' },
              createElement('label', { for: 'vsk-max-likes' }, 'Like <'),
              createElement('input', {
                id: 'vsk-max-likes',
                type: 'number',
                min: '0',
                placeholder: 'Es. 1',
                value: maxLikesThreshold,
                oninput: e => { maxLikesThreshold = e.target.value; },
              })
            )
          )
        ),
        createElement(
          'div',
          { class: 'batch-actions' },
          createElement(
            'button',
            {
              type: 'button',
              onclick: () => {
                const viewsInput = batchBarEl.querySelector('#vsk-max-views');
                const likesInput = batchBarEl.querySelector('#vsk-max-likes');
                maxViewsThreshold = viewsInput ? viewsInput.value : maxViewsThreshold;
                maxLikesThreshold = likesInput ? likesInput.value : maxLikesThreshold;

                if (String(maxViewsThreshold).trim() === '' && String(maxLikesThreshold).trim() === '') {
                  return showToast('Inserisci almeno un valore in "Vis <" o "Like <" per l\'auto-selezione.', 4000);
                }

                selectedItemIds.clear();
                const picks = candidates.filter(matchesSelectionCriteria);
                picks.forEach(pick => selectedItemIds.add(pick.id));

                const criteriaDesc = [
                  String(maxViewsThreshold).trim() !== '' ? `vis < ${maxViewsThreshold}` : null,
                  String(maxLikesThreshold).trim() !== '' ? `like < ${maxLikesThreshold}` : null,
                ].filter(Boolean).join(' e ');

                renderBatchBar();
                showToast(`Selezionati ${picks.length} annunci su ${candidates.length} con scheda (${criteriaDesc}).`, 5000);
              },
            },
            '⚡ Auto-seleziona'
          ),
          createElement(
            'button',
            {
              type: 'button',
              class: 'go',
              onclick: () => {
                const targets = candidates
                  .filter(c => selectedItemIds.has(c.id))
                  .map(c => ({ itemId: c.id, href: c.href, hint: c.hint }));
                startBatchRepublish(targets);
              },
            },
            '🔁 Ripubblica selezionati'
          ),
          createElement(
            'button',
            {
              type: 'button',
              onclick: () => {
                selectedItemIds.clear();
                isBatchListExpanded = false;
                renderBatchBar();
              },
            },
            'Annulla'
          )
        )
      ),
      listBox
    );

    batchBarEl.hidden = false;
  }

  // =========================================================================
  // 9. MOTORE DI RIPUBBLICAZIONE (SINGOLA E CODA BATCH)
  // =========================================================================

  const isJobTokenAlive = token => token === activeJobToken;
  const readActiveJob = async () => (await storageLocal.get('job')).job || null;
  const writeActiveJob = job => storageLocal.set({ job });

  const readBatchQueue = async () => (await storageLocal.get('batchQueue')).batchQueue || [];
  const writeBatchQueue = queue => storageLocal.set({ batchQueue: queue });

  function showJobBar(message, buttonSpecs = []) {
    jobBarEl.replaceChildren(
      createElement('span', {}, message),
      ...buttonSpecs.map(([label, handler, isPrimary]) => createElement(
        'button',
        { class: isPrimary ? 'go' : '', onclick: handler },
        label
      ))
    );
    jobBarEl.hidden = false;
  }

  function hideJobBar() {
    jobBarEl.hidden = true;
  }

  async function abortActiveJob(message) {
    activeJobToken++;
    await storageLocal.remove('job');
    hideJobBar();
    if (message) showToast(message, 12000);
  }

  const buildCancelButtonSpec = () => [
    'Annulla',
    () => abortActiveJob('Ripubblicazione annullata.'),
  ];

  function findClickableByText(regex, selector) {
    return [...document.querySelectorAll(selector)].find(
      el => isVisible(el) &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        regex.test(normalizeText(el.textContent))
    );
  }

  function findPublishSubmitButton() {
    return [...document.querySelectorAll('button, [role="button"], input[type="submit"]')].find(
      el => isVisible(el) &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true' &&
        PUBLISH_BUTTON_REGEX.test(normalizeText(el.textContent))
    );
  }

  // Chiude automaticamente il popup post-pubblicazione ("Articolo caricato") premendo "Più tardi"
  function dismissUploadedModalIfPresent() {
    if (!AUTO_DISMISS_LATER_MODAL) return false;
    const now = Date.now();
    if (now - lastLaterModalClickAt < 800) return false;

    const bodyText = normalizeText(document.body ? document.body.innerText : '');
    const isUploadedModalOpen = bodyText.includes('articolo caricato') || bodyText.includes('carica un altro articolo');
    if (!isUploadedModalOpen) return false;

    const candidates = [...document.querySelectorAll('button, a, [role="button"], span, div')].filter(el => {
      if (!isVisible(el) || el.closest('#vsk-host')) return false;
      if (el.querySelectorAll('*').length > 4) return false;
      return LATER_BUTTON_REGEX.test(normalizeText(el.textContent));
    });
    if (!candidates.length) return false;

    const target = candidates[candidates.length - 1];
    const clickable = target.closest('button, a, [role="button"]') || target;
    lastLaterModalClickAt = now;
    clickable.scrollIntoView({ block: 'center' });
    simulateRealClick(clickable);
    if (clickable !== target) clickable.click();
    return true;
  }

  // Passa al prossimo elemento della coda batch o conclude il ciclo
  async function advanceBatchQueue(completionMessage) {
    const currentQueue = await readBatchQueue();
    const [, ...remainingQueue] = currentQueue;
    await writeBatchQueue(remainingQueue);

    if (remainingQueue.length) {
      if (completionMessage) {
        const delaySec = (BATCH_NEXT_ITEM_DELAY_MS / 1000).toFixed(1).replace('.', ',');
        showToast(
          `${completionMessage} Prossimo (${remainingQueue.length} rimasti)…`,
          Math.max(4000, BATCH_NEXT_ITEM_DELAY_MS + 1200),
          {
            icon: '⏳',
            title: 'Annuncio ripubblicato e collegato',
            body: completionMessage,
            sub: `Pausa di ${delaySec}s prima di aprire il prossimo articolo (${remainingQueue.length} ${remainingQueue.length === 1 ? 'rimasto' : 'rimasti'} in coda)…`,
          }
        );
      }
      await sleep(BATCH_NEXT_ITEM_DELAY_MS);
      await launchQueuedItem(remainingQueue[0]);
      return true;
    }

    if (completionMessage) showToast(`${completionMessage} Coda completata!`, 8000);
    return false;
  }

  // Avvia il job per un singolo elemento proveniente dalla coda batch
  async function launchQueuedItem(queueEntry) {
    const scheda = schedeById[queueEntry.sid];
    if (!scheda) return advanceBatchQueue('Scheda non trovata, salto.');

    const knownItemIds = [...new Set([
      ...Object.values(schedeById).flatMap(s => [s.itemId, ...(s.itemHistory || [])]).filter(Boolean),
      ...[...document.querySelectorAll('a[href*="/items/"]')].map(extractItemIdFromLink).filter(Boolean),
    ])];

    const choice = queueEntry.priceChoice || { mode: 'keep', percent: 0 };
    const pricing = computePriceForChoice(scheda, choice.mode, choice.percent);
    lastLaterModalClickAt = 0;

    if (!queueEntry.oldId || !queueEntry.oldHref) {
      await writeActiveJob({
        sid: scheda.id,
        oldId: null,
        oldHref: null,
        known: knownItemIds,
        step: 'fill',
        startedAt: Date.now(),
        tries: 0,
        oldPrice: pricing.oldPrice,
        newPrice: pricing.deltaLabel ? pricing.price : null,
        priceDeltaLabel: pricing.deltaLabel,
      });
      location.assign('/items/new');
      return;
    }

    await writeActiveJob({
      sid: scheda.id,
      oldId: queueEntry.oldId,
      oldHref: queueEntry.oldHref,
      known: knownItemIds,
      step: 'delete',
      startedAt: Date.now(),
      tries: 0,
      oldPrice: pricing.oldPrice,
      newPrice: pricing.deltaLabel ? pricing.price : null,
      priceDeltaLabel: pricing.deltaLabel,
    });
    location.assign(queueEntry.oldHref);
  }

  // Valida i candidati selezionati, apre la modale prezzo, salva la coda in storage e avvia il primo articolo
  async function startBatchRepublish(targets) {
    const runningJob = await readActiveJob();
    if (runningJob && Date.now() - runningJob.startedAt < 20 * 60 * 1000) {
      return showToast('Una ripubblicazione è già in corso: puoi annullarla dalla barra in basso.', 8000);
    }

    const validQueue = [];
    for (const target of targets) {
      const scheda = target.sid
        ? schedeById[target.sid]
        : (await resolveSchedaForItem(target.itemId, target.hint || {}, { persist: true }) || findSchedaByItemId(target.itemId));
      if (!scheda) continue;

      const photosKey = `photos:${scheda.id}`;
      const photos = (await storageLocal.get(photosKey))[photosKey] || [];
      if (!scheda.title || !scheda.price || !photos.length || !scheda.category) continue;

      const resolvedOldId = target.itemId || scheda.itemId || null;
      validQueue.push({
        sid: scheda.id,
        oldId: resolvedOldId,
        oldHref: target.href || (resolvedOldId ? `/items/${resolvedOldId}` : null),
      });
    }

    if (!validQueue.length) {
      return showToast('Nessun annuncio valido selezionato (servono scheda, foto, prezzo e categoria).', 7000);
    }

    const choice = await promptRepublishPriceChoice({ count: validQueue.length });
    if (!choice) return;

    const queuedWithPrice = validQueue.map(entry => ({ ...entry, priceChoice: choice }));

    selectedItemIds.clear();
    isBatchListExpanded = false;
    refreshCardControls();

    await storageLocal.remove('batchSkipped');
    await writeBatchQueue(queuedWithPrice);
    showToast(`Avviata ripubblicazione multipla per ${queuedWithPrice.length} annunci…`, 5000);
    await launchQueuedItem(queuedWithPrice[0]);
  }

  // Avvia la ripubblicazione di un singolo annuncio (o da una scheda aperta) aprendo la modale prezzo
  async function startSingleRepublish(itemId, cardElement, forcedSchedaId = null) {
    const runningJob = await readActiveJob();
    if (runningJob && Date.now() - runningJob.startedAt < 20 * 60 * 1000) {
      return showToast('Una ripubblicazione è già in corso: puoi annullarla dalla barra in basso.', 8000);
    }

    const linkElement = cardElement && cardElement.querySelector('a[href*="/items/"]');
    const resolvedItemId = itemId || (linkElement && extractItemIdFromLink(linkElement)) || null;
    const hint = cardElement ? extractCardHint(cardElement, linkElement) : {};

    let scheda = forcedSchedaId
      ? schedeById[forcedSchedaId]
      : await resolveSchedaForItem(resolvedItemId, hint, { persist: true });

    if (!scheda && resolvedItemId) scheda = findSchedaByItemId(resolvedItemId);
    if (!scheda) return showToast('Nessuna scheda trovata per questo articolo.', 6000);

    if (resolvedItemId) {
      schedeById[scheda.id] = attachItemIdToScheda(scheda, resolvedItemId);
      await storageLocal.set({ meta: schedeById });
      scheda = schedeById[scheda.id];
    }

    const photosKey = `photos:${scheda.id}`;
    const photos = (await storageLocal.get(photosKey))[photosKey] || [];
    if (!scheda.title || !scheda.price || !photos.length) {
      return showToast('La scheda deve avere almeno titolo, prezzo e una foto.', 8000);
    }
    if (!scheda.category) {
      return showToast(
        'La scheda non ha la categoria: senza, il modulo di Vinted non si completa. Compilala (es. "Uomo > Abbigliamento > Pantaloni > Pantaloni chino") e riprova. Non ho eliminato nulla.',
        10000
      );
    }

    const choice = await promptRepublishPriceChoice({
      title: scheda.title,
      basePrice: scheda.price || hint.price || '',
      minPrice: scheda.minPrice || '',
      count: 1,
    });
    if (!choice) return;

    const missingOptional = ['brand', 'size', 'condition', 'color']
      .filter(key => !scheda[key])
      .map(key => (SCHEDA_FIELDS.find(f => f.key === key) || {}).label || key);

    if (
      missingOptional.length &&
      !confirm(`Nella scheda mancano: ${missingOptional.join(', ')}.\nSenza questi dati dovrai completarli a mano nel modulo.\n\nProcedo comunque?`)
    ) {
      return;
    }

    const knownItemIds = [...new Set([
      ...Object.values(schedeById).flatMap(s => [s.itemId, ...(s.itemHistory || [])]).filter(Boolean),
      ...[...document.querySelectorAll('a[href*="/items/"]')].map(extractItemIdFromLink).filter(Boolean),
    ])];

    const oldId = resolvedItemId || scheda.itemId || null;
    const href = linkElement ? linkElement.getAttribute('href') : (oldId ? `/items/${oldId}` : null);
    const pricing = computePriceForChoice(scheda, choice.mode, choice.percent);

    lastLaterModalClickAt = 0;
    const priceNotice = pricing.deltaLabel
      ? ` (${pricing.oldPrice} € → ${pricing.price} €, ${pricing.deltaLabel})`
      : '';
    showToast(`Ripubblicazione automatica avviata per "${scheda.title}"${priceNotice}…`, 5000);

    if (!oldId || !href) {
      await writeActiveJob({
        sid: scheda.id,
        oldId: null,
        oldHref: null,
        known: knownItemIds,
        step: 'fill',
        startedAt: Date.now(),
        tries: 0,
        oldPrice: pricing.oldPrice,
        newPrice: pricing.deltaLabel ? pricing.price : null,
        priceDeltaLabel: pricing.deltaLabel,
      });
      location.assign('/items/new');
      return;
    }

    await writeActiveJob({
      sid: scheda.id,
      oldId,
      oldHref: href,
      known: knownItemIds,
      step: 'delete',
      startedAt: Date.now(),
      tries: 0,
      oldPrice: pricing.oldPrice,
      newPrice: pricing.deltaLabel ? pricing.price : null,
      priceDeltaLabel: pricing.deltaLabel,
    });
    location.assign(href);
  }

  // Aspetta che la pagina smetta di cambiare (caricamento e "idratazione" finiti) prima di cliccare
  async function waitForPageToSettle(token, { quietMs = 900, maxMs = 8000 } = {}) {
    const startedAt = Date.now();
    let lastChange = Date.now();
    const observer = new MutationObserver(() => { lastChange = Date.now(); });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    try {
      while (isJobTokenAlive(token) && Date.now() - startedAt < maxMs) {
        if (document.readyState === 'complete' && Date.now() - lastChange >= quietMs) break;
        await sleep(150);
      }
    } finally {
      observer.disconnect();
    }
  }

  // Elenco (e azzeramento) degli annunci saltati durante la coda
  async function takeSkippedNote() {
    const skipped = (await storageLocal.get('batchSkipped')).batchSkipped || [];
    await storageLocal.remove('batchSkipped');
    return skipped.length
      ? ` ⚠ Saltati perché non sono riuscito a eliminarli (${skipped.length}): ${skipped.join(' | ')}.`
      : '';
  }

  // L'eliminazione non è partita (nulla è stato cancellato): salta questo annuncio e prosegue con la coda
  async function skipItemAndContinue(job, reason) {
    const title = ((schedeById[job.sid] && schedeById[job.sid].title) || 'annuncio').slice(0, 40);
    activeJobToken++;
    await storageLocal.remove('job');
    hideJobBar();

    const queue = await readBatchQueue();
    if (!queue.length) return showToast(reason, 12000); // ripubblicazione singola: nessuna coda da proseguire

    const skipped = (await storageLocal.get('batchSkipped')).batchSkipped || [];
    await storageLocal.set({ batchSkipped: [...skipped, title] });
    const movedToNext = await advanceBatchQueue(`Saltato "${title}".`);
    if (!movedToNext) showToast(`Coda finita.${await takeSkippedNote()}`, 30000);
  }

  // Step 1 del job: apre (se serve) il vecchio annuncio, clicca "Elimina/Cancella" e conferma
  async function runDeleteStep(job, token) {
    if (!AUTO_DELETE_OLD_ITEM) return transitionToFillStep(job);
    if (Date.now() - job.startedAt > 5 * 60 * 1000) {
      return abortActiveJob("Ripubblicazione scaduta durante l'eliminazione.");
    }

    const isOnOldItemPage = location.pathname.includes(`/${job.oldId}`);

    if (!isOnOldItemPage && !job.opened) {
      if ((job.tries || 0) >= 2) return abortActiveJob("Impossibile aprire l'annuncio da eliminare.");
      await writeActiveJob({ ...job, tries: (job.tries || 0) + 1 });
      location.assign(job.oldHref);
      return;
    }

    if (!isOnOldItemPage) {
      return transitionToFillStep(job);
    }

    if (!job.opened) {
      job = { ...job, opened: true };
      await writeActiveJob(job);
    }

    showJobBar("Eliminazione automatica dell'annuncio in corso…", [buildCancelButtonSpec()]);

    const DELETE_SELECTOR = 'button, a, [role="button"], [role="menuitem"]';
    let deleteBtn = null;
    for (let i = 0; i < 12 && isJobTokenAlive(token) && !deleteBtn; i++) {
      deleteBtn = findClickableByText(DELETE_BUTTON_REGEX, DELETE_SELECTOR);
      if (!deleteBtn) await sleep(600);
    }

    if (!isJobTokenAlive(token)) return;
    if (!deleteBtn) {
      return skipItemAndContinue(job, 'Pulsante di eliminazione non trovato: ripubblicazione annullata. Nulla è stato eliminato.');
    }

    job = { ...job, clicked: true };
    await writeActiveJob(job);
    debugEntries.length = 0;
    logDebug('cancella -> trovato:', describeElement(deleteBtn), `"${normalizeText(deleteBtn.textContent)}"`);

    const isItemGone = () => !location.pathname.includes(`/${job.oldId}`);
    const getOpenDialogs = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]')].filter(isVisible);

    // Prima di cliccare aspetto che la pagina sia davvero "viva": un clic troppo presto dà il focus al pulsante ma non fa nulla
    deleteBtn.scrollIntoView({ block: 'center' });
    await waitForPageToSettle(token);
    if (!isJobTokenAlive(token)) return;
    if (isItemGone()) return transitionToFillStep(job);
    deleteBtn = findClickableByText(DELETE_BUTTON_REGEX, DELETE_SELECTOR) || deleteBtn; // la pagina può aver ridisegnato il pulsante
    logDebug('cancella -> pagina pronta');

    const initiallyVisible = new Set([...document.querySelectorAll('body *')].filter(isVisible));

    const findConfirmButton = () => {
      const dialogRoots = getOpenDialogs();
      const insideDialog = btn => dialogRoots.some(rootEl => rootEl.contains(btn));

      const candidates = [...document.querySelectorAll('button, [role="button"], a')].filter(btn => {
        if (!isVisible(btn) || btn.disabled || btn.getAttribute('aria-disabled') === 'true') return false;
        if (btn === deleteBtn || deleteBtn.contains(btn)) return false;
        if (btn.closest('#vsk-host')) return false;
        if (btn.closest('[data-testid^="product-item"], [data-testid="grid-item"], .feed-grid__item')) return false;
        if (!insideDialog(btn) && initiallyVisible.has(btn)) return false; // c'era già prima del clic: non è la conferma

        const btnText = normalizeText(btn.textContent);
        if (!btnText || /^(annulla|chiudi|indietro|no)$/.test(btnText)) return false;

        return (
          /^(elimina|cancella|conferma|s[iì])$/.test(btnText) ||
          CONFIRM_DELETE_REGEX.test(btnText) ||
          (insideDialog(btn) && CONFIRM_GENERIC_REGEX.test(btnText))
        );
      });

      return candidates[candidates.length - 1] || null;
    };

    // Clicco "Cancella" finché non compare davvero la finestra di conferma (non basta "qualcosa è cambiato")
    const clickStrategies = [
      ['clic simulato', el => simulateRealClick(el)],
      ['clic con coordinate', el => simulateClickAtCenter(el)],
      ['clic nativo', el => el.click()],
    ];
    const MAX_DELETE_ATTEMPTS = 6;

    let confirmBtn = null;
    for (let attempt = 0; attempt < MAX_DELETE_ATTEMPTS && isJobTokenAlive(token) && !confirmBtn; attempt++) {
      confirmBtn = findConfirmButton(); // la finestra può essere comparsa in ritardo dopo il tentativo precedente
      if (confirmBtn) break;

      const target = findClickableByText(DELETE_BUTTON_REGEX, DELETE_SELECTOR) || deleteBtn;
      deleteBtn = target;
      const [strategyName, triggerClick] = clickStrategies[attempt % clickStrategies.length];
      target.scrollIntoView({ block: 'center' });
      triggerClick(target);
      logDebug(`cancella -> tentativo ${attempt + 1}/${MAX_DELETE_ATTEMPTS}:`, strategyName);

      for (let i = 0; i < 12 && isJobTokenAlive(token) && !confirmBtn; i++) { // fino a 3 secondi
        await sleep(250);
        if (isItemGone()) return transitionToFillStep(job);
        confirmBtn = findConfirmButton();
      }
    }

    if (!isJobTokenAlive(token)) return;

    if (!confirmBtn) {
      const dialogRoots = getOpenDialogs();
      const visibleLabels = [...document.querySelectorAll('button, [role="button"], a')]
        .filter(btn => isVisible(btn) && btn !== deleteBtn && (dialogRoots.some(r => r.contains(btn)) || !initiallyVisible.has(btn)))
        .map(btn => normalizeText(btn.textContent).slice(0, 30))
        .filter(Boolean);

      logDebug('conferma -> NON trovata. Finestre:', dialogRoots.length, '; pulsanti nuovi:', visibleLabels.join(' | ') || 'nessuno');
      await copyToClipboard(debugEntries.join('\n'));

      return skipItemAndContinue(
        job,
        visibleLabels.length
          ? `Dopo "Cancella" ci sono questi pulsanti, ma nessuno è una conferma che riconosco: ${visibleLabels.join(' | ')}. Rapporto negli appunti. Nulla è stato eliminato.`
          : `Dopo ${MAX_DELETE_ATTEMPTS} clic su "Cancella" non è comparsa nessuna finestra di conferma. Rapporto negli appunti. Nulla è stato eliminato.`
      );
    }

    logDebug('conferma -> trovato:', describeElement(confirmBtn), `"${normalizeText(confirmBtn.textContent)}"`);
    const confirmStrategies = [
      ['clic simulato', () => simulateRealClick(confirmBtn)],
      ['clic con coordinate', () => simulateClickAtCenter(confirmBtn)],
      ['clic nativo', () => confirmBtn.click()],
    ];

    for (const [strategyName, triggerClick] of confirmStrategies) {
      triggerClick();
      logDebug('conferma ->', strategyName);
      for (let i = 0; i < 8 && isJobTokenAlive(token) && !isItemGone(); i++) {
        await sleep(500);
      }
      if (isItemGone()) return transitionToFillStep(job);
      if (!document.contains(confirmBtn)) break;
    }

    for (let i = 0; i < 20 && isJobTokenAlive(token); i++) {
      await sleep(1000);
      if (isItemGone()) return transitionToFillStep(job);
    }

    if (isJobTokenAlive(token)) {
      await copyToClipboard(debugEntries.join('\n'));
      abortActiveJob("Ho cliccato la conferma ma l'annuncio è ancora lì. Rapporto negli appunti: incollalo in chat.");
    }
  }

  // Aggiorna lo storico della scheda e naviga alla pagina di creazione /items/new
  async function transitionToFillStep(job) {
    const currentScheda = schedeById[job.sid];
    if (currentScheda) {
      const updatedHistory = [...new Set([
        ...(currentScheda.itemHistory || []),
        currentScheda.itemId,
        job.oldId,
      ].filter(Boolean))];
      schedeById[job.sid] = {
        ...currentScheda,
        itemId: null,
        itemHistory: updatedHistory,
      };
    }

    await storageLocal.set({
      meta: schedeById,
      job: { ...job, step: 'fill', startedAt: Date.now(), tries: 0 },
    });
    hideJobBar();
    location.assign('/items/new');
  }

  // Step 2 del job: compila il form /items/new (applicando eventuale variazione %) e clicca "Pubblica/Carica"
  async function runFillStep(job, token) {
    if (!/^\/items\/new/.test(location.pathname)) {
      if ((job.tries || 0) >= 2) {
        return abortActiveJob('Impossibile aprire "Vendi un articolo". Il vecchio annuncio è già stato eliminato.');
      }
      await writeActiveJob({ ...job, tries: (job.tries || 0) + 1 });
      location.assign('/items/new');
      return;
    }

    showJobBar('Compilazione automatica del modulo in corso…', [buildCancelButtonSpec()]);
    await sleep(2500);

    const photosKey = `photos:${job.sid}`;
    const photos = (await storageLocal.get(photosKey))[photosKey] || [];
    const baseScheda = schedeById[job.sid];
    const formDraft = { ...createEmptyFields(), ...baseScheda, photos };

    const recomputed = computeAdjustedPrice(baseScheda);
    const activeNewPrice = job.newPrice || (recomputed ? formatPrice(recomputed.price) : null);
    const activeDeltaLabel = job.priceDeltaLabel || (recomputed ? recomputed.deltaLabel : '');
    const activeOldPrice = job.oldPrice || formatPrice(parsePrice(baseScheda.price)) || baseScheda.price || '';

    if (activeNewPrice) {
      formDraft.price = activeNewPrice;
    } else {
      const fallbackPrice = parsePrice(formDraft.price);
      formDraft.price = fallbackPrice !== null ? formatPrice(fallbackPrice) : '';
    }

    let fillResult = null;
    for (let i = 0; i < 6 && isJobTokenAlive(token) && !fillResult; i++) {
      fillResult = await fillSellForm(formDraft, { silent: true });
      if (!fillResult) await sleep(2000);
    }

    if (!isJobTokenAlive(token)) return;
    if (!fillResult) {
      return abortActiveJob('Modulo di vendita non rilevato. Il vecchio annuncio è già stato eliminato.');
    }

    job = {
      ...job,
      step: 'await',
      awaitSince: Date.now(),
      oldPrice: activeOldPrice,
      newPrice: activeNewPrice,
      priceDeltaLabel: activeDeltaLabel,
    };
    await writeActiveJob(job);

    if (AUTO_PUBLISH_NEW_ITEM) {
      showJobBar('Pubblicazione automatica in corso…', [buildCancelButtonSpec()]);
      let publishBtn = null;
      const waitDeadline = Date.now() + 3000;

      while (isJobTokenAlive(token) && Date.now() < waitDeadline) {
        dismissUploadedModalIfPresent();
        publishBtn = findPublishSubmitButton();
        if (publishBtn) break;
        await sleep(250);
      }

      if (!isJobTokenAlive(token)) return;

      if (publishBtn) {
        publishBtn.scrollIntoView({ block: 'center' });
        simulateRealClick(publishBtn);
      } else {
        showToast('Compilazione completata: premi "Carica" per pubblicare.', 10000);
      }
    }

    return runAwaitPublishedStep(job, token, false);
  }

  // Riconosce l'ID del nuovo annuncio creato confrontandolo con gli ID già noti
  function detectNewlyCreatedItemId(job, expectedTitlePrefix) {
    const knownIds = new Set([...(job.known || []), job.oldId].filter(Boolean));
    const pageItemId = (location.pathname.match(/^\/items\/(\d+)/) || [])[1];

    if (pageItemId && !knownIds.has(pageItemId) && !/\/(edit|new)/.test(location.pathname)) {
      const pageTitles = [
        document.title,
        (document.querySelector('h1') || {}).textContent,
        (document.querySelector('meta[property="og:title"]') || {}).content,
      ];
      if (pageTitles.some(t => normalizeText(t).includes(expectedTitlePrefix))) {
        return pageItemId;
      }
    }

    for (const anchor of document.querySelectorAll('a[href*="/items/"]')) {
      const candidateId = extractItemIdFromLink(anchor);
      if (!candidateId || knownIds.has(candidateId)) continue;
      const anchorText = normalizeText([
        anchor.textContent,
        anchor.title,
        (anchor.querySelector('img') || {}).alt,
      ].join(' '));
      if (expectedTitlePrefix && anchorText.includes(expectedTitlePrefix)) {
        return candidateId;
      }
    }

    return null;
  }

  // Step 3 del job: attende la pubblicazione del nuovo articolo, aggiorna la scheda e avanza nella coda
  async function runAwaitPublishedStep(job, token, announce = true) {
    const expectedPrefix = normalizeText(schedeById[job.sid].title).slice(0, 25);
    const deadline = (job.awaitSince || Date.now()) + 20 * 60 * 1000;

    if (announce) {
      showJobBar('Attesa conferma pubblicazione del nuovo annuncio…', [buildCancelButtonSpec()]);
    }

    while (isJobTokenAlive(token) && Date.now() < deadline) {
      dismissUploadedModalIfPresent();
      const newItemId = detectNewlyCreatedItemId(job, expectedPrefix);

      if (newItemId) {
        const updatedScheda = {
          ...schedeById[job.sid],
          publishedAt: Date.now(),
          ...(job.newPrice ? { price: job.newPrice } : {}),
        };
        schedeById[job.sid] = attachItemIdToScheda(updatedScheda, newItemId);

        await storageLocal.set({ meta: schedeById });
        updateFabBadgeCount();
        refreshCardControls();

        activeJobToken++;
        await storageLocal.remove('job');
        hideJobBar();

        const deltaSuffix = job.priceDeltaLabel ? ` (${job.priceDeltaLabel})` : '';
        const priceSummary = job.newPrice ? `Prezzo ${job.oldPrice} -> ${job.newPrice} €${deltaSuffix}. ` : '';
        const summary = `Ripubblicato ✓ ${priceSummary}Scheda collegata al nuovo annuncio #${newItemId}.`;
        const movedToNext = await advanceBatchQueue(summary);
        if (!movedToNext) {
          const skippedNote = await takeSkippedNote();
          showToast(summary + skippedNote, skippedNote ? 30000 : 8000);
        }
        return;
      }

      await sleep(400);
    }

    if (isJobTokenAlive(token)) {
      const priceNote = job.newPrice
        ? ` Se è stato pubblicato, il prezzo applicato era ${job.newPrice} €: aggiornalo nella scheda.`
        : '';
      abortActiveJob(`Tempo scaduto in attesa del nuovo annuncio.${priceNote}`);
    }
  }

  // Riprende un eventuale job rimasto in corso dopo un ricaricamento o cambio pagina
  async function resumeInterruptedJob() {
    const job = await readActiveJob();
    if (!job) return;
    if (Date.now() - job.startedAt > 30 * 60 * 1000) return abortActiveJob();
    if (!schedeById[job.sid]) return abortActiveJob('La scheda della ripubblicazione non esiste più.');

    const token = ++activeJobToken;
    try {
      if (job.step === 'delete') await runDeleteStep(job, token);
      else if (job.step === 'fill') await runFillStep(job, token);
      else if (job.step === 'await') await runAwaitPublishedStep(job, token);
    } catch (err) {
      console.error('[Vinted Schede] ripubblica', err);
      showJobBar(`Ripubblicazione interrotta: ${err.message}`, [['Chiudi', () => abortActiveJob()]]);
    }
  }

  // =========================================================================
  // 10. BACKUP (ESPORTAZIONE E IMPORTAZIONE JSON)
  // =========================================================================

  function formatRelativeDays(timestamp) {
    if (!timestamp) return 'mai';
    const daysAgo = Math.floor((Date.now() - timestamp) / 86400000);
    if (daysAgo < 1) return 'oggi';
    if (daysAgo === 1) return 'ieri';
    return `${daysAgo} giorni fa`;
  }

  async function exportSchedeToJson() {
    const allSchede = Object.values(schedeById);
    if (!allSchede.length) return showToast('Non ci sono schede da esportare.');

    showToast('Preparo il backup…', 60000);
    const jsonParts = [
      `{"app":"vinted-schede","version":1,"exportedAt":${Date.now()},"schede":[`,
    ];

    for (let i = 0; i < allSchede.length; i++) {
      const scheda = allSchede[i];
      const photosKey = `photos:${scheda.id}`;
      const photos = (await storageLocal.get(photosKey))[photosKey] || [];
      jsonParts.push(`${i ? ',' : ''}${JSON.stringify({ ...scheda, photos })}`);
    }
    jsonParts.push(']}');

    const blob = new Blob(jsonParts, { type: 'application/json' });
    const downloadUrl = URL.createObjectURL(blob);
    const now = new Date();
    const fileName = `vinted-schede-${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}.json`;

    const downloadAnchor = createElement('a', { href: downloadUrl, download: fileName });
    document.body.append(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();

    setTimeout(() => URL.revokeObjectURL(downloadUrl), 60000);
    await storageLocal.set({ lastBackupAt: Date.now() });

    const sizeMb = (blob.size / 1048576).toFixed(1);
    showToast(`Backup salvato: ${allSchede.length} schede, ${sizeMb} MB. Lo trovi nei Download.`, 9000);
    if (panelState.open && panelState.view === 'list') renderPanel();
  }

  async function importSchedeFromFile(file) {
    let parsedData;
    try {
      parsedData = JSON.parse(await file.text());
    } catch (_) {
      return showToast('Il file non è leggibile: scegli un backup creato da questa estensione.', 8000);
    }

    if (!parsedData || parsedData.app !== 'vinted-schede' || !Array.isArray(parsedData.schede)) {
      return showToast('Questo file non sembra un backup di Vinted Schede.', 8000);
    }

    const getLatestTimestamp = s => Math.max(Number(s && s.updatedAt) || 0, Number(s && s.publishedAt) || 0);
    const incomingSchede = {};
    let addedCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let invalidCount = 0;

    for (let i = 0; i < parsedData.schede.length; i++) {
      const item = parsedData.schede[i];
      if (!item || typeof item.id !== 'string' || !item.id || item.id.length > 100) {
        invalidCount++;
        continue;
      }

      const existing = schedeById[item.id];
      if (existing && getLatestTimestamp(existing) >= getLatestTimestamp(item)) {
        skippedCount++;
        continue;
      }

      showToast(`Importo le schede… ${i + 1}/${parsedData.schede.length}`, 60000);

      const entry = { ...createEmptyFields(), id: item.id };
      SCHEDA_FIELDS.forEach(field => {
        entry[field.key] = typeof item[field.key] === 'string' ? item[field.key] : '';
      });
      entry.itemId = item.itemId ? String(item.itemId) : null;
      entry.itemHistory = Array.isArray(item.itemHistory) ? item.itemHistory.map(String) : [];
      entry.publishedAt = Number(item.publishedAt) || 0;
      entry.updatedAt = Number(item.updatedAt) || 0;
      entry.thumb = typeof item.thumb === 'string' && item.thumb.startsWith('data:image/') ? item.thumb : '';

      const validPhotos = (Array.isArray(item.photos) ? item.photos : [])
        .filter(photo => typeof photo === 'string' && photo.startsWith('data:image/'));

      await storageLocal.set({ [`photos:${item.id}`]: validPhotos });
      incomingSchede[item.id] = entry;
      existing ? updatedCount++ : addedCount++;
    }

    if (addedCount || updatedCount) {
      schedeById = { ...schedeById, ...incomingSchede };
      await storageLocal.set({ meta: schedeById });
    }

    updateFabBadgeCount();
    refreshCardControls();
    if (panelState.open && panelState.view === 'list') renderPanel();

    const invalidNote = invalidCount ? `, ${invalidCount} non valide` : '';
    showToast(
      `Importazione finita: ${addedCount} nuove, ${updatedCount} aggiornate, ${skippedCount} già aggiornate (saltate)${invalidNote}.`,
      10000
    );
  }

  // =========================================================================
  // 11. AVVIO E OSSERVATORI DEL DOM
  // =========================================================================

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (pendingPriceModalResolver) {
        closeRepublishPriceModal(null);
      } else if (panelState.open) {
        closeDrawerPanel();
      }
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local') return;
    if (changes.priceDropPct !== undefined) {
      customPriceDropPercent = changes.priceDropPct.newValue ?? String(PRICE_DROP_PERCENT);
    }
    if (changes.priceIncreasePct !== undefined) {
      customPriceIncreasePercent = changes.priceIncreasePct.newValue ?? String(PRICE_INCREASE_PERCENT);
    }
    if (!changes.meta) return;
    schedeById = changes.meta.newValue || {};
    updateFabBadgeCount();
    refreshCardControls();
    if (panelState.open && panelState.view === 'list') renderPanel();
  });

  (async () => {
    const initialStorage = await storageLocal.get(['meta', 'priceDropPct', 'priceIncreasePct']);
    schedeById = initialStorage.meta || {};
    if (initialStorage.priceDropPct !== undefined) customPriceDropPercent = String(initialStorage.priceDropPct);
    if (initialStorage.priceIncreasePct !== undefined) customPriceIncreasePercent = String(initialStorage.priceIncreasePct);

    updateFabBadgeCount();
    ensureCardControlsStyle();

    // Mantiene sempre agganciato il Shadow Host anche se Vinted ri-renderizza porzioni del DOM
    const ensureHostAttached = () => {
      if (!shadowHost.isConnected) document.documentElement.append(shadowHost);
      ensureCardControlsStyle();
    };

    ensureHostAttached();
    renderPanel();
    setInterval(ensureHostAttached, 1000);
    new MutationObserver(ensureHostAttached).observe(document.documentElement, { childList: true });
    window.addEventListener('pageshow', ensureHostAttached);

    // Scansione serializzata delle card per evitare sovrapposizioni durante lo scroll o mutazioni DOM
    let scanDebounceId;
    let isScanning = false;
    let hasPendingRescan = false;

    const runSerializedScan = async () => {
      if (isScanning) {
        hasPendingRescan = true;
        return;
      }
      isScanning = true;
      do {
        hasPendingRescan = false;
        try {
          await scanPageItems();
        } catch (err) {
          console.error('[Vinted Schede] scan', err);
        }
      } while (hasPendingRescan);
      isScanning = false;
    };

    new MutationObserver(() => {
      ensureHostAttached();
      dismissUploadedModalIfPresent();
      clearTimeout(scanDebounceId);
      scanDebounceId = setTimeout(runSerializedScan, 400);
    }).observe(document.documentElement, { childList: true, subtree: true });

    await runSerializedScan();
    await resumeInterruptedJob();
    renderBatchBar();
  })();
})();

