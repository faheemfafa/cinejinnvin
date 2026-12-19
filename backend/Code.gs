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
// Source links. The Windows app (which defines __host) also reads network and PC folders as file:// links; Google only reaches the web.
const LINK_RE_ = typeof __host === 'undefined' ? /^https?:\/\/\S+$/i : /^(https?|file):\/\/\S+$/i;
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
  getSubtitle: getSubtitle, searchArchive: searchArchive, searchTitles: searchTitles, setCover: setCover,
  listProfiles: listProfiles, getProfile: getProfile, saveProfile: saveProfile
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
    (r.meta.partial ? '. Stopped at the 5-minute limit: it continues by itself in about a minute.' : '.'), 'OpenFlix', 15);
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
    .filter(s => LINK_RE_.test(s.url))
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
    .filter(r => r[0] && LINK_RE_.test(r[1])).map(r => [txt_(r[0]), r[1]]);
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
  if (!LINK_RE_.test(targetUrl)) return { error: 'Only http(s) links are supported.' };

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
      items.push({ type: 'video', rawName: name, cleanTitle: info.title + (info.year ? ' (' + info.year + ')' : '') + (info.ep ? ' ' + info.ep : ''),
                   title: info.title, year: info.year, resolution: info.resolution, url: url, ext: ext.toUpperCase(),
                   ep: info.ep, langs: info.langs, size: sizeOf_(after) });
    } else if (SUB_EXT.indexOf(ext) >= 0) {
      subs.push({ base: name.replace(/\.[^.]+$/, ''), url: url });
    }
  }
  attachSubtitles_(items.filter(i => i.type === 'video'), subs);
  preferPlayableCopies_(items);
  groupVersions_(items);
  for (let i = items.length - 1; i >= 0; i--) if (items[i].hidden) items.splice(i, 1);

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
}

