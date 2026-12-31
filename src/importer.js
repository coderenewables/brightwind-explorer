/* ============================================================
   Import data: a wizard that reads the start of a logger or lidar export, works out its format, shows a
   preview and a whole-file timestamp check, then adds File path -> Import table -> Check time series.
   The Python it relies on (read_logger_file, check_time_series) lives in src/py_helpers.py and is written
   into the exported script, so the script stays self-contained.
   ============================================================ */
const PY_HELPERS_SRC = /*PY_HELPERS*/'';
const PY_HELPERS = (() => { const out = {}; for (const part of PY_HELPERS_SRC.split(/\n(?=def )/)) { const m = /^def (\w+)/.exec(part.trim()); if (m) out[m[1]] = part.trim(); } return out; })();
const PY_HELPER_IMPORTS = { read_logger_file: ['import os', 'import glob', 'import pandas as pd'], check_time_series: ['import re', 'import pandas as pd'] };

const SEPS = { comma: ',', semicolon: ';', tab: '\t', pipe: '|', spaces: 'spaces' };
const SEP_PY = { comma: "','", semicolon: "';'", tab: "'\\t'", pipe: "'|'", spaces: "r'\\s+'" };
const SEP_NAME = { ',': 'comma', ';': 'semicolon', '\t': 'tab', '|': 'pipe', spaces: 'spaces' };
const ENCODINGS = ['utf-8', 'utf-8-sig', 'utf-16', 'cp1252', 'latin-1'];
const TEXT_GAPS = ['NAN', 'NaN', 'nan', 'NA', 'N/A', '#N/A', '-', '--', '---', '***', 'null', 'NULL', '#VALUE!', 'Err'];
const NUM_GAPS = [-9999.99, -9999, -999.99, -999.9, -999, -99.99, 9999, 9999.99, 99999];
const TIME_WORDS = /^(time ?stamp|timestamp|date ?\/ ?time|date ?& ?time|date and time|time and date|datetime|date_time|date|time|zeitstempel|datum|fecha|horodatage)\b/i;
const IMPORT_DEFAULTS = { sep: 'comma', decimal: 'point', header_line: '0', unit_rows: '0', time_columns: '', time_format: '', dayfirst: false, gap_values: '', encoding: 'utf-8', timestamps: 'start', file_pattern: '*' };
const SAMPLE_BYTES = 256 * 1024, SCAN_LIMIT = 400e6;

