import { distanceMeters, formatDistance, formatBlocks, getApiBase } from './api.js';
import { playArrivalChime } from './audio.js';
import { projectOnPolyline, sampleBranchAtAlong } from './trajectory.js';
import { formatStopName, formatBanderaName } from './text-format.js';
import {
  getDirectGpsNativePlugin,
  haptic,
  notifyArrival,
  showSystemNotification,
  closeSystemNotification,
  setKeepAwake,
  startBackgroundKeepAlive,
  updateBackgroundSessionMetadata,
  stopBackgroundKeepAlive
} from './native.js';
import {
  isSpeechSupported,
  speakText,
  speakAfterNotification,
  cancelPendingSpeech,
  formatCocheForTts,
  formatLineaForTts,
  formatStopNameForTts,
  formatDriverForTts
} from './tts.js';

export {
  isSpeechSupported,
  speakText,
  speakAfterNotification,
  cancelPendingSpeech,
  formatCocheForTts,
  formatLineaForTts,
  formatStopNameForTts,
  formatDriverForTts
};

export const LIVE_TRACK_NOTIFICATION_TAG = 'direct-gps-live-track';
const STORAGE_LIVE_TRIP_KEY = 'directgps_live_trip_session_v1';

/**
 * Construye una barra horizontal recta estilo Uber donde el colectivo avanza
 * estrictamente de izquierda (0.0) a derecha (1.0) hacia el punto de llegada.
 */
export function buildUberProgressLine(
  progress01 = 0,
  { segments = 12, busGlyph = '🚌', endGlyph = '◉', filledChar = '━', emptyChar = '─' } = {}
) {
  const p = Math.max(0, Math.min(1, Number.isFinite(Number(progress01)) ? Number(progress01) : 0));
  const segs = Math.max(6, Math.min(20, Math.round(segments)));
  const pos = Math.round(p * segs);
  const left = filledChar.repeat(pos);
  const right = emptyChar.repeat(Math.max(0, segs - pos));
  return `${left}${busGlyph}${right}${endGlyph}`;
}

/**
 * Devuelve ÚNICAMENTE la hora programada REAL del diagrama oficial (nunca estimada).
 */
export function resolveRealScheduledHHMM(bus) {
  if (!bus) return '';
  const raw = String(bus.turnoProgramado || '').trim();
  if (/^\d{1,2}:\d{2}/.test(raw)) return raw.slice(0, 5);
  return '';
}

function shortStopLabel(name, maxLen = 24) {
  const clean = formatStopNameForTts(name);
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trim()}…`;
}

function rideComputeBearingDeg(lat1, lng1, lat2, lng2) {
  const f1 = (Number(lat1) * Math.PI) / 180;
  const f2 = (Number(lat2) * Math.PI) / 180;
  const dl = ((Number(lng2) - Number(lng1)) * Math.PI) / 180;
  const y = Math.sin(dl) * Math.cos(f2);
  const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
  if (Math.abs(x) < 1e-12 && Math.abs(y) < 1e-12) return null;
  return (((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360;
}

function rideAngleDiffDeg(a, b) {
  if (!Number.isFinite(Number(a)) || !Number.isFinite(Number(b))) return null;
  return Math.abs((((Number(a) - Number(b)) % 360) + 540) % 360 - 180);
}

/**
 * Calcula la distancia anticipada ideal (sobre el trazado) para anunciar la próxima parada
 * en Modo Pasajero: avisa ~240-340 m antes (~25-30 s según velocidad) con resguardo para
 * cuadras cortas para nunca anunciar antes de pasar la parada anterior.
 */
export function computePassengerStopAlertDistanceM(speedMps = null, segLenM = null) {
  const effSpeed =
    Number.isFinite(Number(speedMps)) && Number(speedMps) >= 1.5 ? Number(speedMps) : 7.5;
  const baseM = Math.max(240, Math.min(340, Math.round(effSpeed * 24 + 80)));
  if (Number.isFinite(Number(segLenM)) && Number(segLenM) > 120) {
    return Math.max(175, Math.min(baseM, Math.round(Number(segLenM) * 0.82)));
  }
  return baseM;
}

/**
 * Deduplica y ordena las paradas de un ramal a lo largo de su polilínea (`along` ascendente).
 */
export function normalizeOrderedStopsForRide(branch) {
  if (!branch || !Array.isArray(branch.orderedStops)) return [];
  const out = [];
  const seen = new Set();
  for (const st of branch.orderedStops) {
    const id = String(st?.id || '').trim().toUpperCase();
    const lat = Number(st?.lat);
    const lng = Number(st?.lng);
    if (!id || seen.has(id) || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    seen.add(id);
    let along = Number(st.along);
    if (!Number.isFinite(along) && Array.isArray(branch.pts) && branch.pts.length >= 2) {
      const proj = projectOnPolyline(branch.pts, branch.cum, lat, lng);
      along = proj ? proj.along : 0;
    }
    out.push({
      id,
      nombre: st.nombre || st.descripcion || id,
      cleanName: formatStopNameForTts(st.nombre || st.descripcion || id),
      lat,
      lng,
      along: Number.isFinite(along) ? along : 0
    });
  }
  out.sort((a, b) => a.along - b.along);
  return out;
}

/**
 * Construye el texto hablado natural en español para un aviso de arribo de colectivo.
 */
export function buildArrivalSpeechMessage({ lineName = '', coche = '', etaMin = null, stopName = '' } = {}) {
  const linePart = lineName ? `Línea ${formatLineaForTts(lineName)}` : 'Colectivo';
  const cochePart = coche ? `, coche ${formatCocheForTts(coche)}` : '';
  let etaPart = '';
  if (etaMin === 0) etaPart = ', arribando ahora';
  else if (etaMin === 1) etaPart = ', a un minuto';
  else if (Number.isFinite(Number(etaMin)) && Number(etaMin) > 1) {
    etaPart = `, a ${Math.round(Number(etaMin))} minutos`;
  }
  const stopPart = stopName ? ` en ${formatStopNameForTts(stopName)}` : '';
  return `${linePart}${cochePart}${etaPart}${stopPart}.`;
}

/**
 * Construye el payload completo para la notificación estilo Uber en la barra de estado Android.
 * Incluye siempre: barra horizontal recta izquierda->derecha, chofer, coche, minutos de arribo
 * y hora programada REAL (nunca estimada).
 */
export function buildUberNotificationPayload(snap) {
  if (!snap || snap.phase === 'idle') return null;

  const lineName = snap.lineName || 'Línea';
  const cocheTxt = snap.coche ? `#${snap.coche}` : 's/d';
  const driverTxt = snap.choferNombre || 'Chofer s/d';
  const schedTxt = snap.scheduledHHMM || 's/d';
  const progressBar = buildUberProgressLine(snap.progress01 ?? 0, { segments: 12 });

  if (snap.phase === 'onboard') {
    const isDriver = snap.rideRole === 'driver';
    const nextStopClean = formatStopName(snap.nextStop?.nombre || snap.nextStop?.cleanName || '') || 'Fin de bandera';
    const nextStopShort = shortStopLabel(nextStopClean, 24);
    const prettyBandera = snap.bandera ? formatBanderaName(snap.bandera) : '';
    const prettyFinalStop = snap.finalStopName ? formatStopName(snap.finalStopName) : '';
    const distPart =
      Number.isFinite(snap.distToNextM) && snap.distToNextM !== null
        ? ` · ${formatDistance(snap.distToNextM)}`
        : '';
    const remCount = Math.max(0, Number(snap.remainingStops) || 0);
    const desvioPart = isDriver && snap.driverDesvioRaw ? ` · ${snap.driverDesvioRaw}` : '';
    const title = snap.arrivingNow
      ? `🔔 ARRIBANDO · ${nextStopClean}`
      : isDriver
        ? `🎛️ Chofer ${lineName}${snap.coche ? ` #${snap.coche}` : ''}${desvioPart}`
        : `🚌 A bordo ${lineName}${snap.coche ? ` #${snap.coche}` : ''} → ${nextStopShort}`;

    // La línea recta de progreso es exclusiva de arribos; A Bordo muestra un resumen limpio de próxima parada
    const lines = isDriver
      ? [
          `Próx: ${nextStopClean}${distPart}`,
          `${prettyBandera ? `${prettyBandera} · ` : ''}GPS celular${desvioPart}`,
          remCount > 0
            ? `${remCount} ${remCount === 1 ? 'parada' : 'paradas'} en bandera`
            : 'Fin de bandera · continúa siguiente'
        ]
      : [
          `Próxima parada: ${nextStopClean}${distPart}`,
          `Chofer: ${driverTxt} · Coche ${cocheTxt} · Prog. real: ${schedTxt}`,
          remCount > 0
            ? `${remCount} ${remCount === 1 ? 'parada restante' : 'paradas restantes'}${prettyFinalStop ? ` · Fin: ${shortStopLabel(prettyFinalStop, 18)}` : ''}`
            : 'Fin de bandera · continúa automáticamente'
        ];

    return {
      title,
      body: lines.join('\n'),
      tag: LIVE_TRACK_NOTIFICATION_TAG,
      actions: [{ action: 'alight', title: '🚪 Bajar' }],
      data: {
        phase: 'onboard',
        rideRole: isDriver ? 'driver' : 'passenger',
        stopId: snap.originStop?.id || '',
        lineName,
        coche: snap.coche || ''
      }
    };
  }

  // Waiting or Boarding-Armed phase
  const stopShort = shortStopLabel(formatStopName(snap.originStop?.nombre || '') || snap.originStop?.id || 'Tu parada', 24);
  const hasEta = Number.isFinite(snap.etaMin) && snap.etaMin !== null;
  const etaCompact = !hasEta ? 'En camino' : snap.etaMin <= 0 ? 'ARRIBANDO' : `${snap.etaMin} min`;
  const title =
    hasEta && snap.etaMin <= 0
      ? `🔔 ${lineName} ARRIBANDO · Coche ${cocheTxt}`
      : `🚌 ${lineName} · ${etaCompact} · Coche ${cocheTxt}`;

  const distLine =
    Number.isFinite(snap.distM) && snap.distM > 0
      ? `A ${formatDistance(snap.distM)} (${formatBlocks(snap.distM)} c.)`
      : 'Acercándose a tu parada';

  const statusLine =
    snap.phase === 'boarding_armed'
      ? `✅ Subir listo · activa modo viaje al llegar${snap.minuteByMinute ? ' · Min a min' : ''}`
      : `${distLine}${snap.minuteByMinute ? ' · Aviso min a min' : ''}`;

  const lines = [
    `${progressBar} ${stopShort}`,
    `Chofer: ${driverTxt} · Coche ${cocheTxt}`,
    `Arribo: ${etaCompact} · Prog. real: ${schedTxt}`,
    statusLine
  ];

  const actions =
    snap.phase === 'boarding_armed'
      ? [
          { action: 'board-now', title: '🚌 Ya subí' },
          { action: 'stop-track', title: '✕ Detener' }
        ]
      : [
          { action: 'board', title: '🚌 Subir' },
          { action: 'stop-track', title: '✕ Detener' }
        ];

  return {
    title,
    body: lines.join('\n'),
    tag: LIVE_TRACK_NOTIFICATION_TAG,
    actions,
    data: {
      phase: snap.phase,
      stopId: snap.originStop?.id || '',
      lineName,
      coche: snap.coche || ''
    }
  };
}