function resolveAbsoluteUrl(base, relative) {
  if (/^https?:\/\//i.test(relative)) return relative;
  if (relative.startsWith('//')) return base.split(':')[0] + ':' + relative;
  if (relative.startsWith('/')) return (base.match(/^https?:\/\/[^\/]+/i) || [base])[0] + relative;
  return base.substring(0, base.lastIndexOf('/') + 1) + relative;
}

/* Name cleaning, with rules adapted from Argus (github.com/neon16bit/argus, Apache-2.0). */

// Release tags: the title ends before the first one. A tag right at the start ("4K Wildlife.mp4") doesn't count.
const TAG_RE_ = /[.\s(\[_-](2160p|1440p|1080p|720p|576p|480p|360p|4k|uhd|hdr10|hdr|bluray|blu-ray|bdrip|brrip|web-?dl|webrip|hdrip|dvdrip|dvdscr|hdtv|hdcam|camrip|pre-?dvd|x264|x265|hevc|avc|h\.?26[45]|10bit|8bit|aac|ac3|e-?ac3|ddp?5\.1|dts|atmos|esubs?|msubs?|dual[.\s_-]?audio|multi[.\s_-]?audio|proper|repack|extended|unrated|uncut|remastered|amzn|dsnp|hmax|512kb)(?=[.\s)\]_-]|$)/i;
// Season / episode markers, most specific first.
const SE_RE_ = [
  /(?:^|[^a-z0-9])s(\d{1,2})[.\s_-]*(?:episode|ep|e)[.\s_-]*(\d{1,3})(?![a-z0-9])/i,              // S01E02, S1 Ep 2
  /(?:^|[^a-z0-9])season[.\s_-]*(\d{1,2})[.\s_-]*(?:episode|ep\.?|e)[.\s_-]*(\d{1,3})(?![0-9])/i,  // Season 1 Episode 2
  /(?:^|[^a-z0-9])(\d{1,2})x(\d{2,3})(?![0-9])/i,                                                  // 1x02 (not 1280x720)
  /(?:^|[^a-z0-9])ep(?:isode)?[.\s_-]*(\d{1,4})(?![0-9]|[pk](?![a-z]))/i,                          // Episode 5, Ep05
  /(?:^|[^a-z0-9])e(\d{2,4})(?![0-9a-z])/i,                                                        // E05
  /\s-\s*(\d{1,4})(?=[\s.\[(_]|$)/                                                                 // "Show - 01 [1080p]"
];
const LANG_WORDS_ = { tamil: 'Tamil', tam: 'Tamil', telugu: 'Telugu', tel: 'Telugu', malayalam: 'Malayalam', mal: 'Malayalam',
  hindi: 'Hindi', hin: 'Hindi', kannada: 'Kannada', kan: 'Kannada', english: 'English', eng: 'English', arabic: 'Arabic',
  ara: 'Arabic', urdu: 'Urdu', bengali: 'Bengali', marathi: 'Marathi', punjabi: 'Punjabi' };

/**
 * "The.Kid.1921.1080p.BluRay.x264.mkv"            -> { title: 'The Kid', year: '1921', resolution: '1080P', ep: '' }
 * "www.Site.xyz - Drishyam 2 (2022) Malayalam.mkv" -> { title: 'Drishyam 2', year: '2022', langs: ['Malayalam'] }
 * "Show.Name.S01E02.720p.mkv"                      -> { title: 'Show Name', season: 1, episode: 2, ep: 'S01E02' }
 */
function parseName_(filename) {
  let n = /\/$/.test(filename) ? filename.slice(0, -1) : filename.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/\.faststart$/i, '');
  const res = (n.match(/(2160p|1080p|720p|480p|4k|uhd)/i) || [, ''])[1].toUpperCase().replace('UHD', '4K').replace('2160P', '4K');
  // site prefixes and leading [Group] tags: "www.Site.xyz - ", "Site.xyz - ", "[Group] "
  n = n.replace(/^\s*(?:\[[^\]]*\]\s*)+/, '').replace(/^\s*www\.\S+?\.[a-z]{2,5}\s*-?\s*/i, '').replace(/^\s*[a-z0-9-]+\.[a-z]{2,4}\s+-\s+/i, '');

  let season = null, episode = null, end = n.length;
  for (const re of SE_RE_) {
    const m = n.match(re);
    if (!m || /^(19|20)\d\d$/.test(m[m.length - 1])) continue;   // "Movie - 2010" is a year, not episode 2010
    if (m.length > 2) { season = +m[1]; episode = +m[2]; } else episode = +m[1];
    end = m.index;
    break;
  }
  const tag = n.search(TAG_RE_);
  if (tag > 0) end = Math.min(end, tag);
  const br = n.search(/[\[{]/);
  if (br > 0) end = Math.min(end, br);
  // the year is the last one before the tags that isn't the start of the name ("1917 (2019)", "Blade Runner 2049 (2017)")
  let year = '';
  const yre = /(^|[.\s(\[_-])((?:19|20)\d\d)(?=[.\s)\]_-]|$)/g;
  let y, yAt = -1;
  while ((y = yre.exec(n.slice(0, tag > 0 ? tag : n.length))) !== null) {
    if (y.index + y[1].length > 0) { year = y[2]; yAt = y.index; }
  }
  if (yAt >= 0) end = Math.min(end, yAt);

  // "-" separates words only when the name has no other separators ("The-Kid-1921"), so "Spider-Man" survives
  let head = n.slice(0, end);
  head = (/[\s._]/.test(head) ? head : head.replace(/-/g, ' ')).replace(/[._]+/g, ' ').replace(/[(){}\[\]]/g, ' ')
    .replace(/\s+-+\s*|\s*-+\s+|^-+|-+$/g, ' ').replace(/\s+/g, ' ').trim();
  const langs = [];
  const addLang = w => { const L = LANG_WORDS_[w.toLowerCase()]; if (L && langs.indexOf(L) < 0) langs.push(L); return !!L; };
  // trailing language words belong to the release, not the title: "Drishyam 2 Malayalam" -> "Drishyam 2"
  let words = head.split(' ');
  while (words.length > 1 && addLang(words[words.length - 1])) words.pop();
  head = words.join(' ');
  n.slice(end).split(/[^a-z]+/i).forEach(addLang);
  if (/dual[.\s_-]?audio/i.test(n)) langs.push('Dual audio');
  else if (/multi[.\s_-]?audio/i.test(n)) langs.push('Multi audio');

  if (!head) head = n.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim();
  // Title Case only names typed in all lower or all upper case, so "iCarly" and "McQueen" stay as they are
  if (head === head.toLowerCase() || head === head.toUpperCase()) head = head.toLowerCase().replace(/(^|\s)\S/g, l => l.toUpperCase());
  const pad = x => String(x).padStart(2, '0');
  const ep = season != null ? 'S' + pad(season) + 'E' + pad(episode) : episode != null ? 'E' + pad(episode) : '';
  return { title: head, year: year, resolution: res, season: season, episode: episode, ep: ep, langs: langs };
}

/** File size from the text after a link: Apache "15-Nov-2026 10:00  1.4G", Nginx "...10:00  1468006400", or "1.4 GB". */
function sizeOf_(after) {
  const m = after.match(/(?:\d{1,2}-[A-Za-z]{3}-\d{4}|\d{4}-\d{2}-\d{2})[ T]\d{1,2}:\d{2}(?::\d{2})?\s+(\d+(?:\.\d+)?)\s*([KMGT])?i?B?(?=\s|$)/i) ||
            after.match(/(?:^|\s)(\d+(?:\.\d+)?)\s*([KMGT])i?B(?=\s|$)/i);
  return m ? Math.round(+m[1] * Math.pow(1024, ' KMGT'.indexOf((m[2] || ' ').toUpperCase()))) : 0;
}

const BROWSER_OK_ = ['MP4', 'M4V', 'WEBM', 'MOV', 'OGV'];

/**
 * The same movie in several copies ("Movie 1080p.mkv", "Movie 720p.mp4") becomes one card. The copy that plays in browsers and
 * is smallest comes first (smooth playback over picture quality); every copy is listed in .versions so the player can switch.
 */
function groupVersions_(items) {
  const groups = {};
  items.forEach(i => {
    if (i.type !== 'video' || !i.title || i.hidden) return;
    const k = [i.title.toLowerCase(), i.year, i.ep].join('|');
    (groups[k] = groups[k] || []).push(i);
  });
  const q = r => ({ '480P': 1, '720P': 2, '1080P': 3, '4K': 4 }[r] || 2.5);
  Object.keys(groups).forEach(k => {
    const g = groups[k];
    // same quality and format usually means different files (Part 1, Part 2), not copies of one
    if (g.length < 2 || new Set(g.map(v => v.resolution + v.ext)).size < g.length) return;
    const bySize = g.every(v => v.size);
    g.sort((a, b) => (BROWSER_OK_.indexOf(b.ext) >= 0) - (BROWSER_OK_.indexOf(a.ext) >= 0) ||
                     (bySize ? a.size - b.size : q(a.resolution) - q(b.resolution)));
    g[0].versions = g.map(v => ({ url: v.url, ext: v.ext, resolution: v.resolution, size: v.size || 0, subs: v.subs || [],
                                  original: v.original || '', originalExt: v.originalExt || '' }));
    g.slice(1).forEach(v => { v.hidden = true; });
  });
}

/* ---------- Posters / plots: TMDB with your key, otherwise Cinemeta (free, no key; Stremio's IMDb catalogue) ---------- */

const CINEMETA_ = 'https://v3-cinemeta.strem.io';
const norm_ = t => String(t || '').toLowerCase().replace(/&/g, 'and').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const okUrl_ = u => /^https:\/\/\S+$/i.test(String(u || '')) ? String(u) : '';

function tmdbUrl_(key, path) {   // v4 read token (JWT) goes in a header, a v3 api key in the link
  const bearer = key.indexOf('.') > 0;
  return { url: 'https://api.themoviedb.org/3/' + path + (bearer ? '' : '&api_key=' + encodeURIComponent(key)),
           headers: bearer ? { Authorization: 'Bearer ' + key } : {}, muteHttpExceptions: true };
}
function tmdbInfo_(r) {
  return {
    title: r.title || r.name || '',
    poster:   r.poster_path   ? 'https://image.tmdb.org/t/p/w342' + r.poster_path : '',
    backdrop: r.backdrop_path ? 'https://image.tmdb.org/t/p/w1280' + r.backdrop_path : '',
    overview: r.overview || '',
    rating:   r.vote_average ? String(Math.round(r.vote_average * 10) / 10) : '',
    year:     (r.release_date || r.first_air_date || '').slice(0, 4), by: 'TMDB'
  };
}
const cineYear_ = m => (String(m.releaseInfo || m.year || '').match(/(19|20)\d\d/) || [''])[0];

/** Cinemeta search results for one title (movie or series). */
function cinemetaSearchUrl_(title, tv) { return CINEMETA_ + '/catalog/' + (tv ? 'series' : 'movie') + '/top/search=' + encodeURIComponent(title) + '.json'; }
/** Full details (backdrop, plot, IMDb rating) for picked results: [{ id, tv, poster, title, year }] -> [info] in the same order. */
function cinemetaDetails_(picks) {
  return fetchTexts_(picks.map(p => CINEMETA_ + '/meta/' + (p.tv ? 'series' : 'movie') + '/' + p.id + '.json')).map((txt, i) => {
    const p = picks[i];
    let m = {};
    try { m = JSON.parse(txt).meta || {}; } catch (e) {}
    return { title: m.name || p.title, poster: okUrl_(m.poster || p.poster), backdrop: okUrl_(m.background), overview: m.description || '',
             rating: m.imdbRating ? String(m.imdbRating) : '', year: cineYear_(m) || p.year, by: 'Cinemeta' };
  });
}

/**
 * Called by the page with [{title, year, tv}] (max 40). Returns { "title|year": {poster, backdrop, overview, rating, year, by} }.
 * Titles nobody knows come back as null (the page then tries iTunes for movies).
 */
function getMovieInfo(list) {
  if (!Array.isArray(list)) return {};
  const key = getTmdbKey_(), cache = CacheService.getScriptCache(), out = {};
  const ck = t => 'info2_' + (t.tv ? 'tv_' : '') + Utilities.base64EncodeWebSafe(t.k).slice(0, 200);
  let todo = [];
  list.slice(0, 40).forEach(x => {
    const title = String(x && x.title || '').trim().slice(0, 200), year = String(x && x.year || '').trim().slice(0, 4);
    if (!title) return;
    const t = { k: title + '|' + year, title: title, year: year, tv: !!(x && x.tv) };
    const hit = cache.get(ck(t));
    if (hit) out[t.k] = JSON.parse(hit); else todo.push(t);
  });
  const found = {};

  if (key && todo.length) {
    UrlFetchApp.fetchAll(todo.map(t => tmdbUrl_(key, 'search/' + (t.tv ? 'tv' : 'movie') + '?query=' + encodeURIComponent(t.title) +
      (t.year ? (t.tv ? '&first_air_date_year=' : '&year=') + t.year : '')))).forEach((res, i) => {
      if (res.getResponseCode() !== 200) return;
      const r = (JSON.parse(res.getContentText()).results || [])[0];
      if (r) found[todo[i].k] = tmdbInfo_(r);
    });
    todo = todo.filter(t => !found[t.k]);
  }

  if (todo.length) {   // free fallback: only an exact title match (year within 1), so "Birthday.mp4" doesn't get a random poster
    const picks = [];
    fetchTexts_(todo.map(t => cinemetaSearchUrl_(t.title, t.tv))).forEach((txt, i) => {
      const t = todo[i];
      let metas = [];
      try { metas = JSON.parse(txt).metas || []; } catch (e) {}
      const m = metas.find(m => norm_(m.name) === norm_(t.title) && (!t.year || !cineYear_(m) || Math.abs(cineYear_(m) - t.year) <= 1));
      if (m && /^tt\d+$/.test(m.id)) picks.push({ k: t.k, id: m.id, tv: t.tv, poster: m.poster, title: m.name, year: cineYear_(m) });
    });
    cinemetaDetails_(picks).forEach((inf, i) => { found[picks[i].k] = inf; });
  }

  list.slice(0, 40).forEach(x => {
    const t = { k: String(x && x.title || '').trim().slice(0, 200) + '|' + String(x && x.year || '').trim().slice(0, 4), tv: !!(x && x.tv) };
    if (t.k === '|' || t.k in out) return;
    out[t.k] = found[t.k] || null;
    try { cache.put(ck(t), JSON.stringify(out[t.k]), INFO_CACHE_SECONDS); } catch (e) {}
  });
  return out;
}

/** "Wrong poster?" in the app: up to 12 candidates for a typed title. */
function searchTitles(query, tv) {
  const q = String(query || '').trim().slice(0, 100);
  if (!q) return [];
  const key = getTmdbKey_();
  if (key) {
    const req = tmdbUrl_(key, 'search/' + (tv ? 'tv' : 'movie') + '?query=' + encodeURIComponent(q));
    const res = UrlFetchApp.fetch(req.url, req);
    if (res.getResponseCode() !== 200) throw new Error('TMDB returned HTTP ' + res.getResponseCode() + '.');
    return (JSON.parse(res.getContentText()).results || []).slice(0, 12).map(tmdbInfo_);
  }
  const txt = fetchTexts_([cinemetaSearchUrl_(q, tv)])[0];
  if (txt == null) throw new Error('Could not reach Cinemeta. Try again later, or add a TMDB key.');
  let metas = [];
  try { metas = JSON.parse(txt).metas || []; } catch (e) {}
  const picks = metas.filter(m => /^tt\d+$/.test(m.id)).slice(0, 12).map(m => ({ id: m.id, tv: !!tv, poster: m.poster, title: m.name, year: cineYear_(m) }));
  return cinemetaDetails_(picks);
}

/* ---------- Index sheet: every file and folder of every source, for instant search ---------- */

const INDEX_TAB = 'Index';
const INDEX_HEADERS = ['Source', 'Type', 'Title', 'Year', 'Quality', 'Format', 'Folder', 'File name', 'URL', 'Subtitles', 'Modified',
                       'Episode', 'Size', 'Languages', 'Versions'];
const QUEUE_TAB = 'IndexQueue', QUEUE_HEADERS = ['Source', 'URL', 'Path', 'Depth', 'Modified'];   // folders a long scan still has to read
const MAX_INDEX_FOLDERS = 10000, MAX_INDEX_DEPTH = 8, INDEX_TIME_MS = 5 * 60 * 1000;   // Apps Script stops runs at 6 min
const UA_ = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };

function indexSheet_() { return tab_(INDEX_TAB, INDEX_HEADERS); }

/** Fetches pages 20 at a time; one dead link only costs itself, not the whole batch. Returns text or null per URL. */
function fetchTexts_(urls) {
  const reqs = urls.map(u => ({ url: u, muteHttpExceptions: true, followRedirects: true, headers: UA_ }));
  try { return UrlFetchApp.fetchAll(reqs).map(r => r.getResponseCode() < 400 ? r.getContentText() : null); }
  catch (e) { return reqs.map(r => { try { const x = UrlFetchApp.fetch(r.url, r); return x.getResponseCode() < 400 ? x.getContentText() : null; } catch (e2) { return null; } }); }
}

/** The current Index tab, grouped so a rebuild can reuse it: self[url] = a folder's own row, kids[url] = rows directly inside it. */
function previousIndex_() {
  const sh = indexSheet_(), n = sh.getLastRow(), self = {}, kids = {}, all = [];
  if (n > 1) sh.getRange(2, 1, n - 1, INDEX_HEADERS.length).getDisplayValues().forEach(r => {
    const u = r[8]; if (!u) return;
    all.push(r);
    if (r[1] === 'Folder') self[u] = r;
    const parent = u.replace(/[^\/]+\/?$/, '');   // ".../Movie (2010)/movie.mkv" -> ".../Movie (2010)/"
    (kids[parent] = kids[parent] || []).push(r);
  });
  return { self: self, kids: kids, all: all };
}

/**
 * Called from the page, the sheet menu and the nightly trigger (which passes an event object, so it runs as "update").
 * "update": a folder with no subfolders whose "Last modified" time is unchanged since last time is skipped and its rows reused.
 *           Adding, deleting or renaming a file changes that time, so new files still show up.
 * "full":   reads every folder again.
 * "resume": continues a scan that hit the 5-minute limit (started by continueIndex a minute later, until it's done).
 * A folder that can't be read keeps last time's rows, so a NAS that's briefly offline doesn't empty the index.
 */
function buildIndex(mode) {
  const resume = mode === 'resume', full = mode === 'full';
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    if (resume) scheduleContinue_();   // another scan is running: try again in a minute
    return { error: 'An index build is already running. Try again in a minute.' };
  }
  try {
    const start = Date.now(), prev = previousIndex_(), sources = getSavedDirectories(), srcNames = {};
    sources.forEach(s => { srcNames[s.name] = true; });
    const queued = resume ? readQueue_().filter(f => srcNames[f.src]) : [];
    let todo, rows = [];
    if (queued.length) {
      todo = queued;
      // keep what the earlier runs found, except inside the folders still to read (read again below)
      rows = prev.all.filter(r => srcNames[r[0]] && !todo.some(f => r[8] !== f.url && r[8].indexOf(f.url) === 0))
                     .map(r => r.slice(0, INDEX_HEADERS.length));
    } else {
      todo = sources.map(s => ({ src: s.name, url: s.url, path: '', depth: 0 }));
    }
    let folders = 0, failed = 0, skipped = 0, partial = false;
    const seen = {}, keepOld = [];

    // Reuse a finished folder: not a source's top folder, has no subfolders, and its date in the parent listing is unchanged.
    const reuse = f => {
      if (full) return false;
      const old = prev.self[f.url], kids = prev.kids[f.url];
      if (!f.depth || !f.modified || !old || old[10] !== f.modified || !kids || kids.some(r => r[1] === 'Folder')) return false;
      kids.forEach(r => { const c = r.slice(0, INDEX_HEADERS.length); c[0] = f.src; c[6] = f.path || '/'; rows.push(c); });
      skipped++;
      return true;
    };

    while (todo.length) {
      if (Date.now() - start > INDEX_TIME_MS || folders >= MAX_INDEX_FOLDERS) { partial = true; break; }
      const batch = todo.splice(0, 20).filter(f => !seen[f.url] && (seen[f.url] = true) && !reuse(f));
      if (!batch.length) continue;
      fetchTexts_(batch.map(f => f.url)).forEach((html, i) => {
        folders++;
        const f = batch[i];
        if (html == null) { failed++; keepOld.push(f.url); return; }
        parseOpenDirectoryHtml(html, f.url).forEach(it => {
          if (it.type === 'folder') {
            if (it.ext === 'archive') return;
            rows.push([f.src, 'Folder', it.title, it.year, '', '', f.path || '/', it.rawName, it.url, '', it.modified || '', '', '', '', '']);
            if (f.depth < MAX_INDEX_DEPTH) todo.push({ src: f.src, url: it.url, path: (f.path ? f.path + ' / ' : '') + it.cleanTitle, depth: f.depth + 1, modified: it.modified });
          } else {
            rows.push([f.src, 'Video', it.title, it.year, it.resolution, it.ext, f.path || '/', it.rawName, it.url,
                       it.subs.length ? JSON.stringify(it.subs) : '', '', it.ep || '', it.size || '', (it.langs || []).join(', '),
                       it.versions ? JSON.stringify(it.versions) : '']);
          }
        });
      });
    }

    const left = todo.filter(f => !seen[f.url]);
    left.forEach(f => keepOld.push(f.url));
    if (keepOld.length) {   // folders not read this time keep last time's rows, and last time's date so the next run reads them
      const unread = {};
      keepOld.forEach(u => { unread[u] = true; });
      rows.forEach(r => { if (r[1] === 'Folder' && unread[r[8]]) r[10] = prev.self[r[8]] ? prev.self[r[8]][10] : ''; });
      const have = {};
      rows.forEach(r => { have[r[8]] = 1; });
      Object.keys(prev.kids).forEach(parent => {
        if (keepOld.some(u => parent.indexOf(u) === 0)) prev.kids[parent].forEach(r => { if (!have[r[8]]) { have[r[8]] = 1; rows.push(r.slice(0, INDEX_HEADERS.length)); } });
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

    writeQueue_(partial ? left : []);
    if (partial) scheduleContinue_(); else clearContinue_();
    const meta = { at: Date.now(), folders: rows.filter(r => r[1] === 'Folder').length + sources.length, read: folders, skipped: skipped,
                   failed: failed, videos: rows.filter(r => r[1] === 'Video').length, partial: partial, queued: partial ? left.length : 0,
                   mode: full ? 'full' : resume ? 'resume' : 'update' };
    PropertiesService.getScriptProperties().setProperty('INDEX_META', JSON.stringify(meta));
    return { success: true, meta: meta };
  } finally {
    lock.releaseLock();
  }
}

/** Run by a one-off trigger a minute after a scan stops at the time limit. */
function continueIndex() { clearContinue_(); buildIndex('resume'); }
function scheduleContinue_() { clearContinue_(); ScriptApp.newTrigger('continueIndex').timeBased().after(60 * 1000).create(); }
function clearContinue_() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'continueIndex').forEach(t => ScriptApp.deleteTrigger(t));
}

function queueSheet_() {
  const sh = tab_(QUEUE_TAB, QUEUE_HEADERS);
  if (!sh.isSheetHidden()) sh.hideSheet();
  return sh;
}
function readQueue_() {
  const sh = queueSheet_(), n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, QUEUE_HEADERS.length).getDisplayValues()
    .map(r => ({ src: r[0], url: r[1], path: r[2], depth: +r[3] || 0, modified: r[4] })).filter(f => f.url);
}
function writeQueue_(list) {
  const sh = queueSheet_();
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, QUEUE_HEADERS.length).clearContent();
  if (list.length) sh.getRange(2, 1, list.length, QUEUE_HEADERS.length).setNumberFormat('@')
    .setValues(list.map(f => [f.src, f.url, f.path || '', String(f.depth), f.modified || ''].map(txt_)));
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
      rows.push([key, String(c.title || '').slice(0, 200), String(c.year || '').slice(0, 4), okUrl_(c.poster), okUrl_(c.backdrop),
                 String(c.overview || '').slice(0, 2000), String(c.rating || '').slice(0, 10), String(c.by || '').slice(0, 20)].map(txt_));
    });
    if (rows.length) sh.getRange(n + 1, 1, rows.length, COVERS_HEADERS.length).setNumberFormat('@').setValues(rows);
    return { saved: rows.length };
  } finally {
    lock.releaseLock();
  }
}