/* ---------- node definitions ---------- */
function importHelperDefs(mk) {
  return [
    mk({ id: 'Import table', group: 'Sources', var: 'data', pre: 'read_logger_file', importer: true,
      summary: 'Read your own logger, lidar or CSV export into a DataFrame indexed by timestamp: separator, decimal comma, header and unit rows, date format, gap codes, end-of-interval timestamps, and folders of monthly files. Use Import data at the top to set it up from a preview.',
      inputs: [{ name: 'path', types: ['Path'], required: true, doc: 'The file, or a folder of files with the same layout.' }],
      fields: [
        { name: 'sep', mode: 'choice', choices: Object.keys(SEPS), default: 'comma', doc: 'The character between columns.' },
        { name: 'decimal', mode: 'choice', choices: ['point', 'comma'], default: 'point', doc: 'The decimal mark in numbers: 8.5 or 8,5.' },
        { name: 'header_line', mode: 'expr', default: '0', doc: 'The line that holds the column names, counted from 0. Lines above it are skipped.' },
        { name: 'unit_rows', mode: 'expr', default: '0', doc: 'How many lines under the column names to skip, such as units or statistics rows.' },
        { name: 'time_columns', mode: 'list', default: null, doc: 'The timestamp column, or the date and time columns, separated by commas. Empty uses the first column.' },
        { name: 'time_format', mode: 'text', default: null, doc: 'The date format, for example %d.%m.%Y %H:%M or %Y-%m-%d %H:%M:%S. Empty lets pandas work it out.' },
        { name: 'dayfirst', mode: 'bool', default: 'False', doc: 'Read 03/04 as 3 April when there is no date format.' },
        { name: 'gap_values', mode: 'list', default: null, doc: 'Values that mean no data, separated by commas, for example -999, 9999, NAN.' },
        { name: 'encoding', mode: 'choice', choices: ENCODINGS, default: 'utf-8', doc: 'The text encoding. cp1252 suits most Windows exports with °C or µ in the names.' },
        { name: 'timestamps', mode: 'choice', choices: ['start', 'end'], default: 'start', doc: 'Whether each timestamp marks the start or the end of its interval. End is moved back one time step, as brightwind expects the start.' },
        { name: 'file_pattern', mode: 'text', default: "'*'", doc: 'For a folder: which files to read, for example *.csv.' }],
      outputs: [{ name: 'data', types: ['DataFrame'] }],
      summaryFn: v => importArgs(v).join(', '),
      code: (v, i) => `read_logger_file(${[i.path ?? '...', ...importArgs(v)].join(', ')})` }),
    mk({ id: 'Check time series', group: 'Sources', var: 'data_checked', pre: 'check_time_series', multi: ['data_checked', 'check_report'],
      summary: 'Check a timestamped DataFrame before analysis: time step, repeated and off-grid timestamps, gaps and data recovery, values outside physical ranges, flat-lined sensors and gap codes left in. Can fix the time axis.',
      inputs: [{ name: 'data', types: ['DataFrame'], required: true }],
      fields: [
        { name: 'fix', mode: 'choice', choices: ['drop_duplicates', 'regular_grid', 'none'], default: 'drop_duplicates', doc: 'drop_duplicates sorts the rows and keeps the first of each repeated timestamp. regular_grid also drops off-grid rows and adds empty rows for missing intervals, so data recovery is counted on a complete time axis. none only reports.' },
        { name: 'time_step', mode: 'text', default: null, doc: 'The expected time step, for example 10min or 1h. Empty finds it from the data.' },
        { name: 'flat_hours', mode: 'expr', default: '6.0', doc: 'Flag a sensor that repeats the same value for this many hours.' }],
      outputs: [{ name: 'data', types: ['DataFrame'] }, { name: 'report', types: ['DataFrame'] }],
      summaryFn: v => [v.fix && v.fix !== 'drop_duplicates' ? `fix='${v.fix}'` : '', v.time_step ? `time_step=${pyStr(v.time_step)}` : '', v.flat_hours && v.flat_hours !== '6.0' ? `flat_hours=${v.flat_hours}` : ''].filter(Boolean).join(', '),
      code: (v, i) => `check_time_series(${[i.data ?? '...', v.fix && v.fix !== 'drop_duplicates' ? `fix='${v.fix}'` : '', String(v.time_step || '').trim() ? `time_step=${pyStr(String(v.time_step).trim())}` : '', String(v.flat_hours || '').trim() && String(v.flat_hours).trim() !== '6.0' ? `flat_hours=${String(v.flat_hours).trim()}` : ''].filter(Boolean).join(', ')})` }),
  ];
}
const gapPy = s => String(s || '').split(',').map(x => x.trim()).filter(Boolean).map(x => /^[-+]?\d+(\.\d+)?$/.test(x) ? x : pyStr(x));
function importArgs(v) {
  const a = [], val = k => String(v[k] ?? '').trim();
  if (v.sep && v.sep !== 'comma') a.push(`sep=${SEP_PY[v.sep] || pyStr(v.sep)}`);
  if (v.decimal === 'comma') a.push(`decimal=','`);
  if (val('header_line') && val('header_line') !== '0') a.push(`header_line=${val('header_line')}`);
  if (val('unit_rows') && val('unit_rows') !== '0') a.push(`unit_rows=${val('unit_rows')}`);
  const tc = val('time_columns').split(',').map(x => x.trim()).filter(Boolean);
  if (tc.length) a.push(`time_columns=[${tc.map(pyStr).join(', ')}]`);
  if (val('time_format')) a.push(`time_format=${pyStr(val('time_format'))}`);
  else if (v.dayfirst) a.push('dayfirst=True');
  const g = gapPy(v.gap_values); if (g.length) a.push(`gap_values=[${g.join(', ')}]`);
  if (v.encoding && v.encoding !== 'utf-8') a.push(`encoding=${pyStr(v.encoding)}`);
  if (v.timestamps === 'end') a.push(`timestamps='end'`);
  const fp = val('file_pattern').replace(/^'|'$/g, ''); if (fp && fp !== '*') a.push(`file_pattern=${pyStr(fp)}`);
  return a;
}
function pyHelperPrelude(names) {
  const im = [...new Set(names.flatMap(n => PY_HELPER_IMPORTS[n] || []))];
  return { imports: im, defs: names.map(n => PY_HELPERS[n]).filter(Boolean) };
}

/* ---------- reading and splitting text ---------- */
function decodeBytes(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0xFF && b[1] === 0xFE) return { text: new TextDecoder('utf-16le').decode(b.subarray(2)), encoding: 'utf-16' };
  if (b[0] === 0xFE && b[1] === 0xFF) return { text: new TextDecoder('utf-16be').decode(b.subarray(2)), encoding: 'utf-16' };
  if (b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF) return { text: new TextDecoder('utf-8').decode(b.subarray(3)), encoding: 'utf-8-sig' };
  try { return { text: new TextDecoder('utf-8', { fatal: true }).decode(b), encoding: 'utf-8' }; }
  catch (e) {
    // A sample cut mid-character fails utf-8 too: retry without the last 3 bytes before falling back.
    try { const t = new TextDecoder('utf-8', { fatal: true }).decode(b.subarray(0, Math.max(0, b.length - 3))); return { text: t, encoding: 'utf-8' }; }
    catch (e2) { return { text: new TextDecoder('windows-1252').decode(b), encoding: 'cp1252' }; }
  }
}
const decodeAs = (buf, enc) => { const b = new Uint8Array(buf); const skip = enc === 'utf-8-sig' ? 3 : enc === 'utf-16' ? 2 : 0;
  const lbl = enc === 'utf-16' ? (b[0] === 0xFE ? 'utf-16be' : 'utf-16le') : enc === 'cp1252' ? 'windows-1252' : enc === 'latin-1' ? 'iso-8859-1' : 'utf-8';
  return new TextDecoder(lbl).decode(b.subarray(skip)); };
