// ============================================================================
// Direct · Smart Move Pro Operational Modules Suite (v4.0.0)
// Pure data builders + UI controller for:
//   1. Estado actual (live citywide fleet telemetry board)
//   2. Cruces de puntos de paso (checkpoint scheduled vs live/actual crossings)
//   3. Módulo vehículos (global 3-day + live vehicle directory across all lines)
//   4. Módulo personas (global 3-day + live drivers directory across all lines)
//   5. Sábana Horaria quick-launch picker & Smart Move Pro Navigation Drawer
// ============================================================================

import { formatBanderaName as formatBanderaPretty, formatStopName as formatStopNamePretty } from './text-format.js';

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
  const m = s.match(/(\d{1,2}:\d{2}(?::\d{2})?)/);
  if (m) return m[1];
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
// 2. PURE BUILDER: Cruces de puntos de paso (Scheduled vs Actual/Est Crossings)
// ----------------------------------------------------------------------------
export function buildCrucesPuntosPaso({
  model = null,
  branchIdx = 0,
  stopId = '',
  trips = [],
  dayObs = [],
  allCoches = [],
  allChoferes = [],
  liveUnits = [],
  dayKey = '',
  isToday = true,
  isFutureDay = false,
  nowSec = 0,
  buildFlotaDayAssignments = null,
  sanitizeLiveFleetAgainstSchedule = null,
  formatTimeSec = (sec) => {
    const s = ((Math.round(sec) % 86400) + 86400) % 86400;
    const hh = Math.floor(s / 3600);
    const mm = Math.floor((s % 3600) / 60);
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
  }
} = {}) {
  const branches = Array.isArray(model?.branches) ? model.branches : [];
  const safeBranchIdx = Math.max(0, Math.min(branches.length - 1, Number(branchIdx) || 0));
  const branch = branches[safeBranchIdx] || null;
  if (!branch) {
    return {
      branch: null,
      stops: [],
      quickStops: [],
      selectedStopId: '',
      selectedStopName: '',
      services: [],
      rows: [],
      kpi: { total: 0, passed: 0, upcoming: 0, withUnit: 0, onTime: 0, late: 0, ahead: 0 }
    };
  }

  const orderedStops = Array.isArray(branch.orderedStops) ? branch.orderedStops : [];
  const stops = orderedStops.map((st, idx) => {
    const rawLabel = String(st.descripcion || st.nombre || '').trim();
    const prettyLabel = formatStopNamePretty(rawLabel);
    const nombre = prettyLabel || rawLabel || String(st.id || `Parada ${idx + 1}`);
    return {
      id: String(st.id || ''),
      idx,
      nombre,
      isFirst: idx === 0,
      isLast: idx === orderedStops.length - 1
    };
  });
  // Always include final cabecera arrival checkpoint (even if end stop differs from last intermediate stop)
  const CABECERA_FIN_ID = '__cabecera_fin__';
  const lastStopLabel = stops.length > 0 ? stops[stops.length - 1].nombre : 'Cabecera final';
  stops.push({
    id: CABECERA_FIN_ID,
    idx: stops.length,
    nombre: `Llegada cabecera · ${lastStopLabel}`,
    isFirst: false,
    isLast: true,
    isCabeceraArrival: true
  });

  const validStopIds = new Set(stops.map((s) => s.id));
  const selectedStopId = validStopIds.has(String(stopId)) ? String(stopId) : stops[0]?.id || CABECERA_FIN_ID;
  const selectedStopObj = stops.find((s) => s.id === selectedStopId) || stops[0];

  const quickStops = [];
  if (stops[0]) quickStops.push({ id: stops[0].id, label: 'Salida cabecera' });
  if (orderedStops.length >= 4) {
    const mid = stops[Math.floor(orderedStops.length / 2)];
    if (mid && mid.id !== stops[0]?.id) {
      const shortMid = mid.nombre.length > 17 ? `${mid.nombre.slice(0, 16).trimEnd()}…` : mid.nombre;
      quickStops.push({ id: mid.id, label: `Centro · ${shortMid}` });
    }
  }
  quickStops.push({ id: CABECERA_FIN_ID, label: 'Llegada cabecera' });

  // Merge live units for this line onto coches so today's crossings always reflect fresh 10s GPS
  const codLinea = Number(model?.codLinea || 0);
  const mergedCoches = Array.isArray(allCoches) ? [...allCoches] : [];
  const liveByCoche = new Map();
  if (isToday && Array.isArray(liveUnits) && liveUnits.length > 0) {
    const byNum = new Map(mergedCoches.map((c) => [String(c.coche), c]));
    for (const u of liveUnits) {
      if (codLinea && Number(u.codigoLinea) !== codLinea) continue;
      const num = String(u.identificadorCoche || u.coche || '').trim();
      if (!num) continue;
      liveByCoche.set(num, u);
      const prev = byNum.get(num);
      byNum.set(num, {
        ...(prev || {}),
        coche: num,
        esAdaptado: Boolean(u.esAdaptado || prev?.esAdaptado),
        vistoHoy: true,
        enLineaAhora: true,
        lastChoferNombre: u.choferNombre || prev?.lastChoferNombre || '',
        lastChoferLegajo: u.choferLegajo || prev?.lastChoferLegajo || '',
        lastBandera: u.realBandera || u.descripcionBandera || prev?.lastBandera || '',
        lastGps: u.ultimaFechaHoraGPS || prev?.lastGps || '',
        lastLat: Number.isFinite(Number(u.rawLat ?? u.lat)) ? Number(u.rawLat ?? u.lat) : prev?.lastLat ?? null,
        lastLng: Number.isFinite(Number(u.rawLng ?? u.lng)) ? Number(u.rawLng ?? u.lng) : prev?.lastLng ?? null,
        lastDesvioRaw: u.desvio?.raw || u.desvioRaw || prev?.lastDesvioRaw || '',
        lastDesvioSec: Number(u.desvio?.seconds ?? u.desvioSec ?? prev?.lastDesvioSec) || 0,
        lastSeenAt: Math.max(Number(u.lastSeenAt) || 0, Number(prev?.lastSeenAt) || 0, Date.now()),
        lastDayKey: dayKey
      });
    }
    mergedCoches.length = 0;
    mergedCoches.push(...byNum.values());
  }

  let blockAssignMap = new Map();
  let liveMatchByCoche = new Map();
  if (!isFutureDay && typeof buildFlotaDayAssignments === 'function' && model) {
    const sanitized =
      isToday && typeof sanitizeLiveFleetAgainstSchedule === 'function'
        ? sanitizeLiveFleetAgainstSchedule(mergedCoches, Array.isArray(allChoferes) ? allChoferes : [], model, nowSec)
        : { coches: mergedCoches, choferes: Array.isArray(allChoferes) ? allChoferes : [], liveMatchByCoche: new Map() };
    liveMatchByCoche = sanitized.liveMatchByCoche || new Map();
    const built = buildFlotaDayAssignments({
      model,
      schedSummary: model.fleetSummary,
      trips: Array.isArray(trips) ? trips : [],
      dayObs: Array.isArray(dayObs) ? dayObs : [],
      allCoches: sanitized.coches,
      allChoferes: sanitized.choferes,
      dayKey,
      isToday,
      nowSec: isToday ? nowSec : 26 * 3600,
      liveMatchByCoche
    });
    blockAssignMap = built?.blockAssignMap || new Map();
  }

  const tripRecByKey = new Map();
  for (const tr of Array.isArray(trips) ? trips : []) {
    const tk = String(tr?.tripKey || '').trim();
    if (tk && !tripRecByKey.has(tk)) tripRecByKey.set(tk, tr);
  }

  const effNowSvcSec = nowSec < 3 * 3600 ? nowSec + 86400 : nowSec;
  const branchTrips =
    typeof model?.getTripsForBranch === 'function'
      ? model.getTripsForBranch(branch)
      : Array.isArray(model?.trips)
        ? model.trips.filter((t) => Number(t.branchIdx) === safeBranchIdx)
        : [];
  const selectedRawStop = orderedStops.find((s) => String(s.id || '') === selectedStopId) || null;

  const serviceSet = new Set();
  const rows = [];

  for (const trip of branchTrips) {
    let progSec = null;
    if (selectedStopId === CABECERA_FIN_ID) {
      progSec = Number.isFinite(trip.endSec) ? trip.endSec : null;
    } else if (trip.stopTimeMap instanceof Map && trip.stopTimeMap.has(selectedStopId)) {
      progSec = trip.stopTimeMap.get(selectedStopId);
    } else if (trip.rawStopTimeMap instanceof Map && trip.rawStopTimeMap.has(selectedStopId)) {
      progSec = trip.rawStopTimeMap.get(selectedStopId);
    } else if (selectedRawStop && Number.isFinite(selectedRawStop.along) && Array.isArray(trip.points) && trip.points.length >= 2) {
      // Interpolate along trip's timed polyline checkpoints for intermediate stops without explicit SOAP timing
      const targetAlong = selectedRawStop.along;
      const pts = trip.points;
      if (targetAlong <= pts[0].along) {
        progSec = pts[0].sec;
      } else if (targetAlong >= pts[pts.length - 1].along) {
        progSec = pts[pts.length - 1].sec;
      } else {
        for (let i = 0; i < pts.length - 1; i++) {
          const p0 = pts[i];
          const p1 = pts[i + 1];
          if (targetAlong >= p0.along && targetAlong <= p1.along) {
            const span = p1.along - p0.along;
            const f = span > 0 ? (targetAlong - p0.along) / span : 0;
            progSec = Math.round(p0.sec + (p1.sec - p0.sec) * f);
            break;
          }
        }
      }
    }
    if (!Number.isFinite(progSec)) continue;

    const blockId = trip.blockId || '';
    const blockInfo = blockId ? model.blockInfoById?.get(blockId) : null;
    const svcNum = Number(blockInfo?.serviceNumber || trip.serviceNumber) || 0;
    const turnoIndex = Number(blockInfo?.turnoIndex || trip.turnoIndex || 0) || 0;
    if (svcNum > 0) serviceSet.add(svcNum);

    const directRec = tripRecByKey.get(trip.tripKey) || null;
    const blockAssign = blockId ? blockAssignMap.get(blockId) : null;
    const coche = String(directRec?.coche || blockAssign?.coche || '').trim();
    const choferNombre = String(directRec?.choferNombre || blockAssign?.choferNombre || '').trim();
    const choferLegajo = String(directRec?.choferLegajo || blockAssign?.choferLegajo || '').trim();
    const esAdaptado = Boolean(directRec?.esAdaptado || blockAssign?.esAdaptado);

    const liveUnit = coche ? liveByCoche.get(coche) : null;
    const liveMatch = coche ? liveMatchByCoche.get(coche) : null;
    const isThisTripLiveNow = Boolean(
      isToday &&
        liveUnit &&
        (liveMatch?.trip?.tripKey === trip.tripKey ||
          (liveMatch?.blockInfo?.blockId && liveMatch.blockInfo.blockId === blockId && effNowSvcSec >= trip.startSec - 600 && effNowSvcSec <= trip.endSec + 1200))
    );

    const hasRecDesvio = Boolean(directRec && (directRec.desvioRaw || Number(directRec.desvioSec)));
    const useLiveDesvio = Boolean(isThisTripLiveNow && (liveUnit?.desvio?.raw || liveUnit?.desvioRaw));

    const desvioRaw = useLiveDesvio
      ? String(liveUnit.desvio?.raw || liveUnit.desvioRaw || '')
      : hasRecDesvio
        ? String(directRec.desvioRaw || '')
        : isToday && blockAssign?.enLineaAhora && effNowSvcSec >= trip.startSec - 900 && effNowSvcSec <= trip.endSec + 1500
          ? String(blockAssign.desvioRaw || '')
          : '';
    const desvioSec = useLiveDesvio
      ? Number(liveUnit.desvio?.seconds ?? liveUnit.desvioSec) || 0
      : hasRecDesvio
        ? Number(directRec.desvioSec) || 0
        : desvioRaw
          ? Number(blockAssign?.desvioSec) || 0
          : null;

    const hasRealDesvio = Boolean(desvioRaw || (Number.isFinite(desvioSec) && (useLiveDesvio || hasRecDesvio)));
    // Positive desvioSec = ahead -> crosses EARLIER (progSec - desvioSec); negative = late -> crosses LATER
    const estSec = hasRealDesvio ? progSec - (Number(desvioSec) || 0) : null;
    const refSec = Number.isFinite(estSec) ? estSec : progSec;

    let phase = 'scheduled';
    if (isFutureDay) {
      phase = 'scheduled';
    } else if (!isToday) {
      phase = 'past';
    } else if (Math.abs(refSec - effNowSvcSec) <= 240) {
      phase = 'now';
    } else if (refSec < effNowSvcSec) {
      phase = 'past';
    } else {
      phase = 'upcoming';
    }

    const desvioStatus = hasRealDesvio ? classifyDesvioStatus(desvioSec, desvioRaw) : 'unknown';

    rows.push({
      tripKey: trip.tripKey,
      codigoLinea: codLinea,
      serviceNumber: svcNum,
      turnoIndex,
      blockId,
      progSec,
      progLabel: formatTimeSec(progSec),
      estSec,
      estLabel: Number.isFinite(estSec) ? formatTimeSec(estSec) : '—',
      desvioSec: hasRealDesvio ? Number(desvioSec) || 0 : null,
      desvioRaw,
      desvioLabel: hasRealDesvio ? formatDesvioPillText(desvioSec, desvioRaw) : '—',
      desvioStatus,
      coche,
      choferNombre,
      choferLegajo,
      esAdaptado,
      phase,
      isLiveNow: isThisTripLiveNow,
      enLineaAhora: Boolean(isToday && (liveUnit || blockAssign?.enLineaAhora)),
      lat: liveUnit?.rawLat ?? liveUnit?.lat ?? directRec?.lat ?? blockAssign?.lat ?? null,
      lng: liveUnit?.rawLng ?? liveUnit?.lng ?? directRec?.lng ?? blockAssign?.lng ?? null,
      bandera: formatBanderaPretty(branch.bandera || '')
    });
  }

  rows.sort((a, b) => a.progSec - b.progSec || a.serviceNumber - b.serviceNumber);

  const kpi = {
    total: rows.length,
    passed: rows.filter((r) => r.phase === 'past').length,
    upcoming: rows.filter((r) => r.phase === 'upcoming' || r.phase === 'now').length,
    withUnit: rows.filter((r) => Boolean(r.coche || r.choferNombre)).length,
    onTime: rows.filter((r) => r.desvioStatus === 'on-time').length,
    late: rows.filter((r) => r.desvioStatus === 'late').length,
    ahead: rows.filter((r) => r.desvioStatus === 'ahead').length
  };

  return {
    branch: {
      idx: safeBranchIdx,
      bandera: formatBanderaPretty(branch.bandera || ''),
      color: branch.color || '#C80000'
    },
    stops,
    quickStops,
    selectedStopId,
    selectedStopName: selectedStopObj?.nombre || '',
    services: Array.from(serviceSet).sort((a, b) => a - b),
    rows,
    kpi
  };
}