/** "Wrong poster?" pick in the app: replaces (or adds) that title's row in the Covers tab, for the whole family. */
function setCover(key, title, year, inf) {
  key = String(key || '').slice(0, 300);
  if (!key) throw new Error('Missing title.');
  inf = inf || {};
  const row = [key, String(title || '').slice(0, 200), String(year || '').slice(0, 4), okUrl_(inf.poster), okUrl_(inf.backdrop),
               String(inf.overview || '').slice(0, 2000), String(inf.rating || '').slice(0, 10), 'Picked in app'].map(txt_);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = tab_(COVERS_TAB, COVERS_HEADERS), n = sh.getLastRow();
    const at = n > 1 ? sh.getRange(2, 1, n - 1, 1).getDisplayValues().findIndex(r => r[0] === key) : -1;
    sh.getRange(at >= 0 ? at + 2 : n + 1, 1, 1, COVERS_HEADERS.length).setNumberFormat('@').setValues([row]);
  } finally {
    lock.releaseLock();
  }
  return { poster: row[3], backdrop: row[4], overview: inf.overview ? String(inf.overview).slice(0, 2000) : '', rating: row[6], year: row[2] };
}

/* ---------- Profiles: Continue Watching and My List per family member, the same on every device ---------- */

const WATCH_TAB = 'Watching', WATCH_HEADERS = ['Profile', 'Kind', 'URL', 'Position', 'Duration', 'Updated', 'Item'];

