import {
  pickStopBranches,
  pickPairedReturnBranch,
  pickIncomingBranches,
  projectOnPolyline,
  sampleBranchAtAlong,
  buildTrajectoryFromBranchAlong,
  resolveTrailDirection
} from './trajectory.js';
import {
  computeProximityPercent,
  parseDesvioHorario,
  formatGpsTimeOnly,
  distanceMeters
} from './api.js';
import { getLineColor } from './config.js';
import { tipoFromDayKeyAndDow } from './holidays.js';
import {
  formatStopName,
  formatBanderaName,
  formatPlaceName,
  formatScheduledSec,
  formatDurationSpanish
} from './text-format.js';

const modelCacheByBranches = new WeakMap(); // branches[] -> Map<`${codLinea}:${tipoDia}`, LineScheduleModel>

/**
 * Legacy compatibility export: scheduled services, turnos, and relevos are strictly immutable
 * per (codLinea, tipoDia) and are never mutated dynamically at runtime by noisy driver logins.
 */
export function ingestLearnedShiftTransitions() {
  return false;
}

// Interprovincial 904 lines (Corrientes-Chaco) operate continuous shifts with NO horarios cortados.
// Urban lines (102-109) regularly have horarios cortados (peak cars pulling in mid-morning / returning midday).
export const INTERPROVINCIAL_LINE_CODES = new Set([1037, 1038, 1039, 852]); // 904A, 904B, 904C, 902
const INTERURBAN_LINE_CODES = new Set([705, 433]); // 109C, 103D

function getBranchKey(b) {
  return `${b?.index ?? 0}:${b?.git || normalizeBandera(b?.bandera || '')}`;
}

