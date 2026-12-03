// ============================================================================
// Direct · Motor Inteligente de Patrones y Predicción a 14 Días (v4.1.0)
// Analiza el historial de 14 días (coches, choferes, turnos, servicios y relevos)
// para:
//   1. Detectar turno fijo de cada chofer (Mañana / Tarde / Cortado / Noche)
//   2. Detectar rotación de servicios vs servicio fijo
//   3. Reconocer choferes comodines (multi-línea y de línea)
//   4. Reconocer coches comodines (multi-línea sin pareja fija de 2 choferes)
//   5. Predecir francos (racha consecutiva + ciclo rotativo + día semanal + feriados)
//   6. Predecir plan de trabajo inteligente (Resto de hoy y Mañana):
//      qué chofer inicia cada servicio, quién releva al chofer actual y qué coche usa (%)
// ============================================================================

import { getCalendarTipoDiaWithHolidays, getHolidayInfo } from './holidays.js';

export const PATTERN_HISTORY_DAYS = 14;

const DOW_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const DOW_LONG = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const DOW_PLURAL = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];

const INVALID_DRIVER_TOKENS = new Set([
  '',
  '-',
  '--',
  '—',
  '0',
  'S/D',
  'SD',
  'N/A',
  'SIN CHOFER',
  'NO ASIGNADO',
  'DESCONOCIDO',
  'SIN ASIGNAR',
  'NINGUNO',
  'NULL',
  'UNDEFINED',
  '_CAR'
]);

const SHIFT_LABELS = {
  manana: 'Mañana',
  tarde: 'Tarde',
  cortado: 'Cortado',
  noche: 'Noche',
  mixto: 'Mixto'
};

export function shiftDayKeyIso(dayKey, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  if (!m) return String(dayKey || '');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function dayKeyDiff(fromDayKey, toDayKey) {
  const m1 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(fromDayKey || ''));
  const m2 = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(toDayKey || ''));
  if (!m1 || !m2) return 0;
  const t1 = Date.UTC(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const t2 = Date.UTC(Number(m2[1]), Number(m2[2]) - 1, Number(m2[3]));
  return Math.round((t2 - t1) / 86400000);
}

export function dayKeyToDow(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  if (!m) return 1;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0)).getUTCDay();
}