function profileName_(p) {
  p = String(p || '').trim().slice(0, 30);
  if (!p) throw new Error('Type a name for the profile.');
  return p;
}

function watchRows_() {
  const sh = tab_(WATCH_TAB, WATCH_HEADERS), n = sh.getLastRow();
  return { sh: sh, rows: n > 1 ? sh.getRange(2, 1, n - 1, WATCH_HEADERS.length).getDisplayValues() : [] };
}

/** Called by the "Who's watching?" picker. */
function listProfiles() {
  const names = {};
  watchRows_().rows.forEach(r => { if (r[0]) names[r[0]] = true; });
  return Object.keys(names).sort();
}

/** One profile's history and list: { found, watch: { url: {t, d, at, item} }, list: [item] }. */
function getProfile(name) {
  name = profileName_(name);
  const watch = {}, list = [];
  let found = false;
  watchRows_().rows.forEach(r => {
    if (r[0] !== name) return;
    found = true;
    let item = null;
    try { item = JSON.parse(r[6]); } catch (e) {}
    if (!item || !item.url) return;
    if (r[1] === 'history') watch[r[2]] = { t: +r[3] || 0, d: +r[4] || 0, at: +r[5] || 0, item: item };
    else if (r[1] === 'list') list.push(item);
  });
  return { found: found, watch: watch, list: list };
}