function splitLine(line, sep) {
  if (sep === 'spaces') return line.trim().split(/\s+/);
  if (line.indexOf('"') < 0) return line.split(sep).map(s => s.trim());
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { if (q && line[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (ch === sep && !q) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}
const countSep = (line, sep) => { let n = 0, q = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (c === '"') q = !q; else if (c === sep && !q) n++; } return n; };
const mode = arr => { const m = new Map(); let best = null, bc = 0; for (const x of arr) { const c = (m.get(x) || 0) + 1; m.set(x, c); if (c > bc) { bc = c; best = x; } } return [best, bc]; };
const isNum = (s, dec) => { if (s === '') return false; const t = dec === 'comma' ? s.replace(',', '.') : s; return /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t); };
const STAMP_RE = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}(?:[ T]+\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[AaPp][Mm])?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const DATE_RE = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/, TIME_RE = /^\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[AaPp][Mm])?$/;

/* ---------- timestamps ---------- */
function fmtRegex(fmt) {
  const map = { Y: '(\\d{4})', y: '(\\d{2})', m: '(\\d{1,2})', d: '(\\d{1,2})', H: '(\\d{1,2})', I: '(\\d{1,2})', M: '(\\d{1,2})', S: '(\\d{1,2})', f: '(\\d{1,9})', p: '([AaPp][Mm])', z: '(Z|[+-]\\d{2}:?\\d{2})' };
  let re = '^'; const keys = [];
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i];
    if (c === '%') { const k = fmt[++i]; if (map[k]) { re += map[k]; keys.push(k); } else if (k === '%') re += '%'; else return null; }
    else re += c === ' ' ? '\\s+' : c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return { re: new RegExp(re + '$'), keys };
}
function partsToMs(Y, mo, d, H, Mi, S, ms) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || H > 23 || Mi > 59 || S > 60) return null;
  const t = Date.UTC(Y, mo - 1, d, H, Mi, S, ms);
  return new Date(t).getUTCDate() === d ? t : null;
}
function parseWithFmt(fx, s) {
  const m = fx.re.exec(s); if (!m) return null;
  let Y = 1970, mo = 1, d = 1, H = 0, Mi = 0, S = 0, ms = 0, pm = null;
  fx.keys.forEach((k, j) => { const v = m[j + 1];
    if (k === 'Y') Y = +v; else if (k === 'y') Y = +v < 69 ? 2000 + +v : 1900 + +v; else if (k === 'm') mo = +v; else if (k === 'd') d = +v;
    else if (k === 'H' || k === 'I') H = +v; else if (k === 'M') Mi = +v; else if (k === 'S') S = +v; else if (k === 'f') ms = Math.round(+('0.' + v) * 1000);
    else if (k === 'p') pm = v.toLowerCase() === 'pm'; });
  if (pm !== null) { if (H === 12) H = 0; if (pm) H += 12; }
  return partsToMs(Y, mo, d, H, Mi, S, ms);
}
const ISO_RE = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/;
const DMY_RE = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})(?:[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?(\s*)([AaPp][Mm])?)?$/;
function parseLoose(s, dayfirst) { // what pandas does with no format: ISO first, then day/month by dayfirst
  let m = ISO_RE.exec(s);
  if (m) return partsToMs(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0), m[7] ? Math.round(+m[7] * 1000) : 0);
  m = DMY_RE.exec(s); if (!m) return null;
  let a = +m[1], b = +m[3], Y = +m[4]; if (m[4].length === 2) Y += Y < 69 ? 2000 : 1900;
  if (!dayfirst && a > 12) dayfirst = true; else if (dayfirst && b > 12) dayfirst = false;
  let H = +(m[5] || 0); if (m[9]) { if (H === 12) H = 0; if (m[9].toLowerCase() === 'pm') H += 12; }
  return dayfirst ? partsToMs(Y, b, a, H, +(m[6] || 0), +(m[7] || 0), 0) : partsToMs(Y, a, b, H, +(m[6] || 0), +(m[7] || 0), 0);
}
function stampParser(st) {
  if (st.time_format) { const fx = fmtRegex(st.time_format); return fx ? s => parseWithFmt(fx, s) : () => null; }
  return s => parseLoose(s, !!st.dayfirst);
}
function inferFormat(stamps) {
  const notes = []; stamps = stamps.filter(Boolean).slice(0, 2000);
  if (!stamps.length) return { time_format: '', dayfirst: false, notes: ['No timestamps found in the preview.'] };
  if (stamps.every(s => ISO_RE.test(s))) {
    const ms = stamps.map(s => ISO_RE.exec(s)), sep = s => s.match(/^\d{4}([-/.])/)[1], sp = sep(stamps[0]);
    if (ms.some(m => m[7] || m[8]) || !stamps.every(s => sep(s) === sp)) return { time_format: '', dayfirst: false, notes };
    const hasT = ms.map(m => m[4] != null), hasS = ms.map(m => m[6] != null);
    if (new Set(hasT).size > 1 || new Set(hasS).size > 1) return { time_format: '', dayfirst: false, notes };
    const tsep = /\d T\d|\dT\d/.test(stamps[0]) ? 'T' : ' ';
    return { time_format: `%Y${sp}%m${sp}%d` + (hasT[0] ? `${tsep}%H:%M` + (hasS[0] ? ':%S' : '') : ''), dayfirst: false, notes };
  }
  if (stamps.every(s => DMY_RE.test(s))) {
    const ms = stamps.map(s => DMY_RE.exec(s));
    let dayVotes = 0, monVotes = 0;
    if (ms.some(m => +m[1] > 12)) dayVotes += 1000;
    if (ms.some(m => +m[3] > 12)) monVotes += 1000;
    for (let k = 1; k < ms.length; k++) { const a = ms[k - 1], b = ms[k];
      if (a[1] !== b[1] && a[3] === b[3] && a[4] === b[4]) dayVotes++; else if (a[3] !== b[3] && a[1] === b[1] && a[4] === b[4]) monVotes++; }
    const dayfirst = dayVotes >= monVotes;
    if (!dayVotes && !monVotes) notes.push('The dates could be day/month or month/day. Day first was assumed: check the preview.');
    const m0 = ms[0], s = m0[2], yr = m0[4].length === 4 ? '%Y' : '%y';
    const hasT = ms.map(m => m[5] != null), hasS = ms.map(m => m[7] != null), ampm = ms.map(m => !!m[9]);
    if (new Set(hasT).size > 1 || new Set(hasS).size > 1 || new Set(ampm).size > 1) return { time_format: '', dayfirst, notes };
    const date = (dayfirst ? `%d${s}%m${s}` : `%m${s}%d${s}`) + yr;
    const time = hasT[0] ? ' ' + (ampm[0] ? '%I' : '%H') + ':%M' + (hasS[0] ? ':%S' : '') + (ampm[0] ? (m0[8] ? ' %p' : '%p') : '') : '';
    return { time_format: date + time, dayfirst, notes };
  }
  notes.push('The timestamps are in an unusual format. Type the date format, for example %d %b %Y %H:%M.');
  return { time_format: '', dayfirst: false, notes };
}