function normalizeBanderaLegacy(str = '') {
  return String(str || '')
    .toUpperCase()
    .replace(/[º°]/g, 'O')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

export function normalizeBandera(str = '') {
  return String(str || '')
    .toUpperCase()
    .replace(/[º°]/g, 'O')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

class TripKeyMap extends Map {
  constructor() {
    super();
    this._aliases = new Map();
  }

  registerAlias(aliasKey, trip) {
    if (aliasKey && !super.has(aliasKey)) {
      this._aliases.set(aliasKey, trip);
    }
  }

  has(key) {
    if (super.has(key)) return true;
    if (this._aliases.has(key)) return true;
    const idx = typeof key === 'string' ? key.lastIndexOf('@') : -1;
    if (idx > 0) {
      const normKey = `${normalizeBandera(key.slice(0, idx))}${key.slice(idx)}`;
      if (super.has(normKey)) return true;
    }
    return false;
  }

  get(key) {
    if (super.has(key)) return super.get(key);
    if (this._aliases.has(key)) return this._aliases.get(key);
    const idx = typeof key === 'string' ? key.lastIndexOf('@') : -1;
    if (idx > 0) {
      const normKey = `${normalizeBandera(key.slice(0, idx))}${key.slice(idx)}`;
      if (super.has(normKey)) return super.get(normKey);
    }
    return undefined;
  }
}

export function parseTimeToSec(hhmmss = '') {
  const m = String(hhmmss || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3] || '0', 10);
}

export function parseGpsStampSecOfDay(raw = '') {
  const m = String(raw || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  return parseInt(m[4], 10) * 3600 + parseInt(m[5], 10) * 60 + parseInt(m[6], 10);
}

export function parseGpsStampMs(raw = '') {
  const m = String(raw || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  return Date.UTC(
    parseInt(m[3], 10),
    parseInt(m[2], 10) - 1,
    parseInt(m[1], 10),
    parseInt(m[4], 10) + 3,
    parseInt(m[5], 10),
    parseInt(m[6], 10)
  );
}

export function formatSecHHMM(sec) {
  const norm = ((Math.round(sec) % 86400) + 86400) % 86400;
  const hh = Math.floor(norm / 3600);
  const mm = Math.floor((norm % 3600) / 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function formatLapNumber(lap) {
  const val = Number(lap);
  if (!Number.isFinite(val) || val <= 0) return '';
  const whole = Math.floor(val);
  const hasHalf = Math.abs(val - whole - 0.5) < 0.01;
  if (hasHalf) return whole === 0 ? '½' : `${whole}½`;
  return String(whole);
}

export function formatLapSpoken(lap) {
  const val = Number(lap);
  if (!Number.isFinite(val) || val <= 0) return '';
  const whole = Math.floor(val);
  const hasHalf = Math.abs(val - whole - 0.5) < 0.01;
  if (hasHalf) return whole === 0 ? 'media' : `${whole} y media`;
  return String(whole);
}

export function formatShiftLaps(laps) {
  const val = Number(laps);
  if (!Number.isFinite(val) || val <= 0) return '';
  const whole = Math.floor(val);
  const hasHalf = Math.abs(val - whole - 0.5) < 0.01;
  if (hasHalf) {
    return whole === 0 ? '½ vuelta' : `${whole}½ vueltas`;
  }
  return `${whole} ${whole === 1 ? 'vuelta' : 'vueltas'}`;
}

export function formatShiftLapsSpoken(laps) {
  const val = Number(laps);
  if (!Number.isFinite(val) || val <= 0) return '';
  const whole = Math.floor(val);
  const hasHalf = Math.abs(val - whole - 0.5) < 0.01;
  if (hasHalf) {
    return whole === 0 ? 'media vuelta' : `${whole} y media vueltas`;
  }
  return `${whole} ${whole === 1 ? 'vuelta' : 'vueltas'}`;
}

export function formatDesvioFromSec(sec = 0) {
  const s = Math.round(sec || 0);
  if (Math.abs(s) < 10) return '00:00';
  const sign = s >= 0 ? '+' : '-';
  const abs = Math.abs(s);
  const mm = Math.floor(abs / 60);
  const ss = abs % 60;
  return `${sign}${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

/**
 * Formatea un desvío horario al segundo exacto (sin zona muerta de 10 s), ideal para Modo Chofer en tiempo real.
 */
export function formatExactDesvioFromSec(sec = 0) {
  const s = Math.round(sec || 0);
  if (s === 0) return '00:00';
  const sign = s > 0 ? '+' : '-';
  const abs = Math.abs(s);
  const mm = Math.floor(abs / 60);
  const ss = abs % 60;
  return `${sign}${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

export function buildExactDesvioObj(sec = 0) {
  const s = Math.max(-5400, Math.min(3600, Math.round(Number(sec) || 0)));
  const label = formatExactDesvioFromSec(s);
  let status = 'ok';
  if (s > 180) status = 'ahead';
  else if (s < -180) status = 'late';
  return {
    raw: label,
    status,
    label,
    shortLabel: label,
    sign: s > 0 ? '+' : s < 0 ? '-' : '=',
    minutes: s / 60,
    seconds: s,
    source: 'driver_phone_gps'
  };
}

const PLACE_ACCENTS = {
  COLON: 'Colón',
  RIO: 'Río',
  PARANA: 'Paraná',
  PERICHON: 'Perichón',
  PIRAYUI: 'Pirayuí',
  YECOHA: 'Yecohá',
  FERRE: 'Ferré',
  MAIPU: 'Maipú',
  IBANEZ: 'Ibáñez',
  TUCUMAN: 'Tucumán',
  CORDOBA: 'Córdoba',
  JOSE: 'José',
  AGUSTIN: 'Agustín',
  HIPOLITO: 'Hipólito',
  MARTIN: 'Martín'
};

const PLACE_KEEP_UPPER = new Set(['UNNE', 'ERSA', 'S/N']);
const PLACE_LOWER_WORDS = new Set(['de', 'del', 'la', 'las', 'los', 'el', 'y', 'a', 'x']);

export function cleanTerminalPlace(raw = '') {
  let s = String(raw || '')
    .trim()
    .replace(/\s*-\s*CORRIENTES$/i, '')
    .replace(/\b(?:IDA|VTA|VUELTA)\s*$/i, '')
    .replace(/\s+/g, ' ')
    .replace(/^EL\s+/i, '')
    .replace(/^B[°º]\s*/i, 'Bº ')
    .replace(/^B\s+(?=\d)/i, 'Bº ')
    .trim();
  if (!s) return '';

  const up = s.toUpperCase();
  if (up === 'SANTA ANA-INGENIO' || up === 'INGENIO-SANTA ANA') return 'Ingenio (Santa Ana)';
  if (up === 'Bº 40 VIV.-SAN ROQUE') return 'Bº 40 Viv.';
  if (up === 'Bº MONTAÑA') return 'Bº Dr. Montaña';
  if (up === 'L BRAVA') return 'Bº Laguna Brava';
  if (up === '1000 VIV. SANTA CRUZ') return 'Bº 1000 Viv. (Santa Cruz)';

  return s
    .split(' ')
    .map((w, idx) => {
      if (!w) return '';
      if (w === 'Bº') return 'Bº';
      const wUp = w.toUpperCase();
      if (PLACE_ACCENTS[wUp]) return PLACE_ACCENTS[wUp];
      if (PLACE_KEEP_UPPER.has(wUp)) return wUp;
      if (wUp === 'CTES' || wUp === 'CTES.') return 'Corrientes';
      if (wUp === 'RCIA' || wUp === 'RCIA.') return 'Resistencia';
      if (wUp === 'VIV.' || wUp === 'VIV') return 'Viv.';
      if (wUp === 'DR.' || wUp === 'DR') return 'Dr.';
      if (wUp === 'AV.' || wUp === 'AV') return 'Av.';
      if (wUp === 'GRAL.' || wUp === 'GRAL') return 'Gral.';
      if (wUp === 'P.') return 'P.';
      if (wUp === 'T.') return 'T.';
      const low = w.toLowerCase();
      if (idx > 0 && PLACE_LOWER_WORDS.has(low)) return low;
      return low.replace(/(^|[-/])([a-záéíóúñ])/g, (_, sep, ch) => sep + ch.toUpperCase());
    })
    .join(' ');
}

export function parseBranchEndpoints(branchOrBandera) {
  const branchObj = branchOrBandera && typeof branchOrBandera === 'object' ? branchOrBandera : null;
  const raw = String(branchObj ? branchObj.bandera || '' : branchOrBandera || '').trim();
  const ordered = branchObj?.orderedStops || [];
  const fallbackFirst = ordered[0] ? cleanTerminalPlace(ordered[0].descripcion || ordered[0].id) : '';
  const fallbackLast = ordered.length ? cleanTerminalPlace(ordered[ordered.length - 1].descripcion || ordered[ordered.length - 1].id) : '';

  if (!raw) {
    return { from: fallbackFirst, to: fallbackLast };
  }

  const up = raw.toUpperCase().replace(/\s+/g, ' ').trim();
  const m904 = up.match(/^(UNNE|PUERTO)\s+(UNNE|PUERTO)\b/);
  if (m904) {
    const map904 = (k) => (k === 'UNNE' ? 'UNNE Resistencia' : 'Puerto');
    return { from: map904(m904[1]), to: map904(m904[2]) };
  }

  if (up.includes(',')) {
    const parts = up
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      const first = parts[0].split(/\s*-\s*/)[0];
      const last = parts[parts.length - 1].split(/\s*-\s*/).pop();
      const fClean = cleanTerminalPlace(first);
      let lClean = cleanTerminalPlace(last);
      if (lClean === 'Terminal' && up.includes('RCIA')) lClean = 'Terminal Resistencia';
      if (lClean === 'Facultad' && up.includes('RCIA')) lClean = 'Facultad Resistencia';
      return { from: fClean || fallbackFirst, to: lClean || fallbackLast };
    }
  }

  if (/^(FAC|PUERTO\s+CTES)/.test(up) && up.split('-').length >= 3) {
    const segs = up.split('-').map((x) => x.trim());
    const normFac = (x) => (x.startsWith('FAC') ? 'Facultad Resistencia' : cleanTerminalPlace(x));
    return { from: normFac(segs[0]) || fallbackFirst, to: normFac(segs[segs.length - 1]) || fallbackLast };
  }

  const wordSep = up.match(/^(.+?)\s+(?:HACIA\s+EL|HACIA|AL|A)\s+(.+)$/);
  if (wordSep) {
    return {
      from: cleanTerminalPlace(wordSep[1]) || fallbackFirst,
      to: cleanTerminalPlace(wordSep[2]) || fallbackLast
    };
  }

  if (up.includes(' - ')) {
    const segs = up
      .split(' - ')
      .map((x) => x.trim())
      .filter(Boolean);
    if (segs.length >= 2) {
      return {
        from: cleanTerminalPlace(segs[0]) || fallbackFirst,
        to: cleanTerminalPlace(segs[segs.length - 1]) || fallbackLast
      };
    }
  }

  if (up.includes('-')) {
    const segs = up
      .split('-')
      .map((x) => x.trim())
      .filter(Boolean);
    if (segs.length >= 2) {
      return {
        from: cleanTerminalPlace(segs[0]) || fallbackFirst,
        to: cleanTerminalPlace(segs[segs.length - 1]) || fallbackLast
      };
    }
  }

  return {
    from: fallbackFirst || cleanTerminalPlace(raw),
    to: fallbackLast || cleanTerminalPlace(raw)
  };
}

function resolveTripEndpoints(branch, realPts = []) {
  const ep = parseBranchEndpoints(branch);
  const stops = branch?.orderedStops || [];
  const firstReal = realPts[0] || null;
  const lastReal = realPts.length ? realPts[realPts.length - 1] : null;
  const firstStopObj = (firstReal?.stopId && stops.find((s) => s.id === firstReal.stopId)) || stops[0] || null;
  const lastStopObj = (lastReal?.stopId && stops.find((s) => s.id === lastReal.stopId)) || (stops.length ? stops[stops.length - 1] : null);

  const startsMid =
    Boolean(firstReal && stops.length && firstReal.along > (stops[0].along || 0) + 400 && firstStopObj?.descripcion);
  const endsMid =
    Boolean(
      lastReal &&
        stops.length &&
        lastReal.along < (stops[stops.length - 1].along || 0) - 400 &&
        lastStopObj?.descripcion
    );

  return {
    originPlace: startsMid ? cleanTerminalPlace(firstStopObj.descripcion) : ep.from || cleanTerminalPlace(firstStopObj?.descripcion || ''),
    destPlace: endsMid ? cleanTerminalPlace(lastStopObj.descripcion) : ep.to || cleanTerminalPlace(lastStopObj?.descripcion || ''),
    originStopId: firstStopObj?.id || firstReal?.stopId || '',
    originStopDesc: firstStopObj?.descripcion || '',
    destStopId: lastStopObj?.id || lastReal?.stopId || '',
    destStopDesc: lastStopObj?.descripcion || ''
  };
}

export const SERVICE_DAY_CUTOFF_SEC = 3 * 3600; // 03:00 AM (0 buses operate between 02:00 and 04:25 AM across Corrientes)

export function toServiceSec(sec) {
  if (!Number.isFinite(sec)) return sec;
  return sec >= 0 && sec < SERVICE_DAY_CUTOFF_SEC ? sec + 86400 : sec;
}

export function getArgentinaSecOfDay(date = new Date()) {
  const art = new Date(date.getTime() - 3 * 3600 * 1000);
  return art.getUTCHours() * 3600 + art.getUTCMinutes() * 60 + art.getUTCSeconds() + art.getUTCMilliseconds() / 1000;
}

// Service day key rolls over at 03:00 AM ART (UTC-6 shift) so 00:00-02:59 stays in the night's service
// and 03:00 AM starts a 100% clean day with zero previous-day driver/bus leakage.
export function getArgentinaDayKey(date = new Date()) {
  const serviceArt = new Date(date.getTime() - (3 * 3600 + SERVICE_DAY_CUTOFF_SEC) * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${serviceArt.getUTCFullYear()}-${pad(serviceArt.getUTCMonth() + 1)}-${pad(serviceArt.getUTCDate())}`;
}

export function getArgentinaServiceTipo(date = new Date()) {
  const serviceArt = new Date(date.getTime() - (3 * 3600 + SERVICE_DAY_CUTOFF_SEC) * 1000);
  return tipoFromDayKeyAndDow(serviceArt.toISOString().slice(0, 10), serviceArt.getUTCDay());
}

export const GPS_SILENT_DESVIO_SEC = 180; // 3 min sin novedad GPS -> simular con último desvío horario visto
export const GPS_SILENT_PUNCTUAL_SEC = 300; // 5 min sin novedad GPS -> simular estrictamente puntual (00:00) según horario programado

/**
 * Gradual, physically realistic deviation recovery after a bus loses GPS or goes offline:
 *  - A late bus (initialOffsetSec < 0) stays late and recovers gently (~4.8 s per real minute, i.e. 1.08x speed)
 *  - An early bus (initialOffsetSec > 0) stays ahead and eases gently (~3.6 s per real minute, i.e. 0.94x speed)
 * Note: once >= 5 min (GPS_SILENT_PUNCTUAL_SEC) elapse without GPS, simulation switches strictly to 00:00 punctual schedule!
 */
export function computeGradualOffsetSec(initialOffsetSec = 0, elapsedSec = 0) {
  const init = Number.isFinite(initialOffsetSec) ? initialOffsetSec : 0;
  const el = Math.max(0, Number.isFinite(elapsedSec) ? elapsedSec : 0);
  if (init < 0) {
    return Math.min(0, init + el * 0.08);
  }
  if (init > 0) {
    return Math.max(0, init - el * 0.06);
  }
  return 0;
}

/**
 * Checks whether `requestedTipo` has scheduled departures in a line's timetable archive.
 * Does NOT fall back to `habil` when `sabado`/`domingo` is empty, because lines like 109B
 * genuinely do not operate on Saturdays, Sundays, or holidays (avoiding phantom events/trips).
 */
export function resolveAvailableTipoDia(horariosFile, requestedTipo = 'habil') {
  const paradas = horariosFile?.paradas;
  if (!paradas || typeof paradas !== 'object') return null;

  for (const entry of Object.values(paradas)) {
    if (Array.isArray(entry?.[requestedTipo]) && entry[requestedTipo].length > 0) {
      return { tipo: requestedTipo, exact: true };
    }
  }
  // Vacaciones aún no archivadas para esta línea: se usa el diagrama hábil hasta que se escanee.
  if (requestedTipo === 'vacaciones') {
    for (const entry of Object.values(paradas)) {
      if (Array.isArray(entry?.habil) && entry.habil.length > 0) return { tipo: 'habil', exact: false };
    }
  }
  return null;
}

function formatSecToHHMMSS(sec) {
  const norm = ((Math.round(sec) % 86400) + 86400) % 86400;
  const hh = Math.floor(norm / 3600);
  const mm = Math.floor((norm % 3600) / 60);
  const ss = norm % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(hh)}:${pad(mm)}:${pad(ss)}`;
}

function resolveBanderaIdxInArchive(banderas = [], rawBandera = '') {
  if (!rawBandera || !Array.isArray(banderas) || banderas.length === 0) return -1;
  const nb = normalizeBandera(rawBandera);
  if (!nb) return -1;
  for (let i = 0; i < banderas.length; i++) {
    const ab = normalizeBandera(banderas[i]);
    if (ab && (ab === nb || ab.includes(nb) || nb.includes(ab))) return i;
  }
  return -1;
}

function extractArchiveStopSecs(rawList = [], filterBandIdx = -1) {
  const secs = [];
  for (const raw of rawList || []) {
    const [timeStr, idxStr = '0'] = String(raw).split('|');
    const bIdx = Number(idxStr) || 0;
    if (filterBandIdx >= 0 && bIdx !== filterBandIdx) continue;
    const s = parseTimeToSec(timeStr);
    if (s !== null) secs.push(toServiceSec(s));
  }
  secs.sort((a, b) => a - b);
  return secs;
}

function hasCloseTime(sortedSecs, targetSec, tolSec = 90) {
  let lo = 0;
  let hi = sortedSecs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const diff = sortedSecs[mid] - targetSec;
    if (Math.abs(diff) <= tolSec) return Math.abs(diff);
    if (diff < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return Infinity;
}

/**
 * Resolves the effective schedule for a line on a specific service day using accumulated
 * live SOAP observations (non-destructive, refreshed every 10 min by the Worker):
 *  1. If live SOAP matches an archived diagram (e.g. holiday Monday running 'domingo'),
 *     returns that full-line diagram overlaid with any extra live SOAP trips.
 *  2. If live SOAP has a custom schedule not matching habil/sabado/domingo, projects the
 *     live anchor-stop departures across all route stops using archived travel-time deltas.
 *  3. If live SOAP proves a line has 0 service across scanned daytime windows (e.g. 109B on
 *     a holiday), returns an empty no-service schedule instead of falling back to habil.
 */
export function resolveLiveHorariosForDay(archiveFile, liveLineData, fallbackTipo = 'habil', dayKey = '') {
  const baseResult = {
    horariosFile: archiveFile,
    tipoDia: fallbackTipo,
    mode: 'archive',
    matchedTipo: fallbackTipo,
    isLiveOverride: false,
    liveCount: 0,
    lastScanAt: 0,
    labelOverride: ''
  };
  if (!archiveFile || !liveLineData || typeof liveLineData !== 'object') return baseResult;

  const liveStopsObj = liveLineData.stops && typeof liveLineData.stops === 'object' ? liveLineData.stops : {};
  const banderas = Array.isArray(archiveFile.banderas) ? [...archiveFile.banderas] : [];
  const paradasMap = archiveFile.paradas || {};
  const windowHours = Array.isArray(liveLineData.windowHours) ? liveLineData.windowHours : [];
  const windowsScanned = Number(liveLineData.windowsScanned) || 0;
  const lastScanAt = Number(liveLineData.lastScanAt) || 0;

  // Parse all live SOAP entries per stop
  const liveByStop = new Map(); // stopId -> [{ hora, sec, bandera, bIdx }]
  let totalLiveItems = 0;
  for (const [rawStopId, rawList] of Object.entries(liveStopsObj)) {
    const stopId = String(rawStopId || '').trim().toUpperCase();
    if (!stopId || !Array.isArray(rawList) || rawList.length === 0) continue;
    const parsed = [];
    const seen = new Set();
    for (const raw of rawList) {
      const [horaPart, ...bandParts] = String(raw).split('|');
      const secRaw = parseTimeToSec(horaPart);
      if (secRaw === null) continue;
      const bandera = bandParts.join('|').trim();
      const bIdx = resolveBanderaIdxInArchive(banderas, bandera);
      const hora = horaPart.length === 5 ? `${horaPart}:00` : horaPart.slice(0, 8);
      const k = `${hora}|${bIdx >= 0 ? bIdx : bandera}`;
      if (seen.has(k)) continue;
      seen.add(k);
      parsed.push({ hora, sec: toServiceSec(secRaw), bandera, bIdx });
    }
    if (parsed.length > 0) {
      parsed.sort((a, b) => a.sec - b.sec);
      liveByStop.set(stopId, parsed);
      totalLiveItems += parsed.length;
    }
  }

  // Case 0: Scanned >= 5 daytime 2h windows and SOAP returned 0 departures (e.g. 109B on holiday)
  const daytimeHours = windowHours.filter((h) => h >= 6 && h <= 18);
  if (totalLiveItems === 0) {
    if (daytimeHours.length >= 5) {
      const inDaytimeWin = (sec) => {
        const hh = Math.floor((sec % 86400) / 3600);
        return daytimeHours.some((wh) => hh >= wh && hh < wh + 2);
      };
      let fallbackExpected = 0;
      let domingoExpected = 0;
      for (const entry of Object.values(paradasMap)) {
        for (const s of extractArchiveStopSecs(entry?.[fallbackTipo])) {
          if (inDaytimeWin(s)) fallbackExpected++;
        }
        for (const s of extractArchiveStopSecs(entry?.domingo)) {
          if (inDaytimeWin(s)) domingoExpected++;
        }
      }
      if (fallbackExpected >= 4 && domingoExpected === 0) {
        return {
          horariosFile: { ...archiveFile, paradas: {}, _liveSig: `nosrv:${dayKey}:${daytimeHours.length}` },
          tipoDia: 'domingo',
          mode: 'live-no-service',
          matchedTipo: 'domingo',
          isLiveOverride: true,
          liveCount: 0,
          lastScanAt,
          labelOverride: 'Sin servicio'
        };
      }
    }
    return { ...baseResult, lastScanAt };
  }

  // Score each archived diagram ('habil' | 'vacaciones' | 'sabado' | 'domingo') against live SOAP observations
  const candidates = ['habil', 'vacaciones', 'sabado', 'domingo'];
  const scores = {};
  const inScannedWindows = (sec) => {
    if (windowHours.length === 0) return false;
    const hh = Math.floor((sec % 86400) / 3600);
    return windowHours.some((wh) => hh >= wh && hh < wh + 2);
  };

  // Count daytime (03:00-23:59) live observations: SmartMovePro switches day-type strictly at 00:00
  // calendar midnight (not 03:00 AM), so 00:00-02:59 of the next morning can reflect the NEXT day's diagram!
  let daytimeLiveTotal = 0;
  for (const items of liveByStop.values()) {
    for (const it of items) {
      if (it.sec < 86400) daytimeLiveTotal++;
    }
  }
  const ignorePostMidnightInScore = daytimeLiveTotal >= 3;

  for (const tipo of candidates) {
    let liveMatched = 0;
    let liveExact = 0;
    let liveChecked = 0;
    let archInSpan = 0;
    let archMatched = 0;

    for (const [stopId, liveItems] of liveByStop.entries()) {
      const archEntry = paradasMap[stopId];
      if (!archEntry) continue;
      const archAllSecs = extractArchiveStopSecs(archEntry[tipo]);
      const scoreLiveItems = ignorePostMidnightInScore
        ? liveItems.filter((x) => x.sec < 86400)
        : liveItems;
      if (scoreLiveItems.length === 0) continue;
      const liveSecs = scoreLiveItems.map((x) => x.sec);
      const minL = liveSecs[0] - 120;
      const maxL = liveSecs[liveSecs.length - 1] + 120;

      for (const it of scoreLiveItems) {
        liveChecked++;
        const archForBand = it.bIdx >= 0 ? extractArchiveStopSecs(archEntry[tipo], it.bIdx) : archAllSecs;
        const poolSecs = archForBand.length > 0 ? archForBand : archAllSecs;
        const dist = hasCloseTime(poolSecs, it.sec, 90);
        if (dist <= 90) {
          liveMatched++;
          if (dist <= 15) liveExact++;
        }
      }

      if (archAllSecs.length > 0) {
        for (const aSec of archAllSecs) {
          if (ignorePostMidnightInScore && aSec >= 86400) continue;
          const covered = windowHours.length >= 2 ? inScannedWindows(aSec) : aSec >= minL && aSec <= maxL;
          if (!covered) continue;
          archInSpan++;
          if (hasCloseTime(liveSecs, aSec, 90) <= 90) archMatched++;
        }
      }
    }

    if (liveChecked === 0) {
      scores[tipo] = 0;
      continue;
    }
    const precision = liveMatched / liveChecked;
    const exactBonus = (liveExact / liveChecked) * 0.03;
    const recall = archInSpan >= 2 ? archMatched / archInSpan : precision;
    const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    scores[tipo] = f1 + exactBonus;
  }

  let bestTipo = fallbackTipo;
  let bestScore = scores[fallbackTipo] || 0;
  for (const tipo of candidates) {
    if ((scores[tipo] || 0) > bestScore) {
      bestScore = scores[tipo] || 0;
      bestTipo = tipo;
    }
  }
  // Tie-breakers: prefer fallbackTipo if nearly tied; on weekday holiday when sabado==domingo, prefer domingo
  if (Math.abs((scores[fallbackTipo] || 0) - bestScore) <= 0.025) {
    bestTipo = fallbackTipo;
    bestScore = scores[fallbackTipo] || 0;
  } else if (
    (fallbackTipo === 'habil' || fallbackTipo === 'vacaciones') &&
    bestTipo === 'sabado' &&
    Math.abs((scores.domingo || 0) - bestScore) <= 0.025
  ) {
    bestTipo = 'domingo';
    bestScore = scores.domingo || 0;
  }

  // Case 1: High-confidence match to an existing archived diagram (e.g. holiday running domingo).
  // Return the intact, synchronized archive diagram WITHOUT injecting single-stop live extras:
  // SmartMovePro switches diagrams at 00:00 calendar midnight (e.g. 00:39:36 vs 00:44:42 on 904C),
  // and appending an anchor-stop time on top of the archive creates phantom duplicate trips and
  // spurious half-lap Turnos (e.g. "T3 00:29-01:19"). Truly custom schedules fall through to Case 2.
  if (bestScore >= 0.72) {
    const isOverride = bestTipo !== fallbackTipo;
    const tipoName = bestTipo === 'domingo' ? 'Domingo / Feriado' : bestTipo === 'sabado' ? 'Sábado' : bestTipo === 'vacaciones' ? 'Vacaciones' : 'Lun–Vie';
    return {
      horariosFile: archiveFile,
      tipoDia: bestTipo,
      mode: 'live-matched',
      matchedTipo: bestTipo,
      isLiveOverride: isOverride,
      liveCount: totalLiveItems,
      lastScanAt,
      labelOverride: isOverride ? tipoName : ''
    };
  }

  // Case 2: Custom live SOAP timetable (doesn't match habil/vacaciones/sabado/domingo) -> project across all stops
  if (totalLiveItems >= 4 || windowsScanned >= 4) {
    const customTipo = `live_${dayKey || 'hoy'}`;
    const synthParadas = {};
    const numBanderas = Math.max(1, banderas.length);

    for (let bi = 0; bi < numBanderas; bi++) {
      // Pick the live anchor stop with the most observations for this bandera
      let anchorId = null;
      let anchorItems = [];
      for (const [stopId, items] of liveByStop.entries()) {
        const matching = items.filter((it) => it.bIdx === bi || (numBanderas === 1 && it.bIdx < 0));
        if (matching.length > anchorItems.length && paradasMap[stopId]) {
          anchorId = stopId;
          anchorItems = matching;
        }
      }
      if (!anchorId || anchorItems.length === 0) continue;

      // Pick the richest archived diagram at anchorId (preferring fallbackTipo) to measure median travel-time deltas
      let refTipo = fallbackTipo;
      let refAnchorSecs = extractArchiveStopSecs(paradasMap[anchorId]?.[fallbackTipo], bi);
      for (const t of candidates) {
        const s = extractArchiveStopSecs(paradasMap[anchorId]?.[t], bi);
        if (s.length > refAnchorSecs.length) {
          refTipo = t;
          refAnchorSecs = s;
        }
      }
      if (refAnchorSecs.length === 0) continue;

      for (const [stopId, entry] of Object.entries(paradasMap)) {
        const refStopSecs = extractArchiveStopSecs(entry?.[refTipo], bi);
        if (refStopSecs.length === 0) continue;

        let targetSecs;
        const directLive = liveByStop.get(stopId)?.filter((it) => it.bIdx === bi || (numBanderas === 1 && it.bIdx < 0));
        if (directLive && directLive.length >= Math.max(2, Math.floor(anchorItems.length * 0.6))) {
          targetSecs = directLive.map((it) => it.sec);
        } else {
          // Compute median travel-time delta between stopId and anchorId
          const deltas = [];
          for (const aSec of refAnchorSecs) {
            let bestD = null;
            for (const sSec of refStopSecs) {
              const d = sSec - aSec;
              if (Math.abs(d) <= 5400 && (bestD === null || Math.abs(d) < Math.abs(bestD))) {
                bestD = d;
              }
            }
            if (bestD !== null) deltas.push(bestD);
          }
          if (deltas.length === 0) continue;
          deltas.sort((a, b) => a - b);
          const medDelta = deltas[Math.floor(deltas.length / 2)];
          targetSecs = anchorItems.map((it) => it.sec + medDelta);
        }

        if (!synthParadas[stopId]) synthParadas[stopId] = { ...entry, [customTipo]: [] };
        for (const sec of targetSecs) {
          const hhmmss = formatSecToHHMMSS(sec);
          synthParadas[stopId][customTipo].push(bi ? `${hhmmss}|${bi}` : hhmmss);
        }
      }
    }

    for (const st of Object.values(synthParadas)) {
      if (Array.isArray(st[customTipo])) {
        st[customTipo] = Array.from(new Set(st[customTipo])).sort();
      }
    }

    if (Object.keys(synthParadas).length > 0) {
      return {
        horariosFile: {
          ...archiveFile,
          paradas: synthParadas,
          _liveSig: `c:${dayKey}:${totalLiveItems}:${lastScanAt}`
        },
        tipoDia: customTipo,
        mode: 'live-custom',
        matchedTipo: customTipo,
        isLiveOverride: true,
        liveCount: totalLiveItems,
        lastScanAt,
        labelOverride: 'Horario especial'
      };
    }
  }

  return { ...baseResult, liveCount: totalLiveItems, lastScanAt };
}

/**
 * Reconstructs all monotonic scheduled trips on a single route branch using every stop's
 * exact HH:MM:SS timetable entries from `docs/data/horarios/<codLinea>.json`.
 */
function reconstructBranchTrips(branch, horariosFile, tipoDia) {
  const banderas = Array.isArray(horariosFile?.banderas) ? horariosFile.banderas : [];
  const normBranchBandera = normalizeBandera(branch.bandera);
  const normBranchBanderaLegacy = normalizeBanderaLegacy(branch.bandera);
  const paradasMap = horariosFile?.paradas || {};

  const matchingBanderaIdx = new Set();
  banderas.forEach((b, idx) => {
    const nb = normalizeBandera(b);
    if (nb && normBranchBandera && (nb === normBranchBandera || nb.includes(normBranchBandera) || normBranchBandera.includes(nb))) {
      matchingBanderaIdx.add(idx);
    }
  });

  const stopSchedules = [];
  const seenStopId = new Set();
  for (const st of branch.orderedStops || []) {
    if (seenStopId.has(st.id)) continue;
    const rawList = paradasMap[st.id]?.[tipoDia];
    if (!Array.isArray(rawList) || rawList.length === 0) continue;

    const times = [];
    for (const raw of rawList) {
      const [timeStr, idxStr = '0'] = String(raw).split('|');
      const bIdx = Number(idxStr);
      if (matchingBanderaIdx.size > 0 && !matchingBanderaIdx.has(bIdx)) continue;
      const rawSec = parseTimeToSec(timeStr);
      if (rawSec !== null) times.push(toServiceSec(rawSec));
    }
    if (times.length === 0) continue;
    times.sort((a, b) => a - b);
    seenStopId.add(st.id);
    stopSchedules.push({ stopId: st.id, along: st.along, times });
  }

  if (stopSchedules.length === 0) return [];

  const trips = [];
  for (let sIdx = 0; sIdx < stopSchedules.length; sIdx++) {
    const st = stopSchedules[sIdx];
    const usedTrips = new Set();

    for (const rawSec of st.times) {
      let bestTrip = null;
      let bestScore = Infinity;

      for (const tr of trips) {
        if (usedTrips.has(tr)) continue;
        const last = tr.points[tr.points.length - 1];
        if (last.sIdx >= sIdx) continue;

        let sec = rawSec;
        if (last.sec >= 21 * 3600 && sec < 3 * 3600) {
          sec += 86400;
        }

        const dt = sec - last.sec;
        const dist = Math.max(0, st.along - last.along);
        const expectedDt = dist / 5.3;
        const maxDt = Math.max(270, dist / 1.15 + 210);
        if (dt < -25 || dt > maxDt) continue;

        const score = Math.abs(dt - expectedDt);
        if (score < bestScore) {
          bestScore = score;
          bestTrip = { tr, sec };
        }
      }

      if (bestTrip) {
        const last = bestTrip.tr.points[bestTrip.tr.points.length - 1];
        const safeSec = Math.max(last.sec + 1, bestTrip.sec);
        bestTrip.tr.points.push({ sIdx, stopId: st.stopId, along: st.along, sec: safeSec, rawSec: bestTrip.sec });
        usedTrips.add(bestTrip.tr);
      } else {
        trips.push({
          branch,
          points: [{ sIdx, stopId: st.stopId, along: st.along, sec: rawSec, rawSec }]
        });
      }
    }
  }

  const validTrips = trips.filter((tr) => tr.points.length >= 2 || stopSchedules.length === 1);
  const finalized = [];
  const usedKeys = new Set();

  for (const tr of validTrips) {
    const pts = tr.points;
    const first = pts[0];
    const last = pts[pts.length - 1];
    const avgSpeed =
      pts.length >= 2 && last.sec > first.sec
        ? Math.max(2.5, Math.min(22, (last.along - first.along) / (last.sec - first.sec)))
        : 5.5;

    // Terminal approach/tail deadheads move faster than stop-congested downtown averages,
    // preventing artificial endpoint overlaps on immediate-turnaround cabeceras (e.g. 103A).
    const headSpd = Math.max(avgSpeed, 6.5);
    const tailSpd = Math.max(avgSpeed, 7.0);

    const headOffset = typeof branch.connectorHeadLen === 'number' ? branch.connectorHeadLen : 0;
    const rawFirstAlong = Math.max(0, first.along - headOffset);
    const rawStartSec = rawFirstAlong > 25 ? first.sec - rawFirstAlong / headSpd : first.sec;

    const fullPts = pts.map((p) => ({ stopId: p.stopId, along: p.along, sec: p.sec }));
    if (first.along > 25) {
      if (rawFirstAlong > 25) {
        fullPts.unshift({ stopId: null, along: 0, sec: first.sec - rawFirstAlong / headSpd });
      } else {
        const nextStopSec = fullPts.length >= 2 ? fullPts[1].sec : first.sec + 600;
        const maxRoll = Math.max(1, (nextStopSec - first.sec) * 0.25);
        const rollSec = Math.min(Math.max(2, first.along / 12), maxRoll);
        fullPts[0] = { ...fullPts[0], sec: first.sec + rollSec };
        fullPts.unshift({ stopId: null, along: 0, sec: first.sec });
      }
    }
    if (branch.totalLen - last.along > 25) {
      const endSec = last.sec + (branch.totalLen - last.along) / tailSpd;
      fullPts.push({ stopId: null, along: branch.totalLen, sec: endSec });
    }

    const startSec = fullPts[0].sec;
    const endSec = fullPts[fullPts.length - 1].sec;
    const stopTimeMap = new Map();
    const rawStopTimeMap = new Map();
    for (const p of pts) {
      if (p.stopId) {
        stopTimeMap.set(p.stopId, p.sec);
        rawStopTimeMap.set(p.stopId, p.rawSec ?? p.sec);
      }
    }

    let suffix = `@${formatSecHHMM(rawStartSec)}`;
    let tripKey = `${normBranchBandera}${suffix}`;
    if (usedKeys.has(tripKey)) {
      suffix = `@${formatSecHHMM(rawStartSec)}:${Math.round(rawStartSec % 60)}`;
      tripKey = `${normBranchBandera}${suffix}`;
    }
    usedKeys.add(tripKey);
    const legacyTripKey =
      normBranchBanderaLegacy && normBranchBanderaLegacy !== normBranchBandera
        ? `${normBranchBanderaLegacy}${suffix}`
        : '';

    const tripEnds = resolveTripEndpoints(branch, pts);

    finalized.push({
      tripKey,
      legacyTripKey,
      branch,
      points: fullPts,
      startSec,
      endSec,
      stopTimeMap,
      rawStopTimeMap,
      originPlace: tripEnds.originPlace,
      destPlace: tripEnds.destPlace,
      originStopId: tripEnds.originStopId,
      originStopDesc: tripEnds.originStopDesc,
      destStopId: tripEnds.destStopId,
      destStopDesc: tripEnds.destStopDesc,
      prevTrip: null,
      nextTrip: null,
      layoverFromPrevSec: null,
      linkConfidence: 'none'
    });
  }

  finalized.sort((a, b) => a.startSec - b.startSec);
  return finalized;
}

/**
 * Estimates a cabecera's true scheduled rest/layover duration using mutually-isolated turnarounds
 * (where only 1 arrival precedes a departure's first feasible slot, plus the first arrival of the day).
 * Immune to peak-hour headway < layover corruption (e.g. 904B, 105A, 103B) and morning pull-outs (102B, 105B).
 */
function estimateTypicalTerminalLayover(arrivals, departures, longLayoverMode) {
  if (!arrivals.length || !departures.length) return longLayoverMode ? 600 : 300;
  const maxProbe = longLayoverMode ? 55 * 60 : 28 * 60;
  const isolated = [];

  for (let i = 0; i < arrivals.length; i++) {
    const arr = arrivals[i];
    let firstDep = null;
    for (let j = 0; j < departures.length; j++) {
      const lay = departures[j].startSec - arr.endSec;
      if (lay >= -120 && lay <= maxProbe) {
        firstDep = departures[j];
        break;
      }
    }
    if (!firstDep) continue;

    let arrCount = 0;
    for (let k = 0; k < arrivals.length; k++) {
      const lay = firstDep.startSec - arrivals[k].endSec;
      if (lay >= -120 && lay <= maxProbe) arrCount++;
    }
    const lay = firstDep.startSec - arr.endSec;
    if (arrCount === 1 || i === 0) {
      isolated.push(lay);
    }
  }

  if (isolated.length > 0) {
    isolated.sort((a, b) => a - b);
    return isolated[Math.floor(isolated.length / 2)];
  }

  const fallback = [];
  for (const arr of arrivals) {
    const dep = departures.find((d) => {
      const l = d.startSec - arr.endSec;
      return l >= -120 && l <= maxProbe;
    });
    if (dep) fallback.push(dep.startSec - arr.endSec);
  }
  if (!fallback.length) return longLayoverMode ? 600 : 300;
  fallback.sort((a, b) => a - b);
  return fallback[Math.floor(fallback.length / 2)];
}

/**
 * Global Optimal Monotonic (FIFO) Terminal Sequence Alignment via Dynamic Programming.
 * Guarantees zero bus overtaking at cabeceras, recovers exact variable-duration laps,
 * keeps 904 (interprovincial) continuous with no false cuts, and cleanly cuts urban 102-109
 * blocks at horarios cortados so out-of-service cars are never linked to another car's lap.
 */
function alignTerminalFIFO(
  arrivals,
  departures,
  { isInterprovincial = false, isInterurban = false, isShuttleLoop = false, preferSamePair = false, pairMap = null } = {}
) {
  const n = arrivals.length;
  const m = departures.length;
  if (!n || !m) return [];

  const longMode = isInterprovincial || isInterurban;
  const typicalLay = estimateTypicalTerminalLayover(arrivals, departures, longMode);
  const isImmediate = typicalLay <= 150;

  const minLay = isInterurban ? -60 : isImmediate || isShuttleLoop ? -120 : -30;
  const isSparseLongRoute = (isInterurban || isInterprovincial) && n <= 8 && m <= 8;
  const maxLay = isShuttleLoop
    ? Math.max(38 * 60, typicalLay + 16 * 60)
    : isSparseLongRoute
      ? Math.max(90 * 60, typicalLay + 45 * 60)
      : isInterurban
        ? Math.max(60 * 60, typicalLay + 35 * 60)
        : isInterprovincial
          ? Math.max(36 * 60, typicalLay + 22 * 60)
          : isImmediate
            ? 11 * 60
            : Math.max(20 * 60, Math.min(28 * 60, typicalLay + 11 * 60));

  const skipCost = isShuttleLoop
    ? 3600
    : isInterurban
      ? 2600
      : isInterprovincial
        ? 1900
        : isImmediate
          ? 480
          : Math.max(460, Math.min(720, typicalLay * 0.9));

  const INF = 1e12;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1).fill(INF));
  const bt = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1)); // 1=skipArr, 2=skipDep, 3=match

  for (let i = 0; i <= n; i++) {
    dp[i][0] = i * skipCost;
    bt[i][0] = 1;
  }
  for (let j = 0; j <= m; j++) {
    dp[0][j] = j * skipCost;
    bt[0][j] = 2;
  }
  bt[0][0] = 0;

  for (let i = 1; i <= n; i++) {
    const arr = arrivals[i - 1];
    for (let j = 1; j <= m; j++) {
      const dep = departures[j - 1];
      let best = dp[i - 1][j] + skipCost;
      let move = 1;

      const cSkipDep = dp[i][j - 1] + skipCost;
      if (cSkipDep < best) {
        best = cSkipDep;
        move = 2;
      }

      const lay = dep.startSec - arr.endSec;
      if (lay >= minLay && lay <= maxLay) {
        let matchCost = Math.abs(lay - typicalLay);
        if (lay < 0) matchCost += isImmediate ? 45 : 350;
        if (!longMode && lay > typicalLay + 360) {
          matchCost += (lay - typicalLay - 360) * 0.65;
        }
        if (preferSamePair && pairMap && pairMap.get(dep.branch) !== arr.branch) {
          matchCost += 90;
        }
        const cMatch = dp[i - 1][j - 1] + matchCost;
        if (cMatch < best) {
          best = cMatch;
          move = 3;
        }
      }

      dp[i][j] = best;
      bt[i][j] = move;
    }
  }

  const pairs = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const mv = bt[i][j];
    if (mv === 3) {
      const arr = arrivals[i - 1];
      const dep = departures[j - 1];
      const lay = dep.startSec - arr.endSec;
      const dev = Math.abs(lay - typicalLay);
      const confidence =
        longMode ? (dev <= 11 * 60 ? 'high' : 'medium') : dev <= 4.5 * 60 ? 'high' : 'medium';
      pairs.push({ arr, dep, lay, typicalLay, confidence });
      i--;
      j--;
    } else if (mv === 1) {
      i--;
    } else {
      j--;
    }
  }
  pairs.reverse();
  return pairs;
}

/**
 * Builds and caches the complete space-time schedule model for one line and day type,
 * reconstructing variable-duration vehicle rotations via Global FIFO DP alignment,
 * respecting urban horarios cortados vs. continuous 904 interprovincial operations,
 * and recovering true active-rotation service numbering (Servicio 1..N once all services are active).
 */
export function buildLineScheduleModel(codLinea, branches = [], horariosFile = null, requestedTipo = 'habil') {
  if (!codLinea || !Array.isArray(branches) || branches.length === 0 || !horariosFile) return null;

  const resolved = resolveAvailableTipoDia(horariosFile, requestedTipo);
  if (!resolved) return null;

  let byTipo = modelCacheByBranches.get(branches);
  if (!byTipo) {
    byTipo = new Map();
    modelCacheByBranches.set(branches, byTipo);
  }
  const cacheKey = horariosFile._liveSig
    ? `${codLinea}:${resolved.tipo}:${horariosFile._liveSig}`
    : `${codLinea}:${resolved.tipo}`;
  if (byTipo.has(cacheKey)) {
    return byTipo.get(cacheKey);
  }

  const numCode = Number(codLinea);
  const isInterprovincial = INTERPROVINCIAL_LINE_CODES.has(numCode);
  const isInterurban = INTERURBAN_LINE_CODES.has(numCode);

  const branchTrips = new Map(); // branchKey -> Trip[]
  for (const b of branches) {
    const trips = reconstructBranchTrips(b, horariosFile, resolved.tipo);
    branchTrips.set(getBranchKey(b), trips);
  }

  const pairMap = new Map();
  for (const b of branches) {
    pairMap.set(b, pickPairedReturnBranch(branches, b));
  }

  // Separate structurally disjoint shuttle sub-loops (e.g. 103C: 3.8 km Montaña shuttle vs 12.2 km Puerto trunk)
  // while preserving genuine shared-hub branch interchanges (e.g. 104A, 104D, 105C).
  const shuttleIsolated = new Set();
  for (const b of branches) {
    const p = pairMap.get(b);
    if (!p || p === b || pairMap.get(p) !== b) continue;
    const feeders = pickIncomingBranches(branches, b);
    const foreignFeeders = feeders.filter((f) => f !== p && (branchTrips.get(getBranchKey(f)) || []).length > 0);
    if (!foreignFeeders.length) continue;
    const avgPairLen = (b.totalLen + p.totalLen) * 0.5;
    const foreignLen = Math.max(...foreignFeeders.map((f) => f.totalLen));
    const ratio = Math.max(avgPairLen, foreignLen) / Math.max(1, Math.min(avgPairLen, foreignLen));
    const nB = (branchTrips.get(getBranchKey(b)) || []).length;
    const nP = (branchTrips.get(getBranchKey(p)) || []).length;
    if (ratio >= 2.2 && nB > 0 && nP > 0 && Math.abs(nB - nP) <= 2) {
      shuttleIsolated.add(b);
    }
  }

  // Group branches into physical cabeceras and align each cabecera with Global FIFO DP
  const handledOut = new Set();
  const terminals = [];
  for (const b of branches) {
    if (handledOut.has(b) || !(branchTrips.get(getBranchKey(b)) || []).length) continue;

    if (shuttleIsolated.has(b)) {
      terminals.push({ inBranches: [pairMap.get(b)], outBranches: [b], preferSamePair: false });
      handledOut.add(b);
      continue;
    }

    const feeders = pickIncomingBranches(branches, b).filter(
      (fb) => !shuttleIsolated.has(fb) || pairMap.get(fb) === b
    );
    if (!feeders.length) continue;

    const siblings = [b];
    handledOut.add(b);
    for (const other of branches) {
      if (handledOut.has(other) || shuttleIsolated.has(other)) continue;
      if (!(branchTrips.get(getBranchKey(other)) || []).length) continue;
      const oFeed = pickIncomingBranches(branches, other).filter(
        (fb) => !shuttleIsolated.has(fb) || pairMap.get(fb) === other
      );
      if (oFeed.some((f) => feeders.includes(f))) {
        siblings.push(other);
        handledOut.add(other);
      }
    }

    const inSet = new Set();
    for (const sb of siblings) {
      for (const f of pickIncomingBranches(branches, sb)) {
        if (!shuttleIsolated.has(f) || siblings.includes(pairMap.get(f))) {
          inSet.add(f);
        }
      }
    }
    terminals.push({
      inBranches: [...inSet],
      outBranches: siblings,
      preferSamePair: siblings.length > 1 || inSet.size > 1
    });
  }

  for (const term of terminals) {
    const arrivals = term.inBranches
      .flatMap((b) => branchTrips.get(getBranchKey(b)) || [])
      .sort((a, c) => a.endSec - c.endSec);
    const departures = term.outBranches
      .flatMap((b) => branchTrips.get(getBranchKey(b)) || [])
      .sort((a, c) => a.startSec - c.startSec);

    let isShuttleLoop = Boolean(
      term.inBranches.length === 1 &&
        term.outBranches.length === 1 &&
        (shuttleIsolated.has(term.outBranches[0]) || shuttleIsolated.has(term.inBranches[0]))
    );
    if (!isShuttleLoop && term.inBranches.length === 1 && term.outBranches.length === 1 && arrivals.length >= 6 && departures.length >= 6) {
      const avgDurIn = arrivals.reduce((acc, t) => acc + Math.max(0, t.endSec - t.startSec), 0) / arrivals.length;
      const avgDurOut = departures.reduce((acc, t) => acc + Math.max(0, t.endSec - t.startSec), 0) / departures.length;
      if (avgDurIn <= 20 * 60 && avgDurOut <= 20 * 60) {
        // Verify zero simultaneous overlap across arrivals+departures (strict 1-bus feeder loop)
        const ev = [];
        for (const t of arrivals) { ev.push([t.startSec, 1]); ev.push([Math.max(t.startSec + 30, t.endSec - 60), -1]); }
        for (const t of departures) { ev.push([t.startSec, 1]); ev.push([Math.max(t.startSec + 30, t.endSec - 60), -1]); }
        ev.sort((a, c) => a[0] - c[0] || a[1] - c[1]);
        let active = 0;
        let maxSim = 0;
        for (const [, d] of ev) {
          active += d;
          if (active > maxSim) maxSim = active;
        }
        if (maxSim <= 1) isShuttleLoop = true;
      }
    }

    const aligned = alignTerminalFIFO(arrivals, departures, {
      isInterprovincial,
      isInterurban,
      isShuttleLoop,
      preferSamePair: term.preferSamePair,
      pairMap
    });

    for (const { arr, dep, lay, confidence } of aligned) {
      if (!arr.nextTrip && !dep.prevTrip) {
        arr.nextTrip = dep;
        dep.prevTrip = arr;
        dep.layoverFromPrevSec = lay;
        dep.linkConfidence = confidence;
      }
    }
  }

  // Step 3: Materialize continuous duty blocks & assign canonical physical service numbers (1..N).
  // A service (e.g. Servicio 1 on 106B) keeps its SAME number all day across:
  //  - ~8h full shifts + "relevo en línea" (~14-19h continuous duty),
  //  - "horarios cortados" (morning peak block pulling in + midday/afternoon return),
  //  - "mete coche" breaks (morning 8h shift + afternoon/evening 2nd shift).
  const allTrips = branches
    .flatMap((b) => branchTrips.get(getBranchKey(b)) || [])
    .sort((a, c) => a.startSec - c.startSec);

  const tripByKey = new TripKeyMap();
  for (const trip of allTrips) {
    tripByKey.set(trip.tripKey, trip);
    if (trip.legacyTripKey) tripByKey.registerAlias(trip.legacyTripKey, trip);
  }

  const sameTerminalPair = (inBr, outBr) =>
    terminals.some((term) => term.inBranches.includes(inBr) && term.outBranches.includes(outBr));

  // 2b) Shift-Completion Handoff & Stub Rebalancer (100% deterministic from official timetable):
  // In the evening (18:00-23:00), vehicles that started at ~05:00/12:00 complete their ~8h (or 2x8h) shift
  // and pull into the garage ("mete coche"), while afternoon services (entering ~15:15-17:40) that have only
  // completed 1-3 vueltas continue onto the remaining evening departures to complete their ~8h shift.
  if (!isInterurban && allTrips.length >= 8) {
    const extractChains = () => {
      const list = [];
      for (const t of allTrips) {
        if (t.prevTrip) continue;
        const c = [];
        let cur = t;
        const v = new Set();
        while (cur && !v.has(cur)) {
          v.add(cur);
          c.push(cur);
          cur = cur.nextTrip;
        }
        list.push(c);
      }
      return list;
    };

    const initChains = extractChains();
    const legSamples = [];
    for (const c of initChains) {
      const dur = c[c.length - 1].endSec - c[0].startSec;
      if (dur >= 6.0 * 3600 && dur <= 8.35 * 3600) {
        legSamples.push(c.length);
      } else if (dur >= 13.5 * 3600 && dur <= 16.7 * 3600) {
        const half = Math.round(c.length / 2);
        legSamples.push(half, half);
      }
    }
    legSamples.sort((a, b) => a - b);
    const typicalLegs = legSamples.length ? legSamples[Math.floor(legSamples.length / 2)] : 8;

    // Pass A: Reconnect afternoon stubs broken by slightly wider evening layovers (e.g. 109A 19:17 -> 19:33)
    for (let iter = 0; iter < 4; iter++) {
      const chains = extractChains();
      let bestPair = null;
      for (const c1 of chains) {
        const s1 = c1[0].startSec;
        const arr = c1[c1.length - 1];
        const dur1 = arr.endSec - s1;
        if (s1 < 13.0 * 3600 || arr.endSec < 17.5 * 3600) continue;
        if (c1.length > typicalLegs - 2 || dur1 >= 5.5 * 3600) continue;
        for (const c2 of chains) {
          if (c1 === c2) continue;
          const dep = c2[0];
          const dur2 = c2[c2.length - 1].endSec - dep.startSec;
          if (dep.startSec < 18.0 * 3600 || dur2 >= 6.0 * 3600) continue;
          const lay = dep.startSec - arr.endSec;
          if (lay < -120 || lay > 42 * 60) continue;
          if (!sameTerminalPair(arr.branch, dep.branch)) continue;
          const mergedLegs = c1.length + c2.length;
          const mergedDur = c2[c2.length - 1].endSec - s1;
          if (mergedLegs > typicalLegs + 1 || mergedDur > 8.30 * 3600) continue;
          const score = Math.abs(mergedLegs - typicalLegs) * 600 + Math.abs(lay);
          if (!bestPair || score < bestPair.score) {
            bestPair = { arr, dep, lay, score };
          }
        }
      }
      if (!bestPair) break;
      bestPair.arr.nextTrip = bestPair.dep;
      bestPair.dep.prevTrip = bestPair.arr;
      bestPair.dep.layoverFromPrevSec = bestPair.lay;
      bestPair.dep.linkConfidence = 'rebalanced';
    }

    // Pass B: Transfer evening post-shift tails from already-finished ~8h/16h blocks to mid-shift afternoon blocks
    for (let iter = 0; iter < 8; iter++) {
      const chains = extractChains();
      let bestSwap = null;
      for (const B of chains) {
        const sB = B[0].startSec;
        const arrB = B[B.length - 1];
        const durB = arrB.endSec - sB;
        if (arrB.endSec < 17.0 * 3600 || arrB.endSec > 23.0 * 3600) continue;

        let targetLegsB = 0;
        let maxDurB = 0;
        if (sB >= 13.0 * 3600 && B.length <= typicalLegs - 1 && durB < 6.8 * 3600) {
          targetLegsB = typicalLegs;
          maxDurB = 8.30 * 3600;
        } else if (
          sB < 9.5 * 3600 &&
          B.length >= typicalLegs + 2 &&
          B.length <= 2 * typicalLegs - 1 &&
          durB < 15.2 * 3600
        ) {
          targetLegsB = 2 * typicalLegs;
          maxDurB = 16.5 * 3600;
        } else {
          continue;
        }

        for (const A of chains) {
          if (A === B) continue;
          const sA = A[0].startSec;
          const durA = A[A.length - 1].endSec - sA;
          const isSingleShiftA = sA >= 10.0 * 3600;
          const targetLegsA = isSingleShiftA ? typicalLegs : 2 * typicalLegs;
          const minHeadDurA = isSingleShiftA ? 6.0 * 3600 : 13.5 * 3600;
          const maxHeadDurA = isSingleShiftA ? 8.30 * 3600 : 16.5 * 3600;
          if (A.length <= targetLegsA && durA <= maxHeadDurA) continue;

          for (let k = 2; k < A.length; k++) {
            const arrA = A[k - 1];
            const depNext = A[k];
            if (depNext.startSec < 17.5 * 3600) continue;
            const layB = depNext.startSec - arrB.endSec;
            if (layB < -240 || layB > 45 * 60) continue;
            if (!sameTerminalPair(arrB.branch, depNext.branch)) continue;

            const headDurA = arrA.endSec - sA;
            const effMaxHeadDurA =
              isSingleShiftA && durA > 9.5 * 3600 ? Math.max(maxHeadDurA, durA - 3600) : maxHeadDurA;
            if (Math.abs(k - targetLegsA) > 2 || headDurA < minHeadDurA || headDurA > effMaxHeadDurA) continue;

            const tailLegs = A.length - k;
            const newLegsB = B.length + tailLegs;
            const newDurB = A[A.length - 1].endSec - sB;
            if (newLegsB > targetLegsB + 1 || newDurB > maxDurB) continue;

            const overBefore = Math.max(0, durA - maxHeadDurA);
            const beforeErr = Math.abs(A.length - targetLegsA) + Math.abs(B.length - targetLegsB);
            const afterErr = Math.abs(k - targetLegsA) + Math.abs(newLegsB - targetLegsB);
            if (afterErr >= beforeErr && overBefore <= 0) continue;

            const gain = (beforeErr - afterErr) * 1200 + overBefore * 2 - Math.abs(layB);
            if (!bestSwap || gain > bestSwap.gain) {
              bestSwap = { arrA, arrB, depNext, layB, gain };
            }
          }
        }
      }
      if (!bestSwap) break;
      bestSwap.arrA.nextTrip = null;
      bestSwap.arrB.nextTrip = bestSwap.depNext;
      bestSwap.depNext.prevTrip = bestSwap.arrB;
      bestSwap.depNext.layoverFromPrevSec = bestSwap.layB;
      bestSwap.depNext.linkConfidence = 'rebalanced';
    }

    // Pass C: Midday shift-completion handoff (e.g. 108A 14:02/14:11 -> 14:14):
    // When an early-morning block A has just completed an exact ~8h single shift (k === typicalLegs)
    // and took a partial afternoon tail, while a mid-morning block B (starting 09:30–13:00) ended
    // mid-shift (< typicalLegs - 1) at the same terminal CLOSER to A[k]'s departure, hand A[k..] to B
    // so A ends cleanly at 1 full shift, B completes its shift, and cyclic 1..N service order is preserved.
    for (let iter = 0; iter < 4; iter++) {
      const chains = extractChains();
      let bestMidSwap = null;
      for (const B of chains) {
        const sB = B[0].startSec;
        const arrB = B[B.length - 1];
        const durB = arrB.endSec - sB;
        if (sB < 9.5 * 3600 || sB >= 13.0 * 3600) continue;
        if (arrB.endSec < 13.0 * 3600 || arrB.endSec > 16.5 * 3600) continue;
        if (B.length > typicalLegs - 2 || durB >= 5.2 * 3600) continue;

        for (const A of chains) {
          if (A === B) continue;
          const sA = A[0].startSec;
          if (sA >= 8.5 * 3600) continue;
          if (A.length < typicalLegs + 2 || A.length > 2 * typicalLegs - 2) continue;

          const k = typicalLegs;
          if (k >= A.length) continue;
          const arrA = A[k - 1];
          const depNext = A[k];
          const headDurA = arrA.endSec - sA;
          if (headDurA < 6.5 * 3600 || headDurA > 8.30 * 3600) continue;
          if (!sameTerminalPair(arrB.branch, depNext.branch)) continue;

          const layB = depNext.startSec - arrB.endSec;
          const layA = depNext.startSec - arrA.endSec;
          if (layB < -120 || layB > 18 * 60) continue;
          if (layB >= layA) continue; // B must have arrived closer to depNext than A

          const tailLegs = A.length - k;
          const newLegsB = B.length + tailLegs;
          if (newLegsB < typicalLegs || newLegsB > typicalLegs + 4) continue;

          const gain = (layA - layB) + (typicalLegs - B.length) * 600;
          if (!bestMidSwap || gain > bestMidSwap.gain) {
            bestMidSwap = { arrA, arrB, depNext, layB, gain };
          }
        }
      }
      if (!bestMidSwap) break;
      bestMidSwap.arrA.nextTrip = null;
      bestMidSwap.arrB.nextTrip = bestMidSwap.depNext;
      bestMidSwap.depNext.prevTrip = bestMidSwap.arrB;
      bestMidSwap.depNext.layoverFromPrevSec = bestMidSwap.layB;
      bestMidSwap.depNext.linkConfidence = 'rebalanced';
    }

    // Pass D: Mid-second-shift completion handoff (e.g. 904B Vacaciones S3/S4):
    // When an early chain B is stranded mid-way through its 2nd shift (typicalLegs + 1..1.65*typicalLegs, 8.4h..13.5h)
    // while another chain A (typicalLegs + 2..2*typicalLegs - 1) has just finished 1 clean ~8h shift at k = typicalLegs
    // and grabbed a partial 2nd-shift tail, transfer A[k..] to B so B completes 2 full ~8h shifts and A becomes 1 clean shift.
    for (let iter = 0; iter < 4; iter++) {
      const chains = extractChains();
      let bestSwapD = null;
      for (const B of chains) {
        const sB = B[0].startSec;
        const arrB = B[B.length - 1];
        const durB = arrB.endSec - sB;
        if (sB >= 9.5 * 3600) continue;
        if (B.length < typicalLegs + 1 || B.length > Math.floor(1.65 * typicalLegs)) continue;
        if (durB < 8.35 * 3600 || durB > 13.5 * 3600) continue;

        for (const A of chains) {
          if (A === B) continue;
          const sA = A[0].startSec;
          if (sA >= 9.5 * 3600) continue;
          if (A.length <= typicalLegs + 1 || A.length >= 2 * typicalLegs) continue;

          const k = typicalLegs;
          if (k >= A.length) continue;
          const arrA = A[k - 1];
          const depNext = A[k];
          const headDurA = arrA.endSec - sA;
          if (headDurA < 6.5 * 3600 || headDurA > 8.35 * 3600) continue;
          if (!sameTerminalPair(arrB.branch, depNext.branch)) continue;

          const layB = depNext.startSec - arrB.endSec;
          if (layB < -120 || layB > 40 * 60) continue;

          const tailLegs = A.length - k;
          const newLegsB = B.length + tailLegs;
          const newDurB = A[A.length - 1].endSec - sB;
          if (newLegsB < 2 * typicalLegs - 1 || newLegsB > 2 * typicalLegs + 1) continue;
          if (newDurB > 16.5 * 3600) continue;

          const score = Math.abs(newLegsB - 2 * typicalLegs) * 1200 + Math.abs(layB);
          if (!bestSwapD || score < bestSwapD.score) {
            bestSwapD = { arrA, arrB, depNext, layB, score };
          }
        }
      }
      if (!bestSwapD) break;
      bestSwapD.arrA.nextTrip = null;
      bestSwapD.arrB.nextTrip = bestSwapD.depNext;
      bestSwapD.depNext.prevTrip = bestSwapD.arrB;
      bestSwapD.depNext.layoverFromPrevSec = bestSwapD.layB;
      bestSwapD.depNext.linkConfidence = 'rebalanced';
    }
  }

  // Pass E: Post-2-shift tail detach (works for urban & interurban lines, e.g. 109C S1 05:00-23:17):
  // If a continuous chain exceeds 2 full ~8h shifts (> 16.8h) and another short afternoon/evening chain exists
  // on the same line that can absorb the late-night tail into its Turno 2, detach the post-2-shift tail cleanly
  // so Service 1 ends at 2 full ~8h turnos and Service 2 completes its Turno 2 instead of creating 3-turno services.
  if (allTrips.length >= 8) {
    const extractAllChains = () => {
      const list = [];
      for (const t of allTrips) {
        if (t.prevTrip) continue;
        const c = [];
        let cur = t;
        const v = new Set();
        while (cur && !v.has(cur)) {
          v.add(cur);
          c.push(cur);
          cur = cur.nextTrip;
        }
        list.push(c);
      }
      return list;
    };
    const chainsE = extractAllChains();
    for (const A of chainsE) {
      const sA = A[0].startSec;
      const eA = A[A.length - 1].endSec;
      const durA = eA - sA;
      if (durA <= 16.8 * 3600 || A.length < 8) continue;

      let bestCut = -1;
      let bestCutScore = Infinity;
      for (let k = 4; k <= A.length - 2; k++) {
        const headDur = A[k - 1].endSec - sA;
        const tailDur = eA - A[k].startSec;
        const tailLegs = A.length - k;
        if (headDur < 14.0 * 3600 || headDur > 16.65 * 3600) continue;
        if (tailDur > 4.5 * 3600 || tailLegs > 6) continue;
        // Require a short afternoon/evening receiver chain that finishes before A[k] starts
        const hasReceiver = chainsE.some(
          (B) =>
            B !== A &&
            B[0].startSec >= 13.5 * 3600 &&
            B[B.length - 1].endSec <= A[k].startSec + 120 &&
            B[B.length - 1].endSec - B[0].startSec < 5.2 * 3600 &&
            eA - B[0].startSec <= 8.6 * 3600 &&
            sameTerminalPair(B[B.length - 1].branch, A[k].branch)
        );
        if (!hasReceiver) continue;
        const sc = Math.abs(headDur - 15.8 * 3600) + (A[k].branch === A[0].branch ? -600 : 0);
        if (sc < bestCutScore) {
          bestCutScore = sc;
          bestCut = k;
        }
      }
      if (bestCut > 0) {
        A[bestCut - 1].nextTrip = null;
        A[bestCut].prevTrip = null;
        A[bestCut].layoverFromPrevSec = null;
      }
    }
  }

  const rawBlocks = [];
  for (const trip of allTrips) {
    tripByKey.set(trip.tripKey, trip);
    if (trip.prevTrip) continue;
    const block = [];
    let cur = trip;
    const visited = new Set();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      cur.block = block;
      cur.blockIndex = block.length;
      block.push(cur);
      cur = cur.nextTrip;
    }
    rawBlocks.push(block);
  }

  const firstTrip = allTrips[0] || null;
  const primaryBranch = firstTrip?.branch || branches[0] || null;
  const primaryTrips = primaryBranch ? branchTrips.get(getBranchKey(primaryBranch)) || [] : [];

  // For multi-branch lines feeding a shared destination hub (e.g. 105C Perichón + Bº 250 Viviendas -> Puerto),
  // use the combined hub-bound outbound corridor to determine canonical 1..N service order so minor sub-branches
  // never invert or scramble service numbers!
  const sharedHubTerm =
    primaryBranch && !shuttleIsolated.has(primaryBranch)
      ? terminals.find((term) => term.inBranches.length > 1 && term.inBranches.includes(primaryBranch))
      : null;
  const primaryOrderBranchSet = sharedHubTerm
    ? new Set(sharedHubTerm.inBranches)
    : new Set(primaryBranch ? [primaryBranch] : []);
  const primaryOrderTrips = sharedHubTerm
    ? sharedHubTerm.inBranches
        .flatMap((b) => branchTrips.get(getBranchKey(b)) || [])
        .sort((a, b) => a.startSec - b.startSec)
    : primaryTrips;

  const cyclicDist = (a, b, n) => (((b - a) % n) + n) % n;
  const isStrictlyBetweenCyc = (prevS, cand, nextS, n) => {
    if (prevS === nextS) return cand !== prevS;
    const dPN = cyclicDist(prevS, nextS, n);
    const dPC = cyclicDist(prevS, cand, n);
    return dPC > 0 && dPC < dPN;
  };

  // Domain rule: Interprovincial 904 lines NEVER run horarios cortados on any day of the week;
  // Urban lines (102–109) ONLY run horarios cortados on weekdays (Lun–Vie / 'habil'), NEVER on sábados, domingos or feriados.
  const allowsCortado = !isInterprovincial && resolved.tipo === 'habil';
  const blockMeta = rawBlocks.map((trips, idx) => {
    const startSec = trips[0]?.startSec ?? 0;
    const endSec = trips[trips.length - 1]?.endSec ?? 0;
    const durSec = Math.max(0, endSec - startSec);
    const primTrips = primaryOrderBranchSet.size
      ? trips.filter((t) => primaryOrderBranchSet.has(t.branch))
      : [];
    const branchSet = new Set(trips.map((t) => t.branch));
    return {
      idx,
      trips,
      startSec,
      endSec,
      durSec,
      isCortado: allowsCortado && durSec < 5.5 * 3600,
      isRelevoEnLinea: durSec >= 11 * 3600,
      primTrips,
      branchSet,
      firstPrimStart: primTrips.length ? primTrips[0].startSec : startSec
    };
  });

  // 3a) Compute exact peak simultaneous active vehicles across the day (3-min edge trim avoids double-counting handoffs)
  const sweepEvents = [];
  for (const bm of blockMeta) {
    const s = bm.startSec;
    const e = Math.max(s + 60, bm.endSec - 180);
    sweepEvents.push([s, 1, bm]);
    sweepEvents.push([e, -1, bm]);
  }
  sweepEvents.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const curActive = new Set();
  let peakCount = 0;
  let peakTime = 0;
  let peakSnapshot = [];
  for (const [t, delta, bm] of sweepEvents) {
    if (delta === 1) curActive.add(bm);
    else curActive.delete(bm);
    if (curActive.size > peakCount) {
      peakCount = curActive.size;
      peakTime = t;
      peakSnapshot = [...curActive];
    }
  }

  // Compute midday valley floor (09:30–11:30, when urban horarios cortados are off the road)
  let middayValleyCount = peakCount;
  for (let t = 9.5 * 3600; t <= 11.5 * 3600; t += 300) {
    let active = 0;
    for (const bm of blockMeta) {
      if (bm.startSec <= t && bm.endSec >= t) active++;
    }
    if (active > 0 && active < middayValleyCount) middayValleyCount = active;
  }

  // 3b) Canonical morning service numbering (1..N):
  // Once all active morning services are running, departures starting from Service 1's 2nd lap
  // follow exact numeric order (Servicio 1, 2, 3, ..., N).
  const tripToBm = new Map();
  for (const bm of blockMeta) {
    for (const t of bm.trips) tripToBm.set(t, bm);
  }
  const firstPrimTrip = primaryOrderTrips[0] || null;
  const firstBm = firstPrimTrip ? tripToBm.get(firstPrimTrip) : null;
  const firstLap2 = firstBm && firstBm.primTrips.length >= 2 ? firstBm.primTrips[1] : null;
  const peakSet = new Set(peakSnapshot);

  const morningOrdered = [];
  const usedMorning = new Set();
  if (firstLap2) {
    const lap2Idx = primaryOrderTrips.indexOf(firstLap2);
    for (let k = lap2Idx; k < primaryOrderTrips.length; k++) {
      const bm = tripToBm.get(primaryOrderTrips[k]);
      if (!bm || usedMorning.has(bm)) break;
      if (!peakSet.has(bm) && bm.endSec <= peakTime - 180) continue;
      usedMorning.add(bm);
      morningOrdered.push(bm);
    }
  }

  const missingPeak = peakSnapshot
    .filter((bm) => !usedMorning.has(bm))
    .sort((a, b) => a.firstPrimStart - b.firstPrimStart);
  for (const mp of missingPeak) {
    if (mp.primTrips.length > 0 && morningOrdered.length > 0) {
      const refTrip = mp.primTrips.reduce((best, t) =>
        Math.abs(t.startSec - peakTime) < Math.abs(best.startSec - peakTime) ? t : best
      );
      const rIdx = primaryOrderTrips.indexOf(refTrip);
      let prevKnown = null;
      for (let k = rIdx - 1; k >= 0; k--) {
        const b = tripToBm.get(primaryOrderTrips[k]);
        if (b && usedMorning.has(b)) {
          prevKnown = b;
          break;
        }
      }
      if (prevKnown) {
        morningOrdered.splice(morningOrdered.indexOf(prevKnown) + 1, 0, mp);
      } else {
        morningOrdered.push(mp);
      }
    } else {
      morningOrdered.push(mp);
    }
    usedMorning.add(mp);
  }

  if (morningOrdered.length === 0 && blockMeta.length > 0) {
    morningOrdered.push(...peakSnapshot.sort((a, b) => a.startSec - b.startSec));
  }

  let totalServices = Math.max(1, morningOrdered.length);
  const assignedServiceByBm = new Map();
  const serviceBlocksMap = new Map(); // serviceNumber -> bm[]
  const peakServiceBms = new Set(morningOrdered);
  morningOrdered.forEach((bm, i) => {
    const s = i + 1;
    assignedServiceByBm.set(bm, s);
    serviceBlocksMap.set(s, [bm]);
  });

  // 3c) Assign every subsequent block (cortado returns, 2nd 8h shifts, evening turns) back to its
  // TRUE canonical service number (1..N) via Most-Constrained-First cyclic neighbor alignment!
  const overlapsService = (bm, s) =>
    (serviceBlocksMap.get(s) || []).some(
      (ex) => bm.startSec < ex.endSec - 180 && ex.startSec < bm.endSec - 180
    );

  const getAdjacentBlocks = (bm, s) => {
    const list = serviceBlocksMap.get(s) || [];
    let prev = null;
    let next = null;
    for (const ex of list) {
      if (ex.endSec <= bm.startSec + 180 && (!prev || ex.endSec > prev.endSec)) prev = ex;
      if (ex.startSec >= bm.endSec - 180 && (!next || ex.startSec < next.startSec)) next = ex;
    }
    return { prev, next };
  };

  const scoreServiceCandidate = (bm, s) => {
    let matches = 0;
    let violations = 0;
    let observations = 0;
    let arcFracSum = 0;

    for (const t of bm.trips) {
      const inPrimCorridor = sharedHubTerm && primaryOrderBranchSet.has(t.branch);
      const list = inPrimCorridor ? primaryOrderTrips : branchTrips.get(getBranchKey(t.branch)) || [];
      const pos = list.indexOf(t);
      if (pos < 0) continue;

      let prevS = null;
      let nextS = null;
      let prevDt = Infinity;
      let nextDt = Infinity;
      for (let k = pos - 1; k >= 0; k--) {
        const dt = t.startSec - list[k].startSec;
        if (dt > 110 * 60) break;
        const b = tripToBm.get(list[k]);
        if (b && assignedServiceByBm.has(b)) {
          prevS = assignedServiceByBm.get(b);
          prevDt = dt;
          break;
        }
      }
      for (let k = pos + 1; k < list.length; k++) {
        const dt = list[k].startSec - t.startSec;
        if (dt > 110 * 60) break;
        const b = tripToBm.get(list[k]);
        if (b && assignedServiceByBm.has(b)) {
          nextS = assignedServiceByBm.get(b);
          nextDt = dt;
          break;
        }
      }

      if (prevS !== null && nextS !== null) {
        const w = primaryOrderBranchSet.has(t.branch) ? 2 : 1;
        observations += w;
        if (isStrictlyBetweenCyc(prevS, s, nextS, totalServices)) {
          matches += w;
          const dPN = cyclicDist(prevS, nextS, totalServices) || totalServices;
          const dPC = cyclicDist(prevS, s, totalServices);
          const slotFrac = dPC / dPN;
          const timeFrac = prevDt / Math.max(1, prevDt + nextDt);
          arcFracSum += w * Math.abs(slotFrac - timeFrac);
        } else {
          violations += w;
        }
      }
    }

    const avgArcFrac = matches > 0 ? arcFracSum / matches : 0.5;
    const { prev: prevBlk, next: nextBlk } = getAdjacentBlocks(bm, s);
    let contBonus = 0;
    const refBlk = prevBlk || nextBlk;
    if (refBlk) {
      const sharesBranch = [...bm.branchSet].some((br) => refBlk.branchSet.has(br));
      if (sharesBranch) contBonus += 4.0;
    }
    if (prevBlk) {
      const gapH = (bm.startSec - prevBlk.endSec) / 3600;
      if (gapH >= 0.3 && gapH <= 5.5) contBonus += 2.0;
      const startH = bm.startSec / 3600;
      if (startH >= 10.5 && startH <= 14.2 && prevBlk.isCortado) contBonus += 2.5;
      if (startH >= 14.5 && startH <= 18.5 && !prevBlk.isCortado) contBonus += 2.0;
      contBonus -= Math.abs(gapH - 3.0) * 0.15;
    }

    return {
      s,
      matches,
      violations,
      observations,
      score: matches * 10 - violations * 40 - avgArcFrac * 3 + contBonus
    };
  };

  const remainingBms = blockMeta
    .filter((bm) => !assignedServiceByBm.has(bm))
    .sort((a, b) => a.startSec - b.startSec);

  while (remainingBms.length > 0) {
    let bestPick = null;
    for (let i = 0; i < remainingBms.length; i++) {
      const bm = remainingBms[i];
      const free = [];
      for (let s = 1; s <= totalServices; s++) {
        if (!overlapsService(bm, s)) free.push(s);
      }
      if (!free.length) continue;

      const evals = free.map((s) => scoreServiceCandidate(bm, s)).sort((a, b) => b.score - a.score);
      const perfect = evals.filter((e) => e.observations > 0 && e.violations === 0 && e.matches > 0);
      const priority =
        perfect.length === 1
          ? 10000 + perfect[0].matches * 100 - bm.startSec / 1000
          : perfect.length > 1
            ? 5000 + (evals[0].score - evals[1].score) * 10 - bm.startSec / 1000
            : 1000 + evals[0].score - bm.startSec / 1000;

      if (!bestPick || priority > bestPick.priority) {
        bestPick = { idx: i, bm, chosen: evals[0], priority };
      }
    }

    if (!bestPick) {
      const bm = remainingBms.shift();
      totalServices += 1;
      assignedServiceByBm.set(bm, totalServices);
      serviceBlocksMap.set(totalServices, [bm]);
    } else {
      remainingBms.splice(bestPick.idx, 1);
      assignedServiceByBm.set(bestPick.bm, bestPick.chosen.s);
      serviceBlocksMap.get(bestPick.chosen.s).push(bestPick.bm);
    }
  }

  // 3d) Split continuous multi-driver "relevo en línea" runs (> 8.35h) into <= ~8h driver shifts
  // so lap numbering ALWAYS resets to Vuelta 1 at every shift change (preserving trip.prevTrip/nextTrip
  // for seamless physical bus tracking across the relevo).
  // Real Corrientes transit labor rule: a shift is typically 7h–8h (at most a few minutes over 8h, never 9–10h!).
  const MAX_SINGLE_SHIFT_SEC = 8.30 * 3600; // 8h 18m hard split trigger
  const IDEAL_MAX_SHIFT_SEC = 8.15 * 3600; // 8h 09m soft ceiling

  const singleShiftDurs = [];
  const singleShiftLegsList = [];
  for (const b of blockMeta) {
    if (b.durSec >= 6.0 * 3600 && b.durSec <= MAX_SINGLE_SHIFT_SEC) {
      singleShiftDurs.push(b.durSec);
      singleShiftLegsList.push(b.trips.length);
    } else if (b.durSec >= 13.5 * 3600 && b.durSec <= 16.6 * 3600) {
      singleShiftDurs.push(b.durSec * 0.5, b.durSec * 0.5);
      const halfLegs = Math.round(b.trips.length / 2);
      singleShiftLegsList.push(halfLegs, halfLegs);
    }
  }
  singleShiftDurs.sort((a, b) => a - b);
  singleShiftLegsList.sort((a, b) => a - b);
  const typicalShiftSec = singleShiftDurs.length
    ? Math.max(7.0 * 3600, Math.min(8.05 * 3600, singleShiftDurs[Math.floor(singleShiftDurs.length / 2)]))
    : 7.95 * 3600;
  const typicalShiftLegs = singleShiftLegsList.length
    ? singleShiftLegsList[Math.floor(singleShiftLegsList.length / 2)]
    : null;
  const isWholeLapLine = !typicalShiftLegs || typicalShiftLegs % 2 === 0;

  const makeSinglePart = (p) => {
    const trips = p.trips;
    const durSec = Math.max(0, trips[trips.length - 1].endSec - trips[0].startSec);
    return {
      trips,
      startSec: trips[0].startSec,
      endSec: trips[trips.length - 1].endSec,
      durSec,
      isCortado: allowsCortado && durSec < 5.5 * 3600,
      isRelevoEnLinea: false,
      relevoFromPrev: false,
      relevoToNext: false,
      isPeak: peakServiceBms.has(p)
    };
  };

  // Strict domain invariant: EVERY service (urban, interurban, interprovincial) has AT MOST 2 turnos (T1 & T2),
  // each around ~8h (never 3+ turnos and never chopping an ~8.4h 3-lap interurban shift into a 2h stub).
  const splitContinuousShift = (p, { allowSplit = true } = {}) => {
    const curTrips = p.trips;
    if (!allowSplit || curTrips.length < 4) {
      return [makeSinglePart(p)];
    }

    const isPeak = peakServiceBms.has(p);
    const s0 = curTrips[0].startSec;
    const eLast = curTrips[curTrips.length - 1].endSec;
    const remDur = eLast - s0;
    const isLongLap = isInterurban || isInterprovincial || curTrips.length <= 6;
    const effMaxSingle = isLongLap ? 8.75 * 3600 : MAX_SINGLE_SHIFT_SEC;
    if (remDur <= effMaxSingle) {
      return [makeSinglePart(p)];
    }

    const isOverTwoStd = remDur > 16.8 * 3600;
    const isDoubleRun = remDur >= 11.2 * 3600;
    const targetDur = isOverTwoStd ? remDur * 0.5 : typicalShiftSec;
    const minRightLegs = isDoubleRun && curTrips.length >= 8 ? 4 : curTrips.length >= 6 ? 2 : 1;
    let bestIdx = -1;
    let bestScore = Infinity;

    for (let i = 2; i <= curTrips.length - minRightLegs; i++) {
      const nextTrip = curTrips[i];
      const t1End = curTrips[i - 1].endSec;
      const t2Start = nextTrip.startSec;
      const t1Dur = t1End - s0;
      const t2Dur = eLast - t2Start;

      if (isOverTwoStd) {
        // Extended single-vehicle shuttle (e.g. 103C Dr. Montaña 04:40-00:10): split into 2 balanced turnos (never 3!)
        if (t1Dur < remDur * 0.35 || t1Dur > remDur * 0.65) continue;
        if (t2Dur < remDur * 0.35 || t2Dur > remDur * 0.65) continue;
      } else if (isDoubleRun) {
        if (t1Dur < 5.0 * 3600 || t1Dur > 8.6 * 3600) continue;
        if (t2Dur < 3.5 * 3600) continue;
      } else {
        // 8.3h - 11.2h continuous run (single-block service): keep T1 <= ~8.25h and avoid tiny <2h stubs
        if (t1Dur < 4.5 * 3600 || t1Dur > 8.35 * 3600) continue;
        if (t2Dur < 1.5 * 3600) continue;
      }

      const midElapsed = (t1End + t2Start) * 0.5 - s0;
      let score = Math.abs(midElapsed - targetDur);
      if (!isOverTwoStd) {
        // Strongly penalize shifts exceeding ~8h 09m so we always stay <= ~8h when a clean cut exists
        if (t1Dur > IDEAL_MAX_SHIFT_SEC) {
          score += (t1Dur - IDEAL_MAX_SHIFT_SEC) * 14;
        }
        // When splitting a 2-shift run, also penalize leaving T2 > 8h 09m
        if (isDoubleRun && t2Dur > IDEAL_MAX_SHIFT_SEC) {
          score += (t2Dur - IDEAL_MAX_SHIFT_SEC) * 10;
        }
        if (typicalShiftLegs && i === typicalShiftLegs && t1Dur <= MAX_SINGLE_SHIFT_SEC) score -= 2000;
        if (isWholeLapLine && nextTrip.branch === curTrips[0].branch && t1Dur <= MAX_SINGLE_SHIFT_SEC) score -= 1200;
        if (isDoubleRun && i === Math.floor(curTrips.length / 2) && t1Dur <= MAX_SINGLE_SHIFT_SEC) {
          score -= 300;
        }
      } else {
        score += Math.abs(t1Dur - t2Dur) * 0.6;
        if (nextTrip.branch === curTrips[0].branch) score -= 1200;
      }
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }

    if (bestIdx < 0) {
      return [makeSinglePart(p)];
    }

    const head = curTrips.slice(0, bestIdx);
    const tail = curTrips.slice(bestIdx);
    return [
      {
        trips: head,
        startSec: head[0].startSec,
        endSec: head[head.length - 1].endSec,
        durSec: Math.max(0, head[head.length - 1].endSec - head[0].startSec),
        isCortado: false,
        isRelevoEnLinea: true,
        relevoFromPrev: false,
        relevoToNext: true,
        isPeak
      },
      {
        trips: tail,
        startSec: tail[0].startSec,
        endSec: tail[tail.length - 1].endSec,
        durSec: Math.max(0, tail[tail.length - 1].endSec - tail[0].startSec),
        isCortado: false,
        isRelevoEnLinea: true,
        relevoFromPrev: true,
        relevoToNext: false,
        isPeak
      }
    ];
  };

  // 3e) Finalize blockInfo objects with true serviceNumber (1..N), per-shift turnoIndex (max 2!), and per-shift laps
  const blockInfos = [];
  const blockInfoById = new Map();
  const fleetServices = [];
  let corridosCount = 0;
  let cortadosCount = 0;
  let relevoEnLineaCount = 0;

  for (let s = 1; s <= totalServices; s++) {
    let rawParts = (serviceBlocksMap.get(s) || []).sort((a, b) => a.startSec - b.startSec);
    if (!rawParts.length) continue;

    // Hard domain invariant: a service NEVER has >2 turnos (merge closest disjoint sub-windows if rawParts > 2
    // without inventing fake nextTrip links across large garage breaks).
    if (rawParts.length > 2) {
      const merged = rawParts.map((p) => ({
        ...p,
        trips: [...p.trips],
        activeDurSec: p.durSec
      }));
      while (merged.length > 2) {
        let bestMergeIdx = 0;
        let bestMergeCost = Infinity;
        for (let i = 0; i < merged.length - 1; i++) {
          const a = merged[i];
          const b = merged[i + 1];
          const spanSec = Math.max(0, b.endSec - a.startSec);
          const activeSum = (a.activeDurSec || a.durSec) + (b.activeDurSec || b.durSec);
          const over8h = Math.max(0, spanSec - 8.5 * 3600);
          const cost = over8h * 4 + spanSec + activeSum * 0.25;
          if (cost < bestMergeCost) {
            bestMergeCost = cost;
            bestMergeIdx = i;
          }
        }
        const a = merged[bestMergeIdx];
        const b = merged[bestMergeIdx + 1];
        const combinedTrips = [...a.trips, ...b.trips].sort((x, y) => x.startSec - y.startSec);
        const startSec = combinedTrips[0].startSec;
        const endSec = combinedTrips[combinedTrips.length - 1].endSec;
        const mergedItem = {
          ...a,
          trips: combinedTrips,
          startSec,
          endSec,
          durSec: Math.max(0, endSec - startSec),
          activeDurSec: (a.activeDurSec || a.durSec) + (b.activeDurSec || b.durSec),
          isCortado: allowsCortado && Math.max(0, endSec - startSec) < 5.5 * 3600
        };
        if (peakServiceBms.has(a) || peakServiceBms.has(b)) peakServiceBms.add(mergedItem);
        merged.splice(bestMergeIdx, 2, mergedItem);
      }
      rawParts = merged;
    }

    // Only allow splitting a continuous run into T1+T2 when the service has 1 raw block;
    // when a service already has 2 distinct blocks, keep them strictly as T1 and T2 (never 3 turnos!).
    const parts =
      rawParts.length === 1
        ? splitContinuousShift(rawParts[0], { allowSplit: true })
        : rawParts.map((p) => splitContinuousShift(p, { allowSplit: false })[0]);

    parts.forEach((p) => {
      const firstTrip = p.trips[0] || null;
      const lastTrip = p.trips[p.trips.length - 1] || null;
      p.startPlace = firstTrip?.originPlace || '';
      p.endPlace = lastTrip?.destPlace || '';
      p.startStopId = firstTrip?.originStopId || '';
      p.startStopDesc = firstTrip?.originStopDesc || '';
      p.endStopId = lastTrip?.destStopId || '';
      p.endStopDesc = lastTrip?.destStopDesc || '';
    });

    // Harmonize short-layover same-terminal handoffs between consecutive non-cortado shifts
    for (let idx = 0; idx < parts.length - 1; idx++) {
      const curP = parts[idx];
      const nextP = parts[idx + 1];
      const gapSec = nextP.startSec - curP.endSec;
      if (!curP.isCortado && gapSec >= -120 && gapSec <= 35 * 60 && curP.endPlace && curP.endPlace === nextP.startPlace) {
        curP.relevoToNext = true;
        curP.isRelevoEnLinea = true;
        nextP.relevoFromPrev = true;
        nextP.isRelevoEnLinea = true;
        nextP.isCortado = false; // A continuous relevo continuation is NEVER a horario cortado
      }
    }

    const firstPart = parts[0];
    const hasRelevo = parts.some((p) => p.isRelevoEnLinea);
    if (firstPart.isCortado) cortadosCount++;
    else corridosCount++;
    if (hasRelevo) relevoEnLineaCount++;

    const serviceTurnos = parts.map((p, idx) => {
      const nextP = idx < parts.length - 1 ? parts[idx + 1] : null;
      const prevP = idx > 0 ? parts[idx - 1] : null;
      const relevoPlace = p.relevoToNext ? nextP?.startPlace || p.endPlace || '' : '';
      const prevRelevoPlace = p.relevoFromPrev ? p.startPlace || prevP?.endPlace || '' : '';
      const resumesFromCortado = Boolean(prevP && !p.relevoFromPrev && prevP.isCortado);
      return {
        blockId: `blk:${numCode}:${resolved.tipo}:${s}:t${idx + 1}`,
        turnoIndex: idx + 1,
        startSec: p.startSec,
        endSec: p.endSec,
        durationSec: p.durSec,
        isCortado: Boolean(p.isCortado),
        resumesFromCortado,
        isRelevoEnLinea: Boolean(p.isRelevoEnLinea),
        relevoFromPrev: Boolean(p.relevoFromPrev),
        relevoToNext: Boolean(p.relevoToNext),
        legCount: p.trips.length,
        shiftLaps: p.trips.length / 2,
        startPlace: p.startPlace,
        endPlace: p.endPlace,
        startStopId: p.startStopId,
        startStopDesc: p.startStopDesc,
        endStopId: p.endStopId,
        endStopDesc: p.endStopDesc,
        relevoPlace,
        prevRelevoPlace,
        nextStartSec: nextP ? nextP.startSec : null,
        nextStartPlace: nextP ? nextP.startPlace : ''
      };
    });

    fleetServices.push({
      serviceNumber: s,
      isCortadoMorning: firstPart.isCortado,
      isRelevoEnLinea: hasRelevo,
      startPlace: serviceTurnos[0]?.startPlace || '',
      endPlace: serviceTurnos[serviceTurnos.length - 1]?.endPlace || '',
      relevoPlaces: serviceTurnos.filter((t) => t.relevoToNext && t.relevoPlace).map((t) => t.relevoPlace),
      turnos: serviceTurnos
    });

    parts.forEach((p, idx) => {
      const turnoIndex = idx + 1;
      const tMeta = serviceTurnos[idx];
      const blockId = tMeta.blockId;
      const shiftLaps = p.trips.length / 2;
      const info = {
        blockId,
        serviceNumber: s,
        turnoIndex,
        serviceTurnosCount: parts.length,
        serviceTurnos,
        isPeakService: Boolean(p.isPeak),
        isCortado: Boolean(p.isCortado),
        resumesFromCortado: Boolean(tMeta.resumesFromCortado),
        isRelevoEnLinea: Boolean(p.isRelevoEnLinea),
        relevoFromPrev: Boolean(p.relevoFromPrev),
        relevoToNext: Boolean(p.relevoToNext),
        isInterprovincial,
        startSec: p.startSec,
        endSec: p.endSec,
        durationSec: p.durSec,
        legCount: p.trips.length,
        shiftLaps,
        startPlace: tMeta.startPlace,
        endPlace: tMeta.endPlace,
        startStopId: tMeta.startStopId,
        startStopDesc: tMeta.startStopDesc,
        endStopId: tMeta.endStopId,
        endStopDesc: tMeta.endStopDesc,
        relevoPlace: tMeta.relevoPlace,
        prevRelevoPlace: tMeta.prevRelevoPlace,
        nextStartSec: tMeta.nextStartSec,
        nextStartPlace: tMeta.nextStartPlace,
        trips: p.trips
      };

      // Per-shift lap numbering: strictly resets to Vuelta 1 on every new turno / relevo en línea!
      // Handles whole-lap (e.g. 5 vueltas = 10 legs) and half-lap (e.g. 4½ = 9 legs, 3½ = 7 legs) shifts accurately.
      p.trips.forEach((t, legIdx) => {
        const isHalfLap = p.trips.length % 2 === 1 && legIdx === p.trips.length - 1;
        const lap = isHalfLap ? Math.floor(legIdx / 2) + 0.5 : Math.floor(legIdx / 2) + 1;
        t.blockId = blockId;
        t.serviceNumber = s;
        t.turnoIndex = turnoIndex;
        t.serviceTurnosCount = parts.length;
        t.lapNumber = lap;
        t.shiftLaps = shiftLaps;
        t.isHalfLap = isHalfLap;
        t.isCortadoBlock = p.isCortado;
        t.isRelevoEnLinea = p.isRelevoEnLinea;
        t.blockInfo = info;
      });

      blockInfos.push(info);
      blockInfoById.set(blockId, info);
    });
  }

  const fleetSummary = {
    totalServices: fleetServices.length,
    corridosCount,
    cortadosCount,
    middayValleyCount: Math.min(fleetServices.length, middayValleyCount),
    relevoEnLineaCount,
    services: fleetServices
  };

  const model = {
    codLinea: numCode,
    tipoDia: resolved.tipo,
    exactTipo: resolved.exact,
    isInterprovincial,
    branches,
    primaryBranch,
    branchTrips,
    tripByKey,
    blocks: blockInfos,
    blockInfoById,
    fleetSummary,
    getTripsForBranch: (b) => branchTrips.get(getBranchKey(b)) || []
  };
  byTipo.set(cacheKey, model);
  return model;
}

/**
 * Maps every scheduled pass slot at `stopId` to its reconstructed continuous vehicle rotation block
 * (Servicio/Bloque, vuelta number, variable lap durations, and whether the rotation is cortado or continuo).
 */
export function buildStopTimetableBlocks(model, stopId, stopCoords) {
  const slotMetaByHora = new Map(); // 'HH:MM' or 'HH:MM|NORM_BANDERA' -> { trip, blockInfo, lapAtStop, totalLapsAtStop, stopSlots }
  const blockSlotsById = new Map(); // blockId -> Array<{ hora, sec, trip, lapAtStop }>
  if (!model || !stopCoords) return { slotMetaByHora, blockSlotsById };

  const cleanId = String(stopId || '').trim().toUpperCase();
  const stopBranches = pickStopBranches(model.branches, stopId, stopCoords);
  if (!stopBranches.length) return { slotMetaByHora, blockSlotsById };

  for (const sb of stopBranches) {
    const sp = projectOnPolyline(sb.pts, sb.cum, stopCoords.lat, stopCoords.lng);
    const normSbBandera = normalizeBandera(sb.bandera || '');
    for (const tr of model.getTripsForBranch(sb)) {
      const stSec = getTripStopSec(tr, stopId, sp?.along ?? 0);
      if (stSec === null) continue;
      const rawSec = cleanId && tr.rawStopTimeMap?.has(cleanId) ? tr.rawStopTimeMap.get(cleanId) : stSec;
      const hora = formatSecHHMM(Math.floor(rawSec));
      const bId = tr.blockId || tr.tripKey;
      if (!blockSlotsById.has(bId)) blockSlotsById.set(bId, []);
      blockSlotsById.get(bId).push({ hora, sec: stSec, rawSec, trip: tr, normBandera: normSbBandera });
    }
  }

  for (const [bId, slots] of blockSlotsById.entries()) {
    slots.sort((a, b) => a.sec - b.sec);
    const info = model.blockInfoById?.get(bId) || null;
    slots.forEach((s, idx) => {
      s.lapAtStop = idx + 1;
      s.deltaPrevMin = idx > 0 ? Math.round((s.sec - slots[idx - 1].sec) / 60) : null;
      const meta = {
        hora: s.hora,
        sec: s.sec,
        trip: s.trip,
        blockId: bId,
        blockInfo: info,
        lapAtStop: idx + 1,
        totalLapsAtStop: slots.length,
        stopSlots: slots
      };
      if (s.normBandera) {
        const bandKey = `${s.hora}|${s.normBandera}`;
        if (!slotMetaByHora.has(bandKey)) {
          slotMetaByHora.set(bandKey, meta);
        }
      }
      if (!slotMetaByHora.has(s.hora)) {
        slotMetaByHora.set(s.hora, meta);
      }
    });
  }

  return { slotMetaByHora, blockSlotsById };
}

/**
 * Computes the scheduled passage second of `trip` at a target spatial coordinate `along` (meters).
 */
export function getTripSecAtAlong(trip, along) {
  const pts = trip?.points;
  if (!pts || pts.length === 0) return null;
  if (along <= pts[0].along) return pts[0].sec;
  if (along >= pts[pts.length - 1].along) return pts[pts.length - 1].sec;
  let lo = 0;
  let hi = pts.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pts[mid + 1].along < along) lo = mid + 1;
    else hi = mid;
  }
  const a = pts[lo];
  const b = pts[lo + 1];
  const span = Math.max(0.001, b.along - a.along);
  const targetFrac = Math.max(0, Math.min(1, (along - a.along) / span));
  // Exact inverse of evalPointsAtSec's monotonic S-curve so evalPointsAtSec(secAt(along)) === along
  let u = targetFrac;
  for (let i = 0; i < 4; i++) {
    const f = 0.84 * u + 0.08 * (1 - Math.cos(Math.PI * u)) - targetFrac;
    const df = 0.84 + 0.08 * Math.PI * Math.sin(Math.PI * u);
    u -= f / df;
  }
  return a.sec + Math.max(0, Math.min(1, u)) * (b.sec - a.sec);
}