/**
 * Controlador completo de Viaje en Vivo estilo Uber:
 *  - Fase `waiting`: sigue la línea/coche seleccionado en barra de estado Android + alerta minuto a minuto
 *  - Fase `boarding_armed`: usuario tocó "Subir"; al llegar el colectivo pasa automáticamente a `onboard`
 *  - Fase `onboard`: modo accesible para no videntes; avisa cada próxima parada con timbre nativo + TTS
 *    ("Arribando, <parada>") usando GPS del celular (con respaldo GPS del colectivo) hasta tocar "Bajar".
 */
export class LiveTripTracker {
  constructor({ onUpdate, onToast, onAnnounce, onStopArrival, onPhoneGps, onBranchRollover, onAlight } = {}) {
    this.onUpdate = onUpdate || (() => {});
    this.onToast = onToast || (() => {});
    this.onAnnounce = onAnnounce || (() => {});
    this.onStopArrival = onStopArrival || (() => {});
    this.onPhoneGps = onPhoneGps || (() => {});
    this.onBranchRollover = onBranchRollover || (() => {});
    this.onAlight = onAlight || (() => {});

    this.phase = 'idle'; // 'idle' | 'waiting' | 'boarding_armed' | 'onboard'
    this.rideRole = 'passenger'; // 'passenger' | 'driver'
    this.lineName = '';
    this.codLinea = 0;
    this.coche = '';
    this.choferNombre = '';
    this.choferLegajo = '';
    this.bandera = '';
    this.scheduledHHMM = '';
    this.originStop = null;
    this.branch = null;
    this.branches = [];
    this.branchIdx = 0;
    this.rolloverCount = 0;
    this.orderedStops = [];

    // Waiting metrics
    this.initialDistM = 2500;
    this.distM = null;
    this.etaMin = null;
    this.lastSpokenEtaMin = null;
    this.wasCloseToStop = false;
    this.progress01 = 0.05;

    // Onboard metrics
    this.watchId = null;
    this.lastPhoneGpsMs = 0;
    this.phoneLat = null;
    this.phoneLng = null;
    this.phoneSpeedMps = null;
    this.phoneHeading = null;
    this.dirAnchorLat = null;
    this.dirAnchorLng = null;
    this.moveBearingDeg = null;
    this.wrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0 };
    this.currentAlong = 0;
    this.prevStopAlong = 0;
    this.nextStopIdx = 0;
    this.distToNextM = null;
    this.arrivingNow = false;
    this.announcedStopIds = new Set();
    this.gpsErrorNotified = false;
    this.driverDesvioRaw = '';
    this.driverDesvioSec = null;

    // User prefs synced from ui-extras
    this.minuteByMinute = false;
    this.ttsEnabled = false;
    this.soundEnabled = true;
    this.leadMin = 3;
    this.lastNotifPushMs = 0;

    // Native Android Foreground Service bridge (Capacitor APK)
    this._nativePlugin = getDirectGpsNativePlugin();
    this._nativeNextStop = null;
    this._nativeRemainingStops = 0;
    this._nativeFinalStopName = '';
    this._nativeUsingPhoneGps = false;