// ----------------------------------------------------------------------------
// 3. PURE BUILDER: Módulo vehículos (Global 3-Day + Live Vehicle Directory)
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
// 4. PURE BUILDER: Módulo personas (Global 3-Day + Live Drivers Directory)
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
    activeNav: 'mapa', // 'mapa' | 'estado' | 'cruces' | 'sabana' | 'vehiculos' | 'personas' | 'eventos'
    activeModule: null, // null | 'estado' | 'cruces' | 'vehiculos' | 'personas' | 'sabana'
    tabTitle: 'Direct',
    loading: false,
    refreshTimerId: null,
    bundleData: null,
    bundleSavedAt: 0,
    bundleIsFallback: false,
    bundleIsOffline: false,
    liveUnits: [],
    // Estado actual filters
    estadoQuery: '',
    estadoLine: 'ALL',
    estadoStatus: 'all',
    // Cruces filters
    crucesCodLinea: 0,
    crucesBranchIdx: 0,
    crucesStopId: '',
    crucesDayOffset: 0, // -2 .. 0 .. +7
    crucesService: 'ALL',
    crucesModel: null,
    crucesLineData: null,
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
    cruces: 'Cruces de paso',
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
    updateDrawerBadges();
  }

  async function loadCrucesData({ forceLine = false } = {}) {
    const lineas = deps.getLineas?.() || [];
    if (!modState.crucesCodLinea && lineas.length > 0) {
      const activeCod = deps.getActiveLineCode?.();
      modState.crucesCodLinea = activeCod || Number(lineas[0].codigo) || 351;
    }
    const cod = Number(modState.crucesCodLinea);
    if (!cod) return;

    const todayKey = deps.getArgentinaDayKey();
    const targetDayKey = deps.shiftDayKey(todayKey, modState.crucesDayOffset);
    const targetTipo = deps.getTipoDiaForDayKey(targetDayKey);

    const [schedSummary, lineRes] = await Promise.all([
      deps.computeLineScheduledFleetSummary(cod, targetTipo, targetDayKey),
      modState.crucesDayOffset > 0
        ? Promise.resolve(null)
        : deps.api.flotaLinea(cod, modState.crucesDayOffset === 0 ? '' : targetDayKey, {
            live: modState.crucesDayOffset === 0
          }).catch(() => null)
    ]);

    modState.crucesModel = schedSummary?._model || null;
    if (modState.crucesModel) modState.crucesModel.codLinea = cod;
    modState.crucesLineData = lineRes?.data || null;
    if (lineRes) {
      modState.bundleIsOffline = Boolean(lineRes.isOfflineCache);
      modState.bundleIsFallback = Boolean(lineRes.isServerFallback && !lineRes.isOfflineCache);
      modState.bundleSavedAt = Number(lineRes.savedAt) || Date.now();
    }
    // Validate branchIdx
    const brCount = modState.crucesModel?.branches?.length || 0;
    if (modState.crucesBranchIdx >= brCount) modState.crucesBranchIdx = 0;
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
    else if (modState.activeModule === 'cruces') renderCrucesPuntosPaso();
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

  function renderCrucesPuntosPaso() {
    const lineas = deps.getLineas?.() || [];
    const todayKey = deps.getArgentinaDayKey();
    const targetDayKey = deps.shiftDayKey(todayKey, modState.crucesDayOffset);
    const navInfo = deps.formatDayNavLabel(targetDayKey, todayKey, modState.crucesDayOffset);
    const isToday = modState.crucesDayOffset === 0;
    const isFutureDay = modState.crucesDayOffset > 0;
    const ld = modState.crucesLineData || {};

    const built = buildCrucesPuntosPaso({
      model: modState.crucesModel,
      branchIdx: modState.crucesBranchIdx,
      stopId: modState.crucesStopId,
      trips: isToday ? ld.todayTrips || [] : ld.dayTrips || [],
      dayObs: ld.dayObs || [],
      allCoches: ld.coches || [],
      allChoferes: ld.choferes || [],
      liveUnits: modState.liveUnits,
      dayKey: targetDayKey,
      isToday,
      isFutureDay,
      nowSec: deps.getArgentinaSecOfDay(),
      buildFlotaDayAssignments: deps.buildFlotaDayAssignments,
      sanitizeLiveFleetAgainstSchedule: deps.sanitizeLiveFleetAgainstSchedule,
      formatTimeSec: deps.formatScheduledSec
    });

    modState.crucesStopId = built.selectedStopId;
    const shortNavMain = String(navInfo.main || '').replace(/^Hoy\s*·\s*/i, '');
    renderStatusSubtitle(`${shortNavMain} · ${navInfo.tipoLabel}`);

    const filteredRows =
      modState.crucesService === 'ALL'
        ? built.rows
        : built.rows.filter((r) => String(r.serviceNumber) === String(modState.crucesService));

    const targets = [];
    let nowAnchorDone = false;
    const tableRowsHtml =
      filteredRows.length === 0
        ? `<div class="pro-empty-state">No hay cruces programados para este punto de paso y filtro.</div>`
        : filteredRows
            .map((r) => {
              const idx = targets.length;
              targets.push({ kind: 'cruce', row: r });
              const phaseBadge =
                r.phase === 'now'
                  ? `<span class="pro-phase-pill is-now">EN PUNTO</span>`
                  : r.phase === 'upcoming'
                    ? `<span class="pro-phase-pill is-upcoming">PRÓXIMO</span>`
                    : r.phase === 'past'
                      ? `<span class="pro-phase-pill is-past">PASÓ</span>`
                      : `<span class="pro-phase-pill is-sched">PROG.</span>`;
              const anchorAttr =
                !nowAnchorDone && (r.phase === 'now' || r.phase === 'upcoming')
                  ? ((nowAnchorDone = true), ' id="pro-cruces-now-row"')
                  : '';
              const unitHtml =
                r.coche || r.choferNombre
                  ? `<div class="pro-cruce-unit">${r.coche ? `<span class="pro-car-num-sm">#${esc(r.coche)}</span>` : ''}${r.esAdaptado ? ' ♿' : ''}<span class="pro-cruce-driver">${esc(r.choferNombre || '')}</span></div>`
                  : `<div class="pro-cruce-unit is-empty">${isFutureDay ? 'Programado' : 'Sin registro'}</div>`;
              return `
                <button type="button" class="pro-cruce-row is-${esc(r.phase)}${r.isLiveNow ? ' is-live-match' : ''}" data-pro-click="${idx}"${anchorAttr}>
                  <div class="pro-cruce-col-time">
                    <span class="pro-cruce-prog">${esc(r.progLabel)}</span>
                    <span class="pro-cruce-est">${r.estLabel !== '—' ? `Est. ${esc(r.estLabel)}` : '—'}</span>
                  </div>
                  <div class="pro-cruce-col-mid">
                    <div class="pro-cruce-meta-top">
                      <span class="pro-meta-chip">S${r.serviceNumber}${r.turnoIndex ? ` · T${r.turnoIndex}` : ''}</span>
                      ${phaseBadge}
                    </div>
                    ${unitHtml}
                  </div>
                  <div class="pro-cruce-col-desv">
                    <span class="pro-desvio-badge is-${esc(r.desvioStatus)}">${esc(r.desvioLabel)}</span>
                  </div>
                </button>
              `;
            })
            .join('');

    modState.clickItems = targets;

    const branches = modState.crucesModel?.branches || [];
    const lineOpts = lineas
      .map(
        (l) =>
          `<option value="${esc(l.codigo)}"${Number(l.codigo) === Number(modState.crucesCodLinea) ? ' selected' : ''}>Línea ${esc(l.descripcion)}</option>`
      )
      .join('');
    const branchOpts = branches
      .map(
        (b, i) =>
          `<option value="${i}"${i === modState.crucesBranchIdx ? ' selected' : ''}>${esc(formatBanderaPretty(b.bandera || `Ramal ${i + 1}`))}</option>`
      )
      .join('');
    const stopOpts = built.stops
      .map(
        (s) =>
          `<option value="${esc(s.id)}"${s.id === built.selectedStopId ? ' selected' : ''}>${s.isFirst ? '⚑ ' : s.isCabeceraArrival ? '🏁 ' : `${s.idx + 1}. `}${esc(s.nombre)}</option>`
      )
      .join('');

    moduleBody.innerHTML = `
      <div class="pro-cruces-controls">
        <div class="pro-day-nav">
          <button type="button" id="pro-cruces-prev" class="pro-day-btn" ${modState.crucesDayOffset <= -2 ? 'disabled' : ''} aria-label="Día anterior">‹</button>
          <button type="button" id="pro-cruces-today" class="pro-day-center">
            <strong>${esc(navInfo.main)}</strong>
            <span>${esc(navInfo.tipoLabel)} · ${built.kpi.total} cruces</span>
          </button>
          <button type="button" id="pro-cruces-next" class="pro-day-btn" ${modState.crucesDayOffset >= 7 ? 'disabled' : ''} aria-label="Día siguiente">›</button>
        </div>
        <div class="pro-select-grid">
          <label class="pro-field">
            <span>Línea</span>
            <select id="pro-cruces-line" class="pro-select">${lineOpts}</select>
          </label>
          <label class="pro-field">
            <span>Bandera / Sentido</span>
            <select id="pro-cruces-branch" class="pro-select">${branchOpts}</select>
          </label>
        </div>
        <label class="pro-field">
          <span>Punto de paso (parada / cabecera)</span>
          <select id="pro-cruces-stop" class="pro-select">${stopOpts}</select>
        </label>
        <div class="pro-chip-row">
          ${built.quickStops
            .map(
              (qs) =>
                `<button type="button" class="pro-filter-chip ${qs.id === built.selectedStopId ? 'active' : ''}" data-cruces-qstop="${esc(qs.id)}">${esc(qs.label)}</button>`
            )
            .join('')}
          ${isToday ? `<button type="button" id="pro-cruces-jump-now" class="pro-filter-chip is-accent">● Ir a ahora</button>` : ''}
        </div>
        ${
          built.services.length > 1
            ? `<div class="pro-chip-row">
                <button type="button" class="pro-filter-chip ${modState.crucesService === 'ALL' ? 'active' : ''}" data-cruces-srv="ALL">Todos</button>
                ${built.services
                  .map(
                    (s) =>
                      `<button type="button" class="pro-filter-chip ${String(modState.crucesService) === String(s) ? 'active' : ''}" data-cruces-srv="${s}">Srv ${s}</button>`
                  )
                  .join('')}
              </div>`
            : ''
        }
      </div>
      <div class="pro-kpi-strip">
        <div class="pro-kpi-card"><strong>${built.kpi.total}</strong><span>Cruces</span></div>
        <div class="pro-kpi-card is-ok"><strong>${built.kpi.onTime}</strong><span>En hora</span></div>
        <div class="pro-kpi-card is-late"><strong>${built.kpi.late}</strong><span>Atraso</span></div>
        <div class="pro-kpi-card is-crimson"><strong>${built.kpi.withUnit}</strong><span>Con coche</span></div>
      </div>
      <div class="pro-table-head">
        <span>Prog. / Est.</span>
        <span>Servicio · Coche · Chofer</span>
        <span>Desvío</span>
      </div>
      <div class="pro-list-wrap">${tableRowsHtml}</div>
    `;

    moduleBody.querySelector('#pro-cruces-prev')?.addEventListener('click', async () => {
      if (modState.crucesDayOffset <= -2) return;
      modState.crucesDayOffset--;
      modState.loading = true;
      renderActiveModule();
      await loadCrucesData();
      modState.loading = false;
      renderActiveModule();
    });
    moduleBody.querySelector('#pro-cruces-next')?.addEventListener('click', async () => {
      if (modState.crucesDayOffset >= 7) return;
      modState.crucesDayOffset++;
      modState.loading = true;
      renderActiveModule();
      await loadCrucesData();
      modState.loading = false;
      renderActiveModule();
    });
    moduleBody.querySelector('#pro-cruces-today')?.addEventListener('click', async () => {
      if (modState.crucesDayOffset === 0) return;
      modState.crucesDayOffset = 0;
      modState.loading = true;
      renderActiveModule();
      await loadCrucesData();
      modState.loading = false;
      renderActiveModule();
    });
    moduleBody.querySelector('#pro-cruces-line')?.addEventListener('change', async (e) => {
      modState.crucesCodLinea = Number(e.target.value);
      modState.crucesBranchIdx = 0;
      modState.crucesStopId = '';
      modState.crucesService = 'ALL';
      modState.loading = true;
      renderActiveModule();
      await loadCrucesData({ forceLine: true });
      modState.loading = false;
      renderActiveModule();
    });
    moduleBody.querySelector('#pro-cruces-branch')?.addEventListener('change', (e) => {
      modState.crucesBranchIdx = Number(e.target.value) || 0;
      modState.crucesStopId = '';
      renderCrucesPuntosPaso();
    });
    moduleBody.querySelector('#pro-cruces-stop')?.addEventListener('change', (e) => {
      modState.crucesStopId = e.target.value;
      renderCrucesPuntosPaso();
    });
    moduleBody.querySelectorAll('[data-cruces-qstop]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.crucesStopId = b.dataset.crucesQstop;
        renderCrucesPuntosPaso();
      });
    });
    moduleBody.querySelectorAll('[data-cruces-srv]').forEach((b) => {
      b.addEventListener('click', () => {
        modState.crucesService = b.dataset.crucesSrv;
        renderCrucesPuntosPaso();
      });
    });
    moduleBody.querySelector('#pro-cruces-jump-now')?.addEventListener('click', () => {
      moduleBody.querySelector('#pro-cruces-now-row')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }

  function renderModuloVehiculos() {
    const { rows, kpi } = buildGlobalVehiclesDirectory({
      bundleData: modState.bundleData,
      liveUnits: modState.liveUnits,
      lineas: deps.getLineas?.() || [],
      getLineColor: deps.getLineColor
    });

    renderStatusSubtitle(`${kpi.total} coches (3d)`);

    const normQ = normSearch(modState.vehQuery);
    let filtered = rows.filter((r) => {
      if (modState.vehLine !== 'ALL' && String(r.codigoLinea) !== String(modState.vehLine)) return false;
      if (modState.vehStatus === 'online' && !r.enLineaAhora) return false;
      if (modState.vehStatus === 'today' && !r.vistoHoy) return false;
      if (modState.vehStatus === 'adapted' && !r.esAdaptado) return false;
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
                  : `<span class="pro-status-pill is-hist">Últ. 3d</span>`;
              const otherHtml = r.otherLines.length
                ? `<span class="pro-meta-chip">+ ${esc(r.otherLines.join(', '))}</span>`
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
                    <button type="button" class="pro-act-btn" data-pro-act="profile" data-pro-click="${idx}">Ficha 3d</button>
                    <button type="button" class="pro-act-btn ${isFav ? 'is-fav' : ''}" data-pro-act="fav-car" data-pro-click="${idx}">${isFav ? '★ Siguiendo' : '☆ Seguir'}</button>
                  </div>
                </div>
              `;
            })
            .join('');

    modState.clickItems = targets;

    moduleBody.innerHTML = `
      <div class="pro-kpi-strip">
        <div class="pro-kpi-card"><strong>${kpi.total}</strong><span>Total 3d</span></div>
        <div class="pro-kpi-card is-crimson"><strong>${kpi.online}</strong><span>En línea</span></div>
        <div class="pro-kpi-card is-ok"><strong>${kpi.seenToday}</strong><span>Hoy</span></div>
        <div class="pro-kpi-card is-ahead"><strong>${kpi.adapted}</strong><span>♿ Adapt.</span></div>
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

    renderStatusSubtitle(`${kpi.total} choferes (3d)`);

    const normQ = normSearch(modState.perQuery);
    let filtered = rows.filter((r) => {
      if (modState.perLine !== 'ALL' && String(r.codigoLinea) !== String(modState.perLine)) return false;
      if (modState.perStatus === 'online' && !r.enLineaAhora) return false;
      if (modState.perStatus === 'today' && !r.vistoHoy) return false;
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
                  : `<span class="pro-status-pill is-hist">Últ. 3d</span>`;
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
                      ${r.serviceNumber ? `<span class="pro-meta-chip">Srv ${r.serviceNumber}${r.turnoIndex ? ` · T${r.turnoIndex}` : ''}</span>` : ''}
                      ${r.desvioRaw ? `<span class="pro-desvio-badge is-${esc(r.desvioStatus)}">${esc(r.desvioRaw)}</span>` : ''}
                    </div>
                    <div class="pro-row-bandera">${esc(r.bandera || `Línea ${r.lineName}`)}${r.gpsClock ? ` · ${esc(r.gpsClock)}` : ''}</div>
                  </div>
                  <div class="pro-entity-actions">
                    ${r.lat != null && r.lng != null ? `<button type="button" class="pro-act-btn is-primary" data-pro-act="map" data-pro-click="${idx}">Ver en mapa</button>` : ''}
                    <button type="button" class="pro-act-btn" data-pro-act="profile" data-pro-click="${idx}">Ficha 3d</button>
                    <button type="button" class="pro-act-btn ${isFav ? 'is-fav' : ''}" data-pro-act="fav-driver" data-pro-click="${idx}">${isFav ? '★ Siguiendo' : '☆ Seguir'}</button>
                  </div>
                </div>
              `;
            })
            .join('');

    modState.clickItems = targets;

    moduleBody.innerHTML = `
      <div class="pro-kpi-strip">
        <div class="pro-kpi-card"><strong>${kpi.total}</strong><span>Choferes 3d</span></div>
        <div class="pro-kpi-card is-crimson"><strong>${kpi.online}</strong><span>En línea</span></div>
        <div class="pro-kpi-card is-ok"><strong>${kpi.seenToday}</strong><span>Hoy</span></div>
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
            ['today', `Hoy (${kpi.seenToday})`]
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
      if (kind === 'cruces') await loadCrucesData({ forceLine: false });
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
        if (modState.activeModule === 'cruces' && modState.crucesDayOffset === 0) {
          await loadCrucesData({ forceLine: false });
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

    if (item.kind === 'cruce') {
      const r = item.row;
      if (!r.coche && !r.choferNombre) return;
      if (r.enLineaAhora && r.lat != null && r.lng != null) {
        closeProModule({ focusMap: true });
        deps.focusUnitOnMap?.({
          codigoLinea: r.codigoLinea,
          coche: r.coche,
          choferNombre: r.choferNombre,
          choferLegajo: r.choferLegajo,
          esAdaptado: r.esAdaptado,
          lat: r.lat,
          lng: r.lng,
          bandera: r.bandera,
          desvioRaw: r.desvioRaw,
          desvioSec: r.desvioSec,
          enLineaAhora: true
        });
      } else if (r.coche) {
        deps.openProfile?.({ type: 'coche', coche: r.coche, codigoLinea: r.codigoLinea });
      }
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
      if (modState.activeModule === 'cruces') await loadCrucesData({ forceLine: true });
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
      } else if (dest === 'estado' || dest === 'cruces' || dest === 'vehiculos' || dest === 'personas' || dest === 'sabana' || dest === 'eventos') {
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