/**
 * Computes the scheduled passage second of `trip` at a target stop (by exact stopId or by `along` interpolation).
 */
export function getTripStopSec(trip, stopId, stopAlong) {
  const cleanId = String(stopId || '').trim().toUpperCase();
  if (cleanId && trip.stopTimeMap.has(cleanId)) {
    return trip.stopTimeMap.get(cleanId);
  }
  return getTripSecAtAlong(trip, stopAlong);
}

/**
 * Evaluates a single branch trip's exact position `along(t)` and speed at effective clock `tEff` (seconds of day).
 */
function evalPointsAtSec(points, tEff) {
  if (!points || points.length === 0) return null;
  if (tEff <= points[0].sec) {
    return { along: points[0].along, speedMps: 0 };
  }
  const last = points[points.length - 1];
  if (tEff >= last.sec) {
    return { along: last.along, speedMps: 0 };
  }
  let lo = 0;
  let hi = points.length - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid + 1].sec < tEff) lo = mid + 1;
    else hi = mid;
  }
  const a = points[lo];
  const b = points[lo + 1];
  const dt = Math.max(0.5, b.sec - a.sec);
  const dist = Math.max(0, b.along - a.along);
  const u = Math.max(0, Math.min(1, (tEff - a.sec) / dt));
  const uSmooth = 0.84 * u + 0.16 * (0.5 - 0.5 * Math.cos(Math.PI * u));
  const duDt = (0.84 + 0.16 * 0.5 * Math.PI * Math.sin(Math.PI * u)) / dt;
  return {
    along: a.along + dist * uSmooth,
    speedMps: Math.max(0, Math.min(25.0, dist * duDt))
  };
}

function resolveSegmentSpeedMps(points, segIdx) {
  const n = points.length - 1;
  if (n <= 0) return null;
  const idx = Math.max(0, Math.min(n - 1, segIdx));
  const check = (k) => {
    const a = points[k];
    const b = points[k + 1];
    const ds = (b?.along ?? 0) - (a?.along ?? 0);
    const dt = (b?.sec ?? 0) - (a?.sec ?? 0);
    if (ds >= 10 && dt >= 1) {
      return Math.max(1.8, Math.min(22.0, ds / dt));
    }
    return null;
  };
  const direct = check(idx);
  if (direct !== null) return direct;
  for (let off = 1; off <= 4; off++) {
    if (idx + off < n) {
      const r = check(idx + off);
      if (r !== null) return r;
    }
    if (idx - off >= 0) {
      const l = check(idx - off);
      if (l !== null) return l;
    }
  }
  return null;
}

function findPointSegmentByAlong(points, along) {
  const n = points.length;
  if (n < 2) return 0;
  if (along <= points[0].along) return 0;
  if (along >= points[n - 1].along) return n - 2;
  let lo = 0;
  let hi = n - 2;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid + 1].along < along) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Returns the scheduled commercial segment speed (m/s) along `trip` at `along` meters.
 * Captures both spatial corridor speed (downtown vs avenue vs bridge) and time-of-day traffic.
 */
export function getTripLocalSpeedMps(trip, along) {
  const pts = trip?.points;
  if (!pts || pts.length < 2 || !Number.isFinite(along)) return null;
  const idx = findPointSegmentByAlong(pts, along);
  return resolveSegmentSpeedMps(pts, idx);
}

/**
 * Scales the local scheduled segment speed by the vehicle's observed real-time `paceFactor`,
 * applying a conservative cap on high-speed highway/bridge corridors so downtown variance
 * never predicts unrealistic highway speeds.
 */
export function getPaceAdjustedTripSpeedMps(trip, along, paceFactor = 1.0) {
  const localV = getTripLocalSpeedMps(trip, along);
  if (localV === null) return null;
  const p = Number.isFinite(paceFactor) ? paceFactor : 1.0;
  const segPace = localV >= 9.5 ? Math.max(0.72, Math.min(1.28, p)) : Math.max(0.55, Math.min(1.55, p));
  return Math.max(1.6, Math.min(22.0, localV * segPace));
}

/**
 * Integrates forward along `trip` from `startAlong` over `deltaSec` real seconds using the exact
 * same piecewise pace-adjusted velocity field as `getPaceAdjustedTripSpeedMps`, ensuring 0 drift
 * between GPS-age compensation and continuous 60fps simulation.
 */
