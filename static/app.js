const COLUMNS = ["ESV", "NIV", "BSB", "NET", "FBV"];
const COLUMN_LABELS = { ESV: "ESV", NIV: "NIV", BSB: "Berean (BSB)", NET: "NET", FBV: "Free Bible Version" };
const TOGGLEABLE_COLUMNS = COLUMNS.filter((c) => c !== "ESV"); // ESV is pinned — everything else in the sidebar is computed from it

const els = {
  form: document.getElementById("search-form"),
  input: document.getElementById("search-input"),
  empty: document.getElementById("empty-state"),
  loading: document.getElementById("loading-state"),
  error: document.getElementById("error-state"),
  view: document.getElementById("passage-view"),
  title: document.getElementById("passage-title"),
  translationPicker: document.getElementById("translation-picker"),
  grid: document.getElementById("reading-grid"),
  termsChart: document.getElementById("terms-chart"),
  discourseList: document.getElementById("discourse-list"),
  crossrefList: document.getElementById("crossref-list"),
  glossaryList: document.getElementById("glossary-list"),
  sentimentContent: document.getElementById("sentiment-content"),
  agencyContent: document.getElementById("agency-content"),
  summaryContent: document.getElementById("summary-content"),
  summaryCount: document.getElementById("summary-count"),
  tooltip: document.getElementById("tooltip"),
  structureMinimap: document.getElementById("structure-minimap"),
  xrefMap: document.getElementById("xref-map"),
  xrefMapTitle: document.getElementById("xref-map-title"),
  xrefMapSummary: document.getElementById("xref-map-summary"),
  xrefMapBody: document.getElementById("xref-map-body"),
  xrefMapOpen: document.getElementById("xref-map-open"),
  xrefMapClose: document.getElementById("xref-map-close"),
  themeToggle: document.getElementById("theme-toggle"),
};

// one colour per discourse-marker category, shared by the minimap, the
// in-grid section dividers, and the sidebar Sections list so all three
// read as the same system; a section with no opener marker (the passage's
// opening) gets the neutral colour
const CATEGORY_COLOR_VAR = {
  "Logical & Causal": "--cat-logical",
  "Contrastive & Adversative": "--cat-contrastive",
  "Temporal & Sequential": "--cat-temporal",
  "Focus & Attention": "--cat-focus",
};
function categoryColor(category) {
  return `var(${CATEGORY_COLOR_VAR[category] || "--cat-neutral"})`;
}
function categorySoftColor(category) {
  const base = CATEGORY_COLOR_VAR[category] || "--cat-neutral";
  return `var(${base}-bg)`;
}

function loadActiveColumns() {
  try {
    const saved = JSON.parse(localStorage.getItem("activeColumns"));
    if (Array.isArray(saved) && saved.length) {
      const set = new Set(saved.filter((c) => COLUMNS.includes(c)));
      set.add("ESV");
      return set;
    }
  } catch (e) {
    // ignore malformed storage, fall through to default
  }
  return new Set(COLUMNS);
}

function saveActiveColumns() {
  localStorage.setItem("activeColumns", JSON.stringify([...activeColumns]));
}

// Theme defaults to the OS preference (handled in style.css via
// prefers-color-scheme) until the user picks one explicitly, at which point
// that choice is stored and wins over the OS setting from then on.
const THEME_KEY = "theme";