/* ---------- format detection ---------- */
function linesOf(text, cut) { const ls = text.split(/\r\n|\n|\r/); if (cut && ls.length > 1) ls.pop(); return ls; }
function detectFormat(text, cut, encoding) {
  const lines = linesOf(text, cut).slice(0, 3000), notes = [];
  const st = Object.assign({}, IMPORT_DEFAULTS, { encoding }), nonEmpty = lines.map((l, i) => [l, i]).filter(([l]) => l.trim());
  let preset = 'Delimited text';
  if (/^"?TOA5"?,/.test(lines[0] || '')) preset = 'Campbell Scientific TOA5';
  else if (/^HeaderSize\s*=/i.test(lines[0] || '')) preset = 'Leosphere Windcube';
  else if (lines.slice(0, 40).some(l => /^Date\/Time\t/.test(l))) preset = 'Windographer export';
  else if (lines.slice(0, 60).some(l => /SymphoniePRO|Export Parameters|^Site Number|Ch\d+_Anem/i.test(l))) preset = 'NRG Systems export';
  // separator: the candidate with the most consistent non-zero count over the later (data) lines
  const tail = nonEmpty.slice(Math.floor(nonEmpty.length / 2)).slice(-200).map(([l]) => l);
  let sep = null;
  for (const c of ['\t', ';', ',', '|']) {
    const counts = tail.map(l => countSep(l, c)), [m, k] = mode(counts);
    if (m > 0 && k >= 0.9 * counts.length) { sep = c; break; }
  }
  if (!sep) { const counts = tail.map(l => l.trim().split(/\s+/).length), [m, k] = mode(counts); sep = m > 1 && k >= 0.9 * counts.length ? 'spaces' : ','; }
  st.sep = SEP_NAME[sep];
  const fields = lines.map(l => (l.trim() ? splitLine(l, sep) : []));
  const [nf] = mode(tail.map(l => splitLine(l, sep).length));
  // decimal comma: only possible when the separator is not a comma
  if (sep !== ',') {
    let comma = 0, point = 0;
    for (const f of fields.slice(-200)) for (const x of f) { if (/^[-+]?\d+,\d+$/.test(x)) comma++; else if (/^[-+]?\d+\.\d+$/.test(x)) point++; }
    if (comma > point) st.decimal = 'comma';
  }
  const stampAt = f => (DATE_RE.test(f[0] || '') && TIME_RE.test(f[1] || '')) ? 2 : STAMP_RE.test(f[0] || '') ? 1 : 0;
  const dataLike = f => f.length >= nf - 1 && f.length <= nf + 1 && (stampAt(f) || f.filter(x => isNum(x, st.decimal)).length >= Math.max(1, f.length / 2));
  let start = -1;
  for (let i = 0; i < fields.length && start < 0; i++) if (dataLike(fields[i]) && fields.slice(i + 1, i + 4).filter(f => f.length).every(dataLike)) start = i;
  if (start < 0) { notes.push('Could not find where the data starts. Set the column names line by hand.'); start = 1; }
  let top = start;
  while (top > 0) { const f = fields[top - 1]; if (!f.length || f.length < nf - 1 || f.length > nf + 1 || dataLike(f)) break; top--; }
  if (top === start) { notes.push('No line of column names was found above the data. The first line is used as names.'); top = Math.max(0, start - 1); }
  let header = top;
  for (let i = top; i < start; i++) if (TIME_WORDS.test(fields[i][0] || '')) { header = i; break; }
  st.header_line = String(header); st.unit_rows = String(Math.max(0, start - header - 1));
  const names = (fields[header] || []).map(s => s.trim()), first = fields[start] || [];
  // timestamp columns
  let tcols = [];
  const k = stampAt(first);
  if (k === 1) tcols = [names[0]]; else if (k === 2) tcols = [names[0], names[1]];
  else { const j = first.findIndex(x => STAMP_RE.test(x)); if (j > 0) tcols = [names[j]]; else notes.push('No timestamp column was recognised. Pick it below.'); }
  if (sep === 'spaces' && names.length !== first.length) notes.push('The column names and the data have different numbers of space-separated parts. Check the preview.');
  st.time_columns = tcols.filter(Boolean).join(', ');
  if (tcols.length === 1 && tcols[0] === names[0] && k === 1) st.time_columns = '';
  if (tcols.some(c => /end/i.test(c))) st.timestamps = 'end';
  const tIdx = tcols.map(c => names.indexOf(c)).filter(i => i >= 0);
  const stamps = fields.slice(start).filter(f => f.length >= nf - 1).map(f => tIdx.map(i => f[i]).join(' ').trim());
  const inf = inferFormat(stamps); st.time_format = inf.time_format; st.dayfirst = inf.dayfirst; notes.push(...inf.notes);
  // gap codes
  const found = new Set();
  for (const f of fields.slice(start)) for (let j = 0; j < f.length; j++) {
    if (tIdx.includes(j)) continue; const x = f[j];
    if (TEXT_GAPS.includes(x)) found.add(x);
    else if (isNum(x, st.decimal)) { const v = +(st.decimal === 'comma' ? x.replace(',', '.') : x); if (NUM_GAPS.includes(v)) found.add(String(v)); }
  }
  st.gap_values = [...found].join(', ');
  return { settings: st, preset, notes, names };
}