    if (this._nativePlugin) {
      try {
        this._nativePlugin.addListener?.('tripStateChanged', (nativeSnap) => {
          this._applyNativeSnapshot(nativeSnap);
        });
        this._nativePlugin
          .getTripState?.()
          .then((nativeSnap) => {
            if (nativeSnap && nativeSnap.phase && nativeSnap.phase !== 'idle') {
              this._applyNativeSnapshot(nativeSnap);
            }
          })
          .catch(() => {});
      } catch {
        // ignore plugin init errors
      }
    }
  }

  _serializeOrderedStops() {
    return (this.orderedStops || []).map((st) => ({
      id: st.id,
      nombre: st.nombre,
      lat: st.lat,
      lng: st.lng,
      along: st.along
    }));
  }

  _applyNativeSnapshot(s) {
    const prevPhase = this.phase;
    if (!s || !s.phase || s.phase === 'idle') {
      this._stopPhoneGps();
      this.phase = 'idle';
      this.rideRole = 'passenger';
      this.arrivingNow = false;
      this.rolloverCount = 0;
      this.driverDesvioRaw = '';
      this.driverDesvioSec = null;
      this._nativeNextStop = null;
      this._nativeRemainingStops = 0;
      this._nativeFinalStopName = '';
      this._nativeUsingPhoneGps = false;
      this._persistSession();
      if (prevPhase === 'onboard') {
        this.onAlight();
      }
      this._emitUpdate();
      return;
    }

    this.phase = String(s.phase);
    if (s.rideRole === 'driver' || s.rideRole === 'passenger') {
      this.rideRole = s.rideRole;
    }
    if (s.lineName) this.lineName = String(s.lineName);
    if (Number.isFinite(Number(s.codLinea)) && Number(s.codLinea) > 0) {
      this.codLinea = Number(s.codLinea);
    }
    this.coche = String(s.coche || '');
    this.choferNombre = String(s.choferNombre || '');
    this.choferLegajo = String(s.choferLegajo || '');
    if (s.bandera) this.bandera = String(s.bandera);
    this.scheduledHHMM = String(s.scheduledHHMM || '');
    if (Number.isFinite(Number(s.onboardBranchIdx))) {
      this.branchIdx = Math.max(0, Number(s.onboardBranchIdx));
    }
    if (Number.isFinite(Number(s.onboardBanderaRollovers))) {
      this.rolloverCount = Math.max(0, Number(s.onboardBanderaRollovers));
    }
    if (s.stopId) {
      const prevLat = this.originStop?.id === s.stopId ? this.originStop.lat : NaN;
      const prevLng = this.originStop?.id === s.stopId ? this.originStop.lng : NaN;
      this.originStop = {
        id: String(s.stopId).toUpperCase(),
        nombre: String(s.stopName || s.stopId),
        lat: prevLat,
        lng: prevLng
      };
    }
    this.distM = typeof s.distM === 'number' && Number.isFinite(s.distM) ? s.distM : null;
    this.etaMin = typeof s.etaMin === 'number' && Number.isFinite(s.etaMin) ? s.etaMin : null;
    if (typeof s.progress01 === 'number' && Number.isFinite(s.progress01)) {
      this.progress01 = s.progress01;
    }
    if (typeof s.minuteByMinute === 'boolean') this.minuteByMinute = s.minuteByMinute;
    if (typeof s.ttsEnabled === 'boolean') this.ttsEnabled = s.ttsEnabled;
    this.arrivingNow = Boolean(s.arrivingNow);
    this._nativeNextStop = s.nextStop || null;
    this.distToNextM = typeof s.distToNextM === 'number' && Number.isFinite(s.distToNextM) ? s.distToNextM : null;
    this._nativeRemainingStops = Number.isFinite(Number(s.remainingStops)) ? Number(s.remainingStops) : 0;
    this._nativeFinalStopName = String(s.finalStopName || '');
    this._nativeUsingPhoneGps = Boolean(s.usingPhoneGps);
    if (typeof s.driverDesvioRaw === 'string') this.driverDesvioRaw = s.driverDesvioRaw;
    if (typeof s.driverDesvioSec === 'number' && Number.isFinite(s.driverDesvioSec)) {
      this.driverDesvioSec = s.driverDesvioSec;
    }

    // Reenviar la ubicación GPS nativa del celular hacia app.js (Modo Chofer en tiempo real)
    if (
      this.phase === 'onboard' &&
      Number.isFinite(Number(s.phoneLat)) &&
      Number.isFinite(Number(s.phoneLng)) &&
      (Number(s.phoneLat) !== 0 || Number(s.phoneLng) !== 0)
    ) {
      const pMs = Number(s.phoneGpsMs) || Date.now();
      if (pMs > this.lastPhoneGpsMs) {
        this.lastPhoneGpsMs = pMs;
        this.phoneLat = Number(s.phoneLat);
        this.phoneLng = Number(s.phoneLng);
        this.phoneSpeedMps = Number.isFinite(Number(s.phoneSpeedMps)) ? Number(s.phoneSpeedMps) : null;
        this.phoneHeading = Number.isFinite(Number(s.phoneBearing)) ? Number(s.phoneBearing) : null;
        this.onPhoneGps({
          lat: this.phoneLat,
          lng: this.phoneLng,
          speedMps: this.phoneSpeedMps,
          heading: this.phoneHeading,
          accuracy: Number.isFinite(Number(s.phoneAccuracyM)) && Number(s.phoneAccuracyM) > 0 ? Number(s.phoneAccuracyM) : null,
          gpsMs: pMs,
          rideRole: this.rideRole,
          source: 'native_gps'
        });
      }
    }

    this._persistSession();
    this._emitUpdate();
  }

  isActive() {
    return this.phase !== 'idle';
  }

  isOnboard() {
    return this.phase === 'onboard';
  }

  syncPrefs({
    minuteByMinute,
    ttsEnabled,
    soundEnabled,
    leadMin,
    ttsSpeechRate,
    ttsSpeakInDnd,
    favPosMode,
    favProgressMode
  } = {}) {
    if (typeof minuteByMinute === 'boolean') this.minuteByMinute = minuteByMinute;
    if (typeof ttsEnabled === 'boolean') this.ttsEnabled = ttsEnabled;
    if (typeof soundEnabled === 'boolean') this.soundEnabled = soundEnabled;
    if (Number.isFinite(Number(leadMin))) this.leadMin = Number(leadMin);
    if (Number.isFinite(Number(ttsSpeechRate))) this.ttsSpeechRate = Number(ttsSpeechRate);
    if (typeof ttsSpeakInDnd === 'boolean') this.ttsSpeakInDnd = ttsSpeakInDnd;
    if (typeof favPosMode === 'string' && favPosMode) this.favPosMode = favPosMode;
    if (typeof favProgressMode === 'string' && favProgressMode) this.favProgressMode = favProgressMode;
    if (this._nativePlugin) {
      const payload = {
        minuteByMinute: this.minuteByMinute,
        ttsEnabled: this.ttsEnabled,
        soundEnabled: this.soundEnabled,
        leadMin: this.leadMin,
        apiBase: getApiBase()
      };
      if (Number.isFinite(Number(this.ttsSpeechRate))) payload.ttsSpeechRate = Number(this.ttsSpeechRate);
      if (typeof this.ttsSpeakInDnd === 'boolean') payload.ttsSpeakInDnd = this.ttsSpeakInDnd;
      if (this.favPosMode) payload.favPosMode = this.favPosMode;
      if (this.favProgressMode) payload.favProgressMode = this.favProgressMode;
      this._nativePlugin.syncPrefs?.(payload).catch(() => {});
    }
    if (this.isActive()) {
      this._emitUpdate();
    }
  }

  getSnapshot() {
    const useNativeOnboard = Boolean(this._nativePlugin && this.phase === 'onboard');
    const nextStop = useNativeOnboard
      ? this._nativeNextStop || this.orderedStops[this.nextStopIdx] || null
      : this.phase === 'onboard' && this.orderedStops[this.nextStopIdx]
        ? this.orderedStops[this.nextStopIdx]
        : null;
    const prevStop =
      this.phase === 'onboard' && this.nextStopIdx > 0
        ? this.orderedStops[this.nextStopIdx - 1]
        : null;
    const finalStop = this.orderedStops.length > 0 ? this.orderedStops[this.orderedStops.length - 1] : null;
    return {
      phase: this.phase,
      rideRole: this.rideRole,
      lineName: this.lineName,
      codLinea: this.codLinea,
      coche: this.coche,
      choferNombre: this.choferNombre,
      choferLegajo: this.choferLegajo,
      bandera: this.bandera,
      branchIdx: this.branchIdx,
      rolloverCount: this.rolloverCount,
      scheduledHHMM: this.scheduledHHMM,
      originStop: this.originStop,
      distM: this.distM,
      etaMin: this.etaMin,
      progress01: this.progress01,
      minuteByMinute: this.minuteByMinute,
      ttsEnabled: this.ttsEnabled,
      nextStop,
      prevStop,
      distToNextM: this.distToNextM,
      phoneLat: this.phoneLat,
      phoneLng: this.phoneLng,
      phoneSpeedMps: this.phoneSpeedMps,
      driverDesvioRaw: this.driverDesvioRaw,
      driverDesvioSec: this.driverDesvioSec,
      remainingStops:
        this.phase === 'onboard'
          ? useNativeOnboard
            ? this._nativeRemainingStops
            : Math.max(0, this.orderedStops.length - this.nextStopIdx)
          : 0,
      finalStopName: this._nativeFinalStopName || finalStop?.cleanName || '',
      arrivingNow: this.arrivingNow,
      usingPhoneGps: useNativeOnboard
        ? this._nativeUsingPhoneGps
        : this.phase === 'onboard' && Date.now() - this.lastPhoneGpsMs < 20000
    };
  }

  _emitUpdate() {
    this.onUpdate(this.phase === 'idle' ? null : this.getSnapshot());
  }

  _persistSession() {
    if (typeof localStorage === 'undefined') return;
    try {
      if (this.phase === 'idle') {
        localStorage.removeItem(STORAGE_LIVE_TRIP_KEY);
      } else {
        localStorage.setItem(
          STORAGE_LIVE_TRIP_KEY,
          JSON.stringify({
            phase: this.phase,
            rideRole: this.rideRole,
            lineName: this.lineName,
            codLinea: this.codLinea,
            coche: this.coche,
            choferNombre: this.choferNombre,
            bandera: this.bandera,
            branchIdx: this.branchIdx,
            scheduledHHMM: this.scheduledHHMM,
            originStop: this.originStop,
            minuteByMinute: this.minuteByMinute,
            savedAt: Date.now()
          })
        );
      }
    } catch {
      // ignore
    }
  }

  /**
   * Dispara la notificación nativa de Android (timbre del celular si `alertSound=true`)
   * y reproduce la voz TTS DESPUÉS del timbre si el usuario activó TTS.
   */
  async _dispatchNotification({ alertSound = false, speechText = '', force = false } = {}) {
    const snap = this.getSnapshot();
    const payload = buildUberNotificationPayload(snap);
    if (!payload) return;

    const now = Date.now();
    // Evitar bombardear actualizaciones silenciosas más rápido que cada 4 s
    if (!alertSound && !force && now - this.lastNotifPushMs < 4000) return;
    this.lastNotifPushMs = now;

    // Mantener metadatos de MediaSession actualizados (bloqueo de pantalla / Android media controls)
    updateBackgroundSessionMetadata({
      title: payload.title,
      artist: `${this.choferNombre || 'DIRECT GPS'} · Coche #${this.coche || '—'}${
        this.scheduledHHMM ? ` · Prog. ${this.scheduledHHMM}` : ''
      }`,
      onStop: () => this.stop({ silent: true })
    });

    if (alertSound) {
      haptic('success');
    }

    if (speechText) {
      this.onAnnounce(speechText);
    }

    const res = await showSystemNotification({
      title: payload.title,
      body: payload.body,
      tag: payload.tag,
      silent: !alertSound,
      renotify: alertSound,
      requireInteraction: this.phase === 'onboard',
      vibrate: alertSound ? [160, 80, 160] : null,
      actions: payload.actions,
      data: payload.data
    });

    // Si la notificación nativa Android no entregó sonido (ej. permiso aún no otorgado en primer plano),
    // usar nuestra campanita Web Audio como respaldo antes de hablar.
    if (alertSound && !res.delivered && this.soundEnabled) {
      playArrivalChime();
    }

    if (speechText && this.ttsEnabled && isSpeechSupported()) {
      // Esperar ~600 ms a bordo (o ~900 ms en espera) para que suene el timbre antes de hablar
      const speechDelay = alertSound ? (this.phase === 'onboard' ? 600 : 900) : 0;
      speakAfterNotification(speechText, { delayMs: speechDelay });
    }
  }

  /**
   * Inicia el seguimiento en vivo estilo Uber de una línea o coche específico acercándose a una parada.
   */
  startWaiting({
    stop,
    lineName,
    codLinea = 0,
    bus = null,
    branch = null,
    lockCar = false,
    minuteByMinute = this.minuteByMinute,
    ttsEnabled = this.ttsEnabled,
    soundEnabled = this.soundEnabled
  } = {}) {
    if (!stop || !lineName) return false;
    this._stopPhoneGps();

    const sameTarget =
      (this.phase === 'waiting' || this.phase === 'boarding_armed') &&
      this.originStop?.id === stop.id &&
      this.lineName === lineName &&
      (!lockCar || !bus?.identificadorCoche || this.coche === String(bus.identificadorCoche));

    this.phase = sameTarget ? this.phase : 'waiting';
    this.originStop = {
      id: String(stop.id || '').toUpperCase(),
      nombre: stop.nombre || stop.id || 'Tu parada',
      lat: Number(stop.lat),
      lng: Number(stop.lng)
    };
    this.lineName = String(lineName);
    this.codLinea = Number(codLinea || bus?.codigoLinea) || 0;
    this.minuteByMinute = Boolean(minuteByMinute);
    this.ttsEnabled = Boolean(ttsEnabled);
    this.soundEnabled = Boolean(soundEnabled);
    this.lockCar = Boolean(lockCar && bus?.identificadorCoche);
    this.branch = branch || bus?._matchedBranch || bus?.trajectory?.branch || this.branch || null;
    this.orderedStops = this.branch ? normalizeOrderedStopsForRide(this.branch) : [];

    if (!sameTarget) {
      this.lastSpokenEtaMin = null;
      this.wasCloseToStop = false;
      this.initialDistM = 2600;
    }

    if (bus) {
      this._applyWaitingBusData(bus, { isInitial: !sameTarget });
    } else {
      this.coche = '';
      this.choferNombre = '';
      this.choferLegajo = '';
      this.scheduledHHMM = '';
      this.etaMin = null;
      this.distM = null;
      this.progress01 = 0.08;
    }

    if (this._nativePlugin) {
      this._nativePlugin
        .startWaiting?.({
          apiBase: getApiBase(),
          stopId: this.originStop.id,
          stopName: this.originStop.nombre,
          stopLat: Number.isFinite(this.originStop.lat) ? this.originStop.lat : 0,
          stopLng: Number.isFinite(this.originStop.lng) ? this.originStop.lng : 0,
          lineName: this.lineName,
          codLinea: this.codLinea,
          lockCar: this.lockCar,
          coche: this.coche,
          choferNombre: this.choferNombre,
          choferLegajo: this.choferLegajo,
          bandera: this.bandera,
          scheduledHHMM: this.scheduledHHMM,
          distM: this.distM !== null ? this.distM : -1,
          etaMin: this.etaMin !== null ? this.etaMin : -1,
          etaSec: Number.isFinite(this.etaSec) ? Math.round(this.etaSec) : -1,
          simSpeedMps: Number.isFinite(this.simSpeedMps) ? Number(this.simSpeedMps.toFixed(2)) : -1,
          fromLiveSim: Boolean(this._fromLiveSim),
          minuteByMinute: this.minuteByMinute,
          ttsEnabled: this.ttsEnabled,
          soundEnabled: this.soundEnabled,
          leadMin: this.leadMin,
          orderedStops: this._serializeOrderedStops()
        })
        .catch(() => {});
      this._persistSession();
      this._emitUpdate();
      return true;
    }

    setKeepAwake(true);
    startBackgroundKeepAlive({
      title: `DIRECT GPS · ${this.lineName}`,
      artist: this.originStop.nombre,
      onStop: () => this.stop({ silent: true })
    });
    this._persistSession();
    this._emitUpdate();
    this._dispatchNotification({ alertSound: false, force: true });
    return true;
  }

  _computeSmoothLiveProgress(distM, etaSec, etaMin, { isInitial = false } = {}) {
    if (etaMin === 0) {
      return 1;
    }
    const hasEtaSec = Number.isFinite(etaSec) && etaSec >= 0;
    const effEtaSec = hasEtaSec ? etaSec : etaMin !== null && etaMin >= 0 ? etaMin * 60 : -1;
    const etaProg =
      effEtaSec >= 0 ? 1 / (1 + Math.pow(Math.max(0, effEtaSec / 60) / 14.0, 1.1)) : 0.08;
    const distProg =
      distM !== null && distM >= 0 ? 1 / (1 + Math.pow(Math.max(0, distM) / 3800.0, 1.05)) : null;
    const target = distProg !== null ? 0.65 * distProg + 0.35 * etaProg : etaProg;
    const clamped = Math.max(0.05, Math.min(0.96, target));
    if (isInitial || !Number.isFinite(this.progress01)) return clamped;
    const delta = clamped - this.progress01;
    if (Math.abs(delta) > 0.28) return clamped; // Cambio de unidad/colectivo
    if (delta >= 0) return Math.min(clamped, this.progress01 + 0.02);
    return Math.max(clamped, this.progress01 - 0.005);
  }

  _applyWaitingBusData(bus, { isInitial = false } = {}) {
    const prevCoche = this.coche;
    const prevDriver = this.choferNombre;
    const incomingCoche = String(bus.identificadorCoche || '').trim();
    const incomingDriver = String(bus.choferNombre || '').trim();
    if (incomingCoche) this.coche = incomingCoche;
    if (incomingDriver) this.choferNombre = incomingDriver;
    const cocheChanged = Boolean(!isInitial && prevCoche && incomingCoche && prevCoche !== incomingCoche);
    const driverChanged = Boolean(
      !isInitial && prevDriver && incomingDriver && prevDriver.toUpperCase() !== incomingDriver.toUpperCase()
    );
    const unitChanged = cocheChanged || driverChanged;
    this.choferLegajo = String(bus.choferLegajo || this.choferLegajo || '').trim();
    this.bandera = String(bus.realBandera || bus.descripcionBandera || this.bandera || '').trim();
    if (unitChanged) {
      this.scheduledHHMM = '';
      this.lastSpokenEtaMin = null;
      this.wasCloseToStop = false;
    }
    const realSched = resolveRealScheduledHHMM(bus);
    if (realSched) this.scheduledHHMM = realSched;

    if (bus._matchedBranch || bus.trajectory?.branch) {
      this.branch = bus._matchedBranch || bus.trajectory?.branch;
      this.orderedStops = normalizeOrderedStopsForRide(this.branch);
    }

    this._fromLiveSim = Boolean(bus.simActive);
    if (Number.isFinite(Number(bus.simSpeedMps)) && Number(bus.simSpeedMps) > 0.3) {
      this.simSpeedMps = Number(bus.simSpeedMps);
    }

    const parsedEta =
      bus.eta && typeof bus.eta.minutes === 'number' && Number.isFinite(bus.eta.minutes)
        ? Math.max(0, Math.round(bus.eta.minutes))
        : this.etaMin;
    const rawEtaSec = Number(bus.etaSecondsRemaining);
    if (Number.isFinite(rawEtaSec) && rawEtaSec >= 0) {
      this.etaSec = rawEtaSec;
    } else if (parsedEta !== null) {
      this.etaSec = parsedEta * 60;
    }

    const rawDist = Number(bus.routeMeters ?? bus.distanceMeters);
    const distCoherent =
      Number.isFinite(rawDist) &&
      rawDist >= 0 &&
      (parsedEta === null || parsedEta < 5 || rawDist / (parsedEta * 60) >= 1.3);

    if (distCoherent) {
      this.distM = Math.round(rawDist);
      const etaRef = parsedEta > 0 ? Math.max(1200, parsedEta * 260) : 2600;
      if (isInitial || cocheChanged || this.distM > this.initialDistM) {
        this.initialDistM = Math.max(1000, Math.min(25000, Math.max(this.distM * 1.12, etaRef)));
      }
    } else if (parsedEta !== null && parsedEta >= 5 && this.distM !== null && this.distM / (parsedEta * 60) < 1.3) {
      this.distM = null;
    }

    if (bus.eta && typeof bus.eta.minutes === 'number' && Number.isFinite(bus.eta.minutes)) {
      this.etaMin = Math.max(0, Math.round(bus.eta.minutes));
      if (this.etaMin <= 1 || (this.distM !== null && this.distM <= 250 && this.etaMin <= 3)) {
        this.wasCloseToStop = true;
      }
    }

    this.progress01 = this._computeSmoothLiveProgress(this.distM, this.etaSec, this.etaMin, {
      isInitial: isInitial || cocheChanged
    });
  }

  /**
   * Actualiza la barra Uber y dispara avisos minuto a minuto + auto-Subir desde cada poll o tick EN VIVO.
   */
  updateFromArrivals(arribos = [], activeStop = null, routeBranchesCache = null, { fromSimTick = false } = {}) {
    if (this.phase !== 'waiting' && this.phase !== 'boarding_armed') return;
    if (activeStop && this.originStop && activeStop.id !== this.originStop.id) return;

    const list = Array.isArray(arribos) ? arribos : [];
    let bus = null;
    if (this.lockCar && this.coche) {
      bus =
        list.find(
          (b) =>
            !b.isNextLap &&
            String(b.identificadorCoche || '') === this.coche &&
            (this.codLinea ? Number(b.codigoLinea) === this.codLinea : b.descripcionLinea === this.lineName)
        ) || null;
    }
    if (!bus) {
      bus =
        list.find(
          (b) =>
            !b.isNextLap &&
            (b.descripcionLinea === this.lineName || (this.codLinea && Number(b.codigoLinea) === this.codLinea))
        ) || null;
    }

    // Si el usuario activó "Subir" y el colectivo que estaba a <=1 min desapareció porque ya pasó la parada:
    // activar automáticamente Modo A Bordo!
    if (!bus) {
      if (!fromSimTick && this.phase === 'boarding_armed' && this.wasCloseToStop) {
        if (this._nativePlugin) {
          this.requestBoard({ immediate: true, routeBranchesCache });
        } else {
          this.enterOnboardMode({ auto: true, routeBranchesCache });
        }
      }
      return;
    }

    const prevEta = this.etaMin;
    this._applyWaitingBusData(bus, { isInitial: false });

    if (this._nativePlugin) {
      const nowMs = Date.now();
      const shouldPushNative = !fromSimTick || nowMs - (this._lastNativeSimPushMs || 0) >= 2400;
      if (shouldPushNative) {
        this._lastNativeSimPushMs = nowMs;
        this._nativePlugin
          .updateWaitingFromJs?.({
            coche: this.coche,
            choferNombre: this.choferNombre,
            scheduledHHMM: this.scheduledHHMM,
            distM: this.distM !== null ? this.distM : -1,
            etaMin: this.etaMin !== null ? this.etaMin : -1,
            etaSec: Number.isFinite(this.etaSec) ? Math.round(this.etaSec) : -1,
            simSpeedMps: Number.isFinite(this.simSpeedMps) ? Number(this.simSpeedMps.toFixed(2)) : -1,
            fromLiveSim: Boolean(this._fromLiveSim),
            minuteByMinute: this.minuteByMinute,
            ttsEnabled: this.ttsEnabled,
            soundEnabled: this.soundEnabled,
            leadMin: this.leadMin,
            orderedStops: this._serializeOrderedStops()
          })
          .catch(() => {});
      }
      this._emitUpdate();
      return;
    }

    // Si estamos en "Subir activado" y el colectivo llegó a la parada -> pasar a Modo A Bordo automáticamente!
    if (
      this.phase === 'boarding_armed' &&
      ((this.etaMin !== null && this.etaMin <= 0) || (this.distM !== null && this.distM <= 95))
    ) {
      this.enterOnboardMode({ auto: true, bus, routeBranchesCache });
      return;
    }

    // Decidir si corresponde sonar el timbre + hablar minuto a minuto
    let shouldAlert = false;
    let speechText = '';
    if (this.minuteByMinute && this.etaMin !== null && this.etaMin <= 20) {
      const isNewLowerMinute =
        this.lastSpokenEtaMin === null
          ? this.etaMin <= Math.max(this.leadMin, 10)
          : this.etaMin < this.lastSpokenEtaMin;
      const reachedNow = this.etaMin === 0 && this.lastSpokenEtaMin !== 0;
      if (isNewLowerMinute || reachedNow) {
        this.lastSpokenEtaMin = this.etaMin;
        shouldAlert = true;
        speechText = buildArrivalSpeechMessage({
          lineName: this.lineName,
          coche: this.coche,
          etaMin: this.etaMin,
          stopName: this.etaMin === 0 ? this.originStop?.nombre || '' : ''
        });
      }
    } else if (prevEta !== 0 && this.etaMin === 0) {
      // Aunque minuto-a-minuto esté apagado, al llegar a 0 min avisar con timbre + voz
      shouldAlert = true;
      speechText = buildArrivalSpeechMessage({
        lineName: this.lineName,
        coche: this.coche,
        etaMin: 0,
        stopName: this.originStop?.nombre || ''
      });
    }

    this._emitUpdate();
    this._dispatchNotification({ alertSound: shouldAlert, speechText });
  }

  _resolveBranchesAndActiveIndex(routeBranchesCache = null, explicitBranch = null, explicitBranchIdx = null) {
    const cached =
      routeBranchesCache && this.codLinea
        ? routeBranchesCache.get(Number(this.codLinea)) || []
        : [];
    if (Array.isArray(cached) && cached.length > 0) {
      this.branches = cached;
    }

    if (explicitBranch) {
      this.branch = explicitBranch;
    }

    if (this.branches.length > 0) {
      if (Number.isInteger(explicitBranchIdx) && explicitBranchIdx >= 0 && explicitBranchIdx < this.branches.length) {
        this.branchIdx = explicitBranchIdx;
        this.branch = this.branches[explicitBranchIdx];
      } else if (this.branch) {
        const idx = this.branches.indexOf(this.branch);
        if (idx >= 0) {
          this.branchIdx = idx;
        } else {
          const normBand = String(this.branch.bandera || this.bandera || '').toUpperCase();
          const byBand = normBand
            ? this.branches.findIndex((b) => String(b.bandera || '').toUpperCase() === normBand)
            : -1;
          this.branchIdx = byBand >= 0 ? byBand : 0;
        }
      } else {
        const normBand = String(this.bandera || '').trim().toUpperCase();
        let idx = normBand
          ? this.branches.findIndex((b) => String(b.bandera || '').trim().toUpperCase() === normBand)
          : -1;
        if (idx < 0 && normBand) {
          idx = this.branches.findIndex((b) => String(b.bandera || '').trim().toUpperCase().includes(normBand));
        }
        if (idx < 0 && this.originStop?.id) {
          idx = this.branches.findIndex((b) =>
            (b.orderedStops || []).some((s) => String(s.id || '').toUpperCase() === this.originStop.id)
          );
        }
        if (idx < 0) idx = 0;
        this.branchIdx = idx;
        this.branch = this.branches[idx];
      }
    } else if (this.branch) {
      this.branches = [this.branch];
      this.branchIdx = 0;
    }

    if (this.branch && !this.bandera) {
      this.bandera = String(this.branch.bandera || this.branch.descripcionBandera || '').trim();
    }
  }

  _findNextConnectedBranchIdx(currentIdx) {
    const list = Array.isArray(this.branches) ? this.branches : [];
    if (list.length <= 1) return currentIdx;
    const cur = list[currentIdx];
    const curPts = cur?.pts;
    if (!Array.isArray(curPts) || curPts.length === 0) {
      return (currentIdx + 1) % list.length;
    }
    const endPt = curPts[curPts.length - 1];
    let bestIdx = (currentIdx + 1) % list.length;
    let bestDist = Infinity;
    for (let i = 0; i < list.length; i += 1) {
      if (i === currentIdx) continue;
      const candPts = list[i]?.pts;
      if (!Array.isArray(candPts) || candPts.length === 0) continue;
      const d = distanceMeters(endPt[0], endPt[1], candPts[0][0], candPts[0][1]);
      if (Number.isFinite(d) && d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  setDriverLiveDesvio(raw = '', sec = null) {
    if (this.rideRole !== 'driver') return;
    this.driverDesvioRaw = String(raw || '');
    this.driverDesvioSec = Number.isFinite(Number(sec)) ? Number(sec) : null;
  }

  /**
   * Acción "Subir" (Pasajero o Chofer):
   *  - Modo Pasajero: funciona de forma ilimitada a través de banderas y vueltas hasta tocar "Bajar".
   *  - Modo Chofer: entra de inmediato usando el GPS en vivo del celular + desvío horario en tiempo real.
   */
  requestBoard({
    immediate = false,
    bus = null,
    branch = null,
    routeBranchesCache = null,
    rideRole = null,
    driverTripLegs = null,
    branchIdx = null
  } = {}) {
    if (rideRole === 'driver' || rideRole === 'passenger') {
      this.rideRole = rideRole;
    }
    const isDriver = this.rideRole === 'driver';

    if (bus) {
      this.lineName = bus.descripcionLinea || this.lineName || 'Línea';
      this.codLinea = Number(bus.codigoLinea) || this.codLinea;
      this.coche = String(bus.identificadorCoche || this.coche || '').trim();
      this.choferNombre = String(bus.choferNombre || this.choferNombre || '').trim();
      this.choferLegajo = String(bus.choferLegajo || this.choferLegajo || '').trim();
      this.bandera = String(bus.realBandera || bus.descripcionBandera || this.bandera || '').trim();
      const sched = resolveRealScheduledHHMM(bus);
      if (sched) this.scheduledHHMM = sched;
      if (branch || bus._matchedBranch || bus.trajectory?.branch) {
        this.branch = branch || bus._matchedBranch || bus.trajectory?.branch;
      }
    } else if (branch) {
      this.branch = branch;
    }

    this._resolveBranchesAndActiveIndex(routeBranchesCache, branch || this.branch, branchIdx);
    if (this.branch) {
      this.orderedStops = normalizeOrderedStopsForRide(this.branch);
    }

    const arrivingSoon =
      isDriver ||
      immediate ||
      this.phase === 'idle' ||
      this.phase === 'boarding_armed' ||
      (this.etaMin !== null && this.etaMin <= 1) ||
      (this.distM !== null && this.distM <= 160);

    if (this._nativePlugin) {
      if (arrivingSoon && this.orderedStops.length === 0) {
        this.onToast('No se encontraron paradas del recorrido para activar Modo A Bordo.', 'warn', 3500);
        return false;
      }
      if (arrivingSoon) {
        this.phase = 'onboard';
        this.rolloverCount = 0;
      }
      this._nativePlugin
        .requestBoard?.({
          immediate: Boolean(arrivingSoon),
          rideRole: this.rideRole,
          lineName: this.lineName,
          codLinea: this.codLinea,
          coche: this.coche,
          choferNombre: this.choferNombre,
          bandera: this.bandera,
          branchIdx: this.branchIdx,
          scheduledHHMM: this.scheduledHHMM,
          stopId: this.originStop?.id || '',
          stopName: this.originStop?.nombre || '',
          minuteByMinute: this.minuteByMinute,
          ttsEnabled: this.ttsEnabled,
          soundEnabled: this.soundEnabled,
          leadMin: this.leadMin,
          orderedStops: this._serializeOrderedStops(),
          driverTripLegs: isDriver && Array.isArray(driverTripLegs) ? driverTripLegs : []
        })
        .catch(() => {});

      // En Modo Chofer activamos también el watch GPS web en primer plano para 1 Hz directo al mapa/desvío
      if (isDriver) {
        this._startPhoneGps();
      }

      if (arrivingSoon) {
        this.onToast(
          isDriver
            ? `🎛️ Modo Chofer · ${this.lineName}${this.coche ? ` #${this.coche}` : ''} · GPS celular y desvío en tiempo real`
            : `🚌 A bordo (Pasajero) · ${this.lineName}${this.coche ? ` #${this.coche}` : ''} · Modo ilimitado activo`,
          'success',
          4200
        );
      } else {
        this.onToast('Subir activado: pasará a Modo A Bordo apenas llegue el colectivo', 'success', 3800);
      }
      this._persistSession();
      this._emitUpdate();
      return true;
    }

    if (arrivingSoon) {
      return this.enterOnboardMode({
        auto: false,
        bus,
        branch: this.branch,
        routeBranchesCache,
        rideRole: this.rideRole,
        branchIdx: this.branchIdx
      });
    }

    this.phase = 'boarding_armed';
    this._persistSession();
    this._emitUpdate();
    const msg = `Subir activado para línea ${formatLineaForTts(this.lineName)}. Cuando llegue el colectivo se activará el aviso de cada parada.`;
    this.onToast('Subir activado: pasará a Modo A Bordo apenas llegue el colectivo', 'success', 3800);
    this._dispatchNotification({ alertSound: false, speechText: msg, force: true });
    return true;
  }

  /**
   * Activa el Modo A Bordo (Pasajero ilimitado o Chofer con GPS del celular).
   */
  enterOnboardMode({
    auto = false,
    bus = null,
    branch = null,
    routeBranchesCache = null,
    rideRole = null,
    branchIdx = null
  } = {}) {
    if (rideRole === 'driver' || rideRole === 'passenger') {
      this.rideRole = rideRole;
    }
    const isDriver = this.rideRole === 'driver';

    if (branch) this.branch = branch;
    if (!this.branch && bus) {
      this.branch = bus._matchedBranch || bus.trajectory?.branch || null;
    }
    this._resolveBranchesAndActiveIndex(routeBranchesCache, this.branch, branchIdx);

    this.orderedStops = this.branch ? normalizeOrderedStopsForRide(this.branch) : [];
    if (this.orderedStops.length === 0) {
      this.onToast('No se encontraron paradas del recorrido para activar Modo A Bordo.', 'warn', 3500);
      return false;
    }

    this.phase = 'onboard';
    this.rolloverCount = 0;
    this.announcedStopIds.clear();
    this.arrivingNow = false;
    this.gpsErrorNotified = false;
    this.distToNextM = null;
    this.progress01 = 0.05;
    this.dirAnchorLat = null;
    this.dirAnchorLng = null;
    this.moveBearingDeg = null;
    this.wrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0 };

    // Determinar el punto de inicio (parada de ascenso o posición del bus)
    let startAlong = 0;
    if (!isDriver && this.originStop?.id) {
      const idx = this.orderedStops.findIndex((s) => s.id === this.originStop.id);
      if (idx >= 0) {
        startAlong = this.orderedStops[idx].along;
        this.announcedStopIds.add(this.orderedStops[idx].id);
        this.nextStopIdx = Math.min(this.orderedStops.length - 1, idx + 1);
        this.prevStopAlong = startAlong;
      } else {
        this.nextStopIdx = Math.min(this.orderedStops.length - 1, 1);
        this.prevStopAlong = this.orderedStops[0].along;
      }
    } else if (bus && Number.isFinite(Number(bus.lat)) && Number.isFinite(Number(bus.lng)) && this.branch?.pts) {
      const proj = projectOnPolyline(this.branch.pts, this.branch.cum, Number(bus.lat), Number(bus.lng));
      if (proj) {
        startAlong = proj.along;
        const nextI = this.orderedStops.findIndex((s) => s.along > startAlong + 50);
        this.nextStopIdx = nextI >= 0 ? nextI : this.orderedStops.length - 1;
        this.prevStopAlong = this.nextStopIdx > 0 ? this.orderedStops[this.nextStopIdx - 1].along : startAlong;
      } else {
        this.nextStopIdx = Math.min(this.orderedStops.length - 1, 1);
        this.prevStopAlong = this.orderedStops[0].along;
      }
    } else {
      this.nextStopIdx = Math.min(this.orderedStops.length - 1, 1);
      this.prevStopAlong = this.orderedStops[0].along;
    }
    this.currentAlong = startAlong;

    setKeepAwake(true);
    startBackgroundKeepAlive({
      title: isDriver
        ? `Chofer · ${this.lineName}${this.coche ? ` #${this.coche}` : ''}`
        : `A bordo · ${this.lineName}${this.coche ? ` #${this.coche}` : ''}`,
      artist: this.orderedStops[this.nextStopIdx]?.cleanName || 'En viaje',
      onStop: () => this.alight()
    });
    this._startPhoneGps();
    this._persistSession();
    this._emitUpdate();

    const nextClean = this.orderedStops[this.nextStopIdx]?.cleanName || '';
    const speech = isDriver
      ? `Modo chofer activado en línea ${formatLineaForTts(this.lineName)}${
          this.coche ? `, coche ${formatCocheForTts(this.coche)}` : ''
        }. Guiado por GPS del celular en tiempo real.`
      : auto
        ? `El colectivo llegó. Modo pasajero activado en línea ${formatLineaForTts(this.lineName)}.${
            nextClean ? ` Próxima parada, ${nextClean}.` : ''
          }`
        : `Modo pasajero a bordo activado en línea ${formatLineaForTts(this.lineName)}${
            this.coche ? `, coche ${formatCocheForTts(this.coche)}` : ''
          }.${nextClean ? ` Próxima parada, ${nextClean}.` : ''}`;

    this.onToast(
      isDriver
        ? `🎛️ Modo Chofer · ${this.lineName}${this.coche ? ` #${this.coche}` : ''} · GPS celular en vivo`
        : `🚌 A bordo (Pasajero) · ${this.lineName}${this.coche ? ` #${this.coche}` : ''} · Modo ilimitado`,
      'success',
      4200
    );
    this._dispatchNotification({ alertSound: auto, speechText: speech, force: true });
    return true;
  }

  _startPhoneGps() {
    this._stopPhoneGps();
    if (typeof navigator === 'undefined' || !navigator.geolocation) return;
    const isDriver = this.rideRole === 'driver';
    try {
      this.watchId = navigator.geolocation.watchPosition(
        (pos) => {
          if (this.phase !== 'onboard') return;
          const nowMs = Date.now();
          this.lastPhoneGpsMs = nowMs;
          const lat = Number(pos.coords.latitude);
          const lng = Number(pos.coords.longitude);
          if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
          this.phoneLat = lat;
          this.phoneLng = lng;
          this.phoneSpeedMps =
            Number.isFinite(Number(pos.coords.speed)) && Number(pos.coords.speed) >= 0
              ? Number(pos.coords.speed)
              : null;
          this.phoneHeading =
            Number.isFinite(Number(pos.coords.heading)) && Number(pos.coords.heading) >= 0
              ? Number(pos.coords.heading)
              : null;

          const accM = Number.isFinite(Number(pos.coords.accuracy)) && Number(pos.coords.accuracy) > 0
            ? Number(pos.coords.accuracy)
            : null;
          this.onPhoneGps({
            lat,
            lng,
            speedMps: this.phoneSpeedMps,
            heading: this.phoneHeading,
            accuracy: accM,
            gpsMs: nowMs,
            rideRole: this.rideRole,
            source: 'web_gps'
          });

          if (!this._nativePlugin) {
            this.evaluateOnboardPosition(lat, lng, 'phone', {
              accuracyM: accM,
              speedMps: this.phoneSpeedMps,
              heading: this.phoneHeading
            });
          }
        },
        (err) => {
          if (this.phase !== 'onboard' || this.gpsErrorNotified) return;
          this.gpsErrorNotified = true;
          if (err?.code === 1) {
            this.onToast(
              this.rideRole === 'driver'
                ? 'Modo Chofer requiere permiso de ubicación GPS del celular.'
                : 'Sin GPS del celular: siguiendo la posición satelital del colectivo.',
              this.rideRole === 'driver' ? 'warn' : 'info',
              3800
            );
          }
        },
        { enableHighAccuracy: true, maximumAge: isDriver ? 1000 : 3000, timeout: 15000 }
      );
    } catch {
      // ignore
    }
  }

  _stopPhoneGps() {
    if (this.watchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      try {
        navigator.geolocation.clearWatch(this.watchId);
      } catch {
        // ignore
      }
    }
    this.watchId = null;
  }

  /**
   * Respaldo en Modo Pasajero con el GPS en vivo del colectivo cuando el GPS del celular no está disponible.
   * En Modo Chofer NUNCA usa el GPS del colectivo (se guía exclusivamente por el GPS del celular).
   */
  updateOnboardFromBus(bus) {
    if (this._nativePlugin) return;
    if (this.phase !== 'onboard' || !bus) return;
    if (this.rideRole === 'driver') return;
    const lat = Number(bus.lat ?? bus.rawLat);
    const lng = Number(bus.lng ?? bus.rawLng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
    // Priorizar GPS del celular si tuvo señal reciente (< 20 s)
    if (Date.now() - this.lastPhoneGpsMs < 20000) return;
    this.evaluateOnboardPosition(lat, lng, 'bus', { speedMps: bus.simSpeedMps ?? null });
  }

  _switchToBranch(nextIdx, nextBranch, nextProj, { isDirectionCorrection = false } = {}) {
    const nextStops = normalizeOrderedStopsForRide(nextBranch);
    if (nextStops.length === 0) return null;

    this.branchIdx = nextIdx;
    this.branch = nextBranch;
    this.bandera = String(nextBranch.bandera || nextBranch.descripcionBandera || this.bandera || '').trim();
    this.orderedStops = nextStops;
    this.announcedStopIds.clear();
    this.currentAlong = nextProj.along;
    let firstAhead = this.orderedStops.findIndex((s, i) => {
      if (!isDirectionCorrection && i === 0 && s.along <= 25 && this.currentAlong >= 15) return false;
      return s.along >= this.currentAlong - (isDirectionCorrection ? 15 : 30);
    });
    if (firstAhead < 0) firstAhead = this.orderedStops.length - 1;
    this.nextStopIdx = firstAhead;
    this.prevStopAlong = this.nextStopIdx > 0 ? this.orderedStops[this.nextStopIdx - 1].along : 0;
    this.arrivingNow = false;
    this.wrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0 };
    if (!isDirectionCorrection) {
      this.rolloverCount += 1;
    }
    this._persistSession();
    this.onBranchRollover({
      branch: this.branch,
      branchIdx: this.branchIdx,
      bandera: this.bandera,
      rolloverCount: this.rolloverCount,
      directionCorrected: Boolean(isDirectionCorrection)
    });
    return nextProj;
  }

  /**
   * Intenta pasar automáticamente a la siguiente bandera conectada al llegar/cruzar
   * el final de la bandera actual (o reiniciar vuelta en líneas circulares de 1 sola bandera),
   * con verificación de rumbo para no cambiar antes de girar en la punta de línea.
   */
  _tryRolloverBranch(lat, lng, curProj, moveBearingDeg = null) {
    const curTotalLen =
      Number(this.branch?.totalLen) ||
      (Array.isArray(this.branch?.cum) && this.branch.cum.length > 0
        ? Number(this.branch.cum[this.branch.cum.length - 1])
        : 0);
    if (!(curTotalLen > 120)) return null;

    const lastStop = this.orderedStops[this.orderedStops.length - 1] || null;
    const lastStopAnnounced = Boolean(lastStop && this.announcedStopIds.has(lastStop.id));
    const nearEnd =
      this.currentAlong >= curTotalLen - 190 ||
      (curProj && curProj.along >= curTotalLen - 180) ||
      (lastStopAnnounced && this.nextStopIdx >= this.orderedStops.length - 1);

    if (!nearEnd) return null;

    // Caso 1: línea circular de una sola bandera -> reiniciar vuelta cuando re-ingresa al inicio
    if (!Array.isArray(this.branches) || this.branches.length <= 1) {
      if (
        curProj &&
        curProj.perp <= 380 &&
        this.currentAlong >= curTotalLen - 220 &&
        curProj.along <= curTotalLen * 0.25
      ) {
        this.announcedStopIds.clear();
        this.currentAlong = curProj.along;
        this.prevStopAlong = 0;
        const firstAhead = this.orderedStops.findIndex((s) => s.along > this.currentAlong + 20);
        this.nextStopIdx = firstAhead >= 0 ? firstAhead : 0;
        this.arrivingNow = false;
        this.rolloverCount += 1;
        this._persistSession();
        this.onBranchRollover({
          branch: this.branch,
          branchIdx: this.branchIdx,
          bandera: this.bandera,
          rolloverCount: this.rolloverCount
        });
        return curProj;
      }
      return null;
    }

    // Caso 2: línea multi-bandera -> evaluar la siguiente bandera conectada
    const nextIdx = this._findNextConnectedBranchIdx(this.branchIdx);
    const nextBranch = this.branches[nextIdx];
    if (!nextBranch?.pts || nextBranch.pts.length < 2) return null;

    const nextTotalLen =
      Number(nextBranch.totalLen) ||
      (Array.isArray(nextBranch.cum) && nextBranch.cum.length > 0
        ? Number(nextBranch.cum[nextBranch.cum.length - 1])
        : 0);
    const nextProj = projectOnPolyline(
      nextBranch.pts,
      nextBranch.cum,
      Number(lat),
      Number(lng),
      0,
      Math.max(500, nextTotalLen * 0.55)
    );
    if (!nextProj || nextProj.perp > 165) return null;
    if (nextTotalLen > 200 && nextProj.along > nextTotalLen * 0.55) return null;

    // Resguardo de rumbo: si todavía avanza claramente en el sentido de la bandera actual y opuesto a la siguiente
    // antes de la punta de línea, no voltear prematuramente
    if (moveBearingDeg !== null && curProj && curProj.along < curTotalLen - 35) {
      const curHeading = sampleBranchAtAlong(this.branch, curProj.along)?.headingDeg ?? null;
      const nextHeading = sampleBranchAtAlong(nextBranch, nextProj.along)?.headingDeg ?? null;
      const curAng = rideAngleDiffDeg(moveBearingDeg, curHeading);
      const nextAng = rideAngleDiffDeg(moveBearingDeg, nextHeading);
      if (curAng !== null && nextAng !== null && curAng <= 50 && nextAng >= 120) {
        return null;
      }
    }

    const distFromLastStop = lastStop ? distanceMeters(lat, lng, lastStop.lat, lastStop.lng) : null;
    const clearlyOnNext =
      !curProj ||
      curProj.perp > 260 ||
      (nextProj.along >= 40 &&
        (this.currentAlong >= curTotalLen - 140 ||
          nextProj.perp + 15 < curProj.perp ||
          (lastStopAnnounced && nextProj.along >= 35))) ||
      (lastStopAnnounced && distFromLastStop !== null && distFromLastStop >= 75 && nextProj.along >= 20);

    if (!clearlyOnNext) return null;
    return this._switchToBranch(nextIdx, nextBranch, nextProj, { isDirectionCorrection: false });
  }

  /**
   * Autocorrección anti-contramano verificada por movimiento real (>= 3 fixes móviles seguidos
   * y >= 65 m de avance sobre el sentido correcto). Nunca salta por un pico GPS puntual.
   */
  _checkWrongDirectionSwitch(lat, lng, curProj, moveBearingDeg, { accuracyM = null, speedMps = null, movedM = null } = {}) {
    if (!Array.isArray(this.branches) || this.branches.length < 2 || !curProj) return null;
    if (moveBearingDeg === null) return null;
    if (accuracyM !== null && accuracyM > 55) return null;
    const isMoving =
      (movedM === null || movedM >= 16) &&
      (!Number.isFinite(Number(speedMps)) || Number(speedMps) >= 1.5);
    if (!isMoving) return null;

    const curHeading = sampleBranchAtAlong(this.branch, curProj.along)?.headingDeg ?? null;
    const curAng = rideAngleDiffDeg(moveBearingDeg, curHeading);

    let bestCand = null;
    for (let ci = 0; ci < this.branches.length; ci++) {
      if (ci === this.branchIdx) continue;
      const cb = this.branches[ci];
      if (!cb?.pts?.length) continue;
      const cp = projectOnPolyline(cb.pts, cb.cum, Number(lat), Number(lng));
      if (!cp || !Number.isFinite(cp.perp) || cp.perp > 85) continue;
      const cHead = sampleBranchAtAlong(cb, cp.along)?.headingDeg ?? null;
      const cAng = rideAngleDiffDeg(moveBearingDeg, cHead);
      if (cAng === null || cAng > 55) continue;
      const curIsOpposite = curAng !== null && curAng >= 120;
      const curIsFarOff = curProj.perp > 165 && cp.perp + 60 < curProj.perp;
      if (!curIsOpposite && !curIsFarOff) continue;
      if (!bestCand || cp.perp < bestCand.proj.perp) {
        bestCand = { idx: ci, branch: cb, proj: cp };
      }
    }

    if (!bestCand) {
      this.wrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0 };
      return null;
    }

    const st = this.wrongDirState || { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0 };
    if (st.candIdx === bestCand.idx) {
      const deltaAlong = bestCand.proj.along - st.lastAlong;
      if (deltaAlong >= 10 && deltaAlong <= 900) {
        st.streak += 1;
        st.lastAlong = bestCand.proj.along;
      } else {
        this.wrongDirState = {
          candIdx: bestCand.idx,
          streak: 1,
          startAlong: bestCand.proj.along,
          lastAlong: bestCand.proj.along
        };
        return null;
      }
    } else {
      this.wrongDirState = {
        candIdx: bestCand.idx,
        streak: 1,
        startAlong: bestCand.proj.along,
        lastAlong: bestCand.proj.along
      };
      return null;
    }

    const totalAdv = st.lastAlong - st.startAlong;
    if (st.streak >= 3 && totalAdv >= 65) {
      return this._switchToBranch(bestCand.idx, bestCand.branch, bestCand.proj, { isDirectionCorrection: true });
    }
    return null;
  }

  /**
   * Evalúa la posición actual a bordo sobre la polilínea del ramal:
   *  - Soporta salto automático ILIMITADO entre banderas y vueltas (con resguardo de rumbo)
   *  - Autocorrige si el usuario subió en contramano (tras >= 3 fixes móviles seguidos)
   *  - Avanza de forma monotónica por `orderedStops`
   *  - Dispara timbre + "ARRIBANDO, <nombre de parada>" con anticipación adaptativa (240–340 m)
   */
  evaluateOnboardPosition(lat, lng, source = 'phone', { accuracyM = null, speedMps = null, heading = null } = {}) {
    if (this.phase !== 'onboard' || !this.branch?.pts || this.orderedStops.length === 0) {
      return { announcedStop: null, nextStop: null, rolledOver: false };
    }
    const numLat = Number(lat);
    const numLng = Number(lng);
    const numAcc = Number.isFinite(Number(accuracyM)) && Number(accuracyM) > 0 ? Number(accuracyM) : null;
    const effSpeed =
      Number.isFinite(Number(speedMps)) && Number(speedMps) >= 0
        ? Number(speedMps)
        : Number.isFinite(this.phoneSpeedMps)
          ? this.phoneSpeedMps
          : null;

    // Actualizar rumbo de desplazamiento real entre puntos precisos (>= 20 m)
    let anchorMovedM = null;
    if (numAcc === null || numAcc <= 60) {
      if (!Number.isFinite(this.dirAnchorLat) || !Number.isFinite(this.dirAnchorLng)) {
        this.dirAnchorLat = numLat;
        this.dirAnchorLng = numLng;
      } else {
        const dAnchor = distanceMeters(this.dirAnchorLat, this.dirAnchorLng, numLat, numLng);
        if (Number.isFinite(dAnchor) && dAnchor >= 20) {
          const brg = rideComputeBearingDeg(this.dirAnchorLat, this.dirAnchorLng, numLat, numLng);
          if (brg !== null) this.moveBearingDeg = brg;
          anchorMovedM = dAnchor;
          this.dirAnchorLat = numLat;
          this.dirAnchorLng = numLng;
        }
      }
    }
    const gpsHead =
      Number.isFinite(Number(heading)) && Number(heading) >= 0
        ? Number(heading)
        : Number.isFinite(this.phoneHeading) && this.phoneHeading >= 0
          ? this.phoneHeading
          : null;
    const effectiveBearing =
      Number.isFinite(this.moveBearingDeg)
        ? this.moveBearingDeg
        : gpsHead !== null && effSpeed !== null && effSpeed >= 2.2
          ? gpsHead
          : null;

    let proj =
      this.currentAlong > 0
        ? projectOnPolyline(
            this.branch.pts,
            this.branch.cum,
            numLat,
            numLng,
            Math.max(0, this.currentAlong - 280),
            this.currentAlong + 1600
          )
        : null;
    if (!proj || !Number.isFinite(proj.perp) || proj.perp > 130) {
      proj = projectOnPolyline(this.branch.pts, this.branch.cum, numLat, numLng);
    }
    let rolledOver = false;
    const goodFixForDir = numAcc === null || numAcc <= 65;

    if (goodFixForDir) {
      const rolloverProj = this._tryRolloverBranch(numLat, numLng, proj, effectiveBearing);
      if (rolloverProj) {
        proj = rolloverProj;
        rolledOver = true;
      } else {
        const corrProj = this._checkWrongDirectionSwitch(numLat, numLng, proj, effectiveBearing, {
          accuracyM: numAcc,
          speedMps: effSpeed,
          movedM: anchorMovedM
        });
        if (corrProj) {
          proj = corrProj;
          rolledOver = true;
        }
      }
    }

    if (!proj || proj.perp > 450) {
      return { announcedStop: null, nextStop: this.orderedStops[this.nextStopIdx] || null, rolledOver };
    }

    const curAlong = proj.along;
    // Evitar retrocesos espurios por rebote GPS (> 80 m hacia atrás se ignora)
    if (rolledOver || curAlong + 80 >= this.currentAlong) {
      this.currentAlong = rolledOver ? curAlong : Math.max(this.currentAlong, curAlong);
    }

    // Avanzar el índice si ya pasamos claramente una o más paradas
    while (
      this.nextStopIdx < this.orderedStops.length - 1 &&
      this.currentAlong > this.orderedStops[this.nextStopIdx].along + 45
    ) {
      this.prevStopAlong = this.orderedStops[this.nextStopIdx].along;
      this.nextStopIdx += 1;
      this.arrivingNow = false;
    }

    const nextStop = this.orderedStops[this.nextStopIdx];
    if (!nextStop) {
      return { announcedStop: null, nextStop: null, rolledOver };
    }

    const distAlong = nextStop.along - this.currentAlong;
    const straightM = distanceMeters(numLat, numLng, nextStop.lat, nextStop.lng);
    const effDistM = Math.max(0, Math.round(distAlong));
    this.distToNextM = effDistM;

    const segLen = Math.max(80, nextStop.along - this.prevStopAlong);
    this.progress01 = Math.max(0.04, Math.min(1, (this.currentAlong - this.prevStopAlong) / segLen));

    // Aviso anticipado adaptativo según velocidad (~240-340 m antes de la parada, con resguardo de cuadras cortas)
    const alertTriggerM = computePassengerStopAlertDistanceM(
      effSpeed,
      this.nextStopIdx > 0 ? nextStop.along - this.prevStopAlong : null
    );
    const inArrivalZone =
      (distAlong <= alertTriggerM && distAlong >= -35) ||
      (straightM !== null && straightM <= Math.min(200, alertTriggerM) && distAlong <= alertTriggerM + 50);

    let announcedStop = null;
    if (inArrivalZone && !this.announcedStopIds.has(nextStop.id)) {
      this.announcedStopIds.add(nextStop.id);
      this.arrivingNow = true;
      this.progress01 = 1;
      announcedStop = nextStop;

      const isFinal = this.nextStopIdx >= this.orderedStops.length - 1;
      const speech = isFinal
        ? `Arribando, ${nextStop.cleanName}. Fin de bandera.`
        : `Arribando, ${nextStop.cleanName}.`;

      this._emitUpdate();
      this._dispatchNotification({ alertSound: true, speechText: speech, force: true });
      this.onStopArrival({ stop: nextStop, distM: effDistM, speech, isFinal, source, rolledOver });
      return { announcedStop, nextStop, rolledOver };
    }

    this._emitUpdate();
    this._dispatchNotification({ alertSound: false });
    return { announcedStop: null, nextStop, rolledOver };
  }

  /**
   * Acción "Bajar": sale inmediatamente del Modo A Bordo (Pasajero o Chofer), limpia notificación Android y anuncia por voz.
   */
  alight({ silent = false } = {}) {
    if (this.phase === 'idle') return;
    const wasOnboard = this.phase === 'onboard';
    const wasDriver = this.rideRole === 'driver';
    this._stopPhoneGps();
    cancelPendingSpeech();
    this.phase = 'idle';
    this.rideRole = 'passenger';
    this.rolloverCount = 0;
    this.phoneLat = null;
    this.phoneLng = null;
    this.phoneSpeedMps = null;
    this.phoneHeading = null;
    this.dirAnchorLat = null;
    this.dirAnchorLng = null;
    this.moveBearingDeg = null;
    this.wrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0 };
    this.driverDesvioRaw = '';
    this.driverDesvioSec = null;
    this.arrivingNow = false;
    this.announcedStopIds.clear();
    this._nativeNextStop = null;
    this._nativeRemainingStops = 0;
    this._nativeFinalStopName = '';
    this._nativeUsingPhoneGps = false;

    this.onAlight({ wasOnboard, wasDriver, silent });

    if (this._nativePlugin) {
      const fn = silent ? this._nativePlugin.stopTrip : this._nativePlugin.alight;
      fn?.({ silent: Boolean(silent) }).catch(() => {});
      this._persistSession();
      this._emitUpdate();
      if (!silent) {
        const msg = wasOnboard
          ? wasDriver
            ? 'Modo chofer finalizado. El colectivo vuelve a usar su GPS.'
            : 'Bajaste del colectivo. Modo viaje finalizado.'
          : 'Seguimiento en barra de estado detenido.';
        this.onToast(msg, 'info', 2800);
        this.onAnnounce(msg);
      }
      return;
    }

    setKeepAwake(false);
    stopBackgroundKeepAlive();
    closeSystemNotification(LIVE_TRACK_NOTIFICATION_TAG);
    this._persistSession();
    this._emitUpdate();

    if (!silent) {
      const msg = wasOnboard
        ? wasDriver
          ? 'Modo chofer finalizado. El colectivo vuelve a usar su GPS.'
          : 'Bajaste del colectivo. Modo viaje finalizado.'
        : 'Seguimiento en barra de estado detenido.';
      this.onToast(msg, 'info', 2800);
      this.onAnnounce(msg);
      if (this.ttsEnabled && isSpeechSupported()) {
        speakText(msg);
      }
    }
  }

  stop({ silent = false } = {}) {
    this.alight({ silent });
  }
}