export function projectAlongTripBySeconds(trip, startAlong, deltaSec, paceFactor = 1.0, maxAlong = Infinity) {
  const pts = trip?.points;
  if (!pts || pts.length < 2 || !Number.isFinite(startAlong) || !Number.isFinite(deltaSec) || deltaSec <= 0) {
    return null;
  }
  const lastAlong = pts[pts.length - 1].along;
  const capAlong = Math.min(Number.isFinite(maxAlong) ? maxAlong : lastAlong, lastAlong);
  if (startAlong >= capAlong) {
    const vEnd = getPaceAdjustedTripSpeedMps(trip, capAlong, paceFactor) || 0;
    return { along: capAlong, deltaMeters: 0, localSpeedMps: vEnd };
  }

  let cur = Math.max(0, startAlong);
  let remT = deltaSec;
  let lastSpeed = getPaceAdjustedTripSpeedMps(trip, cur, paceFactor) || 4.5;
  let guard = 0;

  while (remT > 0.01 && cur < capAlong - 0.01 && guard++ < pts.length + 4) {
    let segIdx;
    let segEnd;
    if (cur < pts[0].along - 0.01) {
      segIdx = 0;
      segEnd = Math.min(capAlong, pts[0].along);
    } else {
      segIdx = findPointSegmentByAlong(pts, cur + 0.001);
      segEnd = Math.min(capAlong, pts[segIdx + 1].along);
    }

    const baseV = resolveSegmentSpeedMps(pts, segIdx);
    if (baseV === null) break;
    const p = Number.isFinite(paceFactor) ? paceFactor : 1.0;
    const segPace = baseV >= 9.5 ? Math.max(0.72, Math.min(1.28, p)) : Math.max(0.55, Math.min(1.55, p));
    const v = Math.max(1.6, Math.min(22.0, baseV * segPace));
    lastSpeed = v;

    const segDist = Math.max(0, segEnd - cur);
    if (segDist <= 0.01) {
      cur = Math.min(capAlong, cur + 0.05);
      continue;
    }

    const tNeed = segDist / v;
    if (remT >= tNeed) {
      cur = segEnd;
      remT -= tNeed;
    } else {
      cur = Math.min(capAlong, cur + v * remT);
      remT = 0;
    }
  }

  return {
    along: cur,
    deltaMeters: Math.max(0, cur - startAlong),
    localSpeedMps: lastSpeed
  };
}

/**
 * Measures the vehicle's real-time pace ratio (`scheduledTime / actualTime`) across two consecutive
 * GPS projections `(prevAlong -> curAlong)` separated by `dtSec` real seconds.
 * Values > 1.0 mean the bus is moving faster than timetable; < 1.0 means slower traffic.
 */
export function measureTripPaceFactor(trip, prevAlong, curAlong, dtSec) {
  const pts = trip?.points;
  if (
    !pts ||
    pts.length < 2 ||
    !Number.isFinite(prevAlong) ||
    !Number.isFinite(curAlong) ||
    !Number.isFinite(dtSec)
  ) {
    return null;
  }
  if (curAlong - prevAlong < 18 || dtSec < 6 || dtSec > 240) return null;

  const start = Math.max(pts[0].along, prevAlong);
  const end = Math.min(pts[pts.length - 1].along, curAlong);
  if (end - start < 15) return null;

  let cur = start;
  let schedDt = 0;
  let guard = 0;
  while (cur < end - 0.01 && guard++ < pts.length + 2) {
    const segIdx = findPointSegmentByAlong(pts, cur + 0.001);
    const segEnd = Math.min(end, pts[segIdx + 1].along);
    const segV = resolveSegmentSpeedMps(pts, segIdx);
    const segDist = Math.max(0, segEnd - cur);
    if (segV === null || segDist <= 0.01) {
      cur = Math.min(end, cur + 0.05);
      continue;
    }
    schedDt += segDist / segV;
    cur = segEnd;
  }

  if (schedDt < 5) return null;
  // Scale schedDt proportionally if prevAlong/curAlong slightly extended past first/last timed stop
  const coveredFrac = (end - start) / Math.max(1, curAlong - prevAlong);
  const effDt = dtSec * coveredFrac;
  if (effDt < 5) return null;
  return Math.max(0.55, Math.min(1.55, schedDt / effDt));
}


function isAtBranchStartTerminal(branch, projAlong, lat, lng, incomingBranch = null) {
  if (!branch?.pts?.length) return false;
  const headLen = branch.connectorHeadLen || 0;
  const firstStopAlong = branch.orderedStops?.[0]?.along ?? 0;
  const maxStartAlong = Math.min(360 + headLen, Math.max(240 + headLen, firstStopAlong + 145));
  if (projAlong <= maxStartAlong) return true;
  const startPt = branch.pts[0];
  if ((distanceMeters(lat, lng, startPt[0], startPt[1]) ?? Infinity) <= 250) return true;
  const incPts = incomingBranch?.pts;
  if (incPts?.length) {
    const incEndPt = incPts[incPts.length - 1];
    if ((distanceMeters(lat, lng, incEndPt[0], incEndPt[1]) ?? Infinity) <= 250) return true;
  }
  return false;
}

function isAtBranchEndTerminal(branch, projAlong, lat, lng, outgoingBranch = null) {
  if (!branch?.pts?.length) return false;
  const remToEnd = Math.max(0, (branch.totalLen ?? 0) - projAlong);
  if (remToEnd <= 380) return true;
  const endPt = branch.pts[branch.pts.length - 1];
  if ((distanceMeters(lat, lng, endPt[0], endPt[1]) ?? Infinity) <= 250) return true;
  const outStartPt = outgoingBranch?.pts?.[0];
  if (outStartPt && (distanceMeters(lat, lng, outStartPt[0], outStartPt[1]) ?? Infinity) <= 250) return true;
  return false;
}

function unitVector(lat1, lng1, lat2, lng2) {
  const cosLat = Math.cos(((lat1 + lat2) * 0.5 * Math.PI) / 180);
  const dx = (lng2 - lng1) * cosLat;
  const dy = lat2 - lat1;
  const len = Math.hypot(dx, dy);
  if (len < 1e-9) return null;
  return [dx / len, dy / len];
}

/**
 * Builds a spatial-temporal GPS anchor for `trip` from a last-known GPS fix `(lat, lng, clockSec)`.
 * Evaluates up to 3 legs along the vehicle block (`trip`, `prevTrip`, and `prevTrip.prevTrip` / full_cycle)
 * choosing the leg whose scheduled time at the GPS projection best matches `clockSec + fallbackDesvioSec`.
 *
 * Enforces:
 *  1) Punta de línea (cabecera) departure rule: an early bus at a cabecera waits until `trip.startSec` and
 *     departs punctually on time (`initialOffsetSec = 0`).
 *  2) Two-way street & pre-departure anti-U-turn protection: uses GPS heading vector (`prevFix -> (lat, lng)`
 *     vs `proj.tangent`), pre-departure mid-route guards, and `preferredLeg` continuity so a bus driving toward
 *     a cabecera on a two-way street (like Av. Sarmiento / Plaza 25 de Mayo) NEVER flips direction onto the
 *     return leg before reaching the cabecera!
 */
export function buildGpsAnchorForTrip(trip, lat, lng, clockSec, fallbackDesvioSec = 0, options = {}) {
  if (!trip || typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    return null;
  }
  if (!Number.isFinite(clockSec)) return null;

  const effClock = toServiceSec(clockSec);
  const prevFix = options?.prevFix || null;
  const preferredLeg = options?.preferredLeg || null;
  let gpsDir = null;
  if (
    prevFix &&
    typeof prevFix.lat === 'number' &&
    typeof prevFix.lng === 'number' &&
    (distanceMeters(prevFix.lat, prevFix.lng, lat, lng) ?? 0) >= 20
  ) {
    gpsDir = unitVector(prevFix.lat, prevFix.lng, lat, lng);
  }

  const candidates = [{ t: trip, depth: 0 }];
  if (trip.prevTrip) {
    candidates.push({ t: trip.prevTrip, depth: 1 });
    if (trip.prevTrip.prevTrip) {
      candidates.push({ t: trip.prevTrip.prevTrip, depth: 2 });
    }
  }

  let best = null;
  let bestScore = Infinity;

  for (const cand of candidates) {
    const proj = projectOnPolyline(cand.t.branch.pts, cand.t.branch.cum, lat, lng);
    if (!proj || proj.perp > 150) continue;

    const schedSecAtAnchor = getTripSecAtAlong(cand.t, proj.along);
    if (schedSecAtAnchor === null) continue;

    let rawOffset = schedSecAtAnchor - effClock;
    if (rawOffset > 43200) rawOffset -= 86400;
    if (rawOffset < -43200) rawOffset += 86400;

    // Sanity guard: ignore anchor if > 60 min off schedule (stale/different cycle)
    if (Math.abs(rawOffset) > 60 * 60) continue;

    // Check if the bus is parked/staging at `trip`'s origin cabecera (start of `trip` or arrival end of `prevTrip`)
    const atTripOriginCabecera =
      (cand.depth === 0 && isAtBranchStartTerminal(trip.branch, proj.along, lat, lng, trip.prevTrip?.branch)) ||
      (cand.depth === 1 && isAtBranchEndTerminal(cand.t.branch, proj.along, lat, lng, trip.branch));

    const tripDepRefSec = cand.depth === 0 ? Math.max(trip.startSec, schedSecAtAnchor) : trip.startSec;
    const waitingAtTripOrigin =
      atTripOriginCabecera &&
      (effClock <= tripDepRefSec + 20 ||
        (cand.depth === 0 && rawOffset > 0) ||
        (fallbackDesvioSec > 0 && effClock <= tripDepRefSec + 240));

    // Check if the bus is parked/staging at `prevTrip`'s origin cabecera (start of `prevTrip` or arrival end of `prev.prevTrip`)
    const prevTrip = trip.prevTrip;
    const atPrevOriginCabecera =
      Boolean(prevTrip) &&
      !waitingAtTripOrigin &&
      ((cand.depth === 1 && isAtBranchStartTerminal(prevTrip.branch, proj.along, lat, lng, prevTrip.prevTrip?.branch)) ||
        (cand.depth === 2 && isAtBranchEndTerminal(cand.t.branch, proj.along, lat, lng, prevTrip.branch)));

    let waitingAtPrevOrigin = false;
    if (atPrevOriginCabecera && prevTrip) {
      const prevDepRefSec = cand.depth === 1 ? Math.max(prevTrip.startSec, schedSecAtAnchor) : prevTrip.startSec;
      waitingAtPrevOrigin =
        effClock <= prevDepRefSec + 20 ||
        (cand.depth === 1 && rawOffset > 0) ||
        (fallbackDesvioSec > 0 && effClock <= prevDepRefSec + 240);
    }

    let score;
    let initialOffsetSec = rawOffset;
    if (waitingAtTripOrigin) {
      // Waiting at `trip` origin punta de línea ahead of departure: lock to closest terminal polyline and reset offset to 0 (punctual departure!)
      initialOffsetSec = 0;
      score = proj.perp + cand.depth * 18;
    } else if (waitingAtPrevOrigin) {
      initialOffsetSec = 0;
      score = proj.perp + (cand.depth - 1) * 18 + 30;
    } else {
      // Score against known desvioSec so buses near turnarounds (shared streets) lock to the exact real leg!
      let desvioErr = Math.abs(rawOffset - (fallbackDesvioSec || 0));
      if (desvioErr > 43200) desvioErr = 86400 - desvioErr;
      score = desvioErr + cand.depth * 25;

      // 1) Pre-departure mid-route guard on two-way streets:
      //    A bus cannot already be mid-route (`!atTripOriginCabecera`) on `trip` (`depth === 0`) when the real clock
      //    is still minutes before `trip.startSec` while `prevTrip` (`depth === 1`) is actively running toward the cabecera!
      if (
        cand.depth === 0 &&
        !atTripOriginCabecera &&
        prevTrip &&
        effClock < trip.startSec - 150 &&
        effClock <= prevTrip.endSec + 600
      ) {
        score += 2200;
      }
      if (
        cand.depth === 1 &&
        !atPrevOriginCabecera &&
        prevTrip?.prevTrip &&
        effClock < prevTrip.startSec - 150 &&
        effClock <= prevTrip.prevTrip.endSec + 600
      ) {
        score += 2200;
      }

      // 2) Real GPS heading vector alignment against polyline tangent (prevents U-turns on shared two-way avenues!)
      if (gpsDir && proj.tangent) {
        const dot = gpsDir[0] * proj.tangent[0] + gpsDir[1] * proj.tangent[1];
        if (dot < -0.25) {
          score += 2400; // moving in the opposite direction of this branch!
        } else if (dot > 0.35) {
          score -= 180; // moving in the exact direction of this branch!
        }
      }

      // 3) Continuity with already-resolved live leg (`preferredLeg`)
      if (preferredLeg === 'previous_leg') {
        if (cand.depth === 1) score -= 160;
        else if (cand.depth === 0 && effClock < trip.startSec) score += 700;
      } else if (preferredLeg === 'full_cycle') {
        if (cand.depth === 2) score -= 160;
        else if (cand.depth === 0 && effClock < trip.startSec) score += 700;
      } else if (preferredLeg === 'direct' && cand.depth === 0 && effClock >= trip.startSec - 120) {
        score -= 120;
      }
    }

    if (score < bestScore) {
      bestScore = score;
      best = {
        trip: cand.t,
        branch: cand.t.branch,
        isStopBranch: cand.depth === 0,
        legDepth: cand.depth,
        along: proj.along,
        clockSec: effClock,
        initialOffsetSec,
        atOriginTerminal: waitingAtTripOrigin,
        atPrevOriginTerminal: waitingAtPrevOrigin,
        terminalWaitUntilSec: waitingAtTripOrigin
          ? trip.startSec
          : waitingAtPrevOrigin && prevTrip
            ? prevTrip.startSec
            : null
      };
    }
  }

  return best;
}

/**
 * Evaluates the exact real-time state of a scheduled trip approaching `stopProj` on `trip.branch`
 * across up to 3 vehicle-block legs (`trip`, `prevTrip`, and `prevTrip.prevTrip` / `full_cycle`).
 *
 * Enforces physical cabecera rules:
 *  - When a bus is at a punta de línea ahead of schedule (`anchor.atOriginTerminal` or after arriving early
 *    from `prevTrip`), it waits quietly at the cabecera (`speedMps = 0, isAtTerminal = true`) until the
 *    scheduled departure time (`effNow >= trip.startSec`) and then departs punctually (`effectiveOffsetSec = 0`),
 *    neither early nor late!
 *  - When a bus is mid-route or late, it starts right from its last GPS position and gradually recovers delay.
 */
function branchTurnaroundGap(fromBranch, toBranch) {
  const a = fromBranch?.pts?.[fromBranch.pts.length - 1];
  const b = toBranch?.pts?.[0];
  if (!a || !b) return 0;
  return distanceMeters(a[0], a[1], b[0], b[1]) || 0;
}

export function evaluateTripState(
  trip,
  stopId,
  stopProj,
  nowSec,
  desvioSec = 0,
  options = {}
) {
  const { maxAheadSec = 240 * 60, anchor = null } = options || {};
  if (!trip || !stopProj) return null;
  const targetStopSec = getTripStopSec(trip, stopId, stopProj.along);
  if (targetStopSec === null) return null;

  const effNow = toServiceSec(nowSec);

  // Only reject as already-passed if anchored directly on THIS trip (`legDepth === 0`) past `stopProj.along`!
  // Never reject a `legDepth === 2` (`full_cycle`) bus finishing the previous lap!
  const isAnchorOnThisLeg = anchor && (anchor.legDepth === 0 || (anchor.legDepth === undefined && anchor.isStopBranch));
  if (isAnchorOnThisLeg && !anchor.atOriginTerminal && anchor.along > stopProj.along + 60) {
    return null;
  }

  const stopBranch = trip.branch;

  // ── Case 0: Bus was last seen parked/waiting at `trip`'s origin punta de línea ahead of `trip.startSec` ──
  // Must stay completely stationary at its exact cabecera spot until `effNow >= trip.startSec`,
  // and then depart punctually on time (`effectiveOffsetSec = 0`: neither early nor late)!
  if (anchor?.atOriginTerminal) {
    const etaSec = targetStopSec - effNow; // effectiveOffsetSec === 0 (punctual departure at trip.startSec)
    if (etaSec < -45 || etaSec > maxAheadSec) return null;

    const termBranch = anchor.branch || stopBranch;
    const termAlong = Number.isFinite(anchor.along) ? anchor.along : 0;
    const inOpp = termBranch !== stopBranch;
    const oppRem = inOpp ? Math.max(0, termBranch.totalLen - termAlong) : 0;
    const gapOppToStop = inOpp ? branchTurnaroundGap(termBranch, stopBranch) : 0;

    if (effNow < trip.startSec) {
      const sample = sampleBranchAtAlong(termBranch, termAlong) || sampleBranchAtAlong(stopBranch, 0);
      if (!sample) return null;
      const remainingMeters = inOpp ? oppRem + gapOppToStop + stopProj.along : Math.max(0, stopProj.along - termAlong);
      return {
        activeBranch: termBranch,
        activeAlong: termAlong,
        viaBranch: null,
        legDepth: inOpp ? 1 : 0,
        lat: sample.lat,
        lng: sample.lng,
        remainingMeters,
        etaSec: Math.max(0, etaSec),
        speedMps: 0,
        isAtTerminal: true,
        inOppositeLeg: inOpp,
        inNextCycle: false,
        realBandera: termBranch.bandera,
        realBanderaColor: termBranch.color,
        effectiveOffsetSec: 0,
        targetStopSec
      };
    }

    // `effNow >= trip.startSec`: depart punctually right at `trip.startSec` from the exact anchored cabecera spot (0.00 m jump!)
    const ev = evalPointsAtSec(trip.points, Math.min(effNow, targetStopSec));
    const u = stopProj.along > 1 ? Math.max(0, Math.min(1, ev.along / stopProj.along)) : 1;

    if (inOpp && oppRem + gapOppToStop > 1) {
      const totalDist = oppRem + gapOppToStop + stopProj.along;
      const travelled = u * totalDist;
      const scale = totalDist / Math.max(1, stopProj.along);
      if (travelled < oppRem) {
        const curAlong = Math.min(termBranch.totalLen, termAlong + travelled);
        const sample = sampleBranchAtAlong(termBranch, curAlong);
        if (!sample) return null;
        const remainingMeters = Math.max(0, totalDist - travelled);
        const spd = Math.min(25.0, ev.speedMps * scale);
        return {
          activeBranch: termBranch,
          activeAlong: curAlong,
          viaBranch: null,
          legDepth: 1,
          lat: sample.lat,
          lng: sample.lng,
          remainingMeters,
          etaSec: Math.max(0, etaSec),
          speedMps: spd,
          isAtTerminal: spd <= 0.05,
          inOppositeLeg: true,
          inNextCycle: false,
          realBandera: termBranch.bandera,
          realBanderaColor: termBranch.color,
          effectiveOffsetSec: 0,
          targetStopSec
        };
      }
      if (gapOppToStop > 0.5 && travelled < oppRem + gapOppToStop) {
        const endA = termBranch.pts[termBranch.pts.length - 1];
        const startB = stopBranch.pts[0];
        const frac = Math.max(0, Math.min(1, (travelled - oppRem) / gapOppToStop));
        const lat = endA[0] + (startB[0] - endA[0]) * frac;
        const lng = endA[1] + (startB[1] - endA[1]) * frac;
        const remainingMeters = Math.max(0, totalDist - travelled);
        const spd = Math.min(25.0, ev.speedMps * scale);
        return {
          activeBranch: termBranch,
          activeAlong: termBranch.totalLen,
          viaBranch: null,
          legDepth: 1,
          lat,
          lng,
          remainingMeters,
          etaSec: Math.max(0, etaSec),
          speedMps: spd,
          isAtTerminal: false,
          inOppositeLeg: true,
          inNextCycle: false,
          realBandera: termBranch.bandera,
          realBanderaColor: termBranch.color,
          effectiveOffsetSec: 0,
          targetStopSec
        };
      }
      const along = Math.min(stopProj.along, Math.max(0, travelled - oppRem - gapOppToStop));
      const sample = sampleBranchAtAlong(stopBranch, along);
      if (!sample) return null;
      const remainingMeters = Math.max(0, stopProj.along - along);
      const spd = remainingMeters <= 5 ? 0 : Math.min(25.0, ev.speedMps * scale);
      return {
        activeBranch: stopBranch,
        activeAlong: along,
        viaBranch: null,
        legDepth: 0,
        lat: sample.lat,
        lng: sample.lng,
        remainingMeters,
        etaSec: Math.max(0, etaSec),
        speedMps: spd,
        isAtTerminal: false,
        inOppositeLeg: false,
        inNextCycle: false,
        realBandera: stopBranch.bandera,
        realBanderaColor: stopBranch.color,
        effectiveOffsetSec: 0,
        targetStopSec
      };
    }

    const startAlong = Math.min(termAlong, Math.max(0, stopProj.along - 10));
    const span = Math.max(1, stopProj.along - startAlong);
    const along = Math.min(stopProj.along, startAlong + u * span);
    const sample = sampleBranchAtAlong(stopBranch, along);
    if (!sample) return null;
    const remainingMeters = Math.max(0, stopProj.along - along);
    const scale = span / Math.max(1, stopProj.along);
    const spd = remainingMeters <= 5 ? 0 : Math.min(25.0, ev.speedMps * scale);
    return {
      activeBranch: stopBranch,
      activeAlong: along,
      viaBranch: null,
      legDepth: 0,
      lat: sample.lat,
      lng: sample.lng,
      remainingMeters,
      etaSec: Math.max(0, etaSec),
      speedMps: spd,
      isAtTerminal: spd <= 0.05,
      inOppositeLeg: false,
      inNextCycle: false,
      realBandera: stopBranch.bandera,
      realBanderaColor: stopBranch.color,
      effectiveOffsetSec: 0,
      targetStopSec
    };
  }

  // ── Compute per-leg schedule offsets enforcing cabecera advance absorption ──
  // An early bus (`> 0`) on `pp` or `prev` (or without a mid-route `legDepth === 0` GPS anchor)
  // NEVER departs a punta de línea early: its positive advance is absorbed to `0` at the cabecera!
  let baseOffsetSec = desvioSec || 0;
  if (anchor && Number.isFinite(anchor.clockSec) && Number.isFinite(anchor.initialOffsetSec)) {
    const elapsedSec = Math.max(0, effNow - anchor.clockSec);
    baseOffsetSec = anchor.atPrevOriginTerminal ? 0 : computeGradualOffsetSec(anchor.initialOffsetSec, elapsedSec);
  }

  const originDepth = anchor && typeof anchor.legDepth === 'number' ? anchor.legDepth : 0;
  const observedMidRouteOnTrip = Boolean(anchor && originDepth === 0 && !anchor.atOriginTerminal);

  const prev = trip.prevTrip || null;
  const pp = prev?.prevTrip || null;

  const offsetPP = originDepth === 2 ? baseOffsetSec : 0;
  let offsetPrev = baseOffsetSec;
  if (anchor?.atPrevOriginTerminal) {
    offsetPrev = 0;
  } else if (originDepth === 2 && prev && pp) {
    const layPPToPrev = Math.max(0, prev.startSec - pp.endSec);
    offsetPrev = offsetPP >= 0 ? 0 : Math.min(0, offsetPP + Math.max(0, layPPToPrev - 90));
  } else if (!anchor && offsetPrev > 0) {
    // Without a mid-route GPS anchor on prevTrip, never depart prevTrip's origin cabecera early
    if (prev && effNow < prev.startSec) offsetPrev = 0;
  }

  let offsetTrip;
  if (observedMidRouteOnTrip) {
    offsetTrip = baseOffsetSec;
  } else if (offsetPrev >= 0) {
    // Early or on-time bus arriving at (or waiting at) `trip`'s origin cabecera -> waits for `trip.startSec` and departs ON TIME (0)!
    offsetTrip = 0;
  } else if (originDepth >= 1 && prev) {
    // Late bus arriving from `prevTrip` -> cabecera layover absorbs delay (keeping 90 s turnaround)
    const layPrevToTrip = Math.max(0, trip.startSec - prev.endSec);
    offsetTrip = Math.min(0, offsetPrev + Math.max(0, layPrevToTrip - 90));
  } else {
    offsetTrip = offsetPrev; // (< 0, late)
  }

  const tEffTrip = effNow + offsetTrip;
  const tEffPrev = effNow + offsetPrev;
  const tEffPP = effNow + offsetPP;
  const etaSec = targetStopSec - tEffTrip;

  // Already passed the stop by more than 45 s, or beyond horizon
  if (etaSec < -45 || etaSec > maxAheadSec) return null;

  const speedFactorTrip = offsetTrip < -30 ? 1.08 : offsetTrip > 30 ? 0.94 : 1.0;
  const speedFactorPrev = offsetPrev < -30 ? 1.08 : offsetPrev > 30 ? 0.94 : 1.0;
  const speedFactorPP = offsetPP < -30 ? 1.08 : offsetPP > 30 ? 0.94 : 1.0;

  // 1) Directly on stopBranch (`legDepth = 0`, approaching or arriving at stop)
  if (tEffTrip >= trip.startSec) {
    const ev = evalPointsAtSec(trip.points, Math.min(tEffTrip, targetStopSec));
    const along = Math.min(stopProj.along, ev.along);
    const sample = sampleBranchAtAlong(stopBranch, along);
    if (!sample) return null;
    const remainingMeters = Math.max(0, stopProj.along - along);
    const spd = remainingMeters <= 5 ? 0 : Math.min(25.0, ev.speedMps * speedFactorTrip);
    return {
      activeBranch: stopBranch,
      activeAlong: along,
      viaBranch: null,
      legDepth: 0,
      lat: sample.lat,
      lng: sample.lng,
      remainingMeters,
      etaSec: Math.max(0, etaSec),
      speedMps: spd,
      isAtTerminal: spd <= 0.05 && along <= 30,
      inOppositeLeg: false,
      inNextCycle: false,
      realBandera: stopBranch.bandera,
      realBanderaColor: stopBranch.color,
      effectiveOffsetSec: offsetTrip,
      targetStopSec
    };
  }

  // 2) Chained return/feeder leg (`trip.prevTrip`, `legDepth = 1`) and turnaround layovers
  if (prev) {
    const gapPrevToStop = branchTurnaroundGap(prev.branch, stopBranch);

    // 2a) Resting at `trip` origin cabecera between `prev.endSec` (at `tEffPrev`) and `trip.startSec` (at `tEffTrip`)
    if (tEffPrev >= prev.endSec) {
      const sample = sampleBranchAtAlong(stopBranch, 0);
      if (!sample) return null;
      return {
        activeBranch: stopBranch,
        activeAlong: 0,
        viaBranch: null,
        legDepth: 0,
        lat: sample.lat,
        lng: sample.lng,
        remainingMeters: stopProj.along,
        etaSec: Math.max(0, etaSec),
        speedMps: 0,
        isAtTerminal: true,
        inOppositeLeg: false,
        inNextCycle: false,
        realBandera: stopBranch.bandera,
        realBanderaColor: stopBranch.color,
        effectiveOffsetSec: offsetTrip,
        targetStopSec
      };
    }

    // 2a-bis) Anchored waiting at `prevTrip`'s origin cabecera before `prev.startSec`
    if (anchor?.atPrevOriginTerminal && effNow < prev.startSec) {
      const termBranch = anchor.branch || prev.branch;
      const termAlong = Number.isFinite(anchor.along) ? anchor.along : 0;
      const sample = sampleBranchAtAlong(termBranch, termAlong) || sampleBranchAtAlong(prev.branch, 0);
      if (!sample) return null;
      const inPP = termBranch !== prev.branch;
      const ppRem = inPP ? Math.max(0, termBranch.totalLen - termAlong) : 0;
      const gapPPToPrev = inPP ? branchTurnaroundGap(termBranch, prev.branch) : 0;
      const remainingMeters = inPP
        ? ppRem + gapPPToPrev + prev.branch.totalLen + gapPrevToStop + stopProj.along
        : Math.max(0, prev.branch.totalLen - termAlong) + gapPrevToStop + stopProj.along;
      return {
        activeBranch: termBranch,
        activeAlong: termAlong,
        viaBranch: inPP ? prev.branch : null,
        legDepth: inPP ? 2 : 1,
        lat: sample.lat,
        lng: sample.lng,
        remainingMeters,
        etaSec: Math.max(0, etaSec),
        speedMps: 0,
        isAtTerminal: true,
        inOppositeLeg: !inPP,
        inNextCycle: inPP,
        realBandera: termBranch.bandera,
        realBanderaColor: termBranch.color,
        effectiveOffsetSec: 0,
        targetStopSec
      };
    }

    // 2b) Actively driving on `prevTrip` (`legDepth = 1`)
    if (tEffPrev >= prev.startSec) {
      const ev = evalPointsAtSec(prev.points, Math.min(tEffPrev, prev.endSec));
      const sample = sampleBranchAtAlong(prev.branch, ev.along);
      if (!sample) return null;
      const oppRem = Math.max(0, prev.branch.totalLen - ev.along);
      const remainingMeters = oppRem + gapPrevToStop + stopProj.along;
      const spd = oppRem <= 3 ? 0 : Math.min(25.0, ev.speedMps * speedFactorPrev);
      return {
        activeBranch: prev.branch,
        activeAlong: ev.along,
        viaBranch: null,
        legDepth: 1,
        lat: sample.lat,
        lng: sample.lng,
        remainingMeters,
        etaSec: Math.max(0, etaSec),
        speedMps: spd,
        isAtTerminal: spd <= 0.05,
        inOppositeLeg: true,
        inNextCycle: false,
        realBandera: prev.branch.bandera,
        realBanderaColor: prev.branch.color,
        effectiveOffsetSec: offsetPrev,
        targetStopSec
      };
    }

    // 2c) Previous lap (`trip.prevTrip.prevTrip`, `legDepth = 2` -> `full_cycle`)!
    if (pp) {
      const gapPPToPrev = branchTurnaroundGap(pp.branch, prev.branch);

      // Resting at `prevTrip` origin cabecera between `pp.endSec` (at `tEffPP`) and `prev.startSec` (at `tEffPrev`)
      if (tEffPP >= pp.endSec) {
        const sample = sampleBranchAtAlong(prev.branch, 0);
        if (!sample) return null;
        return {
          activeBranch: prev.branch,
          activeAlong: 0,
          viaBranch: null,
          legDepth: 1,
          lat: sample.lat,
          lng: sample.lng,
          remainingMeters: prev.branch.totalLen + gapPrevToStop + stopProj.along,
          etaSec: Math.max(0, etaSec),
          speedMps: 0,
          isAtTerminal: true,
          inOppositeLeg: true,
          inNextCycle: false,
          realBandera: prev.branch.bandera,
          realBanderaColor: prev.branch.color,
          effectiveOffsetSec: offsetPrev,
          targetStopSec
        };
      }

      // Actively driving on `prev.prevTrip` (`full_cycle`: `pp` -> `prev` -> `trip`)
      if (tEffPP >= pp.startSec) {
        const ev = evalPointsAtSec(pp.points, Math.min(tEffPP, pp.endSec));
        const sample = sampleBranchAtAlong(pp.branch, ev.along);
        if (!sample) return null;
        const ppRem = Math.max(0, pp.branch.totalLen - ev.along);
        const remainingMeters = ppRem + gapPPToPrev + prev.branch.totalLen + gapPrevToStop + stopProj.along;
        const spd = ppRem <= 3 ? 0 : Math.min(25.0, ev.speedMps * speedFactorPP);
        return {
          activeBranch: pp.branch,
          activeAlong: ev.along,
          viaBranch: prev.branch,
          legDepth: 2,
          lat: sample.lat,
          lng: sample.lng,
          remainingMeters,
          etaSec: Math.max(0, etaSec),
          speedMps: spd,
          isAtTerminal: spd <= 0.05,
          inOppositeLeg: false,
          inNextCycle: true,
          realBandera: pp.branch.bandera,
          realBanderaColor: pp.branch.color,
          effectiveOffsetSec: offsetPP,
          targetStopSec
        };
      }
    }
  }

  // 3) Waiting / staging at origin cabecera (first pull-out or unchained trip)
  const sample = sampleBranchAtAlong(stopBranch, 0);
  if (!sample) return null;
  return {
    activeBranch: stopBranch,
    activeAlong: 0,
    viaBranch: null,
    legDepth: 0,
    lat: sample.lat,
    lng: sample.lng,
    remainingMeters: stopProj.along,
    etaSec: Math.max(0, etaSec),
    speedMps: 0,
    isAtTerminal: true,
    inOppositeLeg: false,
    inNextCycle: false,
    realBandera: stopBranch.bandera,
    realBanderaColor: stopBranch.color,
    effectiveOffsetSec: offsetTrip,
    targetStopSec
  };
}

/**
 * Matches a single bus `(lat, lng, desvioSec, etaMin, leg)` directly to its exact scheduled trip
 * using spatial-temporal curve alignment `|trip.secAt(busAlong) - (nowSec + desvioSec)|` across
 * up to 3 vehicle-block legs (`direct`, `previous_leg`, and `full_cycle`)!
 * Works accurately even when a bus is +20 min early or -40 min late!
 */
function findNextSameBranchPassTime(trip, stopId, stopAlong) {
  const block = trip?.block;
  if (!Array.isArray(block) || typeof trip.blockIndex !== 'number') return null;
  for (let i = trip.blockIndex + 1; i < Math.min(block.length, trip.blockIndex + 5); i++) {
    const next = block[i];
    if (next && next.branch === trip.branch) {
      const sec = getTripStopSec(next, stopId, stopAlong);
      return sec !== null ? formatSecHHMM(sec) : null;
    }
  }
  return null;
}

/**
 * Exact Kuhn-Munkres / Hungarian minimum-cost rectangular assignment solver.
 * Assigns `R` live physical buses to `C` scheduled services (or unassigned slack of cost `unassignedPenalty`)
 * minimizing the exact global sum of errors across the entire line simultaneously.
 * Complexity O(R^2 * (C + R)) — for Corrientes fleet sizes (<= 15), executes in < 0.05 ms.
 */