/* ---------- preview and whole-file scan ---------- */
function previewRows(text, cut, st, maxRows = 12) {
  const lines = linesOf(text, cut), sep = SEPS[st.sep] || ',', hl = +st.header_line || 0, start = hl + 1 + (+st.unit_rows || 0);
  const names = splitLine(lines[hl] || '', sep);
  const tcols = String(st.time_columns || '').split(',').map(s => s.trim()).filter(Boolean);
  const tIdx = (tcols.length ? tcols : [names[0]]).map(c => names.indexOf(c));
  const gaps = new Set(String(st.gap_values || '').split(',').map(s => s.trim()).filter(Boolean));
  const gapNum = new Set([...gaps].filter(g => isNum(g, 'point')).map(Number));
  const parse = stampParser(st), rows = [], kinds = names.map(() => ({ num: 0, txt: 0, gap: 0 }));
  let bad = 0, n = 0;
  for (let i = start; i < lines.length && n < 400; i++) {
    if (!lines[i].trim()) continue; n++;
    const f = splitLine(lines[i], sep), stamp = tIdx.map(j => f[j] ?? '').join(' ').trim(), t = parse(stamp);
    if (t == null) bad++;
    f.forEach((x, j) => { if (j >= kinds.length || tIdx.includes(j)) return; const kd = kinds[j];
      if (x === '' || gaps.has(x) || (isNum(x, st.decimal) && gapNum.has(+(st.decimal === 'comma' ? x.replace(',', '.') : x)))) kd.gap++; else if (isNum(x, st.decimal)) kd.num++; else kd.txt++; });
    if (rows.length < maxRows) rows.push({ t, stamp, cells: f });
  }
  return { names, tIdx, rows, kinds, bad, n };
}
function scanTimes(text, st) {
  const lines = linesOf(text, false), sep = SEPS[st.sep] || ',', hl = +st.header_line || 0, start = hl + 1 + (+st.unit_rows || 0);
  const names = splitLine(lines[hl] || '', sep), tcols = String(st.time_columns || '').split(',').map(s => s.trim()).filter(Boolean);
  const tIdx = (tcols.length ? tcols : [names[0]]).map(c => names.indexOf(c)), need = Math.max(...tIdx) + 1;
  const parse = stampParser(st), out = []; let bad = 0, badEx = '';
  for (let i = start; i < lines.length; i++) {
    const l = lines[i]; if (!l.trim()) continue;
    let f; if (sep !== 'spaces' && l.indexOf('"') < 0) { f = []; let p = 0; for (let k = 0; k < need; k++) { const q = l.indexOf(sep, p); f.push((q < 0 ? l.slice(p) : l.slice(p, q)).trim()); if (q < 0) break; p = q + 1; } } else f = splitLine(l, sep);
    const t = parse(tIdx.map(j => f[j] ?? '').join(' ').trim());
    if (t == null) { bad++; if (!badEx) badEx = `line ${i + 1}: ${l.slice(0, 60)}`; } else out.push(t);
  }
  return { times: out, bad, badEx };
}
function timeStats(times, endLabel) {
  const res = [], n = times.length;
  if (n < 2) return [{ status: 'Problem', check: 'Timestamps', result: n ? 'only one row' : 'none read' }];
  let back = 0; for (let i = 1; i < n; i++) if (times[i] < times[i - 1]) back++;
  const srt = Float64Array.from(times).sort();
  let rep = 0; const uniq = [srt[0]]; for (let i = 1; i < n; i++) { if (srt[i] === srt[i - 1]) rep++; else uniq.push(srt[i]); }
  const diffs = []; for (let i = 1; i < uniq.length; i++) diffs.push(uniq[i] - uniq[i - 1]);
  const [step, cnt] = mode(diffs);
  const span = ms => { const m = ms / 60000; return m < 120 ? `${+m.toFixed(2)} min` : m < 2880 ? `${(m / 60).toFixed(1)} h` : `${(m / 1440).toFixed(1)} days`; };
  const day = 86400000; let off = 0; const on = [];
  for (const t of uniq) { if (((t % day) + day) % day % step) off++; else on.push(t); }
  const s0 = on[0], s1 = on[on.length - 1], expected = Math.round((s1 - s0) / step) + 1, rec = on.length / expected;
  let gaps = 0, longest = 0; for (const d of diffs) if (d > step) { gaps++; longest = Math.max(longest, d - step); }
  const iso = t => new Date(t).toISOString().slice(0, 16).replace('T', ' '), pl = (k, w) => `${k.toLocaleString()} ${w}${k === 1 ? '' : 's'}`;
  res.push({ status: 'OK', check: 'Rows', result: `${n.toLocaleString()} rows`, detail: `${iso(s0)} to ${iso(s1)}` + (endLabel ? ' (before moving end-of-interval stamps back)' : '') });
  res.push({ status: cnt / diffs.length >= 0.95 ? 'OK' : 'Check', check: 'Time step', result: span(step), detail: `${(100 * cnt / diffs.length).toFixed(1)}% of intervals` });
  res.push({ status: back ? 'Check' : 'OK', check: 'Row order', result: back ? `${pl(back, 'jump')} back in time` : 'in time order' });
  res.push({ status: rep ? 'Problem' : 'OK', check: 'Repeated timestamps', result: rep ? pl(rep, 'row') : 'none', detail: rep ? 'Check time series keeps the first of each.' : '' });
  res.push({ status: off ? 'Check' : 'OK', check: 'Off-grid timestamps', result: pl(off, 'row') });
  res.push({ status: rec >= 0.9 ? 'OK' : 'Check', check: 'Data recovery', result: `${(100 * rec).toFixed(1)}%`, detail: `${pl(expected - on.length, 'missing interval')} in ${pl(gaps, 'gap')}` + (gaps ? `; the longest is ${span(longest)}` : '') });
  return res;
}

