/**
 * OpenFlix: family web app (bound to a Google Sheet) that browses file-listing pages (your NAS, Apache/Nginx,
 * Internet Archive) and plays the videos in the browser. Optional TMDB key adds posters, backdrops and plots.
 *
 * Everything shared lives in this spreadsheet, so every family member sees the same thing:
 *   "Sources" tab : Name | URL        (edit here or in the app)
 *   "Index"   tab : every video and folder found in the sources (rebuilt from the app or nightly)
 * Deploy as web app: Execute as "Me", Who has access "Anyone with Google account" (or your family's accounts).
 */

// Everything listed, even formats browsers can't play (those still open in VLC or after faststart.sh converts them).
const VIDEO_EXT   = ['mp4', 'm4v', 'webm', 'ogv', 'mkv', 'mov', 'avi', 'ts', 'm2ts', 'mts', 'wmv', 'flv', 'mpg', 'mpeg', 'vob', '3gp', 'divx', 'rmvb'];
const SUB_EXT     = ['srt', 'vtt'];
const MAX_SOURCES = 50;
const LIST_CACHE_SECONDS = 600;     // folder listings are reused for 10 minutes
const INFO_CACHE_SECONDS = 21600;   // TMDB lookups are reused for 6 hours (CacheService max)

/** Adds an "OpenFlix" menu to the spreadsheet. */
function onOpen() {
  SpreadsheetApp.getUi().createMenu('OpenFlix')
    .addItem('Update index (skips unchanged folders)', 'updateIndexFromMenu')
    .addItem('Full rescan (reads every folder)', 'fullRescanFromMenu')
    .addSeparator()
    .addItem('Set family code (for the GitHub Pages app)', 'setFamilyCode')
    .addToUi();
}

/* ---------- API for the GitHub Pages version of the app ---------- */

// Only these functions can be called from outside, and only with the family code.
const API_ = {
  boot: () => ({ sources: getSavedDirectories(), tmdbKey: getTmdbKey_() }),
  fetchDirectoryContents: fetchDirectoryContents, getMovieInfo: getMovieInfo, saveSettings: saveSettings,
  getIndex: getIndex, buildIndex: buildIndex, setDailyIndex: setDailyIndex, getCovers: getCovers, saveCovers: saveCovers,
  getSubtitle: getSubtitle, searchArchive: searchArchive
};