/** Replaces one profile's rows with what the device sends (the newest 100 in history, 300 in My List). */
function saveProfile(name, watch, list) {
  name = profileName_(name);
  const now = Date.now(), json = it => { const j = JSON.stringify(it); return j.length < 40000 ? j : ''; };
  const ok = it => it && LINK_RE_.test(String(it.url || ''));
  const mine = [[name, 'profile', '', '', '', String(now), '']];   // keeps an empty profile in the picker
  Object.keys(watch || {}).map(u => watch[u]).filter(w => w && ok(w.item)).sort((a, b) => (+b.at || 0) - (+a.at || 0)).slice(0, 100)
    .forEach(w => { const j = json(w.item); if (j) mine.push([name, 'history', w.item.url, String(Math.round(+w.t || 0)), String(Math.round(+w.d || 0)), String(+w.at || now), j]); });
  (Array.isArray(list) ? list : []).filter(ok).slice(0, 300)
    .forEach(it => { const j = json(it); if (j) mine.push([name, 'list', it.url, '', '', String(now), j]); });

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const w = watchRows_(), rows = w.rows.filter(r => r[0] && r[0] !== name).concat(mine.map(r => r.map(txt_)));
    if (w.rows.length) w.sh.getRange(2, 1, w.rows.length, WATCH_HEADERS.length).clearContent();
    w.sh.getRange(2, 1, rows.length, WATCH_HEADERS.length).setNumberFormat('@').setValues(rows);
  } finally {
    lock.releaseLock();
  }
  return { saved: mine.length - 1 };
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