/* ---------- the wizard ---------- */
function openImport(existingId) {
  const node = existingId ? nodeById(existingId) : null;
  const W = { files: [], kind: 'file', buf: null, text: '', cut: false, det: null, st: null, scan: null, scanFor: '', notes: [] };
  if (node) { const e = edgeInto(node.id, 'path'), src = e && nodeById(e.from[0]), inp = src && RUN.inputs[src.id]; if (inp) { W.files = inp.files; W.kind = inp.kind; } }
  dialog(node ? 'Import settings' : 'Import data', (d, close) => {
    d.classList.add('wide', 'imp');
    const body = h('div', { class: 'imp-body' }), foot = h('div', { class: 'acts' });
    const fileIn = h('input', { type: 'file', class: 'sr', id: 'imp-file', accept: '.csv,.txt,.dat,.sta,.rtd,.tsv,.prn,.asc,.xlsx,.xls,text/*', onchange: ev => choose([...ev.target.files], 'file') });
    const dirIn = h('input', { type: 'file', class: 'sr', id: 'imp-dir', webkitdirectory: true, multiple: true, onchange: ev => choose([...ev.target.files], 'folder') });
    const pick = h('div', { class: 'imp-pick' },
      h('label', { class: 'btn primary', for: 'imp-file' }, 'Choose a file'), h('label', { class: 'btn', for: 'imp-dir' }, 'Choose a folder of files'), fileIn, dirIn,
      h('span', { class: 'imp-fname', id: 'imp-fname' }));
    d.append(h('p', { class: 'dc', text: 'Pick a logger, lidar or CSV export. Its format is worked out from the first part of the file and the whole file is checked for timestamp problems. Nothing leaves this browser.' }), pick, body, foot);
    d.addEventListener('dragover', ev => { ev.preventDefault(); d.classList.add('drop'); });
    d.addEventListener('dragleave', () => d.classList.remove('drop'));
    d.addEventListener('drop', ev => { ev.preventDefault(); d.classList.remove('drop'); if (ev.dataTransfer.files.length) choose([...ev.dataTransfer.files], 'file'); });

    async function choose(files, kind) {
      files = files.filter(f => !/(^|\/)\./.test(f.webkitRelativePath || f.name));
      if (!files.length) return;
      if (kind === 'folder') {
        files.sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name));
        const ext = mode(files.map(f => (/\.[^.]+$/.exec(f.name) || [''])[0].toLowerCase()))[0];
        files = files.filter(f => f.name.toLowerCase().endsWith(ext) && (f.webkitRelativePath || '').split('/').length === 2);
        W.pattern = ext ? '*' + ext : '*';
      }
      W.files = files; W.kind = kind; W.scan = null; W.scanFor = '';
      await load(true);
    }
    async function load(fresh) {
      const f = W.files[0], total = W.files.reduce((a, x) => a + x.size, 0);
      $('#imp-fname').textContent = W.kind === 'folder' ? `${(f.webkitRelativePath || '').split('/')[0]}: ${W.files.length} files, ${fmtBytes(total)}` : `${f.name}, ${fmtBytes(f.size)}`;
      if (/\.xlsx?$/i.test(f.name)) { body.textContent = ''; body.append(h('p', { class: 'note', text: 'This is an Excel workbook. Use the brightwind tool load_excel with a File path node, or save the sheet as CSV and import that.' })); foot.textContent = ''; return; }
      W.buf = await f.slice(0, SAMPLE_BYTES).arrayBuffer(); W.cut = f.size > SAMPLE_BYTES;
      const dec = decodeBytes(W.buf);
      W.text = dec.text;
      if (fresh || !W.st) {
        W.det = detectFormat(W.text, W.cut, dec.encoding);
        W.st = Object.assign({}, W.det.settings);
        if (node && !fresh) Object.assign(W.st, node.v);
        if (W.kind === 'folder') W.st.file_pattern = W.pattern;
      }
      render();
    }
    function reText() { W.text = decodeAs(W.buf, W.st.encoding); }
    let scanTimer = null;
    function render() {
      body.textContent = '';
      const st = W.st, pv = previewRows(W.text, W.cut, st), names = pv.names;
      const set = (k, v) => { st[k] = v; if (k === 'encoding') reText(); W.scan = null; render(); };
      const sel = (k, opts, lab) => h('select', { id: 'imp-' + k, 'aria-label': lab, onchange: ev => set(k, ev.target.value) }, ...opts.map(([v, t]) => h('option', { value: v, text: t, selected: String(st[k]) === v })));
      const num = (k, lab, base) => h('input', { type: 'number', min: base, id: 'imp-' + k, 'aria-label': lab, value: String((+st[k] || 0) + base), onchange: ev => set(k, String(Math.max(0, (+ev.target.value || base) - base))) });
      const txt = (k, lab, ph) => h('input', { type: 'text', id: 'imp-' + k, 'aria-label': lab, value: st[k] || '', placeholder: ph, onchange: ev => set(k, ev.target.value.trim()) });
      const tc = String(st.time_columns || '').split(',').map(s => s.trim()).filter(Boolean), t1 = tc[0] || names[0] || '', t2 = tc[1] || '';
      const setT = (a, b) => set('time_columns', (a === names[0] && !b) ? '' : [a, b].filter(Boolean).join(', '));
      const row = (lab, ctl, help) => h('div', { class: 'imp-row' }, h('label', { for: ctl.id, text: lab }), ctl, help ? h('div', { class: 'dc', text: help }) : null);
      const form = h('div', { class: 'imp-form' },
        h('div', { class: 'imp-det' }, h('span', { class: 'ov', text: 'Recognised as' }), h('strong', { text: W.det.preset })),
        row('Column separator', sel('sep', Object.keys(SEPS).map(s => [s, s]), 'Column separator')),
        row('Decimal mark', sel('decimal', [['point', 'point: 8.5'], ['comma', 'comma: 8,5']], 'Decimal mark')),
        row('Column names on line', num('header_line', 'Column names on line', 1), 'Counted from 1. Lines above it are skipped.'),
        row('Lines to skip under the names', num('unit_rows', 'Lines to skip under the names', 0), 'Units or statistics rows.'),
        row('Timestamp column', h('select', { id: 'imp-t1', 'aria-label': 'Timestamp column', onchange: ev => setT(ev.target.value, t2) }, ...names.map(n => h('option', { value: n, text: n, selected: n === t1 })))),
        row('Time in a separate column', h('select', { id: 'imp-t2', 'aria-label': 'Time column', onchange: ev => setT(t1, ev.target.value) }, h('option', { value: '', text: 'no, date and time together' }), ...names.filter(n => n !== t1).map(n => h('option', { value: n, text: n, selected: n === t2 })))),
        row('Date format', txt('time_format', 'Date format', 'empty: let pandas work it out'), '%d day, %m month, %Y year, %H hour, %M minute, %S second.'),
        st.time_format ? null : row('Day before month', h('input', { type: 'checkbox', id: 'imp-dayfirst', checked: !!st.dayfirst, onchange: ev => set('dayfirst', ev.target.checked) })),
        row('Values that mean no data', txt('gap_values', 'Gap values', 'for example -999, 9999, NAN'), 'Separated by commas. They become empty cells.'),
        row('Timestamps mark the', sel('timestamps', [['start', 'start of each interval'], ['end', 'end of each interval']], 'Timestamps mark')),
        row('Text encoding', sel('encoding', ENCODINGS.map(e => [e, e]), 'Text encoding')),
        W.kind === 'folder' ? row('Files to read', txt('file_pattern', 'Files to read', '*.csv')) : null);
      // preview table
      const tbl = h('table', { class: 'imp-tbl' });
      const kindOf = j => pv.tIdx.includes(j) ? 'time' : pv.kinds[j] ? (pv.kinds[j].txt > pv.kinds[j].num ? 'text' : 'number') : '';
      tbl.append(h('thead', {}, h('tr', {}, ...names.map((n, j) => h('th', { class: 'k-' + kindOf(j) }, h('div', { text: n }), h('small', { text: kindOf(j) + (pv.kinds[j] && pv.kinds[j].gap && !pv.tIdx.includes(j) ? ` · ${pv.kinds[j].gap} empty` : '') }))))));
      const gapSet = new Set(String(st.gap_values || '').split(',').map(s => s.trim()).filter(Boolean));
      tbl.append(h('tbody', {}, ...pv.rows.map(r => h('tr', {}, ...names.map((n, j) => { const x = r.cells[j] ?? '';
        const cls = pv.tIdx.includes(j) ? (r.t == null ? 'bad' : 'tm') : (x === '' || gapSet.has(x) || (isNum(x, st.decimal) && gapSet.has(String(+(st.decimal === 'comma' ? x.replace(',', '.') : x))))) ? 'gap' : '';
        return h('td', { class: cls, title: pv.tIdx.includes(j) && r.t != null ? new Date(r.t).toISOString().slice(0, 19).replace('T', ' ') : '', text: x }); })))));
      const parsedNote = pv.bad ? h('p', { class: 'note bad', text: `${pv.bad} of the first ${pv.n} rows have a timestamp that does not match the date format.` })
        : h('p', { class: 'dc ok', text: pv.rows[0] && pv.rows[0].t != null ? `Timestamps read: first row is ${new Date(pv.rows[0].t).toISOString().slice(0, 16).replace('T', ' ')}.` : '' });
      const notes = (W.det.notes || []).map(t => h('li', { text: t }));
      const scanBox = h('div', { class: 'imp-scan', id: 'imp-scan' });
      const right = h('div', { class: 'imp-right' }, h('div', { class: 'imp-tblwrap' }, tbl), parsedNote, notes.length ? h('ul', { class: 'imp-notes' }, ...notes) : null, h('h3', { text: W.kind === 'folder' ? 'All files: timestamp check' : 'Whole file: timestamp check' }), scanBox);
      body.append(form, right);
      foot.textContent = '';
      foot.append(h('button', { class: 'btn', onclick: close }, 'Cancel'), h('button', { class: 'btn primary', id: 'imp-apply', disabled: pv.bad === pv.n, onclick: apply }, node ? 'Update the node' : 'Add to the board'));
      // whole-file scan, debounced
      const key = JSON.stringify([W.files.map(f => f.name + f.size), st.sep, st.header_line, st.unit_rows, st.time_columns, st.time_format, st.dayfirst, st.encoding]);
      if (W.scan && W.scanFor === key) showScan(); else { scanBox.append(h('p', { class: 'dc', text: 'Checking…' })); clearTimeout(scanTimer); scanTimer = setTimeout(() => runScan(key), 150); }
    }
    let scanToken = 0;
    async function runScan(key) {
      const token = ++scanToken, total = W.files.reduce((a, x) => a + x.size, 0);
      if (total > SCAN_LIMIT) { W.scan = { skipped: true }; W.scanFor = key; showScan(); return; }
      let times = [], bad = 0, badEx = '';
      for (const f of W.files) { const r = scanTimes(decodeAs(await f.arrayBuffer(), W.st.encoding), W.st); times = times.concat(r.times); bad += r.bad; badEx = badEx || (r.bad ? `${f.name} ${r.badEx}` : ''); if (token !== scanToken) return; }
      W.scan = { stats: timeStats(times, W.st.timestamps === 'end'), bad, badEx }; W.scanFor = key; showScan();
    }
    function showScan() {
      const box = $('#imp-scan'); if (!box) return; box.textContent = '';
      if (W.scan.skipped) { box.append(h('p', { class: 'dc', text: 'The file is too large to check here. Check time series will check it when the pipeline runs.' })); return; }
      if (W.scan.bad) box.append(h('p', { class: 'note bad', text: `${W.scan.bad.toLocaleString()} rows have a timestamp that does not match the date format, for example ${W.scan.badEx}` }));
      box.append(h('ul', { class: 'imp-checks' }, ...W.scan.stats.map(r => h('li', { class: 's-' + r.status.toLowerCase() }, h('span', { class: 'dot', 'aria-label': r.status }), h('strong', { text: r.check + ': ' }), r.result, r.detail ? h('span', { class: 'dc', text: ' · ' + r.detail }) : null))));
    }
    function apply() {
      const st = Object.assign({}, W.st);
      if (W.kind !== 'folder') st.file_pattern = '*';
      const vals = {}; for (const k of Object.keys(IMPORT_DEFAULTS)) vals[k] = st[k];
      vals.file_pattern = st.file_pattern && st.file_pattern !== '*' ? st.file_pattern : '';
      const f = W.files[0], label = W.kind === 'folder' ? (f.webkitRelativePath || '').split('/')[0] : f.name;
      const inp = { kind: W.kind, files: W.files, label: W.kind === 'folder' ? `${label} (${W.files.length} files)` : label };
      let imp = node;
      if (imp) {
        Object.assign(imp.v, vals);
        let e = edgeInto(imp.id, 'path'), src = e && nodeById(e.from[0]);
        if (!src || src.t !== 'File path') { src = addNode('File path', imp.x - 280, imp.y, { v: { path: label } }); connect(src.id, 'path', imp.id, 'path'); }
        RUN.inputs[src.id] = inp;
      } else {
        const ys = S.nodes.map(n => n.y + nodeHeight(n)), x0 = S.nodes.length ? Math.min(...S.nodes.map(n => n.x)) : 0, y0 = S.nodes.length ? Math.max(...ys) + 80 : 0;
        const src = addNode('File path', x0, y0, { v: { path: label } });
        imp = addNode('Import table', x0 + 280, y0, { v: vals });
        const chk = addNode('Check time series', x0 + 560, y0, { v: { fix: 'drop_duplicates' } });
        connect(src.id, 'path', imp.id, 'path'); connect(imp.id, 'data', chk.id, 'data');
        RUN.inputs[src.id] = inp;
      }
      S.sel = { kind: 'node', id: imp.id }; close(); commit(); renderAll(); fit();
      toast(node ? 'Import settings updated.' : 'Added File path, Import table and Check time series. Wire the checked data on to your analysis.');
    }
    if (W.files.length) load(!node); else body.append(h('div', { class: 'imp-empty', text: 'Or drop a file here.' }));
  });
}
