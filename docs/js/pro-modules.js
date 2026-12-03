// ============================================================================
// Direct · Smart Move Pro Operational Modules Suite (v4.1.0)
// Pure data builders + UI controller for:
//   1. Estado actual (live citywide fleet telemetry board)
//   2. Predicción y patrones (14-day intelligent work plan, francos & comodines)
//   3. Módulo vehículos (global 14-day + live vehicle directory across all lines)
//   4. Módulo personas (global 14-day + live drivers directory across all lines)
//   5. Sábana Horaria quick-launch picker & Smart Move Pro Navigation Drawer
// ============================================================================

import { formatBanderaName as formatBanderaPretty } from './text-format.js';
import {
  analyzeFleetPatterns,
  predictLineWorkPlan,
  getEntityPatternSummary,
  shiftDayKeyIso
} from './pattern-engine.js';

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normSearch(s = '') {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyDesvioStatus(desvioSec, desvioRaw = '') {
  const raw = String(desvioRaw || '').trim();
  const sec = Number(desvioSec);
  if (!raw && (!Number.isFinite(sec) || sec === 0)) return 'unknown';
  if (!Number.isFinite(sec)) return 'unknown';
  if (sec < -120) return 'late';
  if (sec > 90) return 'ahead';
  return 'on-time';
}

export function formatDesvioPillText(desvioSec, desvioRaw = '') {
  const raw = String(desvioRaw || '').trim();
  if (raw) return raw;
  const sec = Number(desvioSec);
  if (!Number.isFinite(sec) || sec === 0) return '00:00';
  const sign = sec > 0 ? '+' : '-';
  const abs = Math.abs(Math.round(sec));
  const mm = Math.floor(abs / 60);
  const ss = abs % 60;
  return `${sign}${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

function formatClockArt(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n - 3 * 3600 * 1000);
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function extractGpsClock(raw = '', fallbackMs = 0) {
  const s = String(raw || '').trim();
  const m = s.match(/(?:^|\s|T)(\d{1,2}):(\d{2})(?::(\d{2}))?(?=$|\s|\.|Z|[+-])/);
  if (m) {
    const hh = m[1].padStart(2, '0');
    return m[3] ? `${hh}:${m[2]}:${m[3]}` : `${hh}:${m[2]}`;
  }
  return formatClockArt(fallbackMs);
}

function compareNumericStr(a, b) {
  return String(a || '').localeCompare(String(b || ''), 'es', { numeric: true });
}

// ----------------------------------------------------------------------------
// 1. PURE BUILDER: Estado actual (Live Citywide Fleet Operations Board)
// ----------------------------------------------------------------------------
export function buildEstadoActualRows({
  liveUnits = [],
  bundleData = null,
  lineas = [],
  getLineColor = () => '#C80000',
  resolveUnitServiceMeta = null,
  nowMs = Date.now()
} = {}) {
  const lineNameByCode = new Map();
  for (const l of Array.isArray(lineas) ? lineas : []) {
    if (l?.codigo) lineNameByCode.set(Number(l.codigo), String(l.descripcion || `L${l.codigo}`));
  }

  const activeCutoff = nowMs - 38 * 60 * 1000;
  const byKey = new Map();

  const ingest = (u, fromLive) => {
    const cod = Number(u?.codigoLinea);
    const coche = String(u?.identificadorCoche || u?.coche || '').trim();
    if (!cod || !coche) return;
    const key = `${cod}:${coche}`;
    const lastSeenAt = Number(u.lastSeenAt || u.updatedAt || (fromLive ? nowMs : 0)) || 0;
    if (!fromLive && lastSeenAt > 0 && lastSeenAt < activeCutoff) return;

    const prev = byKey.get(key);
    if (prev && prev._fromLive && !fromLive) return;
    if (prev && !fromLive && lastSeenAt < prev.lastSeenAt) return;

    const lineName = lineNameByCode.get(cod) || String(u.descripcionLinea || `L${cod}`);
    const desvioRaw = String(u.desvio?.raw || u.desvioRaw || u.lastDesvioRaw || '').trim();
    const desvioSec = Number(u.desvio?.seconds ?? u.desvioSec ?? u.lastDesvioSec) || 0;
    const rawBand = String(u.realBandera || u.descripcionBandera || u.bandera || u.lastBandera || '').trim();
    const bandera = rawBand ? formatBanderaPretty(rawBand) : '';
    const srvMeta =
      u._serviceMeta ||
      (typeof resolveUnitServiceMeta === 'function' ? resolveUnitServiceMeta(u) : null) ||
      null;
    const serviceNumber = Number(srvMeta?.serviceNumber || u.lastServiceNum || u.serviceNumber || 0) || 0;
    const turnoIndex = Number(srvMeta?.turnoIndex || u.lastTurnoIdx || u.turnoIndex || 0) || 0;
    const lapNumber = Number(srvMeta?.lapNumber || u.lastLapNum || 0) || 0;
    const shiftLaps = Number(srvMeta?.shiftLaps || u.lastShiftLaps || 0) || 0;
    const isEnding = Boolean(
      u.endingBadge?.kind === 'ending' ||
        u.serviceFinished ||
        (shiftLaps > 0 && lapNumber > 0 && lapNumber >= shiftLaps)
    );
    const lat = Number.isFinite(Number(u.rawLat ?? u.lat ?? u.lastLat))
      ? Number(u.rawLat ?? u.lat ?? u.lastLat)
      : null;
    const lng = Number.isFinite(Number(u.rawLng ?? u.lng ?? u.lastLng))
      ? Number(u.rawLng ?? u.lng ?? u.lastLng)
      : null;

    const desvioStatus = classifyDesvioStatus(desvioSec, desvioRaw);

    byKey.set(key, {
      key,
      busKey: u.key || '',
      codigoLinea: cod,
      lineName,
      lineColor: getLineColor(lineName),
      coche,
      choferNombre: String(u.choferNombre || u.lastChoferNombre || '').trim(),
      choferLegajo: String(u.choferLegajo || u.lastChoferLegajo || '').trim(),
      esAdaptado: Boolean(u.esAdaptado || u.lastEsAdaptado),
      bandera,
      desvioSec,
      desvioRaw,
      desvioLabel: desvioRaw || (desvioStatus === 'unknown' ? 'Sin desvío' : formatDesvioPillText(desvioSec)),
      desvioStatus,
      serviceNumber,
      turnoIndex,
      lapNumber,
      shiftLaps,
      isEnding,
      ultimaGps: String(u.ultimaFechaHoraGPS || u.ultimaGps || u.lastGps || '').trim(),
      gpsClock: extractGpsClock(u.ultimaFechaHoraGPS || u.ultimaGps || u.lastGps, lastSeenAt),
      lastSeenAt,
      lat,
      lng,
      enLineaAhora: true,
      _fromLive: Boolean(fromLive)
    });
  };

  for (const u of Array.isArray(bundleData?.activeUnits) ? bundleData.activeUnits : []) {
    ingest(u, false);
  }
  for (const u of Array.isArray(liveUnits) ? liveUnits : []) {
    ingest(u, true);
  }

  const rows = Array.from(byKey.values())
    .map(({ _fromLive, ...r }) => r)
    .sort((a, b) => compareNumericStr(a.lineName, b.lineName) || compareNumericStr(a.coche, b.coche));

  const kpi = {
    total: rows.length,
    onTime: rows.filter((r) => r.desvioStatus === 'on-time').length,
    late: rows.filter((r) => r.desvioStatus === 'late').length,
    ahead: rows.filter((r) => r.desvioStatus === 'ahead').length,
    adapted: rows.filter((r) => r.esAdaptado).length,
    ending: rows.filter((r) => r.isEnding).length
  };

  return { rows, kpi };
}

// ----------------------------------------------------------------------------
// 2. PREDICCIÓN & PATRONES 14D HELPERS
// ----------------------------------------------------------------------------
function probLevelClass(pct) {
  const n = Number(pct) || 0;
  if (n >= 72) return 'is-high';
  if (n >= 48) return 'is-med';
  return 'is-low';
}

function francoLevelClass(pct) {
  const n = Number(pct) || 0;
  if (n >= 70) return 'is-franco-high';
  if (n >= 50) return 'is-franco-med';
  return 'is-franco-low';
}

function renderMiniCalendar14d(calendar14d = []) {
  if (!Array.isArray(calendar14d) || calendar14d.length === 0) return '';
  const cells = calendar14d
    .map((c) => {
      const dd = String(c.dayKey || '').slice(8, 10);
      const cls = c.status === 'worked' ? 'is-worked' : c.status === 'off' ? 'is-off' : 'is-nodata';
      const detail =
        c.status === 'worked'
          ? `${c.dowShort} ${dd}: ${c.lineName || 'Trabajó'}${c.coche ? ` #${c.coche}` : ''}`
          : c.status === 'off'
            ? `${c.dowShort} ${dd}: Franco / sin actividad`
            : `${c.dowShort} ${dd}: Sin datos registrados`;
      return `<span class="pred-cal-cell ${cls}" title="${esc(detail)}"><span class="pred-cal-dow">${esc(String(c.dowShort || '').slice(0, 1))}</span><span class="pred-cal-day">${esc(dd)}</span></span>`;
    })
    .join('');
  return `<div class="pred-cal-strip" role="img" aria-label="Calendario de actividad de los últimos 14 días">${cells}</div>`;
}

// ----------------------------------------------------------------------------
// 3. PURE BUILDER: Módulo vehículos (Global 14-Day + Live Vehicle Directory)
// ----------------------------------------------------------------------------
export function buildGlobalVehiclesDirectory({
  bundleData = null,
  liveUnits = [],
  lineas = [],
  getLineColor = () => '#C80000',
  nowMs = Date.now()
} = {}) {
  const lineNameByCode = new Map();
  for (const l of Array.isArray(lineas) ? lineas : []) {
    if (l?.codigo) lineNameByCode.set(Number(l.codigo), String(l.descripcion || `L${l.codigo}`));
  }

  const activeCutoff = nowMs - 38 * 60 * 1000;
  const byCoche = new Map();

  const upsertCar = (rec) => {
    const coche = String(rec.coche || '').trim();
    if (!coche) return;
    const cod = Number(rec.codigoLinea || 0);
    const lineName = rec.lineName || lineNameByCode.get(cod) || (cod ? `L${cod}` : '—');
    const prev = byCoche.get(coche);
    const ts = Number(rec.lastSeenAt) || 0;

    if (!prev) {
      byCoche.set(coche, {
        coche,
        codigoLinea: cod,
        lineName,
        lineColor: getLineColor(lineName),
        linesSeen: new Set(lineName && lineName !== '—' ? [lineName] : []),
        esAdaptado: Boolean(rec.esAdaptado),
        vistoHoy: Boolean(rec.vistoHoy),
        enLineaAhora: Boolean(rec.enLineaAhora),
        choferNombre: String(rec.choferNombre || '').trim(),
        choferLegajo: String(rec.choferLegajo || '').trim(),
        bandera: rec.bandera ? formatBanderaPretty(rec.bandera) : '',
        desvioSec: Number(rec.desvioSec) || 0,
        desvioRaw: String(rec.desvioRaw || '').trim(),
        serviceNumber: Number(rec.serviceNumber) || 0,
        turnoIndex: Number(rec.turnoIndex) || 0,
        ultimaGps: String(rec.ultimaGps || '').trim(),
        lastSeenAt: ts,
        lat: rec.lat ?? null,
        lng: rec.lng ?? null
      });
      return;
    }

    if (lineName && lineName !== '—') prev.linesSeen.add(lineName);
    prev.esAdaptado = Boolean(prev.esAdaptado || rec.esAdaptado);
    prev.vistoHoy = Boolean(prev.vistoHoy || rec.vistoHoy);

    const replacePrimary = Boolean(
      (rec.enLineaAhora && !prev.enLineaAhora) ||
        (Boolean(rec.enLineaAhora) === Boolean(prev.enLineaAhora) && ts >= prev.lastSeenAt)
    );
    if (replacePrimary) {
      prev.codigoLinea = cod || prev.codigoLinea;
      prev.lineName = lineName !== '—' ? lineName : prev.lineName;
      prev.lineColor = getLineColor(prev.lineName);
      prev.enLineaAhora = Boolean(rec.enLineaAhora || prev.enLineaAhora);
      prev.choferNombre = String(rec.choferNombre || '').trim() || prev.choferNombre;
      prev.choferLegajo = String(rec.choferLegajo || '').trim() || prev.choferLegajo;
      prev.bandera = rec.bandera ? formatBanderaPretty(rec.bandera) : prev.bandera;
      if (rec.desvioRaw) {
        prev.desvioRaw = String(rec.desvioRaw).trim();
        prev.desvioSec = Number(rec.desvioSec) || 0;
      }
      if (Number(rec.serviceNumber) > 0) {
        prev.serviceNumber = Number(rec.serviceNumber);
        prev.turnoIndex = Number(rec.turnoIndex) || 0;
      }
      prev.ultimaGps = String(rec.ultimaGps || '').trim() || prev.ultimaGps;
      prev.lastSeenAt = Math.max(ts, prev.lastSeenAt);
      if (rec.lat != null && rec.lng != null) {
        prev.lat = rec.lat;
        prev.lng = rec.lng;
      }
    }
  };

  for (const line of Object.values(bundleData?.lines || {})) {
    const cod = Number(line?.codigoLinea || 0);
    const lineName = lineNameByCode.get(cod) || String(line?.descripcionLinea || `L${cod}`);
    for (const c of Array.isArray(line?.coches) ? line.coches : []) {
      const lastSeenAt = Number(c.lastSeenAt) || 0;
      upsertCar({
        coche: c.coche,
        codigoLinea: cod,
        lineName,
        esAdaptado: c.esAdaptado,
        vistoHoy: c.vistoHoy,
        enLineaAhora: Boolean(c.enLineaAhora && lastSeenAt >= activeCutoff),
        choferNombre: c.lastChoferNombre,
        choferLegajo: c.lastChoferLegajo,
        bandera: c.lastBandera,
        desvioSec: c.lastDesvioSec,
        desvioRaw: c.lastDesvioRaw,
        serviceNumber: c.lastServiceNum,
        turnoIndex: c.lastTurnoIdx,
        ultimaGps: c.lastGps,
        lastSeenAt,
        lat: c.lastLat,
        lng: c.lastLng
      });
    }
  }

  for (const u of Array.isArray(liveUnits) ? liveUnits : []) {
    upsertCar({
      coche: u.identificadorCoche || u.coche,
      codigoLinea: u.codigoLinea,
      lineName: u.descripcionLinea,
      esAdaptado: u.esAdaptado,
      vistoHoy: true,
      enLineaAhora: true,
      choferNombre: u.choferNombre,
      choferLegajo: u.choferLegajo,
      bandera: u.realBandera || u.descripcionBandera || u.bandera,
      desvioSec: u.desvio?.seconds ?? u.desvioSec,
      desvioRaw: u.desvio?.raw || u.desvioRaw,
      serviceNumber: u._serviceMeta?.serviceNumber || u.lastServiceNum,
      turnoIndex: u._serviceMeta?.turnoIndex || u.lastTurnoIdx,
      ultimaGps: u.ultimaFechaHoraGPS || u.ultimaGps,
      lastSeenAt: Number(u.lastSeenAt) || nowMs,
      lat: u.rawLat ?? u.lat,
      lng: u.rawLng ?? u.lng
    });
  }

  const rows = Array.from(byCoche.values())
    .map((v) => ({
      ...v,
      otherLines: Array.from(v.linesSeen).filter((ln) => ln !== v.lineName),
      desvioStatus: classifyDesvioStatus(v.desvioSec, v.desvioRaw),
      gpsClock: extractGpsClock(v.ultimaGps, v.lastSeenAt)
    }))
    .sort((a, b) => {
      if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
      if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
      return compareNumericStr(a.coche, b.coche);
    });

  const kpi = {
    total: rows.length,
    online: rows.filter((r) => r.enLineaAhora).length,
    seenToday: rows.filter((r) => r.vistoHoy).length,
    adapted: rows.filter((r) => r.esAdaptado).length
  };

  return { rows, kpi };
}

// ----------------------------------------------------------------------------
// 4. PURE BUILDER: Módulo personas (Global 14-Day + Live Drivers Directory)
//    Strictly preserves driver names in ALL CAPS without commas!
// ----------------------------------------------------------------------------
export function buildGlobalDriversDirectory({
  bundleData = null,
  liveUnits = [],
  lineas = [],
  getLineColor = () => '#C80000',
  nowMs = Date.now()
} = {}) {
  const lineNameByCode = new Map();
  for (const l of Array.isArray(lineas) ? lineas : []) {
    if (l?.codigo) lineNameByCode.set(Number(l.codigo), String(l.descripcion || `L${l.codigo}`));
  }

  const activeCutoff = nowMs - 38 * 60 * 1000;
  const byDriver = new Map();
  const nameToKey = new Map();

  const resolveKey = (legajo, nombre) => {
    const cleanLeg = String(legajo || '').trim().toUpperCase();
    const cleanName = String(nombre || '').trim();
    const normName = normSearch(cleanName).toUpperCase();
    if (cleanLeg && cleanLeg !== '0' && cleanLeg !== '-') {
      const k = `leg:${cleanLeg}`;
      if (byDriver.has(k)) return k;
      if (normName && nameToKey.has(normName)) return nameToKey.get(normName);
      return k;
    }
    if (normName) {
      if (nameToKey.has(normName)) return nameToKey.get(normName);
      return `name:${normName}`;
    }
    return '';
  };

  const upsertDriver = (rec) => {
    const nombre = String(rec.choferNombre || '').trim();
    const legajo = String(rec.choferLegajo || '').trim();
    if (!nombre && !legajo) return;
    const key = resolveKey(legajo, nombre);
    if (!key) return;
    const normName = normSearch(nombre).toUpperCase();
    if (normName) nameToKey.set(normName, key);

    const cod = Number(rec.codigoLinea || 0);
    const lineName = rec.lineName || lineNameByCode.get(cod) || (cod ? `L${cod}` : '—');
    const coche = String(rec.coche || '').trim();
    const ts = Number(rec.lastSeenAt) || 0;
    const prev = byDriver.get(key);

    if (!prev) {
      byDriver.set(key, {
        driverKey: key,
        choferNombre: nombre,
        choferLegajo: legajo,
        codigoLinea: cod,
        lineName,
        lineColor: getLineColor(lineName),
        coche,
        esAdaptado: Boolean(rec.esAdaptado),
        linesSeen: new Set(lineName && lineName !== '—' ? [lineName] : []),
        carsSeen: new Set(coche ? [coche] : []),
        vistoHoy: Boolean(rec.vistoHoy),
        enLineaAhora: Boolean(rec.enLineaAhora),
        bandera: rec.bandera ? formatBanderaPretty(rec.bandera) : '',
        desvioSec: Number(rec.desvioSec) || 0,
        desvioRaw: String(rec.desvioRaw || '').trim(),
        serviceNumber: Number(rec.serviceNumber) || 0,
        turnoIndex: Number(rec.turnoIndex) || 0,
        ultimaGps: String(rec.ultimaGps || '').trim(),
        lastSeenAt: ts,
        lat: rec.lat ?? null,
        lng: rec.lng ?? null
      });
      return;
    }

    if (lineName && lineName !== '—') prev.linesSeen.add(lineName);
    if (coche) prev.carsSeen.add(coche);
    prev.vistoHoy = Boolean(prev.vistoHoy || rec.vistoHoy);
    if (legajo && !prev.choferLegajo) prev.choferLegajo = legajo;
    if (nombre && (!prev.choferNombre || nombre.length > prev.choferNombre.length)) {
      prev.choferNombre = nombre;
    }

    const replacePrimary = Boolean(
      (rec.enLineaAhora && !prev.enLineaAhora) ||
        (Boolean(rec.enLineaAhora) === Boolean(prev.enLineaAhora) && ts >= prev.lastSeenAt)
    );
    if (replacePrimary) {
      prev.codigoLinea = cod || prev.codigoLinea;
      prev.lineName = lineName !== '—' ? lineName : prev.lineName;
      prev.lineColor = getLineColor(prev.lineName);
      prev.coche = coche || prev.coche;
      prev.esAdaptado = Boolean(rec.esAdaptado);
      prev.enLineaAhora = Boolean(rec.enLineaAhora || prev.enLineaAhora);
      prev.bandera = rec.bandera ? formatBanderaPretty(rec.bandera) : prev.bandera;
      if (rec.desvioRaw) {
        prev.desvioRaw = String(rec.desvioRaw).trim();
        prev.desvioSec = Number(rec.desvioSec) || 0;
      }
      if (Number(rec.serviceNumber) > 0) {
        prev.serviceNumber = Number(rec.serviceNumber);
        prev.turnoIndex = Number(rec.turnoIndex) || 0;
      }
      prev.ultimaGps = String(rec.ultimaGps || '').trim() || prev.ultimaGps;
      prev.lastSeenAt = Math.max(ts, prev.lastSeenAt);
      if (rec.lat != null && rec.lng != null) {
        prev.lat = rec.lat;
        prev.lng = rec.lng;
      }
    }
  };

  for (const line of Object.values(bundleData?.lines || {})) {
    const cod = Number(line?.codigoLinea || 0);
    const lineName = lineNameByCode.get(cod) || String(line?.descripcionLinea || `L${cod}`);
    for (const d of Array.isArray(line?.choferes) ? line.choferes : []) {
      const lastSeenAt = Number(d.lastSeenAt) || 0;
      upsertDriver({
        choferNombre: d.choferNombre,
        choferLegajo: d.choferLegajo,
        codigoLinea: cod,
        lineName,
        coche: d.lastCoche,
        esAdaptado: d.lastEsAdaptado,
        vistoHoy: d.vistoHoy,
        enLineaAhora: Boolean(d.enLineaAhora && lastSeenAt >= activeCutoff),
        bandera: d.lastBandera,
        desvioSec: d.lastDesvioSec,
        desvioRaw: d.lastDesvioRaw,
        serviceNumber: d.lastServiceNum,
        turnoIndex: d.lastTurnoIdx,
        ultimaGps: d.lastGps,
        lastSeenAt,
        lat: d.lastLat,
        lng: d.lastLng
      });
    }
  }

  for (const u of Array.isArray(liveUnits) ? liveUnits : []) {
    if (!u.choferNombre && !u.choferLegajo) continue;
    upsertDriver({
      choferNombre: u.choferNombre,
      choferLegajo: u.choferLegajo,
      codigoLinea: u.codigoLinea,
      lineName: u.descripcionLinea,
      coche: u.identificadorCoche || u.coche,
      esAdaptado: u.esAdaptado,
      vistoHoy: true,
      enLineaAhora: true,
      bandera: u.realBandera || u.descripcionBandera || u.bandera,
      desvioSec: u.desvio?.seconds ?? u.desvioSec,
      desvioRaw: u.desvio?.raw || u.desvioRaw,
      serviceNumber: u._serviceMeta?.serviceNumber || u.lastServiceNum,
      turnoIndex: u._serviceMeta?.turnoIndex || u.lastTurnoIdx,
      ultimaGps: u.ultimaFechaHoraGPS || u.ultimaGps,
      lastSeenAt: Number(u.lastSeenAt) || nowMs,
      lat: u.rawLat ?? u.lat,
      lng: u.rawLng ?? u.lng
    });
  }

  const rows = Array.from(byDriver.values())
    .map((d) => ({
      ...d,
      otherLines: Array.from(d.linesSeen).filter((ln) => ln !== d.lineName),
      otherCars: Array.from(d.carsSeen).filter((c) => c !== d.coche),
      desvioStatus: classifyDesvioStatus(d.desvioSec, d.desvioRaw),
      gpsClock: extractGpsClock(d.ultimaGps, d.lastSeenAt)
    }))
    .sort((a, b) => {
      if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
      if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
      return String(a.choferNombre || '').localeCompare(String(b.choferNombre || ''), 'es');
    });

  const kpi = {
    total: rows.length,
    online: rows.filter((r) => r.enLineaAhora).length,
    seenToday: rows.filter((r) => r.vistoHoy).length
  };

  return { rows, kpi };
}

// ----------------------------------------------------------------------------
// 5. UI CONTROLLER: Navigation Drawer, Map FAB & Full-Screen Pro Modules
// ----------------------------------------------------------------------------
export function createProModulesController(deps) {
  const drawerEl = document.getElementById('nav-drawer');
  const drawerBackdrop = document.getElementById('nav-drawer-backdrop');
  const btnOpenDrawer = document.getElementById('btn-open-drawer');
  const btnMapFab = document.getElementById('btn-map-fab');
  const topTitleEl = document.getElementById('top-bar-title');
  const topSearchToggle = document.getElementById('btn-top-search-toggle');
  const topFleetQuick = document.getElementById('btn-top-fleet-quick');
  const searchCapsule = document.getElementById('top-search-capsule');
  const globalSearchInput = document.getElementById('global-search-input');

  const drawerLiveBadge = document.getElementById('drawer-live-badge');
  const drawerFavBadge = document.getElementById('drawer-fav-badge');
  const drawerVersionLabel = document.getElementById('drawer-version-label');
  const drawerBtnAllBuses = document.getElementById('drawer-btn-all-buses');
  const drawerFleetState = document.getElementById('drawer-fleet-state');
  const drawerSoundState = document.getElementById('drawer-sound-state');
  const drawerBtnNightMap = document.getElementById('drawer-btn-night-map');
  const drawerNightState = document.getElementById('drawer-night-state');
  const drawerThemeBtn = document.getElementById('btn-theme-toggle');
  const drawerChangelogBtn = document.getElementById('btn-changelog');

  const overlay = document.getElementById('pro-module-overlay');
  const moduleBody = document.getElementById('pro-module-body');
  const moduleSub = document.getElementById('pro-module-sub');
  const moduleTitle = document.getElementById('pro-module-title');
  const btnModuleRefresh = document.getElementById('btn-pro-module-refresh');
  const btnModuleClose = document.getElementById('btn-pro-module-close');

  const modState = {
    drawerOpen: false,
    activeNav: 'mapa', // 'mapa' | 'estado' | 'prediccion' | 'sabana' | 'vehiculos' | 'personas' | 'eventos'
    activeModule: null, // null | 'estado' | 'prediccion' | 'vehiculos' | 'personas' | 'sabana'
    tabTitle: 'Direct',
    loading: false,
    refreshTimerId: null,
    bundleData: null,
    bundleSavedAt: 0,
    bundleIsFallback: false,
    bundleIsOffline: false,
    liveUnits: [],
    // Memoized 14-day pattern analysis cache
    patternsCacheKey: '',
    patternsCache: null,
    // Estado actual filters
    estadoQuery: '',
    estadoLine: 'ALL',
    estadoStatus: 'all',
    // Predicción y patrones filters
    predSubTab: 'plan', // 'plan' | 'francos' | 'comodines'
    predHorizon: 'today-rest', // 'today-rest' | 'tomorrow'
    predCodLinea: 0,
    predModel: null,
    predLineData: null,
    predFrancoDay: 'tomorrow', // 'today' | 'tomorrow'
    predFrancoLine: 'ALL',
    predFrancoShift: 'ALL',
    predFrancoQuery: '',
    predFrancoOnlyLikely: true,
    predComodinKind: 'choferes', // 'choferes' | 'coches'
    predComodinQuery: '',
    // Vehículos filters
    vehQuery: '',
    vehLine: 'ALL',
    vehStatus: 'all',
    vehSort: 'online',
    // Personas filters
    perQuery: '',
    perLine: 'ALL',
    perStatus: 'all',
    perSort: 'online',
    // Sábana picker filter
    sabanaQuery: '',
    // Cached click targets for rows
    clickItems: []
  };

  const MODULE_TITLES = {
    mapa: 'Direct',
    estado: 'Estado actual',
    prediccion: 'Predicción y patrones',
    sabana: 'Sábana Horaria',
    vehiculos: 'Vehículos',
    personas: 'Personas',
    eventos: 'Eventos globales'
  };

  function setDrawerOpen(open) {
    modState.drawerOpen = Boolean(open);
    if (!drawerEl || !drawerBackdrop) return;
    drawerEl.classList.toggle('is-open', modState.drawerOpen);
    drawerEl.setAttribute('aria-hidden', String(!modState.drawerOpen));
    drawerBackdrop.classList.toggle('hidden', !modState.drawerOpen);
    btnOpenDrawer?.setAttribute('aria-expanded', String(modState.drawerOpen));
    if (modState.drawerOpen) {
      updateDrawerBadges();
      deps.haptic?.('light');
    }
  }

  function updateDrawerBadges() {
    const liveCount = deps.getLiveFleetCount?.() || modState.liveUnits.length || 0;
    if (drawerLiveBadge) {
      drawerLiveBadge.textContent = liveCount > 0 ? `${liveCount} en línea` : 'Corrientes en vivo';
    }
    const favCount = deps.getFavoritesCount?.() || 0;
    if (drawerFavBadge) {
      drawerFavBadge.textContent = String(favCount);
      drawerFavBadge.classList.toggle('hidden', favCount === 0);
    }
    if (drawerVersionLabel && deps.appVersion) {
      drawerVersionLabel.textContent = `v${deps.appVersion}`;
    }
    const fleetOn = Boolean(deps.isAllFleetMode?.());
    if (drawerBtnAllBuses) {
      drawerBtnAllBuses.setAttribute('aria-pressed', String(fleetOn));
      drawerBtnAllBuses.classList.toggle('is-toggle-active', fleetOn);
    }
    if (drawerFleetState) {
      drawerFleetState.textContent = fleetOn ? (liveCount > 0 ? `SÍ (${liveCount})` : 'SÍ') : 'NO';
      drawerFleetState.classList.toggle('is-on', fleetOn);
    }
    const soundOn = deps.isSoundEnabled ? Boolean(deps.isSoundEnabled()) : true;
    if (drawerSoundState) {
      drawerSoundState.textContent = soundOn ? 'SÍ' : 'NO';
      drawerSoundState.classList.toggle('is-on', soundOn);
    }
    const nightOn = Boolean(deps.isNightMapEnabled?.());
    if (drawerBtnNightMap) {
      drawerBtnNightMap.setAttribute('aria-pressed', String(nightOn));
      drawerBtnNightMap.classList.toggle('is-toggle-active', nightOn);
    }
    if (drawerNightState) {
      drawerNightState.textContent = nightOn ? 'SÍ' : 'NO';
      drawerNightState.classList.toggle('is-on', nightOn);
    }
    drawerEl?.querySelectorAll('[data-drawer-nav]').forEach((btn) => {
      const active = btn.dataset.drawerNav === modState.activeNav;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-current', active ? 'page' : 'false');
    });
  }

  function updateTopBarTitle() {
    if (!topTitleEl) return;
    if (modState.activeModule) {
      topTitleEl.textContent = MODULE_TITLES[modState.activeModule] || 'Direct';
    } else {
      topTitleEl.textContent = modState.tabTitle || 'Direct';
    }
  }

  function setTabTitle(title = 'Direct') {
    modState.tabTitle = String(title || 'Direct');
    if (!modState.activeModule) updateTopBarTitle();
  }

  function toggleSearchCapsule(forceOpen = null) {
    if (!searchCapsule) return;
    const isHidden = searchCapsule.classList.contains('hidden');
    const nextOpen = forceOpen === null ? isHidden : Boolean(forceOpen);
    searchCapsule.classList.toggle('hidden', !nextOpen);
    topSearchToggle?.setAttribute('aria-expanded', String(nextOpen));
    if (nextOpen && globalSearchInput) {
      requestAnimationFrame(() => globalSearchInput.focus());
    }
  }

  function stopAutoRefresh() {
    if (modState.refreshTimerId) {
      clearInterval(modState.refreshTimerId);
      modState.refreshTimerId = null;
    }
  }

  function closeProModule({ focusMap = false, fromEvents = false } = {}) {
    stopAutoRefresh();
    const wasEventos = modState.activeModule === 'eventos';
    modState.activeModule = null;
    modState.activeNav = 'mapa';
    overlay?.classList.add('hidden');
    if (!fromEvents && wasEventos) {
      deps.closeEvents?.({ fromProModules: true });
    }
    document.body.classList.remove('pro-module-open');
    updateTopBarTitle();
    updateDrawerBadges();
    if (focusMap) {
      deps.onShowMap?.();
    }
  }

  async function refreshSharedData({ force = false } = {}) {
    const [bundleRes, activeRes] = await Promise.all([
      deps.api.getOfflineBundleCached({ maxAgeMs: force ? 0 : 20000, force }).catch(() => null),
      !deps.isOffline?.()
        ? deps.api.flotaActiva({ live: true }).catch(() => null)
        : Promise.resolve(null)
    ]);
    if (bundleRes?.data) {
      modState.bundleData = bundleRes.data;
      modState.bundleSavedAt = Number(bundleRes.savedAt) || Date.now();
      modState.bundleIsOffline = Boolean(bundleRes.isOfflineCache);
      modState.bundleIsFallback = Boolean(bundleRes.isServerFallback && !bundleRes.isOfflineCache);
    }
    const fromState = deps.getAllFleetBuses?.() || [];
    const fromApi = Array.isArray(activeRes?.data?.units) ? activeRes.data.units : [];
    // Merge state.allFleetBuses + freshly fetched /api/flota-activa
    const byKey = new Map();
    for (const u of fromApi) {
      const k = `${u.codigoLinea}:${u.coche || u.identificadorCoche}`;
      byKey.set(k, u);
    }
    for (const u of fromState) {
      const k = `${u.codigoLinea}:${u.identificadorCoche || u.coche}`;
      byKey.set(k, u);
    }
    modState.liveUnits = Array.from(byKey.values());
    modState.patternsCacheKey = '';
    modState.patternsCache = null;
    updateDrawerBadges();
  }

  function getCachedPatterns() {
    const todayKey = deps.getArgentinaDayKey();
    const nowSec = deps.getArgentinaSecOfDay();
    const schedSig = typeof deps.getScheduleAssetsSig === 'function' ? deps.getScheduleAssetsSig() : 0;
    const key = `${todayKey}|${modState.bundleSavedAt}|${modState.liveUnits.length}|${schedSig}|${Math.floor(Date.now() / 60000)}`;
    if (modState.patternsCache && modState.patternsCacheKey === key) {
      return modState.patternsCache;
    }
    const resolveUnitServiceForDay =
      typeof deps.buildPatternServiceResolver === 'function'
        ? deps.buildPatternServiceResolver({ liveUnits: modState.liveUnits, todayKey, nowSec })
        : null;
    const patterns = analyzeFleetPatterns({
      bundleData: modState.bundleData,
      liveUnits: modState.liveUnits,
      lineas: deps.getLineas?.() || [],
      todayKey,
      nowSec,
      nowMs: Date.now(),
      resolveUnitServiceForDay
    });
    modState.patternsCacheKey = key;
    modState.patternsCache = patterns;
    return patterns;
  }

  async function loadPrediccionData({ forceLine = false } = {}) {
    const lineas = deps.getLineas?.() || [];
    if (!modState.predCodLinea && lineas.length > 0) {
      const activeCod = deps.getActiveLineCode?.();
      modState.predCodLinea = activeCod || Number(lineas[0].codigo) || 351;
    }
    const cod = Number(modState.predCodLinea);
    if (!cod) return;

    const todayKey = deps.getArgentinaDayKey();
    const isTomorrow = modState.predHorizon === 'tomorrow';
    const targetDayKey = isTomorrow ? shiftDayKeyIso(todayKey, 1) : todayKey;
    const targetTipo = deps.getTipoDiaForDayKey(targetDayKey);

    // Preload local static schedule assets (recorridos + horarios) for selected line so
    // analyzeFleetPatterns resolves Dabrio & fleet services accurately across all 14 days (zero Worker cost!)
    if (typeof deps.ensureScheduleAssetsLoaded === 'function') {
      await deps.ensureScheduleAssetsLoaded([cod]).catch(() => {});
    }

    const [schedSummary, lineRes] = await Promise.all([
      deps.computeLineScheduledFleetSummary(cod, targetTipo, targetDayKey),
      forceLine || !modState.predLineData || Number(modState.predLineData.codigoLinea) !== cod
        ? deps.api.flotaLinea(cod, '', { live: true }).catch(() => null)
        : Promise.resolve(null)
    ]);

    modState.predModel = schedSummary?._model || null;
    if (modState.predModel) modState.predModel.codLinea = cod;
    if (lineRes?.data) {
      modState.predLineData = lineRes.data;
      modState.bundleIsOffline = Boolean(lineRes.isOfflineCache);
      modState.bundleIsFallback = Boolean(lineRes.isServerFallback && !lineRes.isOfflineCache);
      modState.bundleSavedAt = Number(lineRes.savedAt) || Date.now();
    } else if (modState.bundleData?.lines?.[String(cod)]) {
      const bl = modState.bundleData.lines[String(cod)];
      modState.predLineData = {
        codigoLinea: cod,
        descripcionLinea: bl.descripcionLinea || '',
        todayTrips: bl.dayTripsByDay?.[todayKey] || [],
        dayObs: bl.dayObsByDay?.[todayKey] || [],
        coches: bl.coches || [],
        choferes: bl.choferes || []
      };
    }
    // Invalidate patterns cache so freshly loaded schedule assets & live line data take effect immediately
    modState.patternsCacheKey = '';
    modState.patternsCache = null;
  }

  function renderStatusSubtitle(prefix) {
    if (!moduleSub) return;
    const isRealOffline = Boolean(deps.isOffline?.() || modState.bundleIsOffline);
    const isFallback = Boolean(!isRealOffline && modState.bundleIsFallback);
    const clock = formatClockArt(modState.bundleSavedAt || Date.now()).slice(0, 5);
    if (isRealOffline) {
      moduleSub.textContent = `${prefix} · Sin conexión${clock ? ` · ${clock}` : ''}`;
    } else if (isFallback) {
      moduleSub.textContent = `${prefix} · En vivo + respaldo local${clock ? ` · ${clock}` : ''}`;
    } else {
      moduleSub.textContent = `${prefix} · En vivo${clock ? ` · ${clock}` : ''}`;
    }
  }

  function renderActiveModule() {
    if (!overlay || !moduleBody || !modState.activeModule) return;
    if (moduleTitle) moduleTitle.textContent = MODULE_TITLES[modState.activeModule] || 'Direct';
    btnModuleRefresh?.classList.toggle('hidden', modState.activeModule === 'sabana');
    updateTopBarTitle();

    if (modState.loading) {
      moduleBody.innerHTML = `<div class="pro-loading-stack"><div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div></div>`;
      return;
    }

    if (modState.activeModule === 'estado') renderEstadoActual();
    else if (modState.activeModule === 'prediccion') renderPrediccionPatrones();
    else if (modState.activeModule === 'vehiculos') renderModuloVehiculos();
    else if (modState.activeModule === 'personas') renderModuloPersonas();
    else if (modState.activeModule === 'sabana') renderSabanaPicker();
  }

  function renderLineOptions(selectedValue) {
    const lineas = deps.getLineas?.() || [];
    const opts = [`<option value="ALL"${selectedValue === 'ALL' ? ' selected' : ''}>Todas las líneas (${lineas.length})</option>`];
    for (const l of lineas) {
      const val = String(l.codigo);
      opts.push(`<option value="${esc(val)}"${String(selectedValue) === val ? ' selected' : ''}>Línea ${esc(l.descripcion)}</option>`);
    }
    return opts.join('');
  }

  function renderEstadoActual() {
    const { rows, kpi } = buildEstadoActualRows({
      liveUnits: modState.liveUnits,
      bundleData: modState.bundleData,
      lineas: deps.getLineas?.() || [],
      getLineColor: deps.getLineColor,
      resolveUnitServiceMeta: deps.resolveUnitServiceMeta
    });

    renderStatusSubtitle(`${kpi.total} en línea`);

    const normQ = normSearch(modState.estadoQuery);
    const filtered = rows.filter((r) => {
      if (modState.estadoLine !== 'ALL' && String(r.codigoLinea) !== String(modState.estadoLine)) return false;
      if (modState.estadoStatus === 'on-time' && r.desvioStatus !== 'on-time') return false;
      if (modState.estadoStatus === 'late' && r.desvioStatus !== 'late') return false;
      if (modState.estadoStatus === 'ahead' && r.desvioStatus !== 'ahead') return false;
      if (modState.estadoStatus === 'adapted' && !r.esAdaptado) return false;
      if (modState.estadoStatus === 'ending' && !r.isEnding) return false;
      if (!normQ) return true;
      const hay = normSearch(`${r.lineName} ${r.coche} ${r.choferNombre} ${r.choferLegajo} ${r.bandera} srv ${r.serviceNumber}`);
      return hay.includes(normQ);
    });

    const targets = [];
    const listHtml =
      filtered.length === 0
        ? `<div class="pro-empty-state">No hay vehículos activos que coincidan con los filtros seleccionados.</div>`
        : filtered
            .map((r) => {
              const idx = targets.length;
              targets.push({ kind: 'live-bus', row: r });
              const srvPill = r.serviceNumber
                ? `<span class="pro-meta-chip">Srv ${r.serviceNumber}${r.turnoIndex ? ` · T${r.turnoIndex}` : ''}${r.lapNumber ? ` · V${r.lapNumber}` : ''}</span>`
                : '';
              const endPill = r.isEnding ? `<span class="pro-meta-chip is-warn">Últ. vuelta</span>` : '';
              return `
                <button type="button" class="pro-row-card" data-pro-click="${idx}">
                  <div class="pro-row-left">
                    <div class="pro-row-top">
                      <span class="fleet-roster-line-pill" style="background:${esc(r.lineColor)}">${esc(r.lineName)}</span>
                      <span class="pro-car-num">#${esc(r.coche)}</span>
                      ${r.esAdaptado ? '<span class="adapted-icon-badge" title="Adaptado">♿</span>' : ''}
                      ${srvPill}
                      ${endPill}
                    </div>
                    <div class="pro-row-bandera">${esc(r.bandera || `Línea ${r.lineName}`)}</div>
                    <div class="pro-row-driver">${esc(r.choferNombre || 'Chofer sin identificar')}${r.choferLegajo ? ` <span class="pro-leg-tag">Leg. ${esc(r.choferLegajo)}</span>` : ''}</div>
                  </div>
                  <div class="pro-row-right">
                    <span class="pro-desvio-badge is-${esc(r.desvioStatus)}">${esc(r.desvioLabel)}</span>
                    <span class="pro-gps-clock"><span class="pro-live-dot"></span>${esc(r.gpsClock || 'En línea')}</span>
                  </div>
                </button>
              `;
            })
            .join('');

    modState.clickItems = targets;

    moduleBody.innerHTML = `
      <div class="pro-kpi-strip">
        <div class="pro-kpi-card is-crimson"><strong>${kpi.total}</strong><span>En línea</span></div>
        <div class="pro-kpi-card is-ok"><strong>${kpi.onTime}</strong><span>En horario</span></div>
        <div class="pro-kpi-card is-late"><strong>${kpi.late}</strong><span>Atrasados</span></div>
        <div class="pro-kpi-card is-ahead"><strong>${kpi.ahead}</strong><span>Adelantados</span></div>
      </div>
      <div class="pro-toolbar">
        <div class="pro-toolbar-row">
          <input type="search" id="pro-estado-search" class="pro-input" placeholder="Buscar línea, #coche, chofer o bandera..." value="${esc(modState.estadoQuery)}" />
          <select id="pro-estado-line" class="pro-select" aria-label="Filtrar por línea">${renderLineOptions(modState.estadoLine)}</select>
        </div>
        <div class="pro-chip-row" role="group" aria-label="Filtrar estado">
          ${[
            ['all', `Todos (${kpi.total})`],
            ['on-time', `En horario (${kpi.onTime})`],
            ['late', `Atrasados (${kpi.late})`],
            ['ahead', `Adelantados (${kpi.ahead})`],
            ['adapted', `♿ Adaptados (${kpi.adapted})`],
            ['ending', `Últ. vuelta (${kpi.ending})`]
          ]
            .map(
              ([k, lbl]) =>
                `<button type="button" class="pro-filter-chip ${modState.estadoStatus === k ? 'active' : ''}" data-estado-status="${k}">${lbl}</button>`
            )
            .join('')}
        </div>
      </div>
      <div class="pro-list-wrap">${listHtml}</div>
    `;

    moduleBody.querySelector('#pro-estado-search')?.addEventListener('input', (e) => {
      modState.estadoQuery = e.target.value;
      renderEstadoActual();
      const inp = moduleBody.querySelector('#pro-estado-search');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });
    moduleBody.querySelector('#pro-estado-line')?.addEventListener('change', (e) => {
      modState.estadoLine = e.target.value;
      renderEstadoActual();
    });
    moduleBody.querySelectorAll('[data-estado-status]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.estadoStatus = b.dataset.estadoStatus;
        renderEstadoActual();
      });
    });
  }

  function buildTodayAssignMapForLine(codLinea, model) {
    if (!model || typeof deps.buildFlotaDayAssignments !== 'function') return new Map();
    const todayKey = deps.getArgentinaDayKey();
    const nowSec = deps.getArgentinaSecOfDay();
    const ld = modState.predLineData || {};
    const mergedCoches = Array.isArray(ld.coches) ? [...ld.coches] : [];
    const byNum = new Map(mergedCoches.map((c) => [String(c.coche), c]));
    const normDrv = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');
    const drvMap = new Map();
    for (const d of Array.isArray(ld.choferes) ? ld.choferes : []) {
      const k = d.choferLegajo
        ? `leg:${String(d.choferLegajo).trim().toUpperCase()}`
        : `name:${normDrv(d.choferNombre)}`;
      drvMap.set(k, { ...d });
    }

    for (const u of modState.liveUnits || []) {
      if (Number(u.codigoLinea) !== Number(codLinea)) continue;
      const num = String(u.identificadorCoche || u.coche || '').trim();
      if (!num) continue;
      const prev = byNum.get(num);
      const liveBand = String(u.realBandera || u.descripcionBandera || u.bandera || prev?.lastBandera || '').trim();
      const liveGps = String(u.ultimaFechaHoraGPS || u.ultimaGps || u.lastGps || prev?.lastGps || '').trim();
      const liveLat = Number.isFinite(Number(u.rawLat ?? u.lat)) ? Number(u.rawLat ?? u.lat) : prev?.lastLat ?? null;
      const liveLng = Number.isFinite(Number(u.rawLng ?? u.lng)) ? Number(u.rawLng ?? u.lng) : prev?.lastLng ?? null;
      const liveDesvRaw = String(u.desvio?.raw || u.desvioRaw || prev?.lastDesvioRaw || '').trim();
      const liveDesvSec = Number(u.desvio?.seconds ?? u.desvioSec ?? prev?.lastDesvioSec) || 0;
      const liveTs = Math.max(Number(u.lastSeenAt) || 0, Number(prev?.lastSeenAt) || 0, Date.now());
      const liveNom = String(u.choferNombre || prev?.lastChoferNombre || '').trim();
      const liveLeg = String(u.choferLegajo || prev?.lastChoferLegajo || '').trim();

      byNum.set(num, {
        ...(prev || {}),
        coche: num,
        esAdaptado: Boolean(u.esAdaptado || prev?.esAdaptado),
        vistoHoy: true,
        enLineaAhora: true,
        lastChoferNombre: liveNom,
        lastChoferLegajo: liveLeg,
        lastBandera: liveBand,
        lastGps: liveGps,
        lastLat: liveLat,
        lastLng: liveLng,
        lastDesvioRaw: liveDesvRaw,
        lastDesvioSec: liveDesvSec,
        gpsTrail: u.gpsTrail || prev?.gpsTrail,
        // Clear any stale roster service/trip metadata on live cars so Hungarian matching is 100% authoritative!
        lastTripKey: '',
        lastServiceNum: 0,
        lastTurnoIdx: 0,
        lastTurnoStart: '',
        lastTurnoEnd: '',
        lastSeenAt: liveTs,
        lastDayKey: todayKey
      });

      if (liveLeg || liveNom) {
        const dKey = liveLeg ? `leg:${liveLeg.toUpperCase()}` : `name:${normDrv(liveNom)}`;
        const prevDrv = drvMap.get(dKey) || null;
        drvMap.set(dKey, {
          ...(prevDrv || {}),
          driverKey: prevDrv?.driverKey || dKey,
          choferNombre: liveNom || prevDrv?.choferNombre || '',
          choferLegajo: liveLeg || prevDrv?.choferLegajo || '',
          lastCoche: num,
          lastEsAdaptado: Boolean(u.esAdaptado || prevDrv?.lastEsAdaptado),
          vistoHoy: true,
          enLineaAhora: true,
          lastBandera: liveBand,
          lastGps: liveGps,
          lastLat: liveLat,
          lastLng: liveLng,
          lastDesvioRaw: liveDesvRaw,
          lastDesvioSec: liveDesvSec,
          lastTripKey: '',
          lastServiceNum: 0,
          lastTurnoIdx: 0,
          lastTurnoStart: '',
          lastTurnoEnd: '',
          lastSeenAt: liveTs,
          lastDayKey: todayKey
        });
      }
    }
    const cochesList = Array.from(byNum.values());
    const choferesList = Array.from(drvMap.values());
    const sanitized =
      typeof deps.sanitizeLiveFleetAgainstSchedule === 'function'
        ? deps.sanitizeLiveFleetAgainstSchedule(cochesList, choferesList, model, nowSec)
        : { coches: cochesList, choferes: choferesList, liveMatchByCoche: new Map() };
    const built = deps.buildFlotaDayAssignments({
      model,
      schedSummary: model.fleetSummary,
      trips: Array.isArray(ld.todayTrips) ? ld.todayTrips : [],
      dayObs: Array.isArray(ld.dayObs) ? ld.dayObs : [],
      allCoches: sanitized.coches,
      allChoferes: sanitized.choferes,
      dayKey: todayKey,
      isToday: true,
      nowSec,
      liveMatchByCoche: sanitized.liveMatchByCoche || new Map()
    });
    return built?.blockAssignMap instanceof Map ? built.blockAssignMap : new Map();
  }

  function renderPrediccionPatrones() {
    const patterns = getCachedPatterns();
    const lineas = deps.getLineas?.() || [];
    const todayKey = deps.getArgentinaDayKey();
    const tomorrowKey = shiftDayKeyIso(todayKey, 1);
    const mat = patterns.dataMaturity;

    renderStatusSubtitle(`${mat.observedDays}/14 días · ${patterns.driversList.length} chof. · ${patterns.carsList.length} coches`);

    const maturityBannerHtml = `
      <div class="pred-maturity-bar is-${esc(mat.level)}">
        <span class="pred-maturity-dot" aria-hidden="true"></span>
        <span class="pred-maturity-text">${esc(mat.label)}</span>
        <span class="pred-maturity-counts">${patterns.driverComodines.length + patterns.carComodines.length} comodines</span>
      </div>
    `;

    const subTabsHtml = `
      <div class="pred-subtabs" role="tablist" aria-label="Secciones de predicción y patrones">
        <button type="button" class="pred-subtab-btn ${modState.predSubTab === 'plan' ? 'active' : ''}" data-pred-tab="plan" role="tab" aria-selected="${modState.predSubTab === 'plan'}">Plan de trabajo</button>
        <button type="button" class="pred-subtab-btn ${modState.predSubTab === 'francos' ? 'active' : ''}" data-pred-tab="francos" role="tab" aria-selected="${modState.predSubTab === 'francos'}">Francos</button>
        <button type="button" class="pred-subtab-btn ${modState.predSubTab === 'comodines' ? 'active' : ''}" data-pred-tab="comodines" role="tab" aria-selected="${modState.predSubTab === 'comodines'}">Comodines (${patterns.driverComodines.length + patterns.carComodines.length})</button>
      </div>
    `;

    const targets = [];
    let bodySectionHtml = '';

    // ------------------------------------------------------------------
    // SUB-TAB 1: PLAN DE TRABAJO (Resto de hoy / Mañana)
    // ------------------------------------------------------------------
    if (modState.predSubTab === 'plan') {
      const isTomorrow = modState.predHorizon === 'tomorrow';
      const targetDayKey = isTomorrow ? tomorrowKey : todayKey;
      const navInfo = deps.formatDayNavLabel(targetDayKey, todayKey, isTomorrow ? 1 : 0);
      const cod = Number(modState.predCodLinea) || Number(lineas[0]?.codigo) || 0;
      const lineObj = lineas.find((l) => Number(l.codigo) === cod);
      const lineName = lineObj?.descripcion || (cod ? `L${cod}` : '');
      const lineColor = deps.getLineColor?.(lineName) || '#C80000';
      const todayAssignMap = !isTomorrow ? buildTodayAssignMapForLine(cod, modState.predModel) : null;

      const plan = predictLineWorkPlan({
        codLinea: cod,
        lineName,
        targetMode: isTomorrow ? 'tomorrow' : 'today-rest',
        targetDayKey,
        targetTipoDia: deps.getTipoDiaForDayKey(targetDayKey),
        model: modState.predModel,
        patterns,
        todayAssignMap,
        liveUnits: modState.liveUnits,
        nowSec: deps.getArgentinaSecOfDay()
      });

      const lineOpts = lineas
        .map(
          (l) =>
            `<option value="${esc(l.codigo)}"${Number(l.codigo) === cod ? ' selected' : ''}>Línea ${esc(l.descripcion)}</option>`
        )
        .join('');

      const holidayChip = plan.targetHoliday
        ? `<span class="pred-holiday-pill">Feriado: ${esc(plan.targetHoliday.name)}</span>`
        : '';

      const servicesHtml =
        plan.services.length === 0
          ? `<div class="pro-empty-state">No hay servicios programados o historial disponible todavía para Línea ${esc(lineName || cod)}.</div>`
          : plan.services
              .map((srv) => {
                const turnosHtml = srv.turnos
                  .map((t, ti) => {
                    const handoverHtml =
                      ti > 0
                        ? `<div class="pred-handover-sep"><span>${t.isRelevo ? '↳ Relevo en línea' : t.isCortado ? '↳ Retoma turno cortado' : '↳ Siguiente turno'} · ${esc(t.startHHMM)}</span></div>`
                        : '';

                    const isConfirmed = t.status === 'en_linea' || t.status === 'confirmado' || t.status === 'finalizado';
                    const isPred = t.status === 'predicho';

                    const drvClickIdx = t.choferNombre
                      ? (targets.push({
                          kind: 'pred-driver',
                          choferNombre: t.choferNombre,
                          choferLegajo: t.choferLegajo,
                          codigoLinea: cod
                        }),
                        targets.length - 1)
                      : -1;
                    const carClickIdx = t.coche
                      ? (targets.push({ kind: 'pred-car', coche: t.coche, codigoLinea: cod }), targets.length - 1)
                      : -1;

                    const statusBadge =
                      t.status === 'en_linea'
                        ? `<span class="pro-status-pill is-online">● En línea</span>`
                        : t.status === 'confirmado'
                          ? `<span class="pro-status-pill is-today">Confirmado</span>`
                          : t.status === 'finalizado'
                            ? `<span class="pro-status-pill is-hist">Finalizado</span>`
                            : isPred
                              ? `<span class="pred-prob-pill ${probLevelClass(t.probabilityPct)}">${t.probabilityPct}%</span>`
                              : `<span class="pro-status-pill is-hist">${t.status === 'sin_registro' ? 'Sin registro' : 'Sin datos'}</span>`;

                    const carPillHtml = t.coche
                      ? `<button type="button" class="pred-car-chip" data-pro-click="${carClickIdx}" title="${esc(t.cocheReason || 'Ver ficha 14d del coche')}">#${esc(t.coche)}${t.esAdaptado ? ' ♿' : ''}${isPred && t.cochePct ? ` <span class="pred-car-pct">${t.cochePct}%</span>` : ''}${t.carIsComodin ? ' · Com.' : ''}</button>`
                      : '';

                    const driverBtnHtml = t.choferNombre
                      ? `<button type="button" class="pred-driver-btn" data-pro-click="${drvClickIdx}">${esc(t.choferNombre)}${t.driverIsComodin ? ' <span class="pred-mini-tag is-comodin">Comodín</span>' : ''}</button>`
                      : `<span class="pred-driver-empty">${esc(t.reasons?.[0] || 'Sin datos suficientes')}</span>`;

                    const francoAlertHtml = t.titularFrancoAlert
                      ? `<div class="pred-franco-alert">⚠ Titular habitual <strong>${esc(t.titularFrancoAlert.choferNombre)}</strong> con ${t.titularFrancoAlert.francoPct}% prob. de franco (${esc(t.titularFrancoAlert.reason)})</div>`
                      : '';

                    const probBarHtml = isPred
                      ? `<div class="pred-prob-track" aria-hidden="true"><div class="pred-prob-fill ${probLevelClass(t.probabilityPct)}" style="width:${Math.max(6, Math.min(100, t.probabilityPct))}%"></div></div>`
                      : '';

                    const reasonsHtml =
                      Array.isArray(t.reasons) && t.reasons.length > 0 && (isPred || isConfirmed)
                        ? `<div class="pred-reasons-row">${t.reasons.map((r) => `<span class="pred-reason-chip">${esc(r)}</span>`).join('')}</div>`
                        : '';

                    const altsHtml =
                      isPred && Array.isArray(t.alternatives) && t.alternatives.length > 0
                        ? `<div class="pred-alts-row"><span class="pred-alts-lbl">Alternativas:</span>${t.alternatives
                            .map((a) => {
                              const aIdx = targets.length;
                              targets.push({
                                kind: 'pred-driver',
                                choferNombre: a.choferNombre,
                                choferLegajo: a.choferLegajo,
                                codigoLinea: cod
                              });
                              return `<button type="button" class="pred-alt-chip" data-pro-click="${aIdx}">${esc(a.choferNombre)} <strong>${a.probabilityPct}%</strong></button>`;
                            })
                            .join('')}</div>`
                        : '';

                    return `
                      ${handoverHtml}
                      <div class="pred-turno-slot is-${esc(t.status)}">
                        <div class="pred-turno-head">
                          <span class="pred-turno-tag">T${t.turnoIndex} · ${esc(t.shiftLabel)}</span>
                          <span class="pred-turno-hours">${esc(t.startHHMM)}–${esc(t.endHHMM)}</span>
                          ${statusBadge}
                        </div>
                        <div class="pred-turno-main">
                          <div class="pred-turno-driver-wrap">${driverBtnHtml}</div>
                          ${carPillHtml}
                        </div>
                        ${probBarHtml}
                        ${francoAlertHtml}
                        ${reasonsHtml}
                        ${altsHtml}
                      </div>
                    `;
                  })
                  .join('');

                return `
                  <article class="pred-service-card">
                    <header class="pred-service-head">
                      <span class="fleet-roster-line-pill" style="background:${esc(lineColor)}">${esc(lineName)}</span>
                      <strong class="pred-service-title">Servicio ${srv.serviceNumber}</strong>
                      <span class="pred-service-turns">${srv.turnos.length} ${srv.turnos.length === 1 ? 'turno' : 'turnos'}</span>
                    </header>
                    <div class="pred-service-body">${turnosHtml}</div>
                  </article>
                `;
              })
              .join('');

      const lineFrancosHtml =
        plan.expectedFrancos.length > 0
          ? `
            <div class="pred-section-block">
              <div class="pred-section-title">Francos probables en Línea ${esc(lineName)} (${plan.expectedFrancos.length})</div>
              <div class="pred-line-francos-list">
                ${plan.expectedFrancos
                  .map((f) => {
                    const idx = targets.length;
                    targets.push({
                      kind: 'pred-driver',
                      choferNombre: f.choferNombre,
                      choferLegajo: f.choferLegajo,
                      codigoLinea: cod
                    });
                    return `
                      <button type="button" class="pred-franco-mini-row" data-pro-click="${idx}">
                        <div class="pred-franco-mini-copy">
                          <strong>${esc(f.choferNombre)}</strong>
                          <span>Turno ${esc(f.shiftLabel)}${f.primaryCar ? ` · #${esc(f.primaryCar)}` : ''} · ${esc(f.reasons[0] || 'Probable franco')}</span>
                        </div>
                        <span class="pred-franco-badge ${francoLevelClass(f.francoPct)}">${f.francoPct}%</span>
                      </button>
                    `;
                  })
                  .join('')}
              </div>
            </div>
          `
          : '';

      bodySectionHtml = `
        <div class="pro-toolbar pred-plan-toolbar">
          <div class="pred-horizon-toggle" role="group" aria-label="Elegir horizonte de predicción">
            <button type="button" class="pred-horizon-btn ${!isTomorrow ? 'active' : ''}" data-pred-horizon="today-rest">Resto de hoy</button>
            <button type="button" class="pred-horizon-btn ${isTomorrow ? 'active' : ''}" data-pred-horizon="tomorrow">Mañana</button>
          </div>
          <div class="pro-select-grid">
            <label class="pro-field">
              <span>Línea</span>
              <select id="pro-pred-line" class="pro-select">${lineOpts}</select>
            </label>
            <div class="pro-field">
              <span>Jornada objetivo</span>
              <div class="pred-day-summary-box">${esc(navInfo.main)} · ${esc(navInfo.tipoLabel)}${holidayChip}</div>
            </div>
          </div>
        </div>
        <div class="pro-kpi-strip">
          <div class="pro-kpi-card"><strong>${plan.kpi.totalServices}</strong><span>Servicios</span></div>
          ${
            !isTomorrow
              ? `<div class="pro-kpi-card is-ok"><strong>${plan.kpi.confirmedTurnos}</strong><span>Confirm.</span></div>`
              : `<div class="pro-kpi-card is-crimson"><strong>${plan.kpi.predictedStarts}</strong><span>Inicios</span></div>`
          }
          <div class="pro-kpi-card is-ahead"><strong>${plan.kpi.predictedRelevos}</strong><span>Relevos</span></div>
          <div class="pro-kpi-card is-late"><strong>${plan.kpi.expectedFrancos}</strong><span>Francos</span></div>
        </div>
        <div class="pro-list-wrap">${servicesHtml}</div>
        ${lineFrancosHtml}
      `;
    }
    // ------------------------------------------------------------------
    // SUB-TAB 2: FRANCOS (Hoy / Mañana + Calendario 14d)
    // ------------------------------------------------------------------
    else if (modState.predSubTab === 'francos') {
      const isTomorrow = modState.predFrancoDay === 'tomorrow';
      const targetDayKey = isTomorrow ? tomorrowKey : todayKey;
      const navInfo = deps.formatDayNavLabel(targetDayKey, todayKey, isTomorrow ? 1 : 0);
      const normQ = normSearch(modState.predFrancoQuery);

      const allItems = patterns.driversList.map((d) => {
        const f = isTomorrow ? d.francoTomorrow : d.francoToday;
        return { driver: d, franco: f };
      });

      const likelyTotal = allItems.filter((x) => x.franco.probabilityPct >= 50).length;
      const highTotal = allItems.filter((x) => x.franco.probabilityPct >= 70).length;
      const filtered = allItems
        .filter(({ driver, franco }) => {
          if (modState.predFrancoOnlyLikely && franco.probabilityPct < 50) return false;
          if (modState.predFrancoLine !== 'ALL' && String(driver.primaryLineCode) !== String(modState.predFrancoLine)) {
            const onSelected = driver.linesBreakdown.some((l) => String(l.codigoLinea) === String(modState.predFrancoLine));
            if (!onSelected) return false;
          }
          if (modState.predFrancoShift !== 'ALL' && driver.shiftProfile.dominantShift !== modState.predFrancoShift) {
            return false;
          }
          if (!normQ) return true;
          return normSearch(
            `${driver.choferNombre} ${driver.choferLegajo} ${driver.primaryLineName} ${driver.primaryCar}`
          ).includes(normQ);
        })
        .sort((a, b) => b.franco.probabilityPct - a.franco.probabilityPct || b.driver.daysWorked - a.driver.daysWorked);

      const listHtml =
        filtered.length === 0
          ? `<div class="pro-empty-state">${
              modState.predFrancoOnlyLikely
                ? 'No hay choferes con ≥50% de probabilidad de franco para este filtro. Tocá «Todos» para ver el detalle completo.'
                : 'No se encontraron choferes con ese filtro.'
            }</div>`
          : filtered
              .slice(0, 120)
              .map(({ driver, franco }) => {
                const idx = targets.length;
                targets.push({
                  kind: 'pred-driver',
                  choferNombre: driver.choferNombre,
                  choferLegajo: driver.choferLegajo,
                  codigoLinea: driver.primaryLineCode
                });
                const lineColor = deps.getLineColor?.(driver.primaryLineName) || '#C80000';
                const francoBadgeText =
                  !isTomorrow && driver.workedToday
                    ? '0% · Hoy trabajó'
                    : `${franco.probabilityPct}% Franco`;
                return `
                  <div class="pro-entity-card pred-franco-card">
                    <div class="pro-entity-head">
                      <div class="pro-row-top">
                        <span class="pro-driver-title">${esc(driver.choferNombre)}</span>
                        ${driver.choferLegajo ? `<span class="pro-leg-tag">Leg. ${esc(driver.choferLegajo)}</span>` : ''}
                      </div>
                      <span class="pred-franco-badge ${francoLevelClass(franco.probabilityPct)}">${esc(francoBadgeText)}</span>
                    </div>
                    <div class="pro-entity-body">
                      <div class="pro-row-top">
                        <span class="fleet-roster-line-pill" style="background:${esc(lineColor)}">${esc(driver.primaryLineName)}</span>
                        <span class="pred-shift-pill is-${esc(driver.shiftProfile.dominantShift)}">${esc(driver.shiftProfile.shiftLabel)} ${driver.shiftProfile.shiftConsistencyPct}%</span>
                        ${driver.primaryCar ? `<span class="pro-car-num-sm">#${esc(driver.primaryCar)}</span>` : ''}
                        ${driver.isComodin ? `<span class="pred-mini-tag is-comodin">Comodín</span>` : ''}
                        ${franco.detectedCycleDays ? `<span class="pro-meta-chip">Ciclo ${franco.detectedCycleDays}d</span>` : ''}
                      </div>
                      <div class="pred-reasons-row">
                        ${(franco.reasons || []).map((r) => `<span class="pred-reason-chip">${esc(r)}</span>`).join('')}
                      </div>
                      ${renderMiniCalendar14d(driver.calendar14d)}
                    </div>
                    <div class="pro-entity-actions">
                      <button type="button" class="pro-act-btn" data-pro-click="${idx}">Ficha 14d</button>
                    </div>
                  </div>
                `;
              })
              .join('');

      bodySectionHtml = `
        <div class="pro-kpi-strip">
          <div class="pro-kpi-card"><strong>${allItems.length}</strong><span>Analizados</span></div>
          <div class="pro-kpi-card is-late"><strong>${likelyTotal}</strong><span>Prob. ≥50%</span></div>
          <div class="pro-kpi-card is-crimson"><strong>${highTotal}</strong><span>Alta ≥70%</span></div>
        </div>
        <div class="pro-toolbar">
          <div class="pred-horizon-toggle" role="group" aria-label="Elegir día para predicción de francos">
            <button type="button" class="pred-horizon-btn ${!isTomorrow ? 'active' : ''}" data-pred-fday="today">Hoy · ${esc(deps.formatDayNavLabel(todayKey, todayKey, 0).main.replace(/^Hoy\s*·\s*/i, ''))}</button>
            <button type="button" class="pred-horizon-btn ${isTomorrow ? 'active' : ''}" data-pred-fday="tomorrow">Mañana · ${esc(navInfo.main.replace(/^Mañana\s*·\s*/i, ''))}</button>
          </div>
          <div class="pro-toolbar-row">
            <input type="search" id="pro-pred-fsearch" class="pro-input" placeholder="Buscar chofer, legajo o #coche..." value="${esc(modState.predFrancoQuery)}" />
            <select id="pro-pred-fline" class="pro-select" aria-label="Filtrar francos por línea">${renderLineOptions(modState.predFrancoLine)}</select>
          </div>
          <div class="pro-chip-row">
            <button type="button" class="pro-filter-chip ${modState.predFrancoOnlyLikely ? 'active' : ''}" data-pred-fonly="1">Prob. franco ≥50% (${likelyTotal})</button>
            <button type="button" class="pro-filter-chip ${!modState.predFrancoOnlyLikely ? 'active' : ''}" data-pred-fonly="0">Todos (${allItems.length})</button>
            ${[
              ['ALL', 'Todo turno'],
              ['manana', 'Mañana'],
              ['tarde', 'Tarde']
            ]
              .map(
                ([k, lbl]) =>
                  `<button type="button" class="pro-filter-chip ${modState.predFrancoShift === k ? 'active' : ''}" data-pred-fshift="${k}">${lbl}</button>`
              )
              .join('')}
          </div>
          <div class="pred-cal-legend">
            <span><i class="pred-leg-dot is-worked"></i>Trabajó</span>
            <span><i class="pred-leg-dot is-off"></i>Franco / ausente</span>
            <span><i class="pred-leg-dot is-nodata"></i>Sin datos</span>
          </div>
        </div>
        <div class="pro-list-wrap">${listHtml}</div>
      `;
    }
    // ------------------------------------------------------------------
    // SUB-TAB 3: COMODINES (Choferes comodines + Coches comodines)
    // ------------------------------------------------------------------
    else {
      const isCars = modState.predComodinKind === 'coches';
      const normQ = normSearch(modState.predComodinQuery);
      let listHtml = '';

      if (!isCars) {
        const list = patterns.driverComodines.filter((d) => {
          if (!normQ) return true;
          const linesStr = d.linesBreakdown.map((l) => l.lineName).join(' ');
          return normSearch(`${d.choferNombre} ${d.choferLegajo} ${linesStr}`).includes(normQ);
        });
        listHtml =
          list.length === 0
            ? `<div class="pro-empty-state">Todavía no se detectaron choferes comodines${normQ ? ' con esa búsqueda' : ' (se requieren varios días de historial cruzado)'}.</div>`
            : list
                .map((d) => {
                  const idx = targets.length;
                  targets.push({
                    kind: 'pred-driver',
                    choferNombre: d.choferNombre,
                    choferLegajo: d.choferLegajo,
                    codigoLinea: d.primaryLineCode
                  });
                  const linePills = d.linesBreakdown
                    .slice(0, 6)
                    .map(
                      (l) =>
                        `<span class="fleet-roster-line-pill pred-line-count-pill" style="background:${esc(deps.getLineColor?.(l.lineName) || '#C80000')}">${esc(l.lineName)} <em>${l.days}d</em></span>`
                    )
                    .join('');
                  return `
                    <div class="pro-entity-card">
                      <div class="pro-entity-head">
                        <div class="pro-row-top">
                          <span class="pro-driver-title">${esc(d.choferNombre)}</span>
                          ${d.choferLegajo ? `<span class="pro-leg-tag">Leg. ${esc(d.choferLegajo)}</span>` : ''}
                        </div>
                        <span class="pred-mini-tag is-comodin">${d.isComodin ? 'Multi-línea' : 'Comodín línea'} · ${d.comodinScore}%</span>
                      </div>
                      <div class="pro-entity-body">
                        <div class="pro-row-top">
                          <span class="pred-shift-pill is-${esc(d.shiftProfile.dominantShift)}">${esc(d.shiftProfile.shiftLabel)} ${d.shiftProfile.shiftConsistencyPct}%</span>
                          <span class="pro-meta-chip">${d.daysWorked}d activos · ${d.carsCount} coches</span>
                          <span class="pred-franco-badge ${francoLevelClass(d.francoTomorrow.probabilityPct)}">Franco mañ. ${d.francoTomorrow.probabilityPct}%</span>
                        </div>
                        <div class="pred-lines-pills-row">${linePills}</div>
                        <div class="pro-row-bandera">${esc(d.comodinReason)}</div>
                      </div>
                      <div class="pro-entity-actions">
                        <button type="button" class="pro-act-btn" data-pro-click="${idx}">Ficha 14d</button>
                      </div>
                    </div>
                  `;
                })
                .join('');
      } else {
        const list = patterns.carComodines.filter((c) => {
          if (!normQ) return true;
          const linesStr = c.linesBreakdown.map((l) => l.lineName).join(' ');
          return normSearch(`${c.coche} ${linesStr} ${c.todayChoferNombre}`).includes(normQ);
        });
        listHtml =
          list.length === 0
            ? `<div class="pro-empty-state">Todavía no se detectaron coches comodines${normQ ? ' con esa búsqueda' : ' (se identifican coches sin 2 choferes fijos que rotan entre líneas)'}.</div>`
            : list
                .map((c) => {
                  const idx = targets.length;
                  targets.push({ kind: 'pred-car', coche: c.coche, codigoLinea: c.todayLineCode || c.primaryLineCode });
                  const linePills = c.linesBreakdown
                    .slice(0, 6)
                    .map(
                      (l) =>
                        `<span class="fleet-roster-line-pill pred-line-count-pill" style="background:${esc(deps.getLineColor?.(l.lineName) || '#C80000')}">${esc(l.lineName)} <em>${l.days}d</em></span>`
                    )
                    .join('');
                  const top2Pct = Math.round((c.top2DriversShare || 0) * 100);
                  return `
                    <div class="pro-entity-card">
                      <div class="pro-entity-head">
                        <div class="pro-row-top">
                          <span class="pro-car-num-lg">#${esc(c.coche)}</span>
                          ${c.esAdaptado ? '<span class="adapted-icon-badge" title="Adaptado">♿</span>' : ''}
                          ${c.enLineaAhora ? `<span class="pro-status-pill is-online">● En línea</span>` : ''}
                        </div>
                        <span class="pred-mini-tag is-comodin">Coche comodín · ${c.comodinScore}%</span>
                      </div>
                      <div class="pro-entity-body">
                        <div class="pro-row-top">
                          <span class="pro-meta-chip">${c.linesCount} ${c.linesCount === 1 ? 'línea' : 'líneas'} · ${c.daysActive}d</span>
                          <span class="pro-meta-chip">${c.distinctDriversCount} choferes (top 2: ${top2Pct}%)</span>
                        </div>
                        <div class="pred-lines-pills-row">${linePills}</div>
                        <div class="pro-row-bandera">${esc(c.comodinReason)}</div>
                      </div>
                      <div class="pro-entity-actions">
                        <button type="button" class="pro-act-btn" data-pro-click="${idx}">Ficha 14d</button>
                      </div>
                    </div>
                  `;
                })
                .join('');
      }

      bodySectionHtml = `
        <div class="pro-kpi-strip">
          <div class="pro-kpi-card is-crimson"><strong>${patterns.driverComodines.length}</strong><span>Chof. comodín</span></div>
          <div class="pro-kpi-card is-ahead"><strong>${patterns.carComodines.length}</strong><span>Coches comodín</span></div>
          <div class="pro-kpi-card is-ok"><strong>${patterns.carsList.filter((c) => c.fixedPair?.hasFixedPair).length}</strong><span>Pareja fija</span></div>
        </div>
        <div class="pro-toolbar">
          <div class="pred-horizon-toggle" role="group" aria-label="Elegir tipo de comodines">
            <button type="button" class="pred-horizon-btn ${!isCars ? 'active' : ''}" data-pred-ckind="choferes">Choferes comodines (${patterns.driverComodines.length})</button>
            <button type="button" class="pred-horizon-btn ${isCars ? 'active' : ''}" data-pred-ckind="coches">Coches comodines (${patterns.carComodines.length})</button>
          </div>
          <input type="search" id="pro-pred-csearch" class="pro-input" placeholder="${isCars ? 'Buscar #coche o línea...' : 'Buscar chofer, legajo o línea...'}" value="${esc(modState.predComodinQuery)}" />
        </div>
        <div class="pro-list-wrap">${listHtml}</div>
      `;
    }

    modState.clickItems = targets;
    moduleBody.innerHTML = `${maturityBannerHtml}${subTabsHtml}${bodySectionHtml}`;

    // Wire sub-tab switches
    moduleBody.querySelectorAll('[data-pred-tab]').forEach((b) => {
      b.addEventListener('click', async () => {
        const nextTab = b.dataset.predTab;
        if (nextTab === modState.predSubTab) return;
        modState.predSubTab = nextTab;
        if (nextTab === 'plan' && !modState.predModel) {
          modState.loading = true;
          renderActiveModule();
          await loadPrediccionData();
          modState.loading = false;
        }
        renderPrediccionPatrones();
      });
    });

    // Plan sub-tab events
    moduleBody.querySelectorAll('[data-pred-horizon]').forEach((b) => {
      b.addEventListener('click', async () => {
        const nextH = b.dataset.predHorizon;
        if (nextH === modState.predHorizon) return;
        modState.predHorizon = nextH;
        modState.loading = true;
        renderActiveModule();
        await loadPrediccionData({ forceLine: nextH === 'today-rest' });
        modState.loading = false;
        renderActiveModule();
      });
    });
    moduleBody.querySelector('#pro-pred-line')?.addEventListener('change', async (e) => {
      modState.predCodLinea = Number(e.target.value);
      modState.loading = true;
      renderActiveModule();
      await loadPrediccionData({ forceLine: true });
      modState.loading = false;
      renderActiveModule();
    });

    // Francos sub-tab events
    moduleBody.querySelectorAll('[data-pred-fday]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.predFrancoDay = b.dataset.predFday;
        renderPrediccionPatrones();
      });
    });
    moduleBody.querySelector('#pro-pred-fsearch')?.addEventListener('input', (e) => {
      modState.predFrancoQuery = e.target.value;
      renderPrediccionPatrones();
      const inp = moduleBody.querySelector('#pro-pred-fsearch');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });
    moduleBody.querySelector('#pro-pred-fline')?.addEventListener('change', (e) => {
      modState.predFrancoLine = e.target.value;
      renderPrediccionPatrones();
    });
    moduleBody.querySelectorAll('[data-pred-fonly]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.predFrancoOnlyLikely = b.dataset.predFonly === '1';
        renderPrediccionPatrones();
      });
    });
    moduleBody.querySelectorAll('[data-pred-fshift]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.predFrancoShift = b.dataset.predFshift;
        renderPrediccionPatrones();
      });
    });

    // Comodines sub-tab events
    moduleBody.querySelectorAll('[data-pred-ckind]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.predComodinKind = b.dataset.predCkind;
        renderPrediccionPatrones();
      });
    });
    moduleBody.querySelector('#pro-pred-csearch')?.addEventListener('input', (e) => {
      modState.predComodinQuery = e.target.value;
      renderPrediccionPatrones();
      const inp = moduleBody.querySelector('#pro-pred-csearch');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });
  }

  function renderModuloVehiculos() {
    const { rows, kpi } = buildGlobalVehiclesDirectory({
      bundleData: modState.bundleData,
      liveUnits: modState.liveUnits,
      lineas: deps.getLineas?.() || [],
      getLineColor: deps.getLineColor
    });
    const patterns = getCachedPatterns();
    const enriched = rows.map((r) => {
      const pat = getEntityPatternSummary('coche', r.coche, patterns);
      return { ...r, _pat: pat };
    });
    const comodinesCount = enriched.filter((r) => r._pat?.isComodin).length;

    renderStatusSubtitle(`${kpi.total} coches (14d)`);

    const normQ = normSearch(modState.vehQuery);
    let filtered = enriched.filter((r) => {
      if (modState.vehLine !== 'ALL' && String(r.codigoLinea) !== String(modState.vehLine)) return false;
      if (modState.vehStatus === 'online' && !r.enLineaAhora) return false;
      if (modState.vehStatus === 'today' && !r.vistoHoy) return false;
      if (modState.vehStatus === 'adapted' && !r.esAdaptado) return false;
      if (modState.vehStatus === 'comodin' && !r._pat?.isComodin) return false;
      if (!normQ) return true;
      return normSearch(`${r.coche} ${r.lineName} ${r.choferNombre} ${r.bandera}`).includes(normQ);
    });

    if (modState.vehSort === 'num') {
      filtered = [...filtered].sort((a, b) => compareNumericStr(a.coche, b.coche));
    } else if (modState.vehSort === 'recent') {
      filtered = [...filtered].sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    }

    const targets = [];
    const listHtml =
      filtered.length === 0
        ? `<div class="pro-empty-state">No se encontraron vehículos con ese filtro.</div>`
        : filtered
            .map((r) => {
              const idx = targets.length;
              targets.push({ kind: 'vehicle', row: r });
              const statusPill = r.enLineaAhora
                ? `<span class="pro-status-pill is-online">● En línea</span>`
                : r.vistoHoy
                  ? `<span class="pro-status-pill is-today">Hoy</span>`
                  : `<span class="pro-status-pill is-hist">Últ. 14d</span>`;
              const otherHtml = r.otherLines.length
                ? `<span class="pro-meta-chip">+ ${esc(r.otherLines.join(', '))}</span>`
                : '';
              const patBadge = r._pat?.isComodin
                ? `<span class="pred-mini-tag is-comodin" title="${esc(r._pat.comodinReason || '')}">Comodín</span>`
                : r._pat?.fixedPair?.hasFixedPair
                  ? `<span class="pred-mini-tag is-fixed-pair" title="${esc(r._pat.comodinReason || '')}">Pareja fija</span>`
                  : '';
              const isFav = deps.isFavCar?.(r.coche);
              return `
                <div class="pro-entity-card">
                  <div class="pro-entity-head">
                    <div class="pro-row-top">
                      <span class="pro-car-num-lg">#${esc(r.coche)}</span>
                      <span class="fleet-roster-line-pill" style="background:${esc(r.lineColor)}">${esc(r.lineName)}</span>
                      ${r.esAdaptado ? '<span class="adapted-icon-badge" title="Adaptado">♿</span>' : ''}
                      ${statusPill}
                      ${patBadge}
                      ${otherHtml}
                    </div>
                    ${r.desvioRaw ? `<span class="pro-desvio-badge is-${esc(r.desvioStatus)}">${esc(r.desvioRaw)}</span>` : ''}
                  </div>
                  <div class="pro-entity-body">
                    <div class="pro-row-driver">${esc(r.choferNombre || 'Sin chofer registrado')}${r.serviceNumber ? ` · Srv ${r.serviceNumber}${r.turnoIndex ? ` T${r.turnoIndex}` : ''}` : ''}</div>
                    <div class="pro-row-bandera">${esc(r.bandera || `Línea ${r.lineName}`)}${r.gpsClock ? ` · ${esc(r.gpsClock)}` : ''}</div>
                  </div>
                  <div class="pro-entity-actions">
                    ${r.lat != null && r.lng != null ? `<button type="button" class="pro-act-btn is-primary" data-pro-act="map" data-pro-click="${idx}">Ver en mapa</button>` : ''}
                    <button type="button" class="pro-act-btn" data-pro-act="profile" data-pro-click="${idx}">Ficha 14d</button>
                    <button type="button" class="pro-act-btn ${isFav ? 'is-fav' : ''}" data-pro-act="fav-car" data-pro-click="${idx}">${isFav ? '★ Siguiendo' : '☆ Seguir'}</button>
                  </div>
                </div>
              `;
            })
            .join('');

    modState.clickItems = targets;

    moduleBody.innerHTML = `
      <div class="pro-kpi-strip">
        <div class="pro-kpi-card"><strong>${kpi.total}</strong><span>Total 14d</span></div>
        <div class="pro-kpi-card is-crimson"><strong>${kpi.online}</strong><span>En línea</span></div>
        <div class="pro-kpi-card is-ok"><strong>${kpi.seenToday}</strong><span>Hoy</span></div>
        <div class="pro-kpi-card is-ahead"><strong>${comodinesCount}</strong><span>Comodines</span></div>
      </div>
      <div class="pro-toolbar">
        <div class="pro-toolbar-row">
          <input type="search" id="pro-veh-search" class="pro-input" placeholder="Buscar #coche, línea o chofer..." value="${esc(modState.vehQuery)}" />
          <select id="pro-veh-line" class="pro-select" aria-label="Filtrar por línea">${renderLineOptions(modState.vehLine)}</select>
        </div>
        <div class="pro-chip-row">
          ${[
            ['all', `Todos (${kpi.total})`],
            ['online', `En línea (${kpi.online})`],
            ['today', `Hoy (${kpi.seenToday})`],
            ['comodin', `Comodines (${comodinesCount})`],
            ['adapted', `♿ Adaptados (${kpi.adapted})`]
          ]
            .map(
              ([k, lbl]) =>
                `<button type="button" class="pro-filter-chip ${modState.vehStatus === k ? 'active' : ''}" data-veh-status="${k}">${lbl}</button>`
            )
            .join('')}
          <select id="pro-veh-sort" class="pro-select pro-select-sm" aria-label="Ordenar vehículos">
            <option value="online"${modState.vehSort === 'online' ? ' selected' : ''}>En línea primero</option>
            <option value="num"${modState.vehSort === 'num' ? ' selected' : ''}>Número (0→9)</option>
            <option value="recent"${modState.vehSort === 'recent' ? ' selected' : ''}>Más reciente</option>
          </select>
        </div>
      </div>
      <div class="pro-list-wrap">${listHtml}</div>
    `;

    moduleBody.querySelector('#pro-veh-search')?.addEventListener('input', (e) => {
      modState.vehQuery = e.target.value;
      renderModuloVehiculos();
      const inp = moduleBody.querySelector('#pro-veh-search');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });
    moduleBody.querySelector('#pro-veh-line')?.addEventListener('change', (e) => {
      modState.vehLine = e.target.value;
      renderModuloVehiculos();
    });
    moduleBody.querySelector('#pro-veh-sort')?.addEventListener('change', (e) => {
      modState.vehSort = e.target.value;
      renderModuloVehiculos();
    });
    moduleBody.querySelectorAll('[data-veh-status]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.vehStatus = b.dataset.vehStatus;
        renderModuloVehiculos();
      });
    });
  }

  function renderModuloPersonas() {
    const { rows, kpi } = buildGlobalDriversDirectory({
      bundleData: modState.bundleData,
      liveUnits: modState.liveUnits,
      lineas: deps.getLineas?.() || [],
      getLineColor: deps.getLineColor
    });
    const patterns = getCachedPatterns();
    const enriched = rows.map((r) => {
      const pat = getEntityPatternSummary('chofer', r.choferLegajo || r.choferNombre, patterns);
      return { ...r, _pat: pat };
    });
    const comodinesCount = enriched.filter((r) => r._pat?.isComodin || r._pat?.isLineComodin).length;
    const francoMañCount = enriched.filter((r) => (r._pat?.francoTomorrow?.probabilityPct || 0) >= 52).length;

    renderStatusSubtitle(`${kpi.total} choferes (14d)`);

    const normQ = normSearch(modState.perQuery);
    let filtered = enriched.filter((r) => {
      if (modState.perLine !== 'ALL' && String(r.codigoLinea) !== String(modState.perLine)) return false;
      if (modState.perStatus === 'online' && !r.enLineaAhora) return false;
      if (modState.perStatus === 'today' && !r.vistoHoy) return false;
      if (modState.perStatus === 'manana' && r._pat?.shiftProfile?.dominantShift !== 'manana') return false;
      if (modState.perStatus === 'tarde' && r._pat?.shiftProfile?.dominantShift !== 'tarde') return false;
      if (modState.perStatus === 'comodin' && !r._pat?.isComodin && !r._pat?.isLineComodin) return false;
      if (modState.perStatus === 'franco' && (r._pat?.francoTomorrow?.probabilityPct || 0) < 52) return false;
      if (!normQ) return true;
      return normSearch(`${r.choferNombre} ${r.choferLegajo} ${r.coche} ${r.lineName}`).includes(normQ);
    });

    if (modState.perSort === 'az') {
      filtered = [...filtered].sort((a, b) => String(a.choferNombre || '').localeCompare(String(b.choferNombre || ''), 'es'));
    } else if (modState.perSort === 'recent') {
      filtered = [...filtered].sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
    }

    const targets = [];
    const listHtml =
      filtered.length === 0
        ? `<div class="pro-empty-state">No se encontraron choferes con ese filtro.</div>`
        : filtered
            .map((r) => {
              const idx = targets.length;
              targets.push({ kind: 'driver', row: r });
              const statusPill = r.enLineaAhora
                ? `<span class="pro-status-pill is-online">● Conduciendo</span>`
                : r.vistoHoy
                  ? `<span class="pro-status-pill is-today">Hoy</span>`
                  : `<span class="pro-status-pill is-hist">Últ. 14d</span>`;
              const shiftPill = r._pat?.shiftProfile
                ? `<span class="pred-shift-pill is-${esc(r._pat.shiftProfile.dominantShift)}">${esc(r._pat.shiftProfile.shiftLabel)} ${r._pat.shiftProfile.shiftConsistencyPct}%</span>`
                : '';
              const comodinPill = r._pat?.isComodin
                ? `<span class="pred-mini-tag is-comodin">Comodín</span>`
                : r._pat?.isLineComodin
                  ? `<span class="pred-mini-tag is-comodin">Com. línea</span>`
                  : '';
              const francoPill =
                (r._pat?.francoTomorrow?.probabilityPct || 0) >= 55
                  ? `<span class="pred-franco-badge ${francoLevelClass(r._pat.francoTomorrow.probabilityPct)}">Franco mañ. ${r._pat.francoTomorrow.probabilityPct}%</span>`
                  : '';
              const isFav = deps.isFavDriver?.(r.choferNombre);
              return `
                <div class="pro-entity-card">
                  <div class="pro-entity-head">
                    <div class="pro-row-top">
                      <span class="pro-driver-title">${esc(r.choferNombre || `LEG. ${r.choferLegajo}`)}</span>
                      ${r.choferLegajo ? `<span class="pro-leg-tag">Leg. ${esc(r.choferLegajo)}</span>` : ''}
                    </div>
                    ${statusPill}
                  </div>
                  <div class="pro-entity-body">
                    <div class="pro-row-top">
                      <span class="fleet-roster-line-pill" style="background:${esc(r.lineColor)}">${esc(r.lineName)}</span>
                      ${r.coche ? `<span class="pro-car-num-sm">#${esc(r.coche)}</span>` : ''}
                      ${shiftPill}
                      ${comodinPill}
                      ${francoPill}
                      ${r.serviceNumber ? `<span class="pro-meta-chip">Srv ${r.serviceNumber}${r.turnoIndex ? ` · T${r.turnoIndex}` : ''}</span>` : ''}
                      ${r.desvioRaw ? `<span class="pro-desvio-badge is-${esc(r.desvioStatus)}">${esc(r.desvioRaw)}</span>` : ''}
                    </div>
                    <div class="pro-row-bandera">${esc(r.bandera || `Línea ${r.lineName}`)}${r.gpsClock ? ` · ${esc(r.gpsClock)}` : ''}</div>
                  </div>
                  <div class="pro-entity-actions">
                    ${r.lat != null && r.lng != null ? `<button type="button" class="pro-act-btn is-primary" data-pro-act="map" data-pro-click="${idx}">Ver en mapa</button>` : ''}
                    <button type="button" class="pro-act-btn" data-pro-act="profile" data-pro-click="${idx}">Ficha 14d</button>
                    <button type="button" class="pro-act-btn ${isFav ? 'is-fav' : ''}" data-pro-act="fav-driver" data-pro-click="${idx}">${isFav ? '★ Siguiendo' : '☆ Seguir'}</button>
                  </div>
                </div>
              `;
            })
            .join('');

    modState.clickItems = targets;

    moduleBody.innerHTML = `
      <div class="pro-kpi-strip">
        <div class="pro-kpi-card"><strong>${kpi.total}</strong><span>Choferes 14d</span></div>
        <div class="pro-kpi-card is-crimson"><strong>${kpi.online}</strong><span>En línea</span></div>
        <div class="pro-kpi-card is-ok"><strong>${kpi.seenToday}</strong><span>Hoy</span></div>
        <div class="pro-kpi-card is-ahead"><strong>${comodinesCount}</strong><span>Comodines</span></div>
      </div>
      <div class="pro-toolbar">
        <div class="pro-toolbar-row">
          <input type="search" id="pro-per-search" class="pro-input" placeholder="Buscar apellido, nombre, legajo o #coche..." value="${esc(modState.perQuery)}" />
          <select id="pro-per-line" class="pro-select" aria-label="Filtrar por línea">${renderLineOptions(modState.perLine)}</select>
        </div>
        <div class="pro-chip-row">
          ${[
            ['all', `Todos (${kpi.total})`],
            ['online', `Conduciendo (${kpi.online})`],
            ['today', `Hoy (${kpi.seenToday})`],
            ['manana', 'Mañana'],
            ['tarde', 'Tarde'],
            ['comodin', `Comodines (${comodinesCount})`],
            ['franco', `Prob. franco (${francoMañCount})`]
          ]
            .map(
              ([k, lbl]) =>
                `<button type="button" class="pro-filter-chip ${modState.perStatus === k ? 'active' : ''}" data-per-status="${k}">${lbl}</button>`
            )
            .join('')}
          <select id="pro-per-sort" class="pro-select pro-select-sm" aria-label="Ordenar choferes">
            <option value="online"${modState.perSort === 'online' ? ' selected' : ''}>En línea primero</option>
            <option value="az"${modState.perSort === 'az' ? ' selected' : ''}>A–Z</option>
            <option value="recent"${modState.perSort === 'recent' ? ' selected' : ''}>Más reciente</option>
          </select>
        </div>
      </div>
      <div class="pro-list-wrap">${listHtml}</div>
    `;

    moduleBody.querySelector('#pro-per-search')?.addEventListener('input', (e) => {
      modState.perQuery = e.target.value;
      renderModuloPersonas();
      const inp = moduleBody.querySelector('#pro-per-search');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });
    moduleBody.querySelector('#pro-per-line')?.addEventListener('change', (e) => {
      modState.perLine = e.target.value;
      renderModuloPersonas();
    });
    moduleBody.querySelector('#pro-per-sort')?.addEventListener('change', (e) => {
      modState.perSort = e.target.value;
      renderModuloPersonas();
    });
    moduleBody.querySelectorAll('[data-per-status]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.perStatus = b.dataset.perStatus;
        renderModuloPersonas();
      });
    });
  }

  function renderSabanaPicker() {
    const lineas = deps.getLineas?.() || [];
    const normQ = normSearch(modState.sabanaQuery);
    const filtered = lineas.filter((l) => !normQ || normSearch(`${l.descripcion} ${l.codigo}`).includes(normQ));
    if (moduleSub) {
      moduleSub.textContent = 'Elegí una línea para ver su grilla 24h';
    }
    const targets = [];
    const cardsHtml = filtered
      .map((l) => {
        const idx = targets.length;
        targets.push({ kind: 'sabana-line', linea: l });
        const color = deps.getLineColor?.(l.descripcion) || '#C80000';
        return `
          <button type="button" class="pro-sabana-tile" data-pro-click="${idx}">
            <span class="pro-sabana-badge" style="background:${esc(color)}">${esc(l.descripcion)}</span>
            <span class="pro-sabana-meta">Ver grilla 24h y cabeceras</span>
          </button>
        `;
      })
      .join('');
    modState.clickItems = targets;

    moduleBody.innerHTML = `
      <div class="pro-toolbar">
        <input type="search" id="pro-sabana-search" class="pro-input" placeholder="Buscar línea (ej. 106B, 103C, 904B)..." value="${esc(modState.sabanaQuery)}" />
      </div>
      <div class="pro-sabana-grid">${cardsHtml || '<div class="pro-empty-state">No se encontraron líneas.</div>'}</div>
    `;

    moduleBody.querySelector('#pro-sabana-search')?.addEventListener('input', (e) => {
      modState.sabanaQuery = e.target.value;
      renderSabanaPicker();
      const inp = moduleBody.querySelector('#pro-sabana-search');
      if (inp) {
        inp.focus();
        inp.setSelectionRange(inp.value.length, inp.value.length);
      }
    });
  }

  async function openProModule(kind) {
    setDrawerOpen(false);
    stopAutoRefresh();
    if (kind === 'eventos') {
      overlay?.classList.add('hidden');
      modState.activeModule = 'eventos';
      modState.activeNav = 'eventos';
      modState.loading = false;
      document.body.classList.add('pro-module-open');
      updateTopBarTitle();
      updateDrawerBadges();
      deps.openEvents?.({ fromProModules: true });
      return;
    }
    if (modState.activeModule === 'eventos') {
      deps.closeEvents?.({ fromProModules: true });
    }
    modState.activeModule = kind;
    modState.activeNav = kind;
    modState.loading = kind !== 'sabana';
    overlay?.classList.remove('hidden');
    document.body.classList.add('pro-module-open');
    if (moduleBody) moduleBody.scrollTop = 0;
    updateDrawerBadges();
    renderActiveModule();

    if (kind === 'sabana') return;

    try {
      await refreshSharedData({ force: false });
      if (kind === 'prediccion') await loadPrediccionData({ forceLine: false });
    } finally {
      modState.loading = false;
      if (modState.activeModule === kind) {
        renderActiveModule();
        if (moduleBody) moduleBody.scrollTop = 0;
      }
    }

    // Live 10s auto-refresh while module is open
    modState.refreshTimerId = setInterval(async () => {
      if (!modState.activeModule || modState.activeModule === 'sabana' || deps.isPaused?.() || deps.isOffline?.()) return;
      // Don't interrupt active typing inside search inputs
      const activeEl = document.activeElement;
      if (activeEl && moduleBody?.contains(activeEl) && activeEl.tagName === 'INPUT') return;
      const savedScroll = moduleBody?.scrollTop || 0;
      try {
        await refreshSharedData({ force: true });
        if (modState.activeModule === 'prediccion' && modState.predSubTab === 'plan' && modState.predHorizon === 'today-rest') {
          await loadPrediccionData({ forceLine: false });
        }
        if (modState.activeModule) {
          renderActiveModule();
          if (moduleBody) moduleBody.scrollTop = savedScroll;
        }
      } catch {
        // Non-fatal silent refresh
      }
    }, 10000);
  }

  // Unified click handler inside #pro-module-body
  moduleBody?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pro-click]');
    if (!btn) return;
    const item = modState.clickItems[Number(btn.dataset.proClick)];
    if (!item) return;
    const act = btn.dataset.proAct || '';

    if (item.kind === 'sabana-line') {
      closeProModule();
      deps.openLineSabana?.(item.linea);
      return;
    }

    if (item.kind === 'pred-driver') {
      deps.openProfile?.({
        type: 'chofer',
        choferNombre: item.choferNombre,
        choferLegajo: item.choferLegajo,
        codigoLinea: item.codigoLinea
      });
      return;
    }

    if (item.kind === 'pred-car') {
      deps.openProfile?.({
        type: 'coche',
        coche: item.coche,
        codigoLinea: item.codigoLinea
      });
      return;
    }

    if (item.kind === 'live-bus' || (act === 'map' && (item.kind === 'vehicle' || item.kind === 'driver'))) {
      const r = item.row;
      closeProModule({ focusMap: true });
      deps.focusUnitOnMap?.({
        codigoLinea: r.codigoLinea,
        lineName: r.lineName,
        coche: r.coche,
        choferNombre: r.choferNombre,
        choferLegajo: r.choferLegajo,
        esAdaptado: r.esAdaptado,
        lat: r.lat,
        lng: r.lng,
        bandera: r.bandera,
        desvioRaw: r.desvioRaw,
        desvioSec: r.desvioSec,
        enLineaAhora: r.enLineaAhora
      });
      return;
    }

    if (act === 'profile') {
      const r = item.row;
      if (item.kind === 'vehicle') {
        deps.openProfile?.({ type: 'coche', coche: r.coche, codigoLinea: r.codigoLinea });
      } else if (item.kind === 'driver') {
        deps.openProfile?.({
          type: 'chofer',
          choferNombre: r.choferNombre,
          choferLegajo: r.choferLegajo,
          codigoLinea: r.codigoLinea
        });
      }
      return;
    }

    if (act === 'fav-car') {
      const r = item.row;
      deps.toggleFavCar?.({ coche: r.coche, codigoLinea: r.codigoLinea, lineName: r.lineName });
      renderModuloVehiculos();
      return;
    }

    if (act === 'fav-driver') {
      const r = item.row;
      deps.toggleFavDriver?.({
        choferNombre: r.choferNombre,
        choferLegajo: r.choferLegajo,
        codigoLinea: r.codigoLinea,
        lineName: r.lineName
      });
      renderModuloPersonas();
    }
  });

  // Wire Drawer triggers, Navigation items, AppBar quick buttons & Crimson Map FAB
  btnOpenDrawer?.addEventListener('click', () => setDrawerOpen(!modState.drawerOpen));
  drawerBackdrop?.addEventListener('click', () => setDrawerOpen(false));
  btnModuleClose?.addEventListener('click', () => closeProModule({ focusMap: true }));
  btnModuleRefresh?.addEventListener('click', async () => {
    if (!modState.activeModule || modState.activeModule === 'sabana') return;
    deps.haptic?.('light');
    modState.loading = true;
    renderActiveModule();
    try {
      await refreshSharedData({ force: true });
      if (modState.activeModule === 'prediccion') await loadPrediccionData({ forceLine: true });
    } finally {
      modState.loading = false;
      renderActiveModule();
    }
  });

  topSearchToggle?.addEventListener('click', () => toggleSearchCapsule());
  topFleetQuick?.addEventListener('click', () => {
    if (modState.activeModule === 'estado') closeProModule({ focusMap: true });
    else openProModule('estado');
  });

  btnMapFab?.addEventListener('click', () => {
    deps.haptic?.('light');
    if (modState.drawerOpen) setDrawerOpen(false);
    if (modState.activeModule) {
      closeProModule({ focusMap: true });
      return;
    }
    deps.toggleMapFocus?.();
  });

  drawerEl?.querySelectorAll('[data-drawer-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const dest = btn.dataset.drawerNav;
      deps.haptic?.('light');
      if (dest === 'mapa') {
        setDrawerOpen(false);
        closeProModule({ focusMap: true });
      } else if (dest === 'estado' || dest === 'prediccion' || dest === 'vehiculos' || dest === 'personas' || dest === 'sabana' || dest === 'eventos') {
        openProModule(dest);
      } else if (dest === 'cercanas') {
        setDrawerOpen(false);
        closeProModule();
        deps.openTab?.('cercanas');
      } else if (dest === 'favoritas') {
        setDrawerOpen(false);
        closeProModule();
        deps.openTab?.('favoritas');
      } else if (dest === 'ajustes') {
        setDrawerOpen(false);
        deps.openSettings?.();
      } else if (dest === 'acerca') {
        setDrawerOpen(false);
        deps.openAbout?.();
      }
    });
  });

  drawerBtnAllBuses?.addEventListener('click', () => {
    deps.haptic?.('light');
    const willEnable = !deps.isAllFleetMode?.();
    deps.toggleAllFleet?.();
    updateDrawerBadges();
    if (willEnable) {
      setDrawerOpen(false);
      closeProModule({ focusMap: true });
    }
  });

  drawerBtnNightMap?.addEventListener('click', () => {
    deps.haptic?.('light');
    deps.toggleNightMap?.();
    requestAnimationFrame(() => updateDrawerBadges());
  });

  drawerThemeBtn?.addEventListener('click', () => {
    setDrawerOpen(false);
  });

  drawerChangelogBtn?.addEventListener('click', () => {
    setDrawerOpen(false);
  });

  // Swipe-left gesture on drawer to dismiss smoothly
  let touchStartX = null;
  drawerEl?.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length === 1) touchStartX = e.touches[0].clientX;
    },
    { passive: true }
  );
  drawerEl?.addEventListener(
    'touchend',
    (e) => {
      if (touchStartX === null) return;
      const dx = (e.changedTouches[0]?.clientX ?? touchStartX) - touchStartX;
      touchStartX = null;
      if (dx < -60) setDrawerOpen(false);
    },
    { passive: true }
  );

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (modState.drawerOpen) setDrawerOpen(false);
      else if (modState.activeModule) closeProModule({ focusMap: true });
    }
  });

  updateDrawerBadges();

  return {
    openDrawer: () => setDrawerOpen(true),
    closeDrawer: () => setDrawerOpen(false),
    openModule: openProModule,
    closeModule: closeProModule,
    toggleSearchCapsule,
    setTabTitle,
    isModuleOpen: () => Boolean(modState.activeModule),
    syncLiveBadge: updateDrawerBadges
  };
}
