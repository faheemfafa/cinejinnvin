// Stand-ins for the Google Apps Script services Code.gs uses, so the very same Code.gs runs inside the Windows app.
// "Sheets" and settings are JSON files in %AppData%\OpenFlix; web requests go out from this PC (so the NAS is reachable).
// __host is the C# side: fetchAll(json), load(name), save(name, text), stamp(name), tryLock(ms), unlock().
// The library folder can be shared by several PCs, so tabs are read again when another PC changed them, and the lock is a file.

var __cache = {};
var CacheService = { getScriptCache: function () { return {
  get: function (k) { var e = __cache[k]; return e && e.until > Date.now() ? e.v : null; },
  put: function (k, v, s) { __cache[k] = { v: String(v), until: Date.now() + (s || 600) * 1000 }; }
}; } };

var Utilities = {
  DigestAlgorithm: { MD5: 'MD5' },
  computeDigest: function (alg, s) { return String(s); },   // only used to make cache keys; the text itself is just as unique
  base64EncodeWebSafe: function (s) { return String(s); },
  base64Encode: function (bytes) { return bytes.__b64; }
};

function __props() { try { return JSON.parse(__host.load('settings') || '{}'); } catch (e) { return {}; } }
var __propStore = {   // read from disk every time, so the app's two worker threads always agree
  getProperty: function (k) { var p = __props(); return Object.prototype.hasOwnProperty.call(p, k) ? p[k] : null; },
  setProperty: function (k, v) { var p = __props(); p[k] = String(v); __host.save('settings', JSON.stringify(p)); return this; }
};
var PropertiesService = { getScriptProperties: function () { return __propStore; }, getUserProperties: function () { return __propStore; } };

var LockService = { getScriptLock: function () {
  var held = false;
  return {
    tryLock: function (ms) { held = __host.tryLock(ms || 0); return held; },
    waitLock: function (ms) { held = __host.tryLock(ms || 0); if (!held) throw new Error('Another PC is busy with the library. Try again in a minute.'); },
    releaseLock: function () { if (held) { held = false; __host.unlock(); } }
  };
} };

// Triggers become flags in settings. "Rebuild nightly" (buildIndex) means "rebuild when the app starts, if the index is older
// than a day"; "carry on a long scan" (continueIndex) is picked up by the app's once-a-minute check (Backend.cs).
var __triggerFlags = { buildIndex: 'DAILY', continueIndex: 'CONTINUE' };
function __trigger(h) { return { getHandlerFunction: function () { return h; } }; }
var ScriptApp = {
  getProjectTriggers: function () {
    return Object.keys(__triggerFlags).filter(function (h) { return __propStore.getProperty(__triggerFlags[h]) === '1'; }).map(__trigger);
  },
  deleteTrigger: function (t) { __propStore.setProperty(__triggerFlags[t.getHandlerFunction()], ''); },
  newTrigger: function (h) {
    var t = { timeBased: function () { return t; }, everyDays: function () { return t; }, atHour: function () { return t; },
              inTimezone: function () { return t; }, after: function () { return t; },
              create: function () { __propStore.setProperty(__triggerFlags[h], '1'); } };
    return t;
  }
};
var Session = { getScriptTimeZone: function () { return 'UTC'; } };

function __resp(r) {
  return {
    getResponseCode: function () { return r.code; },
    getContentText: function () { return r.text || ''; },
    getBlob: function () { return { getBytes: function () { return { length: r.b64 ? Math.floor(r.b64.length * 3 / 4) : 0, __b64: r.b64 || '' }; } }; }
  };
}
var UrlFetchApp = {
  fetchAll: function (list) {   // network errors come back as code 599, like a failed page
    return JSON.parse(__host.fetchAll(JSON.stringify(list.map(function (x) { return { url: x.url, headers: x.headers || {} }; })))).map(__resp);
  },
  fetch: function (url, opts) {
    var r = JSON.parse(__host.fetchAll(JSON.stringify([{ url: url, headers: (opts && opts.headers) || {} }])))[0];
    if (r.error) throw new Error(r.error);
    return __resp(r);
  }
};