function effectiveTheme() {
  const stored = localStorage.getItem(THEME_KEY);
  if (stored === "light" || stored === "dark") return stored;
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

function applyStoredTheme() {
  const stored = localStorage.getItem(THEME_KEY);
  if (stored === "light" || stored === "dark") {
    document.documentElement.setAttribute("data-theme", stored);
  } else {
    document.documentElement.removeAttribute("data-theme");
  }
}

function updateThemeToggleLabel() {
  const dark = effectiveTheme() === "dark";
  els.themeToggle.textContent = dark ? "Light mode" : "Dark mode";
  els.themeToggle.setAttribute("aria-pressed", String(dark));
}

function initThemeToggle() {
  applyStoredTheme();
  updateThemeToggleLabel();
  els.themeToggle.addEventListener("click", () => {
    const next = effectiveTheme() === "dark" ? "light" : "dark";
    localStorage.setItem(THEME_KEY, next);
    applyStoredTheme();
    updateThemeToggleLabel();
  });
}

let activeColumns = loadActiveColumns();
let currentData = null;
let currentRef = null; // the reference currently loaded, so our own hash writes don't self-trigger a reload
let discourseByVerse = {}; // verse number -> [{start, end, category}], ESV only
let citationByVerse = {}; // verse number -> [{start, end, refs, title}] — direct OT/NT quotations only
let wocByVerse = {}; // verse number -> [{start, end}] — words of Christ
let sentimentByVerse = {}; // verse number -> [{start, end, kind}] — only populated while the tone toggle is on
let sentimentToggleOn = false;
let agencyByVerse = {}; // verse id -> [{start, end, kind, participant, voice, mood}]
let agencyToggleOn = false;
let sections = []; // ordered [{start, end, opener}] — passage broken up at sentence-initial discourse markers
let sectionHeadings = []; // ordered [{start, end, title}] — real editorial section titles from NIV's publisher
let structureToggleOn = false;
let summaryPollTimer = null; // cleared on every render, so a poll left over from
                             // the previous passage can't write into the new one

// A verse is identified by "chapter:verse" (e.g. "2:10"), because verse numbers
// restart at every chapter boundary. `verseIds` is the passage's reading order
// as sent by the server; `versePosition` turns an id into its index, and all
// span/proportion arithmetic goes through it rather than through verse numbers.
let verseIds = [];
let versePosition = {};
let spansChapters = false;

// The passage's own shape, from the ESV's markup: which paragraph each verse
// belongs to (Crossway's paragraphing — the author's thought units, and a
// better answer to "where are the sections" than any marker heuristic), and
// where poetry lines break inside each verse.
let paragraphByVerse = {};
let esvBreaks = {};

function verseChapter(id) {
  return id.split(":")[0];
}

// Within a single chapter the chapter number is noise, so labels stay "v. 14"
// as they always were; across chapters they have to carry it: "1:20".
function verseLabel(id) {
  return spansChapters ? id : id.split(":")[1];
}

function formatRange(startId, endId) {
  return startId === endId
    ? `v. ${verseLabel(startId)}`
    : `vv. ${verseLabel(startId)}-${verseLabel(endId)}`;
}

function formatVerseList(ids) {
  return `vv. ${ids.map(verseLabel).join(", ")}`;
}

function inReadingOrder(ids) {
  return [...ids].sort((a, b) => versePosition[a] - versePosition[b]);
}

// Summaries written before multi-chapter support used bare verse numbers; a
// bare number belongs to the passage's opening chapter.
function toVerseId(value) {
  const raw = String(value);
  return raw.includes(":") ? raw : `${verseChapter(verseIds[0] || "1:1")}:${raw}`;
}

function agencyTitle(r) {
  const parts = [r.kind === "agency-subject" ? `subject: ${r.label}` : `subject: ${r.label}`];
  if (r.voice === "passive") parts.push("passive");
  if (r.mood === "imperative") parts.push("imperative");
  return parts.join(" · ");
}

function escapeHtml(s) {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Shows how many items a collapsed panel holds, e.g. "Top Terms (10)", so
// there's a reason to open it visible without opening it.
function setPanelCount(elementId, count) {
  const el = document.getElementById(elementId);
  if (el) el.textContent = count > 0 ? `(${count})` : "";
}

// Emits text[from, to) as escaped HTML with any poetry line breaks falling
// inside it. A break sits on the space separating two lines, so that space is
// consumed by the break itself. Emitting breaks during the range walk (rather
// than splitting the text first) is what lets a quotation or tone span run
// across a line break without the two fighting over the same characters.
function sliceWithBreaks(text, from, to, breaks) {
  if (!breaks || breaks.length === 0) return escapeHtml(text.slice(from, to));
  let out = "";
  let pos = from;
  breaks.forEach((b) => {
    if (b.offset < pos || b.offset >= to) return;
    out += escapeHtml(text.slice(pos, b.offset));
    out += "<br>";
    // the indented second limb of a couplet — in Hebrew poetry the indent is
    // the parallelism, not decoration
    if (b.indent > 0) out += `<span class="pline-indent"></span>`;
    pos = b.offset + 1;
  });
  return out + escapeHtml(text.slice(pos, to));
}

// Renders `text` as HTML, wrapping the given non-overlapping [start,end)
// ranges (sorted by start) each in the markup for its `kind`, and breaking
// poetry lines at `breaks`.
function rangesToHtml(text, ranges, breaks) {
  let html = "";
  let pos = 0;
  ranges.forEach((r) => {
    if (r.start < pos) return; // defensively skip any residual overlap
    html += sliceWithBreaks(text, pos, r.start, breaks);
    const inner = sliceWithBreaks(text, r.start, r.end, breaks);
    if (r.kind === "term") {
      html += `<mark>${inner}</mark>`;
    } else if (r.kind === "quotation") {
      const refsAttr = escapeHtml(r.refs.join("|"));
      html += `<span class="ot-quote" role="button" tabindex="0" data-refs="${refsAttr}" data-title="${escapeHtml(r.title)}">${inner}</span>`;
    } else if (r.kind === "woc") {
      html += `<span class="woc-text" title="Words of Christ">${inner}</span>`;
    } else if (r.kind === "agency-verb") {
      html += `<span class="agency-verb" data-participant="${escapeHtml(r.participant)}" data-mood="${escapeHtml(r.mood)}" data-voice="${escapeHtml(r.voice)}" title="${escapeHtml(agencyTitle(r))}">${inner}</span>`;
    } else if (r.kind === "agency-subject") {
      html += `<span class="agency-subject" data-participant="${escapeHtml(r.participant)}" title="${escapeHtml(agencyTitle(r))}">${inner}</span>`;
    } else if (r.kind === "sentiment-positive") {
      html += `<span class="sentiment-positive" title="Positive tone">${inner}</span>`;
    } else if (r.kind === "sentiment-negative") {
      html += `<span class="sentiment-negative" title="Negative tone">${inner}</span>`;
    } else {
      html += `<span class="discourse-marker" title="${escapeHtml(r.category)}">${inner}</span>`;
    }
    pos = r.end;
  });
  html += sliceWithBreaks(text, pos, text.length, breaks);
  return html;
}

// Removes any overlap with `subtract` from `base` ranges, splitting a base
// range into up to two pieces if `subtract` falls in its middle. Used so
// words-of-Christ coloring yields to quotation styling where they overlap
// (extremely common — most OT quotations in the Gospels are spoken by Jesus)
// instead of one silently dropping the other.
function subtractRanges(base, subtract) {
  let result = base;
  subtract.forEach((sub) => {
    result = result.flatMap((r) => {
      if (sub.end <= r.start || sub.start >= r.end) return [r];
      const pieces = [];
      if (sub.start > r.start) pieces.push({ ...r, end: Math.min(sub.start, r.end) });
      if (sub.end < r.end) pieces.push({ ...r, start: Math.max(sub.end, r.start) });
      return pieces;
    });
  });
  return result.filter((r) => r.end > r.start);
}

// The always-on highlight layer for one ESV verse: quotations + discourse
// markers + words-of-Christ coloring (with quotations carved out of it),
// plus tone highlighting when that toggle is on. Tone is a background wash
// (not a text-color/underline change like the others), so rather than a
// full nesting renderer, it simply yields wherever a foreground range
// already claims the same text — same pattern as the woc/quotation carve-out.
function buildBaseRanges(verseId) {
  const quotations = (citationByVerse[verseId] || []).map((q) => ({ ...q, kind: "quotation" }));
  const discourse = mode !== "Study" ? [] : (discourseByVerse[verseId] || []).map((d) => ({ ...d, kind: "discourse" }));
  let woc = (wocByVerse[verseId] || []).map((w) => ({ ...w, kind: "woc" }));
  woc = subtractRanges(woc, quotations);
  const foreground = [...quotations, ...discourse, ...woc];

  // Tone and agency are both full-passage washes, so they are mutually
  // exclusive — running them together makes an unreadable page. Each yields to
  // the quotation/discourse/words-of-Christ foreground the same way.
  let wash = [];
  if (agencyToggleOn) wash = agencyByVerse[verseId] || [];
  else if (sentimentToggleOn) wash = sentimentByVerse[verseId] || [];
  wash = mode === "Study" ? subtractRanges(wash, foreground) : [];

  return [...foreground, ...wash].sort((a, b) => a.start - b.start);
}

// Builds the verse->ranges map for every occurrence of the top
// positive/negative words in currentData.sentiment, directly from the
// fetched ESV verse text (not the DOM — this runs before renderGrid on a
// fresh passage load, so the cells don't exist yet).
// The agency spans arrive already keyed and offset by the server, so this is
// just a regroup — unlike the tone wash, which has to be matched against the
// text here. Kinds are prefixed so rangesToHtml can tell them apart.
function buildAgencyByVerse(data) {
  const map = {};
  ((data.agency && data.agency.spans) || []).forEach((s) => {
    (map[s.verse] ||= []).push({ ...s, kind: `agency-${s.kind}` });
  });
  return map;
}

function buildSentimentByVerse(esvVerses) {
  if (!currentData || !currentData.sentiment || !esvVerses) return {};
  const textByVerse = {};
  esvVerses.forEach((v) => { textByVerse[v.id] = v.text; });

  const map = {};
  const words = [
    ...(currentData.sentiment.positive_words || []).map((w) => ({ ...w, kind: "sentiment-positive" })),
    ...(currentData.sentiment.negative_words || []).map((w) => ({ ...w, kind: "sentiment-negative" })),
  ];
  words.forEach((entry) => {
    const re = new RegExp(`\\b${escapeRegExp(entry.word)}\\b`, "gi");
    entry.verses.forEach((id) => {
      const text = textByVerse[id];
      if (text === undefined) return;
      let m;
      re.lastIndex = 0;
      while ((m = re.exec(text))) {
        (map[id] ||= []).push({ start: m.index, end: m.index + m[0].length, kind: entry.kind });
        if (m.index === re.lastIndex) re.lastIndex++;
      }
    });
  });
  return map;
}

// Breaks the passage into ordered sections at each verse whose earliest
// sentence-initial discourse-marker hit opens a new clause — e.g. a
// sentence-initial "But" or "Therefore" marks a real turn in the argument,
// while the same word buried mid-sentence doesn't. The first section never
// gets a divider (there's nothing before it to divide from); an `opener` of
// null there just means the passage doesn't open on a marker.
function computeSections(esvVerses, hits) {
  if (!esvVerses || esvVerses.length === 0) return [];
  const openerByVerse = {};
  hits.forEach((h) => {
    if (!h.sentence_initial) return;
    const existing = openerByVerse[h.verse];
    if (!existing || h.start < existing.start) openerByVerse[h.verse] = h;
  });
  // esvVerses already arrives in reading order, so no sort is needed
  const result = [];
  let current = null;
  esvVerses.forEach((v, idx) => {
    const opener = openerByVerse[v.id];
    if (idx === 0) {
      current = { start: v.id, end: v.id, opener: opener || null };
    } else if (opener) {
      result.push(current);
      current = { start: v.id, end: v.id, opener };
    } else {
      current.end = v.id;
    }
  });
  if (current) result.push(current);
  return result;
}

function renderEsvCellText(el) {
  const text = el.dataset.original;
  const id = el.closest(".verse-cell").dataset.verse;
  el.innerHTML = rangesToHtml(text, buildBaseRanges(id), esvBreaks[id]);
}

function showState(state) {
  els.empty.classList.add("hidden");
  els.loading.classList.add("hidden");
  els.error.classList.add("hidden");
  els.view.classList.add("hidden");
  if (state === "empty") els.empty.classList.remove("hidden");
  if (state === "loading") els.loading.classList.remove("hidden");
  if (state === "error") els.error.classList.remove("hidden");
  if (state === "view") els.view.classList.remove("hidden");
}

function hideTooltip() {
  els.tooltip.classList.add("hidden");
}

function showTooltip(anchorEl, html) {
  els.tooltip.innerHTML = html;
  els.tooltip.classList.remove("hidden");
  const rect = anchorEl.getBoundingClientRect();
  const top = rect.bottom + window.scrollY + 6;
  let left = rect.left + window.scrollX;
  const maxLeft = window.scrollX + document.documentElement.clientWidth - 340;
  if (left > maxLeft) left = maxLeft;
  els.tooltip.style.top = `${top}px`;
  els.tooltip.style.left = `${left}px`;
}

document.addEventListener("click", (e) => {
  if (!els.tooltip.contains(e.target) && !e.target.closest(".note-marker") && !e.target.closest(".ot-quote")) {
    hideTooltip();
  }
});

document.addEventListener("click", e => {
  const quote = e.target.closest(".ot-quote");
  if (quote && getSelection().isCollapsed) {
    const refs = quote.dataset.refs.split("|");
    showActions(quote, "Quotation", []);
    refs.forEach(ref => addAction(ref, () => preview(ref, "Quotation")));
    preview(refs[0], "Quotation");
  }
});

let requestNumber = 0;
history.scrollRestoration = "manual";
async function loadPassage(ref, { context, restoring = false } = {}) {
  const ticket = ++requestNumber;
  const saved = history.state;
  if (!restoring && currentData && !els.view.classList.contains("hidden")) {
    history.replaceState({ selected, y: scrollY, x: els.grid.parentElement.scrollLeft }, "");
  }
  dialog.close();
  if (narrow.matches) toolsOpen = false;
  showState("loading");
  hideTooltip();
  try {
    const url = `/api/passage?ref=${encodeURIComponent(ref)}${context ? "&context=1" : ""}`;
    const resp = await fetch(url);
    const data = await resp.json();
    if (ticket !== requestNumber) return;
    if (!resp.ok) {
      throw new Error(data.error || "Something went wrong");
    }
    currentData = data;
    // use the response's own display form (not the raw input) so a jump that
    // widened the range to show context reloads/back-navigates to that same
    // widened range, not back to the single verse in isolation
    currentRef = data.reference.display;
    const hash = "#" + encodeURIComponent(currentRef);
    if (!restoring && hash !== location.hash) history.pushState(null, "", hash);
    els.input.value = currentRef;
    selected = null;
    render(data);
    showState("view");
    els.grid.parentElement.scrollLeft = saved && restoring ? saved.x || 0 : 0;
    window.scrollTo(0, restoring ? saved?.y || 0 : 0);
    if (restoring && saved?.selected) selectVerse(saved.selected);
    else if (data.reference.target_verse) {
      selectVerse(data.reference.target_verse);
      const cell = document.querySelector(`.verse-cell[data-verse="${data.reference.target_verse}"]`);
      revealVerse(cell);
    }
  } catch (err) {
    if (ticket !== requestNumber) return;
    els.error.textContent = err.message;
    showState("error");
  }
}

function render(data) {
  els.title.textContent = data.reference.display;
  stopSummaryPolling();

  verseIds = data.verse_ids || [];
  versePosition = {};
  verseIds.forEach((id, i) => { versePosition[id] = i; });
  spansChapters = new Set(verseIds.map(verseChapter)).size > 1;

  paragraphByVerse = {};
  esvBreaks = {};
  (data.translations.ESV || []).forEach((v) => {
    paragraphByVerse[v.id] = v.paragraph;
    esvBreaks[v.id] = v.breaks || [];
  });

  discourseByVerse = {};
  (data.discourse_markers || []).forEach((m) => {
    (discourseByVerse[m.verse] ||= []).push({ start: m.start, end: m.end, category: m.category });
  });
  sections = computeSections(data.translations.ESV, data.discourse_markers || []);
  sectionHeadings = data.section_headings || [];

  citationByVerse = {};
  (data.ot_quotations || []).forEach((q) => {
    (citationByVerse[q.verse] ||= []).push({ start: q.start, end: q.end, refs: q.refs, title: q.title });
  });

  wocByVerse = {};
  (data.woc_spans || []).forEach((w) => {
    (wocByVerse[w.verse] ||= []).push({ start: w.start, end: w.end });
  });

  // rebuild for the new passage if a toggle was already on when we searched
  sentimentByVerse = sentimentToggleOn ? buildSentimentByVerse(data.translations.ESV) : {};
  agencyByVerse = agencyToggleOn ? buildAgencyByVerse(data) : {};

  renderTranslationPicker();
  renderGrid(data);
  renderTerms(data);
  renderDiscourseMarkers(data);
  renderSentiment(data);
  renderAgency(data);
  renderGlossary(data);
  renderSummary(data);
  if (xrefMapIsOpen()) renderXrefMap();
  els.crossrefList.innerHTML = '<p class="muted">Click a verse to see related passages.</p>';
  const crossrefTotal = Object.values(data.cross_references || {}).reduce((sum, refs) => sum + refs.length, 0);
  setPanelCount("crossref-count", crossrefTotal);

  // api.bible's Fair Use Management System requires reporting each view of
  // their content back to them — see niv.py for why this exists.
  if (data.fums_token && window.fums) {
    window.fums("trackView", data.fums_token);
  }
}

function renderTranslationPicker() {
  els.translationPicker.innerHTML = "";
  updateControls();
  if (mode === "Read") {
    const picker = document.createElement("select");
    picker.setAttribute("aria-label", "Translation");
    for (const code of COLUMNS) {
      const option = new Option(COLUMN_LABELS[code], code);
      option.disabled = !currentData.translations[code]?.length;
      picker.add(option);
    }
    picker.value = readingCode();
    picker.onchange = () => {
      preferred = picker.value;
      localStorage.setItem("readingCode", preferred);
      redraw();
    };
    els.translationPicker.append(picker);
    return;
  }
  const label = document.createElement("span");
  label.className = "picker-label";
  label.textContent = "Translations:";
  els.translationPicker.appendChild(label);

  TOGGLEABLE_COLUMNS.forEach((code) => {
    const id = `col-toggle-${code}`;
    const wrap = document.createElement("label");
    wrap.className = "picker-item";
    wrap.htmlFor = id;

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = id;
    checkbox.checked = activeColumns.has(code);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        activeColumns.add(code);
      } else {
        activeColumns.delete(code);
      }
      saveActiveColumns();
      redraw();
    });

    wrap.appendChild(checkbox);
    wrap.append(COLUMN_LABELS[code]);
    els.translationPicker.appendChild(wrap);
  });
}