export function getArgentinaServiceDayKey(nowMs = Date.now()) {
  const d = new Date(nowMs - 6 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function getArgentinaServiceSecNow(nowMs = Date.now()) {
  const art = new Date(nowMs - 3 * 3600 * 1000);
  const s = art.getUTCHours() * 3600 + art.getUTCMinutes() * 60 + art.getUTCSeconds();
  return s < 3 * 3600 ? s + 86400 : s;
}

function normDriverText(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

function cleanLegajo(raw = '') {
  const s = String(raw || '').trim().toUpperCase().replace(/^LEG:/, '').replace(/^0+$/, '');
  if (!s || INVALID_DRIVER_TOKENS.has(s)) return '';
  return s;
}

function parseGpsServiceSec(raw = '') {
  const m = String(raw || '').trim().match(/(?:^|\s|T)(\d{1,2}):(\d{2})(?::(\d{2}))?(?=$|\s|\.|Z|[+-])/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const ss = parseInt(m[3] || '0', 10);
  if (hh > 23 || mm > 59 || ss > 59) return null;
  const s = hh * 3600 + mm * 60 + ss;
  return s < 3 * 3600 ? s + 86400 : s;
}

function msToServiceSec(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return null;
  const art = new Date(n - 3 * 3600 * 1000);
  const s = art.getUTCHours() * 3600 + art.getUTCMinutes() * 60 + art.getUTCSeconds();
  return s < 3 * 3600 ? s + 86400 : s;
}

function parseTripKeyServiceSec(tripKey = '') {
  const idx = String(tripKey || '').lastIndexOf('@');
  if (idx < 0) return null;
  return parseGpsServiceSec(String(tripKey).slice(idx + 1));
}

function sigmoid(x) {
  if (x >= 12) return 0.99999;
  if (x <= -12) return 0.00001;
  return 1 / (1 + Math.exp(-x));
}

function logit(p) {
  const clamped = Math.max(0.02, Math.min(0.98, p));
  return Math.log(clamped / (1 - clamped));
}

function formatSecHHMM(sec) {
  if (!Number.isFinite(sec)) return '';
  const s = ((Math.round(sec) % 86400) + 86400) % 86400;
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function classifyShiftFromTimes({
  firstSec = null,
  lastSec = null,
  turnoIndex = 0,
  isCortado = false,
  tipoDia = 'habil'
} = {}) {
  if (isCortado) return 'cortado';
  const f = Number.isFinite(firstSec) ? firstSec : Number.isFinite(lastSec) ? lastSec : null;
  const l = Number.isFinite(lastSec) ? lastSec : f;
  if (f !== null && l !== null) {
    const span = Math.max(0, l - f);
    const mid = (f + l) / 2;
    // Weekday split shift (morning + evening with >10.5h total span)
    if (tipoDia === 'habil' && f < 11.25 * 3600 && l >= 18.75 * 3600 && span >= 10.5 * 3600) {
      return 'cortado';
    }
    if (turnoIndex === 1 && f < 12.75 * 3600) return 'manana';
    if (turnoIndex >= 2 && l >= 14 * 3600) return f >= 20.5 * 3600 ? 'noche' : 'tarde';
    if (f >= 20.5 * 3600) return 'noche';
    if (f < 11.25 * 3600 && l <= 16.5 * 3600) return 'manana';
    if (f >= 11.25 * 3600 || mid >= 14.25 * 3600) return 'tarde';
    return mid < 13.75 * 3600 ? 'manana' : 'tarde';
  }
  if (turnoIndex === 1) return 'manana';
  if (turnoIndex >= 2) return 'tarde';
  return 'manana';
}

export function classifyScheduleBlockShift(blockInfo) {
  if (!blockInfo) return 'manana';
  if (blockInfo.isCortado || blockInfo.resumesFromCortado) return 'cortado';
  const start = Number(blockInfo.startSec);
  const turnoIdx = Number(blockInfo.turnoIndex) || 1;
  if (Number.isFinite(start)) {
    if (start >= 20.5 * 3600) return 'noche';
    if (turnoIdx >= 2 || start >= 11.5 * 3600) return 'tarde';
    return 'manana';
  }
  return turnoIdx >= 2 ? 'tarde' : 'manana';
}

function getShiftCompatibility(driverShiftProfile, blockShift) {
  if (!driverShiftProfile) return 0.5;
  const dom = driverShiftProfile.dominantShift || 'manana';
  const cons = (driverShiftProfile.shiftConsistencyPct || 75) / 100;
  const counts = driverShiftProfile.counts || {};
  const total = Math.max(1, (counts.manana || 0) + (counts.tarde || 0) + (counts.cortado || 0) + (counts.noche || 0));
  const empShare = (counts[blockShift] || 0) / total;

  if (blockShift === 'cortado') {
    if (dom === 'cortado') return 1.0;
    if (empShare > 0) return 0.65 + empShare * 0.35;
    return dom === 'manana' ? 0.55 : 0.42;
  }
  if (blockShift === 'noche') {
    if (dom === 'noche') return 1.0;
    if (dom === 'tarde') return 0.72;
    return 0.14;
  }
  if (dom === blockShift) {
    return 0.82 + cons * 0.18; // 0.82..1.00
  }
  if (dom === 'cortado') {
    return 0.58;
  }
  if (dom === 'noche' && blockShift === 'tarde') {
    return 0.65;
  }
  // Strong domain rule: morning drivers almost NEVER switch to afternoon and vice versa!
  if (empShare >= 0.25) return 0.35 + empShare * 0.4;
  return cons >= 0.85 ? 0.05 : 0.15;
}

function detectDriverServicePattern(serviceRecords = [], lineTotalServices = 0) {
  const valid = serviceRecords
    .filter((r) => Number(r.serviceNum) > 0 && /^\d{4}-\d{2}-\d{2}$/.test(r.dayKey))
    .sort((a, b) => a.dayKey.localeCompare(b.dayKey));

  // Collapse to one primary service per day
  const byDay = new Map();
  for (const r of valid) {
    const prev = byDay.get(r.dayKey);
    if (!prev || (r.weight || 1) >= (prev.weight || 1)) {
      byDay.set(r.dayKey, r);
    }
  }
  const seq = Array.from(byDay.values()).sort((a, b) => a.dayKey.localeCompare(b.dayKey));
  if (seq.length === 0) {
    return {
      kind: 'insuficiente',
      fixedServiceNum: 0,
      cycleStep: 0,
      cycleMode: 'none',
      cycleAccuracyPct: 0,
      lastServiceNum: 0,
      lastServiceDayKey: '',
      distinctServices: [],
      serviceFreqs: new Map(),
      label: 'Sin historial de servicios'
    };
  }

  const freqMap = new Map();
  let maxSrvSeen = 0;
  for (const r of seq) {
    const s = Number(r.serviceNum);
    freqMap.set(s, (freqMap.get(s) || 0) + 1);
    if (s > maxSrvSeen) maxSrvSeen = s;
  }
  const N = Math.max(Number(lineTotalServices) || 0, maxSrvSeen);
  const distinctServices = Array.from(freqMap.keys()).sort((a, b) => a - b);
  let topSrv = 0;
  let topCnt = 0;
  for (const [s, cnt] of freqMap.entries()) {
    if (cnt > topCnt) {
      topSrv = s;
      topCnt = cnt;
    }
  }
  const last = seq[seq.length - 1];

  if (seq.length === 1) {
    return {
      kind: 'insuficiente',
      fixedServiceNum: 0,
      cycleStep: 0,
      cycleMode: 'none',
      cycleAccuracyPct: 0,
      lastServiceNum: last.serviceNum,
      lastServiceDayKey: last.dayKey,
      distinctServices,
      serviceFreqs: freqMap,
      label: `Último: Srv ${last.serviceNum} (en aprendizaje)`
    };
  }

  // 1) Fixed-service exception (rare domain rule: drivers rotate services daily, so require >=4 days & >=78% on 1 service!)
  const topShare = topCnt / seq.length;
  if (seq.length >= 4 && topShare >= 0.78) {
    return {
      kind: 'fijo',
      fixedServiceNum: topSrv,
      cycleStep: 0,
      cycleMode: 'fixed',
      cycleAccuracyPct: Math.round(topShare * 100),
      lastServiceNum: last.serviceNum,
      lastServiceDayKey: last.dayKey,
      distinctServices,
      serviceFreqs: freqMap,
      label: `Servicio fijo (Srv ${topSrv} · ${topCnt}/${seq.length}d)`
    };
  }
  if (seq.length < 4 && topCnt === seq.length) {
    return {
      kind: 'insuficiente',
      fixedServiceNum: 0,
      cycleStep: 0,
      cycleMode: 'none',
      cycleAccuracyPct: 0,
      lastServiceNum: last.serviceNum,
      lastServiceDayKey: last.dayKey,
      distinctServices,
      serviceFreqs: freqMap,
      label: `Últimos ${seq.length}d en Srv ${topSrv} (en aprendizaje)`
    };
  }

  // 2) Cyclic step rotation detection (both workday-step & calendar-day-step mod N)
  if (N >= 2 && seq.length >= 3) {
    const normSignedStep = (rawDelta, modN) => {
      const m = ((rawDelta % modN) + modN) % modN;
      if (m === 0) return 0;
      return m <= Math.floor(modN / 2) ? m : m - modN;
    };

    const workStepCounts = new Map();
    const calStepCounts = new Map();
    let totalTransitions = 0;

    for (let i = 1; i < seq.length; i++) {
      const prev = seq[i - 1];
      const cur = seq[i];
      const dDays = Math.max(1, dayKeyDiff(prev.dayKey, cur.dayKey));
      if (dDays > 4) continue; // Ignore long vacation gaps
      totalTransitions++;
      const wStep = normSignedStep(cur.serviceNum - prev.serviceNum, N);
      if (wStep !== 0) workStepCounts.set(wStep, (workStepCounts.get(wStep) || 0) + 1);

      // Test calendar-day step candidates (+1, -1)
      for (const candStep of [1, -1]) {
        const expected = ((((prev.serviceNum - 1) + candStep * dDays) % N) + N) % N + 1;
        if (expected === cur.serviceNum) {
          calStepCounts.set(candStep, (calStepCounts.get(candStep) || 0) + 1);
        }
      }
    }

    if (totalTransitions >= 2) {
      let bestWork = { step: 0, count: 0 };
      for (const [st, cnt] of workStepCounts.entries()) {
        if (cnt > bestWork.count) bestWork = { step: st, count: cnt };
      }
      let bestCal = { step: 0, count: 0 };
      for (const [st, cnt] of calStepCounts.entries()) {
        if (cnt > bestCal.count) bestCal = { step: st, count: cnt };
      }
      const workAcc = bestWork.count / totalTransitions;
      const calAcc = bestCal.count / totalTransitions;

      if (Math.max(workAcc, calAcc) >= 0.58 && Math.max(bestWork.count, bestCal.count) >= 2) {
        const useCal = calAcc > workAcc;
        const step = useCal ? bestCal.step : bestWork.step;
        const acc = Math.round((useCal ? calAcc : workAcc) * 100);
        const sign = step > 0 ? `+${step}` : String(step);
        return {
          kind: 'ciclico',
          fixedServiceNum: 0,
          cycleStep: step,
          cycleMode: useCal ? 'calendar' : 'workday',
          cycleAccuracyPct: acc,
          lastServiceNum: last.serviceNum,
          lastServiceDayKey: last.dayKey,
          distinctServices,
          serviceFreqs: freqMap,
          label: `Rotación cíclica (${sign} srv/día · ${acc}%)`
        };
      }
    }
  }

  return {
    kind: 'rotativo',
    fixedServiceNum: 0,
    cycleStep: 0,
    cycleMode: 'variable',
    cycleAccuracyPct: 0,
    lastServiceNum: last.serviceNum,
    lastServiceDayKey: last.dayKey,
    distinctServices,
    serviceFreqs: freqMap,
    label: `Rotación variable (${distinctServices.length} servicios)`
  };
}

function scoreServiceMatchForDriver(servicePattern, candidateSrv, targetDayKey, totalServices, workedYesterdaySrv = 0) {
  if (!servicePattern || !candidateSrv || totalServices <= 0) return { score: 0.5, reason: '' };
  const N = Math.max(1, totalServices);

  if (servicePattern.kind === 'fijo' && servicePattern.fixedServiceNum > 0) {
    if (servicePattern.fixedServiceNum === candidateSrv) {
      return {
        score: 1.0,
        reason: `Servicio fijo habitual (Srv ${candidateSrv})`
      };
    }
    return { score: 0.18, reason: '' };
  }

  if (servicePattern.kind === 'ciclico' && servicePattern.lastServiceNum > 0 && servicePattern.cycleStep !== 0) {
    const gap = Math.max(1, dayKeyDiff(servicePattern.lastServiceDayKey, targetDayKey));
    const steps = servicePattern.cycleMode === 'calendar' ? gap : 1;
    const expected = ((((servicePattern.lastServiceNum - 1) + servicePattern.cycleStep * steps) % N) + N) % N + 1;
    if (expected === candidateSrv) {
      return {
        score: 0.96,
        reason: `Rotación S${servicePattern.lastServiceNum} → S${candidateSrv}`
      };
    }
    // Near neighbor (+/-1 from expected) gets small partial credit
    const altExpected = ((((servicePattern.lastServiceNum - 1) + servicePattern.cycleStep) % N) + N) % N + 1;
    if (altExpected === candidateSrv) {
      return {
        score: 0.72,
        reason: `Rotación probable S${servicePattern.lastServiceNum} → S${candidateSrv}`
      };
    }
    return { score: 0.34, reason: '' };
  }

  // Variable rotation: drivers usually don't repeat yesterday's exact service when N >= 2
  const recentSrv = workedYesterdaySrv || (dayKeyDiff(servicePattern.lastServiceDayKey, targetDayKey) === 1 ? servicePattern.lastServiceNum : 0);
  if (N >= 2 && recentSrv > 0 && recentSrv === candidateSrv) {
    return { score: 0.36, reason: '' };
  }
  const freq = servicePattern.serviceFreqs?.get(candidateSrv) || 0;
  const totalFreq = Array.from(servicePattern.serviceFreqs?.values() || []).reduce((a, b) => a + b, 0);
  const empBoost = totalFreq > 0 ? Math.min(0.22, (freq / totalFreq) * 0.35) : 0;
  const nonRepeatBonus = N >= 2 && recentSrv > 0 && recentSrv !== candidateSrv ? 0.12 : 0;
  return {
    score: Math.min(0.86, 0.54 + empBoost + nonRepeatBonus),
    reason: recentSrv > 0 && recentSrv !== candidateSrv ? `Rotación (últ. S${recentSrv})` : ''
  };
}

/**
 * Predicts the probability (0..98%) that a driver will have a FRANCO (day off) on `targetDayKey`,
 * combining:
 *  - Live/same-day confirmation (worked today => 0%; morning driver unseen past 13:00 => ~90%)
 *  - Consecutive working-day streak pressure (6+ days in a row strongly predicts rest day)
 *  - Exact periodic franco cycle detector (5d, 6d, 7d, 8d cycles over 14-day window)
 *  - Same weekday (Dow) historical off rate
 *  - Day-type (habil/vacaciones/sabado/domingo/feriado) fleet contraction rate
 */
export function predictDriverFranco(
  driverProfile,
  targetDayKey,
  { todayKey = '', nowSec = 0, observedValidDays = 1 } = {}
) {
  if (!driverProfile || !/^\d{4}-\d{2}-\d{2}$/.test(String(targetDayKey || ''))) {
    return {
      probabilityPct: 18,
      isLikelyFranco: false,
      confidence: 'baja',
      consecutiveWorkDays: 0,
      daysSinceLastFranco: null,
      detectedCycleDays: null,
      reasons: ['Datos insuficientes']
    };
  }

  const effToday = todayKey || getArgentinaServiceDayKey();
  const isToday = targetDayKey === effToday;
  const effNowSec = nowSec > 0 ? (nowSec < 3 * 3600 ? nowSec + 86400 : nowSec) : getArgentinaServiceSecNow();
  const cal = Array.isArray(driverProfile.calendar14d) ? driverProfile.calendar14d : [];
  const domShift = driverProfile.shiftProfile?.dominantShift || 'manana';
  const shiftCons = driverProfile.shiftProfile?.shiftConsistencyPct || 75;

  // 1) Immediate live confirmation on TODAY
  if (isToday && driverProfile.workedToday) {
    return {
      probabilityPct: 0,
      isLikelyFranco: false,
      confidence: 'alta',
      consecutiveWorkDays: driverProfile.consecutiveWorkDays || 1,
      daysSinceLastFranco: driverProfile.daysSinceLastFranco ?? null,
      detectedCycleDays: driverProfile.detectedFrancoCycleDays ?? null,
      reasons: [driverProfile.enLineaAhora ? 'En línea ahora' : 'Ya registró actividad hoy']
    };
  }

  const targetDow = dayKeyToDow(targetDayKey);
  const targetTipoInfo = getCalendarTipoDiaWithHolidays(targetDayKey);
  const targetTipo = targetTipoInfo?.tipo || 'habil';
  const targetHoliday = targetTipoInfo?.holiday || getHolidayInfo(targetDayKey) || null;

  // Compute consecutive work streak right BEFORE targetDayKey
  const beforeTarget = cal.filter((c) => c.dayKey < targetDayKey).sort((a, b) => a.dayKey.localeCompare(b.dayKey));
  const validBefore = beforeTarget.filter((c) => c.status !== 'nodata');

  // If evaluating tomorrow and today is in `beforeTarget`, avoid penalizing a Tarde driver before their shift starts
  const treatedBefore = validBefore.map((c) => {
    if (c.dayKey === effToday && c.status === 'off') {
      const todayUnfinishedForShift =
        (domShift === 'tarde' && effNowSec < 17 * 3600) ||
        (domShift === 'noche' && effNowSec < 22 * 3600) ||
        (domShift === 'manana' && effNowSec < 11 * 3600);
      if (todayUnfinishedForShift) return { ...c, status: 'pending' };
    }
    return c;
  });

  // Walk backwards from most recent resolved day before targetDayKey
  let consecutiveWork = 0;
  let consecutiveOff = 0;
  let lastOffDayKey = '';
  const offDayKeys = [];
  let validDaysCount = 0;
  let totalOffCount = 0;
  let dowValidCount = 0;
  let dowOffCount = 0;
  let tipoValidCount = 0;
  let tipoOffCount = 0;

  for (const c of treatedBefore) {
    if (c.status === 'pending' || c.status === 'nodata') continue;
    validDaysCount++;
    const cDow = dayKeyToDow(c.dayKey);
    const cTipo = getCalendarTipoDiaWithHolidays(c.dayKey)?.tipo || 'habil';
    if (c.status === 'off') {
      totalOffCount++;
      offDayKeys.push(c.dayKey);
      lastOffDayKey = c.dayKey;
    }
    if (cDow === targetDow) {
      dowValidCount++;
      if (c.status === 'off') dowOffCount++;
    }
    if (cTipo === targetTipo) {
      tipoValidCount++;
      if (c.status === 'off') tipoOffCount++;
    }
  }

  for (let i = treatedBefore.length - 1; i >= 0; i--) {
    const st = treatedBefore[i].status;
    if (st === 'pending' || st === 'nodata') continue;
    if (st === 'worked') {
      if (consecutiveOff > 0) break;
      consecutiveWork++;
    } else if (st === 'off') {
      if (consecutiveWork > 0) break;
      consecutiveOff++;
    }
  }

  // Detect habitual work-streak lengths & multi-day off blocks (e.g. 6x1 vs 5x2 vs Sat+Sun off)
  const workStreaks = [];
  const offBlocks = [];
  let curW = 0;
  let curO = 0;
  for (const c of treatedBefore) {
    if (c.status === 'worked') {
      if (curO > 0) {
        offBlocks.push(curO);
        curO = 0;
      }
      curW++;
    } else if (c.status === 'off') {
      if (curW > 0) {
        workStreaks.push(curW);
        curW = 0;
      }
      curO++;
    }
  }
  const avgWorkStreak =
    workStreaks.length > 0 ? workStreaks.reduce((a, b) => a + b, 0) / workStreaks.length : 5.6;
  const twoDayOffRate =
    offBlocks.length > 0 ? offBlocks.filter((b) => b >= 2).length / offBlocks.length : 0.15;

  // Detect exact periodic franco gaps between off-block start days (5d, 6d, 7d, 8d)
  const offBlockStarts = [];
  for (let i = 0; i < offDayKeys.length; i++) {
    if (i === 0 || dayKeyDiff(offDayKeys[i - 1], offDayKeys[i]) > 1) {
      offBlockStarts.push(offDayKeys[i]);
    }
  }
  let detectedCycleDays = null;
  const cycleGaps = [];
  for (let i = 1; i < offBlockStarts.length; i++) {
    const gap = dayKeyDiff(offBlockStarts[i - 1], offBlockStarts[i]);
    if (gap >= 5 && gap <= 8) cycleGaps.push(gap);
  }
  if (cycleGaps.length > 0) {
    // Most recent / modal valid cycle gap (5..8 days)
    const gapFreq = new Map();
    for (const g of cycleGaps) gapFreq.set(g, (gapFreq.get(g) || 0) + 1);
    let bestG = cycleGaps[cycleGaps.length - 1];
    let bestCnt = 0;
    for (const [g, cnt] of gapFreq.entries()) {
      if (cnt > bestCnt) {
        bestG = g;
        bestCnt = cnt;
      }
    }
    detectedCycleDays = bestG;
  }

  const daysSinceLastFranco = lastOffDayKey ? dayKeyDiff(lastOffDayKey, targetDayKey) : null;
  const daysSinceLastBlockStart =
    offBlockStarts.length > 0 ? dayKeyDiff(offBlockStarts[offBlockStarts.length - 1], targetDayKey) : null;

  // Baseline prior franco probability by day type (urban fleet shrinks on Sat/Sun/Holidays)
  const basePrior =
    targetTipo === 'domingo' || targetHoliday ? 0.34 : targetTipo === 'sabado' ? 0.24 : 0.16;
  const personalRate = validDaysCount >= 3 ? (totalOffCount + 1.2 * basePrior) / (validDaysCount + 1.2) : basePrior;

  let logOdds = logit(personalRate);
  const reasons = [];

  // Signal A: Today shift-window absence (strongest live signal for TODAY!)
  if (isToday && !driverProfile.workedToday) {
    if (domShift === 'manana' && shiftCons >= 75 && effNowSec >= 13 * 3600) {
      logOdds += 2.65;
      reasons.push('Turno mañana sin actividad hoy');
    } else if (domShift === 'manana' && shiftCons >= 75 && effNowSec >= 10.5 * 3600) {
      logOdds += 1.55;
      reasons.push('Sin registro en turno mañana');
    } else if (domShift === 'tarde' && shiftCons >= 75 && effNowSec >= 20 * 3600) {
      logOdds += 2.45;
      reasons.push('Turno tarde sin actividad hoy');
    }
  }

  const todayWasPending = Boolean(!isToday && treatedBefore.some((c) => c.dayKey === effToday && c.status === 'pending'));
  const effWorkStreak = todayWasPending && consecutiveWork > 0 ? consecutiveWork + 1 : consecutiveWork;

  // Signal B: Consecutive working streak pressure
  if (effWorkStreak >= 6) {
    logOdds += 1.65 + Math.min(0.95, (effWorkStreak - 6) * 0.45);
    reasons.push(`${effWorkStreak} días seguidos trabajados`);
  } else if (effWorkStreak >= 5 && avgWorkStreak <= 5.5) {
    logOdds += 1.05;
    reasons.push(`${effWorkStreak} días seguidos (racha habitual ~${Math.round(avgWorkStreak)}d)`);
  } else if (effWorkStreak === 1 && validDaysCount >= 3) {
    logOdds -= 1.25;
    reasons.push('Volvió de franco ayer');
  } else if (effWorkStreak === 2 && validDaysCount >= 4 && avgWorkStreak >= 4.5) {
    logOdds -= 0.75;
  }

  // Signal C: Just had 1 day off yesterday -> depends on 2-day vs 1-day franco habit
  if (consecutiveOff === 1 && !todayWasPending) {
    if (twoDayOffRate >= 0.55) {
      logOdds += 0.7;
      reasons.push('Suele tomar francos de 2 días');
    } else {
      logOdds -= 1.15;
      reasons.push('Tuvo franco ayer');
    }
  } else if (consecutiveOff >= 2 && !todayWasPending) {
    logOdds -= 0.85;
  }

  // Signal D: Exact periodic franco cycle match (5d, 6d, 7d, 8d)
  let isRotatingCycleHit = false;
  if (detectedCycleDays && daysSinceLastBlockStart !== null) {
    const modRem = ((daysSinceLastBlockStart % detectedCycleDays) + detectedCycleDays) % detectedCycleDays;
    if (modRem === 0 && daysSinceLastBlockStart >= 5) {
      if (detectedCycleDays === 7) {
        logOdds += cycleGaps.length >= 2 ? 1.85 : 1.35;
        reasons.push(`Franco semanal los ${DOW_PLURAL[targetDow]}`);
      } else {
        isRotatingCycleHit = true;
        logOdds += cycleGaps.length >= 2 ? 2.25 : 1.9;
        reasons.push(`Ciclo rotativo cada ${detectedCycleDays} días`);
      }
    } else if (modRem === 1 || modRem === detectedCycleDays - 1) {
      logOdds -= 0.3;
    }
  }

  // Signal E: Same weekday historical off rate (e.g. off 2/2 Sundays or 2/2 Thursdays)
  // Note: skip the fixed-weekday negative penalty when a rotating franco cycle (5/6/8d) lands on this weekday!
  if (dowValidCount >= 1) {
    const dowRate = dowOffCount / dowValidCount;
    if (dowValidCount >= 2 && dowOffCount === dowValidCount) {
      logOdds += 1.55;
      if (!reasons.some((r) => r.toLowerCase().includes(DOW_PLURAL[targetDow]))) {
        reasons.push(`Libró ${dowOffCount}/${dowValidCount} últimos ${DOW_PLURAL[targetDow]}`);
      }
    } else if (dowValidCount >= 2 && dowOffCount === 0 && !isRotatingCycleHit) {
      logOdds -= 0.85;
    } else if (dowValidCount === 1 && dowOffCount === 1) {
      logOdds += 0.55;
      reasons.push(`Libró el ${DOW_LONG[targetDow].toLowerCase()} pasado`);
    } else if (dowRate >= 0.5) {
      logOdds += 0.35;
    }
  }

  // Signal F: Weekend / Holiday capacity contraction
  if (tipoValidCount >= 2) {
    const tRate = tipoOffCount / tipoValidCount;
    if (tRate >= 0.65 && (targetTipo === 'domingo' || targetTipo === 'sabado')) {
      logOdds += 0.7;
      if (targetHoliday) reasons.push(`Feriado (${targetHoliday.name}) · diagrama reducido`);
      else if (targetTipo === 'domingo' && !reasons.some((r) => r.includes('Domingo'))) {
        reasons.push('Suele librar domingos/feriados');
      }
    }
  } else if (targetHoliday) {
    logOdds += 0.45;
    reasons.push(`Feriado (${targetHoliday.name})`);
  }

  let prob = sigmoid(logOdds);
  // Calibrate gently toward prior when very few valid days observed (except strong live today absence)
  const maturity = Math.min(1, Math.max(validDaysCount, observedValidDays) / 7);
  const todayCell = isToday ? cal.find((c) => c.dayKey === effToday) : null;
  const todayHasCoverage = !todayCell || todayCell.status !== 'nodata';
  const liveStrongAbsence = Boolean(isToday && !driverProfile.workedToday && todayHasCoverage && reasons.some((r) => r.includes('sin actividad hoy')));
  const liveMidAbsence = Boolean(isToday && !driverProfile.workedToday && todayHasCoverage && reasons.some((r) => r.includes('Sin registro en turno mañana')));
  if (liveStrongAbsence) {
    // Live observation: fixed shift window already elapsed with active fleet telemetry and zero GPS from this driver
    prob = Math.max(prob, 0.84 + Math.min(0.1, Math.max(0, shiftCons - 75) / 250));
  } else if (liveMidAbsence) {
    prob = Math.max(prob, 0.68);
  } else if (maturity < 0.85) {
    prob = prob * (0.45 + 0.55 * maturity) + basePrior * (0.55 * (1 - maturity));
  }

  const probabilityPct = Math.max(3, Math.min(96, Math.round(prob * 100)));
  const confidence =
    liveStrongAbsence || validDaysCount >= 8 ? 'alta' : validDaysCount >= 4 ? 'media' : 'baja';

  if (reasons.length === 0) {
    if (probabilityPct >= 52) reasons.push(`Patrón de descanso (${DOW_SHORT[targetDow]})`);
    else if (consecutiveWork > 0) reasons.push(`Racha normal (${consecutiveWork}d trabajados)`);
    else reasons.push('Actividad regular en el período');
  }

  return {
    probabilityPct,
    isLikelyFranco: probabilityPct >= 52,
    confidence,
    consecutiveWorkDays: consecutiveWork,
    daysSinceLastFranco,
    detectedCycleDays,
    reasons: reasons.slice(0, 3)
  };
}

/**
 * Builds the complete 14-day citywide behavioral intelligence graph across ALL lines, drivers,
 * vehicles, handover (relevo) pairs, service rotations, comodines, and franco forecasts.
 */
export function analyzeFleetPatterns({
  bundleData = null,
  liveUnits = [],
  lineas = [],
  todayKey = '',
  nowSec = 0,
  nowMs = Date.now(),
  resolveUnitServiceForDay = null
} = {}) {
  const effToday =
    (/^\d{4}-\d{2}-\d{2}$/.test(String(todayKey || '')) ? todayKey : '') ||
    (/^\d{4}-\d{2}-\d{2}$/.test(String(bundleData?.dayKey || '')) ? bundleData.dayKey : '') ||
    getArgentinaServiceDayKey(nowMs);
  const effNowSec = nowSec > 0 ? (nowSec < 3 * 3600 ? nowSec + 86400 : nowSec) : getArgentinaServiceSecNow(nowMs);
  const tomorrowKey = shiftDayKeyIso(effToday, 1);

  const lineNameByCode = new Map();
  for (const l of Array.isArray(lineas) ? lineas : []) {
    if (l?.codigo) lineNameByCode.set(Number(l.codigo), String(l.descripcion || `L${l.codigo}`));
  }
  for (const [codStr, lObj] of Object.entries(bundleData?.lines || {})) {
    const cod = Number(lObj?.codigoLinea || codStr);
    if (cod && !lineNameByCode.has(cod)) {
      lineNameByCode.set(cod, String(lObj?.descripcionLinea || `L${cod}`));
    }
  }

  // Last 14 calendar service days ending at effToday (ascending)
  const dayWindow = [];
  for (let off = PATTERN_HISTORY_DAYS - 1; off >= 0; off--) {
    dayWindow.push(shiftDayKeyIso(effToday, -off));
  }
  const dayWindowSet = new Set(dayWindow);

  // Pass 1: Build canonical name -> legajo map so a driver isn't split across legajo-less records
  const nameToLegKey = new Map();
  const legToBestName = new Map();
  const learnDriverIdentity = (legRaw, nomRaw) => {
    const leg = cleanLegajo(legRaw);
    const nom = String(nomRaw || '').trim();
    const normNom = normDriverText(nom);
    const validNom = Boolean(normNom && normNom.length >= 2 && !INVALID_DRIVER_TOKENS.has(normNom) && !/^LEGAJO\s+\d+$/i.test(normNom));
    if (leg && validNom) {
      const lKey = `leg:${leg}`;
      nameToLegKey.set(normNom, lKey);
      const prev = legToBestName.get(lKey);
      if (!prev || nom.length > prev.length) legToBestName.set(lKey, nom.toUpperCase());
    }
  };

  for (const lObj of Object.values(bundleData?.lines || {})) {
    for (const d of lObj?.choferes || []) learnDriverIdentity(d.choferLegajo, d.choferNombre);
    for (const c of lObj?.coches || []) learnDriverIdentity(c.lastChoferLegajo, c.lastChoferNombre);
    for (const list of Object.values(lObj?.dayObsByDay || {})) {
      for (const o of list || []) learnDriverIdentity(o.choferLegajo, o.choferNombre);
    }
    for (const list of Object.values(lObj?.dayTripsByDay || {})) {
      for (const t of list || []) learnDriverIdentity(t.choferLegajo, t.choferNombre);
    }
  }
  for (const u of liveUnits || []) {
    learnDriverIdentity(u.choferLegajo, u.choferNombre);
  }

  const resolveCanonicalDriver = (legRaw, nomRaw, fallbackKey = '') => {
    const leg = cleanLegajo(legRaw);
    const nom = String(nomRaw || '').trim();
    const normNom = normDriverText(nom);
    const validNom = Boolean(normNom && normNom.length >= 2 && !INVALID_DRIVER_TOKENS.has(normNom) && !/^LEGAJO\s+\d+$/i.test(normNom));
    if (leg) {
      const key = `leg:${leg}`;
      const bestNom = legToBestName.get(key) || (validNom ? nom.toUpperCase() : `LEGAJO ${leg}`);
      return { driverKey: key, choferLegajo: leg, choferNombre: bestNom };
    }
    if (validNom) {
      if (nameToLegKey.has(normNom)) {
        const key = nameToLegKey.get(normNom);
        return {
          driverKey: key,
          choferLegajo: key.replace(/^leg:/, ''),
          choferNombre: legToBestName.get(key) || nom.toUpperCase()
        };
      }
      return { driverKey: `name:${normNom}`, choferLegajo: '', choferNombre: nom.toUpperCase() };
    }
    const cleanFb = String(fallbackKey || '').trim();
    if (cleanFb.startsWith('leg:')) {
      const fLeg = cleanLegajo(cleanFb);
      if (fLeg) {
        const key = `leg:${fLeg}`;
        return { driverKey: key, choferLegajo: fLeg, choferNombre: legToBestName.get(key) || `LEGAJO ${fLeg}` };
      }
    }
    return null;
  };

  // Pass 2: Ingest ALL shift observations into a deduplicated (dayKey, cod, coche, driverKey) map
  const obsMap = new Map();
  const cityDayObsCount = new Map(); // dayKey -> count (real daily archive + live only; NEVER stale roster!)
  const lineDayObsCount = new Map(); // cod -> Map(dayKey -> count)
  const cityDayCars = new Map(); // dayKey -> Set(coche)
  const lineDayCars = new Map(); // cod -> Map(dayKey -> Set(coche))

  const recordCoverage = (dayKey, cod, car) => {
    cityDayObsCount.set(dayKey, (cityDayObsCount.get(dayKey) || 0) + 1);
    if (car) {
      if (!cityDayCars.has(dayKey)) cityDayCars.set(dayKey, new Set());
      cityDayCars.get(dayKey).add(car);
    }
    if (cod) {
      if (!lineDayObsCount.has(cod)) lineDayObsCount.set(cod, new Map());
      const lm = lineDayObsCount.get(cod);
      lm.set(dayKey, (lm.get(dayKey) || 0) + 1);
      if (car) {
        if (!lineDayCars.has(cod)) lineDayCars.set(cod, new Map());
        const lcm = lineDayCars.get(cod);
        if (!lcm.has(dayKey)) lcm.set(dayKey, new Set());
        lcm.get(dayKey).add(car);
      }
    }
  };

  const upsertObs = ({
    dayKey,
    codigoLinea,
    coche,
    choferLegajo = '',
    choferNombre = '',
    driverKeyRaw = '',
    esAdaptado = false,
    firstSec = null,
    lastSec = null,
    serviceNum = 0,
    turnoIdx = 0,
    serviceConfidence = 0,
    tripKey = '',
    enLineaAhora = false,
    lastSeenAt = 0,
    bandera = '',
    lat = null,
    lng = null,
    lastGps = '',
    desvioRaw = '',
    desvioSec = 0,
    countForCoverage = true
  }) => {
    const dk = String(dayKey || '').slice(0, 10);
    const cod = Number(codigoLinea);
    const car = String(coche || '').trim().toUpperCase();
    if (!dayWindowSet.has(dk) || !cod || !car) return;

    const drv = resolveCanonicalDriver(choferLegajo, choferNombre, driverKeyRaw);
    const dKey = drv ? drv.driverKey : '_car';
    if (countForCoverage) {
      recordCoverage(dk, cod, car);
    }

    let effSrv = Number(serviceNum) || 0;
    let effTurno = Number(turnoIdx) || 0;
    let effConf = effSrv > 0 ? Number(serviceConfidence) || 1 : 0;
    let effCortado = false;
    if (typeof resolveUnitServiceForDay === 'function') {
      const resolved = resolveUnitServiceForDay(cod, dk, {
        coche: car,
        choferNombre: drv?.choferNombre || choferNombre || '',
        choferLegajo: drv?.choferLegajo || choferLegajo || '',
        tripKey,
        lastTripKey: tripKey,
        lat,
        lng,
        lastLat: lat,
        lastLng: lng,
        bandera,
        lastBandera: bandera,
        ultimaGps: lastGps,
        lastGps,
        desvioRaw,
        desvioSec,
        enLineaAhora: Boolean(enLineaAhora),
        lastSeenAt
      });
      if (resolved?.serviceNumber) {
        const resConf = Number(resolved.confidence) || 2;
        if (resConf >= effConf) {
          effSrv = Number(resolved.serviceNumber) || 0;
          effTurno = Number(resolved.turnoIndex) || effTurno;
          effConf = resConf;
          effCortado = Boolean(resolved.isCortado || resolved.resumesFromCortado);
        }
      }
    }

    const k = `${dk}|${cod}|${car}|${dKey}`;
    const prev = obsMap.get(k);
    const fSec = Number.isFinite(firstSec) ? firstSec : Number.isFinite(lastSec) ? lastSec : null;
    const lSec = Number.isFinite(lastSec) ? lastSec : fSec;

    if (!prev) {
      obsMap.set(k, {
        dayKey: dk,
        codigoLinea: cod,
        lineName: lineNameByCode.get(cod) || `L${cod}`,
        coche: car,
        driverKey: dKey,
        hasDriver: Boolean(drv),
        choferNombre: drv?.choferNombre || '',
        choferLegajo: drv?.choferLegajo || '',
        esAdaptado: Boolean(esAdaptado),
        firstSec: fSec,
        lastSec: lSec,
        serviceNum: effSrv,
        turnoIdx: effTurno,
        serviceConfidence: effConf,
        isCortado: effCortado,
        tripKey: tripKey || '',
        enLineaAhora: Boolean(enLineaAhora),
        lastSeenAt: Number(lastSeenAt) || 0,
        bandera: bandera || ''
      });
      return;
    }

    prev.esAdaptado = Boolean(prev.esAdaptado || esAdaptado);
    prev.enLineaAhora = Boolean(prev.enLineaAhora || enLineaAhora);
    prev.isCortado = Boolean(prev.isCortado || effCortado);
    if (fSec !== null && (prev.firstSec === null || fSec < prev.firstSec)) prev.firstSec = fSec;
    if (lSec !== null && (prev.lastSec === null || lSec > prev.lastSec)) prev.lastSec = lSec;
    if (
      effSrv > 0 &&
      (effConf > (prev.serviceConfidence || 0) ||
        (effConf === (prev.serviceConfidence || 0) && (!prev.serviceNum || (Number(lastSeenAt) || 0) >= prev.lastSeenAt)))
    ) {
      prev.serviceNum = effSrv;
      prev.serviceConfidence = effConf;
      if (effTurno > 0) prev.turnoIdx = effTurno;
    } else if (!prev.turnoIdx && effTurno > 0 && (!prev.serviceNum || prev.serviceNum === effSrv)) {
      prev.turnoIdx = effTurno;
    }
    if (tripKey && !prev.tripKey) prev.tripKey = tripKey;
    if ((Number(lastSeenAt) || 0) > prev.lastSeenAt) {
      prev.lastSeenAt = Number(lastSeenAt) || 0;
      if (bandera) prev.bandera = bandera;
    }
  };

  for (const [codStr, lObj] of Object.entries(bundleData?.lines || {})) {
    const cod = Number(lObj?.codigoLinea || codStr);
    if (!cod) continue;

    // 2a) Primary 14-day per-day shift archive (fleet_daily_obs)
    for (const [dk, list] of Object.entries(lObj?.dayObsByDay || {})) {
      for (const o of list || []) {
        const fSec = msToServiceSec(o.firstSeenAt) ?? parseGpsServiceSec(o.lastGps) ?? msToServiceSec(o.lastSeenAt);
        const lSec = parseGpsServiceSec(o.lastGps) ?? msToServiceSec(o.lastSeenAt) ?? fSec;
        upsertObs({
          dayKey: o.dayKey || dk,
          codigoLinea: cod,
          coche: o.coche,
          choferLegajo: o.choferLegajo,
          choferNombre: o.choferNombre,
          driverKeyRaw: o.driverKey,
          esAdaptado: o.esAdaptado,
          firstSec: fSec,
          lastSec: lSec,
          serviceNum: o.lastServiceNum,
          turnoIdx: o.lastTurnoIdx,
          serviceConfidence: Number(o.lastServiceNum) > 0 ? 1 : 0,
          tripKey: o.lastTripKey,
          lastSeenAt: o.lastSeenAt,
          bandera: o.lastBandera,
          lat: o.lastLat,
          lng: o.lastLng,
          lastGps: o.lastGps,
          desvioRaw: o.lastDesvioRaw,
          desvioSec: o.lastDesvioSec,
          countForCoverage: true
        });
      }
    }

    // 2b) Detailed trip assignments (last 3 days)
    for (const [dk, list] of Object.entries(lObj?.dayTripsByDay || {})) {
      for (const t of list || []) {
        const tSec =
          parseGpsServiceSec(t.turnoHora) ??
          parseTripKeyServiceSec(t.tripKey) ??
          parseGpsServiceSec(t.ultimaGps) ??
          msToServiceSec(t.updatedAt);
        upsertObs({
          dayKey: dk,
          codigoLinea: cod,
          coche: t.coche,
          choferLegajo: t.choferLegajo,
          choferNombre: t.choferNombre,
          esAdaptado: t.esAdaptado,
          firstSec: tSec,
          lastSec: parseGpsServiceSec(t.ultimaGps) ?? tSec,
          serviceConfidence: 0,
          tripKey: t.tripKey,
          lastSeenAt: t.updatedAt,
          lat: t.lat,
          lng: t.lng,
          lastGps: t.ultimaGps,
          desvioRaw: t.desvioRaw,
          desvioSec: t.desvioSec,
          countForCoverage: true
        });
      }
    }

    // 2c) Roster coches & choferes (fills entity identity/metadata only; NEVER pollutes daily
    //     fleet coverage or injects stale cross-day lastServiceNum onto effToday!)
    const hasResolver = typeof resolveUnitServiceForDay === 'function';
    for (const c of lObj?.coches || []) {
      const dk = c.lastDayKey || (c.vistoHoy ? effToday : '');
      if (!dk || !dayWindowSet.has(dk)) continue;
      const fSec =
        c.lastDayKey === effToday ? msToServiceSec(c.firstSeenAt) : parseGpsServiceSec(c.lastGps) ?? msToServiceSec(c.lastSeenAt);
      const lSec = parseGpsServiceSec(c.lastGps) ?? msToServiceSec(c.lastSeenAt) ?? fSec;
      const allowPersisted = dk !== effToday && !hasResolver;
      upsertObs({
        dayKey: dk,
        codigoLinea: cod,
        coche: c.coche,
        choferLegajo: c.lastChoferLegajo,
        choferNombre: c.lastChoferNombre,
        esAdaptado: c.esAdaptado,
        firstSec: fSec,
        lastSec: lSec,
        serviceNum: allowPersisted ? c.lastServiceNum : 0,
        turnoIdx: allowPersisted ? c.lastTurnoIdx : 0,
        serviceConfidence: allowPersisted && Number(c.lastServiceNum) > 0 ? 1 : 0,
        tripKey: dk === effToday ? '' : c.lastTripKey,
        enLineaAhora: Boolean(dk === effToday && c.enLineaAhora),
        lastSeenAt: c.lastSeenAt,
        bandera: c.lastBandera,
        lat: c.lastLat,
        lng: c.lastLng,
        lastGps: c.lastGps,
        desvioRaw: c.lastDesvioRaw,
        desvioSec: c.lastDesvioSec,
        countForCoverage: false
      });
    }
    for (const d of lObj?.choferes || []) {
      const dk = d.lastDayKey || (d.vistoHoy ? effToday : '');
      if (!dk || !dayWindowSet.has(dk) || !d.lastCoche) continue;
      const lSec = parseGpsServiceSec(d.lastGps) ?? msToServiceSec(d.lastSeenAt);
      const allowPersisted = dk !== effToday && !hasResolver;
      upsertObs({
        dayKey: dk,
        codigoLinea: cod,
        coche: d.lastCoche,
        choferLegajo: d.choferLegajo,
        choferNombre: d.choferNombre,
        driverKeyRaw: d.driverKey,
        esAdaptado: d.lastEsAdaptado,
        firstSec: lSec,
        lastSec: lSec,
        serviceNum: allowPersisted ? d.lastServiceNum : 0,
        turnoIdx: allowPersisted ? d.lastTurnoIdx : 0,
        serviceConfidence: allowPersisted && Number(d.lastServiceNum) > 0 ? 1 : 0,
        tripKey: dk === effToday ? '' : d.lastTripKey,
        enLineaAhora: Boolean(dk === effToday && d.enLineaAhora),
        lastSeenAt: d.lastSeenAt,
        bandera: d.lastBandera,
        lat: d.lastLat,
        lng: d.lastLng,
        lastGps: d.lastGps,
        desvioRaw: d.lastDesvioRaw,
        desvioSec: d.lastDesvioSec,
        countForCoverage: false
      });
    }
  }

  // 2d) Overlay fresh live 10s units onto effToday (highest authority — confidence 4!)
  for (const u of liveUnits || []) {
    const cod = Number(u.codigoLinea);
    const car = String(u.identificadorCoche || u.coche || '').trim();
    if (!cod || !car) continue;
    const lSec = parseGpsServiceSec(u.ultimaFechaHoraGPS || u.ultimaGps || u.lastGps) ?? effNowSec;
    const ownLiveSrv = Number(u._serviceMeta?.serviceNumber || u.serviceNumber) || 0;
    const ownLiveTurno = Number(u._serviceMeta?.turnoIndex || u.turnoIndex) || 0;
    upsertObs({
      dayKey: effToday,
      codigoLinea: cod,
      coche: car,
      choferLegajo: u.choferLegajo || u.lastChoferLegajo || '',
      choferNombre: u.choferNombre || u.lastChoferNombre || '',
      esAdaptado: Boolean(u.esAdaptado || u.lastEsAdaptado),
      firstSec: lSec,
      lastSec: lSec,
      serviceNum: ownLiveSrv,
      turnoIdx: ownLiveTurno,
      serviceConfidence: ownLiveSrv > 0 ? 4 : 0,
      tripKey: '',
      enLineaAhora: true,
      lastSeenAt: Number(u.lastSeenAt) || nowMs,
      bandera: u.realBandera || u.descripcionBandera || u.bandera || u.lastBandera || '',
      lat: u.rawLat ?? u.lat ?? u.lastLat ?? null,
      lng: u.rawLng ?? u.lng ?? u.lastLng ?? null,
      lastGps: u.ultimaFechaHoraGPS || u.ultimaGps || u.lastGps || '',
      desvioRaw: u.desvio?.raw || u.desvioRaw || u.lastDesvioRaw || '',
      desvioSec: Number(u.desvio?.seconds ?? u.desvioSec ?? u.lastDesvioSec) || 0,
      countForCoverage: true
    });
  }

  // Filter out orphan '_car' dummy obs when a real driver obs exists for the same (dayKey, cod, coche)
  const carDayHasRealDriver = new Set();
  for (const o of obsMap.values()) {
    if (o.hasDriver) carDayHasRealDriver.add(`${o.dayKey}|${o.codigoLinea}|${o.coche}`);
  }
  const observations = [];
  for (const o of obsMap.values()) {
    if (!o.hasDriver && carDayHasRealDriver.has(`${o.dayKey}|${o.codigoLinea}|${o.coche}`)) continue;
    const tipoDia = getCalendarTipoDiaWithHolidays(o.dayKey)?.tipo || 'habil';
    const shift = classifyShiftFromTimes({
      firstSec: o.firstSec,
      lastSec: o.lastSec,
      turnoIndex: o.turnoIdx,
      isCortado: o.isCortado,
      tipoDia
    });
    const ageDays = Math.max(0, dayKeyDiff(o.dayKey, effToday));
    const recencyWeight = Math.exp(-ageDays / 8.5); // Today=1.0, -7d=0.44, -13d=0.22
    observations.push({ ...o, tipoDia, shift, ageDays, recencyWeight });
  }

  const isDayMonitored = (cod, dk, isMultiLine = false) => {
    const cCars = cityDayCars.get(dk)?.size || 0;
    const lCars = cod ? lineDayCars.get(cod)?.get(dk)?.size || 0 : 0;
    const rawOk = isMultiLine
      ? cCars >= 3
      : lCars >= 2 || cCars >= 10 || (lCars >= 1 && cCars >= 3);
    if (!rawOk) return false;
    // Prevent isolated pre-archive glitch days (e.g. a single stray record before continuous logging began)
    // from creating false orange francos when the following day has zero fleet coverage!
    if (dk < effToday && lCars < 2 && cCars < 10) {
      const nextDk = shiftDayKeyIso(dk, 1);
      const nextCityCars = cityDayCars.get(nextDk)?.size || 0;
      const nextLineCars = cod ? lineDayCars.get(cod)?.get(nextDk)?.size || 0 : 0;
      if (nextCityCars === 0 && nextLineCars === 0) return false;
    }
    return true;
  };

  const observedDays = dayWindow.filter(
    (dk) => (cityDayCars.get(dk)?.size || 0) >= 2 || (cityDayObsCount.get(dk) || 0) >= 2
  );
  const observedDaysCount = observedDays.length;

  // Pass 3: Build Relevo Handover Graph (same day, same line, same car, Driver A -> Driver B)
  const obsByDayLineCar = new Map();
  for (const o of observations) {
    if (!o.hasDriver) continue;
    const k = `${o.dayKey}|${o.codigoLinea}|${o.coche}`;
    if (!obsByDayLineCar.has(k)) obsByDayLineCar.set(k, []);
    obsByDayLineCar.get(k).push(o);
  }

  // relevoEdges: fromDriverKey -> Map(toDriverKey -> { count, weight, cars: Set, lines: Set, lastDayKey })
  const relevoForward = new Map();
  const relevoBackward = new Map();
  const carMultiShiftDays = new Map(); // coche -> { multiDays, sameLineCarDays }

  const addRelevoEdge = (map, k1, k2, obsA, obsB) => {
    if (!map.has(k1)) map.set(k1, new Map());
    const inner = map.get(k1);
    const prev = inner.get(k2) || {
      driverKey: k2,
      count: 0,
      weight: 0,
      cars: new Set(),
      lines: new Set(),
      lastDayKey: ''
    };
    prev.count += 1;
    prev.weight += obsB.recencyWeight;
    prev.cars.add(obsB.coche);
    prev.lines.add(obsB.lineName);
    if (obsB.dayKey > prev.lastDayKey) prev.lastDayKey = obsB.dayKey;
    inner.set(k2, prev);
  };

  for (const group of obsByDayLineCar.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => {
      const aT = a.turnoIdx > 0 ? a.turnoIdx : a.shift === 'manana' ? 1 : a.shift === 'tarde' ? 2 : 3;
      const bT = b.turnoIdx > 0 ? b.turnoIdx : b.shift === 'manana' ? 1 : b.shift === 'tarde' ? 2 : 3;
      if (aT !== bT) return aT - bT;
      return (a.firstSec ?? 0) - (b.firstSec ?? 0);
    });
    const car = group[0].coche;
    const cm = carMultiShiftDays.get(car) || { multiDays: 0 };
    cm.multiDays += 1;
    carMultiShiftDays.set(car, cm);

    for (let i = 0; i < group.length - 1; i++) {
      const a = group[i];
      const b = group[i + 1];
      if (a.driverKey === b.driverKey) continue;
      const validHandover =
        (a.shift === 'manana' && (b.shift === 'tarde' || b.shift === 'noche')) ||
        (a.turnoIdx > 0 && b.turnoIdx > a.turnoIdx) ||
        (a.firstSec !== null && b.firstSec !== null && b.firstSec >= a.firstSec + 90 * 60);
      if (!validHandover) continue;
      addRelevoEdge(relevoForward, a.driverKey, b.driverKey, a, b);
      addRelevoEdge(relevoBackward, b.driverKey, a.driverKey, b, a);
    }
  }

  // Pass 4: Aggregate Driver Profiles
  const rawDrivers = new Map();
  const rawCars = new Map();

  for (const o of observations) {
    // Car aggregation
    let carAcc = rawCars.get(o.coche);
    if (!carAcc) {
      carAcc = {
        coche: o.coche,
        esAdaptado: false,
        enLineaAhora: false,
        workedToday: false,
        todayLineCode: 0,
        todayLineName: '',
        todayChoferNombre: '',
        todayChoferKey: '',
        lastSeenAt: 0,
        daysSet: new Set(),
        lineDays: new Map(), // cod -> Set(dayKey)
        lineWeights: new Map(), // cod -> weight
        driverShifts: new Map(), // driverKey -> { driverKey, choferNombre, choferLegajo, count, weight, shifts: {manana,tarde,cortado,noche} }
        dayMap: new Map(), // dayKey -> Array<obs>
        totalDriverShifts: 0
      };
      rawCars.set(o.coche, carAcc);
    }
    carAcc.esAdaptado = Boolean(carAcc.esAdaptado || o.esAdaptado);
    carAcc.daysSet.add(o.dayKey);
    if (!carAcc.lineDays.has(o.codigoLinea)) carAcc.lineDays.set(o.codigoLinea, new Set());
    carAcc.lineDays.get(o.codigoLinea).add(o.dayKey);
    carAcc.lineWeights.set(o.codigoLinea, (carAcc.lineWeights.get(o.codigoLinea) || 0) + o.recencyWeight);
    if (!carAcc.dayMap.has(o.dayKey)) carAcc.dayMap.set(o.dayKey, []);
    carAcc.dayMap.get(o.dayKey).push(o);
    if (o.dayKey === effToday) {
      carAcc.workedToday = true;
      if (o.enLineaAhora || o.lastSeenAt >= carAcc.lastSeenAt) {
        carAcc.todayLineCode = o.codigoLinea;
        carAcc.todayLineName = o.lineName;
        if (o.choferNombre) carAcc.todayChoferNombre = o.choferNombre;
        if (o.hasDriver) carAcc.todayChoferKey = o.driverKey;
      }
      if (o.enLineaAhora) carAcc.enLineaAhora = true;
    }
    if (o.lastSeenAt > carAcc.lastSeenAt) carAcc.lastSeenAt = o.lastSeenAt;
    if (o.hasDriver) {
      carAcc.totalDriverShifts += 1;
      const ds = carAcc.driverShifts.get(o.driverKey) || {
        driverKey: o.driverKey,
        choferNombre: o.choferNombre,
        choferLegajo: o.choferLegajo,
        count: 0,
        weight: 0,
        shifts: { manana: 0, tarde: 0, cortado: 0, noche: 0 }
      };
      ds.count += 1;
      ds.weight += o.recencyWeight;
      ds.shifts[o.shift] = (ds.shifts[o.shift] || 0) + 1;
      if (o.choferNombre && o.choferNombre.length > ds.choferNombre.length) ds.choferNombre = o.choferNombre;
      if (o.choferLegajo && !ds.choferLegajo) ds.choferLegajo = o.choferLegajo;
      carAcc.driverShifts.set(o.driverKey, ds);
    }

    // Driver aggregation
    if (!o.hasDriver) continue;
    let drvAcc = rawDrivers.get(o.driverKey);
    if (!drvAcc) {
      drvAcc = {
        driverKey: o.driverKey,
        choferNombre: o.choferNombre,
        choferLegajo: o.choferLegajo,
        workedToday: false,
        enLineaAhora: false,
        todayLineCode: 0,
        todayLineName: '',
        todayCoche: '',
        todayShift: '',
        todayServiceNum: 0,
        todayTurnoIdx: 0,
        todayServiceConf: 0,
        lastSeenAt: 0,
        daysMap: new Map(), // dayKey -> Array<obs>
        lineDays: new Map(), // cod -> Set(dayKey)
        lineWeights: new Map(), // cod -> weight
        carDays: new Map(), // coche -> { days: Set, weight, esAdaptado, lineCodes: Set }
        shiftCounts: { manana: 0, tarde: 0, cortado: 0, noche: 0 },
        shiftWeights: { manana: 0, tarde: 0, cortado: 0, noche: 0 },
        servicesByLine: new Map() // cod -> Array<{ dayKey, serviceNum, turnoIdx, weight }>
      };
      rawDrivers.set(o.driverKey, drvAcc);
    }
    if (o.choferNombre && o.choferNombre.length > drvAcc.choferNombre.length) drvAcc.choferNombre = o.choferNombre;
    if (o.choferLegajo && !drvAcc.choferLegajo) drvAcc.choferLegajo = o.choferLegajo;
    if (!drvAcc.daysMap.has(o.dayKey)) drvAcc.daysMap.set(o.dayKey, []);
    drvAcc.daysMap.get(o.dayKey).push(o);
    if (!drvAcc.lineDays.has(o.codigoLinea)) drvAcc.lineDays.set(o.codigoLinea, new Set());
    drvAcc.lineDays.get(o.codigoLinea).add(o.dayKey);
    drvAcc.lineWeights.set(o.codigoLinea, (drvAcc.lineWeights.get(o.codigoLinea) || 0) + o.recencyWeight);

    const cStat = drvAcc.carDays.get(o.coche) || {
      coche: o.coche,
      days: new Set(),
      weight: 0,
      esAdaptado: false,
      lineCodes: new Set()
    };
    cStat.days.add(o.dayKey);
    cStat.weight += o.recencyWeight;
    cStat.esAdaptado = Boolean(cStat.esAdaptado || o.esAdaptado);
    cStat.lineCodes.add(o.codigoLinea);
    drvAcc.carDays.set(o.coche, cStat);

    drvAcc.shiftCounts[o.shift] = (drvAcc.shiftCounts[o.shift] || 0) + 1;
    drvAcc.shiftWeights[o.shift] = (drvAcc.shiftWeights[o.shift] || 0) + o.recencyWeight;

    if (o.serviceNum > 0) {
      if (!drvAcc.servicesByLine.has(o.codigoLinea)) drvAcc.servicesByLine.set(o.codigoLinea, []);
      drvAcc.servicesByLine.get(o.codigoLinea).push({
        dayKey: o.dayKey,
        serviceNum: o.serviceNum,
        turnoIdx: o.turnoIdx,
        // Higher confidence (live=4, tripKey=3, GPS=2) wins over persisted dayObs=1 on the same day
        weight: o.recencyWeight * (1 + (Number(o.serviceConfidence) || 1) * 10)
      });
    }

    if (o.dayKey === effToday) {
      drvAcc.workedToday = true;
      const oConf = Number(o.serviceConfidence) || (o.serviceNum > 0 ? 1 : 0);
      if (o.enLineaAhora || o.lastSeenAt >= drvAcc.lastSeenAt) {
        drvAcc.todayLineCode = o.codigoLinea;
        drvAcc.todayLineName = o.lineName;
        drvAcc.todayCoche = o.coche;
        drvAcc.todayShift = o.shift;
      }
      if (
        o.serviceNum > 0 &&
        (oConf > drvAcc.todayServiceConf ||
          (oConf === drvAcc.todayServiceConf && (o.enLineaAhora || o.lastSeenAt >= drvAcc.lastSeenAt)))
      ) {
        drvAcc.todayServiceNum = o.serviceNum;
        drvAcc.todayTurnoIdx = o.turnoIdx;
        drvAcc.todayServiceConf = oConf;
      }
      if (o.enLineaAhora) drvAcc.enLineaAhora = true;
    }
    if (o.lastSeenAt > drvAcc.lastSeenAt) drvAcc.lastSeenAt = o.lastSeenAt;
  }

  // Finalize Driver Profiles
  const driversByKey = new Map();
  const driverNameToKey = new Map();

  for (const acc of rawDrivers.values()) {
    const daysWorked = acc.daysMap.size;
    // Per-day shift vote (so multiple cars on 1 day count once per day for shift consistency)
    const dailyShiftCounts = { manana: 0, tarde: 0, cortado: 0, noche: 0 };
    for (const dayList of acc.daysMap.values()) {
      const hasM = dayList.some((x) => x.shift === 'manana');
      const hasT = dayList.some((x) => x.shift === 'tarde');
      const hasC = dayList.some((x) => x.shift === 'cortado');
      const hasN = dayList.some((x) => x.shift === 'noche');
      if (hasC || (hasM && hasT && dayList[0].tipoDia === 'habil')) dailyShiftCounts.cortado += 1;
      else if (hasM && !hasT) dailyShiftCounts.manana += 1;
      else if (hasT) dailyShiftCounts.tarde += 1;
      else if (hasN) dailyShiftCounts.noche += 1;
      else dailyShiftCounts.manana += 1;
    }
    const totalShiftDays = Math.max(
      1,
      dailyShiftCounts.manana + dailyShiftCounts.tarde + dailyShiftCounts.cortado + dailyShiftCounts.noche
    );
    let dominantShift = 'manana';
    let domCount = -1;
    for (const sh of ['manana', 'tarde', 'cortado', 'noche']) {
      if (dailyShiftCounts[sh] > domCount) {
        domCount = dailyShiftCounts[sh];
        dominantShift = sh;
      }
    }
    const shiftConsistencyPct = Math.round((domCount / totalShiftDays) * 100);
    const shiftProfile = {
      dominantShift,
      shiftLabel: SHIFT_LABELS[dominantShift] || 'Mañana',
      shiftConsistencyPct,
      counts: dailyShiftCounts
    };

    // Lines breakdown
    const totalLineDayHits = Array.from(acc.lineDays.values()).reduce((s, set) => s + set.size, 0) || 1;
    const linesBreakdown = Array.from(acc.lineDays.entries())
      .map(([cod, set]) => ({
        codigoLinea: cod,
        lineName: lineNameByCode.get(cod) || `L${cod}`,
        days: set.size,
        share: set.size / totalLineDayHits,
        weight: acc.lineWeights.get(cod) || set.size
      }))
      .sort((a, b) => b.days - a.days || b.weight - a.weight);

    const primaryLine = linesBreakdown[0] || { codigoLinea: 0, lineName: '—', days: 0, share: 0 };
    const linesCount = linesBreakdown.length;
    const nonPrimaryLineDays = totalLineDayHits - primaryLine.days;

    // Cars breakdown
    const totalCarDayHits = Array.from(acc.carDays.values()).reduce((s, c) => s + c.days.size, 0) || 1;
    const carsBreakdown = Array.from(acc.carDays.values())
      .map((c) => ({
        coche: c.coche,
        days: c.days.size,
        share: c.days.size / totalCarDayHits,
        weight: c.weight,
        esAdaptado: c.esAdaptado,
        lineCodes: Array.from(c.lineCodes)
      }))
      .sort((a, b) => b.weight - a.weight || b.days - a.days);
    const primaryCar = carsBreakdown[0] || { coche: '', days: 0, share: 0 };
    const carsCount = carsBreakdown.length;

    // Comodín recognition (choferes que andan de línea en línea, + comodines de línea)
    const isMultiLineComodin = Boolean(
      (linesCount >= 3 && nonPrimaryLineDays >= 2) ||
        (linesCount >= 2 && primaryLine.share <= 0.70 && daysWorked >= 3) ||
        (linesCount >= 2 && carsCount >= 4 && primaryCar.share <= 0.45)
    );
    const isLineComodin = Boolean(!isMultiLineComodin && carsCount >= 4 && primaryCar.share <= 0.45 && daysWorked >= 4);
    const roleKind = isMultiLineComodin ? 'comodin-multilinea' : isLineComodin ? 'comodin-linea' : 'titular';
    const comodinScore = Math.min(
      99,
      Math.round(
        (1 - primaryLine.share) * 55 +
          Math.min(1, Math.max(0, linesCount - 1) / 3) * 25 +
          (1 - primaryCar.share) * 20
      )
    );
    const comodinReason = isMultiLineComodin
      ? `${linesCount} líneas (${linesBreakdown.slice(0, 4).map((l) => `${l.lineName} ${l.days}d`).join(', ')}) · ${carsCount} coches`
      : isLineComodin
        ? `Rota en ${carsCount} coches distintos en ${primaryLine.lineName} (cubre francos)`
        : primaryCar.coche
          ? `Habitual ${primaryLine.lineName} · coche #${primaryCar.coche} (${Math.round(primaryCar.share * 100)}%)`
          : `Habitual ${primaryLine.lineName}`;

    // 14-day attendance calendar (marking days without real daily fleet coverage as 'nodata' — never false franco!)
    const calendar14d = dayWindow.map((dk) => {
      const entries = acc.daysMap.get(dk);
      if (entries && entries.length > 0) {
        const main = [...entries].sort(
          (a, b) => (b.serviceConfidence || 0) - (a.serviceConfidence || 0) || (b.lastSeenAt || 0) - (a.lastSeenAt || 0)
        )[0];
        return {
          dayKey: dk,
          dow: dayKeyToDow(dk),
          dowShort: DOW_SHORT[dayKeyToDow(dk)],
          status: 'worked',
          codigoLinea: main.codigoLinea,
          lineName: main.lineName,
          coche: main.coche,
          shift: main.shift,
          serviceNum: main.serviceNum || 0
        };
      }
      const isCovered = isDayMonitored(primaryLine.codigoLinea, dk, isMultiLineComodin);
      return {
        dayKey: dk,
        dow: dayKeyToDow(dk),
        dowShort: DOW_SHORT[dayKeyToDow(dk)],
        status: isCovered ? 'off' : 'nodata',
        codigoLinea: 0,
        lineName: '',
        coche: '',
        shift: '',
        serviceNum: 0
      };
    });

    // Relevo partners (forward = who relieves this driver; backward = whom this driver relieves)
    const mapPartners = (edgeMap) => {
      const inner = edgeMap.get(acc.driverKey);
      if (!inner || inner.size === 0) return [];
      const totalW = Array.from(inner.values()).reduce((s, e) => s + e.weight, 0) || 1;
      return Array.from(inner.values())
        .map((e) => {
          const other = rawDrivers.get(e.driverKey);
          return {
            driverKey: e.driverKey,
            choferNombre: other?.choferNombre || legToBestName.get(e.driverKey) || e.driverKey,
            choferLegajo: other?.choferLegajo || (e.driverKey.startsWith('leg:') ? e.driverKey.slice(4) : ''),
            count: e.count,
            weight: e.weight,
            sharePct: Math.round((e.weight / totalW) * 100),
            cars: Array.from(e.cars),
            lines: Array.from(e.lines),
            lastDayKey: e.lastDayKey
          };
        })
        .sort((a, b) => b.weight - a.weight || b.count - a.count);
    };
    const usualRelievers = mapPartners(relevoForward);
    const usualRelieves = mapPartners(relevoBackward);

    // Service rotation pattern on primary line (and map of per-line patterns)
    const servicePatternsByLine = new Map();
    for (const [cod, recs] of acc.servicesByLine.entries()) {
      servicePatternsByLine.set(cod, detectDriverServicePattern(recs));
    }
    const primaryServicePattern =
      servicePatternsByLine.get(primaryLine.codigoLinea) || detectDriverServicePattern([]);

    const profile = {
      driverKey: acc.driverKey,
      choferNombre: acc.choferNombre,
      choferLegajo: acc.choferLegajo,
      workedToday: acc.workedToday,
      enLineaAhora: acc.enLineaAhora,
      todayLineCode: acc.todayLineCode,
      todayLineName: acc.todayLineName,
      todayCoche: acc.todayCoche,
      todayShift: acc.todayShift,
      todayServiceNum: acc.todayServiceNum,
      todayTurnoIdx: acc.todayTurnoIdx,
      lastSeenAt: acc.lastSeenAt,
      daysWorked,
      shiftProfile,
      linesBreakdown,
      linesCount,
      primaryLineCode: primaryLine.codigoLinea,
      primaryLineName: primaryLine.lineName,
      primaryLineShare: primaryLine.share,
      carsBreakdown,
      carsCount,
      primaryCar: primaryCar.coche,
      primaryCarShare: primaryCar.share,
      isComodin: isMultiLineComodin,
      isLineComodin,
      roleKind,
      comodinScore,
      comodinReason,
      usualRelievers,
      usualRelieves,
      servicePattern: primaryServicePattern,
      servicePatternsByLine,
      calendar14d
    };

    profile.francoToday = predictDriverFranco(profile, effToday, {
      todayKey: effToday,
      nowSec: effNowSec,
      observedValidDays: observedDaysCount
    });
    profile.francoTomorrow = predictDriverFranco(profile, tomorrowKey, {
      todayKey: effToday,
      nowSec: effNowSec,
      observedValidDays: observedDaysCount
    });
    profile.consecutiveWorkDays = profile.francoTomorrow.consecutiveWorkDays;
    profile.daysSinceLastFranco = profile.francoTomorrow.daysSinceLastFranco;
    profile.detectedFrancoCycleDays = profile.francoTomorrow.detectedCycleDays;

    driversByKey.set(profile.driverKey, profile);
    const nKey = normDriverText(profile.choferNombre);
    if (nKey) driverNameToKey.set(nKey, profile.driverKey);
  }

  // Finalize Car Profiles
  const carsByNum = new Map();
  for (const acc of rawCars.values()) {
    const daysActive = acc.daysSet.size;
    const totalLineDayHits = Array.from(acc.lineDays.values()).reduce((s, set) => s + set.size, 0) || 1;
    const linesBreakdown = Array.from(acc.lineDays.entries())
      .map(([cod, set]) => ({
        codigoLinea: cod,
        lineName: lineNameByCode.get(cod) || `L${cod}`,
        days: set.size,
        share: set.size / totalLineDayHits,
        weight: acc.lineWeights.get(cod) || set.size
      }))
      .sort((a, b) => b.days - a.days || b.weight - a.weight);

    const primaryLine = linesBreakdown[0] || { codigoLinea: 0, lineName: '—', days: 0, share: 0 };
    const linesCount = linesBreakdown.length;

    const totalDrvShifts = Math.max(1, acc.totalDriverShifts);
    const driversBreakdown = Array.from(acc.driverShifts.values())
      .map((d) => {
        const dp = driversByKey.get(d.driverKey);
        const domSh =
          dp?.shiftProfile?.dominantShift ||
          (d.shifts.manana >= d.shifts.tarde ? 'manana' : 'tarde');
        return {
          driverKey: d.driverKey,
          choferNombre: dp?.choferNombre || d.choferNombre,
          choferLegajo: dp?.choferLegajo || d.choferLegajo,
          shifts: d.count,
          share: d.count / totalDrvShifts,
          weight: d.weight,
          dominantShift: domSh,
          shiftLabel: SHIFT_LABELS[domSh] || 'Mañana'
        };
      })
      .sort((a, b) => b.weight - a.weight || b.shifts - a.shifts);

    const distinctDriversCount = driversBreakdown.length;
    const top2Shifts = (driversBreakdown[0]?.shifts || 0) + (driversBreakdown[1]?.shifts || 0);
    const top2DriversShare = acc.totalDriverShifts > 0 ? top2Shifts / acc.totalDriverShifts : 1;

    // Detect Fixed Pair (Pareja titular Mañana + Tarde)
    const topManana = driversBreakdown.find((d) => d.dominantShift === 'manana' || d.dominantShift === 'cortado') || null;
    const topTarde =
      driversBreakdown.find((d) => d.driverKey !== topManana?.driverKey && (d.dominantShift === 'tarde' || d.dominantShift === 'noche')) ||
      driversBreakdown.find((d) => d.driverKey !== topManana?.driverKey) ||
      null;
    const pairShifts = (topManana?.shifts || 0) + (topTarde?.shifts || 0);
    const pairCoveragePct = acc.totalDriverShifts > 0 ? Math.round((pairShifts / acc.totalDriverShifts) * 100) : 0;
    const hasFixedPair = Boolean(
      topManana &&
        topTarde &&
        pairCoveragePct >= 66 &&
        topManana.shifts >= 2 &&
        topTarde.shifts >= 2 &&
        primaryLine.share >= 0.78
    );

    // Coche Comodín recognition ("andan de línea en línea y no pareciera tener 2 choferes fijos")
    const isMultiLineNoFixedPair = Boolean(
      linesCount >= 2 &&
        primaryLine.share <= 0.78 &&
        (!hasFixedPair && (top2DriversShare < 0.75 || distinctDriversCount >= 4))
    );
    const isHeavyMultiLine = Boolean(linesCount >= 3 && primaryLine.share <= 0.70);
    const isPureAuxilio = Boolean(distinctDriversCount >= 5 && top2DriversShare < 0.56 && daysActive >= 4);
    const isComodin = Boolean(isMultiLineNoFixedPair || isHeavyMultiLine || isPureAuxilio);
    const carRole = isComodin ? (linesCount >= 2 ? 'comodin-multilinea' : 'comodin-auxilio') : 'titular';

    const comodinScore = Math.min(
      99,
      Math.round(
        (1 - primaryLine.share) * 48 +
          (1 - top2DriversShare) * 37 +
          Math.min(1, Math.max(0, linesCount - 1) / 3) * 15
      )
    );
    const comodinReason = isComodin
      ? linesCount >= 2
        ? `${linesCount} líneas (${linesBreakdown.slice(0, 4).map((l) => `${l.lineName} ${l.days}d`).join(', ')}) · ${distinctDriversCount} choferes (top 2: ${Math.round(top2DriversShare * 100)}%)`
        : `${distinctDriversCount} choferes distintos en ${primaryLine.lineName} (top 2 solo ${Math.round(top2DriversShare * 100)}%)`
      : hasFixedPair
        ? `Pareja fija en ${primaryLine.lineName}: ${topManana.choferNombre.split(' ')[0]} (M) + ${topTarde.choferNombre.split(' ')[0]} (T)`
        : `Titular habitual en ${primaryLine.lineName} (${Math.round(primaryLine.share * 100)}%)`;

    const calendar14d = dayWindow.map((dk) => {
      const entries = acc.dayMap.get(dk);
      if (entries && entries.length > 0) {
        const main = [...entries].sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))[0];
        return {
          dayKey: dk,
          dow: dayKeyToDow(dk),
          dowShort: DOW_SHORT[dayKeyToDow(dk)],
          status: 'worked',
          codigoLinea: main.codigoLinea,
          lineName: main.lineName,
          driversCount: new Set(entries.filter((x) => x.hasDriver).map((x) => x.driverKey)).size
        };
      }
      const isCovered = isDayMonitored(primaryLine.codigoLinea, dk, isComodin);
      return {
        dayKey: dk,
        dow: dayKeyToDow(dk),
        dowShort: DOW_SHORT[dayKeyToDow(dk)],
        status: isCovered ? 'off' : 'nodata',
        codigoLinea: 0,
        lineName: '',
        driversCount: 0
      };
    });

    const carMulti = carMultiShiftDays.get(acc.coche)?.multiDays || 0;
    const handoverContinuityPct = daysActive > 0 ? Math.min(95, Math.max(58, Math.round(70 + (carMulti / daysActive) * 24 - (isComodin ? 12 : 0)))) : 82;

    carsByNum.set(acc.coche, {
      coche: acc.coche,
      esAdaptado: acc.esAdaptado,
      enLineaAhora: acc.enLineaAhora,
      workedToday: acc.workedToday,
      todayLineCode: acc.todayLineCode,
      todayLineName: acc.todayLineName,
      todayChoferNombre: acc.todayChoferNombre,
      todayChoferKey: acc.todayChoferKey,
      lastSeenAt: acc.lastSeenAt,
      daysActive,
      linesBreakdown,
      linesCount,
      primaryLineCode: primaryLine.codigoLinea,
      primaryLineName: primaryLine.lineName,
      primaryLineShare: primaryLine.share,
      driversBreakdown,
      distinctDriversCount,
      top2DriversShare,
      totalDriverShifts: acc.totalDriverShifts,
      fixedPair: {
        hasFixedPair,
        manana: topManana,
        tarde: topTarde,
        pairCoveragePct
      },
      isComodin,
      carRole,
      comodinScore,
      comodinReason,
      handoverContinuityPct,
      calendar14d
    });
  }

  const driversList = Array.from(driversByKey.values()).sort(
    (a, b) => b.daysWorked - a.daysWorked || a.choferNombre.localeCompare(b.choferNombre, 'es')
  );
  const carsList = Array.from(carsByNum.values()).sort(
    (a, b) => b.daysActive - a.daysActive || a.coche.localeCompare(b.coche, 'es', { numeric: true })
  );

  const driverComodines = driversList
    .filter((d) => d.isComodin || d.isLineComodin)
    .sort((a, b) => Number(b.isComodin) - Number(a.isComodin) || b.comodinScore - a.comodinScore || b.linesCount - a.linesCount);

  const carComodines = carsList
    .filter((c) => c.isComodin)
    .sort((a, b) => b.comodinScore - a.comodinScore || b.linesCount - a.linesCount);

  const maturityLevel = observedDaysCount >= 10 ? 'alta' : observedDaysCount >= 5 ? 'media' : 'inicial';
  const maturityLabel =
    observedDaysCount >= 10
      ? `Historial completo (${observedDaysCount}/14 días) · Alta precisión`
      : observedDaysCount >= 5
        ? `Historial sólido (${observedDaysCount}/14 días) · Buena precisión`
        : observedDaysCount > 0
          ? `Base en aprendizaje (${observedDaysCount}/14 días) · Precisión creciente`
          : 'Sin historial suficiente todavía';

  return {
    todayKey: effToday,
    tomorrowKey,
    dayWindow,
    observedDays,
    observedDaysCount,
    dataMaturity: {
      observedDays: observedDaysCount,
      maxDays: PATTERN_HISTORY_DAYS,
      level: maturityLevel,
      label: maturityLabel
    },
    driversByKey,
    driverNameToKey,
    driversList,
    carsByNum,
    carsList,
    driverComodines,
    carComodines,
    relevoForward,
    relevoBackward,
    observations,
    lineNameByCode,
    resolveDriverKey: (leg, nom) => resolveCanonicalDriver(leg, nom)?.driverKey || ''
  };
}

/**
 * Helper to look up a single Coche or Chofer's 14-day pattern profile for Ficha 14d & directories.
 */
export function getEntityPatternSummary(type, id, patterns) {
  if (!patterns || !id) return null;
  const clean = String(id).trim().toUpperCase().replace(/^#/, '');
  if (!clean) return null;
  if (type === 'coche') {
    return patterns.carsByNum?.get(clean) || null;
  }
  const byLeg = patterns.driversByKey?.get(`leg:${clean.replace(/^LEG:/, '')}`);
  if (byLeg) return byLeg;
  const norm = normDriverText(clean.replace(/^NAME:/, ''));
  const mappedKey = patterns.driverNameToKey?.get(norm);
  if (mappedKey && patterns.driversByKey?.has(mappedKey)) {
    return patterns.driversByKey.get(mappedKey);
  }
  return patterns.driversByKey?.get(`name:${norm}`) || null;
}

/**
 * Computes calibrated candidate probabilities (%) from raw positive utility scores,
 * including a data-maturity uncertainty mass so small histories never produce false 99% claims.
 */
function calibrateCandidateProbabilities(scoredList, { observedDays = 1, maxCeiling = 94, temperature = 0.28 } = {}) {
  if (!Array.isArray(scoredList) || scoredList.length === 0) return [];
  const sorted = [...scoredList].sort((a, b) => b.rawScore - a.rawScore);
  const topScore = sorted[0].rawScore;
  const maturityFactor = Math.min(1, Math.max(0.25, observedDays / 10));
  const ceiling = Math.min(maxCeiling, Math.round(52 + observedDays * 3.1));

  // Unseen / surprise replacement residual mass (shrinks as 14-day history fills out)
  const surpriseScore = Math.max(0.18, topScore * (0.72 - 0.30 * maturityFactor));
  const exps = sorted.map((c) => Math.exp((c.rawScore - topScore) / temperature));
  const surpriseExp = Math.exp((surpriseScore - topScore) / temperature);
  const denom = exps.reduce((a, b) => a + b, 0) + surpriseExp;

  return sorted.map((c, idx) => {
    const rawPct = (exps[idx] / denom) * 100;
    const pct = Math.max(4, Math.min(ceiling, Math.round(rawPct)));
    return { ...c, probabilityPct: pct };
  });
}

/**
 * Predicts an intelligent, globally-coherent Work Plan (Plan de Trabajo) for a line:
 *  - `targetMode === 'today-rest'`: Keeps live/confirmed turnos, predicts upcoming T2 relevos
 *    conditioned on WHO is actually driving T1 and WHICH car they're on, and predicts unstarted slots.
 *  - `targetMode === 'tomorrow'`: Predicts the full next-day plan (Mañana starts + Tarde relevos + cars),
 *    respecting fixed shifts, service rotations, franco probabilities, comodines, and 1-to-1 constraints!
 */
export function predictLineWorkPlan({
  codLinea,
  lineName = '',
  targetMode = 'today-rest', // 'today-rest' | 'tomorrow'
  targetDayKey = '',
  targetTipoDia = '',
  model = null,
  patterns = null,
  todayAssignMap = null,
  liveUnits = [],
  nowSec = 0
} = {}) {
  const cod = Number(codLinea) || Number(model?.codLinea) || 0;
  const pubLine = lineName || patterns?.lineNameByCode?.get(cod) || (cod ? `L${cod}` : '');
  const effToday = patterns?.todayKey || getArgentinaServiceDayKey();
  const isTomorrow = targetMode === 'tomorrow';
  const effTargetDay =
    (/^\d{4}-\d{2}-\d{2}$/.test(String(targetDayKey || '')) ? targetDayKey : '') ||
    (isTomorrow ? shiftDayKeyIso(effToday, 1) : effToday);
  const effNowSec = nowSec > 0 ? (nowSec < 3 * 3600 ? nowSec + 86400 : nowSec) : getArgentinaServiceSecNow();
  const tipoInfo = getCalendarTipoDiaWithHolidays(effTargetDay);
  const effTipo = targetTipoDia || tipoInfo?.tipo || 'habil';
  const observedDays = patterns?.observedDaysCount || 0;

  const schedServices = Array.isArray(model?.fleetSummary?.services) ? model.fleetSummary.services : [];
  const totalServices = schedServices.length;

  if (!patterns || totalServices === 0) {
    return {
      codigoLinea: cod,
      lineName: pubLine,
      targetMode,
      targetDayKey: effTargetDay,
      targetTipoDia: effTipo,
      targetHoliday: tipoInfo?.holiday || null,
      dataMaturity: patterns?.dataMaturity || {
        observedDays: 0,
        maxDays: PATTERN_HISTORY_DAYS,
        level: 'inicial',
        label: 'Sin historial suficiente todavía'
      },
      services: [],
      expectedFrancos: [],
      comodinesHighlight: [],
      kpi: { totalServices: 0, confirmedTurnos: 0, predictedStarts: 0, predictedRelevos: 0, expectedFrancos: 0 }
    };
  }

  // Gather candidate drivers & cars relevant to this line (titulares + multi-line comodines!)
  const lineDrivers = [];
  for (const d of patterns.driversList) {
    const onLine = d.linesBreakdown.find((l) => l.codigoLinea === cod);
    if (onLine || d.isComodin) {
      const franco =
        effTargetDay === patterns.todayKey
          ? d.francoToday
          : effTargetDay === patterns.tomorrowKey
            ? d.francoTomorrow
            : predictDriverFranco(d, effTargetDay, {
                todayKey: effToday,
                nowSec: effNowSec,
                observedValidDays: observedDays
              });
      lineDrivers.push({
        profile: d,
        onLineDays: onLine?.days || 0,
        onLineShare: onLine?.share || 0,
        onLineWeight: onLine?.weight || 0,
        isLineNative: Boolean(onLine),
        franco
      });
    }
  }

  const lineCars = [];
  for (const c of patterns.carsList) {
    const onLine = c.linesBreakdown.find((l) => l.codigoLinea === cod);
    if (onLine || c.isComodin) {
      lineCars.push({
        profile: c,
        onLineDays: onLine?.days || 0,
        onLineShare: onLine?.share || 0,
        onLineWeight: onLine?.weight || 0,
        isLineNative: Boolean(onLine)
      });
    }
  }

  // Live active drivers & cars across ALL lines (cannot be simultaneously assigned to another bus right now!)
  const liveBusyDriversOtherLines = new Set();
  const liveBusyCarsOtherLines = new Set();
  const todayWorkedDrivers = new Set();
  const todayUsedCarsOnLine = new Set();

  if (!isTomorrow) {
    for (const u of liveUnits || []) {
      const uCod = Number(u.codigoLinea);
      const uCar = String(u.identificadorCoche || u.coche || '').trim().toUpperCase();
      const uDrvKey = patterns.resolveDriverKey(u.choferLegajo, u.choferNombre);
      if (uCod && uCod !== cod) {
        if (uDrvKey) liveBusyDriversOtherLines.add(uDrvKey);
        if (uCar) liveBusyCarsOtherLines.add(uCar);
      }
      if (uDrvKey) todayWorkedDrivers.add(uDrvKey);
      if (uCod === cod && uCar) todayUsedCarsOnLine.add(uCar);
    }
    for (const d of patterns.driversList) {
      if (d.workedToday) todayWorkedDrivers.add(d.driverKey);
    }
  }

  // Map confirmed blocks on TODAY from todayAssignMap (plus fallback from today observations)
  const confirmedByBlockId = new Map();
  if (!isTomorrow && todayAssignMap instanceof Map) {
    for (const [bId, assign] of todayAssignMap.entries()) {
      if (!assign || (!assign.coche && !assign.choferNombre)) continue;
      const dKey = patterns.resolveDriverKey(assign.choferLegajo, assign.choferNombre);
      confirmedByBlockId.set(bId, {
        coche: String(assign.coche || '').trim().toUpperCase(),
        driverKey: dKey,
        choferNombre: assign.choferNombre || (dKey ? patterns.driversByKey.get(dKey)?.choferNombre || '' : ''),
        choferLegajo: assign.choferLegajo || (dKey ? patterns.driversByKey.get(dKey)?.choferLegajo || '' : ''),
        esAdaptado: Boolean(assign.esAdaptado),
        enLineaAhora: Boolean(assign.enLineaAhora),
        desvioRaw: assign.desvioRaw || ''
      });
      if (dKey) todayWorkedDrivers.add(dKey);
      if (assign.coche) todayUsedCarsOnLine.add(String(assign.coche).trim().toUpperCase());
    }
  }

  // Track globally assigned drivers & cars during solver passes (prevents double-booking!)
  const claimedDriversByShift = { manana: new Set(), tarde: new Set(), cortado: new Set(), noche: new Set(), all: new Set() };
  const claimedCarsSimultaneous = new Set();

  // Pre-claim confirmed today drivers & cars
  for (const srv of schedServices) {
    for (const blk of srv.turnos || []) {
      const conf = confirmedByBlockId.get(blk.blockId);
      if (!conf) continue;
      const sh = classifyScheduleBlockShift(blk);
      if (conf.driverKey) {
        claimedDriversByShift[sh]?.add(conf.driverKey);
        claimedDriversByShift.all.add(conf.driverKey);
      }
      if (conf.coche) claimedCarsSimultaneous.add(conf.coche);
    }
  }

  // Helper: pick best car for a driver on this line (avoiding simultaneous car collisions)
  const predictCarForDriver = (driverProfile, preferredCar = '', allowAlreadyUsedCar = false) => {
    const scored = [];
    const drvCars = driverProfile?.carsBreakdown || [];
    const drvCarMap = new Map(drvCars.map((x) => [x.coche, x]));

    for (const lc of lineCars) {
      const c = lc.profile;
      const cNum = c.coche;
      if (!allowAlreadyUsedCar && claimedCarsSimultaneous.has(cNum) && cNum !== preferredCar) continue;
      if (!isTomorrow && liveBusyCarsOtherLines.has(cNum) && cNum !== preferredCar) continue;

      const dCar = drvCarMap.get(cNum);
      let score = 0;
      const reasons = [];

      if (preferredCar && cNum === preferredCar) {
        score += 1.45;
        reasons.push('Continúa mismo coche del turno anterior');
      }
      if (dCar) {
        score += 0.95 * Math.min(1, dCar.share * 1.15) + Math.min(0.45, dCar.days * 0.08);
        reasons.push(`Habitual del chofer (${dCar.days}d)`);
      }
      if (lc.isLineNative) {
        score += 0.42 * lc.onLineShare + Math.min(0.25, lc.onLineDays * 0.04);
      } else if (c.isComodin) {
        score += 0.24;
        reasons.push('Coche comodín disponible');
      }
      if (c.fixedPair?.hasFixedPair && driverProfile) {
        const inPair =
          c.fixedPair.manana?.driverKey === driverProfile.driverKey ||
          c.fixedPair.tarde?.driverKey === driverProfile.driverKey;
        if (inPair) {
          score += 0.55;
          reasons.push('Pareja titular del coche');
        } else {
          score -= 0.25; // Don't steal another pair's fixed bus unless needed
        }
      }
      if (score <= 0.15) continue;
      scored.push({
        coche: cNum,
        esAdaptado: c.esAdaptado,
        isComodin: c.isComodin,
        rawScore: score,
        reason: reasons[0] || (lc.isLineNative ? `Flota ${pubLine}` : 'Comodín')
      });
    }

    if (scored.length === 0) return { primary: null, alternatives: [] };
    const cal = calibrateCandidateProbabilities(scored, { observedDays, maxCeiling: 93, temperature: 0.34 });
    return {
      primary: cal[0],
      alternatives: cal.slice(1, 3)
    };
  };

  // Phase 1: Collect all T1 / Starter blocks needing prediction and solve 1-to-1 globally!
  const startSlots = [];
  for (const srv of schedServices) {
    const turnos = srv.turnos || [];
    if (turnos.length === 0) continue;
    const t1 = turnos[0];
    const conf = confirmedByBlockId.get(t1.blockId);
    if (conf) continue;
    const isPastToday = !isTomorrow && effNowSec > t1.endSec + 20 * 60;
    if (isPastToday) continue; // Already passed without record
    startSlots.push({ srv, blk: t1, shift: classifyScheduleBlockShift(t1) });
  }

  // Score every (startSlot, lineDriver) pair
  const startCandidatesByBlock = new Map();
  for (const slot of startSlots) {
    const cands = [];
    for (const ld of lineDrivers) {
      const d = ld.profile;
      if (!isTomorrow && liveBusyDriversOtherLines.has(d.driverKey)) continue;
      if (claimedDriversByShift.all.has(d.driverKey)) continue;
      // On today-rest, don't suggest someone who already worked a morning shift for another morning shift
      if (!isTomorrow && todayWorkedDrivers.has(d.driverKey) && slot.shift === 'manana') continue;

      const shiftCompat = getShiftCompatibility(d.shiftProfile, slot.shift);
      if (shiftCompat < 0.12 && d.shiftProfile.shiftConsistencyPct >= 80) continue; // Fixed opposite-shift guard!

      const workProb = Math.max(0.05, 1 - ld.franco.probabilityPct / 100);
      // Bayesian multiplicative availability: high-franco drivers (>=55%) genuinely yield to available covers!
      const availFactor = ld.franco.probabilityPct >= 55 ? Math.pow(workProb, 1.35) : workProb;
      const lineLoyalty = ld.isLineNative ? 0.45 + 0.55 * ld.onLineShare : d.isComodin ? 0.36 : 0.05;
      if (lineLoyalty < 0.1) continue;

      const drvLinePat = d.servicePatternsByLine?.get(cod) || d.servicePattern;
      const workedYestSrv = isTomorrow && d.todayLineCode === cod ? d.todayServiceNum : 0;
      const srvMatch = scoreServiceMatchForDriver(drvLinePat, slot.srv.serviceNumber, effTargetDay, totalServices, workedYestSrv);

      const recencyBoost = Math.min(0.35, ld.onLineDays * 0.05);
      const affinityScore =
        0.55 +
        shiftCompat * 1.15 +
        lineLoyalty * 0.9 +
        srvMatch.score * 0.85 +
        recencyBoost +
        (d.isComodin && !ld.isLineNative ? -0.12 : 0);
      const rawScore = Math.max(0.05, affinityScore * availFactor);

      const reasons = [];
      reasons.push(`Turno ${d.shiftProfile.shiftLabel} (${d.shiftProfile.shiftConsistencyPct}%)`);
      if (srvMatch.reason) reasons.push(srvMatch.reason);
      if (d.isComodin) reasons.push('Chofer comodín');
      else if (ld.onLineDays >= 2) reasons.push(`${ld.onLineDays}d en ${pubLine}`);

      cands.push({
        driverKey: d.driverKey,
        choferNombre: d.choferNombre,
        choferLegajo: d.choferLegajo,
        isComodin: d.isComodin,
        isLineComodin: d.isLineComodin,
        shiftLabel: d.shiftProfile.shiftLabel,
        francoPct: ld.franco.probabilityPct,
        rawScore,
        reasons: reasons.slice(0, 3),
        profile: d
      });
    }
    cands.sort((a, b) => b.rawScore - a.rawScore);
    startCandidatesByBlock.set(slot.blk.blockId, cands);
  }

  // Global 1-to-1 greedy highest-confidence assignment across all start slots
  const predictedStartByBlock = new Map();
  const pendingStarts = [...startSlots];
  const assignedStartDrivers = new Set();

  while (pendingStarts.length > 0) {
    let bestIdx = -1;
    let bestTop = null;
    let bestPriority = -Infinity;

    for (let i = 0; i < pendingStarts.length; i++) {
      const slot = pendingStarts[i];
      const avail = (startCandidatesByBlock.get(slot.blk.blockId) || []).filter((c) => !assignedStartDrivers.has(c.driverKey));
      if (avail.length === 0) continue;
      // Prioritize slots with strongest top score + margin (so fixed-service drivers lock their exact service first!)
      const margin = avail.length > 1 ? avail[0].rawScore - avail[1].rawScore : 0.4;
      const prio = avail[0].rawScore + margin * 0.65;
      if (prio > bestPriority) {
        bestPriority = prio;
        bestIdx = i;
        bestTop = { slot, avail };
      }
    }

    if (bestIdx < 0 || !bestTop) break;
    pendingStarts.splice(bestIdx, 1);

    const { slot, avail } = bestTop;
    const calibrated = calibrateCandidateProbabilities(avail.slice(0, 6), { observedDays, maxCeiling: 91, temperature: 0.34 });
    const winner = calibrated[0];
    assignedStartDrivers.add(winner.driverKey);
    claimedDriversByShift[slot.shift]?.add(winner.driverKey);
    claimedDriversByShift.all.add(winner.driverKey);

    const carPred = predictCarForDriver(winner.profile, '', false);
    if (carPred.primary?.coche) {
      claimedCarsSimultaneous.add(carPred.primary.coche);
    }

    predictedStartByBlock.set(slot.blk.blockId, {
      winner,
      alternatives: calibrated.slice(1, 3),
      car: carPred.primary,
      carAlternatives: carPred.alternatives
    });
  }

  // Phase 2: Predict ALL T2 (and subsequent T3+) Relevo / Continuation turnos tier-by-tier!
  const predictedRelevoByBlock = new Map();
  const assignedRelevoDrivers = new Set();
  const maxTurnos = schedServices.reduce((m, srv) => Math.max(m, (srv.turnos || []).length), 0);

  for (let ti = 1; ti < maxTurnos; ti++) {
    const tierSlots = [];
    for (const srv of schedServices) {
      const turnos = srv.turnos || [];
      if (turnos.length <= ti) continue;
      const blk = turnos[ti];
      const prevBlk = turnos[ti - 1];
      const conf = confirmedByBlockId.get(blk.blockId);
      if (conf) continue;
      const isPastToday = !isTomorrow && effNowSec > blk.endSec + 20 * 60;
      if (isPastToday) continue;

      const prevConf = confirmedByBlockId.get(prevBlk.blockId) || null;
      const prevPred =
        ti === 1 ? predictedStartByBlock.get(prevBlk.blockId) || null : predictedRelevoByBlock.get(prevBlk.blockId) || null;
      const prevDriverKey = prevConf?.driverKey || prevPred?.winner?.driverKey || '';
      const prevDriverName = prevConf?.choferNombre || prevPred?.winner?.choferNombre || '';
      const prevCar = prevConf?.coche || prevPred?.car?.coche || '';
      const prevIsConfirmed = Boolean(prevConf);

      tierSlots.push({
        srv,
        blk,
        prevBlk,
        shift: classifyScheduleBlockShift(blk),
        isRelevo: Boolean(prevBlk.relevoToNext || blk.relevoFromPrev),
        isCortadoResume: Boolean(blk.resumesFromCortado),
        prevDriverKey,
        prevDriverName,
        prevCar,
        prevIsConfirmed
      });
    }
    if (tierSlots.length === 0) continue;

    // Score every (relevoSlot, candidate) using Bayesian multiplicative availability + handover graph + car affinity!
    const relevoCandidatesByBlock = new Map();
    const titularFrancoAlertByBlock = new Map();

    for (const slot of tierSlots) {
      const prevDriverProfile = slot.prevDriverKey ? patterns.driversByKey.get(slot.prevDriverKey) : null;
      const prevCarProfile = slot.prevCar ? patterns.carsByNum.get(slot.prevCar) : null;
      const directEdges = slot.prevDriverKey ? patterns.relevoForward.get(slot.prevDriverKey) : null;

      // Check if the habitual relieving partner (or car's habitual Tarde titular) is likely on FRANCO!
      let habitualPartner = null;
      if (prevDriverProfile?.usualRelievers?.length > 0) {
        habitualPartner = prevDriverProfile.usualRelievers[0];
      } else if (prevCarProfile?.fixedPair?.tarde && prevCarProfile.fixedPair.tarde.driverKey !== slot.prevDriverKey) {
        habitualPartner = prevCarProfile.fixedPair.tarde;
      }
      let francoAlert = null;
      if (habitualPartner) {
        const hEntry = lineDrivers.find((x) => x.profile.driverKey === habitualPartner.driverKey);
        if (hEntry && hEntry.franco.probabilityPct >= 52) {
          francoAlert = {
            driverKey: hEntry.profile.driverKey,
            choferNombre: hEntry.profile.choferNombre,
            francoPct: hEntry.franco.probabilityPct,
            reason: hEntry.franco.reasons[0] || 'Probable franco'
          };
          titularFrancoAlertByBlock.set(slot.blk.blockId, francoAlert);
        }
      }

      const cands = [];
      for (const ld of lineDrivers) {
        const d = ld.profile;
        if (!isTomorrow && liveBusyDriversOtherLines.has(d.driverKey)) continue;
        // Same driver only allowed if this is a weekday cortado resume (same driver returns for afternoon piece)
        if (d.driverKey === slot.prevDriverKey && !slot.isCortadoResume) continue;
        if (claimedDriversByShift.all.has(d.driverKey) && !(slot.isCortadoResume && d.driverKey === slot.prevDriverKey)) {
          continue;
        }
        // On today-rest, exclude anyone who ALREADY worked today (unless cortado resume)
        if (!isTomorrow && todayWorkedDrivers.has(d.driverKey) && !slot.isCortadoResume) continue;

        const shiftCompat =
          slot.isCortadoResume && d.driverKey === slot.prevDriverKey
            ? 1.0
            : getShiftCompatibility(d.shiftProfile, slot.shift);
        if (shiftCompat < 0.12 && d.shiftProfile.shiftConsistencyPct >= 80) continue;

        const workProb = Math.max(0.05, 1 - ld.franco.probabilityPct / 100);
        const availFactor = ld.franco.probabilityPct >= 55 ? Math.pow(workProb, 1.35) : workProb;
        const lineLoyalty = ld.isLineNative ? 0.42 + 0.58 * ld.onLineShare : d.isComodin ? 0.42 : 0.04;
        if (lineLoyalty < 0.1) continue;

        // Signal 1: Direct historical handover (prevDriver -> d)
        const edge = directEdges?.get(d.driverKey) || null;
        const directHandoverScore = edge ? Math.min(1.85, 0.75 + edge.weight * 0.48 + edge.count * 0.16) : 0;

        // Signal 2: Affinity with the exact car (slot.prevCar)
        const carAffinityRec = slot.prevCar ? d.carsBreakdown.find((x) => x.coche === slot.prevCar) : null;
        const carAffinityScore = carAffinityRec
          ? Math.min(1.25, 0.45 + carAffinityRec.share * 0.65 + carAffinityRec.days * 0.07)
          : 0;

        // Signal 3: Car's detected fixed Tarde titular
        const isCarFixedTarde = Boolean(prevCarProfile?.fixedPair?.tarde?.driverKey === d.driverKey);
        const fixedPairBoost = isCarFixedTarde ? 0.55 : 0;

        // Signal 4: Comodín franco-cover boost when habitual partner is likely on franco!
        const hasFrancoAlert = Boolean(francoAlert);
        const comodinCoverBoost =
          hasFrancoAlert && (d.isComodin || d.isLineComodin) && ld.franco.probabilityPct < 45 ? 0.65 : 0;

        // Signal 5: Cortado same-driver return
        const cortadoSameBoost = slot.isCortadoResume && d.driverKey === slot.prevDriverKey ? 1.45 : 0;

        const affinityScore =
          0.45 +
          directHandoverScore +
          carAffinityScore +
          fixedPairBoost +
          comodinCoverBoost +
          cortadoSameBoost +
          shiftCompat * 1.1 +
          lineLoyalty * 0.65;
        // Bayesian multiplicative availability: if habitual partner has 80% franco (availFactor ~0.11),
        // an available cover/comodín (~0.90) naturally wins #1 and the franco titular drops to Alternativas!
        const rawScore = Math.max(0.05, affinityScore * availFactor);

        const reasons = [];
        if (cortadoSameBoost > 0) {
          reasons.push('Retoma su corte habitual');
        } else if (hasFrancoAlert && (d.isComodin || d.isLineComodin) && ld.franco.probabilityPct < 45) {
          reasons.push('Comodín cubre franco del titular');
        } else if (edge) {
          reasons.push(`Relevó a ${slot.prevDriverName.split(' ')[0]} ${edge.count} ${edge.count === 1 ? 'vez' : 'veces'}`);
        } else if (carAffinityRec) {
          reasons.push(`Habitual en coche #${slot.prevCar} (${carAffinityRec.days}d)`);
        }
        reasons.push(`Turno ${d.shiftProfile.shiftLabel} (${d.shiftProfile.shiftConsistencyPct}%)`);
        if (d.isComodin && !reasons.some((r) => r.includes('Comodín'))) reasons.push('Chofer comodín');

        cands.push({
          driverKey: d.driverKey,
          choferNombre: d.choferNombre,
          choferLegajo: d.choferLegajo,
          isComodin: d.isComodin,
          isLineComodin: d.isLineComodin,
          shiftLabel: d.shiftProfile.shiftLabel,
          francoPct: ld.franco.probabilityPct,
          rawScore,
          reasons: reasons.slice(0, 3),
          profile: d
        });
      }
      cands.sort((a, b) => b.rawScore - a.rawScore);
      relevoCandidatesByBlock.set(slot.blk.blockId, cands);
    }

    // Global 1-to-1 greedy highest-confidence matching across this tier's relevo slots
    const pendingRelevos = [...tierSlots];

    while (pendingRelevos.length > 0) {
      let bestIdx = -1;
      let bestTop = null;
      let bestPriority = -Infinity;

      for (let i = 0; i < pendingRelevos.length; i++) {
        const slot = pendingRelevos[i];
        const avail = (relevoCandidatesByBlock.get(slot.blk.blockId) || []).filter(
          (c) => !assignedRelevoDrivers.has(c.driverKey)
        );
        if (avail.length === 0) continue;
        const margin = avail.length > 1 ? avail[0].rawScore - avail[1].rawScore : 0.45;
        // Confirmed T1 relevos (today-rest) get top priority
        const prio = avail[0].rawScore + margin * 0.7 + (slot.prevIsConfirmed ? 0.5 : 0);
        if (prio > bestPriority) {
          bestPriority = prio;
          bestIdx = i;
          bestTop = { slot, avail };
        }
      }

      if (bestIdx < 0 || !bestTop) break;
      pendingRelevos.splice(bestIdx, 1);

      const { slot, avail } = bestTop;
      const calibrated = calibrateCandidateProbabilities(avail.slice(0, 6), {
        observedDays,
        maxCeiling: slot.prevIsConfirmed ? 94 : 89,
        temperature: 0.34
      });
      const winner = calibrated[0];
      assignedRelevoDrivers.add(winner.driverKey);
      claimedDriversByShift[slot.shift]?.add(winner.driverKey);
      claimedDriversByShift.all.add(winner.driverKey);

      // Predict car for relevo: on relevo-en-linea, almost always continues with prevCar!
      let carObj = null;
      let carAlts = [];
      if (slot.prevCar && (slot.isRelevo || slot.isCortadoResume)) {
        const prevCarProf = patterns.carsByNum.get(slot.prevCar);
        const contPct = Math.min(
          95,
          Math.round((prevCarProf?.handoverContinuityPct || 84) * (slot.prevIsConfirmed ? 1.04 : 0.96))
        );
        carObj = {
          coche: slot.prevCar,
          esAdaptado: Boolean(prevCarProf?.esAdaptado),
          isComodin: Boolean(prevCarProf?.isComodin),
          probabilityPct: contPct,
          reason: slot.prevIsConfirmed ? 'Continúa mismo coche en línea' : `Continúa coche del T${ti}`
        };
      } else {
        const carPred = predictCarForDriver(winner.profile, slot.prevCar, true);
        carObj = carPred.primary;
        carAlts = carPred.alternatives;
      }

      const rawAlert = titularFrancoAlertByBlock.get(slot.blk.blockId) || null;
      const finalAlert =
        rawAlert && rawAlert.driverKey === winner.driverKey
          ? { ...rawAlert, reason: `${rawAlert.reason} · único relevo disponible` }
          : rawAlert;

      predictedRelevoByBlock.set(slot.blk.blockId, {
        winner,
        alternatives: calibrated.slice(1, 3),
        car: carObj,
        carAlternatives: carAlts,
        titularFrancoAlert: finalAlert,
        relievesDriverName: slot.prevDriverName,
        relievesDriverKey: slot.prevDriverKey
      });
    }
  }

  // Assemble clean Service-by-Service Work Plan output
  let confirmedTurnos = 0;
  let predictedStarts = 0;
  let predictedRelevos = 0;

  const servicesOut = schedServices.map((srv) => {
    const turnosOut = (srv.turnos || []).map((blk, ti) => {
      const shift = classifyScheduleBlockShift(blk);
      const conf = confirmedByBlockId.get(blk.blockId);
      const isPastToday = !isTomorrow && effNowSec > blk.endSec + 20 * 60;

      if (conf) {
        confirmedTurnos++;
        return {
          blockId: blk.blockId,
          turnoIndex: blk.turnoIndex || ti + 1,
          shift,
          shiftLabel: SHIFT_LABELS[shift] || 'Turno',
          startSec: blk.startSec,
          endSec: blk.endSec,
          startHHMM: formatSecHHMM(blk.startSec),
          endHHMM: formatSecHHMM(blk.endSec),
          isRelevo: Boolean(ti > 0 && (blk.relevoFromPrev || srv.turnos[ti - 1]?.relevoToNext)),
          isCortado: Boolean(blk.isCortado || blk.resumesFromCortado),
          status: conf.enLineaAhora ? 'en_linea' : isPastToday ? 'finalizado' : 'confirmado',
          coche: conf.coche,
          cochePct: 100,
          esAdaptado: conf.esAdaptado,
          driverKey: conf.driverKey,
          choferNombre: conf.choferNombre,
          choferLegajo: conf.choferLegajo,
          probabilityPct: 100,
          desvioRaw: conf.desvioRaw,
          reasons: [conf.enLineaAhora ? 'En línea ahora (GPS real)' : 'Registrado hoy'],
          alternatives: [],
          titularFrancoAlert: null,
          relievesDriverName: ''
        };
      }

      const pred = ti === 0 ? predictedStartByBlock.get(blk.blockId) : predictedRelevoByBlock.get(blk.blockId);
      if (pred?.winner) {
        if (ti === 0) predictedStarts++;
        else predictedRelevos++;
        return {
          blockId: blk.blockId,
          turnoIndex: blk.turnoIndex || ti + 1,
          shift,
          shiftLabel: SHIFT_LABELS[shift] || 'Turno',
          startSec: blk.startSec,
          endSec: blk.endSec,
          startHHMM: formatSecHHMM(blk.startSec),
          endHHMM: formatSecHHMM(blk.endSec),
          isRelevo: Boolean(ti > 0 && (blk.relevoFromPrev || srv.turnos[ti - 1]?.relevoToNext)),
          isCortado: Boolean(blk.isCortado || blk.resumesFromCortado),
          status: 'predicho',
          coche: pred.car?.coche || '',
          cochePct: pred.car?.probabilityPct || 0,
          cocheReason: pred.car?.reason || '',
          esAdaptado: Boolean(pred.car?.esAdaptado),
          carIsComodin: Boolean(pred.car?.isComodin),
          driverKey: pred.winner.driverKey,
          choferNombre: pred.winner.choferNombre,
          choferLegajo: pred.winner.choferLegajo,
          driverIsComodin: Boolean(pred.winner.isComodin || pred.winner.isLineComodin),
          probabilityPct: pred.winner.probabilityPct,
          reasons: pred.winner.reasons || [],
          alternatives: (pred.alternatives || []).map((a) => ({
            driverKey: a.driverKey,
            choferNombre: a.choferNombre,
            choferLegajo: a.choferLegajo,
            probabilityPct: a.probabilityPct,
            isComodin: Boolean(a.isComodin || a.isLineComodin)
          })),
          titularFrancoAlert: pred.titularFrancoAlert || null,
          relievesDriverName: pred.relievesDriverName || ''
        };
      }

      return {
        blockId: blk.blockId,
        turnoIndex: blk.turnoIndex || ti + 1,
        shift,
        shiftLabel: SHIFT_LABELS[shift] || 'Turno',
        startSec: blk.startSec,
        endSec: blk.endSec,
        startHHMM: formatSecHHMM(blk.startSec),
        endHHMM: formatSecHHMM(blk.endSec),
        isRelevo: Boolean(ti > 0 && (blk.relevoFromPrev || srv.turnos[ti - 1]?.relevoToNext)),
        isCortado: Boolean(blk.isCortado || blk.resumesFromCortado),
        status: isPastToday ? 'sin_registro' : 'sin_datos',
        coche: '',
        cochePct: 0,
        esAdaptado: false,
        driverKey: '',
        choferNombre: '',
        choferLegajo: '',
        probabilityPct: 0,
        reasons: [isPastToday ? 'Turno ya transcurrido sin registro' : 'Sin suficientes datos históricos'],
        alternatives: [],
        titularFrancoAlert: null,
        relievesDriverName: ''
      };
    });

    return {
      serviceNumber: srv.serviceNumber,
      turnos: turnosOut
    };
  });

  // Expected francos among THIS line's habitual drivers for targetDayKey
  const expectedFrancos = lineDrivers
    .filter((ld) => ld.isLineNative && ld.profile.primaryLineCode === cod && ld.franco.probabilityPct >= 50)
    .map((ld) => ({
      driverKey: ld.profile.driverKey,
      choferNombre: ld.profile.choferNombre,
      choferLegajo: ld.profile.choferLegajo,
      shiftLabel: ld.profile.shiftProfile.shiftLabel,
      primaryCar: ld.profile.primaryCar,
      francoPct: ld.franco.probabilityPct,
      confidence: ld.franco.confidence,
      consecutiveWorkDays: ld.franco.consecutiveWorkDays,
      reasons: ld.franco.reasons,
      calendar14d: ld.profile.calendar14d
    }))
    .sort((a, b) => b.francoPct - a.francoPct);

  const comodinesHighlight = lineDrivers
    .filter((ld) => ld.profile.isComodin && ld.onLineDays > 0)
    .slice(0, 6)
    .map((ld) => ({
      driverKey: ld.profile.driverKey,
      choferNombre: ld.profile.choferNombre,
      shiftLabel: ld.profile.shiftProfile.shiftLabel,
      linesCount: ld.profile.linesCount,
      comodinScore: ld.profile.comodinScore,
      francoPct: ld.franco.probabilityPct
    }));

  return {
    codigoLinea: cod,
    lineName: pubLine,
    targetMode,
    targetDayKey: effTargetDay,
    targetTipoDia: effTipo,
    targetHoliday: tipoInfo?.holiday || null,
    dataMaturity: patterns.dataMaturity,
    services: servicesOut,
    expectedFrancos,
    comodinesHighlight,
    kpi: {
      totalServices,
      confirmedTurnos,
      predictedStarts,
      predictedRelevos,
      expectedFrancos: expectedFrancos.length
    }
  };
}