export function solveMinCostAssignment(costMatrix = [], unassignedPenalty = 2400) {
  const R = costMatrix.length;
  if (R === 0) return [];
  const C = costMatrix[0]?.length || 0;
  if (C === 0) return new Array(R).fill(-1);

  const W = C + R;
  const BIG = 1e9;
  const a = Array.from({ length: R + 1 }, () => new Array(W + 1).fill(BIG));

  for (let i = 1; i <= R; i++) {
    const row = costMatrix[i - 1];
    for (let j = 1; j <= C; j++) {
      const val = row[j - 1];
      if (typeof val === 'number' && Number.isFinite(val)) {
        a[i][j] = val;
      }
    }
    // Dedicated unassigned slack column for row i so every row always has a finite fallback
    a[i][C + i] = unassignedPenalty;
  }

  const u = new Array(R + 1).fill(0);
  const v = new Array(W + 1).fill(0);
  const p = new Array(W + 1).fill(0);
  const way = new Array(W + 1).fill(0);

  for (let i = 1; i <= R; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array(W + 1).fill(Infinity);
    const used = new Array(W + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0];
      let delta = Infinity;
      let j1 = 0;

      for (let j = 1; j <= W; j++) {
        if (!used[j]) {
          const cur = a[i0][j] - u[i0] - v[j];
          if (cur < minv[j]) {
            minv[j] = cur;
            way[j] = j0;
          }
          if (minv[j] < delta) {
            delta = minv[j];
            j1 = j;
          }
        }
      }

      for (let j = 0; j <= W; j++) {
        if (used[j]) {
          u[p[j]] += delta;
          v[j] -= delta;
        } else {
          minv[j] -= delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    do {
      const j1 = way[j0];
      p[j0] = p[j1];
      j0 = j1;
    } while (j0 !== 0);
  }

  const assignment = new Array(R).fill(-1);
  for (let j = 1; j <= C; j++) {
    if (p[j] > 0) {
      const rIdx = p[j] - 1;
      const val = costMatrix[rIdx][j - 1];
      if (typeof val === 'number' && Number.isFinite(val) && val < unassignedPenalty) {
        assignment[rIdx] = j - 1;
      }
    }
  }
  return assignment;
}

/**
 * Scores a stop-approaching bus against a candidate scheduled trip `item`.
 * Returns `{ rawScore, effScore }` (seconds of error) or `null` if outside tolerance.
 * `rawScore` is 100% unbiased (used for global auto-correction); `effScore` includes only a
 * lightweight anti-flicker hysteresis tie-breaker (-90 s same trip / -65 s same service today).
 */
function scoreBusAgainstCandidate(
  bus,
  item,
  nowSec,
  stickyRec,
  evidenceRec,
  busNormBandera,
  getProjForBranch
) {
  const rawDesvioSec = bus.desvio?.seconds || 0;
  const hasDesvio = bus.desvio && bus.desvio.status !== 'none';
  // Ignore extreme SmartMovePro direction-flip / between-shifts desvio spikes (> 38 min)
  const safeDesvioSec = Math.abs(rawDesvioSec) <= 38 * 60 ? rawDesvioSec : 0;
  const stickyTripKey = stickyRec?.tripKey || null;
  const stickyService = stickyRec?.serviceNumber || null;
  const isStickyTrip = Boolean(stickyTripKey && item.trip.tripKey === stickyTripKey);
  const isStickyService = Boolean(stickyService && item.trip.serviceNumber === stickyService);
  const gpsClockRaw = parseGpsStampSecOfDay(bus.ultimaFechaHoraGPS || '');
  const effNow = toServiceSec(nowSec);
  const effClock = gpsClockRaw !== null && Math.abs(toServiceSec(gpsClockRaw) - effNow) <= 10 * 60 ? toServiceSec(gpsClockRaw) : effNow;

  const dirSrc = bus.trajectory?.directionSource || '';
  const isFreshPhysicalDir = dirSrc === 'trail' || dirSrc === 'heading';
  const isLaneDir = dirSrc === 'lane';
  const isPersistedDir = dirSrc === 'persisted';
  const confirmedBranch =
    !bus.trajectory?.isAtTerminal && (isFreshPhysicalDir || isLaneDir || isPersistedDir)
      ? bus.trajectory.confirmedBranch
      : null;

  // ── Signal A: Multi-leg exact spatial-temporal match across (trip, prevTrip, prevTrip.prevTrip) ──
  // Always tests ALL 3 physical legs regardless of SmartMovePro's noisy ETA so a bogus ETA on a
  // shared two-way avenue (e.g. Av. Independencia) can NEVER blind the matcher to the opposite branch!
  let spatialDiffSec = Infinity;
  let activeTrip = item.trip;
  let activeLegDepth = 0;

  if (typeof bus.lat === 'number' && typeof bus.lng === 'number') {
    const legCands = [{ tr: item.trip, depth: 0 }];
    if (item.trip.prevTrip) {
      legCands.push({ tr: item.trip.prevTrip, depth: 1 });
      if (item.trip.prevTrip.prevTrip) {
        legCands.push({ tr: item.trip.prevTrip.prevTrip, depth: 2 });
      }
    }

    // Measure minimum perpendicular distance across candidate branches for divided-avenue carriageway detection
    let minCandPerp = Infinity;
    const candProjs = legCands.map((c) => {
      const p = getProjForBranch(c.tr.branch);
      if (p && p.perp <= 180 && p.perp < minCandPerp) minCandPerp = p.perp;
      return { ...c, proj: p };
    });

    const evalAtClock = (evalSec, clockBiasSec = 0) => {
      let best = { score: Infinity, tr: item.trip, depth: 0 };
      for (const c of candProjs) {
        const proj = c.proj;
        if (!proj || proj.perp > 180) continue;
        // Skip clearly expired trips (> 22 min past end) unless bus is parked at terminal
        const nearTerminal = proj.along <= 240 || Math.max(0, (c.tr.branch.totalLen || 0) - proj.along) <= 240;
        const schedAtBus = getTripSecAtAlong(c.tr, proj.along);
        if (schedAtBus === null) continue;
        let d = Math.abs(schedAtBus - evalSec);
        if (d > 43200) d = Math.abs(d - 86400);
        if (d > 26 * 60) continue;

        let penalty = clockBiasSec;
        // Expired-trip guard: heavily penalize trips that already finished > 18 min ago
        if (!nearTerminal && effClock > c.tr.endSec + 18 * 60) {
          penalty += 14 * 60;
        }
        // Pre-departure mid-route guard: cannot be mid-route on a trip that hasn't started yet
        if (!nearTerminal && c.depth === 0 && effClock < c.tr.startSec - 4 * 60) {
          penalty += 12 * 60;
        }
        // Physical direction consensus: fresh GPS trail > divided carriageway > stale persisted
        if (confirmedBranch && !nearTerminal) {
          if (c.tr.branch === confirmedBranch) {
            penalty -= isFreshPhysicalDir ? 75 : isLaneDir ? 45 : 20;
          } else {
            penalty += isFreshPhysicalDir ? 11 * 60 : isLaneDir ? 5 * 60 : 90;
          }
        }
        // Divided avenue carriageway offset (Av. Independencia, Av. Ferré, Av. 3 de Abril)
        if (!nearTerminal && minCandPerp <= 28 && proj.perp >= minCandPerp + 9) {
          penalty += 240;
        }
        penalty += Math.min(180, proj.perp * 1.1);

        const total = Math.max(0, d + penalty);
        if (total < best.score) {
          best = { score: total, tr: c.tr, depth: c.depth };
        }
      }
      return best;
    };

    const desvioEval = evalAtClock(effClock + safeDesvioSec, 0);
    let chosen = desvioEval;
    // Dual-clock anti-glitch check: if SmartMovePro sent a suspiciously large desvio (>= 16 min or > 38 min),
    // ALSO test raw GPS clock so a -50:xx opposite-direction glitch NEVER hijacks the match!
    if (Math.abs(rawDesvioSec) >= 16 * 60 || !hasDesvio) {
      const rawBias = hasDesvio && Math.abs(rawDesvioSec) <= 38 * 60 ? 90 : 0;
      const rawEval = evalAtClock(effClock, rawBias);
      if (rawEval.score < chosen.score) {
        chosen = rawEval;
      }
    }
    spatialDiffSec = chosen.score;
    activeTrip = chosen.tr;
    activeLegDepth = chosen.depth;
  }

  // ── Signal B: ETA + Desvio match (`Now + ETA + Desvio` vs `targetStopSec`) ──
  let etaDiffSec = Infinity;
  if (bus.eta && bus.eta.valid !== false && typeof bus.eta.minutes === 'number' && bus.eta.minutes <= 240) {
    const expectedSec = effNow + bus.eta.minutes * 60 + safeDesvioSec;
    let d = Math.abs(item.stSec - expectedSec);
    if (d > 43200) d = Math.abs(d - 86400);
    etaDiffSec = d;
  }

  // Combine both signals: spatial-temporal dominates when tight (NEVER let a bogus SmartMovePro ETA
  // from a confused two-way avenue kill a <= 5 min spatial-temporal lock on the true active branch!)
  let bestRawDiff;
  let maxAllowed;
  if (spatialDiffSec <= 15 * 60) {
    const strongSpatialLock = spatialDiffSec <= 5 * 60 || (activeLegDepth >= 1 && spatialDiffSec <= 14 * 60);
    if (!strongSpatialLock && etaDiffSec < Infinity && etaDiffSec > 45 * 60) return null;
    bestRawDiff = spatialDiffSec;
    maxAllowed = isStickyTrip || isStickyService ? 18 * 60 : 15 * 60;
  } else {
    if (etaDiffSec === Infinity) return null;
    let baseTolMin = (bus.eta?.minutes || 0) >= 35 || !hasDesvio ? 18 : 14;
    if (bus.esExtendido || bus.isOppositeLeg) baseTolMin += 5;
    if (Math.abs(safeDesvioSec) >= 6 * 60) baseTolMin += 5;
    maxAllowed = isStickyTrip || isStickyService ? Math.max(baseTolMin * 60, 22 * 60) : baseTolMin * 60;
    bestRawDiff = etaDiffSec;
  }

  if (bestRawDiff > maxAllowed) return null;

  let rawScore = bestRawDiff;
  if (busNormBandera && item.normBandera && item.normBandera !== busNormBandera) {
    rawScore += 3 * 60;
  }

  // Lightweight anti-flicker tie-breaker ONLY — small enough that global auto-correction ALWAYS overrides stale guesses!
  let hysteresisBonus = 0;
  if (isStickyTrip) {
    hysteresisBonus = 90;
  } else if (isStickyService) {
    hysteresisBonus = 65;
  } else if (
    evidenceRec &&
    evidenceRec.serviceNumber === item.trip.serviceNumber &&
    evidenceRec.count >= 2 &&
    evidenceRec.avgErrSec <= 240
  ) {
    hysteresisBonus = 75;
  }

  return {
    rawScore,
    effScore: Math.max(0, rawScore - hysteresisBonus),
    activeTrip,
    activeLegDepth
  };
}

/**
 * Scores a live Corridor Radar peer unit (seen anywhere along the line by Worker probes, even
 * outside the active stop's arrivals) against all trips of a candidate service `serviceNumber`.
 * Allows a real Service 2 spotted elsewhere on the corridor to claim Service 2 in the global
 * matrix and immediately auto-correct a misassigned bus approaching the active stop!
 */
function scoreCorridorPeerAgainstService(
  unit,
  serviceTrips,
  model,
  nowSec,
  unitHist,
  { maxAgeSec = 6 * 60, allowWithoutDesvio = false, maxPerp = 150, maxRawSec = 14 * 60 } = {}
) {
  const uLat = parseFloat(unit.latitud ?? unit.lat ?? unit.lastLat);
  const uLng = parseFloat(unit.longitud ?? unit.lng ?? unit.lastLng);
  if (Number.isNaN(uLat) || Number.isNaN(uLng) || (uLat === 0 && uLng === 0)) return null;

  const ultimaGps = String(unit.ultimaFechaHoraGPS || unit.ultimaGps || unit.lastGps || '').trim();
  let parsedDesvio = null;
  const rawDesvioStr = String(unit.desvioHorario || unit.desvioRaw || unit.lastDesvioRaw || '').trim();
  if (typeof unit.desvioSec === 'number' && unit.desvioSec !== 0) {
    parsedDesvio = { seconds: unit.desvioSec, status: 'ok' };
  } else if (rawDesvioStr) {
    parsedDesvio = parseDesvioHorario(rawDesvioStr);
    if ((!parsedDesvio || parsedDesvio.status === 'none') && typeof (unit.desvioSec ?? unit.lastDesvioSec) === 'number') {
      parsedDesvio = { seconds: Number(unit.desvioSec ?? unit.lastDesvioSec) || 0, status: 'ok' };
    }
  } else if (typeof unit.desvioSec === 'number') {
    parsedDesvio = { seconds: unit.desvioSec, status: 'ok' };
  } else if (typeof unit.lastDesvioSec === 'number' && unit.lastDesvioSec !== 0) {
    parsedDesvio = { seconds: unit.lastDesvioSec, status: 'ok' };
  }
  const hasDesvio = Boolean(parsedDesvio && parsedDesvio.status !== 'none');
  const rawDesvioSec = parsedDesvio?.seconds || 0;
  // Clamp/ignore absurd terminal-wait or SmartMovePro opposite-direction flip desvios (> 38 min)
  const desvioSec = Math.abs(rawDesvioSec) <= 38 * 60 ? rawDesvioSec : 0;

  const effNow = toServiceSec(nowSec);
  const uClockRaw = parseGpsStampSecOfDay(ultimaGps);
  const fallbackClock =
    typeof unit.lastSeenAt === 'number' && unit.lastSeenAt > 0
      ? (() => {
          const art = new Date(unit.lastSeenAt - 3 * 3600 * 1000);
          return art.getUTCHours() * 3600 + art.getUTCMinutes() * 60 + art.getUTCSeconds();
        })()
      : null;
  const uClock = uClockRaw !== null ? toServiceSec(uClockRaw) : fallbackClock !== null ? toServiceSec(fallbackClock) : effNow;
  // Ignore stale fixes older than maxAgeSec
  if (Math.abs(effNow - uClock) > maxAgeSec && Math.abs(effNow - uClock) < 20 * 60 * 60) return null;

  const uNormBandera = normalizeBandera(unit.descripcionBandera || unit.bandera || unit.lastBandera || '');

  // Resolve direction from multi-point GPS trail!
  const trailDir = unitHist
    ? resolveTrailDirection(unitHist, model.branches, {
        currentFix: { lat: uLat, lng: uLng, ts: Date.now() }
      })
    : null;
  const isFreshTrail = trailDir?.source === 'trail';
  if (!hasDesvio && !trailDir && !allowWithoutDesvio) return null;

  const projByBranch = new Map();
  let minBranchPerp = Infinity;
  for (const b of model.branches) {
    const p = projectOnPolyline(b.pts, b.cum, uLat, uLng);
    projByBranch.set(b, p);
    if (p && p.perp <= maxPerp && p.perp < minBranchPerp) minBranchPerp = p.perp;
  }

  const evalPeerAtClock = (evalClockSec, clockBiasSec = 0) => {
    let bestTrip = null;
    let bestRaw = maxRawSec;

    for (const tr of serviceTrips) {
      if (evalClockSec < tr.startSec - 18 * 60 || evalClockSec > tr.endSec + 18 * 60) continue;
      const proj = projByBranch.get(tr.branch);
      if (!proj || proj.perp > maxPerp) continue;

      const sched = getTripSecAtAlong(tr, proj.along);
      if (sched === null) continue;
      let d = Math.abs(sched - evalClockSec);
      if (d > 43200) d = Math.abs(d - 86400);

      const nearTerminal = proj.along <= 240 || Math.max(0, (tr.branch.totalLen || 0) - proj.along) <= 240;
      let penalty = clockBiasSec;

      if (!nearTerminal && uClock > tr.endSec + 18 * 60) {
        penalty += 12 * 60;
      }

      if (trailDir?.branch && !nearTerminal) {
        if (trailDir.branch === tr.branch) {
          penalty -= isFreshTrail ? 75 : 20;
        } else {
          penalty += isFreshTrail ? 12 * 60 : 120;
        }
      }

      // Divided avenue / one-way street physical lane offset beats queried-stop bandera!
      if (!nearTerminal && minBranchPerp <= 28 && proj.perp >= minBranchPerp + 9) {
        penalty += 240;
      }
      penalty += proj.perp * 1.1;

      const nb = normalizeBandera(tr.branch.bandera);
      if (!isFreshTrail && uNormBandera && nb && uNormBandera !== nb && !uNormBandera.includes(nb) && !nb.includes(uNormBandera)) {
        penalty += 10;
      }

      const score = Math.max(0, d + penalty);
      if (score < bestRaw) {
        bestRaw = score;
        bestTrip = tr;
      }
    }
    return bestTrip ? { trip: bestTrip, rawScore: bestRaw, effScore: bestRaw } : null;
  };

  let best = evalPeerAtClock(uClock + desvioSec, 0);
  if (Math.abs(rawDesvioSec) >= 16 * 60) {
    const rawBias = Math.abs(rawDesvioSec) <= 38 * 60 ? 90 : 0;
    const rawCand = evalPeerAtClock(uClock, rawBias);
    if (rawCand && (!best || rawCand.rawScore < best.rawScore)) {
      best = rawCand;
    }
  }

  return best;
}

/**
 * Cross-checks a live GPS bus against the line's schedule/service/shift diagram (`model`) to detect
 * whether the bus is finishing service (or cutting for a Cortado break) at the terminal and will NOT
 * start another passenger trip through `stopId`:
 *
 *  1) `final_outbound_already_passed`: bus already passed `stopId` (`leg === 'full_cycle'`) on its
 *     FINAL trip of that direction — its returning leg ends with `nextTrip === null` (Fin de servicio / Corte),
 *     so it will NEVER depart `stopId` again in this shift.
 *  2) `returning_to_end_service`: bus is on the opposite return branch (`leg === 'previous_leg'`)
 *     tightly locked to a terminal-ending return trip (`nextTrip === null`, e.g. 904B S2 V4 22:01 -> 22:49),
 *     meaning it arrives at the terminal ONLY to finish service and will NOT load passengers on `stopBranch`.
 *
 * Note: Returns `null` for stops ON the returning trip itself (`leg === 'direct'`), so passengers
 * riding the final return leg back to the terminal still see the bus normally.
 */
export function detectEndingServiceBusForStop(
  model,
  stopId,
  stopCoords,
  bus,
  nowSec = getArgentinaSecOfDay(),
  { matchedTrip = null, stickyRec = null, evidenceRec = null } = {}
) {
  if (!model || !bus || bus.isNextLap || !bus.trajectory) return null;

  const stopBranches = pickStopBranches(model.branches, stopId, stopCoords, bus.descripcionBandera || '');
  if (stopBranches.length === 0) return null;
  const stopBranchSet = new Set(stopBranches);

  const hasFutureStopBranchTrip = (trip) => {
    let cur = trip?.nextTrip || null;
    let hops = 0;
    while (cur && hops < 4) {
      if (stopBranchSet.has(cur.branch)) return true;
      cur = cur.nextTrip || null;
      hops++;
    }
    return false;
  };

  // Case 1: Bus ALREADY PASSED `stopId` (`full_cycle`) on its last `stopBranch` trip of the shift
  if (bus.trajectory.leg === 'full_cycle' && (bus.routeMeters ?? 0) >= 2000 && matchedTrip) {
    if (stopBranchSet.has(matchedTrip.branch) && !hasFutureStopBranchTrip(matchedTrip)) {
      return {
        isEndingService: true,
        reason: 'final_outbound_already_passed',
        activeTrip: matchedTrip,
        endingTrip: matchedTrip.nextTrip || matchedTrip
      };
    }
  }

  // Case 2: Bus is physically on the opposite branch returning to the terminal ONLY to end service / cut
  // (also covers first-poll shared-corridor `full_cycle` projections when trail/lane has not locked `stopBranch`)
  const lockedToStopBranch =
    (bus.trajectory.directionSource === 'trail' || bus.trajectory.directionSource === 'lane') &&
    bus.trajectory.confirmedBranch &&
    stopBranchSet.has(bus.trajectory.confirmedBranch);
  if (
    (bus.trajectory.leg === 'previous_leg' || bus.isOppositeLeg || (bus.trajectory.leg === 'full_cycle' && !lockedToStopBranch)) &&
    typeof bus.lat === 'number' &&
    typeof bus.lng === 'number'
  ) {
    const effNow = toServiceSec(nowSec);
    const gpsClockRaw = parseGpsStampSecOfDay(bus.ultimaFechaHoraGPS || '');
    const effClock =
      gpsClockRaw !== null && Math.abs(toServiceSec(gpsClockRaw) - effNow) <= 10 * 60
        ? toServiceSec(gpsClockRaw)
        : effNow;
    const hasDesvio = Boolean(bus.desvio && bus.desvio.status && bus.desvio.status !== 'none');
    const rawDesvioSec = hasDesvio ? bus.desvio.seconds || 0 : 0;
    const safeDesvioSec = Math.abs(rawDesvioSec) <= 38 * 60 ? rawDesvioSec : 0;

    const projCache = new Map();
    const getProj = (branch) => {
      if (!projCache.has(branch)) {
        projCache.set(branch, projectOnPolyline(branch.pts, branch.cum, bus.lat, bus.lng));
      }
      return projCache.get(branch);
    };

    const evalOppTrips = (clockSec) => {
      let bestEnding = { err: Infinity, tr: null };
      let bestContinuing = { err: Infinity, tr: null };

      for (const br of model.branches) {
        if (stopBranchSet.has(br)) continue;
        const proj = getProj(br);
        if (!proj || proj.perp > 160) continue;

        for (const tr of model.getTripsForBranch(br)) {
          if (clockSec < tr.startSec - 12 * 60 || clockSec > tr.endSec + 25 * 60) continue;
          const schedAtBus = getTripSecAtAlong(tr, proj.along);
          if (schedAtBus === null) continue;
          let d = Math.abs(schedAtBus - clockSec);
          if (d > 43200) d = Math.abs(d - 86400);
          const score = d + Math.min(120, proj.perp * 0.8);

          if (!hasFutureStopBranchTrip(tr)) {
            if (score < bestEnding.err) bestEnding = { err: score, tr };
          } else {
            if (score < bestContinuing.err) bestContinuing = { err: score, tr };
          }
        }
      }
      return { bestEnding, bestContinuing };
    };

    let res = evalOppTrips(effClock + safeDesvioSec);
    // Also evaluate raw clock if desvio was missing or unusually large (>38 min clamped)
    if (!hasDesvio || Math.abs(rawDesvioSec) > 38 * 60) {
      const rawRes = evalOppTrips(effClock);
      if (rawRes.bestEnding.err < res.bestEnding.err) res = rawRes;
    }

    const { bestEnding, bestContinuing } = res;
    if (bestEnding.tr) {
      const knownSrv =
        stickyRec?.serviceNumber ||
        (evidenceRec && evidenceRec.count >= 2 && evidenceRec.avgErrSec <= 240 ? evidenceRec.serviceNumber : null);
      const matchesKnownService = Boolean(
        knownSrv &&
          bestEnding.tr.serviceNumber === knownSrv &&
          bestEnding.err <= 8 * 60 &&
          bestEnding.err <= bestContinuing.err + 120
      );
      const clearlyBestEnding =
        bestEnding.err <= 3.5 * 60 && bestContinuing.err - bestEnding.err >= 2.5 * 60;

      if (matchesKnownService || clearlyBestEnding) {
        return {
          isEndingService: true,
          reason: 'returning_to_end_service',
          activeTrip: bestEnding.tr,
          endingTrip: bestEnding.tr
        };
      }
    }
  }

  return null;
}

/**
 * Globally matches ALL live GPS buses of one line (stop arrivals + Corridor Radar peers) to their
 * canonical scheduled `serviceNumber` & `trip` simultaneously using exact minimum-cost bipartite
 * assignment (Hungarian algorithm).
 *
 * Self-corrects on the fly: if Bus A tentatively took Service 2 on an earlier poll, the moment the
 * true Service 2 appears (at the stop OR anywhere on the corridor), the global solver re-optimizes
 * ALL cars on the line together, moves Bus B -> Service 2, shifts Bus A -> its true service, and
 * emits `supersededTripKey` so stale client/server records are cleaned automatically!
 */
export function matchLiveBusesToTrips(
  model,
  stopId,
  stopCoords,
  buses = [],
  nowSec = getArgentinaSecOfDay(),
  {
    stickyTripByCoche = null,
    corridorBuses = [],
    gpsHistoryByUnit = null,
    serviceEvidenceByCoche = null
  } = {}
) {
  const matches = new Map();
  if (!model || !Array.isArray(buses) || buses.length === 0) return matches;

  const stopBranches = pickStopBranches(model.branches, stopId, stopCoords, buses[0]?.descripcionBandera || '');
  if (stopBranches.length === 0) return matches;

  const pool = [];
  for (const sb of stopBranches) {
    const sp = stopCoords ? projectOnPolyline(sb.pts, sb.cum, stopCoords.lat, stopCoords.lng) : null;
    for (const tr of model.getTripsForBranch(sb)) {
      const stSec = getTripStopSec(tr, stopId, sp?.along ?? 0);
      if (stSec !== null) {
        pool.push({ trip: tr, branch: sb, stopProj: sp, stSec, normBandera: normalizeBandera(sb.bandera) });
      }
    }
  }
  if (pool.length === 0) return matches;

  // Group stop-serving trips AND all line trips by canonical service slot (`serviceNumber` or fallback `blockId`)
  const getSlotKey = (tr) => (tr.serviceNumber ? `srv:${tr.serviceNumber}` : `blk:${tr.blockId || tr.tripKey}`);
  const stopPoolBySlot = new Map();
  const allTripsBySlot = new Map();

  for (const item of pool) {
    const sk = getSlotKey(item.trip);
    if (!stopPoolBySlot.has(sk)) stopPoolBySlot.set(sk, []);
    stopPoolBySlot.get(sk).push(item);
  }
  for (const b of model.branches) {
    for (const tr of model.getTripsForBranch(b)) {
      const sk = getSlotKey(tr);
      if (!allTripsBySlot.has(sk)) allTripsBySlot.set(sk, []);
      allTripsBySlot.get(sk).push(tr);
    }
  }

  const slotKeys = Array.from(allTripsBySlot.keys());
  const primaryBuses = buses.filter((b) => !b.isNextLap);
  const nextLapBuses = buses.filter((b) => b.isNextLap);
  const primaryCocheSet = new Set(primaryBuses.map((b) => String(b.identificadorCoche || '').trim()).filter(Boolean));

  // Include live Corridor Radar peers of the same line (not already in `primaryBuses`) so a real
  // Service N spotted elsewhere on the route claims its true service and prevents misassignment!
  const peerUnits = [];
  const seenPeerCoches = new Set();
  for (const u of corridorBuses || []) {
    if (Number(u.codigoLinea) !== Number(model.codLinea)) continue;
    const c = String(u.identificadorCoche || u.coche || '').trim();
    if (!c || primaryCocheSet.has(c) || seenPeerCoches.has(c)) continue;
    seenPeerCoches.add(c);
    peerUnits.push(u);
  }

  const totalRows = primaryBuses.length + peerUnits.length;
  const totalCols = slotKeys.length;
  const UNASSIGNED_PENALTY = 2400; // 40 min — strictly above any valid match (<= 22 min)

  const rawMatrix = Array.from({ length: totalRows }, () => new Array(totalCols).fill(Infinity));
  const effMatrix = Array.from({ length: totalRows }, () => new Array(totalCols).fill(Infinity));
  const bestItemMatrix = Array.from({ length: totalRows }, () => new Array(totalCols).fill(null));
  const prevStickyByRow = new Array(primaryBuses.length).fill(null);

  // Fill rows for stop-approaching primary buses
  primaryBuses.forEach((bus, rIdx) => {
    const coche = String(bus.identificadorCoche || '').trim();
    const stickyKey = coche ? `${model.codLinea}:${coche}` : null;
    const stickyRec = stickyKey && stickyTripByCoche ? stickyTripByCoche.get(stickyKey) : null;
    const evidenceRec = stickyKey && serviceEvidenceByCoche ? serviceEvidenceByCoche.get(stickyKey) : null;
    prevStickyByRow[rIdx] = stickyRec;
    const busNormBandera = normalizeBandera(bus.descripcionBandera || '');

    const projCache = new Map();
    const getProjForBranch = (branch) => {
      if (!projCache.has(branch)) {
        projCache.set(branch, projectOnPolyline(branch.pts, branch.cum, bus.lat, bus.lng));
      }
      return projCache.get(branch);
    };

    slotKeys.forEach((sk, cIdx) => {
      const items = stopPoolBySlot.get(sk) || [];
      let bestItem = null;
      let bestEff = Infinity;
      let bestRaw = Infinity;
      for (const item of items) {
        const res = scoreBusAgainstCandidate(
          bus,
          item,
          nowSec,
          stickyRec,
          evidenceRec,
          busNormBandera,
          getProjForBranch
        );
        if (res && res.effScore < bestEff) {
          bestEff = res.effScore;
          bestRaw = res.rawScore;
          bestItem = {
            ...item,
            activeTrip: res.activeTrip || item.trip,
            activeLegDepth: res.activeLegDepth || 0
          };
        }
      }
      if (bestItem) {
        rawMatrix[rIdx][cIdx] = bestRaw;
        effMatrix[rIdx][cIdx] = bestEff;
        bestItemMatrix[rIdx][cIdx] = bestItem;
      }
    });
  });

  // Fill rows for corridor peer units (competing globally for canonical services!)
  peerUnits.forEach((unit, pIdx) => {
    const rIdx = primaryBuses.length + pIdx;
    const c = String(unit.identificadorCoche || unit.coche || '').trim();
    const unitHist = gpsHistoryByUnit ? gpsHistoryByUnit.get(`${model.codLinea}-c${c}`) : null;
    const stickyKey = c ? `${model.codLinea}:${c}` : null;
    const stickyRec = stickyKey && stickyTripByCoche ? stickyTripByCoche.get(stickyKey) : null;

    slotKeys.forEach((sk, cIdx) => {
      const sTrips = allTripsBySlot.get(sk) || [];
      const res = scoreCorridorPeerAgainstService(unit, sTrips, model, nowSec, unitHist);
      if (res) {
        const sameStickySrv = stickyRec?.serviceNumber && res.trip.serviceNumber === stickyRec.serviceNumber;
        rawMatrix[rIdx][cIdx] = res.rawScore;
        effMatrix[rIdx][cIdx] = Math.max(0, res.effScore - (sameStickySrv ? 45 : 0));
        bestItemMatrix[rIdx][cIdx] = { trip: res.trip, isPeer: true };
      }
    });
  });

  // Solve BOTH sticky-smoothed assignment and 100% unbiased global optimum
  const effAssign = solveMinCostAssignment(effMatrix, UNASSIGNED_PENALTY);
  const rawAssign = solveMinCostAssignment(rawMatrix, UNASSIGNED_PENALTY);

  // Evaluate raw global cost of both solutions: if the unbiased global optimum beats the
  // sticky-smoothed solution by >= 120 s (2 min) or matches more buses, auto-correct ALL buses immediately!
  const evalRawTotal = (assign) => {
    let matched = 0;
    let sum = 0;
    for (let r = 0; r < totalRows; r++) {
      const c = assign[r];
      if (c >= 0 && Number.isFinite(rawMatrix[r][c])) {
        matched++;
        sum += rawMatrix[r][c];
      } else {
        sum += UNASSIGNED_PENALTY;
      }
    }
    return { matched, sum };
  };
  const effEval = evalRawTotal(effAssign);
  const rawEval = evalRawTotal(rawAssign);
  const chosenAssign =
    rawEval.matched > effEval.matched || rawEval.sum + 120 <= effEval.sum ? rawAssign : effAssign;

  const usedTrips = new Set();
  const primaryMatchByCoche = new Map();

  const applyBusMatch = (bus, bestItem, rawErrSec, prevSticky) => {
    usedTrips.add(bestItem.trip);
    const turnoHora = formatSecHHMM(bestItem.stSec);
    bus.turnoProgramado = turnoHora;
    bus.tripKey = bestItem.trip.tripKey;
    bus.scheduledTrip = bestItem.trip;
    bus.stopProj = bestItem.stopProj;
    const matchedBi = bestItem.trip.blockInfo || null;
    bus.serviceNumber = bestItem.trip.serviceNumber || null;
    bus.turnoIndex = bestItem.trip.turnoIndex || 1;
    bus.serviceTurnosCount = bestItem.trip.serviceTurnosCount || 1;
    bus.lapNumber = bestItem.trip.lapNumber || null;
    bus.shiftLaps = bestItem.trip.shiftLaps || null;
    bus.isHalfLap = Boolean(bestItem.trip.isHalfLap);
    bus.isCortadoBlock = Boolean(bestItem.trip.isCortadoBlock);
    bus.resumesFromCortado = Boolean(matchedBi?.resumesFromCortado);
    bus.isRelevoEnLinea = Boolean(bestItem.trip.isRelevoEnLinea);
    bus.turnoStart = matchedBi ? formatSecHHMM(matchedBi.startSec) : '';
    bus.turnoEnd = matchedBi ? formatSecHHMM(matchedBi.endSec) : '';
    bus.turnoEndSec = matchedBi ? matchedBi.endSec : null;
    bus.startPlace = matchedBi?.startPlace || '';
    bus.endPlace = matchedBi?.endPlace || '';
    bus.relevoToNext = Boolean(matchedBi?.relevoToNext);
    bus.relevoFromPrev = Boolean(matchedBi?.relevoFromPrev);
    bus.relevoPlace = matchedBi?.relevoPlace || '';
    bus.prevRelevoPlace = matchedBi?.prevRelevoPlace || '';
    bus.nextLapStopTime = findNextSameBranchPassTime(bestItem.trip, stopId, bestItem.stopProj?.along ?? 0);

    // Detect genuine on-the-fly auto-correction (different serviceNumber than previous sticky assignment,
    // NOT merely normal lap progression to the next leg of the same service!)
    let supersededTripKey = null;
    if (
      prevSticky &&
      prevSticky.tripKey &&
      prevSticky.tripKey !== bestItem.trip.tripKey &&
      prevSticky.serviceNumber &&
      bestItem.trip.serviceNumber &&
      prevSticky.serviceNumber !== bestItem.trip.serviceNumber
    ) {
      supersededTripKey = prevSticky.tripKey;
    }

    const matchInfo = {
      trip: bestItem.trip,
      activeTrip: bestItem.activeTrip || bestItem.trip,
      activeLegDepth: bestItem.activeLegDepth || 0,
      tripKey: bestItem.trip.tripKey,
      prevTripKey: bestItem.trip.prevTrip?.tripKey || null,
      serviceNumber: bestItem.trip.serviceNumber || null,
      blockId: bestItem.trip.blockId || null,
      turnoHora,
      targetStopSec: bestItem.stSec,
      rawErrorSec: Number.isFinite(rawErrSec) ? Math.round(rawErrSec) : null,
      wasAutoCorrected: Boolean(supersededTripKey),
      supersededTripKey
    };
    matches.set(bus.key, matchInfo);
    if (!bus.isNextLap && bus.identificadorCoche) {
      primaryMatchByCoche.set(String(bus.identificadorCoche).trim(), matchInfo);
    }
  };

  // Apply winning global assignments to stop primary buses
  primaryBuses.forEach((bus, rIdx) => {
    const cIdx = chosenAssign[rIdx];
    if (cIdx < 0) return;
    const bestItem = bestItemMatrix[rIdx][cIdx];
    if (!bestItem || bestItem.isPeer) return;
    applyBusMatch(bus, bestItem, rawMatrix[rIdx][cIdx], prevStickyByRow[rIdx]);
  });

  // Match `isNextLap` (`occ > 1`) entries consistently to the SAME physical bus's next lap in its assigned service!
  for (const bus of nextLapBuses) {
    const coche = String(bus.identificadorCoche || '').trim();
    const primaryMatch = coche ? primaryMatchByCoche.get(coche) : null;
    const busNormBandera = normalizeBandera(bus.descripcionBandera || '');
    const projCache = new Map();
    const getProjForBranch = (branch) => {
      if (!projCache.has(branch)) {
        projCache.set(branch, projectOnPolyline(branch.pts, branch.cum, bus.lat, bus.lng));
      }
      return projCache.get(branch);
    };

    let bestItem = null;
    let bestScore = Infinity;

    // Prefer the exact next same-branch trip in the same serviceNumber as the bus's primary arrival
    if (primaryMatch?.serviceNumber) {
      const sameSrvItems = (stopPoolBySlot.get(`srv:${primaryMatch.serviceNumber}`) || []).filter(
        (it) => !usedTrips.has(it.trip) && it.stSec > primaryMatch.targetStopSec + 10 * 60
      );
      for (const item of sameSrvItems) {
        const res = scoreBusAgainstCandidate(bus, item, nowSec, null, null, busNormBandera, getProjForBranch);
        if (res && res.rawScore < bestScore) {
          bestScore = res.rawScore;
          bestItem = {
            ...item,
            activeTrip: res.activeTrip || item.trip,
            activeLegDepth: res.activeLegDepth || 0
          };
        }
      }
    }

    if (!bestItem) {
      for (const item of pool) {
        if (usedTrips.has(item.trip)) continue;
        const res = scoreBusAgainstCandidate(bus, item, nowSec, null, null, busNormBandera, getProjForBranch);
        if (res && res.rawScore < bestScore) {
          bestScore = res.rawScore;
          bestItem = {
            ...item,
            activeTrip: res.activeTrip || item.trip,
            activeLegDepth: res.activeLegDepth || 0
          };
        }
      }
    }

    if (bestItem) {
      applyBusMatch(bus, bestItem, bestScore, null);
    }
  }

  return matches;
}

/**
 * Detects trips that have ALREADY PASSED `stopId` (e.g. a bus running 5+ minutes early that already
 * cleared `stopId` before its scheduled pass time!) by checking:
 *  1) Live buses on `full_cycle` physically positioned PAST `stopProj.along` on `stopBranch`
 *  2) Downstream terminal-probe live buses physically PAST `stopProj.along` on `stopBranch`
 *  3) Central system `FleetMemory` (`trips` & `units` from the last 40 min) already past `stopProj.along`
 *     OR already running `trip.nextTrip`!
 *
 * Returns a `Set<tripKey>` of trips proven to have already passed `stopId` -> ZERO ghost arrivals!
 */
export function detectAlreadyPassedTrips({
  codLinea,
  stopId,
  stopCoords,
  branches = [],
  horariosFile = null,
  tipoDia = 'habil',
  liveBuses = [],
  downstreamBuses = [],
  fleetMemory = null,
  nowSec = getArgentinaSecOfDay()
}) {
  const passed = new Set();
  const model = buildLineScheduleModel(codLinea, branches, horariosFile, tipoDia);
  if (!model || !stopCoords) return passed;

  const stopBranches = pickStopBranches(branches, stopId, stopCoords);
  if (stopBranches.length === 0) return passed;

  const nowMs = Date.now();
  const effNow = toServiceSec(nowSec);

  // Build lookup of known active tripKeys and coche -> tripKeys from FleetMemory
  const activeMemTripKeys = new Set();
  const activeMemTripsByCoche = new Map();
  for (const rec of fleetMemory?.trips || []) {
    if (Number(rec.codigoLinea) !== Number(codLinea)) continue;
    if (rec.updatedAt && nowMs - rec.updatedAt <= 45 * 60 * 1000 && rec.tripKey) {
      activeMemTripKeys.add(rec.tripKey);
      if (rec.coche) {
        const ck = String(rec.coche).trim();
        if (!activeMemTripsByCoche.has(ck)) activeMemTripsByCoche.set(ck, new Set());
        activeMemTripsByCoche.get(ck).add(rec.tripKey);
      }
    }
  }

  // Helper: given a bus coordinate + desvio + clockSec physically past `stopProj.along` on `stopBranch`,
  // identify the exact trip on `stopBranch` that just passed `stopId`!
  const markPassedBySpatialFix = (
    stopBranch,
    stopProj,
    trips,
    lat,
    lng,
    desvioSec,
    clockSec,
    banderaHint = '',
    cocheId = ''
  ) => {
    if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) return;
    if (banderaHint) {
      const nh = normalizeBandera(banderaHint);
      const nb = normalizeBandera(stopBranch.bandera);
      if (nh && nb && nh !== nb && !nh.includes(nb) && !nb.includes(nh)) return;
    }
    const proj = projectOnPolyline(stopBranch.pts, stopBranch.cum, lat, lng);
    if (!proj || proj.perp > 140) return;
    // Must be genuinely PAST this stop along stopBranch!
    if (proj.along <= stopProj.along + 65) return;

    const effClock = toServiceSec(clockSec);
    const tEff = effClock + (desvioSec || 0);

    // Guard on shared two-way streets: if the bus is actually on an opposite branch whose scheduled trip
    // matches `tEff` much better than any trip on `stopBranch`, do NOT falsely mark a `stopBranch` trip passed!
    let bestOppDiff = Infinity;
    for (const ob of branches) {
      if (ob === stopBranch) continue;
      const oProj = projectOnPolyline(ob.pts, ob.cum, lat, lng);
      if (!oProj || oProj.perp > 130) continue;
      for (const otr of model.getTripsForBranch(ob)) {
        const oSched = getTripSecAtAlong(otr, oProj.along);
        if (oSched === null) continue;
        let od = Math.abs(oSched - tEff);
        if (od > 43200) od = Math.abs(od - 86400);
        if (od < bestOppDiff) bestOppDiff = od;
      }
    }

    // If FleetMemory already knows which trip on this branch this exact coche is running AND that trip
    // is time-consistent at `proj.along` (so a full_cycle bus never marks its NEXT lap!), mark it passed!
    const cleanCoche = String(cocheId || '').trim();
    if (cleanCoche && activeMemTripsByCoche.has(cleanCoche)) {
      for (const tk of activeMemTripsByCoche.get(cleanCoche)) {
        const tr = trips.find((t) => t.tripKey === tk);
        if (!tr) continue;
        const schedAtBus = getTripSecAtAlong(tr, proj.along);
        if (schedAtBus === null) continue;
        let d = Math.abs(schedAtBus - tEff);
        if (d > 43200) d = Math.abs(d - 86400);
        if (d <= 28 * 60 && d <= bestOppDiff + 90) {
          passed.add(tk);
        }
      }
    }

    let bestTrip = null;
    let bestDiff = 16 * 60; // up to 16 min tolerance even if desvio slightly noisy

    for (const tr of trips) {
      const schedAtBus = getTripSecAtAlong(tr, proj.along);
      if (schedAtBus === null) continue;
      let d = Math.abs(schedAtBus - tEff);
      if (d > 43200) d = Math.abs(d - 86400);
      if (d < bestDiff) {
        bestDiff = d;
        bestTrip = tr;
      }
    }
    if (bestTrip && bestDiff <= bestOppDiff + 90) {
      passed.add(bestTrip.tripKey);
    }
  };

  for (const stopBranch of stopBranches) {
    const stopProj = projectOnPolyline(stopBranch.pts, stopBranch.cum, stopCoords.lat, stopCoords.lng);
    if (!stopProj) continue;
    const trips = model.getTripsForBranch(stopBranch);

    // 1) If a trip's `nextTrip` (return leg!) is ALREADY active in FleetMemory, this trip already finished!
    for (const tr of trips) {
      if (tr.nextTrip && activeMemTripKeys.has(tr.nextTrip.tripKey)) {
        passed.add(tr.tripKey);
      }
    }

    // 2) Live buses on `full_cycle` (already passed stopId) + downstream/corridor probe buses
    for (const b of [...liveBuses, ...downstreamBuses]) {
      if (Number(b.codigoLinea) !== Number(codLinea)) continue;
      const lat = typeof b.lat === 'number' ? b.lat : parseFloat(b.latitud);
      const lng = typeof b.lng === 'number' ? b.lng : parseFloat(b.longitud);
      const desvioSec =
        typeof b.desvio?.seconds === 'number'
          ? b.desvio.seconds
          : parseDesvioHorario(b.desvioHorario || '').seconds;
      const isLiveFullCycle = b.trajectory?.leg === 'full_cycle';
      const isDownstream = !b.trajectory; // raw downstream/corridor probe bus
      if (isLiveFullCycle || isDownstream) {
        const hint = b.realBandera || b.descripcionBandera || '';
        const cocheId = b.identificadorCoche || b.coche || '';
        const bClock = parseGpsStampSecOfDay(b.ultimaFechaHoraGPS || b.ultimaGps || '') ?? effNow;
        markPassedBySpatialFix(stopBranch, stopProj, trips, lat, lng, desvioSec, bClock, hint, cocheId);
      }
    }

    // 3) Recent FleetMemory `trips` & `units` physically seen past `stopId` on `stopBranch`
    for (const rec of fleetMemory?.trips || []) {
      if (Number(rec.codigoLinea) !== Number(codLinea)) continue;
      if (rec.updatedAt && nowMs - rec.updatedAt > 45 * 60 * 1000) continue;
      const lat = Number(rec.lat);
      const lng = Number(rec.lng);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        const tr = trips.find((t) => t.tripKey === rec.tripKey);
        if (!tr) continue;
        const recClock =
          parseGpsStampSecOfDay(rec.ultimaGps) ??
          (rec.updatedAt ? getArgentinaSecOfDay(new Date(rec.updatedAt)) : effNow);
        const anchor = buildGpsAnchorForTrip(tr, lat, lng, recClock, rec.desvioSec || 0, {
          prevFix: rec.prevFix || null,
          preferredLeg: rec.realLeg || null
        });
        if (anchor && anchor.legDepth === 0 && !anchor.atOriginTerminal && anchor.along > stopProj.along + 65) {
          passed.add(rec.tripKey);
        }
      }
    }

    for (const u of fleetMemory?.units || []) {
      if (Number(u.codigoLinea) !== Number(codLinea)) continue;
      if (u.updatedAt && nowMs - u.updatedAt > 40 * 60 * 1000) continue;
      const lat = Number(u.lat);
      const lng = Number(u.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
      const uClock =
        parseGpsStampSecOfDay(u.ultimaGps) ??
        (u.updatedAt ? getArgentinaSecOfDay(new Date(u.updatedAt)) : effNow);
      markPassedBySpatialFix(stopBranch, stopProj, trips, lat, lng, u.desvioSec || 0, uClock, u.bandera || '', u.coche || '');
    }
  }

  return passed;
}

/**
 * Propagates a bus's current schedule deviation (`srcDesvioSec`) forward across intermediate cabeceras
 * in its vehicle block (`block[srcIdx] -> ... -> block[targetIdx]`).
 *  - Early buses (`> 0`) wait out their advance at cabeceras and depart future laps on time (`0`).
 *  - Heavily delayed buses (`< 0`) absorb layover slack (leaving at least 2 min turnaround) plus
 *    gradual en-route recovery, carrying only genuine residual delay into the next lap!
 */
function propagateBlockDesvioSec(block, srcIdx, targetIdx, srcDesvioSec = 0, elapsedSec = 0) {
  if (!Array.isArray(block) || targetIdx <= srcIdx) {
    return computeGradualOffsetSec(srcDesvioSec || 0, elapsedSec);
  }
  const curOffset = computeGradualOffsetSec(srcDesvioSec || 0, elapsedSec);
  if (curOffset >= 0) return 0; // early/on-time buses reset at cabeceras

  let absorbableSec = 0;
  let enRouteTravelSec = 0;
  for (let i = srcIdx; i < targetIdx; i++) {
    const a = block[i];
    const b = block[i + 1];
    if (!a || !b) continue;
    const lay = Math.max(0, b.startSec - a.endSec);
    // Keep at least 120 s minimum physical turnaround before absorbing delay
    absorbableSec += Math.max(0, lay - 120);
    enRouteTravelSec += Math.max(0, (a.endSec - a.startSec) * (i === srcIdx ? 0.5 : 1));
  }
  // Also account for gradual en-route recovery (~3 s/min across intermediate travel)
  absorbableSec += enRouteTravelSec * 0.05;
  return Math.min(0, curOffset + absorbableSec);
}

/**
 * Computes the exact physical street distance (meters) from `stopId` on `block[srcIdx]` through
 * all intermediate legs to `stopProj` on `block[targetIdx]`.
 * Adding `srcBus.routeMeters` yields the true multi-lap distance (never a bogus cabecera distance!).
 */
function computeExtraMetersAcrossBlock(block, srcIdx, targetIdx, stopCoords, stopProj) {
  if (!Array.isArray(block) || targetIdx <= srcIdx || !stopProj) return 0;
  const srcTrip = block[srcIdx];
  let extra = 0;
  if (srcTrip?.branch && stopCoords) {
    const srcStopProj = projectOnPolyline(srcTrip.branch.pts, srcTrip.branch.cum, stopCoords.lat, stopCoords.lng);
    if (srcStopProj && srcStopProj.perp <= 160) {
      extra += Math.max(0, srcTrip.branch.totalLen - srcStopProj.along);
    } else {
      extra += srcTrip.branch.totalLen * 0.5;
    }
  }
  for (let i = srcIdx; i < targetIdx; i++) {
    extra += branchTurnaroundGap(block[i]?.branch, block[i + 1]?.branch);
  }
  for (let i = srcIdx + 1; i < targetIdx; i++) {
    extra += block[i]?.branch?.totalLen || 0;
  }
  extra += stopProj.along;
  return Math.max(0, extra);
}

/**
 * Synthesizes realistic, street-following predicted bus objects across ALL branches serving `stopId`
 * for active/upcoming scheduled turns that currently have NO live GPS unit — AND links future turns
 * belonging to the SAME vehicle block (`Sig. vuelta`) directly to their real circulating bus & driver!
 *
 * Anchors to live Corridor Radar (`corridorBuses`) and last known online GPS (`fleetMemory`) so predicted
 * buses start right from their exact real spot and gradually recover delay instead of snapping to on-time!
 */
export function predictLineBusesForStop({
  codLinea,
  lineName,
  stopId,
  stopCoords,
  branches = [],
  horariosFile = null,
  tipoDia = 'habil',
  nowSec = getArgentinaSecOfDay(),
  liveMatchedTripKeys = new Set(),
  liveMatchedCoches = new Set(),
  liveBusByTripKey = new Map(),
  corridorBuses = [],
  completedTripKeys = new Set(),
  activePredKeys = new Set(),
  fleetMemory = null,
  gpsHistoryByUnit = null,
  maxUpcoming = 4,
  maxAheadMin = 65
}) {
  const model = buildLineScheduleModel(codLinea, branches, horariosFile, tipoDia);
  if (!model || !stopCoords) return [];

  const stopBranches = pickStopBranches(branches, stopId, stopCoords);
  if (stopBranches.length === 0) return [];

  const nowMs = Date.now();
  const effNow = toServiceSec(nowSec);
  const todayServiceKey = getArgentinaDayKey();

  // Index system FleetMemory trips for this line — strictly current service day only
  // (daily bus/driver assignments vary every day and must never leak across service days!)
  const memByTrip = new Map();
  const knownCoches = new Set(liveMatchedCoches);
  if (fleetMemory && Array.isArray(fleetMemory.trips)) {
    for (const rec of fleetMemory.trips) {
      if (Number(rec.codigoLinea) !== Number(codLinea) || !rec.tripKey) continue;
      if (rec.dayKey && rec.dayKey !== todayServiceKey) continue;
      memByTrip.set(rec.tripKey, rec);
      if (rec.coche) knownCoches.add(String(rec.coche).trim());
    }
  }

  // Helper: spatially match a live corridor probe bus or FleetMemory unit onto its exact trip in `model`
  const ingestObservedUnit = (u, { allowOverwriteOlder = false } = {}) => {
    if (Number(u.codigoLinea) !== Number(codLinea)) return;
    const cleanCoche = String(u.identificadorCoche || u.coche || '').trim();
    if (!cleanCoche) return;
    if (!allowOverwriteOlder && knownCoches.has(cleanCoche)) return;
    if (liveMatchedCoches.has(cleanCoche)) return;
    if (u.updatedAt && nowMs - u.updatedAt > 35 * 60 * 1000) return;

    const uLat = typeof u.lat === 'number' ? u.lat : parseFloat(u.latitud);
    const uLng = typeof u.lng === 'number' ? u.lng : parseFloat(u.longitud);
    if (!Number.isFinite(uLat) || !Number.isFinite(uLng) || (uLat === 0 && uLng === 0)) return;

    const ultimaGps = u.ultimaFechaHoraGPS || u.ultimaGps || '';
    const desvioSec =
      typeof u.desvioSec === 'number'
        ? u.desvioSec
        : parseDesvioHorario(u.desvioHorario || '').seconds;
    const uClock = toServiceSec(
      parseGpsStampSecOfDay(ultimaGps) ??
        (u.updatedAt ? getArgentinaSecOfDay(new Date(u.updatedAt)) : effNow)
    );
    const tEff = uClock + (desvioSec || 0);
    const uNormBandera = normalizeBandera(u.descripcionBandera || u.bandera || '');

    const unitHist = gpsHistoryByUnit ? gpsHistoryByUnit.get(`${codLinea}-c${cleanCoche}`) : null;
    const trailDir = unitHist
      ? resolveTrailDirection(unitHist, branches, { currentFix: { lat: uLat, lng: uLng, ts: nowMs } })
      : null;
    const prevFix = unitHist?.prevMoving || unitHist?.prev || null;
    const gpsDir =
      !trailDir && prevFix && (distanceMeters(prevFix.lat, prevFix.lng, uLat, uLng) ?? 0) >= 20
        ? unitVector(prevFix.lat, prevFix.lng, uLat, uLng)
        : null;

    let bestTr = null;
    let bestScore = 14 * 60;
    for (const b of branches) {
      const proj = projectOnPolyline(b.pts, b.cum, uLat, uLng);
      if (!proj || proj.perp > 140) continue;

      let dirPenalty = 0;
      if (trailDir?.branch) {
        const nearTerminal = proj.along <= 240 || (b.totalLen || 0) - proj.along <= 240;
        if (trailDir.branch === b) dirPenalty = -120;
        else if (!nearTerminal) dirPenalty = 2400;
      } else if (gpsDir && proj.tangent) {
        const dot = gpsDir[0] * proj.tangent[0] + gpsDir[1] * proj.tangent[1];
        if (dot < -0.25) dirPenalty = 2400;
        else if (dot > 0.35) dirPenalty = -90;
      }

      const nb = normalizeBandera(b.bandera);
      const banderaPenalty =
        uNormBandera && nb && uNormBandera !== nb && !uNormBandera.includes(nb) && !nb.includes(uNormBandera) ? 35 : 0;

      for (const tr of model.getTripsForBranch(b)) {
        const sched = getTripSecAtAlong(tr, proj.along);
        if (sched === null) continue;
        let d = Math.abs(sched - tEff);
        if (d > 43200) d = Math.abs(d - 86400);
        const score = d + dirPenalty + banderaPenalty;
        if (score < bestScore) {
          bestScore = score;
          bestTr = tr;
        }
      }
    }

    if (bestTr) {
      const existing = memByTrip.get(bestTr.tripKey);
      const uTs = u.updatedAt || nowMs;
      if (!existing || (allowOverwriteOlder && uTs >= (existing.updatedAt || 0))) {
        memByTrip.set(bestTr.tripKey, {
          codigoLinea: Number(codLinea),
          tripKey: bestTr.tripKey,
          coche: cleanCoche,
          choferNombre: u.choferNombre || '',
          choferLegajo: u.choferLegajo || '',
          choferRaw: u.choferRaw || u.identificadorChofer || '',
          esAdaptado: Boolean(u.esAdaptado),
          desvioSec: desvioSec || 0,
          ultimaGps,
          lat: uLat,
          lng: uLng,
          updatedAt: uTs
        });
        knownCoches.add(cleanCoche);
      }
    }
  };

  // 1) Ingest LIVE Corridor Radar sightings FIRST (real-time GPS from parallel upstream/downstream/opposite probes!)
  for (const cb of corridorBuses || []) {
    ingestObservedUnit(cb, { allowOverwriteOlder: true });
  }

  // 2) Enrich with recent `fleetMemory.units` (last 35 min, current service day only)
  for (const u of fleetMemory?.units || []) {
    if (u.dayKey && u.dayKey !== todayServiceKey) continue;
    ingestObservedUnit(u, { allowOverwriteOlder: false });
  }

  // Index live buses by coche so we never assign a live coche from Block A onto Block B via stale memory
  const liveBlockByCoche = new Map();
  for (const [tk, lb] of liveBusByTripKey.entries()) {
    const tr = model.tripByKey?.get(tk);
    if (lb?.identificadorCoche && tr?.blockId) {
      liveBlockByCoche.set(String(lb.identificadorCoche).trim(), tr.blockId);
    }
  }

  const candidates = [];
  const seenTripKeys = new Set();

  for (const stopBranch of stopBranches) {
    const stopProj = projectOnPolyline(stopBranch.pts, stopBranch.cum, stopCoords.lat, stopCoords.lng);
    if (!stopProj) continue;

    const trips = model.getTripsForBranch(stopBranch);
    for (const trip of trips) {
      if (seenTripKeys.has(trip.tripKey)) continue;
      if (liveMatchedTripKeys.has(trip.tripKey)) continue;
      if (completedTripKeys.has(trip.tripKey) || completedTripKeys.has(`${codLinea}:${trip.tripKey}`)) continue;

      const predKey = `pred:${codLinea}:${trip.tripKey}`;
      const isAlreadyVisible = activePredKeys.has(predKey);
      const effectiveMaxAheadSec = (isAlreadyVisible ? maxAheadMin + 6 : maxAheadMin) * 60;

      const block = trip.block || [trip];
      const targetIdx = typeof trip.blockIndex === 'number' ? trip.blockIndex : 0;

      // ── Step A: Check if an EARLIER trip in the EXACT SAME continuous vehicle block is currently LIVE! ──
      // (Because FIFO DP cuts blocks cleanly at horarios cortados, a car that pulls into garage NEVER links here!)
      let liveBlockSrc = null;
      for (let i = targetIdx - 1; i >= Math.max(0, targetIdx - 6); i--) {
        const earlier = block[i];
        if (!earlier) continue;
        const lb = liveBusByTripKey.get(earlier.tripKey);
        if (lb) {
          liveBlockSrc = { bus: lb, srcIdx: i, srcTrip: earlier };
          break;
        }
      }

      if (liveBlockSrc) {
        const targetStopSec = getTripStopSec(trip, stopId, stopProj.along);
        if (targetStopSec === null) continue;

        const srcBus = liveBlockSrc.bus;
        const srcGpsMs = parseGpsStampMs(srcBus.ultimaFechaHoraGPS || '');
        const srcSilentSec = srcGpsMs ? Math.max(0, (nowMs - srcGpsMs) / 1000) : 0;
        const srcPunctualFallback = Boolean(srcBus.gpsPunctualFallback) || srcSilentSec >= GPS_SILENT_PUNCTUAL_SEC;
        const srcBaseDesvioSec = srcPunctualFallback ? 0 : (srcBus.desvio?.seconds || 0);
        const propagatedDesvio = propagateBlockDesvioSec(
          block,
          liveBlockSrc.srcIdx,
          targetIdx,
          srcBaseDesvioSec,
          0
        );
        const etaSec = targetStopSec - (effNow + propagatedDesvio);
        if (etaSec < -45 || etaSec > effectiveMaxAheadSec) continue;

        const extraMeters = computeExtraMetersAcrossBlock(block, liveBlockSrc.srcIdx, targetIdx, stopCoords, stopProj);
        const baseRem = srcBus.routeMeters ?? srcBus.distanceMeters ?? 0;
        const totalRemMeters = Math.max(stopProj.along, baseRem + extraMeters);
        // Display the vehicle's REAL current desvio (or empty when >= 5 min without GPS -> punctual 00:00)
        const srcDesvioSec = srcBaseDesvioSec;
        const desvioRaw = srcPunctualFallback
          ? ''
          : (srcBus.desvio?.raw || (Math.abs(srcDesvioSec) >= 60 ? formatDesvioFromSec(srcDesvioSec) : ''));

        seenTripKeys.add(trip.tripKey);
        candidates.push({
          trip,
          stopBranch,
          stopProj,
          predKey,
          anchor: null,
          desvioSec: srcDesvioSec,
          desvioRaw,
          mem: null,
          liveBlockSrc: {
            bus: srcBus,
            extraMeters,
            isLive: !srcBus.isPredicted && !srcBus.gpsLost
          },
          ev: {
            activeBranch: stopBranch,
            activeAlong: 0,
            viaBranch: null,
            legDepth: 0,
            lat: srcBus.lat,
            lng: srcBus.lng,
            remainingMeters: totalRemMeters,
            etaSec: Math.max(0, etaSec),
            speedMps: 0,
            isAtTerminal: false,
            inOppositeLeg: Boolean(srcBus.isOppositeLeg),
            inNextCycle: true,
            realBandera: srcBus.realBandera || srcBus.descripcionBandera || stopBranch.bandera,
            realBanderaColor: srcBus.realBanderaColor || stopBranch.color,
            effectiveOffsetSec: srcDesvioSec,
            targetStopSec
          }
        });
        continue;
      }

      // ── Step A2: Forward vehicle-block check! ──
      // If a LATER trip in this exact block is already matched to a live bus (e.g. SmartMovePro only returned
      // its next lap while the bus is still physically on THIS imminent trip or just passed it!),
      // NEVER spawn an anonymous offline ghost!
      let futureLiveSrc = null;
      for (let i = targetIdx + 1; i <= Math.min(block.length - 1, targetIdx + 6); i++) {
        const later = block[i];
        if (!later) continue;
        const lb = liveBusByTripKey.get(later.tripKey);
        if (lb && !lb.isNextLap) {
          futureLiveSrc = { bus: lb, laterIdx: i, laterTrip: later };
          break;
        }
      }

      if (futureLiveSrc) {
        const srcBus = futureLiveSrc.bus;
        const fLat = srcBus.lat;
        const fLng = srcBus.lng;
        if (typeof fLat === 'number' && typeof fLng === 'number') {
          const projThis = projectOnPolyline(stopBranch.pts, stopBranch.cum, fLat, fLng);
          const projNext = trip.nextTrip
            ? projectOnPolyline(trip.nextTrip.branch.pts, trip.nextTrip.branch.cum, fLat, fLng)
            : null;
          // 1) Already physically passed `stopId` on this trip, or already running the return leg -> suppress ghost!
          if (projThis && projThis.perp <= 150 && projThis.along > stopProj.along + 65) {
            continue;
          }
          if (projNext && projNext.perp <= 140 && (!projThis || projThis.perp > 150)) {
            continue;
          }
          // 2) Still physically approaching `stopId` on this trip (or its prevTrip) -> bind directly to live bus!
          const liveAnchor = buildGpsAnchorForTrip(trip, fLat, fLng, effNow, srcBus.desvio?.seconds || 0, {
            prevFix: srcBus.prevGpsFix || null,
            preferredLeg: srcBus.trajectory?.leg || null
          });
          if (liveAnchor) {
            const ev = evaluateTripState(trip, stopId, stopProj, effNow, srcBus.desvio?.seconds || 0, {
              maxAheadSec: effectiveMaxAheadSec,
              anchor: liveAnchor
            });
            if (ev) {
              const curOffset = ev.effectiveOffsetSec || srcBus.desvio?.seconds || 0;
              const desvioRaw = srcBus.desvio?.raw || formatDesvioFromSec(curOffset);
              seenTripKeys.add(trip.tripKey);
              candidates.push({
                trip,
                stopBranch,
                stopProj,
                ev,
                mem: null,
                anchor: liveAnchor,
                desvioSec: curOffset,
                desvioRaw,
                predKey,
                liveBlockSrc: null,
                promotedLiveSrc: { bus: srcBus, laterIdx: futureLiveSrc.laterIdx }
              });
              continue;
            }
          }
          // Earlier trip in same block already behind the live bus -> never emit a ghost
          continue;
        }
      }

      // ── Step B: Otherwise, walk this trip's continuous vehicle block backwards in FleetMemory (up to 6 legs / 180 min) ──
      let mem = null;
      let memIdx = targetIdx;
      for (let i = targetIdx; i >= Math.max(0, targetIdx - 6); i--) {
        const rec = memByTrip.get(block[i]?.tripKey);
        if (!rec) continue;
        const ageMin = rec.updatedAt ? (nowMs - rec.updatedAt) / 60000 : 999;
        if (ageMin > 180) continue;
        // Guard: if this coche is currently live on a DIFFERENT vehicle block, ignore stale memory
        const recCoche = String(rec.coche || '').trim();
        if (recCoche && liveBlockByCoche.has(recCoche) && liveBlockByCoche.get(recCoche) !== trip.blockId) {
          continue;
        }
        mem = rec;
        memIdx = i;
        break;
      }

      const memDepth = targetIdx - memIdx;

      // 3-min / 5-min GPS silence policy:
      //  - < 5 min without GPS: simulate using last-seen desvio / spatial anchor
      //  - >= 5 min without GPS: strictly follow official stop-by-stop timetable as 100% punctual (00:00)
      let anchor = null;
      let desvioSec = 0;
      let predLastGpsMs = null;
      let predPunctualSchedule = !mem;
      if (mem) {
        const memGpsMs = parseGpsStampMs(mem.ultimaGps);
        predLastGpsMs = memGpsMs ?? (mem.updatedAt || null);
        const memClockSec = toServiceSec(
          parseGpsStampSecOfDay(mem.ultimaGps) ??
            (mem.updatedAt ? getArgentinaSecOfDay(new Date(mem.updatedAt)) : effNow)
        );
        const elapsedSec = Math.max(0, effNow - memClockSec);
        const memSilentSec = predLastGpsMs ? Math.max(0, (nowMs - predLastGpsMs) / 1000) : elapsedSec;

        if (memSilentSec >= GPS_SILENT_PUNCTUAL_SEC) {
          // >= 5 min without GPS -> 100% punctual (00:00) official timetable
          anchor = null;
          desvioSec = 0;
          predPunctualSchedule = true;
        } else {
          predPunctualSchedule = false;
          const hasExplicitMemDesvio =
            Boolean(String(mem.desvioRaw || '').trim()) || (Number.isFinite(mem.desvioSec) && mem.desvioSec !== 0);
          if (memDepth === 0 && hasExplicitMemDesvio && memSilentSec >= GPS_SILENT_DESVIO_SEC) {
            // 3–5 min window with known last desvio -> simulate strictly with last-seen desvio
            desvioSec = Math.abs(mem.desvioSec || 0) <= 38 * 60 ? (mem.desvioSec || 0) : 0;
          } else if (memDepth <= 2) {
            const mLat = Number(mem.lat);
            const mLng = Number(mem.lng);
            if (Number.isFinite(mLat) && Number.isFinite(mLng) && mLat !== 0 && mLng !== 0) {
              const cleanMemCoche = String(mem.coche || '').trim();
              const unitHist =
                cleanMemCoche && gpsHistoryByUnit ? gpsHistoryByUnit.get(`${codLinea}-c${cleanMemCoche}`) : null;
              const prevFix = mem.prevFix || unitHist?.prevMoving || unitHist?.prev || null;
              const preferredLeg =
                memDepth === 0 ? mem.realLeg || null : memDepth === 1 ? 'previous_leg' : 'full_cycle';
              anchor = buildGpsAnchorForTrip(trip, mLat, mLng, memClockSec, mem.desvioSec || 0, {
                prevFix,
                preferredLeg
              });
            }
          }
          if (!anchor && desvioSec === 0 && Number.isFinite(mem.desvioSec)) {
            desvioSec = propagateBlockDesvioSec(block, memIdx, targetIdx, mem.desvioSec, elapsedSec);
          }
        }
      }

      const tripMaxAheadSec = mem ? Math.max(effectiveMaxAheadSec, 180 * 60) : effectiveMaxAheadSec;
      const ev = evaluateTripState(trip, stopId, stopProj, effNow, desvioSec, {
        maxAheadSec: tripMaxAheadSec,
        anchor
      });
      if (!ev) continue;

      const curOffset = predPunctualSchedule ? 0 : (ev.effectiveOffsetSec || 0);
      const desvioRaw =
        !predPunctualSchedule && mem && (memDepth === 0 || anchor || Math.abs(curOffset) >= 60)
          ? formatDesvioFromSec(curOffset)
          : '';

      seenTripKeys.add(trip.tripKey);
      candidates.push({
        trip,
        stopBranch,
        stopProj,
        ev,
        mem,
        memDepth,
        anchor,
        desvioSec: curOffset,
        desvioRaw,
        predLastGpsMs,
        predPunctualSchedule,
        predKey,
        liveBlockSrc: null,
        promotedLiveSrc: null
      });
    }
  }

  candidates.sort((a, b) => a.ev.etaSec - b.ev.etaSec);

  const usedCoches = new Set(liveMatchedCoches);
  const emittedByBlockId = new Map(); // blockId -> first predicted bus emitted for this stop
  const predicted = [];

  for (const item of candidates) {
    if (predicted.length >= maxUpcoming) break;

    const {
      trip,
      stopBranch,
      stopProj,
      ev,
      anchor,
      desvioSec,
      predLastGpsMs,
      predPunctualSchedule,
      predKey,
      liveBlockSrc,
      promotedLiveSrc
    } = item;
    let desvioRaw = item.desvioRaw;
    let mem = item.mem;

    // Detect if this predicted trip is a NEXT LAP of an earlier already-emitted predicted bus in the same block!
    const earlierPredSameBlock =
      !liveBlockSrc && !promotedLiveSrc && trip.blockId ? emittedByBlockId.get(trip.blockId) || null : null;
    const isNextLapOfLive = Boolean(liveBlockSrc);
    const isNextLapOfPred = Boolean(earlierPredSameBlock);
    const isNextLap = isNextLapOfLive || isNextLapOfPred;

    // Never allow two DIFFERENT concurrent blocks to claim the same coche;
    // DO allow a later lap of the SAME block (`isNextLap`) to keep its rightful coche!
    if (!isNextLap && !promotedLiveSrc && mem?.coche && usedCoches.has(String(mem.coche).trim())) {
      mem = null;
    }

    let finalLat = ev.lat;
    let finalLng = ev.lng;
    let finalRemMeters = ev.remainingMeters;
    let nextLapOfKey = null;
    let nextLapSourceLive = false;
    let nextLapExtraMeters = 0;
    let coche = '';
    let choferNombre = '';
    let choferLegajo = '';
    let choferRaw = '';
    let esAdaptado = false;
    let ultimaGps = '';
    let gpsTimeOnly = '';
    let realBandera = ev.realBandera || stopBranch.bandera;
    let realBanderaColor = ev.realBanderaColor || getLineColor(lineName);
    let traj = null;
    let syncedDesvioObj = null;

    if (promotedLiveSrc) {
      const src = promotedLiveSrc.bus;
      traj = buildTrajectoryFromBranchAlong(ev.activeBranch, ev.activeAlong, stopBranch, stopProj, {
        isAtTerminal: ev.isAtTerminal,
        etaSec: ev.etaSec,
        viaBranch: ev.viaBranch || null
      });
      if (!traj) continue;
      finalLat = src.lat;
      finalLng = src.lng;
      finalRemMeters = traj.totalMeters;
      nextLapSourceLive = !src.isPredicted && !src.gpsLost;
      coche = src.identificadorCoche || '';
      choferNombre = src.choferNombre || '';
      choferLegajo = src.choferLegajo || '';
      choferRaw = src.choferRaw || '';
      esAdaptado = Boolean(src.esAdaptado);
      ultimaGps = src.ultimaFechaHoraGPS || '';
      gpsTimeOnly = src.gpsTimeOnly || (ultimaGps ? formatGpsTimeOnly(ultimaGps) : '');
      syncedDesvioObj = src.desvio || null;
      // Demote the later-lap live card into `Sig. vuelta` referencing this imminent primary arrival!
      const tgtIdx = typeof trip.blockIndex === 'number' ? trip.blockIndex : 0;
      src.isNextLap = true;
      src.nextLapOfKey = predKey;
      src.nextLapSourceLive = nextLapSourceLive;
      src.nextLapExtraMeters = computeExtraMetersAcrossBlock(
        trip.block || [],
        tgtIdx,
        promotedLiveSrc.laterIdx,
        stopCoords,
        stopProj
      );
    } else if (isNextLapOfLive) {
      const src = liveBlockSrc.bus;
      nextLapOfKey = src.key;
      nextLapSourceLive = liveBlockSrc.isLive;
      nextLapExtraMeters = liveBlockSrc.extraMeters;
      finalLat = src.lat;
      finalLng = src.lng;
      realBandera = src.realBandera || src.descripcionBandera || stopBranch.bandera;
      realBanderaColor = src.realBanderaColor || stopBranch.color;
      syncedDesvioObj = src.desvio || null;
      desvioRaw = src.desvio?.raw || desvioRaw;
      coche = src.identificadorCoche || '';
      choferNombre = src.choferNombre || '';
      choferLegajo = src.choferLegajo || '';
      choferRaw = src.choferRaw || '';
      esAdaptado = Boolean(src.esAdaptado);
      ultimaGps = src.ultimaFechaHoraGPS || '';
      gpsTimeOnly = src.gpsTimeOnly || (ultimaGps ? formatGpsTimeOnly(ultimaGps) : '');
      traj = src.trajectory || buildTrajectoryFromBranchAlong(stopBranch, 0, stopBranch, stopProj, { etaSec: ev.etaSec });
    } else if (isNextLapOfPred) {
      const src = earlierPredSameBlock;
      const srcIdx = typeof src.scheduledTrip?.blockIndex === 'number' ? src.scheduledTrip.blockIndex : 0;
      const tgtIdx = typeof trip.blockIndex === 'number' ? trip.blockIndex : srcIdx + 2;
      nextLapOfKey = src.key;
      nextLapSourceLive = false;
      nextLapExtraMeters = computeExtraMetersAcrossBlock(trip.block || [], srcIdx, tgtIdx, stopCoords, stopProj);
      finalLat = src.lat;
      finalLng = src.lng;
      finalRemMeters = Math.max(stopProj.along, (src.routeMeters ?? 0) + nextLapExtraMeters);
      syncedDesvioObj = src.desvio || null;
      desvioRaw = src.desvio?.raw || desvioRaw;
      coche = src.identificadorCoche || mem?.coche || '';
      choferNombre = src.choferNombre || mem?.choferNombre || '';
      choferLegajo = src.choferLegajo || mem?.choferLegajo || '';
      choferRaw = src.choferRaw || mem?.choferRaw || '';
      esAdaptado = Boolean(src.esAdaptado || mem?.esAdaptado);
      ultimaGps = src.ultimaFechaHoraGPS || mem?.ultimaGps || '';
      const lastGpsTime = ultimaGps ? formatGpsTimeOnly(ultimaGps) : '';
      gpsTimeOnly = src.gpsTimeOnly || (lastGpsTime ? `últ. ${lastGpsTime.slice(0, 5)}` : '');
      realBandera = src.realBandera || stopBranch.bandera;
      realBanderaColor = src.realBanderaColor || stopBranch.color;
      traj = src.trajectory || buildTrajectoryFromBranchAlong(stopBranch, 0, stopBranch, stopProj, { etaSec: ev.etaSec });
    } else {
      traj = buildTrajectoryFromBranchAlong(ev.activeBranch, ev.activeAlong, stopBranch, stopProj, {
        isAtTerminal: ev.isAtTerminal,
        etaSec: ev.etaSec,
        viaBranch: ev.viaBranch || null
      });
      if (!traj) continue;

      if (mem?.coche) usedCoches.add(String(mem.coche).trim());
      coche = mem?.coche || '';
      choferNombre = mem?.choferNombre || '';
      choferLegajo = mem?.choferLegajo || '';
      choferRaw = mem?.choferRaw || '';
      esAdaptado = Boolean(mem?.esAdaptado);
      ultimaGps = mem?.ultimaGps || '';
      const lastGpsTime = ultimaGps ? formatGpsTimeOnly(ultimaGps) : '';
      gpsTimeOnly = lastGpsTime ? `últ. ${lastGpsTime.slice(0, 5)}` : '';
    }

    if (!traj) continue;

    const mins = Math.ceil(ev.etaSec / 60);
    const eta =
      ev.etaSec <= 40 || finalRemMeters <= 45
        ? { minutes: 0, valid: true, display: 'YA', unit: 'Arribando', urgency: 'now' }
        : {
            minutes: mins,
            valid: true,
            display: `${mins}`,
            unit: 'min',
            urgency: mins <= 3 ? 'now' : mins <= 9 ? 'soon' : 'later'
          };

    const turnoHora = formatSecHHMM(ev.targetStopSec);
    const desvio =
      syncedDesvioObj ||
      (desvioRaw
        ? parseDesvioHorario(desvioRaw)
        : { raw: '', status: 'none', label: '', shortLabel: '', sign: '', minutes: 0, seconds: 0 });

    const built = {
      key: predKey,
      codigoLinea: Number(codLinea),
      descripcionLinea: lineName || `L${codLinea}`,
      descripcionBandera: stopBranch.bandera,
      descripcionCartelBandera: stopBranch.bandera,
      tiempoRaw:
        eta.minutes === 0
          ? 'Arribando..'
          : nextLapSourceLive
            ? `${eta.minutes} min. aprox.`
            : `${eta.minutes} min. est.`,
      eta,
      etaSecondsRemaining: ev.etaSec,
      esAdaptado,
      esLleno: false,
      esExtendido: false,
      viaParada: null,
      turnoProgramado: turnoHora,
      tripKey: trip.tripKey,
      scheduledTrip: trip,
      serviceNumber: trip.serviceNumber || null,
      turnoIndex: trip.turnoIndex || 1,
      serviceTurnosCount: trip.serviceTurnosCount || 1,
      lapNumber: trip.lapNumber || null,
      shiftLaps: trip.shiftLaps || null,
      isHalfLap: Boolean(trip.isHalfLap),
      isCortadoBlock: Boolean(trip.isCortadoBlock),
      resumesFromCortado: Boolean(trip.blockInfo?.resumesFromCortado),
      isRelevoEnLinea: Boolean(trip.isRelevoEnLinea),
      turnoStart: trip.blockInfo ? formatSecHHMM(trip.blockInfo.startSec) : '',
      turnoEnd: trip.blockInfo ? formatSecHHMM(trip.blockInfo.endSec) : '',
      turnoEndSec: trip.blockInfo ? trip.blockInfo.endSec : null,
      startPlace: trip.blockInfo?.startPlace || '',
      endPlace: trip.blockInfo?.endPlace || '',
      relevoToNext: Boolean(trip.blockInfo?.relevoToNext),
      relevoFromPrev: Boolean(trip.blockInfo?.relevoFromPrev),
      relevoPlace: trip.blockInfo?.relevoPlace || '',
      prevRelevoPlace: trip.blockInfo?.prevRelevoPlace || '',
      nextLapStopTime: findNextSameBranchPassTime(trip, stopId, stopProj?.along ?? 0),
      stopProj,
      predAnchor: anchor,
      predDesvioSec: desvioSec,
      predLastGpsMs: predLastGpsMs ?? null,
      predPunctualSchedule: Boolean(predPunctualSchedule),
      gpsPunctualFallback: Boolean(predPunctualSchedule),
      isPredicted: true,
      isNextLap,
      nextLapOfKey,
      nextLapSourceLive,
      nextLapExtraMeters,
      predictionReason: promotedLiveSrc
        ? 'live-promoted'
        : isNextLapOfLive
          ? nextLapSourceLive
            ? 'next-lap-live'
            : 'next-lap-offline'
          : isNextLapOfPred
            ? 'next-lap-offline'
            : mem
              ? 'last-online'
              : 'schedule',
      lat: finalLat,
      lng: finalLng,
      distanceMeters: finalRemMeters,
      routeMeters: finalRemMeters,
      proximityPct: computeProximityPercent(eta.minutes, finalRemMeters),
      identificadorCoche: coche,
      choferNombre,
      choferLegajo,
      choferRaw,
      desvio,
      ultimaFechaHoraGPS: ultimaGps,
      gpsTimeOnly,
      trajectory: traj,
      isOppositeLeg: Boolean(ev.inOppositeLeg),
      isNextCycle: Boolean(ev.inNextCycle || isNextLap),
      realBandera,
      realBanderaColor
    };

    if (!isNextLap && trip.blockId && !emittedByBlockId.has(trip.blockId)) {
      emittedByBlockId.set(trip.blockId, built);
    }

    predicted.push(built);
  }

  return predicted;
}

/**
 * Resolves the scheduled Service, Turno (start–end time), and Vuelta for ANY fleet car or driver
 * (live or historical) using:
 *  1) Exact `tripKey` lookup in `model.tripByKey`,
 *  2) Direct server-persisted service metadata (`lastServiceNum`, `lastTurnoStart`, `lastTurnoEnd`),
 *  3) Spatial-temporal projection against `model` using `(lat, lng, bandera, ultimaGps, desvioSec)`.
 */
export function resolveUnitScheduleMeta(model, unit, nowSec = getArgentinaSecOfDay(), gpsHistoryByUnit = null) {
  if (!unit) return null;

  const packTrip = (trip) => {
    const bi = trip?.blockInfo || (trip?.blockId ? model?.blockInfoById?.get(trip.blockId) : null);
    if (!trip || !bi) return null;
    return {
      trip,
      blockInfo: bi,
      tripKey: trip.tripKey,
      serviceNumber: bi.serviceNumber,
      turnoIndex: bi.turnoIndex,
      serviceTurnosCount: bi.serviceTurnosCount,
      lapNumber: trip.lapNumber || null,
      shiftLaps: bi.shiftLaps || trip.shiftLaps || null,
      isHalfLap: Boolean(trip.isHalfLap),
      isCortado: Boolean(bi.isCortado),
      resumesFromCortado: Boolean(bi.resumesFromCortado),
      isRelevoEnLinea: Boolean(bi.isRelevoEnLinea),
      relevoFromPrev: Boolean(bi.relevoFromPrev),
      relevoToNext: Boolean(bi.relevoToNext),
      startPlace: bi.startPlace || '',
      endPlace: bi.endPlace || '',
      relevoPlace: bi.relevoPlace || '',
      prevRelevoPlace: bi.prevRelevoPlace || '',
      startSec: bi.startSec,
      endSec: bi.endSec,
      startHHMM: formatSecHHMM(bi.startSec),
      endHHMM: formatSecHHMM(bi.endSec)
    };
  };

  const uLat = parseFloat(unit.lat ?? unit.lastLat ?? unit.latitud);
  const uLng = parseFloat(unit.lng ?? unit.lastLng ?? unit.longitud);
  const hasCoords = !Number.isNaN(uLat) && !Number.isNaN(uLng) && (uLat !== 0 || uLng !== 0);
  const ultimaGps = String(unit.ultimaFechaHoraGPS || unit.ultimaGps || unit.lastGps || '').trim();
  const uClockRaw = parseGpsStampSecOfDay(ultimaGps);
  const hasOwnTime = uClockRaw !== null || (typeof unit.lastSeenAt === 'number' && unit.lastSeenAt > 0);
  const fallbackSec =
    typeof unit.lastSeenAt === 'number' && unit.lastSeenAt > 0
      ? (() => {
          const art = new Date(unit.lastSeenAt - 3 * 3600 * 1000);
          return art.getUTCHours() * 3600 + art.getUTCMinutes() * 60 + art.getUTCSeconds();
        })()
      : nowSec;
  const uClock = toServiceSec(uClockRaw !== null ? uClockRaw : fallbackSec);
  const effNow = toServiceSec(nowSec);

  const tk = String(unit.tripKey || unit.lastTripKey || '').trim();

  // 1) Pure tripKey lookup (when caller passes { tripKey } without GPS coordinates/timestamp)
  if (tk && !hasCoords && !hasOwnTime && model?.tripByKey?.has(tk)) {
    const packed = packTrip(model.tripByKey.get(tk));
    if (packed) return packed;
  }

  // 2) Spatial-temporal matching against all trips in model (authoritative whenever GPS coords exist!)
  if (model && Array.isArray(model.branches) && model.branches.length > 0 && (hasCoords || hasOwnTime)) {
    let parsedDesvio = null;
    const rawDesvioStr = String(unit.desvioHorario || unit.desvioRaw || unit.lastDesvioRaw || '').trim();
    if (typeof unit.desvioSec === 'number' && unit.desvioSec !== 0) {
      parsedDesvio = { seconds: unit.desvioSec };
    } else if (rawDesvioStr) {
      parsedDesvio = parseDesvioHorario(rawDesvioStr);
      if ((!parsedDesvio || parsedDesvio.status === 'none') && typeof (unit.desvioSec ?? unit.lastDesvioSec) === 'number') {
        parsedDesvio = { seconds: Number(unit.desvioSec ?? unit.lastDesvioSec) || 0 };
      }
    } else if (typeof unit.desvioSec === 'number') {
      parsedDesvio = { seconds: unit.desvioSec };
    } else if (typeof unit.lastDesvioSec === 'number' && unit.lastDesvioSec !== 0) {
      parsedDesvio = { seconds: unit.lastDesvioSec };
    }
    const rawDesvioSec = parsedDesvio?.seconds || 0;
    // Ignore absurd terminal-wait or SmartMovePro opposite-direction desvios (> 38 min)
    const safeDesvioSec = Math.abs(rawDesvioSec) <= 38 * 60 ? rawDesvioSec : 0;
    const uNormBandera = normalizeBandera(unit.descripcionBandera || unit.bandera || unit.lastBandera || '');

    // Resolve multi-point GPS trail direction if available
    const coche = String(unit.coche || unit.identificadorCoche || '').trim();
    const unitHist =
      hasCoords && coche && gpsHistoryByUnit
        ? gpsHistoryByUnit.get(`${model.codLinea}-c${coche}`) || gpsHistoryByUnit.get(`${model.codLinea}:${coche}`) || null
        : null;
    const trailDir = unitHist
      ? resolveTrailDirection(unitHist, model.branches, { currentFix: { lat: uLat, lng: uLng, ts: Date.now() } })
      : null;
    const isFreshTrail = trailDir?.source === 'trail';

    // Precompute perpendicular distance on each branch to detect divided avenues & parallel one-way streets
    const branchProjs = new Map();
    let minPerp = Infinity;
    if (hasCoords) {
      for (const b of model.branches) {
        const p = projectOnPolyline(b.pts, b.cum, uLat, uLng);
        if (p && p.perp <= 450) {
          branchProjs.set(b, p);
          if (p.perp < minPerp) minPerp = p.perp;
        }
      }
    }

    const findBestSpatialTrip = (evalClockSec) => {
      let bestTrip = null;
      let bestScore = Infinity;

      for (const b of model.branches) {
        const trips = model.getTripsForBranch(b) || [];
        if (!trips.length) continue;
        let proj = null;
        if (hasCoords) {
          proj = branchProjs.get(b) || null;
          if (!proj) continue;
        }
        const bNorm = normalizeBandera(b.bandera || '');
        const banderaMatch =
          uNormBandera && bNorm && (bNorm.includes(uNormBandera) || uNormBandera.includes(bNorm));
        const nearTerminal = proj
          ? proj.along <= 350 || Math.max(0, (b.totalLen || 0) - proj.along) <= 350
          : false;

        // SmartMovePro's `descripcionBandera` reflects the QUERIED STOP, not the bus's physical direction!
        // Prioritize fresh physical GPS trail > divided-avenue carriageway > weak persisted hint.
        let dirPenalty = 0;
        if (trailDir?.branch) {
          if (trailDir.branch === b) {
            dirPenalty -= isFreshTrail ? 75 : 20;
          } else if (!nearTerminal) {
            dirPenalty += isFreshTrail ? 11 * 60 : 120;
          }
        } else if (uNormBandera && !banderaMatch) {
          dirPenalty += 10;
        }
        // Divided avenue carriageway offset (Av. Independencia, Av. Pedro Ferré, Av. 3 de Abril):
        // always enforce even against stale persisted server direction!
        if (!isFreshTrail && proj && minPerp <= 28 && proj.perp >= minPerp + 9 && !nearTerminal) {
          dirPenalty += 240;
        }
        const distPenalty = proj ? proj.perp * 1.2 : 0;

        for (const tr of trips) {
          if (evalClockSec < tr.startSec - 20 * 60 || evalClockSec > tr.endSec + 25 * 60) continue;
          let schedSec;
          if (proj) {
            schedSec = getTripSecAtAlong(tr, proj.along);
          } else {
            schedSec = (tr.startSec + tr.endSec) * 0.5;
          }
          if (schedSec === null) continue;
          const timeErr = Math.abs(evalClockSec - schedSec);
          if (timeErr > 28 * 60) continue;
          let extraPenalty = 0;
          // Expired-trip guard: a bus mid-route cannot belong to a trip that ended > 18 min before its own GPS clock
          if (!nearTerminal && uClock > tr.endSec + 18 * 60) {
            extraPenalty += 12 * 60;
          }
          const score = Math.max(0, timeErr + dirPenalty + distPenalty + extraPenalty);
          if (score < bestScore) {
            bestScore = score;
            bestTrip = tr;
          }
        }
      }

      return bestTrip && bestScore <= 22 * 60 ? { trip: bestTrip, score: bestScore } : null;
    };

    const tEff = uClock + safeDesvioSec;
    let picked = findBestSpatialTrip(tEff);

    // Dual-clock anti-glitch check: if SmartMovePro emitted a large opposite-direction desvio
    // (e.g. -50:xx or -35:xx on a two-way corridor), ALSO evaluate raw GPS clock `uClock`
    // so a transient desvio glitch cannot hijack Flota/Inspector/Modo Libre onto an expired trip!
    if (Math.abs(rawDesvioSec) >= 16 * 60) {
      const rawPick = findBestSpatialTrip(uClock);
      const rawBias = Math.abs(rawDesvioSec) <= 38 * 60 ? 90 : 0;
      if (rawPick && (!picked || rawPick.score + rawBias < picked.score)) {
        picked = rawPick;
      }
    }

    // For offline/finished drivers parked at terminal with positive wait desvio (e.g. +13:07 for the next T2 shift),
    // check if raw GPS clock uClock cleanly matches the end of the T1 shift they just finished!
    if (!unit.enLineaAhora && safeDesvioSec >= 8 * 60) {
      const rawPick = findBestSpatialTrip(uClock);
      if (rawPick && picked && rawPick.trip.blockId !== picked.trip.blockId) {
        const pickedBi = picked.trip.blockInfo || model.blockInfoById?.get(picked.trip.blockId);
        const rawBi = rawPick.trip.blockInfo || model.blockInfoById?.get(rawPick.trip.blockId);
        const pickedJustStarting = pickedBi && uClock <= pickedBi.startSec + 10 * 60 && effNow >= pickedBi.startSec + 45 * 60;
        const rawJustEnding = rawBi && uClock >= rawBi.endSec - 20 * 60 && uClock <= rawBi.endSec + 25 * 60;
        if (pickedJustStarting && rawJustEnding) {
          picked = rawPick;
        }
      } else if (!picked && rawPick) {
        picked = rawPick;
      }
    }

    if (picked?.trip) {
      const packed = packTrip(picked.trip);
      if (packed) return packed;
    }
  }

  // 3) Validated tripKey fallback (only if trip's time window is consistent with the unit's GPS clock)
  if (tk && model?.tripByKey?.has(tk)) {
    const tr = model.tripByKey.get(tk);
    const fitsOwnClock = !hasOwnTime || (uClock >= tr.startSec - 20 * 60 && uClock <= tr.endSec + 30 * 60);
    const fitsLiveNow = !unit.enLineaAhora || (effNow >= tr.startSec - 20 * 60 && effNow <= tr.endSec + 30 * 60);
    if (fitsOwnClock && fitsLiveNow) {
      const packed = packTrip(tr);
      if (packed) return packed;
    }
  }

  // 4) Fallback to server-persisted service metadata ONLY for historical non-today records (never stale today cars!)
  const sNum = Number(unit.lastServiceNum ?? unit.serviceNumber) || 0;
  if (sNum > 0 && !unit.enLineaAhora && !unit.vistoHoy) {
    return {
      trip: null,
      blockInfo: null,
      tripKey: tk,
      serviceNumber: sNum,
      turnoIndex: Number(unit.lastTurnoIdx ?? unit.turnoIndex) || 1,
      serviceTurnosCount: 0,
      lapNumber: Number(unit.lastLapNum ?? unit.lapNumber) || null,
      shiftLaps: Number(unit.lastShiftLaps ?? unit.shiftLaps) || null,
      isHalfLap: false,
      isCortado: false,
      isRelevoEnLinea: false,
      startSec: null,
      endSec: null,
      startHHMM: String(unit.lastTurnoStart || '').trim(),
      endHHMM: String(unit.lastTurnoEnd || '').trim()
    };
  }

  return null;
}

/**
 * Globally matches a set of live units of a line (no stop required!) to unique services/trips
 * using Hungarian minimum-cost assignment so two cars never claim the same service.
 */
export function matchFreeFleetUnitsToModel(model, units = [], nowSec = getArgentinaSecOfDay(), gpsHistoryByUnit = null) {
  const result = new Map(); // coche -> resolved meta
  if (!model || !Array.isArray(units) || units.length === 0) return result;

  const serviceNums = (model.fleetSummary?.services || []).map((s) => s.serviceNumber);
  if (serviceNums.length === 0) return result;

  const tripsByService = new Map();
  for (const s of serviceNums) tripsByService.set(s, []);
  for (const blk of model.blocks || []) {
    const arr = tripsByService.get(blk.serviceNumber);
    if (arr) arr.push(...blk.trips);
  }

  const validUnits = units.filter((u) => {
    const c = String(u.coche || u.identificadorCoche || '').trim();
    const la = parseFloat(u.lat ?? u.lastLat ?? u.latitud);
    const ln = parseFloat(u.lng ?? u.lastLng ?? u.longitud);
    return c && !Number.isNaN(la) && !Number.isNaN(ln) && (la !== 0 || ln !== 0);
  });
  if (validUnits.length === 0) return result;

  const BIG = 1e6;
  const costMatrix = [];
  const bestTripMatrix = [];

  for (const u of validUnits) {
    const c = String(u.coche || u.identificadorCoche || '').trim();
    const hist =
      gpsHistoryByUnit?.get(`${model.codLinea}-c${c}`) ||
      gpsHistoryByUnit?.get(`${model.codLinea}:${c}`) ||
      null;
    const rowCosts = [];
    const rowTrips = [];
    for (const sNum of serviceNums) {
      const scored = scoreCorridorPeerAgainstService(u, tripsByService.get(sNum) || [], model, nowSec, hist, {
        maxAgeSec: 25 * 60,
        allowWithoutDesvio: true,
        maxPerp: 350,
        maxRawSec: 22 * 60
      });
      if (scored && scored.effScore <= 22 * 60) {
        rowCosts.push(scored.effScore);
        rowTrips.push(scored.trip);
      } else {
        rowCosts.push(BIG);
        rowTrips.push(null);
      }
    }
    costMatrix.push(rowCosts);
    bestTripMatrix.push(rowTrips);
  }

  const assignment = solveMinCostAssignment(costMatrix);
  for (let i = 0; i < validUnits.length; i++) {
    const col = assignment[i];
    const u = validUnits[i];
    const c = String(u.coche || u.identificadorCoche || '').trim();
    if (col >= 0 && costMatrix[i][col] < BIG && bestTripMatrix[i][col]) {
      const trip = bestTripMatrix[i][col];
      const bi = trip.blockInfo || model.blockInfoById?.get(trip.blockId);
      if (bi) {
        result.set(c, {
          trip,
          blockInfo: bi,
          tripKey: trip.tripKey,
          serviceNumber: bi.serviceNumber,
          turnoIndex: bi.turnoIndex,
          serviceTurnosCount: bi.serviceTurnosCount,
          lapNumber: trip.lapNumber || null,
          shiftLaps: bi.shiftLaps || trip.shiftLaps || null,
          isHalfLap: Boolean(trip.isHalfLap),
          isCortado: Boolean(bi.isCortado),
          resumesFromCortado: Boolean(bi.resumesFromCortado),
          isRelevoEnLinea: Boolean(bi.isRelevoEnLinea),
          relevoFromPrev: Boolean(bi.relevoFromPrev),
          relevoToNext: Boolean(bi.relevoToNext),
          startPlace: bi.startPlace || '',
          endPlace: bi.endPlace || '',
          relevoPlace: bi.relevoPlace || '',
          prevRelevoPlace: bi.prevRelevoPlace || '',
          startSec: bi.startSec,
          endSec: bi.endSec,
          startHHMM: formatSecHHMM(bi.startSec),
          endHHMM: formatSecHHMM(bi.endSec)
        });
      }
    }
  }

  return result;
}

/**
 * Detects and sanitizes intermittent SmartMovePro opposite-direction `desvioHorario` glitches
 * (e.g. a bus genuinely at `-01:39` flickering to `-50:xx` when SmartMovePro momentarily snaps
 * its GPS to the opposite branch on a shared two-way corridor like Av. Independencia or Av. Ferré).
 *
 * Uses two independent sanity checks so genuine gradual delays (e.g. `-18:00`) are NEVER suppressed:
 *  A) Sudden jump >= 15 min into an extreme |desvio| >= 20 min vs a recent clean GPS desvio (<= 5 min old),
 *     contradicting the resolved active trip's scheduled time at the bus's coordinates.
 *  B) Even on the very first poll (no history), when the resolved active trip places the bus within
 *     +/- 16 min of schedule while SmartMovePro claims an extreme |desvio| >= 22 min differing by >= 15 min.
 */
export function sanitizeLiveDesvio(
  rawDesvio,
  activeTrip,
  lat,
  lng,
  gpsClockSec,
  prevGoodDesvio = null,
  nowMs = Date.now()
) {
  if (!rawDesvio || rawDesvio.status === 'none') {
    return { desvio: rawDesvio, wasGlitch: false, isGood: false };
  }
  const rawSec = typeof rawDesvio.seconds === 'number' && Number.isFinite(rawDesvio.seconds) ? rawDesvio.seconds : 0;

  // Compute schedule-implied desvio at the bus's physical position on its resolved active trip
  let impliedSec = null;
  if (
    activeTrip &&
    activeTrip.branch?.pts?.length >= 2 &&
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    !Number.isNaN(lat) &&
    !Number.isNaN(lng) &&
    Number.isFinite(gpsClockSec)
  ) {
    const proj = projectOnPolyline(activeTrip.branch.pts, activeTrip.branch.cum, lat, lng);
    if (proj && proj.perp <= 260) {
      const schedAtBus = getTripSecAtAlong(activeTrip, proj.along);
      if (schedAtBus !== null) {
        let d = schedAtBus - toServiceSec(gpsClockSec);
        if (d > 43200) d -= 86400;
        if (d < -43200) d += 86400;
        impliedSec = Math.round(d);
      }
    }
  }

  const hasFreshPrev = Boolean(
    prevGoodDesvio &&
      typeof prevGoodDesvio.sec === 'number' &&
      Number.isFinite(prevGoodDesvio.sec) &&
      (!prevGoodDesvio.ts || nowMs - prevGoodDesvio.ts <= 5 * 60 * 1000)
  );

  const jumpVsPrev =
    hasFreshPrev &&
    Math.abs(rawSec - prevGoodDesvio.sec) >= 15 * 60 &&
    Math.abs(rawSec) >= 20 * 60 &&
    Math.abs(prevGoodDesvio.sec) <= 22 * 60 &&
    (impliedSec === null || Math.abs(rawSec - impliedSec) >= 12 * 60);

  const jumpVsSchedule =
    impliedSec !== null &&
    Math.abs(impliedSec) <= 16 * 60 &&
    Math.abs(rawSec) >= 22 * 60 &&
    Math.abs(rawSec - impliedSec) >= 15 * 60;

  if (jumpVsPrev || jumpVsSchedule) {
    let cleanSec;
    if (hasFreshPrev && (impliedSec === null || Math.abs(prevGoodDesvio.sec - impliedSec) <= 5 * 60)) {
      cleanSec = prevGoodDesvio.sec;
    } else if (impliedSec !== null) {
      cleanSec = impliedSec;
    } else {
      cleanSec = prevGoodDesvio.sec;
    }
    const cleanRaw = formatDesvioFromSec(cleanSec);
    const cleanObj = {
      ...parseDesvioHorario(cleanRaw),
      sanitized: true,
      rawGlitch: rawDesvio.raw || ''
    };
    return { desvio: cleanObj, wasGlitch: true, isGood: false };
  }

  const isGood =
    Math.abs(rawSec) <= 32 * 60 && (impliedSec === null || Math.abs(rawSec - impliedSec) <= 15 * 60);
  return { desvio: rawDesvio, wasGlitch: false, isGood };
}

/**
 * Evaluates a free-roaming or individually tracked bus's real-time scheduled position `(branch, along, speedMps)`
 * when its GPS signal has been absent/frozen:
 *  - 3–5 min without GPS (`180 <= ageSec < 300`): simulates using its last-seen schedule deviation (`desvioSec`).
 *  - >= 5 min without GPS (`ageSec >= 300` or `strictPunctual`): strictly follows the official stop-by-stop
 *    timetable as 100% punctual (`desvio = 00:00`).
 */
export function evaluateFreeBusSchedulePos(
  seedTrip,
  model,
  nowSec = getArgentinaSecOfDay(),
  options = {}
) {
  if (!seedTrip || !seedTrip.branch?.pts?.length) return null;

  const opts =
    typeof options === 'number'
      ? { desvioSec: options }
      : options && typeof options === 'object'
        ? options
        : {};
  const {
    desvioSec = 0,
    hasExplicitDesvio = false,
    lastGpsSec = null,
    gpsAgeSec = null,
    anchorLat = null,
    anchorLng = null,
    allowShiftContinuation = true,
    strictPunctual = false
  } = opts;

  const effNow = toServiceSec(nowSec);
  const safeDesvio = Math.abs(desvioSec || 0) <= 38 * 60 ? (desvioSec || 0) : 0;
  const elapsedSec = Number.isFinite(gpsAgeSec)
    ? Math.max(0, gpsAgeSec)
    : Number.isFinite(lastGpsSec)
      ? Math.max(0, effNow - toServiceSec(lastGpsSec))
      : 0;
  const isPunctualSchedule = Boolean(strictPunctual) || elapsedSec >= GPS_SILENT_PUNCTUAL_SEC;

  let baseOffset = 0;
  if (!isPunctualSchedule) {
    if (elapsedSec >= GPS_SILENT_DESVIO_SEC && hasExplicitDesvio) {
      // 3–5 min without GPS update: simulate using the bus's exact last-seen desvioHorario
      baseOffset = safeDesvio;
    } else {
      // Spatial-temporal anchor along seedTrip at lastGpsSec when no explicit desvio is available (or < 3 min)
      let initialOffsetSec = safeDesvio;
      if (
        typeof anchorLat === 'number' &&
        typeof anchorLng === 'number' &&
        !Number.isNaN(anchorLat) &&
        !Number.isNaN(anchorLng) &&
        Number.isFinite(lastGpsSec)
      ) {
        const effLastGps = toServiceSec(lastGpsSec);
        const proj = projectOnPolyline(seedTrip.branch.pts, seedTrip.branch.cum, anchorLat, anchorLng);
        if (proj && proj.perp <= 180) {
          const atOriginCabecera = isAtBranchStartTerminal(
            seedTrip.branch,
            proj.along,
            anchorLat,
            anchorLng,
            seedTrip.prevTrip?.branch
          );
          const schedAtAnchor = getTripSecAtAlong(seedTrip, proj.along);
          if (schedAtAnchor !== null) {
            let spatialOffset = schedAtAnchor - effLastGps;
            if (spatialOffset > 43200) spatialOffset -= 86400;
            if (spatialOffset < -43200) spatialOffset += 86400;
            if (
              atOriginCabecera &&
              (effLastGps <= Math.max(seedTrip.startSec, schedAtAnchor) + 20 || spatialOffset > 0)
            ) {
              initialOffsetSec = 0;
            } else if (Math.abs(spatialOffset) <= 45 * 60) {
              initialOffsetSec = spatialOffset;
            }
          }
        }
      }
      baseOffset = computeGradualOffsetSec(initialOffsetSec, elapsedSec);
    }
  }

  // Collect ordered trips of this shift block, chaining ONLY across continuous relevo en línea blocks
  // (<= 45 min layover / relevoToNext) and NEVER across horario cortado garage breaks!
  let srvTrips = [];
  if (model && Array.isArray(model.blocks) && seedTrip.serviceNumber) {
    const svcBlocks = model.blocks
      .filter((blk) =>
        allowShiftContinuation
          ? blk.serviceNumber === seedTrip.serviceNumber
          : blk.blockId === seedTrip.blockId
      )
      .sort((a, b) => a.startSec - b.startSec);

    if (svcBlocks.length > 0) {
      let startBlkIdx = svcBlocks.findIndex(
        (blk) => blk.blockId === seedTrip.blockId || blk.trips?.some((t) => t.tripKey === seedTrip.tripKey)
      );
      if (startBlkIdx < 0) startBlkIdx = 0;
      srvTrips.push(...(svcBlocks[startBlkIdx].trips || []));

      if (allowShiftContinuation) {
        for (let b = startBlkIdx + 1; b < svcBlocks.length; b++) {
          const prevBlk = svcBlocks[b - 1];
          const nextBlk = svcBlocks[b];
          const gapSec = nextBlk.startSec - prevBlk.endSec;
          // Stop at horario cortado breaks (> 45 min gap where vehicle pulls into garage)
          if (!prevBlk.relevoToNext && gapSec > 45 * 60) break;
          if (gapSec > 55 * 60) break;
          srvTrips.push(...(nextBlk.trips || []));
        }
      }
    }
  }
  if (srvTrips.length === 0) {
    // Fallback: walk prevTrip / nextTrip chain directly from seedTrip
    let head = seedTrip;
    let guard = 0;
    while (head.prevTrip && guard++ < 25) head = head.prevTrip;
    let cur = head;
    guard = 0;
    while (cur && guard++ < 50) {
      srvTrips.push(cur);
      cur = cur.nextTrip;
    }
  }
  if (srvTrips.length === 0) srvTrips = [seedTrip];
  srvTrips.sort((a, b) => a.startSec - b.startSec);

  let seedIdx = srvTrips.findIndex((t) => t.tripKey === seedTrip.tripKey);
  if (seedIdx < 0) seedIdx = 0;

  // Propagate real offset forward across cabeceras (in punctual mode >= 5 min, ALL offsets stay strictly 0):
  // early advance (>0) resets to 0 at cabecera; late delay (<0) is absorbed by layover slack
  const offsets = new Array(srvTrips.length).fill(0);
  if (!isPunctualSchedule) {
    offsets[seedIdx] = baseOffset;
    for (let i = seedIdx + 1; i < srvTrips.length; i++) {
      const prevT = srvTrips[i - 1];
      const curT = srvTrips[i];
      const prevOff = offsets[i - 1];
      if (prevOff >= 0) {
        offsets[i] = 0;
      } else {
        const layover = Math.max(0, curT.startSec - prevT.endSec);
        const absorbed = Math.max(0, layover - 60);
        offsets[i] = Math.min(0, prevOff + absorbed);
      }
    }
    for (let i = seedIdx - 1; i >= 0; i--) {
      offsets[i] = baseOffset;
    }
  }

  for (let i = 0; i < srvTrips.length; i++) {
    const tr = srvTrips[i];
    if (!tr.branch?.pts?.length || !tr.points?.length) continue;
    const legOff = offsets[i];
    const tLeg = effNow + legOff;

    if (tLeg < tr.startSec) {
      // Waiting at origin cabecera ahead of scheduled departure
      return {
        trip: tr,
        branch: tr.branch,
        along: tr.points[0].along ?? 0,
        speedMps: 0,
        isAtTerminal: true,
        finished: false,
        effectiveOffsetSec: 0,
        isPunctualSchedule
      };
    }
    if (tLeg <= tr.endSec) {
      const ev = evalPointsAtSec(tr.points, tLeg);
      if (ev) {
        return {
          trip: tr,
          branch: tr.branch,
          along: ev.along,
          speedMps: ev.speedMps,
          isAtTerminal: ev.speedMps <= 0.05,
          finished: false,
          effectiveOffsetSec: legOff,
          isPunctualSchedule
        };
      }
    }
  }

  const lastTrip = srvTrips[srvTrips.length - 1];
  return {
    trip: lastTrip,
    branch: lastTrip.branch,
    along: lastTrip.branch?.totalLen ?? 0,
    speedMps: 0,
    isAtTerminal: true,
    finished: true,
    effectiveOffsetSec: 0,
    isPunctualSchedule
  };
}

/**
 * Encuentra el índice de la siguiente bandera conectada al final del ramal actual
 * (permitiendo seguimiento ilimitado vuelta tras vuelta sin cortarse en la cabecera).
 */
export function findNextConnectedBranchIndex(branches = [], currentIdx = 0) {
  if (!Array.isArray(branches) || branches.length <= 1) return 0;
  const safeIdx = Math.max(0, Math.min(branches.length - 1, Number(currentIdx) || 0));
  const cur = branches[safeIdx];
  if (cur?.pts?.length >= 2) {
    const endPt = cur.pts[cur.pts.length - 1];
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < branches.length; i++) {
      if (i === safeIdx) continue;
      const cand = branches[i];
      if (!cand?.pts?.length) continue;
      const d = distanceMeters(endPt[0], endPt[1], cand.pts[0][0], cand.pts[0][1]);
      if (d !== null && d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) return bestIdx;
  }
  return (safeIdx + 1) % branches.length;
}

/**
 * Calcula en tiempo real (al segundo exacto) la posición sobre el trazado, la bandera activa
 * (con cambio automático ilimitado al llegar a cabecera) y el desvío horario REAL del Modo Chofer
 * usando exclusivamente la ubicación GPS del celular + el horario programado oficial de la línea.
 */
function cleanDriverStopName(st) {
  const raw = String(st?.descripcion || st?.nombre || st?.name || '').trim();
  const formatted = formatStopName(raw);
  if (formatted && !/^(?:CT|CH|P|ST)?\d+$/i.test(formatted)) {
    return formatted;
  }
  return 'Parada sobre recorrido';
}

function computeGeoBearingDeg(lat1, lng1, lat2, lng2) {
  const f1 = (Number(lat1) * Math.PI) / 180;
  const f2 = (Number(lat2) * Math.PI) / 180;
  const dl = ((Number(lng2) - Number(lng1)) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  if (Math.abs(x) < 1e-12 && Math.abs(y) < 1e-12) return null;
  return (((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360;
}

function angleDiffDeg(a, b) {
  if (!Number.isFinite(Number(a)) || !Number.isFinite(Number(b))) return null;
  const d = Math.abs((((Number(a) - Number(b)) % 360) + 540) % 360 - 180);
  return d;
}

export function computeDriverRealTimeDesvio(
  model,
  {
    branches = [],
    currentBranchIdx = 0,
    currentTrip = null,
    serviceNumber = null,
    blockId = '',
    lat,
    lng,
    nowSec = getArgentinaSecOfDay(),
    previousAlong = null,
    moveBearingDeg = null,
    speedMps = null,
    accuracyM = null,
    movedM = null,
    wrongDirState = null
  } = {}
) {
  const numLat = Number(lat);
  const numLng = Number(lng);
  if (!Number.isFinite(numLat) || !Number.isFinite(numLng) || !Array.isArray(branches) || branches.length === 0) {
    return null;
  }

  let activeIdx = Math.max(0, Math.min(branches.length - 1, Number(currentBranchIdx) || 0));
  let activeBranch = branches[activeIdx];
  if (!activeBranch?.pts?.length) return null;

  // Proyección estrictamente por el TRAZADO de la bandera (ventana local progresiva para no saltar calles paralelas ni usar línea recta)
  const hasPrevAlong = Number.isFinite(Number(previousAlong)) && Number(previousAlong) >= 0;
  const prevA = hasPrevAlong ? Number(previousAlong) : null;
  let activeProj = hasPrevAlong
    ? projectOnPolyline(activeBranch.pts, activeBranch.cum, numLat, numLng, Math.max(0, prevA - 280), prevA + 1600)
    : null;
  if (!activeProj || !Number.isFinite(activeProj.perp) || activeProj.perp > 130) {
    activeProj = projectOnPolyline(activeBranch.pts, activeBranch.cum, numLat, numLng);
  }
  let rolledOver = false;
  let directionCorrected = false;
  let nextWrongDirState =
    wrongDirState && typeof wrongDirState === 'object'
      ? { ...wrongDirState }
      : { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0, movedM: 0 };

  const numAcc = Number.isFinite(Number(accuracyM)) && Number(accuracyM) > 0 ? Number(accuracyM) : null;
  const goodFixForDir = numAcc === null || numAcc <= 65;
  const validMoveBearing =
    Number.isFinite(Number(moveBearingDeg)) && Number(moveBearingDeg) >= 0 ? ((Number(moveBearingDeg) % 360) + 360) % 360 : null;
  const curSampledHeading = activeProj ? sampleBranchAtAlong(activeBranch, activeProj.along)?.headingDeg ?? null : null;

  // 1) Detección automática e ilimitada de cambio de bandera SOLO al finalizar la bandera actual
  //    (con verificación de rumbo para no voltear antes de llegar a la punta de línea)
  if (branches.length >= 2 && activeProj && goodFixForDir) {
    const nextIdx = findNextConnectedBranchIndex(branches, activeIdx);
    const nextBranch = branches[nextIdx];
    if (nextBranch?.pts?.length >= 2) {
      const curTotal = Math.max(100, activeBranch.totalLen || 0);
      const nextTotal = Math.max(100, nextBranch.totalLen || 0);
      // Proyectar estrictamente sobre el INICIO del trazado de la bandera siguiente
      const nextProj = projectOnPolyline(
        nextBranch.pts,
        nextBranch.cum,
        numLat,
        numLng,
        0,
        Math.max(500, nextTotal * 0.55)
      );
      const nearCurEnd =
        activeProj.along >= curTotal - 190 ||
        (hasPrevAlong && prevA >= curTotal - 230);
      const enteredNextLeg =
        nextProj &&
        Number.isFinite(nextProj.perp) &&
        nextProj.perp <= 135 &&
        nextProj.along >= 35 &&
        nextProj.along <= nextTotal * 0.55;

      let headingBlocksEarlyRollover = false;
      if (nearCurEnd && enteredNextLeg && validMoveBearing !== null) {
        const nextHeading = sampleBranchAtAlong(nextBranch, nextProj.along)?.headingDeg ?? null;
        const curAng = angleDiffDeg(validMoveBearing, curSampledHeading);
        const nextAng = angleDiffDeg(validMoveBearing, nextHeading);
        // Si todavía avanza en el sentido de la bandera actual y opuesto a la siguiente antes de la punta, esperar el giro real
        if (
          curAng !== null &&
          nextAng !== null &&
          curAng <= 50 &&
          nextAng >= 120 &&
          activeProj.along < curTotal - 35
        ) {
          headingBlocksEarlyRollover = true;
        }
      }

      if (nearCurEnd && enteredNextLeg && !headingBlocksEarlyRollover) {
        activeIdx = nextIdx;
        activeBranch = nextBranch;
        activeProj = nextProj;
        rolledOver = true;
        nextWrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0, movedM: 0 };
      }
    }

    // 1b) Autocorrección anti-contramano verificada por movimiento real (requiere >= 3 fixes móviles seguidos
    //     y >= 65 m de avance real en el sentido de la otra bandera; nunca cambia por un pico GPS ni un desvío puntual)
    if (!rolledOver && validMoveBearing !== null && (numAcc === null || numAcc <= 55)) {
      const stepMovedM = Number.isFinite(Number(movedM)) ? Number(movedM) : null;
      const isMoving =
        (stepMovedM === null || stepMovedM >= 16) &&
        (!Number.isFinite(Number(speedMps)) || Number(speedMps) >= 1.5);
      if (isMoving) {
        const curAng = angleDiffDeg(validMoveBearing, curSampledHeading);
        let bestCand = null;
        for (let ci = 0; ci < branches.length; ci++) {
          if (ci === activeIdx) continue;
          const cb = branches[ci];
          if (!cb?.pts?.length) continue;
          const cp = projectOnPolyline(cb.pts, cb.cum, numLat, numLng);
          if (!cp || !Number.isFinite(cp.perp) || cp.perp > 85) continue;
          const cHead = sampleBranchAtAlong(cb, cp.along)?.headingDeg ?? null;
          const cAng = angleDiffDeg(validMoveBearing, cHead);
          if (cAng === null || cAng > 55) continue;
          const curIsOpposite = curAng !== null && curAng >= 120;
          const curIsFarOff = activeProj.perp > 165 && cp.perp + 60 < activeProj.perp;
          if (!curIsOpposite && !curIsFarOff) continue;
          if (!bestCand || cp.perp < bestCand.proj.perp) {
            bestCand = { idx: ci, branch: cb, proj: cp };
          }
        }

        if (bestCand) {
          if (nextWrongDirState.candIdx === bestCand.idx) {
            const deltaAlong = bestCand.proj.along - nextWrongDirState.lastAlong;
            if (deltaAlong >= 10 && deltaAlong <= 900) {
              nextWrongDirState.streak += 1;
              nextWrongDirState.lastAlong = bestCand.proj.along;
              nextWrongDirState.movedM += stepMovedM !== null ? stepMovedM : deltaAlong;
            } else {
              nextWrongDirState = {
                candIdx: bestCand.idx,
                streak: 1,
                startAlong: bestCand.proj.along,
                lastAlong: bestCand.proj.along,
                movedM: 0
              };
            }
          } else {
            nextWrongDirState = {
              candIdx: bestCand.idx,
              streak: 1,
              startAlong: bestCand.proj.along,
              lastAlong: bestCand.proj.along,
              movedM: 0
            };
          }

          const totalCandAdvance = nextWrongDirState.lastAlong - nextWrongDirState.startAlong;
          if (nextWrongDirState.streak >= 3 && totalCandAdvance >= 65) {
            activeIdx = bestCand.idx;
            activeBranch = bestCand.branch;
            activeProj = bestCand.proj;
            rolledOver = true;
            directionCorrected = true;
            nextWrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0, movedM: 0 };
          }
        } else {
          nextWrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0, movedM: 0 };
        }
      }
    }
  } else if (branches.length === 1 && activeProj && goodFixForDir) {
    const curTotal = Math.max(100, activeBranch.totalLen || 0);
    if (hasPrevAlong && prevA >= curTotal - 220) {
      const wrapProj = projectOnPolyline(activeBranch.pts, activeBranch.cum, numLat, numLng, 0, curTotal * 0.25);
      if (wrapProj && Number.isFinite(wrapProj.perp) && wrapProj.perp <= 140) {
        activeProj = wrapProj;
        rolledOver = true;
      }
    }
  }

  if (!activeProj || !Number.isFinite(activeProj.along)) return null;

  const activeAlong = activeProj.along;
  const activeTotalLen = Math.max(1, activeBranch.totalLen || 1);
  const normActiveBand = normalizeBandera(activeBranch.bandera || '');

  // 2) Resolver el viaje programado activo (con salto automático a nextTrip al cambiar de bandera)
  let activeTrip = null;
  const effNowBase = nowSec < 3 * 3600 ? nowSec + 86400 : nowSec;

  const tripMatchesBranch = (tr) => {
    if (!tr || !tr.points?.length) return false;
    const tb = normalizeBandera(tr.bandera || tr.branch?.bandera || '');
    return !normActiveBand || !tb || tb === normActiveBand;
  };

  const tripFitsNowAtAlong = (tr) => {
    if (!tripMatchesBranch(tr)) return false;
    const sc = getTripSecAtAlong(tr, activeAlong);
    if (sc === null || !Number.isFinite(sc)) return false;
    let diff = Math.abs(sc - effNowBase);
    if (diff > 43200) diff = 86400 - diff;
    return diff <= 42 * 60;
  };

  if (rolledOver && currentTrip?.nextTrip && tripFitsNowAtAlong(currentTrip.nextTrip)) {
    activeTrip = currentTrip.nextTrip;
  } else if (!rolledOver && currentTrip && tripFitsNowAtAlong(currentTrip)) {
    activeTrip = currentTrip;
  }

  if (!activeTrip && model?.blocks?.length) {
    const preferredTrips = [];
    const allTrips = [];
    for (const blk of model.blocks) {
      for (const tr of blk.trips || []) {
        if (!tripMatchesBranch(tr)) continue;
        allTrips.push(tr);
        if (
          (blockId && blk.blockId === blockId) ||
          (serviceNumber && Number(blk.serviceNumber) === Number(serviceNumber))
        ) {
          preferredTrips.push(tr);
        }
      }
    }
    const pickBest = (pool) => {
      let best = null;
      let bestErr = Infinity;
      for (const tr of pool) {
        const sc = getTripSecAtAlong(tr, activeAlong);
        if (sc === null) continue;
        let diff = Math.abs(sc - effNowBase);
        if (diff > 43200) diff = 86400 - diff;
        if (diff < bestErr) {
          bestErr = diff;
          best = tr;
        }
      }
      return best && bestErr <= 70 * 60 ? best : null;
    };
    activeTrip = pickBest(preferredTrips) || pickBest(allTrips);
  }

  // 3) Calcular el desvío horario EXACTO por distancia acumulada SOBRE EL TRAZADO DE LA BANDERA (nunca línea recta)
  let schedSecAtPos = null;
  let desvioSec = null;
  let desvio = null;
  if (activeTrip) {
    schedSecAtPos = getTripSecAtAlong(activeTrip, activeAlong);
    if (schedSecAtPos !== null && Number.isFinite(schedSecAtPos)) {
      let effNow = nowSec;
      if (effNow < 3 * 3600 && schedSecAtPos >= 20 * 3600) effNow += 86400;
      else if (schedSecAtPos < 3 * 3600 && effNow >= 20 * 3600) schedSecAtPos += 86400;
      desvioSec = Math.max(-5400, Math.min(3600, Math.round(schedSecAtPos - effNow)));
      desvio = buildExactDesvioObj(desvioSec);
    }
  }

  // 4) Posición visual (snapped suavemente a la calle si está sobre la traza <= 65 m, o GPS crudo si se desvió)
  const sampled = activeProj.perp <= 65 ? sampleBranchAtAlong(activeBranch, activeAlong) : null;
  const displayLat = sampled ? sampled.lat : numLat;
  const displayLng = sampled ? sampled.lng : numLng;
  const headingDeg = sampled?.headingDeg ?? null;

  // 5) Próxima parada y lista completa de paradas siguientes SOBRE EL TRAZADO (vuelta completa hasta la última parada de la siguiente bandera)
  const upcomingStops = [];
  const ordered = activeBranch.orderedStops || [];
  const seenUpcoming = new Set();
  for (let i = 0; i < ordered.length; i++) {
    const st = ordered[i];
    if (st.along <= activeAlong + 20) continue;
    const sid = String(st.id || '').toUpperCase();
    if (sid && seenUpcoming.has(sid)) continue;
    if (sid) seenUpcoming.add(sid);
    const cleanName = cleanDriverStopName(st);
    const distAlongM = Math.max(0, Math.round(st.along - activeAlong));
    const isLastOfCurrent = i === ordered.length - 1;
    let stSchedSec = activeTrip ? getTripSecAtAlong(activeTrip, st.along) : null;
    if (isLastOfCurrent && activeTrip && Number.isFinite(activeTrip.endSec)) {
      stSchedSec = activeTrip.endSec;
    }
    upcomingStops.push({
      id: sid,
      name: cleanName,
      nombre: cleanName,
      descripcion: cleanName,
      along: st.along,
      distM: distAlongM,
      schedSec: stSchedSec,
      schedHHMM: stSchedSec !== null && Number.isFinite(stSchedSec) ? formatScheduledSec(stSchedSec) : '',
      isNextBandera: false,
      isCabecera: isLastOfCurrent,
      bandera: activeBranch.bandera || '',
      banderaDisplay: formatBanderaName(activeBranch.bandera || '')
    });
  }

  // Anexar TODAS las paradas de la siguiente bandera conectada hasta su última cabecera (vuelta completa)
  if (branches.length >= 2) {
    const nextIdx = findNextConnectedBranchIndex(branches, activeIdx);
    const nextBranch = branches[nextIdx];
    const nextOrdered = nextBranch?.orderedStops || [];
    const remainingOnCur = Math.max(0, activeTotalLen - activeAlong);
    const nextTripObj = activeTrip?.nextTrip || null;
    const seenNext = new Set();
    for (let i = 0; i < nextOrdered.length; i++) {
      const st = nextOrdered[i];
      const sid = String(st.id || '').toUpperCase();
      if (sid && seenNext.has(sid)) continue;
      if (sid) seenNext.add(sid);
      const cleanName = cleanDriverStopName(st);
      const distAlongM = Math.max(0, Math.round(remainingOnCur + (Number(st.along) || 0)));
      const isFirstOfNext = i === 0;
      const isLastOfNext = i === nextOrdered.length - 1;
      let stSchedSec = nextTripObj ? getTripSecAtAlong(nextTripObj, st.along) : null;
      if (isFirstOfNext && nextTripObj && Number.isFinite(nextTripObj.startSec)) {
        stSchedSec = nextTripObj.startSec;
      } else if (isLastOfNext && nextTripObj && Number.isFinite(nextTripObj.endSec)) {
        stSchedSec = nextTripObj.endSec;
      }
      upcomingStops.push({
        id: sid,
        name: cleanName,
        nombre: cleanName,
        descripcion: cleanName,
        along: st.along,
        distM: distAlongM,
        schedSec: stSchedSec,
        schedHHMM: stSchedSec !== null && Number.isFinite(stSchedSec) ? formatScheduledSec(stSchedSec) : '',
        isNextBandera: true,
        isCabecera: isFirstOfNext || isLastOfNext,
        bandera: nextBranch.bandera || '',
        banderaDisplay: formatBanderaName(nextBranch.bandera || '')
      });
    }
  }

  let nextStop = upcomingStops[0] || null;
  let distToNextStopM = nextStop ? nextStop.distM : null;
  if (!nextStop && ordered.length > 0) {
    const last = ordered[ordered.length - 1];
    const cleanName = cleanDriverStopName(last);
    distToNextStopM = Math.max(0, Math.round(Math.max(0, last.along - activeAlong)));
    const endSec = activeTrip && Number.isFinite(activeTrip.endSec) ? activeTrip.endSec : null;
    nextStop = {
      id: String(last.id || '').toUpperCase(),
      name: cleanName,
      nombre: cleanName,
      descripcion: cleanName,
      along: last.along,
      distM: distToNextStopM,
      schedSec: endSec,
      schedHHMM: endSec !== null ? formatScheduledSec(endSec) : '',
      isNextBandera: false,
      isCabecera: true,
      bandera: activeBranch.bandera || '',
      banderaDisplay: formatBanderaName(activeBranch.bandera || '')
    };
  }

  const bi = activeTrip?.blockInfo || null;
  return {
    trip: activeTrip,
    branch: activeBranch,
    branchIdx: activeIdx,
    bandera: activeBranch.bandera || '',
    banderaDisplay: formatBanderaName(activeBranch.bandera || ''),
    banderaColor: activeBranch.color || '',
    along: activeAlong,
    totalLen: activeTotalLen,
    perp: activeProj.perp,
    lat: displayLat,
    lng: displayLng,
    rawPhoneLat: numLat,
    rawPhoneLng: numLng,
    headingDeg,
    schedSecAtPos,
    desvioSec,
    desvio,
    nextStop,
    distToNextStopM,
    upcomingStops,
    rolledOver,
    directionCorrected,
    wrongDirState: nextWrongDirState,
    serviceNumber: bi?.serviceNumber || serviceNumber || null,
    turnoIndex: bi?.turnoIndex || null,
    lapNumber: activeTrip?.lapNumber || null,
    shiftLaps: bi?.shiftLaps || activeTrip?.shiftLaps || null,
    startSec: bi ? bi.startSec : null,
    endSec: bi ? bi.endSec : null,
    startHHMM: bi ? formatScheduledSec(bi.startSec) : '',
    endHHMM: bi ? formatScheduledSec(bi.endSec) : ''
  };
}

/**
 * Serializa los puntos espacio-tiempo (along, sec) de los tramos del servicio/turno actual
 * para que Android DirectGpsTripService pueda calcular el desvío horario en tiempo real
 * en Modo Chofer incluso con la pantalla apagada o la app minimizada.
 */
export function serializeDriverTripLegs(model, currentTrip = null, serviceNumber = null, maxLegs = 16) {
  const trips = [];
  if (currentTrip?.blockInfo?.trips?.length) {
    const all = currentTrip.blockInfo.trips;
    const idx = Math.max(0, all.indexOf(currentTrip));
    for (let i = idx; i < all.length && trips.length < maxLegs; i++) {
      trips.push(all[i]);
    }
    // También incluir el turno siguiente del mismo servicio para continuidad ilimitada tras relevo/cambio de turno
    const srvNum = currentTrip.blockInfo.serviceNumber || serviceNumber;
    if (srvNum && model?.blocks?.length) {
      for (const blk of model.blocks) {
        if (blk.serviceNumber === srvNum && blk.blockId !== currentTrip.blockInfo.blockId && blk.startSec >= currentTrip.blockInfo.endSec - 600) {
          for (const tr of blk.trips || []) {
            if (trips.length >= maxLegs) break;
            trips.push(tr);
          }
        }
      }
    }
  } else if (serviceNumber && model?.blocks?.length) {
    for (const blk of model.blocks) {
      if (Number(blk.serviceNumber) === Number(serviceNumber)) {
        for (const tr of blk.trips || []) {
          if (trips.length >= maxLegs) break;
          trips.push(tr);
        }
      }
    }
  }

  return trips.map((tr) => ({
    bandera: String(tr.bandera || tr.branch?.bandera || '').trim(),
    startSec: Math.round(Number(tr.startSec) || 0),
    endSec: Math.round(Number(tr.endSec) || 0),
    lapNum: Number(tr.lapNumber) || 0,
    points: (tr.points || []).map((p) => [Math.round(Number(p.along) || 0), Math.round(Number(p.sec) || 0)])
  }));
}

function extractCabeceraNamesForTrip(tr) {
  const banderaDisplay = formatBanderaName(tr?.bandera || tr?.branch?.bandera || '');
  const parts = banderaDisplay.split(/\s+-\s+/).map((p) => p.trim()).filter(Boolean);
  const ordered = tr?.branch?.orderedStops || [];
  const firstStop = ordered.length > 0 ? formatStopName(ordered[0].descripcion || ordered[0].nombre || '') : '';
  const lastStop = ordered.length > 0 ? formatStopName(ordered[ordered.length - 1].descripcion || ordered[ordered.length - 1].nombre || '') : '';

  const originName = parts.length >= 2 ? formatPlaceName(parts[0]) : (firstStop || banderaDisplay || 'Cabecera de salida');
  const destName = parts.length >= 2 ? formatPlaceName(parts[parts.length - 1]) : (lastStop || banderaDisplay || 'Cabecera de llegada');
  return {
    banderaDisplay: banderaDisplay || `${originName} - ${destName}`,
    originName,
    destName,
    firstStopName: firstStop,
    lastStopName: lastStop
  };
}

/**
 * Construye el desglose completo de cabeceras (salida y llegada exactas de cada punta de línea),
 * duración de cada media vuelta, tiempos de espera en cabecera y duración de cada vuelta completa
 * (contando las esperas) en formato español "H hora MM minutos" para un turno dado.
 */
export function buildTurnoCabeceraSchedule(turnoBlock, branches = []) {
  const trips = Array.isArray(turnoBlock?.trips) ? turnoBlock.trips : [];
  if (trips.length === 0) {
    return {
      blockId: turnoBlock?.blockId || '',
      serviceNumber: turnoBlock?.serviceNumber || null,
      turnoIndex: turnoBlock?.turnoIndex || 1,
      startSec: turnoBlock?.startSec ?? null,
      endSec: turnoBlock?.endSec ?? null,
      totalDurationSec: 0,
      totalDurationText: '—',
      laps: []
    };
  }

  const isSingleBranchLoop = Array.isArray(branches) && branches.length === 1;
  const rawGroups = [];

  if (isSingleBranchLoop) {
    for (let i = 0; i < trips.length; i++) {
      rawGroups.push([trips[i]]);
    }
  } else {
    let i = 0;
    while (i < trips.length) {
      const t1 = trips[i];
      const t2 = i + 1 < trips.length ? trips[i + 1] : null;
      const b1 = normalizeBandera(t1?.bandera || t1?.branch?.bandera || '');
      const b2 = t2 ? normalizeBandera(t2?.bandera || t2?.branch?.bandera || '') : '';
      if (t2 && (!b1 || !b2 || b1 !== b2)) {
        rawGroups.push([t1, t2]);
        i += 2;
      } else {
        rawGroups.push([t1]);
        i += 1;
      }
    }
  }

  const laps = rawGroups.map((grp, gIdx) => {
    const nextGrpFirst = gIdx + 1 < rawGroups.length ? rawGroups[gIdx + 1][0] : null;
    const legs = grp.map((tr, lIdx) => {
      const nextTr = lIdx + 1 < grp.length ? grp[lIdx + 1] : nextGrpFirst;
      const startSec = Number(tr.startSec) || 0;
      const endSec = Number(tr.endSec) || startSec;
      const legDurationSec = Math.max(0, endSec - startSec);
      const waitAfterSec = nextTr ? Math.max(0, (Number(nextTr.startSec) || 0) - endSec) : 0;
      const names = extractCabeceraNamesForTrip(tr);
      return {
        trip: tr,
        legIndex: lIdx + 1,
        bandera: tr.bandera || tr.branch?.bandera || '',
        banderaDisplay: names.banderaDisplay,
        originName: names.originName,
        destName: names.destName,
        firstStopName: names.firstStopName,
        lastStopName: names.lastStopName,
        startSec,
        endSec,
        startDisplay: formatScheduledSec(startSec),
        endDisplay: formatScheduledSec(endSec),
        legDurationSec,
        legDurationText: formatDurationSpanish(legDurationSec),
        waitAfterSec,
        waitAfterText: waitAfterSec >= 30 ? formatDurationSpanish(waitAfterSec) : '',
        isMidLapWait: lIdx + 1 < grp.length
      };
    });

    const firstLeg = legs[0];
    const lastLeg = legs[legs.length - 1];
    const activeSpanSec = Math.max(0, lastLeg.endSec - firstLeg.startSec);
    const rawEndWaitSec = nextGrpFirst ? Math.max(0, (Number(nextGrpFirst.startSec) || 0) - lastLeg.endSec) : 0;
    const isLongBreakAfter = rawEndWaitSec > 45 * 60;
    const endWaitSec = isLongBreakAfter ? 0 : rawEndWaitSec;
    const fullLapSec = activeSpanSec + endWaitSec;
    const isCompleteLap = isSingleBranchLoop || legs.length >= 2;

    return {
      lapIndex: gIdx + 1,
      isCompleteLap,
      startSec: firstLeg.startSec,
      endSec: lastLeg.endSec,
      nextLapStartSec: nextGrpFirst ? (Number(nextGrpFirst.startSec) || null) : null,
      activeSpanSec,
      activeSpanText: formatDurationSpanish(activeSpanSec),
      endWaitSec,
      endWaitText: endWaitSec >= 30 ? formatDurationSpanish(endWaitSec) : '',
      fullLapSec,
      fullLapText: formatDurationSpanish(fullLapSec),
      legs
    };
  });

  const firstStart = Number(trips[0].startSec) || 0;
  const lastEnd = Number(trips[trips.length - 1].endSec) || firstStart;
  const totalDurationSec = Math.max(0, lastEnd - firstStart);

  return {
    blockId: turnoBlock?.blockId || '',
    serviceNumber: turnoBlock?.serviceNumber || null,
    turnoIndex: turnoBlock?.turnoIndex || 1,
    startSec: firstStart,
    endSec: lastEnd,
    startDisplay: formatScheduledSec(firstStart),
    endDisplay: formatScheduledSec(lastEnd),
    totalDurationSec,
    totalDurationText: formatDurationSpanish(totalDurationSec),
    laps
  };
}

/**
 * Construye la lista ordenada de paradas de una bandera para vistas de Horarios (Grilla, Paradas,
 * Exportador PNG/JPG), garantizando que al final figure SIEMPRE el horario exacto de llegada a
 * la cabecera / punta de línea (`tr.endSec`), incluso cuando la última parada etiquetada queda
 * antes del extremo final del trazado.
 */
export function buildBranchDisplayStops(branch, allBranches = []) {
  const out = [];
  const seen = new Set();
  for (const st of branch?.orderedStops || []) {
    const id = String(st?.id || '').trim().toUpperCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      ...st,
      id,
      stopIdClickable: id,
      isTerminalArrival: false,
      isSyntheticTerminal: false
    });
  }
  if (out.length === 0) return out;

  const totalLen = Number(branch?.totalLen) || 0;
  const lastStop = out[out.length - 1];
  const gapToEnd = Math.max(0, totalLen - (Number(lastStop.along) || 0));

  const prettyBand = formatBanderaName(branch?.bandera || '');
  const segs = prettyBand.split(/\s+-\s+/).map((x) => x.trim()).filter(Boolean);
  const destName = segs.length >= 2 ? formatPlaceName(segs[segs.length - 1]) : (formatPlaceName(prettyBand) || 'Cabecera');

  if (gapToEnd <= 45) {
    lastStop.isTerminalArrival = true;
    lastStop.terminalDestName = destName;
    return out;
  }

  const lastPt = Array.isArray(branch?.pts) && branch.pts.length > 0 ? branch.pts[branch.pts.length - 1] : null;
  let pairedStop = null;
  if (lastPt && Array.isArray(allBranches) && allBranches.length > 1) {
    let bestD = 260;
    for (const ob of allBranches) {
      if (!ob || ob === branch || !ob.orderedStops?.length) continue;
      const firstSt = ob.orderedStops[0];
      if (!firstSt || !Number.isFinite(Number(firstSt.lat)) || !Number.isFinite(Number(firstSt.lng))) continue;
      const d = distanceMeters(lastPt[0], lastPt[1], Number(firstSt.lat), Number(firstSt.lng));
      if (d < bestD) {
        bestD = d;
        pairedStop = firstSt;
      }
    }
  }

  const pairedId = pairedStop?.id ? String(pairedStop.id).trim().toUpperCase() : '';
  const cabLabel = `Llegada · ${destName}`;
  out.push({
    id: `__CAB_ARR_${branch?.index ?? 0}`,
    stopIdClickable: pairedId || '',
    descripcion: cabLabel,
    nombre: cabLabel,
    along: totalLen,
    lat: lastPt ? lastPt[0] : (pairedStop ? Number(pairedStop.lat) : lastStop.lat),
    lng: lastPt ? lastPt[1] : (pairedStop ? Number(pairedStop.lng) : lastStop.lng),
    isTerminalArrival: true,
    isSyntheticTerminal: true,
    terminalDestName: destName
  });
  return out;
}

/**
 * Devuelve el segundo programado de paso de `trip` en `st`, respetando exactamente `trip.endSec`
 * cuando `st` es la cabecera de llegada del recorrido.
 */
export function getTripDisplayStopSec(trip, st) {
  if (!trip || !st) return null;
  if (st.isTerminalArrival && Number.isFinite(trip.endSec)) {
    return trip.endSec;
  }
  return getTripStopSec(trip, st.id, st.along);
}