function renderGrid(data) {
  const grid = els.grid;
  grid.innerHTML = "";
  requestAnimationFrame(pinHeaders);

  const visibleColumns = mode === "Read" ? [readingCode()] : COLUMNS.filter((c) => activeColumns.has(c));

  if (verseIds.length === 0) return;

  // One grid row per verse, in the passage's own reading order, plus a
  // full-width divider row wherever a new chapter starts and (with structure
  // view on) wherever a section begins. Walking the ordered verse list rather
  // than counting from the lowest to the highest verse number is what makes a
  // multi-chapter passage possible at all — the numbers restart at each
  // boundary — and it also copes with a verse missing from the middle.
  const sectionAt = {}; // verse id -> the section it opens
  if (mode === "Study" && structureToggleOn && sections.length > 1) {
    sections.forEach((section, i) => { if (i > 0) sectionAt[section.start] = section; });
  }

  const rowByVerse = {};
  const dividers = []; // {row, section}
  const chapterBreaks = []; // {row, chapter}
  const paragraphGaps = []; // {row} — a blank row where the author starts a new thought
  const lastInParagraph = new Set();
  let rowCursor = 2; // row 1 is the column headers
  verseIds.forEach((id, idx) => {
    const prev = idx > 0 ? verseIds[idx - 1] : null;
    const newChapter = prev && verseChapter(id) !== verseChapter(prev);
    const newParagraph = prev && paragraphByVerse[id] !== paragraphByVerse[prev];
    if (newParagraph && prev) lastInParagraph.add(prev);

    if (newChapter) {
      chapterBreaks.push({ row: rowCursor, chapter: verseChapter(id) });
      rowCursor++;
    }
    if (sectionAt[id]) {
      dividers.push({ row: rowCursor, section: sectionAt[id] });
      rowCursor++;
    }
    // a chapter divider or section divider already separates these rows, so
    // don't stack a blank one on top of it
    if (newParagraph && !newChapter && !sectionAt[id]) {
      paragraphGaps.push({ row: rowCursor });
      rowCursor++;
    }
    rowByVerse[id] = rowCursor++;
  });
  if (verseIds.length) lastInParagraph.add(verseIds[verseIds.length - 1]);
  grid.style.gridTemplateRows = `auto repeat(${rowCursor - 2}, auto)`;
  // set dynamically rather than in CSS — fewer active translations means
  // each gets more width instead of leaving the freed columns blank
  grid.style.gridTemplateColumns = `repeat(${visibleColumns.length}, minmax(180px, 1fr))`;

  const lastColIdx = visibleColumns.length - 1;

  visibleColumns.forEach((c, i) => {
    const h = document.createElement("div");
    h.className = "col-header";
    h.textContent = COLUMN_LABELS[c];
    h.style.gridColumn = i + 1;
    h.style.gridRow = 1;
    if (i === lastColIdx) h.style.borderRight = "none";
    grid.appendChild(h);
  });

  paragraphGaps.forEach(({ row }) => {
    const gap = document.createElement("div");
    gap.className = "paragraph-gap";
    gap.style.gridColumn = `1 / span ${visibleColumns.length}`;
    gap.style.gridRow = row;
    grid.appendChild(gap);
  });

  chapterBreaks.forEach(({ row, chapter }) => {
    const div = document.createElement("div");
    div.className = "chapter-divider";
    div.style.gridColumn = `1 / span ${visibleColumns.length}`;
    div.style.gridRow = row;
    div.textContent = `${data.reference.book_name} ${chapter}`;
    grid.appendChild(div);
  });

  dividers.forEach(({ row, section }) => {
    const div = document.createElement("div");
    div.className = "structure-divider";
    div.style.gridColumn = `1 / span ${visibleColumns.length}`;
    div.style.gridRow = row;
    div.style.setProperty("--divider-color", categoryColor(section.opener && section.opener.category));
    div.textContent = section.opener ? `${section.opener.marker} — ${section.opener.category}` : "New section";
    grid.appendChild(div);
  });

  visibleColumns.forEach((c, colIdx) => {
    (data.translations[c] || []).forEach((v) => {
      const cell = document.createElement("div");
      cell.className = "verse-cell";
      if (v.poetry) cell.classList.add("poetry");
      // the row-separating rule sits only on the last verse of a paragraph, so
      // a paragraph reads as one block rather than a stack of boxed rows
      if (lastInParagraph.has(v.id)) cell.classList.add("paragraph-end");
      cell.dataset.col = c;
      cell.dataset.verse = v.id;
      cell.style.gridColumn = colIdx + 1;
      cell.style.gridRow = rowByVerse[v.id];
      if (colIdx === lastColIdx) cell.style.borderRight = "none";

      const badge = document.createElement("span");
      badge.className = "verse-badge";
      badge.textContent = v.number;
      badge.tabIndex = 0;
      badge.setAttribute("role", "button");
      badge.setAttribute("aria-label", c + " " + v.id + " actions");
      cell.classList.toggle("selected", selected === v.id);
      cell.appendChild(badge);

      const textSpan = document.createElement("span");
      textSpan.className = "verse-text";
      textSpan.dataset.original = v.text;
      cell.appendChild(textSpan);
      if (c === "ESV") {
        renderEsvCellText(textSpan);
      } else {
        // no analysis overlays on the other columns, but they carry their own
        // poetry line breaks, so a psalm reads as verse in every column
        textSpan.innerHTML = sliceWithBreaks(v.text, 0, v.text.length, v.breaks);
      }

      const notes = data.footnotes.filter((f) => f.translation === c && f.verse === v.id);
      notes.forEach((note, idx) => {
        const marker = document.createElement("sup");
        marker.className = "note-marker";
        marker.tabIndex = 0;
        marker.setAttribute("role", "button");
        marker.setAttribute("aria-label", "Footnote");
        marker.textContent = "†";
        marker.addEventListener("click", (e) => {
          e.stopPropagation();
          showTooltip(marker, `<strong>${escapeHtml(c)} note</strong><br>${escapeHtml(note.text)}`);
        });
        cell.appendChild(marker);
      });

      cell.addEventListener("click", e => {
        if (e.target.closest(".ot-quote") || !getSelection().isCollapsed) return;
        verseActions(badge, v, c);
      });
      grid.appendChild(cell);
    });
  });
  if (mode === "Read" || narrow.matches) {
    // Flow in verse order, retaining chapter, paragraph and section dividers.
    const rows = [...grid.children].sort((a,b) => Number(a.style.gridRow) - Number(b.style.gridRow));
    for (const row of rows) {
      if (row.matches(".col-header")) row.remove();
      else grid.append(row);
    }
  }
}

