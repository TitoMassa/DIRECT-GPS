import { getLineColor } from './config.js';
import { formatDistance, formatBlocks, getApiBase } from './api.js';
import { formatSecHHMM } from './predictor.js';
import { analyzeFleetPatterns, getEntityPatternSummary } from './pattern-engine.js';
import {
  getScheduleTimePrecision,
  setScheduleTimePrecision,
  formatBanderaName,
  formatStopName,
  formatPlaceName,
  formatScheduledSec
} from './text-format.js';
import { playArrivalChime } from './audio.js';
import {
  isNative,
  ensureNotificationPermission,
  getNotificationPermissionState,
  getDetailedPermissionsStatus,
  requestStartupPermissions,
  requestBackgroundLocationPermission,
  openNativeAppSettings,
  onSwNotificationAction,
  openAndroidBatterySettings,
  speakViaNativeAndroid,
  upsertNativeWatchAlert,
  removeNativeWatchAlert,
  upsertNativeFavWatch,
  removeNativeFavWatch,
  getNativeFavWatches,
  onNativeFavWatchesChanged,
  getNotificationRingtone,
  pickNotificationRingtone,
  resetNotificationRingtone,
  shareNativeImage,
  getNativeAndroidStatus,
  haptic,
  notifyArrival as sendNativeNotification
} from './native.js';
import {
  buildEntitySevenDayProfile,
  formatServiceShareText
} from './telemetry.js';
import {
  dedupeOrderedStops,
  pickKeyStopsForBranch,
  buildScheduleExportSections,
  renderScheduleImageToCanvas,
  exportCanvasAsImage
} from './schedule-image.js';
import {
  LiveTripTracker,
  buildArrivalSpeechMessage,
  speakText,
  speakAfterNotification,
  isSpeechSupported
} from './ride-mode.js';

const STORAGE_MAP_STYLE_KEY = 'directgps_map_style_v1'; // 'auto' | 'osm' | 'dark'
const STORAGE_ALERT_PREFS_KEY = 'directgps_alert_prefs_v1'; // { leadMin, tts, minuteByMinute, ttsRate, ttsSpeakInDnd, favPosMode, favProgressMode }
const STORAGE_FAV_ENTITIES_KEY = 'directgps_fav_entities_v1'; // [{ type:'coche'|'chofer', id, label, sub, lineName, codLinea, liveNotif }]
const STORAGE_SIMPLE_MODE_KEY = 'directgps_simple_mode_v1';
const STORAGE_PERMS_DISMISSED_KEY = 'directgps_perms_prompt_dismissed_v1';

const VALID_FAV_POS_MODES = ['last_stop', 'street', 'street_intersection'];
const VALID_FAV_PROGRESS_MODES = ['half_lap', 'full_lap', 'full_shift'];