/**
 * Compatibilidad heredada: controlador simple de alarma GPS hacia 1 parada puntual.
 */
export class RideModeController {
  constructor({ onUpdate, onTrigger, onError, radiusMeters = 300 } = {}) {
    this.onUpdate = onUpdate || (() => {});
    this.onTrigger = onTrigger || (() => {});
    this.onError = onError || (() => {});
    this.radiusMeters = radiusMeters;
    this.watchId = null;
    this.target = null;
    this.triggered = false;
    this.lastDistM = null;
    this.useSound = true;
    this.useTts = false;
  }

  isActive() {
    return Boolean(this.target && this.watchId !== null);
  }

  start(target, { sound = true, tts = false, radiusMeters = 300 } = {}) {
    this.stop();
    if (!target || !Number.isFinite(Number(target.lat)) || !Number.isFinite(Number(target.lng))) {
      return false;
    }
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      this.onError('Tu navegador no soporta geolocalización GPS.');
      return false;
    }

    this.target = {
      id: String(target.id || '').toUpperCase(),
      nombre: target.nombre || target.id || 'Parada destino',
      lat: Number(target.lat),
      lng: Number(target.lng),
      lineName: target.lineName || ''
    };
    this.radiusMeters = Math.max(150, Math.min(800, Number(radiusMeters) || 300));
    this.triggered = false;
    this.lastDistM = null;
    this.useSound = Boolean(sound);
    this.useTts = Boolean(tts);