// Marks el as the only ".selected" match for selector within the document —
// used by sidebar rows (discourse markers, cross-references, summary
// sections) that have no other concept of "currently selected" so the row
// you last acted on stays visibly marked while its panel stays open.
function selectOnly(selector, el) {
  document.querySelectorAll(selector).forEach((n) => n.classList.remove("selected"));
  el.classList.add("selected");
}

function revealVerse(cell) {
  if (!cell) return;
  if (narrow.matches && toolsOpen) {
    toolsOpen = false;
    updateControls();
  }
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  cell.scrollIntoView({ behavior: reduced ? "instant" : "smooth", block: "center" });
}

function selectVerse(id) {
  document.querySelectorAll(".verse-cell.selected").forEach((el) => el.classList.remove("selected"));
  document.querySelectorAll(`.verse-cell[data-verse="${id}"]`).forEach((el) => el.classList.add("selected"));
  renderCrossrefs(id);
  selected = id;
}

function referenceList(container, id) {
  container.replaceChildren();
  const entries = currentData.cross_references[id] || [];
  if (!entries.length) container.textContent = "No references for " + id;
  for (const entry of entries) {
    const main = entry.headline_ref || entry.refs[0];
    for (const ref of new Set([main, ...entry.refs])) {
      if (!ref) continue;
      const kind = entry.is_quotation && ref === main ? "Quotation" : "Related passage";
      const btn = document.createElement("button");
      btn.className = "crossref-item";
      btn.textContent = ref + " · " + kind;
      if (ref === main && entry.preview) {
        const excerpt = document.createElement("div");
        excerpt.className = "cr-preview";
        excerpt.textContent = entry.preview + " — BSB";
        btn.append(excerpt);
      }
      btn.onclick = () => {
        if (!dialog.open) showActions(btn, ref, []);
        preview(ref, kind);
      };
      container.append(btn);
    }
  }
}

function renderCrossrefs(id) {
  referenceList(els.crossrefList, id);
}

function renderTerms(data) {
  els.termsChart.innerHTML = "";
  setPanelCount("terms-count", data.terms ? data.terms.length : 0);
  if (!data.terms || data.terms.length === 0) {
    els.termsChart.innerHTML = '<p class="muted">No repeated terms found in this passage.</p>';
    return;
  }
  const maxCount = Math.max(...data.terms.map((t) => t.count));
  data.terms.forEach((term) => {
    const row = document.createElement("div");
    row.className = "term-row";

    const label = document.createElement("div");
    label.className = "term-label";
    label.innerHTML = `<span class="term-name">${escapeHtml(term.term)}</span><span class="term-count">${term.count}×</span>`;
    row.appendChild(label);

    const track = document.createElement("div");
    track.className = "term-bar-track";
    const fill = document.createElement("div");
    fill.className = "term-bar-fill";
    fill.style.width = `${Math.max(6, (term.count / maxCount) * 100)}%`;
    track.appendChild(fill);
    row.appendChild(track);

    const verses = document.createElement("div");
    verses.className = "term-verses";
    verses.textContent = formatVerseList(term.verses);
    row.appendChild(verses);

    row.addEventListener("click", () => {
      setActiveHighlight(row, new RegExp(`\\b(${escapeRegExp(term.term)})\\b`, "gi"), term.verses);
    });

    els.termsChart.appendChild(row);
  });
}

function renderSentiment(data) {
  const container = els.sentimentContent;
  container.innerHTML = "";
  const s = data.sentiment;
  if (!s) {
    container.innerHTML = '<p class="muted">Sentiment analysis unavailable — run <code>make setup</code> to install the NLTK VADER lexicon.</p>';
    setPanelCount("sentiment-count", 0);
    return;
  }
  setPanelCount("sentiment-count", (s.positive_words || []).length + (s.negative_words || []).length);

  const compound = s.overall.compound;
  const posPct = Math.max(0, compound) * 100;
  const negPct = Math.max(0, -compound) * 100;
  const sign = compound > 0 ? "+" : "";

  const gauge = document.createElement("div");
  gauge.className = "gauge";
  gauge.innerHTML = `
    <div class="gauge-track">
      <div class="gauge-half neg"><div class="gauge-fill negative" style="width:${negPct}%"></div></div>
      <div class="gauge-center-tick"></div>
      <div class="gauge-half pos"><div class="gauge-fill positive" style="width:${posPct}%"></div></div>
    </div>
    <div class="gauge-label"><strong>${escapeHtml(s.overall.label)}</strong><span class="g-score">(${sign}${compound.toFixed(2)})</span></div>
  `;
  container.appendChild(gauge);

  const toggleRow = document.createElement("label");
  toggleRow.className = "toggle-row";
  const toggleInput = document.createElement("input");
  toggleInput.type = "checkbox";
  toggleInput.checked = sentimentToggleOn;
  toggleInput.addEventListener("change", () => {
    sentimentToggleOn = toggleInput.checked;
    // one wash at a time — see buildBaseRanges
    if (sentimentToggleOn && agencyToggleOn) {
      agencyToggleOn = false;
      agencyByVerse = {};
      renderAgency(currentData);
    }
    sentimentByVerse = sentimentToggleOn ? buildSentimentByVerse(currentData.translations.ESV) : {};
    clearTermHighlight(); // re-renders every ESV cell from buildBaseRanges, which now reflects the new toggle state
  });
  toggleRow.appendChild(toggleInput);
  toggleRow.append("Highlight tone throughout passage");
  container.appendChild(toggleRow);

  renderSentimentWordList(container, "Positive language", s.positive_words, "positive");
  renderSentimentWordList(container, "Negative language", s.negative_words, "negative");
}

function renderSentimentWordList(container, label, words, polarity) {
  if (!words || words.length === 0) return;

  const heading = document.createElement("div");
  heading.className = `sentiment-column-label ${polarity}`;
  heading.textContent = label;
  container.appendChild(heading);

  const maxScore = Math.max(...words.map((w) => Math.abs(w.score)));

  words.forEach((entry) => {
    const row = document.createElement("div");
    row.className = `term-row ${polarity}`;

    const sign = entry.score > 0 ? "+" : "";
    const labelDiv = document.createElement("div");
    labelDiv.className = "term-label";
    labelDiv.innerHTML = `<span class="term-name">${escapeHtml(entry.word)}</span><span class="term-count">${sign}${entry.score.toFixed(1)}</span>`;
    row.appendChild(labelDiv);

    const track = document.createElement("div");
    track.className = "term-bar-track";
    const fill = document.createElement("div");
    fill.className = "term-bar-fill";
    fill.style.width = `${Math.max(6, (Math.abs(entry.score) / maxScore) * 100)}%`;
    track.appendChild(fill);
    row.appendChild(track);

    const verses = document.createElement("div");
    verses.className = "term-verses";
    verses.textContent = formatVerseList(entry.verses);
    row.appendChild(verses);

    row.addEventListener("click", () => {
      setActiveHighlight(row, new RegExp(`\\b(${escapeRegExp(entry.word)})\\b`, "gi"), entry.verses);
    });

    container.appendChild(row);
  });
}

function renderSections() {
  if (sections.length <= 1) {
    const note = document.createElement("p");
    note.className = "muted";
    note.textContent = "No structural breaks detected in this passage.";
    els.discourseList.appendChild(note);
    return;
  }
  const heading = document.createElement("div");
  heading.className = "discourse-category";
  heading.textContent = "Sections";
  els.discourseList.appendChild(heading);

  sections.forEach((section) => {
    const label = formatRange(section.start, section.end);
    const swatch = `<span class="minimap-swatch" style="background:${categoryColor(section.opener && section.opener.category)}"></span>`;
    const btn = document.createElement("button");
    btn.className = "discourse-item";
    btn.innerHTML = section.opener
      ? `<span class="d-marker">${swatch}${escapeHtml(section.opener.marker.toLowerCase())} <span class="muted">(${escapeHtml(section.opener.category)})</span></span><span class="d-verse">${label}</span>`
      : `<span class="d-marker">${swatch}Opening</span><span class="d-verse">${label}</span>`;
    btn.addEventListener("click", () => {
      selectOnly(".discourse-item", btn);
      selectVerse(section.start);
      const cell = document.querySelector(`.verse-cell[data-col="ESV"][data-verse="${section.start}"]`);
      revealVerse(cell);
    });
    els.discourseList.appendChild(btn);
  });
}