// A spreadsheet tab = a list of rows saved as tab-<Name>.json. Only the calls Code.gs makes are here.
var __tabs = {}, __stamps = {};
function __Sheet(name) { this.name = name; }
__Sheet.prototype = {
  rows: function () { return __tabs[this.name]; },
  save: function () { __host.save('tab-' + this.name, JSON.stringify(__tabs[this.name])); __stamps[this.name] = __host.stamp('tab-' + this.name); },
  getLastRow: function () {
    var r = this.rows(), n = r.length;
    while (n && (!r[n - 1] || r[n - 1].every(function (v) { return v === '' || v == null; }))) n--;
    return n;
  },
  getRange: function (r, c, nr, nc) { return new __Range(this, r, c, nr || 1, nc || 1); },
  clearContents: function () { __tabs[this.name] = []; this.save(); return this; },
  setFrozenRows: function () { return this; },
  getFilter: function () { return null; },
  hideSheet: function () { return this; },
  isSheetHidden: function () { return true; },
  getParent: function () { return { getUrl: function () { return ''; } }; },
  getSheetId: function () { return 0; }
};
function __Range(sh, r, c, nr, nc) { this.sh = sh; this.r = r; this.c = c; this.nr = nr; this.nc = nc; }
__Range.prototype = {
  setValues: function (v) {
    var rows = this.sh.rows();
    for (var i = 0; i < this.nr; i++) {
      var row = rows[this.r - 1 + i] = rows[this.r - 1 + i] || [];
      for (var j = 0; j < this.nc; j++) row[this.c - 1 + j] = v[i][j] == null ? '' : v[i][j];
    }
    for (var k = 0; k < rows.length; k++) if (!rows[k]) rows[k] = [];   // no holes
    this.sh.save();
    return this;
  },
  getDisplayValues: function () {
    var rows = this.sh.rows(), out = [];
    for (var i = 0; i < this.nr; i++) {
      var row = rows[this.r - 1 + i] || [], o = [];
      for (var j = 0; j < this.nc; j++) {
        var v = row[this.c - 1 + j];
        v = v == null ? '' : String(v);
        o.push(v.charAt(0) === "'" ? v.slice(1) : v);   // Sheets hides the ' that keeps text from becoming a formula
      }
      out.push(o);
    }
    return out;
  },
  clearContent: function () {
    var rows = this.sh.rows();
    for (var i = 0; i < this.nr; i++) { var row = rows[this.r - 1 + i]; if (row) for (var j = 0; j < this.nc; j++) row[this.c - 1 + j] = ''; }
    this.sh.save();
    return this;
  },
  setFontWeight: function () { return this; },
  setNumberFormat: function () { return this; },
  createFilter: function () { return this; }
};
var SpreadsheetApp = { getActiveSpreadsheet: function () { return {
  getSheetByName: function (n) {
    var st = __host.stamp('tab-' + n);
    if (!(n in __tabs) || (st !== __stamps[n] && !(__tabs[n] && st === ''))) {   // new, or changed on disk (by another PC)
      var t = __host.load('tab-' + n); __tabs[n] = t ? JSON.parse(t) : null; __stamps[n] = st;
    }
    return __tabs[n] ? new __Sheet(n) : null;
  },
  insertSheet: function (n) { __tabs[n] = []; __stamps[n] = ''; return new __Sheet(n); }
}; } };

/** The C# side calls this for every request from the page. Returns the reply as JSON text. */
function __call(id, fn, argsJson) {
  var out;
  try {
    if (fn === '__daily') {
      var m = JSON.parse(__propStore.getProperty('INDEX_META') || 'null');
      var daily = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'buildIndex'; });
      if (daily && (!m || Date.now() - m.at > 20 * 3600 * 1000)) buildIndex('update');
      out = { ok: true };
    } else if (fn === '__continue') {   // a scan stopped at its time limit: carry on
      if (__propStore.getProperty('CONTINUE') === '1') continueIndex();
      out = { ok: true };
    } else {
      if (!Object.prototype.hasOwnProperty.call(API_, fn)) throw new Error('Unknown action.');
      var r = API_[fn].apply(null, JSON.parse(argsJson || '[]'));
      if (fn === 'getIndex' && r) delete r.sheetUrl;   // there's no spreadsheet to open
      // Code.gs's messages talk about Google's servers; here the request comes from this PC.
      if (r && typeof r.error === 'string') r.error = r.error.replace(/ It may block Google's servers or need a login\.| A NAS on your home network is not reachable from Google\./, '');
      out = { ok: true, result: r };
    }
  } catch (e) {
    out = { ok: false, error: String(e && e.message || e) };
  }
  out.type = 'api';
  out.id = id;
  return JSON.stringify(out);
}