    setKeepAwake(true);
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        if (!this.target) return;
        const d = distanceMeters(pos.coords.latitude, pos.coords.longitude, this.target.lat, this.target.lng);
        if (d === null) return;
        this.lastDistM = Math.round(d);
        this.onUpdate({ target: this.target, distM: this.lastDistM, triggered: this.triggered });

        if (!this.triggered && d <= this.radiusMeters) {
          this.triggered = true;
          haptic('success');
          const cleanName = formatStopNameForTts(this.target.nombre);
          const msg = `Arribando, ${cleanName}.`;
          notifyArrival({
            title: `🔔 ARRIBANDO · ${cleanName}`,
            body: `A ${this.lastDistM} m de tu parada`,
            stopId: this.target.id,
            speechText: msg,
            speakAfterChime: this.useTts
          }).then((res) => {
            if (!res?.delivered && this.useSound) playArrivalChime();
            if (this.useTts && !res?.handledSpeechNatively) speakAfterNotification(msg, { delayMs: 950 });
          });
          this.onTrigger({ target: this.target, distM: this.lastDistM, message: msg });
        }
      },
      (err) => {
        this.onError(
          err?.code === 1
            ? 'Activá el permiso de ubicación para usar el aviso por GPS.'
            : 'Esperando señal GPS del celular...'
        );
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );

    this.onUpdate({ target: this.target, distM: null, triggered: false });
    return true;
  }

  stop() {
    if (this.watchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      try {
        navigator.geolocation.clearWatch(this.watchId);
      } catch {
        // ignore
      }
    }
    this.watchId = null;
    this.target = null;
    this.triggered = false;
    this.lastDistM = null;
    setKeepAwake(false);
    this.onUpdate(null);
  }
}