function renderDiscourseMarkers(data) {
  els.discourseList.innerHTML = "";
  const hits = data.discourse_markers || [];
  if (hits.length === 0) {
    els.discourseList.innerHTML = '<p class="muted">No discourse markers found in this passage.</p>';
    setPanelCount("discourse-count", 0);
    renderMinimap();
    return;
  }

  const toggleRow = document.createElement("label");
  toggleRow.className = "toggle-row";
  const toggleInput = document.createElement("input");
  toggleInput.type = "checkbox";
  toggleInput.checked = structureToggleOn;
  toggleInput.addEventListener("change", () => {
    structureToggleOn = toggleInput.checked;
    renderGrid(currentData);
    renderDiscourseMarkers(currentData);
  });
  toggleRow.appendChild(toggleInput);
  toggleRow.append("Show passage structure");
  els.discourseList.appendChild(toggleRow);

  if (structureToggleOn) renderSections();

  // group case-insensitively by (category, word) — "But" (v.4) and "but"
  // (v.6) are the same marker and should list once with both verses, not
  // as two separate rows
  const groups = new Map(); // `${category} ${lowercased word}` -> {category, marker, verses: Set}
  hits.forEach((h) => {
    const key = `${h.category} ${h.marker.toLowerCase()}`;
    if (!groups.has(key)) {
      groups.set(key, { category: h.category, marker: h.marker.toLowerCase(), verses: new Set() });
    }
    groups.get(key).verses.add(h.verse);
  });
  setPanelCount("discourse-count", groups.size);

  const byCategory = {};
  groups.forEach((g) => {
    (byCategory[g.category] ||= []).push(g);
  });

  Object.keys(byCategory).forEach((category) => {
    const heading = document.createElement("div");
    heading.className = "discourse-category";
    heading.textContent = category;
    els.discourseList.appendChild(heading);

    byCategory[category].forEach((group) => {
      const verses = inReadingOrder(group.verses);
      const btn = document.createElement("button");
      btn.className = "discourse-item";
      btn.innerHTML = `<span class="d-marker">${escapeHtml(group.marker)}</span><span class="d-verse">${formatVerseList(verses)}</span>`;
      btn.addEventListener("click", () => {
        selectOnly(".discourse-item", btn);
        selectVerse(verses[0]);
        const cell = document.querySelector(`.verse-cell[data-col="ESV"][data-verse="${verses[0]}"]`);
        revealVerse(cell);
      });
      els.discourseList.appendChild(btn);
    });
  });

  renderMinimap();
}

// Proportional, colour-coded overview bar above the reading grid — shows
// the whole passage's shape at a glance (which sections it breaks into,
// by category colour) without reading every divider. Hover a segment for
// detail (native title tooltip, kept deliberately plain rather than the
// custom tooltip component so it doesn't need its own dismiss wiring);
// click to jump, same as the Sections list and the in-grid dividers.
// One proportional segment shared by both minimap rows: verse range on
// top, a coloured bar, a label underneath. `range` is {start, end, color,
// softColor, title, label}; clicking jumps to `range.start` same as the
// Sections list and the in-grid dividers.
function buildMinimapSegment(range) {
  // proportional by how many verses the range actually covers, measured as a
  // distance in the passage's reading order — subtracting verse numbers would
  // be meaningless across a chapter boundary
  const span = versePosition[range.end] - versePosition[range.start] + 1;
  const segment = document.createElement("div");
  segment.className = "minimap-segment";
  segment.style.flexGrow = span; // proportional by verse count, not pixels
  segment.style.setProperty("--minimap-color", range.color);
  segment.style.setProperty("--minimap-bg", range.softColor);
  segment.title = range.title;
  segment.addEventListener("click", () => {
    selectVerse(range.start);
    const cell = document.querySelector(`.verse-cell[data-col="ESV"][data-verse="${range.start}"]`);
    revealVerse(cell);
  });

  const rangeEl = document.createElement("div");
  rangeEl.className = "minimap-range";
  rangeEl.textContent = formatRange(range.start, range.end);
  segment.appendChild(rangeEl);

  const bar = document.createElement("div");
  bar.className = "minimap-bar";
  segment.appendChild(bar);

  const label = document.createElement("div");
  label.className = "minimap-marker";
  label.textContent = range.label;
  segment.appendChild(label);

  return segment;
}

function renderMinimap() {
  const el = els.structureMinimap;
  el.innerHTML = "";
  const hasHeadings = sectionHeadings.length > 0;
  const hasSections = sections.length > 1;
  if (!structureToggleOn || (!hasHeadings && !hasSections)) {
    el.classList.add("hidden");
    return;
  }
  el.classList.remove("hidden");

  if (hasHeadings) {
    const rowLabel = document.createElement("div");
    rowLabel.className = "minimap-row-label";
    rowLabel.textContent = "Section headings (NIV)";
    el.appendChild(rowLabel);

    const track = document.createElement("div");
    track.className = "minimap-track";
    sectionHeadings.forEach((heading) => {
      const rangeLabel = formatRange(heading.start, heading.end);
      track.appendChild(buildMinimapSegment({
        start: heading.start,
        end: heading.end,
        color: "var(--accent)",
        softColor: "var(--accent-soft)",
        title: `${rangeLabel} — ${heading.title}`,
        label: heading.title,
      }));
    });
    el.appendChild(track);
  }

  if (hasSections) {
    const rowLabel = document.createElement("div");
    rowLabel.className = "minimap-row-label";
    rowLabel.textContent = hasHeadings ? "Discourse turns (ESV)" : "Passage structure (ESV)";
    if (hasHeadings) rowLabel.style.marginTop = "0.6rem";
    el.appendChild(rowLabel);

    const track = document.createElement("div");
    track.className = "minimap-track";
    const categoriesSeen = new Map(); // category -> color, in first-seen order (for the legend)

    sections.forEach((section) => {
      const category = section.opener && section.opener.category;
      const color = categoryColor(category);
      const rangeLabel = formatRange(section.start, section.end);
      track.appendChild(buildMinimapSegment({
        start: section.start,
        end: section.end,
        color,
        softColor: categorySoftColor(category),
        title: section.opener
          ? `${rangeLabel} — ${section.opener.marker} (${section.opener.category})`
          : `${rangeLabel} — opening`,
        label: section.opener ? section.opener.marker : "Opening",
      }));
      if (section.opener && !categoriesSeen.has(section.opener.category)) {
        categoriesSeen.set(section.opener.category, color);
      }
    });
    el.appendChild(track);

    const legend = document.createElement("div");
    legend.className = "minimap-legend";
    categoriesSeen.forEach((color, category) => {
      const item = document.createElement("span");
      item.className = "minimap-legend-item";
      item.innerHTML = `<span class="minimap-swatch" style="background:${color}"></span>${escapeHtml(category)}`;
      legend.appendChild(item);
    });
    el.appendChild(legend);
  }
}

function clearTermHighlight() {
  document.querySelectorAll('.verse-cell[data-col="ESV"] .verse-text').forEach((el) => {
    renderEsvCellText(el);
  });
}

// Highlights every match of `regex` in the given ESV verses (on top of any
// discourse-marker highlighting already there) and scrolls to the first one.
// Shared by Top Terms and Key Terms (glossary) clicks.
function applyHighlightRegex(regex, verseIdList) {
  verseIdList.forEach((id) => {
    const el = document.querySelector(`.verse-cell[data-col="ESV"][data-verse="${id}"] .verse-text`);
    if (!el) return;
    const text = el.dataset.original;
    const baseRanges = buildBaseRanges(id);
    let m;
    regex.lastIndex = 0;
    const termRanges = [];
    while ((m = regex.exec(text))) {
      termRanges.push({ start: m.index, end: m.index + m[0].length, kind: "term" });
      if (m.index === regex.lastIndex) regex.lastIndex++;
    }
    // a deliberate click-to-highlight should win over the passive tone wash
    // wherever they'd overlap, same carve-out pattern buildBaseRanges uses
    const isSentiment = (r) => r.kind === "sentiment-positive" || r.kind === "sentiment-negative";
    const other = baseRanges.filter((r) => !isSentiment(r));
    const sentiment = subtractRanges(baseRanges.filter(isSentiment), termRanges);
    const ranges = [...other, ...sentiment, ...termRanges].sort((a, b) => a.start - b.start);
    el.innerHTML = rangesToHtml(text, ranges, esvBreaks[id]);
  });
  const firstCell = document.querySelector(`.verse-cell[data-col="ESV"][data-verse="${verseIdList[0]}"]`);
  revealVerse(firstCell);
}

// Toggles `rowEl` as the single active highlight row across both the Top
// Terms and Key Terms panels, so only one set of yellow marks is ever shown
// at once (on top of the always-on discourse-marker highlighting).
function setActiveHighlight(rowEl, regex, verseIdList) {
  const wasActive = rowEl.classList.contains("active");
  document.querySelectorAll(".term-row.active, .glossary-entry.active, .agency-lemma.active, .summary-theme.active, .summary-reference.active").forEach((r) => r.classList.remove("active"));
  clearTermHighlight();
  if (!wasActive) {
    rowEl.classList.add("active");
    applyHighlightRegex(regex, verseIdList);
  }
}