/** The Pages app sends { fn, args, code } as plain text (plain text avoids a CORS pre-check). */
function doPost(e) {
  let out;
  try {
    const req = JSON.parse(e.postData.contents);
    const code = PropertiesService.getScriptProperties().getProperty('FAMILY_CODE');
    if (!code) throw new Error('No family code yet. In the spreadsheet: OpenFlix menu → Set family code.');
    if (String(req.code || '') !== code) throw new Error('Wrong family code.');
    const fn = Object.prototype.hasOwnProperty.call(API_, req.fn) ? API_[req.fn] : null;
    if (!fn) throw new Error('Unknown action.');
    out = { ok: true, result: fn.apply(null, Array.isArray(req.args) ? req.args : []) };
  } catch (err) {
    out = { ok: false, error: err.message };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

function setFamilyCode() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Family code', 'Choose a code your family types once in the GitHub Pages app. Use at least 8 characters; ' +
                      'anyone with the code and your web app link can use the app.', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const code = r.getResponseText().trim();
  if (code.length < 8) return ui.alert('Please use at least 8 characters.');
  PropertiesService.getScriptProperties().setProperty('FAMILY_CODE', code);
  ui.alert('Saved. Enter this code on the app\'s Connect screen. Changing it later signs everyone out.');
}

function updateIndexFromMenu() { indexFromMenu_('update'); }
function fullRescanFromMenu() { indexFromMenu_('full'); }
function indexFromMenu_(mode) {
  book_().toast('Scanning sources... this can take a minute or two.', 'OpenFlix', 10);
  const r = buildIndex(mode);
  book_().toast(r.error ? r.error : 'Index updated: ' + r.meta.videos + ' videos in ' + r.meta.folders + ' folders' +
    (r.meta.skipped ? ' (' + r.meta.skipped + ' unchanged, skipped)' : '') +
    (r.meta.partial ? '. Stopped at the 5-minute limit: run Update again to continue.' : '.'), 'OpenFlix', 15);
}

function doGet(e) {
  // Self-check for the GitHub Pages app: open <web app link>?api=ping in a browser.
  if (e && e.parameter && e.parameter.api === 'ping') {
    const out = { ok: true, app: 'OpenFlix', api: 1, familyCodeSet: !!PropertiesService.getScriptProperties().getProperty('FAMILY_CODE') };
    return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
  }
  const t = HtmlService.createTemplateFromFile('Index');
  // JSON-encoded and "<"-escaped so names can't break out of the <script> tag.
  t.initialSources = JSON.stringify(getSavedDirectories()).replace(/</g, '\\u003c');
  t.initialTmdbKey = JSON.stringify(getTmdbKey_()).replace(/</g, '\\u003c');
  return t.evaluate()
    .setTitle('OpenFlix')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/* ---------- Settings ---------- */

const SOURCES_TAB = 'Sources', SOURCES_HEADERS = ['Name', 'URL'];

// Works from the web app, the sheet and the nightly trigger, because the script is bound to the spreadsheet.
function book_() { return SpreadsheetApp.getActiveSpreadsheet(); }

/** Returns the tab, creating it with a bold, frozen header row if it's missing. */
function tab_(name, headers) {
  const ss = book_();
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

/** A leading ' keeps text like "=IMPORTXML(...)" (from a name or a remote file name) from running as a formula. */
function txt_(v) { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; }

function getSavedDirectories() {
  const sh = tab_(SOURCES_TAB, SOURCES_HEADERS);
  if (sh.getLastRow() < 2) migrateOldSources_(sh);
  const n = sh.getLastRow();
  if (n < 2) return [];
  // Rows typed by hand are accepted too; blank or non-link rows are skipped.
  return sh.getRange(2, 1, n - 1, 2).getDisplayValues()
    .map(r => ({ name: String(r[0]).trim() || String(r[1]).trim(), url: String(r[1]).trim() }))
    .filter(s => /^https?:\/\/\S+$/i.test(s.url))
    .map(s => ({ name: s.name.slice(0, 100), url: s.url.endsWith('/') ? s.url : s.url + '/' }))
    .slice(0, MAX_SOURCES);
}

/** One-time move of links saved by the older version (per-person storage) into the shared tab. */
function migrateOldSources_(sh) {
  try {
    const old = JSON.parse(PropertiesService.getUserProperties().getProperty('OPEN_DIRECTORIES') || '[]');
    const rows = old.filter(s => s && /^https?:\/\//i.test(s.url)).map(s => [s.name || s.url, s.url]);
    if (rows.length) sh.getRange(2, 1, rows.length, 2).setValues(rows);
  } catch (e) {}
}

function getTmdbKey_() {
  // Shared by the whole family (script-wide), with a one-time pickup of a key saved by the older version.
  const sp = PropertiesService.getScriptProperties();
  let key = sp.getProperty('TMDB_KEY');
  if (key == null) {
    key = PropertiesService.getUserProperties().getProperty('TMDB_KEY') || '';
    if (key) sp.setProperty('TMDB_KEY', key);
  }
  return key || '';
}

/** Called by the page: saves sources and the TMDB key (blank key = remove it). */
function saveSettings(list, tmdbKey) {
  if (!Array.isArray(list)) throw new Error('Bad source list.');
  const clean = list.slice(0, MAX_SOURCES)
    .map(s => [String(s && s.name || '').trim().slice(0, 100), String(s && s.url || '').trim()])
    // A leading ' keeps names like "=1+1" as plain text instead of a formula.
    .filter(r => r[0] && /^https?:\/\/\S+$/i.test(r[1])).map(r => [txt_(r[0]), r[1]]);
  const key = String(tmdbKey || '').trim();
  if (key && !/^[A-Za-z0-9._-]{20,500}$/.test(key)) throw new Error('That TMDB key does not look right.');

  const lock = LockService.getScriptLock();   // two family members saving at once can't mix rows
  lock.waitLock(20000);
  try {
    const sh = tab_(SOURCES_TAB, SOURCES_HEADERS);
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).clearContent();
    if (clean.length) sh.getRange(2, 1, clean.length, 2).setValues(clean);
    const sp = PropertiesService.getScriptProperties();
    if (key) sp.setProperty('TMDB_KEY', key); else sp.setProperty('TMDB_KEY', '');
  } finally {
    lock.releaseLock();
  }
  return { success: true, sources: getSavedDirectories() };
}

/* ---------- Directory listing ---------- */

function fetchDirectoryContents(targetUrl, forceRefresh) {
  targetUrl = String(targetUrl || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) return { error: 'Only http(s) links are supported.' };

  const cache = CacheService.getScriptCache();
  const cacheKey = 'dir_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, targetUrl));
  if (!forceRefresh) {
    const hit = cache.get(cacheKey);
    if (hit) return JSON.parse(hit);
  }

  try {
    const res = UrlFetchApp.fetch(targetUrl, {
      muteHttpExceptions: true,
      followRedirects: true,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' }
    });
    const code = res.getResponseCode();
    if (code >= 400) return { error: 'Server returned HTTP ' + code + '. It may block Google\'s servers or need a login.' };
    const out = { success: true, currentUrl: targetUrl, items: parseOpenDirectoryHtml(res.getContentText(), targetUrl) };
    try { cache.put(cacheKey, JSON.stringify(out), LIST_CACHE_SECONDS); } catch (e) {}   // >100 KB listings just aren't cached
    return out;
  } catch (err) {
    return { error: 'Could not reach the server (' + err.message + '). A NAS on your home network is not reachable from Google.' };
  }
}

function decodeEntities_(s) {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

function safeDecode_(s) {
  try { return decodeURIComponent(s); } catch (e) { return s; }
}

function parseOpenDirectoryHtml(html, baseUrl) {
  const items = [], subs = [];
  const seen = {};
  const linkRegex = /<a\s+(?:[^>]*?\s+)?href=(["'])(.*?)\1[^>]*>([\s\S]*?)<\/a>/gi;
  let m;

  let prevEnd = 0;
  while ((m = linkRegex.exec(html)) !== null) {
    const before = html.slice(prevEnd, m.index);   // IIS puts "<dir>" before the link
    prevEnd = linkRegex.lastIndex;
    // Apache/Nginx/Archive print the date right after the link: "15-Nov-2026 10:00" or "2026-11-15 10:00".
    const after = html.substr(linkRegex.lastIndex, 300).split(/<a\s/i)[0].replace(/<[^>]+>/g, ' ');
    const modified = (after.match(/\d{1,2}-[A-Za-z]{3}-\d{4} \d{1,2}:\d{2}(:\d{2})?|\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(:\d{2})?/) || [''])[0];
    const href = decodeEntities_(m[2].trim());
    const text = decodeEntities_(m[3].replace(/<[^>]+>/g, '')).trim();
    if (!href || /^[?#]/.test(href) || href === '../' || href === '/' || /^(mailto|javascript):/i.test(href) ||
        /parent directory/i.test(text)) continue;

    // A "#" inside a file name ("Episode #2.mkv") is part of the name here, not a page anchor.
    const fixed = href.replace(/#/g, '%23');
    let url = resolveAbsoluteUrl(baseUrl, fixed);
    if (seen[url] || url.length <= baseUrl.length && baseUrl.indexOf(url) === 0) continue;   // dupes and links back up

    // Name from the href: Nginx cuts long link text to "...name..>".
    const path = fixed.split('?')[0];
    const name = safeDecode_(path.replace(/\/$/, '').split('/').pop()) || text;
    const ext = (name.match(/\.([a-z0-9]{2,4})$/i) || [, ''])[1].toLowerCase();
    // Folders normally end in "/", but some servers leave it off: then trust "Name/" link text, IIS "<dir>",
    // or a "-" size column, as long as the link points inside this folder.
    const isFolder = path.endsWith('/') || (!/\.[a-z0-9]{2,5}$/i.test(name) && url.indexOf(baseUrl) === 0 &&
      (/\/$/.test(text) || /&lt;dir&gt;|<dir>/i.test(before.slice(-120)) || /\d{1,2}:\d{2}(:\d{2})?\s+-(\s|$)/.test(after)));
    if (isFolder && !url.endsWith('/')) url += '/';
    if (seen[url]) continue;
    seen[url] = true;

    if (isFolder) {
      const info = parseName_(name + '/');   // "Inception (2010)" folders get a year, so TMDB can find them
      items.push({ type: 'folder', rawName: name, cleanTitle: name, title: info.title, year: info.year, resolution: '', url: url, ext: 'dir', modified: modified });
    } else if (VIDEO_EXT.indexOf(ext) >= 0) {
      const info = parseName_(name);
      items.push({ type: 'video', rawName: name, cleanTitle: info.year ? info.title + ' (' + info.year + ')' : info.title,
                   title: info.title, year: info.year, resolution: info.resolution, url: url, ext: ext.toUpperCase() });
    } else if (SUB_EXT.indexOf(ext) >= 0) {
      subs.push({ base: name.replace(/\.[^.]+$/, ''), url: url });
    }
  }
  attachSubtitles_(items.filter(i => i.type === 'video'), subs);
  preferPlayableCopies_(items);

  return items.sort((a, b) => a.type !== b.type ? (a.type === 'folder' ? -1 : 1)
                                                : a.cleanTitle.localeCompare(b.cleanTitle, undefined, { numeric: true }));
}

const LANGS_ = { en: 'English', eng: 'English', ar: 'Arabic', ara: 'Arabic', hi: 'Hindi', hin: 'Hindi', te: 'Telugu', tel: 'Telugu',
  ta: 'Tamil', tam: 'Tamil', ml: 'Malayalam', mal: 'Malayalam', kn: 'Kannada', kan: 'Kannada', ur: 'Urdu', urd: 'Urdu',
  fr: 'French', fre: 'French', fra: 'French', es: 'Spanish', spa: 'Spanish', de: 'German', ger: 'German', deu: 'German' };
const CODES_ = { English: 'en', Arabic: 'ar', Hindi: 'hi', Telugu: 'te', Tamil: 'ta', Malayalam: 'ml', Kannada: 'kn', Urdu: 'ur', French: 'fr', Spanish: 'es', German: 'de' };

/** "en.forced" -> { label: 'English (forced)', lang: 'en' } */
function subLabel_(tag) {
  const parts = String(tag || '').split(/[._\s-]+/).filter(Boolean);
  let lang = '', extra = [];
  parts.forEach(p => { const L = LANGS_[p.toLowerCase()] || Object.keys(CODES_).find(n => n.toLowerCase() === p.toLowerCase()); if (L && !lang) lang = L; else extra.push(p); });
  const label = (lang || extra.join(' ') || 'Subtitles') + (lang && extra.length ? ' (' + extra.join(' ') + ')' : '');
  return { label: label, lang: CODES_[lang] || '' };
}

/**
 * Matches subtitle files to videos in the same folder: "Movie.srt", "Movie.en.srt", "Movie.English.forced.vtt" go with "Movie.mkv"
 * (and with "Movie.faststart.mp4"). A folder with a single video gets every subtitle file in it.
 */
function attachSubtitles_(videos, subs) {
  videos.forEach(v => {
    const vb = v.rawName.replace(/\.[^.]+$/, '').replace(/\.faststart$/i, '').toLowerCase();
    v.subs = subs.filter(s => { const b = s.base.toLowerCase(); return b === vb || b.indexOf(vb + '.') === 0; })
      .map(s => Object.assign(subLabel_(s.base.slice(vb.length + 1)), { url: s.url }));
  });
  if (videos.length === 1 && !videos[0].subs.length && subs.length) videos[0].subs = subs.map(s => Object.assign(subLabel_(s.base), { url: s.url }));
}

/** Called by the player: the raw subtitle file (base64), fetched here so the browser isn't blocked by the server's CORS rules. */
function getSubtitle(url) {
  url = String(url || '').trim();
  // Only .srt / .vtt links, so this can't be used to fetch arbitrary pages.
  if (!/^https?:\/\/\S+\.(srt|vtt)$/i.test(url.split(/[?#]/)[0])) throw new Error('Not a subtitle link.');
  const cache = CacheService.getScriptCache();
  const key = 'sub_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, url));
  const hit = cache.get(key);
  if (hit) return hit;
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: UA_ });
  if (res.getResponseCode() >= 400) throw new Error('Subtitle server returned HTTP ' + res.getResponseCode() + '.');
  const bytes = res.getBlob().getBytes();
  if (bytes.length > 3000000) throw new Error('Subtitle file is too big.');
  const b64 = Utilities.base64Encode(bytes);
  try { cache.put(key, b64, INFO_CACHE_SECONDS); } catch (e) {}   // >100 KB files just aren't cached
  return b64;
}

/**
 * When faststart.sh has made a browser-friendly copy ("Movie.mp4" or "Movie.faststart.mp4") next to the original
 * ("Movie.mkv", or a slow "Movie.mp4"), show only the copy and keep the original's link for "Open with…".
 */
function preferPlayableCopies_(items) {
  const base = i => i.rawName.replace(/\.[^.]+$/, '').replace(/\.faststart$/i, '').toLowerCase();
  const vids = items.filter(i => i.type === 'video');
  vids.forEach(v => {
    // the copy for v: a ".faststart.mp4" with the same name, or "<name>.mp4" when v isn't an MP4
    const copy = vids.find(c => c !== v && base(c) === base(v) &&
      (/\.faststart\.mp4$/i.test(c.rawName) || (c.ext === 'MP4' && v.ext !== 'MP4' && !/\.faststart\.mp4$/i.test(v.rawName))));
    if (copy && !/\.faststart\.mp4$/i.test(v.rawName)) { copy.original = v.url; copy.originalExt = v.ext; v.hidden = true; }
  });
  for (let i = items.length - 1; i >= 0; i--) if (items[i].hidden) items.splice(i, 1);
}

function resolveAbsoluteUrl(base, relative) {
  if (/^https?:\/\//i.test(relative)) return relative;
  if (relative.startsWith('//')) return base.split(':')[0] + ':' + relative;
  if (relative.startsWith('/')) return (base.match(/^https?:\/\/[^\/]+/i) || [base])[0] + relative;
  return base.substring(0, base.lastIndexOf('/') + 1) + relative;
}

/** "The.Kid.1921.1080p.BluRay.x264.mkv" -> { title: 'The Kid', year: '1921', resolution: '1080P' } */
function parseName_(filename) {
  let name = /\/$/.test(filename) ? filename.slice(0, -1) : filename.replace(/\.[a-z0-9]{2,4}$/i, '');
  const year = (name.match(/[.\s(\[_](19\d\d|20\d\d)(?=[.\s)\]_]|$)/) || [, ''])[1];
  const res = (name.match(/(2160p|1080p|720p|480p|4k|uhd)/i) || [, ''])[1].toUpperCase().replace('UHD', '4K').replace('2160P', '4K');
  const tagIdx = name.search(/[.\s(\[_](2160p|1080p|720p|480p|4k|uhd|bluray|blu-ray|web-dl|webrip|brrip|dvdrip|hdtv|x264|x265|hevc|h264|h265|aac|ac3|dts|512kb)(?=[.\s)\]_-]|$)/i);
  if (tagIdx > 0) name = name.substring(0, tagIdx);
  name = name.replace(/[._\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (year) name = name.replace(new RegExp('\\s*\\(?' + year + '\\)?$'), '');
  return { title: name.replace(/(^|\s)\w/g, l => l.toUpperCase()), year: year, resolution: res };
}

/* ---------- TMDB posters / plots (optional) ---------- */

/**
 * Called by the page with [{title, year}] (max 40). Returns { "title|year": {poster, backdrop, overview, rating, year} }.
 * Titles TMDB doesn't know come back as null.
 */
function getMovieInfo(list) {
  const key = getTmdbKey_();
  if (!key || !Array.isArray(list)) return {};
  const cache = CacheService.getScriptCache();
  const out = {}, todo = [];

  list.slice(0, 40).forEach(x => {
    const title = String(x && x.title || '').trim(), year = String(x && x.year || '').trim();
    if (!title) return;
    const k = title + '|' + year;
    const hit = cache.get('tmdb_' + Utilities.base64EncodeWebSafe(k).slice(0, 200));
    if (hit) out[k] = JSON.parse(hit); else todo.push({ k: k, title: title, year: year });
  });
  if (!todo.length) return out;

  const bearer = key.indexOf('.') > 0;   // v4 read token (JWT) vs v3 api key
  const reqs = todo.map(t => ({
    url: 'https://api.themoviedb.org/3/search/movie?query=' + encodeURIComponent(t.title) +
         (t.year ? '&year=' + t.year : '') + (bearer ? '' : '&api_key=' + encodeURIComponent(key)),
    headers: bearer ? { Authorization: 'Bearer ' + key } : {},
    muteHttpExceptions: true
  }));

  UrlFetchApp.fetchAll(reqs).forEach((res, i) => {
    let info = null;
    if (res.getResponseCode() === 200) {
      const r = (JSON.parse(res.getContentText()).results || [])[0];
      if (r) info = {
        poster:   r.poster_path   ? 'https://image.tmdb.org/t/p/w342' + r.poster_path : '',
        backdrop: r.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + r.backdrop_path : '',
        overview: r.overview || '',
        rating:   r.vote_average ? Math.round(r.vote_average * 10) / 10 : '',
        year:     (r.release_date || '').slice(0, 4)
      };
    }
    out[todo[i].k] = info;
    try { cache.put('tmdb_' + Utilities.base64EncodeWebSafe(todo[i].k).slice(0, 200), JSON.stringify(info), INFO_CACHE_SECONDS); } catch (e) {}
  });
  return out;
}

/* ---------- Index sheet: every file and folder of every source, for instant search ---------- */

const INDEX_TAB = 'Index';
const INDEX_HEADERS = ['Source', 'Type', 'Title', 'Year', 'Quality', 'Format', 'Folder', 'File name', 'URL', 'Subtitles', 'Modified'];
const MAX_INDEX_FOLDERS = 10000, MAX_INDEX_DEPTH = 8, INDEX_TIME_MS = 5 * 60 * 1000;   // Apps Script stops runs at 6 min
const UA_ = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };

function indexSheet_() { return tab_(INDEX_TAB, INDEX_HEADERS); }

/** Fetches folder pages 20 at a time; one dead link only costs itself, not the whole batch. */
function fetchFolders_(urls) {
  const reqs = urls.map(u => ({ url: u, muteHttpExceptions: true, followRedirects: true, headers: UA_ }));
  try { return UrlFetchApp.fetchAll(reqs).map(r => r.getResponseCode() < 400 ? r.getContentText() : null); }
  catch (e) { return reqs.map(r => { try { const x = UrlFetchApp.fetch(r.url, r); return x.getResponseCode() < 400 ? x.getContentText() : null; } catch (e2) { return null; } }); }
}

/** The current Index tab, grouped so a rebuild can reuse it: self[url] = a folder's own row, kids[url] = rows directly inside it. */
function previousIndex_() {
  const sh = indexSheet_(), n = sh.getLastRow(), self = {}, kids = {};
  if (n > 1) sh.getRange(2, 1, n - 1, INDEX_HEADERS.length).getDisplayValues().forEach(r => {
    const u = r[8]; if (!u) return;
    if (r[1] === 'Folder') self[u] = r;
    const parent = u.replace(/[^\/]+\/?$/, '');   // ".../Movie (2010)/movie.mkv" -> ".../Movie (2010)/"
    (kids[parent] = kids[parent] || []).push(r);
  });
  return { self: self, kids: kids };
}

/**
 * Called from the page, the sheet menu and the nightly trigger (which passes an event object, so it runs as "update").
 * "update": a folder with no subfolders whose "Last modified" time is unchanged since last time is skipped and its rows reused.
 *           Adding, deleting or renaming a file changes that time, so new files still show up.
 * "full":   reads every folder again.
 */
function buildIndex(mode) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return { error: 'An index build is already running. Try again in a minute.' };
  try {
    const start = Date.now(), rows = [];
    const prev = mode === 'full' ? { self: {}, kids: {} } : previousIndex_();
    let folders = 0, failed = 0, skipped = 0, partial = false;

    // Reuse a finished folder: not a source's top folder, has no subfolders, and its date in the parent listing is unchanged.
    const reuse = (f, srcName) => {
      const old = prev.self[f.url], kids = prev.kids[f.url];
      if (!f.depth || !f.modified || !old || old[10] !== f.modified || !kids || kids.some(r => r[1] === 'Folder')) return false;
      kids.forEach(r => { const c = r.slice(0, INDEX_HEADERS.length); c[0] = srcName; c[6] = f.path || '/'; rows.push(c); });
      skipped++;
      return true;
    };

    const notReached = [];   // folders left when time ran out
    getSavedDirectories().forEach(src => {
      const todo = [{ url: src.url, path: '', depth: 0 }], seen = {};
      while (todo.length) {
        if (Date.now() - start > INDEX_TIME_MS || folders >= MAX_INDEX_FOLDERS) {
          partial = true;
          todo.forEach(f => { if (!seen[f.url]) notReached.push(f.url); });
          return;
        }
        const batch = todo.splice(0, 20).filter(f => !seen[f.url] && (seen[f.url] = true) && !reuse(f, src.name));
        if (!batch.length) continue;
        fetchFolders_(batch.map(f => f.url)).forEach((html, i) => {
          folders++;
          if (html == null) { failed++; return; }
          const f = batch[i];
          parseOpenDirectoryHtml(html, f.url).forEach(it => {
            if (it.type === 'folder') {
              if (it.ext === 'archive') return;
              rows.push([src.name, 'Folder', it.title, it.year, '', '', f.path || '/', it.rawName, it.url, '', it.modified || '']);
              if (f.depth < MAX_INDEX_DEPTH) todo.push({ url: it.url, path: (f.path ? f.path + ' / ' : '') + it.cleanTitle, depth: f.depth + 1, modified: it.modified });
            } else {
              rows.push([src.name, 'Video', it.title, it.year, it.resolution, it.ext, f.path || '/', it.rawName, it.url,
                         it.subs.length ? JSON.stringify(it.subs) : '', '']);
            }
          });
        });
      }
    });

    if (notReached.length) {
      const have = {};
      rows.forEach(r => { have[r[8]] = 1; });
      Object.keys(prev.kids).forEach(parent => {
        if (notReached.some(u => parent.indexOf(u) === 0)) prev.kids[parent].forEach(r => { if (!have[r[8]]) { have[r[8]] = 1; rows.push(r.slice(0, INDEX_HEADERS.length)); } });
      });
    }

    const sh = indexSheet_();
    const old = sh.getFilter(); if (old) old.remove();
    sh.clearContents();
    sh.getRange(1, 1, 1, INDEX_HEADERS.length).setValues([INDEX_HEADERS]).setFontWeight('bold');
    // Plain text, so "1917" or "007" stay as typed instead of turning into numbers.
    if (rows.length) sh.getRange(2, 1, rows.length, INDEX_HEADERS.length).setNumberFormat('@').setValues(rows.map(r => r.map(txt_)));
    sh.setFrozenRows(1);
    sh.getRange(1, 1, rows.length + 1, INDEX_HEADERS.length).createFilter();

    const meta = { at: Date.now(), folders: folders + skipped, read: folders, skipped: skipped, failed: failed,
                   videos: rows.filter(r => r[1] === 'Video').length, partial: partial, mode: mode === 'full' ? 'full' : 'update' };
    PropertiesService.getScriptProperties().setProperty('INDEX_META', JSON.stringify(meta));
    return { success: true, meta: meta };
  } finally {
    lock.releaseLock();
  }
}

/** Called from the page: the whole index as compact rows (same column order as the sheet). */
function getIndex() {
  const meta = JSON.parse(PropertiesService.getScriptProperties().getProperty('INDEX_META') || 'null');
  const daily = ScriptApp.getProjectTriggers().some(t => t.getHandlerFunction() === 'buildIndex');
  if (!meta) return { empty: true, daily: daily };
  const sh = indexSheet_(), n = sh.getLastRow();
  return {
    meta: meta, daily: daily, sheetUrl: sh.getParent().getUrl() + '#gid=' + sh.getSheetId(),
    rows: n > 1 ? sh.getRange(2, 1, n - 1, INDEX_HEADERS.length).getDisplayValues() : []
  };
}

/** Called from the page: turns the nightly (about 4 am) rebuild on or off. */
function setDailyIndex(on) {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'buildIndex').forEach(t => ScriptApp.deleteTrigger(t));
  if (on) ScriptApp.newTrigger('buildIndex').timeBased().everyDays(1).atHour(4).inTimezone(Session.getScriptTimeZone()).create();
  return { daily: !!on };
}

/* ---------- Covers tab: posters and plots shared by every family member (like Melojinn's shared song info) ---------- */

const COVERS_TAB = 'Covers';
const COVERS_HEADERS = ['Key', 'Title', 'Year', 'Poster', 'Backdrop', 'Plot', 'Rating', 'Found by'];

/** Called by the page at start: { "Title|Year": {poster, backdrop, overview, rating, year} or null (looked up, nothing found) }. */
function getCovers() {
  const sh = tab_(COVERS_TAB, COVERS_HEADERS), n = sh.getLastRow();
  const out = {};
  if (n < 2) return out;
  sh.getRange(2, 1, n - 1, COVERS_HEADERS.length).getDisplayValues().forEach(r => {
    if (!r[0]) return;
    out[r[0]] = (r[3] || r[4] || r[5]) ? { poster: r[3], backdrop: r[4], overview: r[5], rating: r[6], year: r[2] } : null;
  });
  return out;
}

/** Called by the page with new lookups. Existing rows are never overwritten, so a poster you fix by hand in the sheet stays. */
function saveCovers(list) {
  if (!Array.isArray(list) || !list.length) return { saved: 0 };
  const okUrl = u => /^https:\/\/\S+$/i.test(String(u || '')) ? String(u) : '';
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = tab_(COVERS_TAB, COVERS_HEADERS), n = sh.getLastRow();
    const have = {};
    if (n > 1) sh.getRange(2, 1, n - 1, 1).getDisplayValues().forEach(r => { have[r[0]] = 1; });
    const rows = [];
    list.slice(0, 200).forEach(c => {
      const key = String(c && c.key || '').slice(0, 300);
      if (!key || have[key]) return;
      have[key] = 1;
      rows.push([key, String(c.title || '').slice(0, 200), String(c.year || '').slice(0, 4), okUrl(c.poster), okUrl(c.backdrop),
                 String(c.overview || '').slice(0, 2000), String(c.rating || '').slice(0, 10), String(c.by || '').slice(0, 20)].map(txt_));
    });
    if (rows.length) sh.getRange(n + 1, 1, rows.length, COVERS_HEADERS.length).setNumberFormat('@').setValues(rows);
    return { saved: rows.length };
  } finally {
    lock.releaseLock();
  }
}

/* ---------- Internet Archive film search (public-domain feature films) ---------- */

function searchArchive(query) {
  const q = String(query || '').replace(/[^\p{L}\p{N}\s'-]/gu, ' ').trim();
  if (!q) return { error: 'Type a film name to search.' };
  const url = 'https://archive.org/advancedsearch.php?q=' +
    encodeURIComponent('collection:feature_films AND mediatype:movies AND (' + q + ')') +
    '&fl[]=identifier&fl[]=title&fl[]=year&sort[]=downloads+desc&rows=60&output=json';
  try {
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (res.getResponseCode() >= 400) return { error: 'Internet Archive returned HTTP ' + res.getResponseCode() + '.' };
    const docs = (JSON.parse(res.getContentText()).response || {}).docs || [];
    return {
      success: true,
      items: docs.map(d => ({
        type: 'folder', rawName: d.identifier, title: String(d.title || d.identifier), year: d.year ? String(d.year) : '', resolution: '',
        cleanTitle: String(d.title || d.identifier) + (d.year ? ' (' + d.year + ')' : ''),
        url: 'https://archive.org/download/' + encodeURIComponent(d.identifier) + '/',
        ext: 'archive'
      }))
    };
  } catch (err) {
    return { error: 'Search failed (' + err.message + ').' };
  }
}