function esc(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function extractGpsHHMM(raw = '') {
  const m = String(raw || '').trim().match(/(?:^|\s|T)(\d{1,2}):(\d{2})(?::\d{2})?(?=$|\s|\.|Z|[+-])/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '';
}

export function createUiExtras(ctx) {
  const {
    state,
    api,
    transitMap,
    showToast,
    announce,
    locateUnitOnMap,
    onFavoritesChanged,
    getOfflineBundleData,
    getAllLiveUnits,
    applyThemeColor,
    getCurrentThemeHex,
    saveFavorites,
    renderFavoritas,
    ensureLineBranchesLoaded,
    ensureScheduleAssetsLoaded,
    buildPatternServiceResolver,
    resolveFavEntityEnrichment,
    onDriverPhoneGps,
    onLiveTripAlight,
    onLiveTripUpdate,
    prepareDriverBoardContext,
    startDriverModeForBus,
    onScheduleTimeFormatChanged
  } = ctx;

  // ── Persistent Extra State ────────────────────────────────────────────────
  let mapStylePref = 'osm';
  try {
    const saved = localStorage.getItem(STORAGE_MAP_STYLE_KEY);
    if (saved === 'osm' || saved === 'dark' || saved === 'auto') mapStylePref = saved;
  } catch {
    // ignore
  }

  let alertPrefs = {
    leadMin: 3,
    tts: false,
    minuteByMinute: false,
    ttsRate: 1.02,
    ttsSpeakInDnd: true,
    favPosMode: 'street_intersection',
    favProgressMode: 'half_lap',
    schedTimeFmt: getScheduleTimePrecision()
  };
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_ALERT_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') {
      const lm = Number(raw.leadMin);
      const rateRaw = Number(raw.ttsRate);
      const validRate = [0.85, 1.02, 1.2].find((r) => Math.abs(r - rateRaw) < 0.02);
      const schedFmt = raw.schedTimeFmt === 'ss' ? 'ss' : raw.schedTimeFmt === 'mm' ? 'mm' : getScheduleTimePrecision();
      setScheduleTimePrecision(schedFmt);
      alertPrefs = {
        leadMin: [3, 5, 8, 10].includes(lm) ? lm : 3,
        tts: Boolean(raw.tts),
        minuteByMinute: Boolean(raw.minuteByMinute),
        ttsRate: validRate || 1.02,
        ttsSpeakInDnd: raw.ttsSpeakInDnd !== false,
        favPosMode: VALID_FAV_POS_MODES.includes(raw.favPosMode) ? raw.favPosMode : 'street_intersection',
        favProgressMode: VALID_FAV_PROGRESS_MODES.includes(raw.favProgressMode) ? raw.favProgressMode : 'half_lap',
        schedTimeFmt: schedFmt
      };
    }
  } catch {
    // ignore
  }

  let simpleModeEnabled = false;
  try {
    simpleModeEnabled = localStorage.getItem(STORAGE_SIMPLE_MODE_KEY) === 'true';
  } catch {
    simpleModeEnabled = false;
  }

  let favEntities = [];
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_FAV_ENTITIES_KEY) || '[]');
    if (Array.isArray(raw)) favEntities = raw;
  } catch {
    favEntities = [];
  }

  // Per-unit specific alerts (`codLinea:coche`)
  const armedCarAlerts = new Set();
  const triggeredCarAlerts = new Set();

  // ── 1. Night Map Mode (Zero-API OSM CSS Dark Filter) ──────────────────────
  function resolveEffectiveMapStyle() {
    if (mapStylePref === 'dark') return 'dark';
    if (mapStylePref === 'auto') {
      return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'osm';
    }
    return 'osm';
  }

  function applyMapStyle(nextPref = mapStylePref, { silent = false } = {}) {
    if (nextPref === 'osm' || nextPref === 'dark' || nextPref === 'auto') {
      mapStylePref = nextPref;
      try {
        localStorage.setItem(STORAGE_MAP_STYLE_KEY, mapStylePref);
      } catch {
        // ignore
      }
    }
    const eff = resolveEffectiveMapStyle();
    transitMap?.setTileStyle(eff);

    const btnNight = document.getElementById('btn-map-night-toggle');
    if (btnNight) {
      const isNight = eff === 'dark';
      btnNight.classList.toggle('is-active', isNight);
      btnNight.setAttribute('aria-pressed', String(isNight));
      btnNight.title = isNight ? 'Mapa nocturno activo · Tocá para mapa claro' : 'Activar mapa nocturno';
    }
    document.querySelectorAll('[data-map-style]').forEach((b) => {
      const active = b.dataset.mapStyle === mapStylePref;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    if (!silent) {
      const lbl = mapStylePref === 'dark' ? 'Mapa nocturno activado' : mapStylePref === 'auto' ? 'Mapa automático según tema' : 'Mapa claro activado';
      showToast(lbl, 'info', 2200);
    }
  }

  // ── 2. Alert Preferences & Natural Voice TTS (After Chime) ────────────────
  function saveAlertPrefs() {
    try {
      localStorage.setItem(STORAGE_ALERT_PREFS_KEY, JSON.stringify(alertPrefs));
    } catch {
      // ignore
    }
  }

  function getAlertLeadMinutes() {
    return alertPrefs.leadMin || 3;
  }

  function isTtsEnabled() {
    return Boolean(alertPrefs.tts);
  }

  function isMinuteByMinuteEnabled() {
    return Boolean(alertPrefs.minuteByMinute);
  }

  function speakIfEnabled(text, { afterChime = false, delayMs = 950 } = {}) {
    if (!alertPrefs.tts || !text) return;
    if (isNative) {
      speakViaNativeAndroid(text, { delayMs: afterChime ? delayMs : 0 });
      return;
    }
    if (!isSpeechSupported()) return;
    if (afterChime) {
      speakAfterNotification(text, { delayMs, rate: alertPrefs.ttsRate });
    } else {
      speakText(text, { rate: alertPrefs.ttsRate });
    }
  }

  function toggleCarAlert(codLinea, coche, lineName = '') {
    const key = `${Number(codLinea)}:${String(coche || '').trim()}`;
    if (!coche) return false;
    if (armedCarAlerts.has(key)) {
      armedCarAlerts.delete(key);
      triggeredCarAlerts.delete(key);
      if (isNative) removeNativeWatchAlert(`car::${key}`);
      showToast(`Alerta quitada para coche #${coche}`, 'info', 2200);
      return false;
    }
    armedCarAlerts.add(key);
    triggeredCarAlerts.delete(key);
    showToast(`Alerta activada: coche #${coche}${lineName ? ` (${lineName})` : ''} a ≤ ${alertPrefs.leadMin} min`, 'success', 3200);
    return true;
  }

  function isCarAlertArmed(codLinea, coche) {
    return armedCarAlerts.has(`${Number(codLinea)}:${String(coche || '').trim()}`);
  }

  function checkCarAlerts(arribos, activeStop, { soundEnabled, playArrivalChime: playChime, notifyArrival }) {
    if (!activeStop || armedCarAlerts.size === 0) return;
    const lead = getAlertLeadMinutes();
    for (const bus of arribos || []) {
      if (!bus.identificadorCoche || !bus.eta?.valid) continue;
      const key = `${Number(bus.codigoLinea)}:${String(bus.identificadorCoche).trim()}`;
      if (!armedCarAlerts.has(key)) continue;

      // Android APK: el servicio nativo mantiene UNA notificación en vivo (actualizada en el lugar),
      // suena el timbre y lee TTS aunque la app esté cerrada.
      if (isNative) {
        const rawDist = Number(bus.routeMeters ?? bus.distanceMeters);
        const rawEtaSec = Number(bus.etaSecondsRemaining);
        const etaMinVal = Math.max(0, Math.round(bus.eta.minutes));
        upsertNativeWatchAlert({
          key: `car::${key}`,
          apiBase: getApiBase(),
          stopId: String(activeStop.id || '').toUpperCase(),
          stopName: activeStop.nombre || activeStop.id,
          stopLat: Number(activeStop.lat) || 0,
          stopLng: Number(activeStop.lng) || 0,
          lineName: bus.descripcionLinea,
          codLinea: Number(bus.codigoLinea) || 0,
          coche: String(bus.identificadorCoche).trim(),
          lockCar: true,
          choferNombre: bus.choferNombre || '',
          bandera: String(bus.realBandera || bus.descripcionBandera || '').trim(),
          desvioHorario: String(bus.desvioHorario || bus.desvio?.raw || '').trim(),
          scheduledHHMM: /^\d{1,2}:\d{2}/.test(String(bus.turnoProgramado || '')) ? String(bus.turnoProgramado).slice(0, 5) : '',
          distM: Number.isFinite(rawDist) && rawDist >= 0 ? Math.round(rawDist) : -1,
          etaMin: etaMinVal,
          etaSec: Number.isFinite(rawEtaSec) && rawEtaSec >= 0 ? Math.round(rawEtaSec) : etaMinVal * 60,
          simSpeedMps: Number.isFinite(Number(bus.simSpeedMps)) && Number(bus.simSpeedMps) > 0.3 ? Number(Number(bus.simSpeedMps).toFixed(2)) : -1,
          fromLiveSim: Boolean(state.simulateMode && bus.simActive),
          leadMin: lead,
          minuteByMinute: Boolean(alertPrefs.minuteByMinute),
          ttsEnabled: Boolean(alertPrefs.tts),
          soundEnabled: Boolean(soundEnabled)
        });
        if (!triggeredCarAlerts.has(key) && bus.eta.minutes <= lead) {
          triggeredCarAlerts.add(key);
          const etaTxt = bus.eta.minutes <= 0 ? 'arribando ahora' : `a ${bus.eta.minutes} ${bus.eta.minutes === 1 ? 'minuto' : 'minutos'}`;
          showToast(`Tu coche #${bus.identificadorCoche} (${bus.descripcionLinea}) está ${etaTxt}.`, 'success', 6500, { silent: true });
        }
        continue;
      }

      if (!triggeredCarAlerts.has(key) && bus.eta.minutes <= lead) {
        triggeredCarAlerts.add(key);
        const etaTxt = bus.eta.minutes <= 0 ? 'arribando ahora' : `a ${bus.eta.minutes} ${bus.eta.minutes === 1 ? 'minuto' : 'minutos'}`;
        const toastMsg = `Tu coche #${bus.identificadorCoche} (${bus.descripcionLinea}) está ${etaTxt}.`;
        const speechMsg = buildArrivalSpeechMessage({
          lineName: bus.descripcionLinea,
          coche: bus.identificadorCoche,
          etaMin: bus.eta.minutes,
          stopName: activeStop.nombre || ''
        });
        showToast(toastMsg, 'success', 6500, { silent: true });
        announce(toastMsg, { assertive: true });
        Promise.resolve(
          notifyArrival({
            title: `🔔 Coche #${bus.identificadorCoche} (${bus.descripcionLinea}) llegando`,
            body: `${etaTxt}${bus.choferNombre ? ` · ${bus.choferNombre}` : ''}${bus.turnoProgramado ? ` · Prog. real: ${bus.turnoProgramado}` : ''}\n${activeStop.nombre || activeStop.id}`,
            stopId: activeStop.id,
            tag: `direct-gps-car-${key}`,
            speechText: speechMsg,
            speakAfterChime: Boolean(alertPrefs.tts)
          })
        ).then((res) => {
          if (!res?.delivered && soundEnabled) (playChime || playArrivalChime)();
          if (!res?.handledSpeechNatively) {
            // Hablar DESPUÉS del timbre de notificación
            speakIfEnabled(speechMsg, { afterChime: true, delayMs: 950 });
          }
        });
      }
    }
  }

  function clearTriggeredCarAlerts() {
    triggeredCarAlerts.clear();
  }

  // ── 3. Favorite Cars & Drivers (+ Live Android Notifications v3.2.0) ──────
  function makeFavEntityKey(type, id) {
    const t = String(type || 'coche').toLowerCase() === 'chofer' ? 'chofer' : 'coche';
    const norm = String(id || '').trim().toUpperCase().replace(/^#/, '');
    return norm ? `${t}::${norm}` : '';
  }

  function findFavEntity(type, id) {
    const norm = String(id || '').trim().toUpperCase().replace(/^#/, '');
    const t = String(type || 'coche').toLowerCase() === 'chofer' ? 'chofer' : 'coche';
    return favEntities.find((f) => f.type === t && String(f.id || '').toUpperCase().replace(/^#/, '') === norm) || null;
  }

  function saveFavEntities() {
    try {
      localStorage.setItem(STORAGE_FAV_ENTITIES_KEY, JSON.stringify(favEntities));
    } catch {
      // ignore
    }
    onFavoritesChanged?.();
  }

  function getFavEntities() {
    return favEntities;
  }

  function isEntityFavorite(type, id) {
    return Boolean(findFavEntity(type, id));
  }

  function isEntityLiveNotifEnabled(type, id) {
    return Boolean(findFavEntity(type, id)?.liveNotif);
  }

  function findQuickLiveSeedForEntity(ent) {
    if (!ent) return null;
    const idUp = String(ent.id || '').toUpperCase().replace(/^#/, '');
    const lblUp = String(ent.label || '').toUpperCase();
    const pool = getAllLiveUnits?.() || [];
    return (
      pool.find((u) => {
        if (ent.type === 'coche') {
          return String(u.identificadorCoche || u.coche || '').toUpperCase().replace(/^#/, '') === idUp;
        }
        const leg = String(u.choferLegajo || '').toUpperCase();
        const nom = String(u.choferNombre || '').toUpperCase();
        return (leg && leg === idUp) || nom === idUp || (lblUp && nom === lblUp);
      }) || null
    );
  }

  function buildFavWatchPayload(ent, seed = null) {
    const type = ent.type === 'chofer' ? 'chofer' : 'coche';
    const id = String(ent.id || '').trim().toUpperCase().replace(/^#/, '');
    const key = makeFavEntityKey(type, id);
    const s = seed || {};
    const payload = {
      key,
      entityType: type,
      entityId: id,
      label: ent.label || (type === 'coche' ? `Coche #${id}` : id),
      lineName: String(s.lineName || s.descripcionLinea || ent.lineName || '').trim(),
      codLinea: Number(s.codLinea ?? s.codigoLinea ?? ent.codLinea) || 0,
      coche: String(s.coche || s.identificadorCoche || (type === 'coche' ? id : '')).trim(),
      choferNombre: String(s.choferNombre || (type === 'chofer' ? ent.label || '' : '')).trim(),
      choferLegajo: String(s.choferLegajo || (type === 'chofer' && /^\d+$/.test(id) ? id : '')).trim(),
      bandera: String(s.bandera || s.realBandera || s.descripcionBandera || s.lastBandera || '').trim(),
      desvioRaw: String(s.desvioRaw || s.desvio?.raw || s.lastDesvioRaw || '').trim(),
      desvioSec: Number(s.desvioSec ?? s.desvio?.seconds ?? s.lastDesvioSec) || 0,
      serviceNum: Number(s.serviceNum ?? s.serviceNumber ?? s.lastServiceNum) || 0,
      turnoIdx: Number(s.turnoIdx ?? s.turnoIndex ?? s.lastTurnoIdx) || 0,
      turnoStart: String(s.turnoStart || s.startHHMM || s.lastTurnoStart || '').trim(),
      turnoEnd: String(s.turnoEnd || s.endHHMM || s.lastTurnoEnd || '').trim(),
      lapNum: Number(s.lapNum ?? s.lapNumber ?? s.lastLapNum) || 0,
      shiftLaps: Number(s.shiftLaps ?? s.lastShiftLaps) || 0,
      lat: Number(s.lat ?? s.rawLat ?? s.lastLat) || 0,
      lng: Number(s.lng ?? s.rawLng ?? s.lastLng) || 0,
      lastStopId: String(s.lastStopId || s.stopId || '').trim().toUpperCase(),
      lastGps: String(s.lastGps || s.ultimaFechaHoraGPS || s.ultimaGps || '').trim(),
      enLineaAhora: Boolean(s.enLineaAhora ?? (Number(s.lat ?? s.rawLat ?? s.lastLat) ? true : false)),
      apiBase: getApiBase(),
      favPosMode: alertPrefs.favPosMode,
      favProgressMode: alertPrefs.favProgressMode
    };
    if (Array.isArray(s.shiftLegs) && s.shiftLegs.length > 0) {
      payload.shiftLegs = s.shiftLegs;
      payload.totalLegsInShift = s.shiftLegs.length;
    }
    if (typeof s.isSecondHalfOfLap === 'boolean') payload.isSecondHalfOfLap = s.isSecondHalfOfLap;
    if (Number.isFinite(Number(s.curLegIdxInShift))) payload.curLegIdxInShift = Number(s.curLegIdxInShift);
    return payload;
  }

  async function syncFavEntityToNative(ent, { runEnrichment = true } = {}) {
    if (!ent || !ent.liveNotif) return false;
    const quickSeed = findQuickLiveSeedForEntity(ent);
    if (isNative) {
      await upsertNativeFavWatch(buildFavWatchPayload(ent, quickSeed));
    }
    if (runEnrichment && typeof resolveFavEntityEnrichment === 'function') {
      Promise.resolve(resolveFavEntityEnrichment(ent, quickSeed))
        .then((enriched) => {
          if (!enriched || !isEntityLiveNotifEnabled(ent.type, ent.id)) return;
          if (isNative) {
            upsertNativeFavWatch(buildFavWatchPayload(ent, enriched));
          }
        })
        .catch(() => {});
    }
    return true;
  }

  function pushFavEntityLiveEnrichment(seed) {
    if (!seed || !isNative) return;
    const activeFavs = favEntities.filter((f) => f.liveNotif);
    if (activeFavs.length === 0) return;
    const cUp = String(seed.coche || seed.identificadorCoche || '').toUpperCase().replace(/^#/, '');
    const legUp = String(seed.choferLegajo || '').toUpperCase();
    const nomUp = String(seed.choferNombre || '').toUpperCase();
    for (const ent of activeFavs) {
      const idUp = String(ent.id || '').toUpperCase().replace(/^#/, '');
      const match =
        ent.type === 'coche'
          ? Boolean(cUp && cUp === idUp)
          : Boolean((legUp && legUp === idUp) || (nomUp && (nomUp === idUp || nomUp === String(ent.label || '').toUpperCase())));
      if (match) {
        upsertNativeFavWatch(buildFavWatchPayload(ent, seed));
      }
    }
  }

  function syncProfileLiveNotifBtn() {
    if (!btnProfileLiveNotif || !activeProfileReq) return;
    const on = isEntityLiveNotifEnabled(activeProfileReq.type, activeProfileReq.id);
    btnProfileLiveNotif.classList.toggle('is-active', on);
    btnProfileLiveNotif.textContent = on ? '🔔 En vivo ✓' : '🔔 En vivo';
    btnProfileLiveNotif.setAttribute('aria-pressed', String(on));
  }

  async function setEntityFavoriteLiveNotif(type, id, enabled, { silent = false, autoFavoriteMeta = null } = {}) {
    const t = String(type || 'coche').toLowerCase() === 'chofer' ? 'chofer' : 'coche';
    const norm = String(id || '').trim().toUpperCase().replace(/^#/, '');
    if (!norm) return false;
    let ent = findFavEntity(t, norm);
    if (!ent && enabled) {
      ent = {
        type: t,
        id: norm,
        label: autoFavoriteMeta?.label || (t === 'coche' ? `Coche #${norm}` : norm),
        sub: autoFavoriteMeta?.sub || '',
        lineName: autoFavoriteMeta?.lineName || '',
        codLinea: Number(autoFavoriteMeta?.codLinea) || 0,
        liveNotif: false,
        syncedNativeOnce: false,
        addedAt: Date.now()
      };
      favEntities.unshift(ent);
    }
    if (!ent) return false;

    const key = makeFavEntityKey(t, norm);
    if (enabled) {
      await ensureNotificationPermission();
      syncNotifPermissionButtons();
      ent.liveNotif = true;
      ent.syncedNativeOnce = true;
      saveFavEntities();
      await syncFavEntityToNative(ent, { runEnrichment: true });
      syncProfileLiveNotifBtn();
      if (!silent) {
        haptic('medium');
        showToast(
          isNative
            ? `Notificación en vivo activada para ${ent.label || norm}`
            : `Seguimiento en vivo activado para ${ent.label || norm} (notificación Android nativa disponible en la app APK)`,
          'success',
          3200
        );
      }
      return true;
    }

    ent.liveNotif = false;
    ent.syncedNativeOnce = false;
    saveFavEntities();
    if (isNative && key) {
      await removeNativeFavWatch(key);
    }
    syncProfileLiveNotifBtn();
    if (!silent) {
      haptic('light');
      showToast(`Notificación en vivo desactivada para ${ent.label || norm}`, 'info', 2400);
    }
    return false;
  }

  // Modal al agregar un chofer/coche a Favoritos para elegir notificación en vivo en Android
  const favLiveModal = document.getElementById('fav-live-notif-modal');
  const favLiveModalSub = document.getElementById('fav-live-modal-sub');
  const btnFavLiveEnable = document.getElementById('btn-fav-live-enable');
  const btnFavLiveSkip = document.getElementById('btn-fav-live-skip');
  const btnFavLiveClose = document.getElementById('btn-fav-live-close');
  let pendingFavLiveEntity = null;

  function closeFavLiveNotifPrompt() {
    favLiveModal?.classList.add('hidden');
    pendingFavLiveEntity = null;
  }

  function openFavLiveNotifPrompt(ent) {
    if (!favLiveModal || !ent) return;
    pendingFavLiveEntity = ent;
    if (favLiveModalSub) {
      favLiveModalSub.textContent = `${ent.label || ent.id}${ent.lineName ? ` · Línea ${ent.lineName}` : ''}`;
    }
    favLiveModal.classList.remove('hidden');
  }

  btnFavLiveEnable?.addEventListener('click', async () => {
    const target = pendingFavLiveEntity;
    closeFavLiveNotifPrompt();
    if (target) {
      await setEntityFavoriteLiveNotif(target.type, target.id, true);
    }
  });
  btnFavLiveSkip?.addEventListener('click', closeFavLiveNotifPrompt);
  btnFavLiveClose?.addEventListener('click', closeFavLiveNotifPrompt);
  favLiveModal?.addEventListener('click', (e) => {
    if (e.target === favLiveModal) closeFavLiveNotifPrompt();
  });

  function toggleEntityFavorite({ type, id, label, sub = '', lineName = '', codLinea = 0, skipLivePrompt = false }) {
    const t = String(type || 'coche').toLowerCase() === 'chofer' ? 'chofer' : 'coche';
    const norm = String(id || '').trim().toUpperCase().replace(/^#/, '');
    if (!norm) return false;
    const existing = findFavEntity(t, norm);
    if (existing) {
      const key = makeFavEntityKey(t, norm);
      favEntities = favEntities.filter((f) => !(f.type === t && String(f.id || '').toUpperCase().replace(/^#/, '') === norm));
      if (existing.liveNotif && isNative && key) {
        removeNativeFavWatch(key);
      }
      saveFavEntities();
      syncProfileLiveNotifBtn();
      showToast(`${t === 'coche' ? `Coche #${norm}` : label || norm} quitado de favoritos`, 'info', 2200);
      return false;
    }
    const added = {
      type: t,
      id: norm,
      label: label || (t === 'coche' ? `Coche #${norm}` : norm),
      sub,
      lineName,
      codLinea: Number(codLinea) || 0,
      liveNotif: false,
      syncedNativeOnce: false,
      addedAt: Date.now()
    };
    favEntities.unshift(added);
    saveFavEntities();
    syncProfileLiveNotifBtn();
    showToast(`${t === 'coche' ? `Coche #${norm}` : label || norm} guardado en Favoritos`, 'success', 2400);
    if (!skipLivePrompt) {
      openFavLiveNotifPrompt(added);
    }
    return true;
  }

  // Sincronización bidireccional con DirectGpsTripService (ej. si el usuario toca "✕ Detener" en la barra de Android)
  if (isNative) {
    onNativeFavWatchesChanged((activeList) => {
      const activeKeys = new Set((activeList || []).map((x) => String(x?.key || '')));
      let changed = false;
      for (const ent of favEntities) {
        const key = makeFavEntityKey(ent.type, ent.id);
        if (ent.liveNotif && !activeKeys.has(key)) {
          ent.liveNotif = false;
          ent.syncedNativeOnce = false;
          changed = true;
        }
      }
      if (changed) {
        saveFavEntities();
        syncProfileLiveNotifBtn();
      }
    });

    getNativeFavWatches()
      .then((nativeList) => {
        if (!Array.isArray(nativeList)) return;
        const nativeKeys = new Set(nativeList.map((x) => String(x?.key || '')));
        let changed = false;
        for (const ent of favEntities) {
          if (!ent.liveNotif) continue;
          const key = makeFavEntityKey(ent.type, ent.id);
          if (nativeKeys.has(key)) {
            ent.syncedNativeOnce = true;
            syncFavEntityToNative(ent, { runEnrichment: true });
          } else if (ent.syncedNativeOnce) {
            // El usuario tocó "✕ Detener" desde la notificación de Android con la app cerrada
            ent.liveNotif = false;
            ent.syncedNativeOnce = false;
            changed = true;
          } else {
            ent.syncedNativeOnce = true;
            changed = true;
            syncFavEntityToNative(ent, { runEnrichment: true });
          }
        }
        if (changed) {
          saveFavEntities();
          syncProfileLiveNotifBtn();
        }
      })
      .catch(() => {});
  }

  // ── 4. Live Trip Tracker (Android Real-Time Push Notifications + Accessible Subir/Bajar) ──
  function syncNotifPermissionButtons() {
    const perm = getNotificationPermissionState();
    const settingsNotifBtn = document.getElementById('btn-enable-android-notifs');
    if (settingsNotifBtn) {
      if (perm === 'granted') {
        settingsNotifBtn.textContent = isNative
          ? '✓ Notif. Android activas · Permitir 2° plano'
          : '✓ Notificaciones Android activas';
        settingsNotifBtn.classList.add('active');
      } else if (perm === 'denied') {
        settingsNotifBtn.textContent = '⚠ Notificaciones bloqueadas en ajustes';
        settingsNotifBtn.classList.remove('active');
      } else {
        settingsNotifBtn.textContent = '🔔 Activar notificaciones Android';
        settingsNotifBtn.classList.remove('active');
      }
    }
  }

  const liveTracker = new LiveTripTracker({
    onUpdate: (snap) => {
      syncNotifPermissionButtons();
      onLiveTripUpdate?.(snap);
    },
    onToast: (msg, kind, dur) => showToast(msg, kind, dur),
    onAnnounce: (msg) => announce(msg, { assertive: true }),
    onStopArrival: ({ stop, speech }) => {
      showToast(`🔔 ARRIBANDO · ${stop.cleanName}`, 'success', 6000, { silent: true });
      announce(speech, { assertive: true });
    },
    onPhoneGps: (fix) => {
      onDriverPhoneGps?.(fix);
    },
    onAlight: (info) => {
      onLiveTripAlight?.(info);
    }
  });

  liveTracker.syncPrefs({
    minuteByMinute: alertPrefs.minuteByMinute,
    ttsEnabled: alertPrefs.tts,
    soundEnabled: state.soundEnabled,
    leadMin: alertPrefs.leadMin,
    ttsSpeechRate: alertPrefs.ttsRate,
    ttsSpeakInDnd: alertPrefs.ttsSpeakInDnd,
    favPosMode: alertPrefs.favPosMode,
    favProgressMode: alertPrefs.favProgressMode
  });

  // Escuchar acciones enviadas directamente desde los botones de la notificación Android (Subir / Ya subí / Bajar / Detener)
  onSwNotificationAction(async (action, data) => {
    if (action === 'alight') {
      liveTracker.alight();
    } else if (action === 'stop-track') {
      liveTracker.stop();
    } else if (action === 'board' || action === 'board-now') {
      const snap = liveTracker.getSnapshot();
      const cod = Number(snap.codLinea || data?.codLinea) || 0;
      if (cod && ensureLineBranchesLoaded) {
        await ensureLineBranchesLoaded([cod]).catch(() => {});
      }
      liveTracker.requestBoard({
        immediate: action === 'board-now',
        rideRole: 'passenger',
        routeBranchesCache: state.routeBranchesCache
      });
    } else if (action === 'speak' && data?.text) {
      speakIfEnabled(data.text, { afterChime: true, delayMs: 950 });
    }
  });

  // Modal de selección de modo al tocar "Subir": Pasajero (ilimitado) vs Chofer (GPS del celular)
  const boardModeModal = document.getElementById('board-mode-modal');
  const boardModeSub = document.getElementById('board-mode-sub');
  const btnBoardPassenger = document.getElementById('btn-board-passenger');
  const btnBoardDriver = document.getElementById('btn-board-driver');
  const btnBoardModeCancel = document.getElementById('btn-board-mode-cancel');
  const btnBoardModeClose = document.getElementById('btn-board-mode-close');
  let pendingBoardBus = null;

  function closeBoardModeModal() {
    boardModeModal?.classList.add('hidden');
    pendingBoardBus = null;
  }

  function openBoardModeModal(bus) {
    if (!bus) return false;
    if (!boardModeModal) {
      requestBoardBus(bus, { rideRole: 'passenger' });
      return true;
    }
    pendingBoardBus = bus;
    if (boardModeSub) {
      const lineTxt = bus.descripcionLinea ? `Línea ${bus.descripcionLinea}` : 'Colectivo';
      const cocheTxt = bus.identificadorCoche ? ` · Coche #${bus.identificadorCoche}` : '';
      const rawBand = bus.realBandera || bus.descripcionBandera || '';
      const prettyBand = rawBand ? formatBanderaName(rawBand) : '';
      const bandTxt = prettyBand ? ` · ${prettyBand}` : '';
      boardModeSub.textContent = `${lineTxt}${cocheTxt}${bandTxt}`;
    }
    boardModeModal.classList.remove('hidden');
    return true;
  }

  btnBoardPassenger?.addEventListener('click', async () => {
    const bus = pendingBoardBus;
    closeBoardModeModal();
    if (bus) {
      haptic('light');
      await requestBoardBus(bus, { rideRole: 'passenger' });
    }
  });

  btnBoardDriver?.addEventListener('click', async () => {
    const bus = pendingBoardBus;
    closeBoardModeModal();
    if (bus) {
      haptic('medium');
      await requestBoardBus(bus, { rideRole: 'driver', immediate: true });
    }
  });

  btnBoardModeCancel?.addEventListener('click', closeBoardModeModal);
  btnBoardModeClose?.addEventListener('click', closeBoardModeModal);
  boardModeModal?.addEventListener('click', (e) => {
    if (e.target === boardModeModal) closeBoardModeModal();
  });

  async function startLiveLineTrack({ stop, lineName, codLinea, bus = null, lockCar = false } = {}) {
    if (!stop || !lineName) return false;
    // No pisar un viaje "A bordo" ya activo al cambiar de filtro
    if (liveTracker.isOnboard()) return false;
    if (codLinea && ensureLineBranchesLoaded) {
      ensureLineBranchesLoaded([codLinea]).catch(() => {});
    }
    liveTracker.syncPrefs({
      minuteByMinute: alertPrefs.minuteByMinute,
      ttsEnabled: alertPrefs.tts,
      soundEnabled: state.soundEnabled,
      leadMin: alertPrefs.leadMin,
      favPosMode: alertPrefs.favPosMode,
      favProgressMode: alertPrefs.favProgressMode
    });
    const ok = liveTracker.startWaiting({
      stop,
      lineName,
      codLinea,
      bus,
      lockCar,
      minuteByMinute: alertPrefs.minuteByMinute,
      ttsEnabled: alertPrefs.tts,
      soundEnabled: state.soundEnabled
    });
    syncNotifPermissionButtons();
    return ok;
  }

  function updateLiveTripFromArrivals(arribos, activeStop, { fromSimTick = false } = {}) {
    if (!fromSimTick) {
      liveTracker.syncPrefs({
        minuteByMinute: alertPrefs.minuteByMinute,
        ttsEnabled: alertPrefs.tts,
        soundEnabled: state.soundEnabled,
        leadMin: alertPrefs.leadMin,
        ttsSpeechRate: alertPrefs.ttsRate,
        ttsSpeakInDnd: alertPrefs.ttsSpeakInDnd,
        favPosMode: alertPrefs.favPosMode,
        favProgressMode: alertPrefs.favProgressMode
      });
    }
    if (liveTracker.isOnboard()) {
      const snap = liveTracker.getSnapshot();
      if (snap.rideRole === 'driver') return;
      const matched = (arribos || []).find(
        (b) =>
          (snap.coche && String(b.identificadorCoche || '') === snap.coche) ||
          (snap.codLinea && Number(b.codigoLinea) === snap.codLinea)
      );
      if (matched) liveTracker.updateOnboardFromBus(matched);
      return;
    }
    liveTracker.updateFromArrivals(arribos, activeStop, state.routeBranchesCache, { fromSimTick });
  }

  function updateLiveTripFromBus(bus) {
    if (!bus || !liveTracker.isOnboard()) return;
    const snap = liveTracker.getSnapshot();
    if (snap.rideRole === 'driver') return;
    if (snap.coche && String(bus.identificadorCoche || '') !== snap.coche) return;
    liveTracker.updateOnboardFromBus(bus);
  }

  async function requestBoardBus(bus, { immediate = false, rideRole = null } = {}) {
    if (!bus) return false;
    if (!rideRole && liveTracker.getSnapshot()?.phase !== 'boarding_armed') {
      return openBoardModeModal(bus);
    }
    const role = rideRole === 'driver' ? 'driver' : 'passenger';

    await ensureNotificationPermission();
    syncNotifPermissionButtons();
    const cod = Number(bus.codigoLinea) || 0;
    if (cod && ensureLineBranchesLoaded) {
      await ensureLineBranchesLoaded([cod]).catch(() => {});
    }
    liveTracker.syncPrefs({
      minuteByMinute: alertPrefs.minuteByMinute,
      ttsEnabled: alertPrefs.tts,
      soundEnabled: state.soundEnabled,
      leadMin: alertPrefs.leadMin,
      favPosMode: alertPrefs.favPosMode,
      favProgressMode: alertPrefs.favProgressMode
    });

    const isOfflineOrScheduled = Boolean(
      bus.isPredicted ||
        bus.gpsLost ||
        bus.enLineaAhora === false ||
        state.isOffline ||
        bus.isFreeTracked ||
        bus.isCityFleet
    );

    let driverCtx = null;
    if (role === 'driver') {
      if (isNative) {
        try {
          const st = await getDetailedPermissionsStatus();
          if (st && !st.locationFine) {
            await requestStartupPermissions().catch(() => {});
          }
        } catch {
          // ignore
        }
      }
      if (prepareDriverBoardContext) {
        try {
          driverCtx = await prepareDriverBoardContext(bus);
        } catch {
          driverCtx = null;
        }
      }
      startDriverModeForBus?.(bus, driverCtx);
    } else if (state.activeStop && !isOfflineOrScheduled && !liveTracker.isActive()) {
      liveTracker.startWaiting({
        stop: state.activeStop,
        lineName: bus.descripcionLinea,
        codLinea: cod,
        bus,
        lockCar: Boolean(bus.identificadorCoche),
        minuteByMinute: alertPrefs.minuteByMinute,
        ttsEnabled: alertPrefs.tts,
        soundEnabled: state.soundEnabled
      });
    }

    return liveTracker.requestBoard({
      immediate: role === 'driver' || immediate || isOfflineOrScheduled,
      rideRole: role,
      bus,
      branch: driverCtx?.branch || bus._matchedBranch || bus.trajectory?.branch || null,
      branchIdx: Number.isInteger(driverCtx?.branchIdx) ? driverCtx.branchIdx : null,
      routeBranchesCache: state.routeBranchesCache,
      driverTripLegs: driverCtx?.driverTripLegs || []
    });
  }

  function alightFromBus() {
    liveTracker.alight();
  }

  function stopLiveTrip({ silent = false } = {}) {
    if (!liveTracker.isOnboard()) {
      liveTracker.stop({ silent });
    }
  }

  function hasActiveTrackingSession() {
    return liveTracker.isActive() || armedCarAlerts.size > 0 || favEntities.some((f) => Boolean(f.liveNotif));
  }

  // ── 5. 7-Day Cross-Line Car / Driver Profile Modal ────────────────────────
  const profileModal = document.getElementById('profile-modal');
  const profileTitle = document.getElementById('profile-modal-title');
  const profileSub = document.getElementById('profile-modal-sub');
  const profileBody = document.getElementById('profile-modal-body');
  const btnProfileClose = document.getElementById('btn-profile-close');
  const btnProfileFav = document.getElementById('btn-profile-fav');
  const btnProfileLiveNotif = document.getElementById('btn-profile-live-notif');
  let activeProfileReq = null;

  function closeProfileModal() {
    profileModal?.classList.add('hidden');
    activeProfileReq = null;
  }

  btnProfileClose?.addEventListener('click', closeProfileModal);
  profileModal?.addEventListener('click', (e) => {
    if (e.target === profileModal) closeProfileModal();
  });

  btnProfileFav?.addEventListener('click', () => {
    if (!activeProfileReq) return;
    const nowFav = toggleEntityFavorite(activeProfileReq);
    btnProfileFav.classList.toggle('is-active', nowFav);
    btnProfileFav.textContent = nowFav ? '★ Favorito' : '☆ Seguir';
    syncProfileLiveNotifBtn();
  });

  btnProfileLiveNotif?.addEventListener('click', async () => {
    if (!activeProfileReq) return;
    const next = !isEntityLiveNotifEnabled(activeProfileReq.type, activeProfileReq.id);
    await setEntityFavoriteLiveNotif(activeProfileReq.type, activeProfileReq.id, next, {
      autoFavoriteMeta: activeProfileReq
    });
    if (btnProfileFav) {
      const isFav = isEntityFavorite(activeProfileReq.type, activeProfileReq.id);
      btnProfileFav.classList.toggle('is-active', isFav);
      btnProfileFav.textContent = isFav ? '★ Favorito' : '☆ Seguir';
    }
    syncProfileLiveNotifBtn();
  });

  let profileOpenSeq = 0;

  function collectEntityLineCodes(type, id, meta, bundle, liveUnits) {
    const codes = new Set();
    if (Number(meta?.codLinea) > 0) codes.add(Number(meta.codLinea));
    const normId = String(id || '').trim().toUpperCase().replace(/^#/, '');
    const qClean = normId.replace(/^LEG:/, '').replace(/^NAME:/, '');
    const isCar = type === 'coche';
    const matchDrv = (leg, nom, dk = '') => {
      const l = String(leg || '').trim().toUpperCase();
      const n = String(nom || '').trim().replace(/\.+$/, '').toUpperCase();
      const k = String(dk || '').trim().toUpperCase();
      return (l && (l === normId || l === qClean)) || (n && (n === normId || n === qClean)) || (k && k.includes(qClean));
    };
    for (const u of liveUnits || []) {
      const car = String(u.identificadorCoche || u.coche || '').trim().toUpperCase();
      if ((isCar && car === normId) || (!isCar && matchDrv(u.choferLegajo, u.choferNombre))) {
        if (Number(u.codigoLinea) > 0) codes.add(Number(u.codigoLinea));
      }
    }
    for (const [codStr, lObj] of Object.entries(bundle?.lines || {})) {
      const cod = Number(lObj?.codigoLinea || codStr);
      if (!cod) continue;
      if (isCar) {
        if ((lObj?.coches || []).some((c) => String(c.coche || '').trim().toUpperCase() === normId)) {
          codes.add(cod);
          continue;
        }
        for (const list of Object.values(lObj?.dayObsByDay || {})) {
          if ((list || []).some((o) => String(o.coche || '').trim().toUpperCase() === normId)) {
            codes.add(cod);
            break;
          }
        }
      } else {
        if ((lObj?.choferes || []).some((d) => matchDrv(d.choferLegajo, d.choferNombre, d.driverKey))) {
          codes.add(cod);
          continue;
        }
        for (const list of Object.values(lObj?.dayObsByDay || {})) {
          if ((list || []).some((o) => matchDrv(o.choferLegajo, o.choferNombre, o.driverKey))) {
            codes.add(cod);
            break;
          }
        }
      }
    }
    return Array.from(codes);
  }

  function renderProfileIntoModal(type, id, meta, bundle) {
    const liveUnits = getAllLiveUnits?.() || [];
    const todayKey = bundle?.dayKey || '';
    const resolveUnitServiceForDay =
      typeof buildPatternServiceResolver === 'function'
        ? buildPatternServiceResolver({ liveUnits, todayKey })
        : null;
    const profile = buildEntitySevenDayProfile(type, id, bundle, liveUnits, state.catalogo?.lineByCode, {
      resolveUnitServiceForDay,
      todayKey
    });
    if (!profile) {
      showToast('Sin datos históricos suficientes todavía.', 'info', 2400);
      return null;
    }

    activeProfileReq = {
      type,
      id: profile.id,
      label: profile.title,
      sub: profile.subtitle,
      lineName: meta.lineName || profile.lines[0] || '',
      codLinea: meta.codLinea || profile.liveNow?.codigoLinea || profile.lastPosition?.codigoLinea || 0
    };

    if (profileTitle) profileTitle.textContent = profile.title;
    if (profileSub) {
      const liveTxt = profile.liveNow
        ? `● En línea ahora (${profile.liveNow.descripcionLinea || ''})`
        : profile.lines.length > 0
          ? `${profile.subtitle && !profile.subtitle.startsWith('Unidad ') && profile.subtitle !== 'Chofer registrado' ? `${profile.subtitle} · ` : ''}Líneas 14d: ${profile.lines.join(', ')}`
          : profile.subtitle;
      profileSub.textContent = liveTxt;
    }
    if (btnProfileFav) {
      const isFav = isEntityFavorite(type, profile.id);
      btnProfileFav.classList.toggle('is-active', isFav);
      btnProfileFav.textContent = isFav ? '★ Favorito' : '☆ Seguir';
    }
    syncProfileLiveNotifBtn();

    // Compute 14-day behavioral patterns summary for this Coche or Chofer
    let patternHtml = '';
    try {
      const lineasList = state.catalogo?.lineByCode ? Array.from(state.catalogo.lineByCode.values()) : [];
      const patterns = analyzeFleetPatterns({
        bundleData: bundle,
        liveUnits,
        lineas: lineasList,
        todayKey,
        resolveUnitServiceForDay
      });
      const pat =
        getEntityPatternSummary(type, id, patterns) ||
        getEntityPatternSummary(type, profile.id, patterns) ||
        (type === 'chofer' ? getEntityPatternSummary(type, profile.title, patterns) : null);

      const renderMiniCal = (cal) => {
        if (!Array.isArray(cal) || cal.length === 0) return '';
        const cells = cal
          .map((c) => {
            const dd = String(c.dayKey || '').slice(8, 10);
            const cls = c.status === 'worked' ? 'is-worked' : c.status === 'off' ? 'is-off' : 'is-nodata';
            const tip =
              c.status === 'worked'
                ? `${c.dowShort} ${dd}: ${c.lineName || 'Activo'}${c.coche ? ` #${c.coche}` : ''}`
                : c.status === 'off'
                  ? `${c.dowShort} ${dd}: Franco / sin actividad`
                  : `${c.dowShort} ${dd}: Sin datos`;
            return `<span class="pred-cal-cell ${cls}" title="${esc(tip)}"><span class="pred-cal-dow">${esc(String(c.dowShort || '').slice(0, 1))}</span><span class="pred-cal-day">${esc(dd)}</span></span>`;
          })
          .join('');
        return `<div class="pred-cal-strip" role="img" aria-label="Actividad de los últimos 14 días">${cells}</div>`;
      };

      if (pat && type === 'chofer') {
        const roleTag = pat.isComodin
          ? `<span class="pred-mini-tag is-comodin">Chofer comodín multi-línea (${pat.comodinScore}%)</span>`
          : pat.isLineComodin
            ? `<span class="pred-mini-tag is-comodin">Comodín de línea (${pat.comodinScore}%)</span>`
            : `<span class="pred-mini-tag is-fixed-pair">Titular habitual · ${esc(pat.primaryLineName)}</span>`;
        const shiftTag = `<span class="pred-shift-pill is-${esc(pat.shiftProfile.dominantShift)}">Turno ${esc(pat.shiftProfile.shiftLabel)} (${pat.shiftProfile.shiftConsistencyPct}%)</span>`;
        const partner =
          pat.shiftProfile.dominantShift === 'tarde' && pat.usualRelieves?.[0]
            ? `Suele relevar a <strong>${esc(pat.usualRelieves[0].choferNombre)}</strong> (${pat.usualRelieves[0].sharePct}%)`
            : pat.usualRelievers?.[0]
              ? `Suele relevarlo <strong>${esc(pat.usualRelievers[0].choferNombre)}</strong> (${pat.usualRelievers[0].sharePct}%)`
              : pat.usualRelieves?.[0]
                ? `Suele relevar a <strong>${esc(pat.usualRelieves[0].choferNombre)}</strong> (${pat.usualRelieves[0].sharePct}%)`
                : '';
        const srvPatLabel = pat.servicePattern?.label ? esc(pat.servicePattern.label) : '';
        const fToday = pat.francoToday;
        const fTom = pat.francoTomorrow;
        const fClass = (pct) => (pct >= 70 ? 'is-franco-high' : pct >= 50 ? 'is-franco-med' : 'is-franco-low');
        patternHtml = `
          <div class="profile-section profile-pattern-card">
            <div class="profile-section-title">Patrones detectados (14 días · ${pat.daysWorked}d trabajados)</div>
            <div class="profile-pattern-pills">
              ${roleTag}
              ${shiftTag}
              ${srvPatLabel ? `<span class="pro-meta-chip">${srvPatLabel}</span>` : ''}
            </div>
            ${partner ? `<div class="profile-pattern-line">${partner}</div>` : ''}
            <div class="profile-pattern-francos">
              <span class="pred-franco-badge ${fClass(fToday.probabilityPct)}">Franco hoy: ${pat.workedToday ? '0% (trabajó)' : `${fToday.probabilityPct}%`}</span>
              <span class="pred-franco-badge ${fClass(fTom.probabilityPct)}">Franco mañana: ${fTom.probabilityPct}%</span>
            </div>
            ${fTom.reasons?.[0] ? `<div class="profile-pattern-reason">${esc(fTom.reasons[0])}</div>` : ''}
            ${renderMiniCal(pat.calendar14d)}
          </div>
        `;
      } else if (pat && type === 'coche') {
        const roleTag = pat.isComodin
          ? `<span class="pred-mini-tag is-comodin">Coche comodín (${pat.comodinScore}%)</span>`
          : pat.fixedPair?.hasFixedPair
            ? `<span class="pred-mini-tag is-fixed-pair">Pareja titular fija (${pat.fixedPair.pairCoveragePct}%)</span>`
            : `<span class="pro-meta-chip">Habitual ${esc(pat.primaryLineName)}</span>`;
        const pairLine = pat.fixedPair?.hasFixedPair
          ? `Mañana: <strong>${esc(pat.fixedPair.manana?.choferNombre || '—')}</strong> · Tarde: <strong>${esc(pat.fixedPair.tarde?.choferNombre || '—')}</strong>`
          : esc(pat.comodinReason || '');
        patternHtml = `
          <div class="profile-section profile-pattern-card">
            <div class="profile-section-title">Patrones detectados (14 días · ${pat.daysActive}d activo)</div>
            <div class="profile-pattern-pills">
              ${roleTag}
              <span class="pro-meta-chip">${pat.linesCount} ${pat.linesCount === 1 ? 'línea' : 'líneas'} · ${pat.distinctDriversCount} choferes</span>
              <span class="pro-meta-chip">Top 2 chof.: ${Math.round((pat.top2DriversShare || 0) * 100)}%</span>
            </div>
            ${pairLine ? `<div class="profile-pattern-line">${pairLine}</div>` : ''}
            ${renderMiniCal(pat.calendar14d)}
          </div>
        `;
      }
    } catch {
      // Non-fatal pattern summary fallback
    }

    const linesHtml = profile.lines
      .map(
        (ln) =>
          `<span class="fleet-roster-line-pill" style="background:${getLineColor(ln)}">${esc(ln)}</span>`
      )
      .join('');

    const companionsHtml =
      profile.companions.length > 0
        ? `
          <div class="profile-section">
            <div class="profile-section-title">${type === 'coche' ? 'Choferes en los últimos 14 días' : 'Coches manejados en los últimos 14 días'}</div>
            <div class="profile-chips">
              ${profile.companions
                .slice(0, 12)
                .map((c) => `<span class="profile-chip">${esc(c.label)} <small>×${c.count}</small></span>`)
                .join('')}
            </div>
          </div>
        `
        : '';

    const dayLocateTargets = [];
    const daysHtml =
      profile.days.length > 0
        ? `
          <div class="profile-section">
            <div class="profile-section-title">Historial diario (${profile.days.length} ${profile.days.length === 1 ? 'día' : 'días'})</div>
            <div class="profile-days-list">
              ${profile.days
                .map((d) => {
                  const [y, mo, da] = d.dayKey.split('-');
                  const niceDate = da && mo && y ? `${da}/${mo}/${y}` : d.dayKey;
                  return `
                    <div class="profile-day-card">
                      <div class="profile-day-date mono">${esc(niceDate)}</div>
                      <div class="profile-day-items">
                        ${d.entries
                          .map((en) => {
                            const col = getLineColor(en.lineName);
                            const turnoSpan = en.turnoStart && en.turnoEnd ? ` (${en.turnoStart}–${en.turnoEnd})` : '';
                            const srv = en.serviceNumber
                              ? `Srv ${en.serviceNumber}${en.turnoIndex ? ` · T${en.turnoIndex}` : ''}${turnoSpan}`
                              : '';
                            const gpsTime = en.lastGps ? extractGpsHHMM(en.lastGps) : '';
                            const tripsStr =
                              Array.isArray(en.tripTimes) && en.tripTimes.length > 0
                                ? `Salidas: ${en.tripTimes.slice(0, 4).join(', ')}${en.tripTimes.length > 4 ? '…' : ''}`
                                : '';
                            const detailParts = [
                              srv,
                              en.bandera ? formatBanderaName(en.bandera) : '',
                              gpsTime ? `Últ. GPS ${gpsTime}` : '',
                              tripsStr
                            ].filter(Boolean);
                            const hasLoc =
                              Number.isFinite(Number(en.lat)) &&
                              Number.isFinite(Number(en.lng)) &&
                              (Math.abs(Number(en.lat)) > 0.01 || Math.abs(Number(en.lng)) > 0.01);
                            let mapBtnHtml = '';
                            if (hasLoc) {
                              const idx = dayLocateTargets.length;
                              dayLocateTargets.push({
                                codigoLinea: en.codigoLinea,
                                descripcionLinea: en.lineName,
                                coche: en.coche || (type === 'coche' ? profile.id : ''),
                                choferNombre: en.choferNombre || (type === 'chofer' ? profile.title : ''),
                                choferLegajo: en.choferLegajo || (type === 'chofer' ? profile.id : ''),
                                esAdaptado: Boolean(en.esAdaptado || profile.esAdaptado),
                                lat: Number(en.lat),
                                lng: Number(en.lng),
                                bandera: en.bandera || '',
                                lastGps: en.lastGps || '',
                                lastStopId: en.lastStopId || '',
                                desvioRaw: en.desvioRaw || '',
                                desvioSec: en.desvioSec || 0,
                                enLineaAhora: false,
                                entityType: type
                              });
                              mapBtnHtml = `<button type="button" class="mini-pill-btn profile-day-map-btn" data-day-loc-idx="${idx}" title="Ver última posición de este día en el mapa">Mapa</button>`;
                            }
                            return `
                              <div class="profile-day-row">
                                <span class="fleet-roster-line-pill" style="background:${col}">${esc(en.lineName)}</span>
                                <div class="profile-day-detail">
                                  <strong>${esc(en.companion || 'Actividad registrada')}</strong>
                                  <span>${esc(detailParts.join(' · ') || 'Actividad registrada')}</span>
                                </div>
                                ${mapBtnHtml}
                              </div>
                            `;
                          })
                          .join('')}
                      </div>
                    </div>
                  `;
                })
                .join('')}
            </div>
          </div>
        `
        : `<div class="fleet-roster-empty">Aún no hay observaciones históricas en los últimos 14 días para esta unidad.</div>`;

    const lp = profile.lastPosition;
    const lpHasCoords =
      lp &&
      Number.isFinite(Number(lp.lat)) &&
      Number.isFinite(Number(lp.lng)) &&
      (Math.abs(Number(lp.lat)) > 0.01 || Math.abs(Number(lp.lng)) > 0.01);

    let statusBannerHtml = '';
    if (profile.liveNow) {
      const ln = profile.liveNow;
      const lm = ln._resolvedServiceMeta || ln._serviceMeta || null;
      const liveTurnoSpan =
        lm?.turnoStart && lm?.turnoEnd
          ? ` (${lm.turnoStart}–${lm.turnoEnd})`
          : lm?.startHHMM && lm?.endHHMM
            ? ` (${lm.startHHMM}–${lm.endHHMM})`
            : '';
      const liveSrv = lm?.serviceNumber
        ? `Srv ${lm.serviceNumber}${lm.turnoIndex ? ` · T${lm.turnoIndex}` : ''}${liveTurnoSpan}`
        : '';
      const liveBand = formatBanderaName(ln.realBandera || ln.descripcionBandera || ln.bandera || ln.lastBandera || '');
      const liveDesv = ln.desvio?.label || ln.desvio?.raw || ln.desvioRaw || ln.lastDesvioRaw || '';
      const livePartner =
        type === 'chofer' && (ln.identificadorCoche || ln.coche)
          ? `Coche #${String(ln.identificadorCoche || ln.coche).trim()}`
          : type === 'coche' && ln.choferNombre
            ? ln.choferNombre
            : '';
      const liveDetailParts = [
        liveSrv,
        livePartner,
        liveBand || (!liveSrv ? 'En servicio' : ''),
        liveDesv ? `Desvío ${liveDesv}` : ''
      ].filter(Boolean);
      statusBannerHtml = `
        <div class="profile-live-banner">
          <div>
            <strong>● En línea ahora · Línea ${esc(ln.descripcionLinea || '')}</strong>
            <div>${esc(liveDetailParts.join(' · '))}</div>
          </div>
          <button type="button" id="btn-profile-locate-live" class="primary-action-btn seg-btn-xs">Ver en mapa</button>
        </div>
      `;
    } else if (lp) {
      const lpTurnoSpan = lp.turnoStart && lp.turnoEnd ? ` (${lp.turnoStart}–${lp.turnoEnd})` : '';
      const lpSrv = lp.serviceNumber
        ? `Srv ${lp.serviceNumber}${lp.turnoIndex ? ` · T${lp.turnoIndex}` : ''}${lpTurnoSpan}`
        : '';
      const lpPartner =
        type === 'coche'
          ? lp.choferNombre
            ? `Chofer ${lp.choferNombre}`
            : ''
          : lp.coche
            ? `Coche #${lp.coche}`
            : '';
      const lpMeta = [lpSrv, lpPartner, lp.bandera ? formatBanderaName(lp.bandera) : ''].filter(Boolean).join(' · ');
      const lpWhen = lp.lastGps
        ? `Últ. GPS: ${lp.lastGps}`
        : lp.dayKey
          ? `Últ. actividad: ${lp.dayKey.split('-').reverse().join('/')}`
          : '';
      statusBannerHtml = `
        <div class="profile-lastpos-banner">
          <div>
            <strong>Última posición · Línea ${esc(lp.lineName || '')}</strong>
            ${lpMeta ? `<div class="profile-lastpos-meta">${esc(lpMeta)}</div>` : ''}
            ${lpWhen ? `<div class="profile-lastpos-time mono">${esc(lpWhen)}</div>` : ''}
          </div>
          ${lpHasCoords ? `<button type="button" id="btn-profile-locate-last" class="secondary-action-btn seg-btn-xs">Ver en mapa</button>` : ''}
        </div>
      `;
    }

    profileBody.innerHTML = `
      ${statusBannerHtml}
      ${linesHtml ? `<div class="profile-lines-row">${linesHtml}</div>` : ''}
      ${patternHtml}
      ${companionsHtml}
      ${daysHtml}
    `;

    profileBody.querySelector('#btn-profile-locate-live')?.addEventListener('click', () => {
      const u = profile.liveNow;
      closeProfileModal();
      if (u) locateUnitOnMap?.({ ...u, enLineaAhora: true, entityType: type });
    });

    profileBody.querySelector('#btn-profile-locate-last')?.addEventListener('click', () => {
      if (!lp || !lpHasCoords) return;
      closeProfileModal();
      locateUnitOnMap?.({
        codigoLinea: lp.codigoLinea,
        descripcionLinea: lp.lineName,
        coche: lp.coche || (type === 'coche' ? profile.id : ''),
        choferNombre: lp.choferNombre || (type === 'chofer' ? profile.title : ''),
        choferLegajo: lp.choferLegajo || (type === 'chofer' ? profile.id : ''),
        esAdaptado: Boolean(lp.esAdaptado || profile.esAdaptado),
        lat: Number(lp.lat),
        lng: Number(lp.lng),
        bandera: lp.bandera || '',
        lastGps: lp.lastGps || '',
        lastStopId: lp.lastStopId || '',
        desvioRaw: lp.desvioRaw || '',
        desvioSec: lp.desvioSec || 0,
        enLineaAhora: false,
        entityType: type
      });
    });

    profileBody.querySelectorAll('[data-day-loc-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = dayLocateTargets[Number(btn.dataset.dayLocIdx)];
        if (!target) return;
        closeProfileModal();
        locateUnitOnMap?.(target);
      });
    });

    return profile;
  }

  async function openEntityProfileModal(type, id, meta = {}) {
    if (!profileModal || !profileBody) return;
    const mySeq = ++profileOpenSeq;
    const currentBundle = getOfflineBundleData?.() || null;
    const hasBundleLines = Boolean(currentBundle?.lines && Object.keys(currentBundle.lines).length > 0);

    const hydrateSchedulesAndRerender = async (bundleForRender) => {
      if (typeof ensureScheduleAssetsLoaded !== 'function') return;
      const liveUnits = getAllLiveUnits?.() || [];
      const codes = collectEntityLineCodes(type, id, meta, bundleForRender, liveUnits);
      const missing = codes.filter(
        (c) => !state.routeBranchesCache?.has(c) || !state.horariosArchiveCache?.has(c)
      );
      if (missing.length === 0) return;
      try {
        await ensureScheduleAssetsLoaded(missing);
        if (mySeq !== profileOpenSeq || profileModal.classList.contains('hidden')) return;
        renderProfileIntoModal(type, id, meta, bundleForRender);
      } catch {
        // Non-fatal: keep already-rendered profile
      }
    };

    if (hasBundleLines) {
      // If schedule assets for target line(s) aren't loaded yet, fetch them quickly (local static JSON)
      // before first paint if possible, or hydrate & re-render immediately
      const liveUnits = getAllLiveUnits?.() || [];
      const targetCodes = collectEntityLineCodes(type, id, meta, currentBundle, liveUnits);
      const missingSched = targetCodes.filter(
        (c) => !state.routeBranchesCache?.has(c) || !state.horariosArchiveCache?.has(c)
      );
      if (missingSched.length > 0 && typeof ensureScheduleAssetsLoaded === 'function') {
        await Promise.race([
          ensureScheduleAssetsLoaded(missingSched).catch(() => {}),
          new Promise((r) => setTimeout(r, 350))
        ]);
        if (mySeq !== profileOpenSeq) return;
      }

      const rendered = renderProfileIntoModal(type, id, meta, currentBundle);
      if (!rendered) return;
      profileModal.classList.remove('hidden');

      // Finish hydrating any remaining schedule assets (e.g. if >350ms on slow storage)
      hydrateSchedulesAndRerender(currentBundle);

      // If no days matched in the memory snapshot, silently refresh the 14-day bundle once and re-render if still open
      if (rendered.days.length === 0 && typeof api?.getOfflineBundleCached === 'function') {
        try {
          const fresh = await api.getOfflineBundleCached({ maxAgeMs: 60000, force: true });
          if (mySeq !== profileOpenSeq || profileModal.classList.contains('hidden')) return;
          if (fresh?.data?.lines && Object.keys(fresh.data.lines).length > 0) {
            await hydrateSchedulesAndRerender(fresh.data);
            if (mySeq !== profileOpenSeq || profileModal.classList.contains('hidden')) return;
            renderProfileIntoModal(type, id, meta, fresh.data);
          }
        } catch {
          // Keep rendered state
        }
      }
      return;
    }

    // Memory bundle not hydrated yet (e.g. cold boot or IndexedDB cache hit): open modal with loading state and hydrate immediately!
    const fallbackTitle = type === 'coche' ? `Coche #${String(id || '').trim()}` : String(meta.label || id || '').trim();
    if (profileTitle) profileTitle.textContent = fallbackTitle;
    if (profileSub) profileSub.textContent = 'Sincronizando historial de 14 días…';
    profileBody.innerHTML = `<div class="fleet-roster-empty">Cargando historial completo de 14 días…</div>`;
    profileModal.classList.remove('hidden');

    let loadedBundle = null;
    if (typeof api?.getOfflineBundleCached === 'function') {
      try {
        const res = await api.getOfflineBundleCached({ maxAgeMs: 90000 });
        if (res?.data?.lines && Object.keys(res.data.lines).length > 0) {
          loadedBundle = res.data;
        }
      } catch {
        // Fall through to empty render
      }
    }
    if (mySeq !== profileOpenSeq || profileModal.classList.contains('hidden')) return;
    const finalBundle = loadedBundle || getOfflineBundleData?.() || null;
    const liveUnits = getAllLiveUnits?.() || [];
    const targetCodes = collectEntityLineCodes(type, id, meta, finalBundle, liveUnits);
    if (targetCodes.length > 0 && typeof ensureScheduleAssetsLoaded === 'function') {
      await ensureScheduleAssetsLoaded(targetCodes).catch(() => {});
      if (mySeq !== profileOpenSeq || profileModal.classList.contains('hidden')) return;
    }
    renderProfileIntoModal(type, id, meta, finalBundle);
  }

  // ── 6. Customizable Schedule Image Exporter (PNG / JPG — Ida/Vuelta + Paradas) ──
  const expModal = document.getElementById('schedule-export-modal');
  const expSub = document.getElementById('sched-exp-sub');
  const btnExpClose = document.getElementById('btn-sched-exp-close');
  const expDirRow = document.getElementById('sched-exp-dir-row');
  const expSrvPills = document.getElementById('sched-exp-srv-pills');
  const expBranchTabs = document.getElementById('sched-exp-branch-tabs');
  const expStopsList = document.getElementById('sched-exp-stops-list');
  const btnExpStopsAll = document.getElementById('btn-sched-exp-stops-all');
  const btnExpStopsKey = document.getElementById('btn-sched-exp-stops-key');
  const btnExpStopsNone = document.getElementById('btn-sched-exp-stops-none');
  const expCanvas = document.getElementById('sched-exp-canvas');
  const expEmptyMsg = document.getElementById('sched-exp-empty-msg');
  const btnExpShare = document.getElementById('btn-sched-exp-share');
  const btnExpDownload = document.getElementById('btn-sched-exp-download');

  let expCtx = null; // { linea, model, branches, activeBranchIdx, tipoDia, tipoLabel, dirMode, serviceFilter, editBranchIdx, selectedStopsByBranch, format, theme }

  function closeScheduleExportModal() {
    expModal?.classList.add('hidden');
    expCtx = null;
  }

  btnExpClose?.addEventListener('click', closeScheduleExportModal);
  expModal?.addEventListener('click', (e) => {
    if (e.target === expModal) closeScheduleExportModal();
  });

  function renderScheduleExportPreview() {
    if (!expCtx || !expCanvas) return;
    const { linea, model, branches, activeBranchIdx, tipoLabel, dirMode, serviceFilter, selectedStopsByBranch, format, theme } = expCtx;

    // Sync direction pills
    expDirRow?.querySelectorAll('[data-exp-dir]').forEach((b) => {
      const val = b.dataset.expDir;
      const disabled = val === 'both' && branches.length < 2;
      b.disabled = disabled;
      const active = val === dirMode;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });

    // Sync format & theme pills
    expModal?.querySelectorAll('[data-exp-format]').forEach((b) => {
      const active = b.dataset.expFormat === format;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    expModal?.querySelectorAll('[data-exp-theme]').forEach((b) => {
      const active = b.dataset.expTheme === theme;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    if (btnExpDownload) {
      btnExpDownload.textContent = `Descargar ${format.toUpperCase()}`;
    }

    // Build service summary lines when a specific service is chosen
    const serviceSummaryLines = [];
    if (serviceFilter !== 'ALL' && Array.isArray(model?.blocks)) {
      const srvBlocks = model.blocks
        .filter((b) => String(b.serviceNumber) === String(serviceFilter))
        .sort((a, b) => a.startSec - b.startSec);
      for (const blk of srvBlocks) {
        const tTag = srvBlocks.length > 1 ? `T${blk.turnoIndex}/${srvBlocks.length}` : 'Turno corrido';
        const places = [formatPlaceName(blk.startPlace || ''), formatPlaceName(blk.endPlace || '')].filter(Boolean).join(' → ');
        const reg = blk.isCortado ? ' [Cortado]' : blk.relevoToNext ? ' [Relevo]' : '';
        serviceSummaryLines.push(
          `${tTag} (${formatScheduledSec(blk.startSec)}–${formatScheduledSec(blk.endSec)})${reg}${places ? ` · ${places}` : ''}`
        );
      }
    }

    const built = buildScheduleExportSections(model, branches, {
      mode: dirMode,
      activeBranchIdx,
      serviceFilter,
      selectedStopIdsByBranch: selectedStopsByBranch
    });

    if (built.sections.length === 0) {
      expCanvas.classList.add('hidden');
      expEmptyMsg?.classList.remove('hidden');
      if (btnExpDownload) btnExpDownload.disabled = true;
      if (btnExpShare) btnExpShare.disabled = true;
      return;
    }

    expCanvas.classList.remove('hidden');
    expEmptyMsg?.classList.add('hidden');
    if (btnExpDownload) btnExpDownload.disabled = false;
    if (btnExpShare) btnExpShare.disabled = false;

    const dirSuffix =
      dirMode === 'both' && branches.length >= 2
        ? 'Ida y Vuelta'
        : formatBanderaName(branches[activeBranchIdx]?.bandera || '');
    const srvLabel = serviceFilter === 'ALL' ? 'Todos los servicios' : `Servicio ${serviceFilter}`;

    renderScheduleImageToCanvas(
      expCanvas,
      {
        lineName: linea.descripcion,
        tipoLabel: `${tipoLabel}${dirMode === 'both' && branches.length >= 2 ? ' · Ida y Vuelta' : ''}`,
        serviceLabel: dirMode === 'both' && branches.length >= 2 ? srvLabel : `${srvLabel}${dirSuffix ? ` · ${dirSuffix}` : ''}`,
        serviceSummaryLines,
        sections: built.sections
      },
      { theme }
    );
  }

  function renderScheduleExportStopPicker() {
    if (!expCtx || !expStopsList) return;
    const { branches, dirMode, activeBranchIdx, selectedStopsByBranch } = expCtx;

    // Show branch selector tabs when "Ida y Vuelta" is active so user can pick stops for EACH direction
    if (expBranchTabs) {
      if (dirMode === 'both' && branches.length >= 2) {
        expBranchTabs.classList.remove('hidden');
        expBranchTabs.innerHTML = branches
          .map((br, idx) => {
            const allSt = dedupeOrderedStops(br, branches);
            const chosen = selectedStopsByBranch.get(idx)?.size ?? allSt.length;
            const lbl = branches.length === 2 ? (idx === 0 ? 'Ida' : 'Vuelta') : `Ramal ${idx + 1}`;
            const active = expCtx.editBranchIdx === idx;
            return `<button type="button" class="flota-tab-btn ${active ? 'active' : ''}" data-exp-edit-br="${idx}" role="tab" aria-selected="${active}">${lbl} (${chosen}/${allSt.length})</button>`;
          })
          .join('');
        expBranchTabs.querySelectorAll('[data-exp-edit-br]').forEach((b) => {
          b.addEventListener('click', () => {
            expCtx.editBranchIdx = Number(b.dataset.expEditBr) || 0;
            renderScheduleExportStopPicker();
          });
        });
      } else {
        expBranchTabs.classList.add('hidden');
        expCtx.editBranchIdx = activeBranchIdx;
      }
    }

    const brIdx = expCtx.editBranchIdx;
    const br = branches[brIdx];
    const allStops = dedupeOrderedStops(br, branches);
    const chosenSet = selectedStopsByBranch.get(brIdx) || new Set(allStops.map((s) => s.id));
    selectedStopsByBranch.set(brIdx, chosenSet);

    expStopsList.innerHTML = allStops
      .map((st, idx) => {
        const checked = chosenSet.has(st.id);
        const isFirst = idx === 0;
        const isArrival = Boolean(st.isTerminalArrival);
        const endTag = isArrival ? ' <small>(Lleg. cabecera)</small>' : isFirst ? ' <small>(Sal. cabecera)</small>' : '';
        const codeTxt = st.stopIdClickable || (st.isSyntheticTerminal ? 'CAB' : st.id);
        return `
          <label class="sched-exp-stop-row ${checked ? 'is-checked' : ''}">
            <input type="checkbox" class="sched-exp-stop-chk" data-stop-id="${esc(st.id)}" ${checked ? 'checked' : ''} />
            <span class="sched-exp-stop-num mono">${isArrival ? '🏁' : `#${idx + 1}`}</span>
            <span class="sched-exp-stop-name">${esc(st.nombre)}${endTag}</span>
            <span class="sched-exp-stop-code mono">${esc(codeTxt)}</span>
          </label>
        `;
      })
      .join('');

    expStopsList.querySelectorAll('.sched-exp-stop-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        const sid = chk.dataset.stopId;
        if (!sid) return;
        if (chk.checked) chosenSet.add(sid);
        else chosenSet.delete(sid);
        chk.closest('.sched-exp-stop-row')?.classList.toggle('is-checked', chk.checked);
        // Update tab counters if Ida y Vuelta
        if (expCtx.dirMode === 'both' && expBranchTabs) {
          const tabBtn = expBranchTabs.querySelector(`[data-exp-edit-br="${brIdx}"]`);
          if (tabBtn) {
            const lbl = branches.length === 2 ? (brIdx === 0 ? 'Ida' : 'Vuelta') : `Ramal ${brIdx + 1}`;
            tabBtn.textContent = `${lbl} (${chosenSet.size}/${allStops.length})`;
          }
        }
        renderScheduleExportPreview();
      });
    });
  }

  function renderScheduleExportServicePills() {
    if (!expCtx || !expSrvPills) return;
    const { model, branches, serviceFilter } = expCtx;
    const srvSet = new Set();
    for (const br of branches) {
      for (const tr of model.getTripsForBranch(br) || []) {
        if (Number.isFinite(tr.serviceNumber) && tr.serviceNumber > 0) srvSet.add(tr.serviceNumber);
      }
    }
    const nums = Array.from(srvSet).sort((a, b) => a - b);
    const items = [{ val: 'ALL', label: 'Todos' }, ...nums.map((n) => ({ val: String(n), label: `Srv ${n}` }))];
    expSrvPills.innerHTML = items
      .map(
        (it) =>
          `<button type="button" class="events-pill ${String(serviceFilter) === it.val ? 'active' : ''}" data-exp-srv="${esc(it.val)}" aria-pressed="${String(serviceFilter) === it.val}">${esc(it.label)}</button>`
      )
      .join('');

    expSrvPills.querySelectorAll('[data-exp-srv]').forEach((btn) => {
      btn.addEventListener('click', () => {
        expCtx.serviceFilter = btn.dataset.expSrv || 'ALL';
        renderScheduleExportServicePills();
        renderScheduleExportPreview();
      });
    });
  }

  expDirRow?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-exp-dir]');
    if (!btn || btn.disabled || !expCtx) return;
    expCtx.dirMode = btn.dataset.expDir === 'both' ? 'both' : 'active';
    if (expCtx.dirMode === 'active') expCtx.editBranchIdx = expCtx.activeBranchIdx;
    renderScheduleExportStopPicker();
    renderScheduleExportPreview();
  });

  expModal?.addEventListener('click', (e) => {
    const fmtBtn = e.target.closest('[data-exp-format]');
    if (fmtBtn && expCtx) {
      expCtx.format = fmtBtn.dataset.expFormat === 'jpg' ? 'jpg' : 'png';
      renderScheduleExportPreview();
      return;
    }
    const thBtn = e.target.closest('[data-exp-theme]');
    if (thBtn && expCtx) {
      expCtx.theme = thBtn.dataset.expTheme === 'light' ? 'light' : 'dark';
      renderScheduleExportPreview();
    }
  });

  btnExpStopsAll?.addEventListener('click', () => {
    if (!expCtx) return;
    const br = expCtx.branches[expCtx.editBranchIdx];
    expCtx.selectedStopsByBranch.set(expCtx.editBranchIdx, new Set(dedupeOrderedStops(br, expCtx.branches).map((s) => s.id)));
    renderScheduleExportStopPicker();
    renderScheduleExportPreview();
  });

  btnExpStopsKey?.addEventListener('click', () => {
    if (!expCtx) return;
    const br = expCtx.branches[expCtx.editBranchIdx];
    expCtx.selectedStopsByBranch.set(expCtx.editBranchIdx, pickKeyStopsForBranch(br, 7, expCtx.branches));
    renderScheduleExportStopPicker();
    renderScheduleExportPreview();
  });

  btnExpStopsNone?.addEventListener('click', () => {
    if (!expCtx) return;
    expCtx.selectedStopsByBranch.set(expCtx.editBranchIdx, new Set());
    renderScheduleExportStopPicker();
    renderScheduleExportPreview();
  });

  const buildExportFileName = () => {
    if (!expCtx) return 'direct-gps-horarios';
    const ln = String(expCtx.linea?.descripcion || 'linea').replace(/[^a-z0-9]+/gi, '');
    const srv = expCtx.serviceFilter === 'ALL' ? 'todos' : `srv${expCtx.serviceFilter}`;
    const dir = expCtx.dirMode === 'both' ? 'ida-vuelta' : `r${expCtx.activeBranchIdx + 1}`;
    return `direct-gps-${ln}-${expCtx.tipoDia || 'habil'}-${srv}-${dir}`.toLowerCase();
  };

  btnExpDownload?.addEventListener('click', async () => {
    if (!expCtx || !expCanvas) return;
    const res = await exportCanvasAsImage(expCanvas, {
      format: expCtx.format,
      fileName: buildExportFileName(),
      share: false
    });
    if (res.ok) {
      showToast(`Imagen ${expCtx.format.toUpperCase()} descargada`, 'success', 2600);
    }
  });

  btnExpShare?.addEventListener('click', async () => {
    if (!expCtx || !expCanvas) return;
    if (isNative) {
      const mime = expCtx.format === 'jpg' ? 'image/jpeg' : 'image/png';
      const ext = expCtx.format === 'jpg' ? 'jpg' : 'png';
      const dataUrl = expCanvas.toDataURL(mime, 0.94);
      const shared = await shareNativeImage({
        dataUrl,
        filename: `${buildExportFileName()}.${ext}`,
        title: `Horarios Direct · ${expCtx.linea?.descripcion || ''}`.trim()
      });
      if (shared) {
        haptic('light');
        showToast('Compartiendo imagen desde Android...', 'success', 2200);
        return;
      }
    }
    const res = await exportCanvasAsImage(expCanvas, {
      format: expCtx.format,
      fileName: buildExportFileName(),
      share: true
    });
    if (res.ok && res.mode === 'downloaded') {
      showToast(`Imagen ${expCtx.format.toUpperCase()} guardada (lista para enviar por WhatsApp)`, 'success', 3000);
    }
  });

  function openScheduleExportModal({ linea, model, branches, activeBranchIdx = 0, tipoDia = 'habil', tipoLabel = 'Lun–Vie', serviceFilter = 'ALL' }) {
    if (!expModal || !model || !Array.isArray(branches) || branches.length === 0) return;
    const safeIdx = Math.max(0, Math.min(branches.length - 1, Number(activeBranchIdx) || 0));
    const selectedStopsByBranch = new Map();
    branches.forEach((br, idx) => {
      // Pre-select smart key stops if branch is very long (>18 stops), or all stops if compact — user can click "Todas" in 1 tap!
      const ordered = dedupeOrderedStops(br, branches);
      selectedStopsByBranch.set(
        idx,
        ordered.length > 18 ? pickKeyStopsForBranch(br, 9, branches) : new Set(ordered.map((s) => s.id))
      );
    });

    expCtx = {
      linea,
      model,
      branches,
      activeBranchIdx: safeIdx,
      editBranchIdx: safeIdx,
      tipoDia,
      tipoLabel,
      // If user already isolated a specific service, default to "Ida y Vuelta" (when 2+ branches exist) so they immediately see the full round-trip service!
      dirMode: serviceFilter !== 'ALL' && branches.length >= 2 ? 'both' : 'active',
      serviceFilter: String(serviceFilter || 'ALL'),
      selectedStopsByBranch,
      format: 'png',
      theme: document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
    };

    if (expSub) {
      expSub.textContent = `Línea ${linea.descripcion} · ${tipoLabel} · Elegí sentido, servicio y paradas`;
    }

    renderScheduleExportServicePills();
    renderScheduleExportStopPicker();
    renderScheduleExportPreview();
    expModal.classList.remove('hidden');
  }

  // ── 7A. Modo Simple (Interfaz accesible para baja visión y personas mayores) ──
  const chkSimpleMode = document.getElementById('chk-simple-mode');
  const simpleModeBar = document.getElementById('simple-mode-bar');
  const btnSimpleExit = document.getElementById('btn-simple-mode-exit');
  const btnSimpleTts = document.getElementById('btn-simple-tts');

  function syncSimpleModeUi() {
    document.documentElement.dataset.simpleMode = simpleModeEnabled ? 'true' : 'false';
    document.body.classList.toggle('simple-mode', simpleModeEnabled);
    if (chkSimpleMode) chkSimpleMode.checked = simpleModeEnabled;
    if (simpleModeBar) simpleModeBar.classList.toggle('hidden', !simpleModeEnabled);
    if (btnSimpleTts) {
      const ttsOn = Boolean(alertPrefs.tts);
      btnSimpleTts.textContent = ttsOn ? '🔊 Voz: ACTIVADA' : '🔇 Voz: DESACTIVADA';
      btnSimpleTts.classList.toggle('active', ttsOn);
      btnSimpleTts.setAttribute('aria-pressed', String(ttsOn));
    }
  }

  function setSimpleMode(enabled, { silent = false } = {}) {
    simpleModeEnabled = Boolean(enabled);
    try {
      localStorage.setItem(STORAGE_SIMPLE_MODE_KEY, String(simpleModeEnabled));
    } catch {
      // ignore
    }
    syncSimpleModeUi();
    requestAnimationFrame(() => transitMap?.invalidateSize?.());
    if (!silent) {
      haptic('medium');
      const msg = simpleModeEnabled
        ? 'Modo Simple activado: letras grandes y botones claros'
        : 'Modo completo restaurado';
      showToast(msg, 'success', 2800);
      announce?.(msg);
      if (simpleModeEnabled && alertPrefs.tts) {
        speakIfEnabled('Modo simple activado.');
      }
    }
  }

  function isSimpleModeEnabled() {
    return Boolean(simpleModeEnabled);
  }

  btnSimpleExit?.addEventListener('click', () => setSimpleMode(false));
  chkSimpleMode?.addEventListener('change', (e) => setSimpleMode(Boolean(e.target.checked)));
  btnSimpleTts?.addEventListener('click', () => {
    const next = !alertPrefs.tts;
    alertPrefs.tts = next;
    saveAlertPrefs();
    liveTracker.syncPrefs({ ttsEnabled: next });
    const ttsChk = document.getElementById('chk-tts-alerts');
    if (ttsChk) ttsChk.checked = next;
    syncSimpleModeUi();
    haptic('light');
    if (next) {
      const msg = 'Avisos por voz activados.';
      showToast(msg, 'success', 2400);
      if (isNative) speakViaNativeAndroid(msg);
      else if (isSpeechSupported()) speakText(msg);
    } else {
      showToast('Avisos por voz desactivados', 'info', 2200);
    }
  });

  // ── 7B. Permisos al abrir la app (pide todos los permisos pendientes del teléfono) ──
  const permsModal = document.getElementById('permissions-modal');
  const permsListEl = document.getElementById('permissions-list');
  const btnPermsClose = document.getElementById('btn-perms-close');
  const btnPermsLater = document.getElementById('btn-perms-later');
  const btnPermsGrantAll = document.getElementById('btn-perms-grant-all');

  function getMissingPermItems(status) {
    const items = [];
    if (status?.notifications !== 'unsupported') {
      items.push({
        id: 'notifications',
        icon: '🔔',
        title: 'Notificaciones y alertas en vivo',
        desc: 'Muestra la barra estilo Uber y avisa la llegada de tus colectivos',
        granted: status?.notifications === 'granted'
      });
    }
    items.push({
      id: 'location',
      icon: '📍',
      title: 'Ubicación GPS',
      desc: 'Encuentra tus paradas cercanas y anuncia cada parada en Modo A Bordo',
      granted: status?.location === 'granted'
    });
    if (isNative) {
      items.push({
        id: 'backgroundLocation',
        icon: '🧭',
        title: 'GPS en segundo plano ("Todo el tiempo")',
        desc: 'Permite que Modo A Bordo siga leyendo paradas con la pantalla apagada',
        granted: status?.backgroundLocation === 'granted'
      });
      items.push({
        id: 'batteryOptimization',
        icon: '🔋',
        title: 'Segundo plano sin restricciones',
        desc: 'Evita que Android suspenda la app o apague las campanitas al minimizar',
        granted: status?.batteryOptimization === 'granted'
      });
    }
    return items;
  }

  async function renderPermissionsModal() {
    if (!permsListEl) return null;
    const status = await getDetailedPermissionsStatus();
    const items = getMissingPermItems(status);
    const pendingCount = items.filter((it) => !it.granted).length;

    permsListEl.innerHTML = items
      .map(
        (it) => `
        <div class="perm-row ${it.granted ? 'is-granted' : 'is-pending'}">
          <span class="perm-icon" aria-hidden="true">${it.icon}</span>
          <div class="perm-copy">
            <strong>${esc(it.title)}</strong>
            <span>${esc(it.desc)}</span>
          </div>
          ${
            it.granted
              ? `<span class="perm-badge-ok">✓ Activo</span>`
              : `<button type="button" class="primary-action-btn seg-btn-xs perm-grant-btn" data-perm-action="${esc(it.id)}">Permitir</button>`
          }
        </div>
      `
      )
      .join('');

    if (btnPermsGrantAll) {
      btnPermsGrantAll.classList.toggle('hidden', pendingCount === 0);
      btnPermsGrantAll.textContent =
        pendingCount === 1 ? '✓ Conceder permiso pendiente' : `✓ Conceder ${pendingCount} pendientes`;
    }
    if (btnPermsLater) {
      btnPermsLater.textContent = pendingCount === 0 ? 'Listo' : 'Más tarde';
    }
    syncNotifPermissionButtons();
    return { status, items, pendingCount };
  }

  async function openPermissionsModal() {
    if (!permsModal) return;
    await renderPermissionsModal();
    permsModal.classList.remove('hidden');
  }

  function closePermissionsModal({ dismiss = false } = {}) {
    permsModal?.classList.add('hidden');
    if (dismiss) {
      try {
        sessionStorage.setItem(STORAGE_PERMS_DISMISSED_KEY, '1');
      } catch {
        // ignore
      }
    }
  }

  async function handleSinglePermissionGrant(permId) {
    haptic('light');
    if (permId === 'notifications') {
      const ok = await ensureNotificationPermission();
      if (!ok && isNative) {
        await openNativeAppSettings();
        showToast('Activá "Notificaciones" en los ajustes de Direct y volvé a la app.', 'info', 4200);
      }
    } else if (permId === 'location') {
      if (isNative) {
        const res = await requestStartupPermissions();
        if (res?.location !== 'granted') {
          await openNativeAppSettings();
          showToast('Activá "Ubicación" en los ajustes de Direct y volvé a la app.', 'info', 4200);
        }
      } else if (navigator.geolocation) {
        await new Promise((resolve) =>
          navigator.geolocation.getCurrentPosition(() => resolve(), () => resolve(), { timeout: 8000 })
        );
      }
    } else if (permId === 'backgroundLocation') {
      const res = await requestBackgroundLocationPermission();
      if (res?.backgroundLocation !== 'granted') {
        await openNativeAppSettings();
        showToast('En Ubicación elegí "Permitir todo el tiempo" para que Modo A Bordo funcione con pantalla apagada.', 'info', 4800);
      }
    } else if (permId === 'batteryOptimization') {
      await openAndroidBatterySettings();
      showToast('Elegí "Permitir" / "Sin restricciones" para que nunca se suspenda en segundo plano.', 'info', 4200);
    }
    const info = await renderPermissionsModal();
    if (info && info.pendingCount === 0) {
      showToast('¡Todos los permisos concedidos!', 'success', 2800);
      setTimeout(() => closePermissionsModal(), 700);
    }
  }

  permsListEl?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-perm-action]');
    if (!btn) return;
    handleSinglePermissionGrant(btn.dataset.permAction);
  });

  btnPermsGrantAll?.addEventListener('click', async () => {
    const status = await getDetailedPermissionsStatus();
    if (status.notifications !== 'granted' || status.location !== 'granted') {
      if (isNative) {
        await requestStartupPermissions();
      } else {
        if (status.notifications !== 'granted') await ensureNotificationPermission();
        if (status.location !== 'granted' && navigator.geolocation) {
          await new Promise((resolve) =>
            navigator.geolocation.getCurrentPosition(() => resolve(), () => resolve(), { timeout: 8000 })
          );
        }
      }
    }
    const after = await renderPermissionsModal();
    if (isNative && after?.status) {
      if (after.status.location === 'granted' && after.status.backgroundLocation !== 'granted') {
        await handleSinglePermissionGrant('backgroundLocation');
        return;
      }
      if (after.status.batteryOptimization !== 'granted') {
        await handleSinglePermissionGrant('batteryOptimization');
        return;
      }
    }
    if (after && after.pendingCount === 0) {
      showToast('¡Todos los permisos concedidos!', 'success', 2800);
      closePermissionsModal();
    }
  });

  btnPermsClose?.addEventListener('click', () => closePermissionsModal({ dismiss: true }));
  btnPermsLater?.addEventListener('click', () => closePermissionsModal({ dismiss: true }));
  permsModal?.addEventListener('click', (e) => {
    if (e.target === permsModal) closePermissionsModal({ dismiss: true });
  });

  async function refreshPermissionsModalIfOpen() {
    if (permsModal && !permsModal.classList.contains('hidden')) {
      const info = await renderPermissionsModal();
      if (info && info.pendingCount === 0) {
        showToast('¡Todos los permisos quedaron activos!', 'success', 2600);
        setTimeout(() => closePermissionsModal(), 500);
      }
    } else {
      const status = await getDetailedPermissionsStatus();
      if (status) syncNotifPermissionButtons();
    }
  }

  async function checkAndPromptMissingPermissions({ onStartup = true } = {}) {
    if (typeof window === 'undefined') return;
    if (onStartup) {
      try {
        if (sessionStorage.getItem(STORAGE_PERMS_DISMISSED_KEY) === '1') return;
      } catch {
        // ignore
      }
    }

    const status = await getDetailedPermissionsStatus();
    if (isNative) {
      // En Android APK pedir automáticamente los permisos del sistema que todavía no fueron concedidos
      if (status.notifications !== 'granted' || status.location !== 'granted') {
        await requestStartupPermissions();
      }
      const after = await getDetailedPermissionsStatus();
      const missing = getMissingPermItems(after).filter((it) => !it.granted);
      if (missing.length > 0) {
        await openPermissionsModal();
      }
      return;
    }

    // En Web/PWA: mostrar el asistente amigable una sola vez si falta notificaciones o ubicación
    if (!onStartup) {
      await openPermissionsModal();
      return;
    }
    const missingWeb = getMissingPermItems(status).filter((it) => !it.granted);
    if (missingWeb.length > 0) {
      let seenWeb = false;
      try {
        seenWeb = localStorage.getItem('directgps_web_perms_seen_v1') === '1';
      } catch {
        // ignore
      }
      if (!seenWeb) {
        try {
          localStorage.setItem('directgps_web_perms_seen_v1', '1');
        } catch {
          // ignore
        }
        await openPermissionsModal();
      }
    }
  }

  function syncSoundPref(enabled) {
    liveTracker.syncPrefs({ soundEnabled: Boolean(enabled) });
  }

  // ── 8. Settings Tabs inside Theme Modal (Apariencia & Mapa | Alertas & Voz | Respaldo & Diagnóstico) ──
  function wireSettingsModalTabs() {
    const tabBtns = document.querySelectorAll('[data-settings-tab]');
    const panes = document.querySelectorAll('[data-settings-pane]');
    tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.settingsTab;
        tabBtns.forEach((b) => {
          const active = b.dataset.settingsTab === target;
          b.classList.toggle('active', active);
          b.setAttribute('aria-selected', String(active));
        });
        panes.forEach((p) => {
          p.classList.toggle('hidden', p.dataset.settingsPane !== target);
        });
        if (target === 'diag') refreshDiagnosticsPanel();
      });
    });

    // Map style selector buttons
    document.querySelectorAll('[data-map-style]').forEach((btn) => {
      btn.addEventListener('click', () => applyMapStyle(btn.dataset.mapStyle));
    });
    document.getElementById('btn-map-night-toggle')?.addEventListener('click', () => {
      const next = resolveEffectiveMapStyle() === 'dark' ? 'osm' : 'dark';
      applyMapStyle(next);
    });

    // Alert lead-time pills, minute-by-minute, TTS, native phone ringtone & Android notifications
    const ringtoneTitleEl = document.getElementById('ringtone-current-title');
    if (isNative && ringtoneTitleEl) {
      getNotificationRingtone().then((r) => {
        if (r?.title) ringtoneTitleEl.textContent = r.title;
      });
    }

    document.getElementById('btn-pick-ringtone')?.addEventListener('click', async () => {
      if (!isNative) return;
      haptic('light');
      const res = await pickNotificationRingtone();
      if (res && !res.canceled) {
        if (ringtoneTitleEl) ringtoneTitleEl.textContent = res.title || 'Timbre elegido';
        haptic('medium');
        showToast(`Timbre actualizado: ${res.title || 'Timbre elegido'}`, 'success', 3000);
      }
    });

    document.getElementById('btn-reset-ringtone')?.addEventListener('click', async () => {
      if (!isNative) return;
      haptic('light');
      const res = await resetNotificationRingtone();
      if (ringtoneTitleEl) ringtoneTitleEl.textContent = res?.title || 'Timbre predeterminado del teléfono';
      showToast('Timbre restablecido al predeterminado del teléfono', 'info', 2600);
    });

    const syncAlertUi = () => {
      document.querySelectorAll('[data-alert-lead]').forEach((b) => {
        const active = Number(b.dataset.alertLead) === alertPrefs.leadMin;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      document.querySelectorAll('[data-tts-rate]').forEach((b) => {
        const active = Math.abs(Number(b.dataset.ttsRate) - (alertPrefs.ttsRate || 1.02)) < 0.02;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      document.querySelectorAll('[data-fav-pos-mode]').forEach((b) => {
        const active = b.dataset.favPosMode === alertPrefs.favPosMode;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      document.querySelectorAll('[data-fav-progress-mode]').forEach((b) => {
        const active = b.dataset.favProgressMode === alertPrefs.favProgressMode;
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      document.querySelectorAll('[data-sched-time-fmt]').forEach((b) => {
        const active = b.dataset.schedTimeFmt === (alertPrefs.schedTimeFmt || 'mm');
        b.classList.toggle('active', active);
        b.setAttribute('aria-pressed', String(active));
      });
      const minChk = document.getElementById('chk-minute-alerts');
      if (minChk) minChk.checked = Boolean(alertPrefs.minuteByMinute);
      const ttsChk = document.getElementById('chk-tts-alerts');
      if (ttsChk) ttsChk.checked = Boolean(alertPrefs.tts);
      const dndChk = document.getElementById('chk-tts-dnd');
      if (dndChk) dndChk.checked = alertPrefs.ttsSpeakInDnd !== false;
      syncNotifPermissionButtons();
    };
    syncAlertUi();

    document.querySelectorAll('[data-sched-time-fmt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.schedTimeFmt === 'ss' ? 'ss' : 'mm';
        alertPrefs.schedTimeFmt = next;
        setScheduleTimePrecision(next);
        saveAlertPrefs();
        syncAlertUi();
        haptic('light');
        onScheduleTimeFormatChanged?.(next);
        showToast(
          next === 'ss'
            ? 'Horarios programados: formato exacto HH:MM:SS'
            : 'Horarios programados: redondeado HH:MM',
          'success',
          2600
        );
      });
    });

    document.querySelectorAll('[data-fav-pos-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.favPosMode;
        if (!VALID_FAV_POS_MODES.includes(next)) return;
        alertPrefs.favPosMode = next;
        saveAlertPrefs();
        liveTracker.syncPrefs({ favPosMode: alertPrefs.favPosMode });
        syncAlertUi();
        haptic('light');
        const lbl =
          next === 'last_stop'
            ? 'Última parada vista'
            : next === 'street'
              ? 'Nombre de la calle (GPS)'
              : 'Calle e intersección (GPS)';
        showToast(`Posición en notificación de favoritos: ${lbl}`, 'success', 2600);
      });
    });

    document.querySelectorAll('[data-fav-progress-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const next = btn.dataset.favProgressMode;
        if (!VALID_FAV_PROGRESS_MODES.includes(next)) return;
        alertPrefs.favProgressMode = next;
        saveAlertPrefs();
        liveTracker.syncPrefs({ favProgressMode: alertPrefs.favProgressMode });
        syncAlertUi();
        haptic('light');
        const lbl =
          next === 'half_lap'
            ? 'Cada media vuelta'
            : next === 'full_lap'
              ? 'Vuelta entera'
              : 'Turno entero';
        showToast(`Barra del bus en favoritos: ${lbl}`, 'success', 2600);
      });
    });

    document.querySelectorAll('[data-alert-lead]').forEach((btn) => {
      btn.addEventListener('click', () => {
        alertPrefs.leadMin = Number(btn.dataset.alertLead) || 3;
        saveAlertPrefs();
        liveTracker.syncPrefs({ leadMin: alertPrefs.leadMin });
        syncAlertUi();
        haptic('light');
        showToast(`Las alertas avisarán cuando falten ≤ ${alertPrefs.leadMin} min`, 'success', 2400);
      });
    });

    document.querySelectorAll('[data-tts-rate]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const r = Number(btn.dataset.ttsRate);
        alertPrefs.ttsRate = [0.85, 1.02, 1.2].find((v) => Math.abs(v - r) < 0.02) || 1.02;
        saveAlertPrefs();
        liveTracker.syncPrefs({ ttsSpeechRate: alertPrefs.ttsRate });
        syncAlertUi();
        haptic('light');
        const lbl = alertPrefs.ttsRate < 0.95 ? 'Pausada' : alertPrefs.ttsRate > 1.1 ? 'Ágil' : 'Natural';
        showToast(`Velocidad de voz: ${lbl}`, 'success', 2200);
      });
    });

    document.getElementById('chk-tts-dnd')?.addEventListener('change', (e) => {
      alertPrefs.ttsSpeakInDnd = Boolean(e.target.checked);
      saveAlertPrefs();
      liveTracker.syncPrefs({ ttsSpeakInDnd: alertPrefs.ttsSpeakInDnd });
      haptic('light');
      showToast(
        alertPrefs.ttsSpeakInDnd
          ? 'La voz hablará incluso en No molestar o vibración'
          : 'La voz respetará el modo No molestar del teléfono',
        'info',
        2800
      );
    });

    document.getElementById('chk-minute-alerts')?.addEventListener('change', async (e) => {
      alertPrefs.minuteByMinute = Boolean(e.target.checked);
      saveAlertPrefs();
      liveTracker.syncPrefs({ minuteByMinute: alertPrefs.minuteByMinute });
      if (alertPrefs.minuteByMinute) {
        await ensureNotificationPermission();
        syncNotifPermissionButtons();
        showToast('Avisos minuto a minuto activados (suena y habla cada minuto que baja)', 'success', 3000);
      } else {
        showToast('Avisos minuto a minuto desactivados', 'info', 2200);
      }
    });

    document.getElementById('chk-tts-alerts')?.addEventListener('change', (e) => {
      alertPrefs.tts = Boolean(e.target.checked);
      saveAlertPrefs();
      liveTracker.syncPrefs({ ttsEnabled: alertPrefs.tts });
      syncSimpleModeUi();
      if (alertPrefs.tts) {
        if (isNative) {
          speakViaNativeAndroid('Avisos por voz activados en Direct G P S.');
        } else if (isSpeechSupported()) {
          speakText('Avisos por voz activados en Direct G P S.', { rate: alertPrefs.ttsRate });
        } else {
          showToast('Tu navegador no soporta síntesis de voz.', 'warn', 3000);
        }
      }
    });

    document.getElementById('btn-review-permissions')?.addEventListener('click', () => {
      openPermissionsModal();
    });

    document.getElementById('btn-enable-android-notifs')?.addEventListener('click', async () => {
      const wasGranted = getNotificationPermissionState() === 'granted';
      const ok = await ensureNotificationPermission();
      syncNotifPermissionButtons();
      if (ok) {
        if (isNative && wasGranted) {
          await openAndroidBatterySettings();
          showToast('Permití segundo plano sin restricciones para que funcione incluso cerrada', 'info', 4000);
        } else {
          showToast('Notificaciones Android activadas con el timbre de tu celular', 'success', 3000);
        }
      } else {
        showToast('Habilitá las notificaciones para Direct desde los ajustes de Android.', 'warn', 4200);
      }
    });

    document.getElementById('btn-test-tts')?.addEventListener('click', async () => {
      const demoMsg =
        'Línea ciento seis B, coche veintinueve setenta y seis, a tres minutos. Arribando, Avenida Pedro Ferré y Brasil.';
      const res = await sendNativeNotification({
        title: '🔔 Prueba Direct · 106B #2976',
        body: '━━━━━━🚌────◉ Av. Pedro Ferré y Brasil\nChofer: PRUEBA · Coche #2976 · Prog. real: 14:30',
        tag: 'direct-gps-test-alert',
        speechText: demoMsg,
        speakAfterChime: true
      });
      if (!res?.delivered) playArrivalChime();
      if (!res?.handledSpeechNatively) {
        if (!isSpeechSupported()) {
          showToast('Tu navegador no soporta síntesis de voz.', 'warn', 3000);
          return;
        }
        // Reproducir voz DESPUÉS del timbre de notificación
        speakAfterNotification(demoMsg, { delayMs: 950, rate: alertPrefs.ttsRate });
      }
    });

    // Backup Export & Import
    document.getElementById('btn-backup-export')?.addEventListener('click', async () => {
      const payload = {
        app: 'DIRECT-GPS',
        version: 1,
        exportedAt: new Date().toISOString(),
        favorites: state.favorites || [],
        favEntities,
        themeHex: getCurrentThemeHex?.() || '#121518',
        mapStyle: mapStylePref,
        simpleMode: simpleModeEnabled,
        alertPrefs
      };
      const jsonStr = JSON.stringify(payload, null, 2);
      try {
        await navigator.clipboard?.writeText(jsonStr);
      } catch {
        // ignore clipboard failure
      }
      const blob = new Blob([jsonStr], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `direct-gps-respaldo-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast('Respaldo descargado y copiado al portapapeles', 'success', 3200);
    });

    const importInput = document.getElementById('backup-import-file');
    document.getElementById('btn-backup-import')?.addEventListener('click', () => importInput?.click());
    importInput?.addEventListener('change', async () => {
      const file = importInput.files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        if (parsed?.app !== 'DIRECT-GPS') throw new Error('Archivo inválido');
        if (Array.isArray(parsed.favorites)) {
          state.favorites = parsed.favorites;
          saveFavorites?.();
        }
        if (Array.isArray(parsed.favEntities)) {
          favEntities = parsed.favEntities.map((f) => ({ ...f, syncedNativeOnce: false }));
          saveFavEntities();
          if (isNative) {
            for (const ent of favEntities) {
              if (ent.liveNotif) {
                ent.syncedNativeOnce = true;
                syncFavEntityToNative(ent, { runEnrichment: true });
              }
            }
            saveFavEntities();
          }
        }
        if (parsed.themeHex) applyThemeColor?.(parsed.themeHex);
        if (parsed.mapStyle) applyMapStyle(parsed.mapStyle, { silent: true });
        if (typeof parsed.simpleMode === 'boolean') setSimpleMode(parsed.simpleMode, { silent: true });
        if (parsed.alertPrefs) {
          const rateRaw = Number(parsed.alertPrefs.ttsRate);
          const validRate = [0.85, 1.02, 1.2].find((r) => Math.abs(r - rateRaw) < 0.02);
          const importedSchedFmt = parsed.alertPrefs.schedTimeFmt === 'ss' ? 'ss' : 'mm';
          setScheduleTimePrecision(importedSchedFmt);
          alertPrefs = {
            leadMin: [3, 5, 8, 10].includes(Number(parsed.alertPrefs.leadMin)) ? Number(parsed.alertPrefs.leadMin) : 3,
            tts: Boolean(parsed.alertPrefs.tts),
            minuteByMinute: Boolean(parsed.alertPrefs.minuteByMinute),
            ttsRate: validRate || 1.02,
            ttsSpeakInDnd: parsed.alertPrefs.ttsSpeakInDnd !== false,
            favPosMode: VALID_FAV_POS_MODES.includes(parsed.alertPrefs.favPosMode)
              ? parsed.alertPrefs.favPosMode
              : 'street_intersection',
            favProgressMode: VALID_FAV_PROGRESS_MODES.includes(parsed.alertPrefs.favProgressMode)
              ? parsed.alertPrefs.favProgressMode
              : 'half_lap',
            schedTimeFmt: importedSchedFmt
          };
          saveAlertPrefs();
          onScheduleTimeFormatChanged?.(importedSchedFmt);
          liveTracker.syncPrefs({
            leadMin: alertPrefs.leadMin,
            ttsEnabled: alertPrefs.tts,
            minuteByMinute: alertPrefs.minuteByMinute,
            ttsSpeechRate: alertPrefs.ttsRate,
            ttsSpeakInDnd: alertPrefs.ttsSpeakInDnd,
            favPosMode: alertPrefs.favPosMode,
            favProgressMode: alertPrefs.favProgressMode
          });
          syncAlertUi();
          syncSimpleModeUi();
        }
        renderFavoritas?.();
        showToast('Respaldo restaurado correctamente', 'success', 3200);
      } catch {
        showToast('No se pudo importar: archivo de respaldo inválido.', 'warn', 3500);
      } finally {
        importInput.value = '';
      }
    });

    // Force clean app reload (clears SW caches)
    document.getElementById('btn-force-clean-reload')?.addEventListener('click', async () => {
      showToast('Limpiando caché y recargando la app...', 'info', 2500);
      try {
        if ('caches' in window) {
          const names = await caches.keys();
          await Promise.all(names.map((n) => caches.delete(n)));
        }
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations();
          await Promise.all(regs.map((r) => r.unregister()));
        }
      } catch {
        // Non-fatal
      }
      window.location.reload();
    });
  }

  async function refreshDiagnosticsPanel() {
    const diagEl = document.getElementById('diag-status-box');
    if (!diagEl) return;
    diagEl.innerHTML = `<div class="diag-row"><span>Consultando estado...</span></div>`;
    const [health, nativeStatus] = await Promise.all([
      api.health().catch(() => null),
      isNative ? getNativeAndroidStatus().catch(() => null) : Promise.resolve(null)
    ]);
    let storageTxt = 'No disponible';
    try {
      if (navigator.storage?.estimate) {
        const est = await navigator.storage.estimate();
        const usedMb = ((est.usage || 0) / (1024 * 1024)).toFixed(1);
        storageTxt = `${usedMb} MB en caché local`;
      }
    } catch {
      // ignore
    }
    const schedWin = Array.isArray(health?.autoHorariosScan?.scheduleWindows)
      ? health.autoHorariosScan.scheduleWindows.join(' · ')
      : '03:00–04:30 · 15:00–16:00';
    let nativeRows = '';
    if (nativeStatus) {
      const watchCount = Number(nativeStatus.activeWatchCount) || 0;
      const svcTxt = nativeStatus.serviceRunning
        ? `Activo${watchCount > 0 ? ` · ${watchCount} alerta${watchCount === 1 ? '' : 's'}` : ''}`
        : 'En espera';
      nativeRows = `
        <div class="diag-row"><span>App Android</span><strong class="mono">v${esc(nativeStatus.versionName || '3.2.0')} · Android ${esc(nativeStatus.androidRelease || '?')}</strong></div>
        <div class="diag-row"><span>Dispositivo</span><strong>${esc(nativeStatus.deviceModel || 'Android')}</strong></div>
        <div class="diag-row"><span>Servicio 2° plano</span><strong>${esc(svcTxt)}</strong></div>
        <div class="diag-row"><span>Timbre elegido</span><strong>${esc(nativeStatus.ringtoneTitle || 'Predeterminado')}</strong></div>
        <div class="diag-row"><span>Batería 2° plano</span><strong>${nativeStatus.batteryUnrestricted ? '✓ Sin restricciones' : '⚠ Optimizada'}</strong></div>
      `;
    }
    diagEl.innerHTML = `
      ${nativeRows}
      <div class="diag-row"><span>Servidor Worker</span><strong class="mono">${health?.ok ? `v${esc(health.version || '?')} · Online` : 'Sin conexión'}</strong></div>
      <div class="diag-row"><span>Retención historial</span><strong>${health?.autoFleetScan?.retentionDays || 14} días</strong></div>
      <div class="diag-row"><span>Escáner horarios</span><strong>${esc(schedWin)}</strong></div>
      <div class="diag-row"><span>Almacenamiento offline</span><strong class="mono">${esc(storageTxt)}</strong></div>
    `;
  }

  // ── 9. Export / Share helpers ─────────────────────────────────────────────
  async function shareServiceSummary(lineName, tipoLabel, serviceSummary, blocks) {
    const txt = formatServiceShareText(lineName, tipoLabel, serviceSummary, blocks);
    if (navigator.share) {
      try {
        await navigator.share({ title: `Direct · ${lineName} S${serviceSummary?.serviceNumber || ''}`, text: txt });
        return;
      } catch {
        // fall through to clipboard
      }
    }
    try {
      await navigator.clipboard?.writeText(txt);
      showToast('Resumen del servicio copiado para WhatsApp', 'success', 2800);
    } catch {
      showToast('No se pudo copiar automáticamente.', 'warn', 2600);
    }
  }

  // Initialize controls on creation and sync persisted TTS/alert prefs to native Android service
  wireSettingsModalTabs();
  liveTracker.syncPrefs({
    leadMin: alertPrefs.leadMin,
    ttsEnabled: alertPrefs.tts,
    minuteByMinute: alertPrefs.minuteByMinute,
    soundEnabled: state.soundEnabled,
    ttsSpeechRate: alertPrefs.ttsRate,
    ttsSpeakInDnd: alertPrefs.ttsSpeakInDnd,
    favPosMode: alertPrefs.favPosMode,
    favProgressMode: alertPrefs.favProgressMode
  });
  applyMapStyle(mapStylePref, { silent: true });
  syncSimpleModeUi();

  return {
    applyMapStyle,
    syncAutoMapStyle: () => {
      if (mapStylePref === 'auto') applyMapStyle('auto', { silent: true });
    },
    getAlertLeadMinutes,
    isTtsEnabled,
    isMinuteByMinuteEnabled,
    speakIfEnabled,
    syncSoundPref,
    setSimpleMode,
    isSimpleModeEnabled,
    openPermissionsModal,
    closePermissionsModal,
    refreshPermissionsModalIfOpen,
    checkAndPromptMissingPermissions,
    toggleCarAlert,
    isCarAlertArmed,
    checkCarAlerts,
    clearTriggeredCarAlerts,
    getFavEntities,
    isEntityFavorite,
    isEntityLiveNotifEnabled,
    setEntityFavoriteLiveNotif,
    pushFavEntityLiveEnrichment,
    closeFavLiveNotifPrompt,
    toggleEntityFavorite,
    startLiveLineTrack,
    updateLiveTripFromArrivals,
    updateLiveTripFromBus,
    openBoardModeModal,
    closeBoardModeModal,
    requestBoardBus,
    alightFromBus,
    stopLiveTrip,
    setDriverLiveDesvio: (raw, sec) => liveTracker.setDriverLiveDesvio(raw, sec),
    getLiveTripSnapshot: () => liveTracker.getSnapshot(),
    isLiveTripOnboard: () => liveTracker.isOnboard(),
    hasActiveTrackingSession,
    openEntityProfileModal,
    closeProfileModal,
    openScheduleExportModal,
    closeScheduleExportModal,
    shareServiceSummary
  };
}