// --- Summary panel ----------------------------------------------------------
// The one panel that isn't computed locally: it's written by Claude from the
// metadata every other panel already shows. With no ANTHROPIC_API_KEY set, the
// server answers Run by writing data/summary_requests/<KEY>.json and a Claude
// Code session fills it in with /summarise — so after pressing Run we poll for
// the answer to land rather than blocking on a response.

const SUMMARY_POLL_MS = 3000;
const SUMMARY_POLL_GIVE_UP_MS = 10 * 60 * 1000;

function stopSummaryPolling() {
  if (summaryPollTimer) {
    clearInterval(summaryPollTimer);
    summaryPollTimer = null;
  }
}

function setSummaryCount(text) {
  els.summaryCount.textContent = text;
}

async function fetchSummaryStatus(ref) {
  const resp = await fetch(`/api/summary?ref=${encodeURIComponent(ref)}`);
  return resp.json();
}

function renderSummary(data) {
  stopSummaryPolling();
  const ref = data.reference.display;
  els.summaryContent.innerHTML = '<p class="muted">Checking…</p>';
  setSummaryCount("");

  fetchSummaryStatus(ref)
    .then((result) => applySummaryStatus(ref, result))
    .catch(() => {
      els.summaryContent.innerHTML = '<p class="muted">Could not reach the summary service.</p>';
    });
}

function applySummaryStatus(ref, result) {
  if (ref !== currentRef) return; // a different passage loaded while we were waiting
  if (result.status === "ready") {
    stopSummaryPolling();
    renderSummaryContent(result.summary);
  } else if (result.status === "pending") {
    renderSummaryPending(ref, result.request_file);
  } else {
    renderSummaryRunPrompt(ref);
  }
}

function renderSummaryRunPrompt(ref) {
  setSummaryCount("not run");
  els.summaryContent.innerHTML = "";

  const btn = document.createElement("button");
  btn.className = "summary-run";
  btn.textContent = "Run summary";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    btn.textContent = "Requesting…";
    try {
      const resp = await fetch(`/api/summary?ref=${encodeURIComponent(ref)}`, { method: "POST" });
      const result = await resp.json();
      if (!resp.ok) throw new Error(result.error || "Could not request a summary");
      applySummaryStatus(ref, result);
    } catch (err) {
      els.summaryContent.innerHTML = `<p class="muted">${escapeHtml(err.message)}</p>`;
    }
  });
  els.summaryContent.appendChild(btn);

  const note = document.createElement("p");
  note.className = "summary-note";
  note.innerHTML =
    'Costs nothing until you press it. Without an <code>ANTHROPIC_API_KEY</code> this writes a request ' +
    'to disk for you to answer with <code>/summarise</code> in Claude Code.';
  els.summaryContent.appendChild(note);
}

function renderSummaryPending(ref, requestFile) {
  setSummaryCount("waiting");
  const fileNote = requestFile
    ? `<p class="summary-note">Request written to <code>${escapeHtml(requestFile)}</code>.</p>`
    : "";
  els.summaryContent.innerHTML =
    '<p class="summary-waiting">Waiting for Claude…</p>' +
    fileNote +
    '<p class="summary-note">Run <code>/summarise</code> in Claude Code. This panel fills itself in — no need to reload.</p>';

  if (summaryPollTimer) return;
  const startedAt = Date.now();
  summaryPollTimer = setInterval(async () => {
    if (ref !== currentRef) {
      stopSummaryPolling();
      return;
    }
    if (Date.now() - startedAt > SUMMARY_POLL_GIVE_UP_MS) {
      stopSummaryPolling();
      setSummaryCount("waiting");
      els.summaryContent.innerHTML =
        '<p class="summary-note">Still waiting. Run <code>/summarise</code> in Claude Code, then search this passage again.</p>';
      return;
    }
    try {
      const result = await fetchSummaryStatus(ref);
      if (result.status === "ready") applySummaryStatus(ref, result);
    } catch {
      // a failed poll is not worth surfacing — the next one is 3s away
    }
  }, SUMMARY_POLL_MS);
}

function summaryBlock(title) {
  const block = document.createElement("div");
  block.className = "summary-block";
  const heading = document.createElement("div");
  heading.className = "discourse-category";
  heading.textContent = title;
  block.appendChild(heading);
  return block;
}

function jumpToVerse(id) {
  selectVerse(id);
  const cell = document.querySelector(`.verse-cell[data-col="ESV"][data-verse="${id}"]`);
  revealVerse(cell);
}

function renderSummaryContent(summary) {
  stopSummaryPolling();
  setSummaryCount("ready");
  els.summaryContent.innerHTML = "";

  // Purpose first: these are the point of the panel, so they shouldn't be
  // three scrolls down past the section list.
  if ((summary.purpose || []).length) {
    const block = summaryBlock("Why this was written");
    summary.purpose.forEach((entry) => {
      // summaries written before purpose statements carried their verses are
      // plain strings; they still render, just without the citation
      const statement = typeof entry === "string" ? entry : entry.statement;
      const verses = (typeof entry === "string" ? [] : entry.verses || []).map(toVerseId);

      const p = document.createElement("p");
      p.className = "summary-purpose";
      p.textContent = statement;

      // These are the most interpretive lines in the panel, so they carry the
      // verses they rest on and each one jumps to its verse — the claim is
      // checkable against the text rather than taken on trust.
      if (verses.length) {
        const refs = document.createElement("span");
        refs.className = "summary-purpose-refs";
        refs.append(verses.length === 1 ? "v. " : "vv. ");
        verses.forEach((id, i) => {
          if (i > 0) refs.append(", ");
          const btn = document.createElement("button");
          btn.className = "summary-purpose-ref";
          btn.textContent = verseLabel(id);
          btn.title = `Go to ${id}`;
          btn.addEventListener("click", () => jumpToVerse(id));
          refs.appendChild(btn);
        });
        p.appendChild(refs);
      }
      block.appendChild(p);
    });
    els.summaryContent.appendChild(block);
  }

  if ((summary.sections || []).length) {
    const block = summaryBlock("Sections");
    summary.sections.forEach((s) => {
      const start = toVerseId(s.start);
      const end = toVerseId(s.end);
      const btn = document.createElement("button");
      btn.className = "summary-section";
      btn.innerHTML =
        `<span class="s-head"><span class="s-title">${escapeHtml(s.title)}</span><span class="d-verse">${formatRange(start, end)}</span></span>` +
        `<span class="s-line">${escapeHtml(s.line || "")}</span>`;
      btn.addEventListener("click", () => {
        selectOnly(".summary-section", btn);
        jumpToVerse(start);
      });
      block.appendChild(btn);
    });
    els.summaryContent.appendChild(block);
  }

  if ((summary.themes || []).length) {
    const block = summaryBlock("Recurring themes");
    summary.themes.forEach((t) => {
      const verses = (t.verses || []).length ? formatVerseList(t.verses.map(toVerseId)) : "";
      const entry = document.createElement("div");
      entry.className = "summary-theme";
      entry.innerHTML =
        `<div class="s-head"><span class="s-title">${escapeHtml(t.theme)}</span><span class="d-verse">${verses}</span></div>` +
        `<div class="s-line">${escapeHtml(t.note || "")}</div>`;
      // same click-to-highlight contract as the glossary entries, driven by
      // the theme's triggers rather than a curated term's
      const triggers = (t.triggers || []).filter(Boolean);
      if (triggers.length) {
        entry.classList.add("clickable");
        entry.addEventListener("click", () => {
          const pattern = triggers.map(escapeRegExp).join("|");
          setActiveHighlight(entry, new RegExp(`\\b(${pattern})\\b`, "gi"), (t.verses || []).map(toVerseId));
        });
      }
      block.appendChild(entry);
    });
    els.summaryContent.appendChild(block);
  }

  if ((summary.references || []).length) {
    const block = summaryBlock("Scripture it reaches for");
    summary.references.forEach((r) => {
      // same badge as the Cross References panel, so a quotation reads as the
      // same kind of thing in both places
      const badge = r.kind === "quotation"
        ? '<span class="cr-quote-badge">Quotation</span>'
        : '<span class="cr-quote-badge cr-badge-parallel">Parallel</span>';
      const verses = (r.verses || []).length ? `at ${formatVerseList(r.verses.map(toVerseId))}` : "";
      const entry = document.createElement("div");
      entry.className = "summary-reference";
      entry.innerHTML =
        `<div class="s-head"><span class="s-title">${escapeHtml(r.ref)}${badge}</span><span class="d-verse">${verses}</span></div>` +
        `<div class="s-line">${escapeHtml(r.why || "")}</div>`;
      if ((r.verses || []).length) {
        entry.classList.add("clickable");
        entry.addEventListener("click", () => jumpToVerse(toVerseId(r.verses[0])));
      }
      block.appendChild(entry);
    });
    els.summaryContent.appendChild(block);
  }

  const footer = document.createElement("p");
  footer.className = "summary-note summary-footer";
  footer.textContent = "Written by Claude from the analysis on this page — interpretation, not data.";
  els.summaryContent.appendChild(footer);
}

// --- Cross-reference map ----------------------------------------------------
// The Cross References panel answers "what does this verse connect to", one
// verse at a time. It cannot answer "what does this passage draw on" — that
// Ephesians 1 reaches for Colossians 21 times, or that Romans 9-11 leans on
// Isaiah 20 times with most of its direct quotations among them. This is that
// view: one strip per cited book, positioned across the passage, so weight and
// placement read at once.