/** Run from the Apps Script editor (select testOpenFlix, press Run) after changing the name rules. Throws if a rule broke. */
function testOpenFlix() {
  const eq = (a, b, what) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(what + ': got ' + JSON.stringify(a) + ', expected ' + JSON.stringify(b)); };
  const t = f => { const r = parseName_(f); return [r.title, r.year, r.ep]; };
  eq(t('The.Kid.1921.1080p.BluRay.x264.mkv'), ['The Kid', '1921', ''], 'movie');
  eq(t('www.Site.xyz - Drishyam 2 (2022) Malayalam HDRip.mkv'), ['Drishyam 2', '2022', ''], 'site prefix + language');
  eq(t('Show.Name.S01E02.720p.mkv'), ['Show Name', '', 'S01E02'], 'episode');
  eq(t('1917 (2019).mp4'), ['1917', '2019', ''], 'year as title');
  eq(t('The.English.Patient.1996.mkv'), ['The English Patient', '1996', ''], 'language word inside a title');
  eq(sizeOf_(' 15-Nov-2026 10:00  1.4G'), Math.round(1.4 * Math.pow(1024, 3)), 'size');
  const items = parseOpenDirectoryHtml('<a href="M.2010.1080p.mkv">x</a> 15-Nov-2026 10:00 4G <a href="M.2010.720p.mp4">x</a> 15-Nov-2026 10:00 1G', 'https://h/');
  eq([items.length, items[0].ext, items[0].versions.length], [1, 'MP4', 2], 'versions');
  Logger.log('All OpenFlix checks passed.');
}