function xrefMapIsOpen() {
  return els.xrefMap.classList.contains("open");
}

function openXrefMap() {
  renderXrefMap();
  els.xrefMap.classList.add("open");
  els.xrefMap.setAttribute("aria-hidden", "false");
  els.xrefMapClose.focus();
}

function closeXrefMap() {
  els.xrefMap.classList.remove("open");
  els.xrefMap.setAttribute("aria-hidden", "true");
}

const TIER_LABEL = { quotation: "Quotes", primary: "See", parallel: "", weak: "" };
const WEAK_TIER = "weak";
// Links per verse before the rest fold away. Hebrews 1:2 carries ten on its
// own and Ephesians 1 carries 138 across the chapter; shown all at once the
// drawer becomes the same wall it replaced. Links arrive strongest-first, so
// what survives the cut is what the apparatus itself rates highest.
const LINKS_PER_VERSE = 4;
let xrefShowWeak = false;

function buildXrefLink(link) {
  const row = document.createElement("div");
  row.className = "xconn-link";
  row.dataset.tier = link.tier;

  const head = document.createElement("button");
  head.className = "xconn-ref";
  const badge = TIER_LABEL[link.tier]
    ? `<span class="xconn-badge">${escapeHtml(TIER_LABEL[link.tier])}</span>` : "";
  head.innerHTML = `${badge}<span class="xconn-ref-name">${escapeHtml(link.ref)}</span>`;
  head.title = link.title;
  head.addEventListener("click", () => {
    selectOnly(".xconn-ref", head);
    showActions(head, link.ref, []);
    preview(link.ref, head.title || TIER_LABEL[link.tier] || "Parallel");
  });
  row.appendChild(head);

  if (link.text) {
    const quote = document.createElement("p");
    quote.className = "xconn-text";
    quote.textContent = `\u201c${link.text}\u201d`;
    row.appendChild(quote);
  }
  return row;
}

function renderXrefMap() {
  const entries = (currentData && currentData.connections) || [];
  els.xrefMapTitle.textContent = currentData ? currentData.reference.display : "";
  els.xrefMapBody.innerHTML = "";

  if (entries.length === 0) {
    els.xrefMapSummary.textContent = "";
    els.xrefMapBody.innerHTML = '<p class="muted">No cross-references in this passage.</p>';
    return;
  }

  const esv = {};
  (currentData.translations.ESV || []).forEach((v) => { esv[v.id] = v.text; });
  const all = entries.flatMap((e) => e.links);
  const quotations = all.filter((l) => l.tier === "quotation").length;
  const primary = all.filter((l) => l.tier === "primary").length;
  const weak = all.filter((l) => l.tier === WEAK_TIER);

  els.xrefMapSummary.textContent =
    `${all.length} references across ${entries.length} verses` +
    (quotations ? ` · ${quotations} quoted directly` : "") +
    (primary ? ` · ${primary} marked "see"` : "");

  // reading order, because that is how the argument is built
  inReadingOrder(entries.map((e) => e.verse)).forEach((verseId) => {
    const entry = entries.find((e) => e.verse === verseId);
    const visible = entry.links.filter((l) => xrefShowWeak || l.tier !== WEAK_TIER);
    // a verse whose every link is weak would otherwise render as a bare heading
    if (visible.length === 0) return;

    const block = document.createElement("section");
    block.className = "xconn-verse";

    const head = document.createElement("button");
    head.className = "xconn-verse-head";
    head.innerHTML =
      `<span class="xconn-verse-num">${escapeHtml(verseLabel(verseId))}</span>` +
      `<span class="xconn-verse-text">${escapeHtml(esv[verseId] || "")}</span>`;
    head.title = "Go to this verse";
    head.addEventListener("click", () => {
      selectOnly(".xconn-verse-head", head);
      jumpToVerse(verseId);
    });
    block.appendChild(head);

    visible.slice(0, LINKS_PER_VERSE).forEach((link) => block.appendChild(buildXrefLink(link)));

    const rest = visible.slice(LINKS_PER_VERSE);
    if (rest.length) {
      const more = document.createElement("div");
      more.className = "xconn-more hidden";
      rest.forEach((link) => more.appendChild(buildXrefLink(link)));
      const moreToggle = document.createElement("button");
      moreToggle.className = "xconn-more-toggle";
      moreToggle.textContent = `${rest.length} more`;
      moreToggle.addEventListener("click", () => {
        const hidden = more.classList.toggle("hidden");
        moreToggle.textContent = hidden ? `${rest.length} more` : "fewer";
      });
      block.appendChild(more);
      block.appendChild(moreToggle);
    }
    els.xrefMapBody.appendChild(block);
  });

  if (weak.length) {
    const toggle = document.createElement("button");
    toggle.className = "xconn-weak-toggle";
    toggle.textContent = xrefShowWeak
      ? "Hide weaker links"
      : `Show ${weak.length} weaker link${weak.length === 1 ? "" : "s"}`;
    toggle.addEventListener("click", async () => {
      // their text is not fetched with the passage — previewing every reference
      // would mean 177 chapter fetches for Romans 9-11 — so it is filled in on
      // first reveal and cached onto the link objects
      if (!xrefShowWeak && weak.some((l) => !l.text)) {
        const refs = [...new Set(weak.filter((l) => !l.text).map((l) => l.ref))];
        try {
          const resp = await fetch(`/api/preview?refs=${encodeURIComponent(refs.join(";"))}`);
          const texts = await resp.json();
          weak.forEach((l) => { if (texts[l.ref]) l.text = texts[l.ref]; });
        } catch {
          // the reference is still listed and still clickable without its text
        }
      }
      xrefShowWeak = !xrefShowWeak;
      renderXrefMap();
    });
    els.xrefMapBody.appendChild(toggle);
  }

  const note = document.createElement("p");
  note.className = "xconn-note";
  note.textContent =
    "Crossway's own apparatus, in its own order of strength: quoted, \u201csee\u201d, " +
    "plain, then bracketed. Quoted text is the Berean Standard Bible.";
  els.xrefMapBody.appendChild(note);
}

els.xrefMapOpen.addEventListener("click", openXrefMap);
els.xrefMapClose.addEventListener("click", closeXrefMap);
document.addEventListener("keydown", (e) => {
  if (dialog.open) return;
  if (e.key === "Escape") {
    if (!els.tooltip.classList.contains("hidden")) hideTooltip();
    else if (xrefMapIsOpen()) closeXrefMap();
    else if (narrow.matches) { toolsOpen = false; updateControls(); }
  }
  if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.target.matches("input,select,textarea")) {
    e.preventDefault();
    els.input.focus();
  }
  if (["Enter"," "].includes(e.key) && e.target.matches('[role="button"]')) {
    e.preventDefault();
    e.target.click();
  }
});

// --- Who Acts ---------------------------------------------------------------
// The subject of each verb, grouped. Deliberately does not resolve third-person
// pronouns: a bare "he" is its own row rather than being guessed at or folded
// in with unrelated subjects — see agency.py for why the obvious heuristic was
// rejected. In Ephesians 1 that row carries nine verbs (chose, predestined,
// lavished) while "we" gets be/have/obtain, which is the whole observation.

const AGENCY_ORDER = ["God", "third-person", "author", "we", "readers", "other"];

function renderAgency(data) {
  const container = els.agencyContent;
  container.innerHTML = "";
  const a = data.agency;
  if (!a) {
    setPanelCount("agency-count", 0);
    container.innerHTML =
      '<p class="muted">Verb analysis unavailable — run <code>make setup</code> to install the spaCy English model.</p>';
    return;
  }
  setPanelCount("agency-count", a.verbs.length);

  const toggleRow = document.createElement("label");
  toggleRow.className = "toggle-row";
  const toggleInput = document.createElement("input");
  toggleInput.type = "checkbox";
  toggleInput.checked = agencyToggleOn;
  toggleInput.addEventListener("change", () => {
    agencyToggleOn = toggleInput.checked;
    // one wash at a time, or the page is unreadable
    if (agencyToggleOn && sentimentToggleOn) {
      sentimentToggleOn = false;
      sentimentByVerse = {};
      renderSentiment(currentData);
    }
    agencyByVerse = agencyToggleOn ? buildAgencyByVerse(currentData) : {};
    clearTermHighlight(); // re-renders every ESV cell through buildBaseRanges
  });
  toggleRow.appendChild(toggleInput);
  toggleRow.append("Highlight verbs and their subjects");
  container.appendChild(toggleRow);

  const imperatives = a.verbs.filter((v) => v.mood === "imperative").length;
  const passives = a.verbs.filter((v) => v.voice === "passive").length;
  const stats = document.createElement("p");
  stats.className = "agency-stats";
  stats.innerHTML =
    `<strong>${a.verbs.length}</strong> verbs · <strong>${imperatives}</strong> imperative · ` +
    `<strong>${passives}</strong> passive`;
  container.appendChild(stats);

  // group by the label the server assigned, ordered by weight within class
  const groups = new Map();
  a.verbs.forEach((v) => {
    if (!groups.has(v.label)) groups.set(v.label, { label: v.label, participant: v.participant, verbs: [] });
    groups.get(v.label).verbs.push(v);
  });
  const ordered = [...groups.values()].sort((x, y) => {
    const rank = AGENCY_ORDER.indexOf(x.participant) - AGENCY_ORDER.indexOf(y.participant);
    return rank !== 0 ? rank : y.verbs.length - x.verbs.length;
  });

  ordered.slice(0, 10).forEach((group) => {
    const row = document.createElement("div");
    row.className = "agency-group";
    row.dataset.participant = group.participant;

    const lemmas = [...new Set(group.verbs.map((v) => v.lemma))].sort();
    const head = document.createElement("div");
    head.className = "agency-group-head";
    head.innerHTML =
      `<span class="agency-who">${escapeHtml(group.label)}</span>` +
      `<span class="agency-n">${group.verbs.length}</span>`;
    row.appendChild(head);

    const list = document.createElement("div");
    list.className = "agency-lemmas";
    lemmas.forEach((lemma) => {
      const verses = group.verbs.filter((v) => v.lemma === lemma).map((v) => v.verse);
      const chip = document.createElement("button");
      chip.className = "agency-lemma";
      chip.textContent = lemma;
      chip.title = `${formatVerseList(inReadingOrder(verses))} — click to highlight`;
      chip.addEventListener("click", () => {
        const surfaces = [...new Set(group.verbs.filter((v) => v.lemma === lemma).map((v) => v.surface))];
        const pattern = surfaces.map(escapeRegExp).join("|");
        setActiveHighlight(chip, new RegExp(`\\b(${pattern})\\b`, "gi"), inReadingOrder(verses));
      });
      list.appendChild(chip);
    });
    row.appendChild(list);
    container.appendChild(row);
  });

  const note = document.createElement("p");
  note.className = "agency-note";
  note.textContent =
    "Parsed from the ESV, so this is the English translation's grammar, not the Greek. " +
    "A bare \u201che\u201d or \u201cthey\u201d is listed as written rather than resolved to who it means.";
  container.appendChild(note);
}

function renderGlossary(data) {
  els.glossaryList.innerHTML = "";
  setPanelCount("glossary-count", data.glossary ? data.glossary.length : 0);
  if (!data.glossary || data.glossary.length === 0) {
    els.glossaryList.innerHTML = '<p class="muted">No curated key terms matched this passage.</p>';
    return;
  }
  data.glossary.forEach((g) => {
    const entry = document.createElement("div");
    entry.className = "glossary-entry";
    entry.innerHTML = `<div class="g-term">${escapeHtml(g.term)} <span class="g-lang">(${escapeHtml(g.language)}: ${escapeHtml(g.transliteration)})</span></div><div class="g-gloss">${escapeHtml(g.gloss)}</div><div class="g-verses">${formatVerseList(g.verses)}</div>`;

    entry.addEventListener("click", () => {
      const pattern = g.triggers.map(escapeRegExp).join("|");
      setActiveHighlight(entry, new RegExp(`\\b(${pattern})\\b`, "gi"), g.verses);
    });

    els.glossaryList.appendChild(entry);
  });
}

els.form.addEventListener("submit", (e) => {
  e.preventDefault();
  const ref = els.input.value.trim();
  if (ref) loadPassage(ref);
});

initThemeToggle();

document.querySelectorAll(".example").forEach((btn) => {
  btn.addEventListener("click", () => {
    els.input.value = btn.dataset.ref;
    loadPassage(btn.dataset.ref);
  });
});

window.addEventListener("load", () => {
  if (location.hash) {
    const ref = decodeURIComponent(location.hash.slice(1));
    els.input.value = ref;
    loadPassage(ref);
  } else {
    showState("empty");
  }
});

window.addEventListener("popstate", () => {
  if (location.hash) loadPassage(decodeURIComponent(location.hash.slice(1)), { restoring: true });
  else {
    ++requestNumber;
    currentData = null;
    currentRef = "";
    dialog.close();
    showState("empty");
  }
});

const narrow = matchMedia("(max-width: 900px)");
const modeButtons = [...document.querySelectorAll("#modes button")];
const toolsButton = document.querySelector("#tools-toggle");
let mode = localStorage.getItem("readerMode") || "Read";
if (!modeButtons.some(b => b.textContent === mode)) mode = "Read";
let preferred = localStorage.getItem("readingCode") || "ESV";
let toolsOpen = !narrow.matches;
let selected = null;

function readingCode() {
  return COLUMNS.includes(preferred) && currentData.translations[preferred]?.length ? preferred : "ESV";
}

function updateControls() {
  els.view.dataset.mode = mode;
  modeButtons.forEach(b => b.setAttribute("aria-pressed", b.textContent === mode));
  toolsButton.hidden = mode !== "Study";
  toolsButton.textContent = toolsOpen ? "Hide tools" : "Study tools";
  toolsButton.setAttribute("aria-expanded", toolsOpen);
  document.querySelector(".sidebar").classList.toggle("hidden", mode !== "Study" || !toolsOpen);
}

function redraw() {
  if (!currentData) return;
  const top = document.querySelector("#reader-controls").getBoundingClientRect().bottom;
  const anchor = [...els.grid.querySelectorAll(".verse-cell")].find(c => c.getBoundingClientRect().bottom > top && c.getBoundingClientRect().top < innerHeight);
  const offset = anchor?.getBoundingClientRect().top;
  renderTranslationPicker();
  renderGrid(currentData);
  els.grid.parentElement.scrollLeft = 0;
  const next = anchor && els.grid.querySelector('[data-verse="' + anchor.dataset.verse + '"]');
  if (next && scrollY > 0) window.scrollBy(0, next.getBoundingClientRect().top - offset);
  pinHeaders();
}

modeButtons.forEach(button => button.onclick = () => {
  mode = button.textContent;
  localStorage.setItem("readerMode", mode);
  redraw();
});
toolsButton.onclick = () => {
  toolsOpen = !toolsOpen;
  updateControls();
};
narrow.onchange = () => { toolsOpen = !narrow.matches; redraw(); };

// The horizontal scroll container prevents native sticky positioning.
function pinHeaders() {
  const headers = els.grid.querySelectorAll(".col-header");
  if (!headers.length) return;
  const bottom = document.querySelector("#reader-controls").getBoundingClientRect().bottom;
  const dy = Math.max(0, Math.min(els.grid.offsetHeight - headers[0].offsetHeight, bottom - els.grid.getBoundingClientRect().top));
  headers.forEach(h => h.style.transform = 'translateY(' + dy + 'px)');
}
window.addEventListener("scroll", pinHeaders, { passive: true });
new ResizeObserver(([entry]) => {
  document.documentElement.style.setProperty("--bar", entry.target.offsetHeight + "px");
  pinHeaders();
}).observe(document.querySelector(".topbar"));

const dialog = document.querySelector("#verse-dialog");
const bodyPanel = document.querySelector("#action-body");
const feedback = document.querySelector("#feedback");
const dismiss = document.querySelector("#dismiss");
dismiss.onclick = () => dialog.close();
dialog.onclick = e => {
  if (e.target !== dialog) return;
  const box = dialog.getBoundingClientRect();
  if (e.clientX < box.left || e.clientX > box.right || e.clientY < box.top || e.clientY > box.bottom) dialog.close();
};

function addAction(label, handler) {
  const button = document.createElement("button");
  button.textContent = label;
  button.onclick = handler;
  document.querySelector("#actions").append(button);
}

function showActions(origin, title, actions) {
  hideTooltip();
  origin.focus({ preventScroll: true });
  document.querySelector("#action-title").textContent = title;
  document.querySelector("#actions").replaceChildren();
  bodyPanel.replaceChildren();
  feedback.textContent = "";
  actions.forEach(args => addAction(...args));
  dialog.showModal();
}

async function copyValue(value) {
  try {
    await navigator.clipboard.writeText(value);
    feedback.textContent = "Copied";
  } catch {
    feedback.textContent = "Copy manually — " + value;
  }
}

function verseActions(origin, verse, code) {
  selectVerse(verse.id);
  const ref = currentData.reference.book_name + " " + verse.id;
  const url = new URL(location.href);
  url.hash = encodeURIComponent(ref);
  showActions(origin, ref + " · " + code, [
    ["Copy", () => copyValue(verse.text + " — " + ref + " (" + code + ")")],
    ["Compare", () => {
      bodyPanel.replaceChildren();
      for (const name of COLUMNS) {
        const match = currentData.translations[name]?.find(v => v.id === verse.id);
        const paragraph = document.createElement("p");
        paragraph.textContent = name + " · " + (match?.text || "Unavailable");
        bodyPanel.append(paragraph);
      }
    }],
    ["References", () => referenceList(bodyPanel, verse.id)],
    ["Share", () => copyValue(url.href)]
  ]);
}

async function preview(ref, kind) {
  const heading = document.createElement("h4");
  heading.textContent = ref + " · " + kind;
  const excerpt = document.createElement("p");
  excerpt.setAttribute("role", "status");
  excerpt.textContent = "Loading preview…";
  const open = document.createElement("button");
  open.textContent = "Open passage";
  open.onclick = () => {
    closeXrefMap();
    loadPassage(ref, { context: true });
  };
  bodyPanel.replaceChildren(heading, excerpt, open);
  dialog.scrollTop = 0;
  open.focus({ preventScroll: true });
  try {
    const response = await fetch("/api/preview?refs=" + encodeURIComponent(ref));
    if (!response.ok) throw new Error();
    const text = (await response.json())[ref];
    excerpt.textContent = text ? text + " — BSB" : "Preview unavailable";
  } catch {
    excerpt.textContent = "Could not load preview";
  }
}
