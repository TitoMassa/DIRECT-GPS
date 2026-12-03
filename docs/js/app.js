import { CORRIENTES_CENTER, REFRESH_INTERVAL_SEC, getLineColor } from './config.js';
import {
  api,
  getApiBase,
  warmOfflineArchive,
  refreshOfflineBundleSilent,
  getCachedOfflineBundle,
  hydrateOfflineBundleMemory,
  distanceMeters,
  formatDistance,
  formatBlocks,
  formatWalkMin,
  parseEtaMinutes,
  computeProximityPercent,
  parseDesvioHorario,
  parseChoferInfo,
  formatGpsTimeOnly,
  getArgentinaNow,
  getArgentinaTodayTipo,
  matchBusesWithHorarios
} from './api.js';
import {
  parseRouteBranches,
  resolveBusTrajectory,
  resolveTrailDirection,
  buildTrajectoryFromBranchAlong,
  pickStopBranches,
  pickPairedReturnBranch,
  projectOnPolyline,
  sampleBranchAtAlong
} from './trajectory.js';
import {
  buildLineScheduleModel,
  buildStopTimetableBlocks,
  getTripStopSec,
  matchLiveBusesToTrips,
  buildGpsAnchorForTrip,
  parseGpsStampSecOfDay,
  detectAlreadyPassedTrips,
  detectEndingServiceBusForStop,
  predictLineBusesForStop,
  getArgentinaSecOfDay,
  getArgentinaDayKey,
  formatSecHHMM,
  formatLapNumber,
  formatLapSpoken,
  formatShiftLaps,
  formatShiftLapsSpoken,
  resolveUnitScheduleMeta,
  matchFreeFleetUnitsToModel,
  resolveLiveHorariosForDay,
  sanitizeLiveDesvio,
  evaluateFreeBusSchedulePos,
  normalizeBandera,
  getTripLocalSpeedMps,
  getPaceAdjustedTripSpeedMps,
  projectAlongTripBySeconds,
  measureTripPaceFactor,
  computeDriverRealTimeDesvio,
  serializeDriverTripLegs,
  buildExactDesvioObj,
  buildTurnoCabeceraSchedule,
  buildBranchDisplayStops,
  getTripDisplayStopSec
} from './predictor.js';
import {
  formatStopName,
  formatBanderaName,
  formatStreetName,
  formatPlaceName,
  formatScheduledSec,
  formatScheduledRaw,
  formatDurationSpanish,
  getScheduleTimePrecision
} from './text-format.js';
import { BusSimulator, parseGpsTimestampMs } from './simulator.js';
import { TransitMap } from './map.js';
import { playArrivalChime, playSubtleTick } from './audio.js';
import { getCalendarTipoDiaWithHolidays } from './holidays.js';
import {
  computeBridgeStatus,
  detectBunchingAndGaps,
  computeNetworkPunctuality,
  classifyBusEndingBadge,
  evaluateServiceCompletionStatus,
  computeBusPhysicalTelemetry,
  findOppositeStop
} from './telemetry.js';
import { buildArrivalSpeechMessage, buildUberProgressLine } from './ride-mode.js';
import { createUiExtras } from './ui-extras.js';
import { createProModulesController } from './pro-modules.js';
import { createAppUpdater, APP_VERSION } from './updater.js';
import {
  isNative,
  initNative,
  hideSplash,
  setSystemBarsTheme,
  ensureBackgroundAlive,
  setKeepAwake,
  getCurrentPosition,
  shareStop,
  haptic,
  ensureNotificationPermission,
  notifyArrival,
  showSystemNotification,
  closeSystemNotification,
  upsertNativeWatchAlert,
  removeNativeWatchAlert,
  getNativeWatchedAlerts,
  onNativeWatchedAlertsChanged,
  onPwaInstallAvailable,
  promptPwaInstall,
  isPwaInstalled,
  parseDeepLink
} from './native.js';

const busSimulator = new BusSimulator();
let proModules = null;
let simRafId = null;
let simLastFrameMs = 0;
let simLastDomMs = 0;
let fetchSeq = 0;

// Keyed DOM caches for zero-teardown updates on 10s polls and 1Hz sim ticks
const arrivalRowCache = new Map(); // busKey -> HTMLElement (with ._refs)
let filterStripSig = '';

const STORAGE_FAVS_KEY = 'direct_gps_favs_v2';
const STORAGE_THEME_KEY = 'direct_theme_v4';
const STORAGE_SOUND_KEY = 'direct_gps_sound_v1';
const STORAGE_ARMED_ALERTS_KEY = 'directgps_armed_alerts_v1';

const state = {
  activeStop: null,
  codLineaQuery: '000',
  filterLine: 'ALL',
  focusedLineCode: null, // Numeric codigoLinea when viewing a single line's full fleet
  arribos: [],
  selectedBusKey: null,
  inspectorOpen: false,
  followSelectedBus: false,
  simulateMode: true, // Default mode: EN VIVO (green) — smooth motion + offline/no-GPS timetable prediction
  isOffline: typeof navigator !== 'undefined' && navigator.onLine === false,
  horariosOpen: false,
  horariosLineCode: null,
  horariosTipoDia: getArgentinaTodayTipo(),
  horariosSelectedBlockId: null,
  horariosSelectedHora: null,
  horariosViewCtx: null, // Cached rendered timetable metadata for live in-place updates
  stopLinesList: [], // [{ codigo, descripcion }] for active stop
  dataSource: 'smartmovepro-soap',
  lastSyncAt: null,
  countdownSec: REFRESH_INTERVAL_SEC,
  routesVisible: false,

  // Optional citywide circulating buses overlay (all lines)
  allFleetMode: false,
  allFleetBuses: [],
  allFleetLoading: false,
  allFleetTimerId: null,
  allFleetRosterOpen: false,
  allFleetRosterTab: 'coches', // 'coches' | 'choferes'
  allFleetRosterQuery: '',
  allFleetRosterQuickFilter: 'all', // 'all' | 'late' | 'ahead' | 'adapted' | 'ending'

  // Global Chronological Events Timeline Modal (-7d History / Today Live / +7d Scheduled)
  eventsModalOpen: false,
  eventsDayOffset: 0, // -7 .. 0 (Hoy) .. +7 (Programado)
  eventsFilter: 'all', // 'all' | 'relevo' | 'inicio' | 'fin'
  eventsQuery: '',
  eventsLoading: false,
  eventsBundle: null,
  eventsBundleSavedAt: 0,
  eventsIsOfflineCache: false,
  eventsIsServerFallback: false,
  eventsTimerId: null,
  eventsClickTargets: [],

  themeColor: '#ffffff',
  dockExpanded: false,
  sheetIndex: 1, // 0 = peek (mapa), 1 = half, 2 = full
  desktopCollapsed: false,
  lineFamilyFilter: 'ALL',

  // Offline archives & system FleetMemory caches
  catalogo: null,
  routeBranchesCache: new Map(),
  horariosArchiveCache: new Map(), // codLinea -> full horarios/<codLinea>.json
  horariosByLineCache: new Map(), // `${stopId}:${codLinea}:${tipoDia}` -> horarios[]
  liveHorariosDays: {}, // dayKey -> { updatedAt, lineas: { [cod]: { stops, windowsScanned, windowHours, lastScanAt } } }
  liveHorariosMeta: null,
  liveHorariosSig: '',
  activeServiceDayKey: getArgentinaDayKey(),
  lastRealGpsByUnit: new Map(), // baseId -> { latest, prev, prevMoving, trail[], confirmedDir }
  fleetMemory: { dayKey: '', stopSnapshot: null, trips: [], units: [] },
  fleetMemoryLastFetchMs: 0,
  sessionObservedTrips: new Map(), // `${codLinea}:${tripKey}` -> latest online observation
  stickyLiveTripByCoche: new Map(), // `${codLinea}:${coche}` -> { tripKey, serviceNumber, blockId, dayKey, updatedAt }
  serviceEvidenceByCoche: new Map(), // `${codLinea}:${coche}` -> { serviceNumber, blockId, dayKey, avgErrSec, count, updatedAt }
  completedTripsByStop: new Map(), // `${dayKey}:${stopId}` -> Set<`${codLinea}:${tripKey}`>
  downstreamProbeCache: new Map(), // `${codLinea}:${terminalStopId}` -> { ts, arribos }
  corridorFleet: [], // Latest parallel corridor-radar units returned by Worker (/api/arribos-linea & /api/arribos)

  // Driver Mode ("Subir como chofer"): phone GPS overrides displayed bus position & desvio in real time
  // while the app preserves real bus GPS internally on bus._internalBusGps and state.lastRealGpsByUnit
  driverMode: {
    active: false,
    codLinea: 0,
    lineName: '',
    coche: '',
    busKey: '',
    serviceNumber: null,
    turnoIndex: null,
    blockId: null,
    currentTrip: null,
    branchIdx: 0,
    previousAlong: null,
    phoneLat: null,
    phoneLng: null,
    phoneSpeedMps: null,
    phoneHeading: null,
    phoneGpsMs: 0,
    lastEval: null,
    timerId: null,
    ledOpen: false,
    ledLandscape: false,
    ledStopsOpen: false
  },

  favoritesLiveUnits: [],
  favoritesLiveUpdatedAt: 0,
  favoritesLiveLoading: false,

  // Catalog & Drilldown
  lineas: [],
  quickStops: [],
  hubs: [],
  flotaSummaryByLine: new Map(), // codLinea -> { cochesHoy, cochesSemana, choferesHoy, choferesSemana, lastSeenAt }
  flotaSummaryMeta: null,
  flotaSummaryLastFetchMs: 0,
  flotaCountdownSec: REFRESH_INTERVAL_SEC,
  flotaView: {
    tab: 'coches', // 'coches' | 'choferes' | 'servicios'
    scope: 'semana', // 'semana' | 'hoy'
    data: null,
    schedSummary: null, // Cross-referenced from official timetable model for today
    model: null, // Full LineScheduleModel for resolving per-unit service/turno/vuelta
    serviceDayOffset: 0, // 0 = hoy, 1 = ayer, ..., 6 = 6 días atrás
    serviceDayCache: new Map(), // dayKey -> { dayTrips, dayObs, schedSummary, model, loading, error }
    lastSyncAt: null,
    isOfflineCache: false,
    isServerFallback: false,
    loading: false,
    error: null
  },
  recorridoView: {
    tipoDia: getArgentinaTodayTipo(),
    branchIdx: 0,
    viewMode: 'grilla', // 'grilla' | 'paradas'
    serviceFilter: 'ALL',
    fullscreen: false,
    hasGridRows: false,
    liveNote: '',
    expandedStopId: null,
    model: null,
    branches: [],
    horFile: null,
    loading: false,
    error: null
  },
  trackedUnit: null, // { codLinea, lineName, coche, choferNombre, choferLegajo, timerId, bus, buses, seq }
  drill: {
    step: 'lineas', // 'lineas' | 'recorrido' | 'flota' | 'calles' | 'intersecciones' | 'paradas'
    linea: null,
    calle: null,
    interseccion: null,
    items: []
  },

  soundEnabled: true,
  isAppPaused: false,
  editingFavId: null,
  armedAlerts: new Set(),
  triggeredAlerts: new Set(),
  favorites: [],
  nearbyStops: []
};

const el = {
  appShell: document.getElementById('app-shell'),
  dock: document.getElementById('transit-dock'),
  dockDragHandle: document.getElementById('dock-drag-handle'),
  btnDockPeek: document.getElementById('btn-dock-peek'),
  btnDockSize: document.getElementById('btn-dock-size'),
  dockSizeLabel: document.getElementById('dock-size-label'),
  btnDesktopCollapse: document.getElementById('btn-desktop-collapse'),
  btnDesktopReopen: document.getElementById('btn-desktop-reopen'),
  tabs: document.querySelectorAll('.dock-tab'),
  panels: document.querySelectorAll('.dock-panel'),

  btnBrandHome: document.getElementById('btn-brand-home'),
  globalSearch: document.getElementById('global-search-input'),
  btnSearchClear: document.getElementById('btn-search-clear'),
  searchDropdown: document.getElementById('global-search-dropdown'),
  btnLiveMode: document.getElementById('btn-live-mode'),
  signalLabel: document.getElementById('signal-label'),
  btnSoundToggle: document.getElementById('btn-sound-toggle'),
  iconSoundOn: document.getElementById('icon-sound-on'),
  iconSoundOff: document.getElementById('icon-sound-off'),
  btnThemeToggle: document.getElementById('btn-theme-toggle'),
  metaThemeColor: document.getElementById('meta-theme-color'),

  stopHero: document.getElementById('stop-hero'),
  stopCodeBadge: document.getElementById('stop-code-badge'),
  stopPilotTag: document.getElementById('stop-pilot-tag'),
  stopTitle: document.getElementById('stop-title'),
  stopCoordsLabel: document.getElementById('stop-coords-label'),
  lastSyncLabel: document.getElementById('last-sync-label'),
  btnToggleFav: document.getElementById('btn-toggle-fav'),
  btnShareStop: document.getElementById('btn-share-stop'),
  btnShowRoutes: document.getElementById('btn-show-routes'),
  btnToggleHorarios: document.getElementById('btn-toggle-horarios'),
  btnFitFleet: document.getElementById('btn-fit-fleet'),
  lineFilterStrip: document.getElementById('line-filter-strip'),
  horariosPanel: document.getElementById('horarios-panel'),
  arribosList: document.getElementById('arribos-list'),

  lineasBreadcrumb: document.getElementById('lineas-breadcrumb'),
  lineasFilterInput: document.getElementById('lineas-filter-input'),
  btnLineasFilterClear: document.getElementById('btn-lineas-filter-clear'),
  lineasContent: document.getElementById('lineas-content'),

  btnLocateMe: document.getElementById('btn-locate-me'),
  btnSearchMapCenter: document.getElementById('btn-search-map-center'),
  hubsChips: document.getElementById('hubs-chips'),
  cercanasList: document.getElementById('cercanas-list'),

  favoritasList: document.getElementById('favoritas-list'),
  favCountPill: document.getElementById('fav-count-pill'),
  tabFavDot: document.getElementById('tab-fav-dot'),

  busInspector: document.getElementById('bus-inspector'),
  inspLineBadge: document.getElementById('insp-line-badge'),
  inspBandera: document.getElementById('insp-bandera'),
  inspCochePill: document.getElementById('insp-coche-pill'),
  inspDesvioPill: document.getElementById('insp-desvio-pill'),
  inspTurnoPill: document.getElementById('insp-turno-pill'),
  inspServicePill: document.getElementById('insp-service-pill'),
  inspAccessBadge: document.getElementById('insp-access-badge'),
  inspServiceRoute: document.getElementById('insp-service-route'),
  inspTelemetryStrip: document.getElementById('insp-telemetry-strip'),
  inspChofer: document.getElementById('insp-chofer'),
  inspLegajo: document.getElementById('insp-legajo'),
  inspEta: document.getElementById('insp-eta'),
  inspDist: document.getElementById('insp-dist'),
  inspBlocks: document.getElementById('insp-blocks'),
  inspNextLapCell: document.getElementById('insp-nextlap-cell'),
  inspNextLap: document.getElementById('insp-nextlap'),
  inspGps: document.getElementById('insp-gps'),
  btnCloseInspector: document.getElementById('btn-close-inspector'),
  btnInspBoard: document.getElementById('btn-insp-board'),
  btnInspLed: document.getElementById('btn-insp-led'),
  btnInspFavCar: document.getElementById('btn-insp-fav-car'),
  btnInspProfile: document.getElementById('btn-insp-profile'),
  btnInspCarAlert: document.getElementById('btn-insp-car-alert'),
  btnInspTrack: document.getElementById('btn-insp-track'),
  btnInspCenter: document.getElementById('btn-insp-center'),
  btnInspRoute: document.getElementById('btn-insp-route'),

  driverLedOverlay: document.getElementById('driver-led-overlay'),
  ledLinePill: document.getElementById('led-line-pill'),
  ledCochePill: document.getElementById('led-coche-pill'),
  ledSrvPill: document.getElementById('led-srv-pill'),
  ledClock: document.getElementById('led-clock'),
  ledDesvioValue: document.getElementById('led-desvio-value'),
  ledBanderaDot: document.getElementById('led-bandera-dot'),
  ledBanderaName: document.getElementById('led-bandera-name'),
  ledNextStopBox: document.getElementById('led-next-stop-box'),
  ledNextStop: document.getElementById('led-next-stop'),
  ledNextDist: document.getElementById('led-next-dist'),
  ledSpeed: document.getElementById('led-speed'),
  ledGpsTag: document.getElementById('led-gps-tag'),
  ledSched: document.getElementById('led-sched'),
  ledShiftSpan: document.getElementById('led-shift-span'),
  btnLedMap: document.getElementById('btn-led-map'),
  btnLedAlight: document.getElementById('btn-led-alight'),
  ledStopsPanel: document.getElementById('led-stops-panel'),
  ledStopsTitle: document.getElementById('led-stops-title'),
  ledStopsSub: document.getElementById('led-stops-sub'),
  ledStopsList: document.getElementById('led-stops-list'),
  btnLedStopsClose: document.getElementById('btn-led-stops-close'),

  turnoLapsModal: document.getElementById('turno-laps-modal'),
  turnoLapsTitle: document.getElementById('turno-laps-title'),
  turnoLapsSub: document.getElementById('turno-laps-sub'),
  turnoLapsBody: document.getElementById('turno-laps-body'),
  btnTurnoLapsClose: document.getElementById('btn-turno-laps-close'),

  btnOppositeStop: document.getElementById('btn-opposite-stop'),
  bunchingBanner: document.getElementById('bunching-banner'),

  btnAllBuses: document.getElementById('btn-all-buses'),
  allBusesCount: document.getElementById('all-buses-count'),
  btnAllBusesList: document.getElementById('btn-all-buses-list'),
  btnMapLocate: document.getElementById('btn-map-locate'),
  btnMapCenterStop: document.getElementById('btn-map-center-stop'),
  btnMapScanArea: document.getElementById('btn-map-scan-area'),
  btnZoomIn: document.getElementById('btn-zoom-in'),
  btnZoomOut: document.getElementById('btn-zoom-out'),

  btnEventsTimeline: document.getElementById('btn-events-timeline'),
  eventsModal: document.getElementById('events-modal'),
  eventsModalSub: document.getElementById('events-modal-sub'),
  btnEventsRefresh: document.getElementById('btn-events-refresh'),
  btnCloseEventsModal: document.getElementById('btn-close-events-modal'),
  btnEventsPrevDay: document.getElementById('btn-events-prev-day'),
  btnEventsNextDay: document.getElementById('btn-events-next-day'),
  btnEventsTodayReset: document.getElementById('btn-events-today-reset'),
  eventsDayMain: document.getElementById('events-day-main'),
  eventsDaySub: document.getElementById('events-day-sub'),
  eventsFilterInput: document.getElementById('events-filter-input'),
  eventsTypeFilters: document.getElementById('events-type-filters'),
  btnEventsJumpNow: document.getElementById('btn-events-jump-now'),
  eventsTimelineBody: document.getElementById('events-timeline-body'),

  allFleetRoster: document.getElementById('all-fleet-roster'),
  allFleetRosterSub: document.getElementById('all-fleet-roster-sub'),
  fleetBridgeBar: document.getElementById('fleet-bridge-bar'),
  fleetRosterQuickFilters: document.getElementById('fleet-roster-quick-filters'),
  btnCloseAllFleetRoster: document.getElementById('btn-close-all-fleet-roster'),
  btnRosterTabCoches: document.getElementById('btn-roster-tab-coches'),
  btnRosterTabChoferes: document.getElementById('btn-roster-tab-choferes'),
  allFleetRosterFilter: document.getElementById('all-fleet-roster-filter'),
  allFleetRosterBody: document.getElementById('all-fleet-roster-body'),

  themeModal: document.getElementById('theme-modal'),
  btnThemeClose: document.getElementById('btn-theme-close'),
  themeSwatches: document.getElementById('theme-swatches'),
  themeCustomColor: document.getElementById('theme-custom-color'),
  themeCustomHex: document.getElementById('theme-custom-hex'),

  aliasModal: document.getElementById('alias-modal'),
  aliasModalForm: document.getElementById('alias-modal-form'),
  aliasModalSub: document.getElementById('alias-modal-sub'),
  aliasModalInput: document.getElementById('alias-modal-input'),
  btnAliasClose: document.getElementById('btn-alias-close'),
  btnAliasCancel: document.getElementById('btn-alias-cancel'),

  btnChangelog: document.getElementById('btn-changelog'),
  changelogModal: document.getElementById('changelog-modal'),
  btnChangelogClose: document.getElementById('btn-changelog-close'),
  changelogList: document.getElementById('changelog-list'),
  changelogPwaBar: document.getElementById('changelog-pwa-bar'),
  btnPwaInstall: document.getElementById('btn-pwa-install'),

  srAnnouncer: document.getElementById('sr-announcer'),
  srAlert: document.getElementById('sr-alert'),
  toastContainer: document.getElementById('toast-container')
};

const CHANGELOG_ENTRIES = [
  {
    version: 'v4.1.1',
    date: '03/12/2026 · 08:30 hs',
    items: [
      '<strong>Servicio real en vivo y en los 14 días corregido de raíz (adiós al arrastre del servicio de ayer):</strong> se corrigió el bug en Cloudflare Durable Objects (<code>fleet_drivers</code>), caché local y motor de patrones que podía arrastrar el servicio del día anterior (p. ej. <em>Srv 1</em> de ayer en vez de <em>Srv 2</em> actual). Ahora la Ficha 14d y el Predictor resuelven siempre el servicio real contra el modelo horario local (con prioridad en vivo 1-a-1) tanto para hoy como para todo el historial de 14 días.',
      '<strong>Horario Últ. GPS y banner en vivo corregidos:</strong> se arregló el parseo de horas de un dígito por la mañana (ahora muestra <code>Últ. GPS 07:28</code> en lugar de <code>28:44</code>) y el banner verde <em>En línea ahora</em> muestra servicio, turno, interno, bandera y desvío reales.',
      '<strong>Calendario 14d sin falsos francos y detección precisa de patrones:</strong> los días previos sin archivo continuo (p. ej. registros aislados de unidades estacionadas) ya no pintan falsos francos en naranja, y el rótulo <em>Servicio fijo</em> ahora exige ≥4 días reales (≥78%) en lugar de asumir servicio fijo con solo 2 días.',
      '<strong>Relevos y cobertura de francos con lógica bayesiana real:</strong> cuando el titular habitual tiene alta probabilidad de franco, el predictor cede el puesto al comodín/reemplazo disponible y avisa el motivo, procesando además relevos escalonados en servicios de 3 turnos.'
    ]
  },
  {
    version: 'v4.1.0',
    date: '03/12/2026 · 02:15 hs',
    items: [
      '<strong>Nuevo módulo «Predicción y patrones» (motor inteligente a 14 días):</strong> analiza el historial de los últimos 14 días para predecir con porcentaje calibrado el <strong>plan de trabajo del resto de hoy</strong> (quién releva al chofer actual y con qué coche) y el <strong>plan completo de mañana</strong> (inicios + relevos + internos), respetando el <strong>turno fijo</strong> de cada chofer (Mañana / Tarde) y la rotación de servicios.',
      '<strong>Predicción de francos + calendario visual 14d:</strong> detecta rachas consecutivas trabajadas, ciclos rotativos (5–8 días), francos semanales fijos, feriados/domingos y ausencias en turno del día, alertando cuando el titular habitual tiene alta probabilidad de franco para sugerir cobertura.',
      '<strong>Reconocimiento automático de choferes y coches comodines:</strong> identifica choferes que rotan entre varias líneas (o cubren francos) y coches comodines sin pareja titular fija de 2 choferes, integrado también en <strong>Módulo vehículos</strong>, <strong>Módulo personas</strong> y la nueva <strong>Ficha histórica (14 días)</strong>.',
      '<strong>Historial ampliado a 14 días sin exceder cuota de Cloudflare:</strong> retención escalonada en Durable Objects (14 días de coches, choferes y turnos diarios + 3 días de viajes detallados) con archivo histórico inmutable en memoria RAM y caché selectiva.',
      '<strong>Limpieza de módulos:</strong> se eliminó la sección «Cruces de puntos de paso» del menú y de la app.'
    ]
  },
  {
    version: 'v4.0.3',
    date: '02/12/2026 · 08:25 hs',
    items: [
      '<strong>Eventos globales a pantalla completa:</strong> dejó de ser una ventana emergente y ahora es un módulo operativo completo igual que <strong>Estado actual</strong>, <strong>Cruces de puntos de paso</strong>, <strong>Vehículos</strong> y <strong>Personas</strong> — con cabecera carmesí, subtítulo en vivo, botón de recarga directa, navegación sincronizada en el menú lateral y transición en 1 toque a las 5 pestañas inferiores.',
      '<strong>Pulido de la barra inferior en módulos operativos:</strong> se eliminó el sombreado residual en la pestaña previa cuando abrís cualquier módulo a pantalla completa.'
    ]
  },
  {
    version: 'v4.0.2',
    date: '02/12/2026 · 07:55 hs',
    items: [
      '<strong>Selectores desplegables nativos de Android corregidos:</strong> se eliminó la herencia de la pantalla de inicio (<code>@drawable/splash</code>) en el tema de Android que hacía aparecer filas gigantes con el logo rojo de Direct detrás de cada opción en <strong>Cruces de puntos de paso</strong>, <strong>Estado actual</strong>, <strong>Vehículos</strong> y <strong>Personas</strong>.',
      '<strong>Módulos operativos encuadrados sobre el menú inferior fijo:</strong> los módulos del menú izquierdo ahora terminan limpios justo arriba de la barra fija de 5 pestañas (permitiendo cambiar directo a <strong>Mapa</strong>, <strong>Radar</strong>, <strong>Líneas</strong>, <strong>Cercanas</strong> o <strong>Favoritas</strong> en 1 toque), sin botón rojo solapado sobre <strong>Favoritas</strong> ni subtítulos recortados.',
      '<strong>Pulido visual general (Claro y AMOLED):</strong> buscador superior a ancho completo sin borde rojo atravesando la lupa, nombres de calles formateados en resultados del catálogo, pestañas de <strong>Ajustes</strong> (<em>Apariencia / Alertas / Sistema</em>) en una sola fila y apertura limpia desde arriba en <strong>Cruces</strong> y <strong>Sábana Horaria</strong>.'
    ]
  },
  {
    version: 'v4.0.1',
    date: '02/12/2026 · 04:55 hs',
    items: [
      '<strong>Menú inferior fijo y cómodo (adiós al panel deslizable):</strong> se eliminó la barra de despliegue/compresión del menú inferior y se fijó una barra de navegación permanente con 5 accesos directos (<strong>Mapa</strong>, <strong>Radar</strong>, <strong>Líneas</strong>, <strong>Cercanas</strong> y <strong>Favoritas</strong>), cuidando que toda la información entre limpia y sin desbordes ni botones solapados.',
      '<strong>Barra superior ultra limpia y menú lateral izquierdo más completo:</strong> la cabecera roja ahora muestra solo el menú (<code>☰</code>), el título, el buscador y <strong>Estado actual</strong>; todos los controles rápidos (<strong>Seguimiento GPS EN VIVO / ULT. GPS</strong>, <strong>Flota en calle en el mapa</strong>, <strong>Alertas sonoras</strong>, <strong>Mapa nocturno</strong>, <strong>Ajustes</strong> y <strong>Acerca de Direct</strong>) se centralizaron en el menú deslizable izquierdo.',
      '<strong>Correcciones visuales y de datos:</strong> se arreglaron los nombres de paradas en blanco en <strong>Cruces de puntos de paso</strong>, el recorte de títulos y botones en pantallas compactas, el ícono invisible de alertas en la cabecera, los filtros recortados en <strong>Líneas</strong> y el contraste del encabezado del menú lateral.'
    ]
  },
  {
    version: 'v4.0.0',
    date: '02/12/2026 · 01:00 hs',
    items: [
      '<strong>Nueva identidad — Direct:</strong> nuevo nombre simple (<strong>Direct</strong>), nuevo ícono geométrico en carmesí y blanco para Android y web, nueva pantalla de bienvenida y rediseño integral inspirado en <strong>Smart Move Pro</strong> con barra superior roja, menú lateral deslizable con arte geométrico y botón flotante circular de <strong>Mapa</strong>.',
      '<strong>Nuevo módulo «Estado actual»:</strong> tablero operativo en vivo de toda la flota circulando en las 26 líneas con indicadores instantáneos (en línea, en horario, atrasados, adelantados, adaptados y última vuelta), filtros rápidos y salto directo al mapa.',
      '<strong>Nuevo módulo «Cruces de puntos de paso»:</strong> elegí cualquier línea, bandera y parada o cabecera (incluyendo <em>Salida cabecera</em>, <em>Centro</em> y <em>Llegada cabecera</em>) para consultar la tabla cronológica completa de horarios programados, paso real/estimado en vivo, desvío, servicio, turno, coche y chofer (hoy, historial y próximos 7 días).',
      '<strong>Nuevos «Módulo vehículos» y «Módulo personas» + acceso directo a «Sábana Horaria»:</strong> directorios globales de todos los internos (<code>#coche</code>) y todos los choferes de las 26 líneas (en vivo + historial de 3 días) con ficha histórica, seguimiento en Favoritos y salto directo al mapa.'
    ]
  },
  {
    version: 'v3.3.4',
    date: '01/12/2026 · 13:30 hs',
    items: [
      '<strong>Unificación de Eventos y Servicios (nunca más desaparecen turnos ya registrados):</strong> si el servidor entra en modo respaldo por cuota o reinicio, <strong>Servicios</strong> y <strong>Flota</strong> ahora fusionan automáticamente los coches en vivo con el historial local guardado en el teléfono (y autorreparan cualquier caché previa incompleta), asegurando que todos los choferes de la mañana y la tarde figuren igual tanto en <strong>Eventos</strong> como en <strong>Servicios</strong>.',
      '<strong>Adiós al falso cartel "Sin conexión · Caché local" teniendo internet:</strong> cuando tenés Wi-Fi o datos móviles pero el servidor está usando respaldo temporal, tanto <strong>Eventos</strong> como <strong>Servicios</strong> muestran <code>En vivo + respaldo local</code> (reservando <code>Sin conexión</code> únicamente para cuando realmente no hay internet).',
      '<strong>Servidor endurecido ante caídas de base de datos:</strong> las rutas del Worker ahora detectan respuestas con error del Durable Object antes de cachearlas y sirven primero la caché de respaldo del borde en lugar de respuestas vacías.'
    ]
  },
  {
    version: 'v3.3.3',
    date: '01/12/2026 · 12:30 hs',
    items: [
      '<strong>Solución definitiva al límite de Cloudflare Durable Objects (~90% menos consumo SQLite):</strong> se eliminaron 9 índices secundarios redundantes que duplicaban/triplicaban cada escritura, se resolvió el ping-pong entre barridos pasivos y reportes de servicios, y se pasó a arquitectura <strong>RAM-first</strong> (las posiciones en vivo cada 10s se sirven desde memoria mientras SQLite guarda instantáneamente cada chofer/servicio/turno nuevo y hace checkpoints pasivos cada 35–60 min).',
      '<strong>Registro garantizado de qué servicio hizo cada chofer:</strong> <code>trip_assignments</code> escribe exactamente 1 vez por viaje (sin reescrituras cada 15 min) y se añadió telemetría en tiempo real en <code>/api/health?stats=1</code> para monitorear escrituras y lecturas diarias.',
      '<strong>Optimización en segundo plano de Android (Favoritos en vivo):</strong> las búsquedas de respaldo offline (<code>/api/flota-buscar</code>) pasaron de reintentarse cada 10–30s a cada 3 minutos y en madrugada (01:30–04:20) el sondeo reduce frecuencia automáticamente.'
    ]
  },
  {
    version: 'v3.3.2',
    date: '01/12/2026 · 11:20 hs',
    items: [
      '<strong>Máximo 2 turnos por servicio en todas las líneas (urbanas, interurbanas e interprovinciales):</strong> se eliminaron todos los falsos servicios de 3 turnos (incluidos <strong>904B</strong>, <strong>109C</strong>, <strong>103C</strong>, <strong>104B</strong> y días hábiles), asegurando turnos prolijos cercanos a las 8 horas (o algo menos) sin fragmentar recorridos en turnos fantasma de 1–2 horas.',
      '<strong>Cero cortados en Vacaciones en toda la app:</strong> se blindó también la telemetría de fin de servicio e insignias en vivo (<code>classifyBusEndingBadge</code> y <code>evaluateServiceCompletionStatus</code>) para que nunca marquen <em>Corta al llegar</em> ni <em>En corte</em> durante <strong>Vacaciones</strong>, fines de semana ni líneas <strong>904</strong>.'
    ]
  },
  {
    version: 'v3.3.1',
    date: '01/12/2026 · 10:35 hs',
    items: [
      '<strong>Modal "Vueltas y cabeceras" reparado y compactado:</strong> se corrigió el aplastamiento visual que ocultaba las horas y la segunda media vuelta; ahora cada vuelta muestra de forma clara y compacta las <strong>dos medias vueltas completas</strong> con salida y llegada de cada cabecera, esperas y duración total, sin textos redundantes ni desborde inferior.',
      '<strong>Horarios de llegada a cabecera también en "Horarios" de línea (Grilla y Paradas):</strong> al final de cada bandera en Grilla, Paradas e imágenes PNG/JPG ahora figura siempre la fila/tarjeta de <strong>Llegada a cabecera</strong> con el horario exacto de arribo de cada vuelta.',
      '<strong>Banderas en el Radar y nombres prolijos en toda la app:</strong> se corrigió el refresco en vivo del Radar que sobrescribía las banderas en MAYÚSCULAS y se pulieron abreviaturas y tildes de Corrientes Capital en eventos, selectores y notificaciones (manteniendo intactos los nombres de choferes).'
    ]
  },
  {
    version: 'v3.3.0',
    date: '01/12/2026 · 08:30 hs',
    items: [
      '<strong>Nueva tipografía sobria en toda la app:</strong> se reemplazó por completo la fuente tipo consola/máquina en todas las pantallas (incluido el <strong>Modo LED de Chofer</strong> y las imágenes exportadas) por la fuente sans-serif <strong>Inter</strong> con números tabulares.',
      '<strong>Modo Chofer blindado (adiós al +60:00 pegado) y LED renovado:</strong> se corrigió el salto de tramo en la notificación Android que podía dejar el desvío trabado en <code>+60:00</code>. En el tablero LED se quitó la leyenda redundante debajo del desvío y los botones sobrantes (<code>Paradas</code> y <code>Horizontal</code>), y al tocar la próxima parada ahora se muestra la <strong>vuelta completa</strong> hasta la última parada de la siguiente bandera.',
      '<strong>Horarios de llegada a cabecera y nueva sección "Vueltas y cabeceras":</strong> en los horarios por parada de puntas de línea ahora se muestra también el horario exacto de <strong>llegada</strong> (<code>Lleg.</code>), y cada turno incluye el botón <strong>Vueltas</strong> para ver salidas y llegadas de cada cabecera, duración de cada media vuelta, esperas y duración total de cada vuelta completa (ej. <em>1 hora 40 minutos</em>).',
      '<strong>Nombres prolijos de calles, paradas y banderas:</strong> reforma integral en toda la app y notificaciones (ej. <em>Tucumán y Carlos Pellegrini</em>, <em>B° Nuevo - Puerto</em>), manteniendo intactos los nombres de los choferes en mayúsculas sin comas.',
      '<strong>Ajuste de precisión horaria:</strong> nuevo selector en Ajustes para elegir entre horarios programados redondeados (<code>HH:MM</code>) o exactos con segundos originales (<code>HH:MM:SS</code>).'
    ]
  },
  {
    version: 'v3.2.8',
    date: '01/12/2026 · 05:55 hs',
    items: [
      '<strong>Bandera real corregida en Favoritas y en notificaciones en tiempo real de favoritos:</strong> tanto la pestaña <strong>Favoritas</strong> como el servicio nativo Android ahora deducen la bandera real combinando el trazado físico de la calle, la estela de últimas posiciones GPS y el tramo programado activo (igual que el Inspector del mapa), sin dejarse engañar por la bandera cruda atrasada de SmartMovePro.',
      '<strong>Soporte nativo de Vacaciones en Android:</strong> el buscador offline de horarios en 2° plano ahora reconoce el diagrama <code>vacaciones</code> desde el 01/12 y se actualizó el botón de ficha histórica del Inspector a <code>3d</code>.'
    ]
  },
  {
    version: 'v3.2.7',
    date: '01/12/2026 · 05:30 hs',
    items: [
      '<strong>Modo A Bordo (Chofer y Pasajero) — sentido de bandera blindado:</strong> se eliminó el salto brusco a la bandera contraria ante un pico GPS o desvío en medio del recorrido. Ahora verifica rumbo real de desplazamiento, precisión GPS, espera el giro real en punta de línea y autocorrige automáticamente si se subió en contramano tras 3 tramos móviles confirmados.',
      '<strong>Alertas por voz anticipadas en Modo Pasajero:</strong> ahora avisan con mayor anticipación según la velocidad del colectivo (<code>240–340 m</code> antes de la parada, con resguardo en cuadras cortas) y menor demora tras el timbre, para dar tiempo cómodo antes de bajar.'
    ]
  },
  {
    version: 'v3.2.6',
    date: '01/12/2026 · 05:05 hs',
    items: [
      '<strong>Horarios programados de Vacaciones corregidos en todas las líneas:</strong> se corrigió el motor de detección en vivo (<code>resolveLiveHorariosForDay</code>) que no incluía <code>vacaciones</code> entre los diagramas candidatos y reemplazaba las 25 líneas por un horario parcial o volvía al hábil con cortados. Ahora todas las líneas toman la grilla completa 24 h de <strong>Vacaciones</strong> sin cortados, manteniendo intacto el diagrama <strong>Lun–Vie</strong> habitual.',
      '<strong>Pestañas y caché de horarios corregidas:</strong> barra de 4 pestañas (<code>Lun–Vie</code>, <code>Vacaciones</code>, <code>Sábado</code>, <code>Domingo</code>) en una sola fila sin desbordes, renovación limpia de caché local/OTA y protección anti-feriados para el escáner de Vacaciones.',
      '<strong>Consistencia de historial de 3 días:</strong> se unificaron todas las etiquetas y valores de respaldo de fichas e historial a 3 días (<code>Ficha 3d</code> / <code>3 días</code>).'
    ]
  },
  {
    version: 'v3.2.5',
    date: '30/11/2026 · 12:30 hs',
    items: [
      '<strong>Nuevo horario «Vacaciones» en todas las líneas:</strong> desde el martes 1/12, de lunes a viernes rige el diagrama de Vacaciones (pestaña propia en Horarios y Recorridos). Hoy lunes sigue el horario hábil típico.'
    ]
  },
  {
    version: 'v3.2.4',
    date: '30/11/2026 · 12:10 hs',
    items: [
      '<strong>Horarios de días hábiles corregidos:</strong> se restauró el diagrama normal de Lun–Vie y el escáner ya no lo reemplaza cuando un día futuro tiene un horario especial (asueto, paro, etc.), que sigue detectándose en vivo.',
      '<strong>Historial de flota reducido a 3 días</strong> (coches, choferes, servicios y eventos pasados) para bajar el consumo de Durable Objects en Cloudflare.'
    ]
  },
  {
    version: 'v3.2.3',
    date: '29/11/2026 · 07:35 hs',
    items: [
      '<strong>Modo Pasajero y Modo Chofer 100% compatibles con coches programados, sin GPS y celular offline (sin datos):</strong> ahora podés tocar <strong>Subir</strong> desde cualquier coche programado, sin señal GPS o directamente desde <strong>Líneas → Servicios</strong> usando los horarios, turnos, servicios y trazados guardados en caché local del teléfono.',
      '<strong>Cálculo de desvío horario y distancias estrictamente por el trazado de las banderas (nunca en línea recta):</strong> proyección progresiva sobre la polilínea real de cada bandera tanto en el mapa como en el servicio nativo Android en 2° plano, evitando saltos en calles paralelas o cruces.',
      '<strong>Modo LED mejorado con nombre real de parada (sin códigos) y lista grande de próximas paradas:</strong> se muestra el nombre limpio de la próxima parada y un botón <strong>📋 Paradas</strong> (o tocando la tarjeta) que abre en texto grande el listado completo del resto de paradas siguientes con distancia por trazado y horario programado.'
    ]
  },
  {
    version: 'v3.2.2',
    date: '29/11/2026 · 06:50 hs',
    items: [
      '<strong>Pestaña Favoritos con detección automática «En línea ahora»:</strong> detecta en vivo cuándo cualquiera de tus coches o choferes favoritos está circulando en cualquiera de las 26 líneas, mostrándolo arriba con insignia verde <strong>● En línea</strong>, línea, bandera, desvío y botón directo <strong>Mapa</strong>.',
      '<strong>Nuevo Modo LED en Modo Chofer (vertical u horizontal, sin mapa):</strong> al subir como chofer aparece el botón <strong>💡 LED</strong> para abrir un tablero de alto contraste con texto gigante estilo GPS del colectivo (desvío horario en vivo segundo a segundo, bandera, próxima parada, velocidad GPS y horario programado) y botón para girar entre <strong>Vertical / Horizontal</strong>.',
      '<strong>Mapa en Modo Chofer 100% estable (sin vibración gelatinosa ni interferencia del GPS del coche):</strong> al estar en Modo Chofer se ignora por completo el GPS del colectivo y se aplica seguimiento anti-vibración con zona muerta sobre el GPS del celular.',
      '<strong>Selector de modo Pasajero / Chofer corregido visualmente:</strong> botones apilados limpios de altura automática sin recortes ni superposiciones.'
    ]
  },
  {
    version: 'v3.2.1',
    date: '29/11/2026 · 06:15 hs',
    items: [
      '<strong>Selector de modo al tocar «Subir» (Pasajero vs. Chofer):</strong> ahora al apretar <strong>Subir</strong> se abre un cuadro para elegir entre <strong>🚌 Subir como pasajero</strong> o <strong>🎛️ Subir como chofer</strong>.',
      '<strong>Modo Pasajero ilimitado entre banderas y vueltas:</strong> al llegar al final de una bandera ya no se detiene el modo a bordo; pasa automáticamente a la bandera siguiente conectada y continúa anunciando paradas vuelta tras vuelta hasta que toques <strong>Bajar</strong>.',
      '<strong>Nuevo Modo «Subir como chofer» con GPS del celular y desvío horario en tiempo real:</strong> el colectivo seleccionado deja de guiarse por el GPS satelital de la unidad (~1 min) y pasa a usar el <strong>GPS en vivo del celular</strong> segundo a segundo, calculando un <strong>desvío horario exacto en tiempo real</strong> contra el horario programado oficial (incluso en 2° plano en Android). Internamente la app sigue conservando los datos GPS reales del colectivo sin alterar la telemetría y los restaura automáticamente al tocar <strong>Bajar</strong>.'
    ]
  },
  {
    version: 'v3.2.0',
    date: '29/11/2026 · 05:10 hs',
    items: [
      '<strong>Notificaciones en tiempo real de Android para Choferes y Coches Favoritos (invencibles en 2° plano):</strong> al agregar un chofer o coche a <strong>Favoritos</strong> (o en cualquier momento desde Favoritos y Ficha 7d con el botón <strong>🔔 En vivo</strong>), ahora podés activar una notificación persistente estilo Uber en tiempo real que muestra <strong>línea, chofer, coche, servicio y turno, número de vuelta, bandera actual, desvío horario y ubicación actual</strong> sin textos redundantes ni desbordes, con accesos directos <strong>Mapa</strong> y <strong>Detener</strong>.',
      '<strong>3 opciones de ubicación en Ajustes → Alertas:</strong> elegí si la notificación muestra la <strong>última parada vista</strong>, el <strong>nombre de la calle</strong> según el último GPS o <strong>calle e intersección</strong> según el último GPS (solo el dato puro, ej. «Sta. Fe» o «Av. Pedro Ferré y Brasil»).',
      '<strong>3 modos de avance de la barra del bus en Ajustes → Alertas:</strong> elegí si la barra del colectivo avanza en función de <strong>cada media vuelta</strong>, <strong>vuelta entera</strong> o <strong>turno entero</strong>.'
    ]
  },
  {
    version: 'v3.1.9',
    date: '28/11/2026 · 04:45 hs',
    items: [
      '<strong>Historial completo de 7 días restaurado y enriquecido en todas las líneas:</strong> corregido el bug de arranque que dejaba el paquete de 7 días sin hidratar en memoria (mostrando «Aún no hay observaciones históricas» al abrir Ficha 7d o Favoritos). Ahora se carga automáticamente desde caché local / servidor al instante y muestra el historial completo de <strong>choferes, coches, servicios, turnos (con horarios y salidas) y última posición GPS</strong> con botón <strong>Ver en mapa</strong> global y por cada día.'
    ]
  },
  {
    version: 'v3.1.8',
    date: '28/11/2026 · 04:25 hs',
    items: [
      '<strong>Unión de banderas en el sentido correcto en todas las 26 líneas:</strong> se restauró el final exacto de cada bandera en su <strong>punta de línea original</strong> (65/65 ramales intactos, ej. Plaza Barrio Pirayuí en 106A/B), y ahora es siempre el <strong>inicio de la bandera siguiente</strong> (por ejemplo, el trazado azul) el que completa el hueco desde ese extremo a 0 m.'
    ]
  },
  {
    version: 'v3.1.7',
    date: '28/11/2026 · 03:55 hs',
    items: [
      '<strong>Trazados de banderas conectados sin huecos en todas las 26 líneas:</strong> se unieron los extremos de las polilíneas de ida y vuelta en todas las cabeceras/puntas de línea (0 m de separación en los 65 ramales), eliminando los saltos o desapariciones del colectivo al girar de una bandera a la otra tanto en el mapa como en la simulación en vivo y en el cálculo nativo de distancias.'
    ]
  },
  {
    version: 'v3.1.6',
    date: '28/11/2026 · 02:25 hs',
    items: [
      '<strong>Punta de línea exacta en el extremo final del trazado:</strong> al finalizar un servicio/turno, el pin ahora se ubica siempre en la <strong>punta real del trazado (último punto de la polilínea de la bandera)</strong> —por ejemplo, al final del trazado amarillo en 106A Pirayuí— en lugar de la última parada etiquetada que podía quedar cuadras o más de 1 km antes.'
    ]
  },
  {
    version: 'v3.1.5',
    date: '28/11/2026 · 01:45 hs',
    items: [
      '<strong>Última ubicación en punta de línea final al terminar servicio/turno (NO relevo):</strong> llegada la hora programada de finalización y pasados <strong>3 minutos sin novedad GPS</strong>, el colectivo se muestra siempre ubicado en la <strong>punta de línea exacta donde finaliza su turno</strong> (ej. Puerto en 904B/C, o la cabecera opuesta en turnos de vueltas y media), sin importar en qué parte del recorrido haya sido visto por última vez, tanto en Mapa/Inspector como en Flota, Coches, Choferes, Servicios y Buscador.'
    ]
  },
  {
    version: 'v3.1.4',
    date: '28/11/2026 · 01:25 hs',
    items: [
      '<strong>Simulación inteligente sin GPS en 2 etapas (3 min y 5 min):</strong> pasados <strong>3 minutos</strong> sin novedades GPS el colectivo continúa simulando con su <strong>último desvío horario visto</strong>; pasados los <strong>5 minutos</strong> sin actualizaciones GPS pasa a guiarse <strong>estrictamente por los horarios programados de las paradas</strong> circulando 100 % puntual (<code>00:00</code>), tanto en paradas como en Modo Libre, Flota y notificaciones en 2° plano.',
      '<strong>Corrección rápida, suave y precisa al volver el GPS:</strong> apenas llega un nuevo reporte satelital, la unidad se desliza suavemente por la traza (~0,7–1,4 s) hasta su última posición GPS real exacta, sin saltos bruscos ni demoras.'
    ]
  },
  {
    version: 'v3.1.3',
    date: '28/11/2026 · 00:50 hs',
    items: [
      '<strong>Horario programado real siempre correspondiente al colectivo actual (adiós horario heredado del coche anterior):</strong> al arribar una unidad y pasar la notificación al siguiente servicio de la línea, se limpia el horario vencido, se reinician las alertas para el nuevo coche y el nuevo buscador nativo offline (<code>NativeScheduleLookup</code>) consulta el diagrama oficial empaquetado (respetando el día de servicio 00:00–02:59 y el desvío real) para mostrar únicamente el horario programado real del coche actual.'
    ]
  },
  {
    version: 'v3.1.2',
    date: '28/11/2026 · 00:25 hs',
    items: [
      '<strong>Minutos y «Arribando» 100 % fieles a Cuando Llega / SOAP oficial (adiós parpadeo Arribando ↔ 1/2 min):</strong> ni el simulador EN VIVO ni las notificaciones push inventan ni sobreescriben los minutos oficiales recibidos por SOAP. Solo se muestra <strong>Arribando</strong> cuando Cuando Llega original también lo indica, reservando la estimación exclusivamente para unidades sin GPS guiadas por horario programado.'
    ]
  },
  {
    version: 'v3.1.1',
    date: '28/11/2026 · 00:15 hs',
    items: [
      '<strong>Orden fijo y estable por distancia (m/km) en las notificaciones push (cero saltos de posición):</strong> las notificaciones ahora se agrupan con <code>setGroup</code> + resumen de grupo en primer plano, timestamps fijos por posición (<code>setWhen</code> + <code>setSortKey</code>) e histéresis de <strong>120 m</strong> para que los colectivos más cercanos queden siempre arriba y los más lejanos abajo sin reordenarse ni saltar en cada actualización.'
    ]
  },
  {
    version: 'v3.1.0',
    date: '28/11/2026 · 00:05 hs',
    items: [
      '<strong>Eliminada la tarjeta flotante inferior:</strong> al seleccionar una línea individual en una parada ya no aparece la tarjeta flotante que tapaba la barra inferior; todo el seguimiento en vivo se concentra directamente en las <strong>notificaciones push en tiempo real de Android</strong>.',
      '<strong>Notificaciones push Android en tiempo real renovadas:</strong> barra única con <strong>gradiente del color real de cada línea</strong>, micro-hitos de avance, faro esmeralda al aproximarse y cápsula con luces delanteras avanzando suavemente cada <strong>1,5 s</strong> en modo <em>EN VIVO</em> con cuenta regresiva continua y <strong>orden automático por menor tiempo de arribo</strong>.',
      '<strong>Control total desde la barra de notificaciones (sin abrir la app):</strong> cada aviso en vivo ahora incluye botones directos para activar/desactivar <strong>Min a min</strong> y tocar <strong>Subir</strong> directamente desde cualquier campanita (cargando las paradas del ramal offline incluso con la app cerrada), además de una nueva tarjeta personalizada limpia para <strong>Modo A Bordo</strong>.'
    ]
  },
  {
    version: 'v3.0.1',
    date: '27/11/2026 · 23:45 hs',
    items: [
      '<strong>Barra de avance ultra suave basada en Simulación EN VIVO (sin saltos):</strong> el progreso ahora avanza de forma continua cada 2 s siguiendo la velocidad y extrapolación en vivo del recorrido (en lugar de esperar saltos del último GPS), con curva matemática continua y sincronización directa con <code>BusSimulator</code> cuando la app está abierta.',
      '<strong>Notificación expandida más limpia y sin recortes:</strong> se quitaron las etiquetas redundantes («Coche», «Chofer:», «A ») en la tarjeta interna para mostrar directo <code>#4150</code>, el nombre completo del chofer y la distancia (<code>2,5 km (25 c.)</code>) sin desbordes.',
      '<strong>Ajustes totalmente desplazables y barra superior más despejada:</strong> corregido el desplazamiento vertical en <em>Ajustes → Alertas</em> para acceder a todas las opciones (velocidad de voz, No molestar, prueba de timbre y voz), pestañas en una sola fila y eliminación del botón superior «Aa» (el <strong>Modo Simple</strong> ahora se controla únicamente desde <em>Ajustes y apariencia → Apariencia</em>).'
    ]
  },
  {
    version: 'v3.0.0',
    date: '27/11/2026 · 23:00 hs',
    items: [
      '<strong>Voz TTS inmortal en segundo plano (nunca más se duerme):</strong> el servicio nativo Android ahora mantiene un <code>WakeLock</code> dedicado durante cada timbre y locución, usa el canal de audio de <strong>navegación</strong> (con opción para hablar incluso en <em>No molestar / Vibración</em>), ejecuta un <strong>watchdog auto-reparador</strong> que detecta y reconecta el motor TTS si Android lo suspende tras varios minutos, y despierta el sondeo cada 30 s en modo Doze mediante <code>AlarmManager</code>.',
      '<strong>Selector nativo de timbre del teléfono + velocidad de voz:</strong> desde <em>Ajustes → Alertas</em> ahora podés elegir cualquier <strong>timbre de notificación de tu celular</strong> para DIRECT GPS, ajustar la velocidad de la voz (<em>Pausada · Natural · Ágil</em>) y probar timbre + voz en vivo.',
      '<strong>Integración nativa Android completa (Widget, Atajos, Compartir y Háptica):</strong> nuevo <strong>Widget en vivo para la pantalla de inicio</strong> con tu próximo arribo, <strong>atajos rápidos</strong> manteniendo presionado el ícono de la app (<em>Paradas cercanas, Favoritas y Líneas</em>), apertura directa de la parada al tocar cualquier notificación en vivo, envío nativo de grillas PNG/JPG directo a WhatsApp, vibración háptica Android nativa y telemetría de dispositivo/servicio en <em>Ajustes → Sistema</em>.'
    ]
  },
  {
    version: 'v2.9.1',
    date: '27/11/2026 · 21:45 hs',
    items: [
      '<strong>Distancia real sobre el trazado del recorrido en notificaciones en vivo:</strong> el servicio nativo ahora lee los recorridos oficiales empaquetados y calcula los metros/cuadras siguiendo las calles (incluyendo tramos en sentido contrario y giro en cabecera), corrigiendo el caso donde un colectivo a 26–30 min pasando por la parada de enfrente figuraba «a 320 m» con la barra casi llena.',
      '<strong>Notificación en vivo estilo Uber con UNA sola barra gráfica limpia:</strong> se eliminó la barra nativa duplicada y la barra de texto; ahora cada aviso en vivo muestra un único diseño estilo Uber con línea izquierda → derecha, cápsula del colectivo deslizándose en tiempo real y tarjeta interna con placa de línea, coche, chofer, distancia real y hora programada real.'
    ]
  },
  {
    version: 'v2.9.0',
    date: '27/11/2026 · 20:45 hs',
    items: [
      '<strong>Notificaciones en segundo plano inmortales y sin suspensión al minimizar:</strong> el servicio nativo ahora mantiene un <code>WakeLock</code> parcial mientras hay alertas o viaje activo, persiste campanitas y Modo A Bordo, evita suspender la app al minimizarla y se auto-restaura si el sistema intenta cerrarla.',
      '<strong>Nuevo Modo Simple (baja visión y adultos mayores):</strong> activalo con un toque desde el botón <strong>Aa</strong> superior o en <em>Ajustes → Apariencia</em>; ofrece letras grandes, alto contraste, botones amplios con etiquetas claras, botón directo de voz (TTS) y pantalla despejada.',
      '<strong>Solicitud automática de permisos pendientes al abrir la app:</strong> al iniciar, solicita los permisos del teléfono que aún no fueron concedidos (Notificaciones, Ubicación GPS, GPS en segundo plano y Batería sin restricciones) y te permite revisarlos en cualquier momento desde <em>Ajustes → Sistema</em>.',
      '<strong>Experiencia más inmersiva + correcciones:</strong> barras de estado y navegación de Android sincronizadas con cada tema de color, botón Atrás físico/gestual conectado a todos los modales, barra recta oculta también en el banner flotante de Modo A Bordo, persistencia de sonido y eliminación de la opción LED del radar de paradas.'
    ]
  },
  {
    version: 'v2.8.0',
    date: '27/11/2026 · 19:00 hs',
    items: [
      '<strong>Notificaciones push en tiempo real (se actualizan en el lugar sin duplicarse):</strong> cada aviso de arribo ahora actualiza su misma tarjeta en vivo cada 10 s con la <strong>barra recta estilo Uber</strong> avanzando de izquierda a derecha, minutos reales, chofer, coche y hora programada real (nunca se congela ni manda notificaciones repetidas).',
      '<strong>Barra recta exclusiva para arribos (Modo A Bordo limpio):</strong> la línea recta de avance en tiempo real queda reservada únicamente para los avisos de llegada; en <strong>Modo A Bordo</strong> la notificación muestra un resumen limpio de la próxima parada y paradas restantes.',
      '<strong>Campanitas persistentes + TTS activo al salir o cerrar la app:</strong> las campanitas activadas en las paradas ya no se desactivan al salir o cerrar la aplicación y el servicio nativo Android sigue monitoreando, sonando con el timbre del celular y leyendo por voz (<code>es-AR</code>) incluso con la app cerrada.',
      '<strong>Actualizador integrado dentro de la app:</strong> cada vez que salga una nueva versión de DIRECT GPS aparece un cuadro con las novedades y botón directo para descargar e instalar la actualización desde la misma app (o consultar manualmente en <em>Ajustes → Sistema</em>).'
    ]
  },
  {
    version: 'v2.7.0',
    date: '27/11/2026 · 17:50 hs',
    items: [
      '<strong>Notificación en barra de estado Android estilo Uber (con línea de progreso izquierda → derecha):</strong> al seleccionar una línea en concreto en una parada, se despliega una notificación nativa en la barra de estado con el avance del colectivo en línea recta, <strong>chofer, coche, minutos de arribo y hora programada real</strong> (nunca estimada), además de botones directos <strong>Subir / Bajar / Detener</strong>.',
      '<strong>Voz TTS natural en español rioplatense después del timbre del celular:</strong> los números de interno ahora se pronuncian en pares naturales (<code>2976</code> → <em>«veintinueve setenta y seis»</em>, <code>3035</code> → <em>«treinta treinta y cinco»</em>, <code>4100</code> → <em>«cuarenta y uno cero cero»</em>, <code>4122</code> → <em>«cuarenta y uno veintidós»</em>), y la voz habla limpiamente <strong>después</strong> del timbre nativo de notificación de tu celular.',
      '<strong>Avisos minuto a minuto + seguimiento en segundo plano (app minimizada / pantalla bloqueada):</strong> nueva opción <strong>Min a min</strong> (en Ajustes → Alertas y en la barra en vivo) que avisa con timbre y voz cada minuto que baja hasta el arribo, manteniendo la sesión activa mediante <em>Service Worker + MediaSession</em> aunque minimices la app o apagues la pantalla.',
      '<strong>Modo Subir y Bajar (accesible para personas no videntes):</strong> al tocar <strong>Subir</strong> (desde la barra, el inspector o la propia notificación Android), al llegar el colectivo se activa el modo viaje parada por parada: suena el timbre del celular y la voz anuncia <strong>«Arribando, (nombre limpio de la parada)»</strong> al acercarse a cada parada hasta tocar <strong>Bajar</strong>. También se quitó la lista de próximas paradas basada en desvío del inspector.'
    ]
  },
  {
    version: 'v2.6.1',
    date: '27/11/2026 · 16:00 hs',
    items: [
      '<strong>Exportador de Grilla como Imagen (PNG / JPG) totalmente personalizable:</strong> reemplazamos el PDF por un generador de imágenes en alta resolución listo para compartir por WhatsApp. Podés elegir <strong>Solo este sentido</strong> o <strong>Ida y Vuelta</strong>, aislar un <strong>Servicio</strong> puntual o todos, tildar exactamente qué <strong>paradas</strong> querés incluir (con atajos <em>Todas / Cabeceras y claves / Ninguna</em>), elegir estilo <strong>Oscuro o Claro</strong>, ver la vista previa en vivo y descargar o compartir directo en <strong>PNG o JPG</strong>.',
      '<strong>Centrado exacto sobre el área visible del mapa:</strong> al tocar un colectivo o apretar <strong>Centrar</strong>, el mapa ahora calcula en tiempo real la altura del inspector y el panel inferior para dejar el colectivo siempre visible y despejado arriba de la tarjeta (nunca tapado). También se liberó el botón de mapa nocturno en pantallas angostas.',
      '<strong>Detección inteligente de fin de servicio y turno (adiós coches fantasma en movimiento):</strong> al cruzar horario de fin de servicio/turno, desvío real, última posición GPS, distancia a la punta de línea y hora actual, las unidades que ya finalizaron dejan de figurar <strong>En línea</strong> al instante, nunca simulan seguir circulando en modo <strong>EN VIVO</strong> y muestran su ubicación detenida en la <strong>punta de línea donde finalizaron</strong> (conservando como activos a quienes vienen atrasados lejos de cabecera).',
      '<strong>Corrección de filtros rápidos en "En línea ahora" e interfaz más limpia:</strong> se corrigió el aplastamiento de los botones <em>Todos / Atrasados / Adelantados / ♿ Adaptados / Última vuelta</em> en celulares para que queden 100 % visibles y tocables, y se quitaron el planificador "¿Cómo llego?" y la estela GPS para mantener el mapa limpio y ágil.'
    ]
  },
  {
    version: 'v2.6.0',
    date: '27/11/2026 · 15:00 hs',
    items: [
      '<strong>Mapa Nocturno 100 % offline (sin API externa):</strong> nuevo botón de luna sobre el mapa y selector <strong>Claro / Nocturno / Auto</strong> en Ajustes que reutiliza los mismos mosaicos cacheados de OpenStreetMap mediante filtro oscuro nativo, garantizando cero errores de API y funcionamiento total sin conexión.',
      '<strong>Modo Viaje (alarma GPS de bajada) y Próximas paradas en vivo:</strong> al tocar cualquier colectivo activo podés desplegar sus próximas paradas con horario estimado por desvío real, ver su velocidad en <code>km/h</code>, estado físico (<em>En marcha / Detenido / En cabecera</em>) e insignia de <strong>Última vuelta / Corta al llegar</strong>, y activar una <strong>alarma de bajada a 300 m</strong> de tu parada.',
      '<strong>Alertas configurables (3 / 5 / 8 / 10 min), alerta por coche puntual y avisos por voz (<code>es-AR</code>):</strong> elegí con cuántos minutos avisar, activá la lectura en voz alta y marcá alertas sobre un coche específico desde el inspector.',
      '<strong>Favoritos de Coches y Choferes + Ficha histórica de 7 días cruzada:</strong> guardá tus coches y choferes favoritos junto a tus paradas, consultá su ficha completa de 7 días en todas las líneas (días, servicios, turnos y compañeros) y saltá con 1 toque a su posición en vivo.',
      '<strong>Monitor del Puente General Belgrano, Termómetro de puntualidad y Detector de "tren de colectivos":</strong> estado fluido/lento/congestionado del puente (904A/B/C y 902), % a horario global y por línea, filtros rápidos en <strong>En línea ahora</strong> y alertas cuando vienen coches pegados o con huecos grandes.',
      '<strong>Atajo ⇄ Mano de enfrente, Modo Tablero LED, Feriados de Argentina/Corrientes, Compartir servicios y Respaldo:</strong> cambiá de vereda con un toque, abrí la parada en pantalla gigante estilo cartel LED, anticipá feriados nacionales y locales de Corrientes, compartí servicios por WhatsApp, exportá/importá tu respaldo JSON y consultá el diagnóstico en vivo del servidor.',
      '<strong>Robustez técnica e íconos PWA nativos:</strong> fuente única de nombres de choferes (<code>docs/data/driver-overrides.json</code>), íconos PNG <code>192×192</code>, <code>512×512</code> y <code>maskable</code> para Android/iOS, suite permanente de pruebas automatizadas (<code>npm test</code>) y validación continua en GitHub Actions.'
    ]
  },
  {
    version: 'v2.5.7',
    date: '27/11/2026 · 13:15 hs',
    items: [
      '<strong>Historial completo de 7 días restaurado (sin perder el ahorro en Cloudflare):</strong> comprobado que la reducción del consumo en Durable Objects proviene del escáner de horarios en 2 ventanas diarias (<code>03:00–04:30</code> y <code>15:00–16:00</code>) y las guardas SQLite, se restauró la retención completa de <strong>7 días</strong> en Flota (coches, choferes, servicios y observaciones diarias), Eventos pasados y paquete offline.',
      '<strong>Corrección de desborde en la lista "En línea ahora" (Coches y Choferes):</strong> se corrigió el desborde horizontal del modal en celulares para que el botón cerrar (<code>✕</code>), las pestañas <strong>Coches / Choferes</strong>, la etiqueta de desvío horario y todos los datos completos de recorrido, servicio, turno y cabeceras se muestren íntegros en múltiples líneas sin recortar ni sacrificar ninguna información.'
    ]
  },
  {
    version: 'v2.5.6',
    date: '26/11/2026 · 17:00 hs',
    items: [
      '<strong>Etiqueta GPS fiel en coches proyectados con señal reciente:</strong> los arribos lejanos reconstruidos por memoria de flota con GPS activo en los últimos <strong>3 minutos</strong> ahora muestran <strong>En línea · GPS HH:MM</strong> (en el inspector) y <strong>Est. · GPS HH:MM</strong> (en la tarjeta), reservando <strong>Sin GPS · últ. HH:MM</strong> únicamente cuando de verdad pasaron ≥ 3 minutos sin reporte satelital.'
    ]
  },
  {
    version: 'v2.5.5',
    date: '26/11/2026 · 16:05 hs',
    items: [
      '<strong>Simulación EN VIVO compensada por antigüedad real del GPS (adiós al retraso de 2–3 cuadras):</strong> ahora el simulador proyecta automáticamente cada colectivo desde la hora exacta de su último paquete GPS (<code>ultimaFechaHoraGPS</code>) hasta el segundo actual tanto al abrir una parada como al llegar cada nuevo reporte satelital, comparando siempre <em>posición actual estimada vs. posición actual real</em> para evitar los frenados falsos que dejaban las unidades 2 o 3 cuadras atrás.',
      '<strong>Adaptación nativa a GPS que reportan cada 1 a 2 minutos:</strong> se amplió el aprendizaje de cadencia satelital a <strong>15–135 s</strong> (antes topeado en 55 s y detenido en falso a los 48–65 s de silencio), eliminando el freno prematuro y el tope de avance corto en <strong>Radar de paradas</strong>, <strong>Modo libre</strong> y <strong>Seguimiento individual</strong>, con transición invisible al horario programado a los 3 minutos sin saltos.',
      '<strong>Velocidad inteligente por tramo y corredor (centro vs. avenidas vs. puente):</strong> el movimiento EN VIVO ahora combina el ritmo real medido de cada colectivo (<code>gpsTrail</code>) con el perfil de velocidad tramo a tramo del diagrama oficial de esa hora, acelerando naturalmente al salir del centro hacia avenidas rápidas (como Av. Pedro Ferré o Independencia) o el puente, sin doble penalización en paradas y con cierre neto real del retraso cuando una unidad avanza más rápido.'
    ]
  },
  {
    version: 'v2.5.4',
    date: '25/11/2026 · 21:20 hs',
    items: [
      '<strong>Escáner de horarios en 2 ventanas diarias (03:00 y 15:00 hs):</strong> en lugar de correr las 24 h cada 5 minutos, realiza la barrida completa del nuevo día laboral entre las <strong>03:00 y 04:30 hs</strong> (capturando el 100 % de las 53 paradas ancla antes del primer coche) y un repaso aditivo extra entre las <strong>15:00 y 16:00 hs</strong> sin borrar nada de lo registrado a la madrugada, permaneciendo inactivo (0 consultas al Durable Object) las restantes 21,5 horas del día.',
      '<strong>Sin arribos fantasma en coches que ya salieron o finalizan servicio:</strong> el radar de corredor y la app ahora cruzan la posición GPS y el desvío contra el diagrama de horarios, servicios y turnos para descartar automáticamente coches que ya pasaron y se alejan en sentido contrario o que regresan a cabecera en su <strong>última vuelta</strong> solo para finalizar servicio / entrar a corte (donde ya no cargarán pasajeros).',
      '<strong>Optimización profunda de Cloudflare Durable Objects (sin perder tiempo real):</strong> se eliminaron escrituras redundantes en SQLite (throttling inteligente en <code>/live-city-ingest</code>, guardas condicionales <code>WHERE</code> que evitan escrituras innecesarias ante reinicios del servidor, consolidación de metadatos del cron y caché en memoria de borde para resúmenes y flota activa), reduciendo el consumo diario en ~85 % mientras el rastreo EN VIVO y los mapas siguen actualizándose cada <strong>8,5–10 segundos</strong>.'
    ]
  },
  {
    version: 'v2.5.3',
    date: '25/11/2026 · 16:10 hs',
    items: [
      '<strong>Horarios Lun–Vie restaurados y blindados ante asuetos locales:</strong> se restauró la grilla completa de día hábil en <strong>904A</strong> (10 vueltas, 2 servicios) y <strong>904B</strong> (48 vueltas) y se incorporó detección automática de diagramas reducidos/asuetos universitarios o provinciales en el escáner para que nunca pisen los horarios habituales de lunes a viernes.',
      '<strong>Grilla de horarios mucho más amplia y modo Pantalla completa:</strong> al entrar a <strong>Horarios</strong> de una línea el panel se expande automáticamente, la tabla aprovecha todo el alto disponible sin doble scroll, las columnas son más ágiles para ver más horarios a la vez y se sumó el botón <strong>Pantalla completa</strong> para desplegar la grilla al 100 % de la pantalla.',
      '<strong>Horarios cortados y orden de servicios corregidos en las 26 líneas:</strong> las líneas interprovinciales <strong>904A/B/C</strong> nunca muestran horarios cortados ni etiquetas de corte ningún día de la semana, y las líneas urbanas solo aplican cortados de lunes a viernes (nunca en sábados, domingos ni feriados). También se perfeccionó el orden numérico cíclico <code>1, 2, 3…</code> (corrigiendo desfasajes en <strong>105C</strong>, <strong>108A</strong> y relevos de <strong>103C</strong>).',
      '<strong>Mayor precisión en simulación EN VIVO, banderas y desvíos:</strong> conectores exactos en giros de cabecera en las 26 líneas, anclaje espacial sin saltos al pasar a horario tras 3 min sin GPS, fin automático al concluir horarios cortados, soporte de desvíos de 3 dígitos y distinción por bandera en paradas compartidas.'
    ]
  },
  {
    version: 'v2.5.2',
    date: '24/11/2026 · 15:45 hs',
    items: [
      '<strong>Corrección de interfaz al minimizar y volver a abrir la app:</strong> se resolvió el problema en celulares Android/PWA donde al regresar del segundo plano desaparecían los botones flotantes (<strong>Eventos</strong> y <strong>En calle</strong>), la barra arrastrable del menú quedaba desplazada a la izquierda o el panel se veía incompleto. Ahora la app recalcula automáticamente el viewport real (<code>--app-h</code> y posición de cabecera), cancela gestos interrumpidos y fuerza la recomposición limpia del mapa y todas las capas flotantes al volver.'
    ]
  },
  {
    version: 'v2.5.1',
    date: '24/11/2026 · 14:40 hs',
    items: [
      '<strong>Detalle completo en Horarios 24h para servicios de un solo turno:</strong> al tocar cualquier horario de un servicio con turno único (por ejemplo <strong>Servicio 5 · Turno corrido</strong>), ahora se muestra siempre su franja horaria completa de inicio a fin (<code>T1 HH:MM–HH:MM</code>) y la cantidad total de vueltas igual que en los servicios multiturno.',
      '<strong>Cabeceras de inicio, relevo, corte y finalización en las 26 líneas:</strong> todas las secciones de servicios, turnos y eventos informan automáticamente <strong>en dónde inicia</strong> cada servicio, <strong>dónde corta o retoma</strong>, <strong>dónde realiza el relevo</strong> y <strong>dónde finaliza</strong> —disponible en <strong>Horarios 24h</strong>, <strong>Líneas → Servicios</strong>, <strong>Eventos globales</strong>, <strong>Flota (Coches y Choferes)</strong>, <strong>Horarios y recorrido</strong>, <strong>Modo libre</strong> e <strong>Inspector de unidad</strong> sin necesidad de cotejar grillas manualmente.'
    ]
  },
  {
    version: 'v2.5.0',
    date: '23/11/2026 · 23:55 hs',
    items: [
      '<strong>Rework visual y espacial completo (Edición Táctil Espacial):</strong> nueva arquitectura de islas flotantes translúcidas sobre el mapa a pantalla completa en escritorio (con opción de ocultar el panel para ver el mapa al 100 %), nueva tipografía geométrica y monoespaciada (<strong>Plus Jakarta Sans</strong> + <strong>JetBrains Mono</strong>) y nueva paleta base <strong>Carbón Mineral + Esmeralda Señal</strong> compatible con los 14 temas predefinidos, <strong>Negro AMOLED</strong> y selector de color libre.',
      '<strong>Panel móvil interactivo de 3 niveles con arrastre táctil:</strong> ahora podés deslizar la barra superior del panel con el dedo o usar los accesos rápidos <strong>Mapa</strong> (vista despejada), mitad y <strong>Ampliar</strong>, sin ocultar ningún botón en pantallas compactas.',
      '<strong>Tablero de arribos, inicio y menú de Líneas más intuitivos:</strong> tarjetas de arribo rediseñadas con placa de línea esmaltada y visor digital de minutos, pantalla de inicio con accesos directos a GPS, <strong>Flota en calle (Modo libre)</strong> y paradas troncales rápidas, filtro por familia de líneas (<code>102</code>–<code>904</code>), barra de pestañas integrada dentro de cada línea (<strong>Horarios · Servicios · Flota · Calles</strong>), píldoras superiores etiquetadas en el mapa (<strong>Eventos</strong> y <strong>En calle</strong>) y tarjetas de Cercanas/Favoritas clicables en toda su superficie.',
      '<strong>Auditoría integral y control de rutina:</strong> se corrigió el anclaje físico de tramos previos en predicción GPS, los colores de desvío horario en la lista en vivo de Modo libre, el sondeo en vivo al rastrear coches sin parada previa, el corte de día de servicio a las <code>03:00</code> en modo offline y horarios nocturnos, la limpieza diaria del espejo IndexedDB, los accesos directos PWA (<code>?tab=lineas</code> y <code>?tab=cercanas</code>), el escapado seguro en marcadores del mapa y la paridad completa del servidor local y flujo de actualización automática.'
    ]
  },
  {
    version: 'v2.4.16',
    date: '23/11/2026 · 15:58 hs',
    items: [
      '<strong>Reconstrucción precisa de turnos de ~8 horas en todas las líneas:</strong> se corrigió el encadenado en cabecera para giros inmediatos (&lt; 1 min) y descansos largos en líneas interurbanas/interprovinciales de baja frecuencia, eliminando turnos partidos artificialmente en <strong>109A</strong> (domingo/feriado: turnos limpios de ~7h40–8h00 en lugar de 2h35 + 5h25), <strong>109C</strong> (2 turnos de 8h00) y <strong>904A</strong> (2 turnos de ~7h30).',
      '<strong>Simulación EN VIVO por horarios en Modo libre y Seguimiento individual:</strong> cuando un coche pasa más de 3 minutos sin señal GPS (en cualquier línea), ahora continúa moviéndose suavemente sobre su recorrido siguiendo el horario programado —incluyendo giros en cabecera y continuidad del servicio— en lugar de quedar quieto en su última posición.',
      '<strong>Desvío GPS 100% real en coches en vivo:</strong> el simulador ya nunca sobrescribe ni inventa desvíos horarios en colectivos con señal de SmartMovePro (como el falso <code>-23:19</code> cuando un GPS queda congelado), manteniendo siempre el desvío real del satélite y bloqueando solo saltos espurios (como <code>+69:53</code> o <code>-50:xx</code>).',
      '<strong>Sin retrocesos bruscos cada 10 s y soporte para horas de 1 dígito:</strong> se corrigió la lectura de marcas GPS matutinas de un dígito (por ejemplo <code>7:10:34</code>) tanto en la app como en el servidor, se conservó la antigüedad real de GPS congelados (>2 h) y se eliminó el avance/retroceso cada 10 segundos en unidades detenidas o con GPS trabado.',
      '<strong>Mejor detección de mano contraria en avenidas divididas:</strong> se amplió el bloqueo espacial de mano opuesta para que un tiempo corto erróneo del servidor nunca oculte el turno real ni la calzada física correcta.',
      '<strong>Eventos consistentes en fines de semana y feriados:</strong> las líneas que solo circulan en días hábiles (como la <strong>109B</strong>) ya no generan eventos fantasma en sábados ni domingos sin escaneo previo (domingo y feriado coinciden exactamente).'
    ]
  },
  {
    version: 'v2.4.15',
    date: '23/11/2026 · 11:55 hs',
    items: [
      '<strong>Detección de dirección (bandera) de máxima precisión en todas las líneas:</strong> ahora combina movimiento GPS real, separación de carriles en avenidas doble mano (Independencia, Ferré, 3 de Abril), hora actual, horario programado y desvío para evitar confusiones de sentido y corregir automáticamente tiempos irreales cuando un coche viene por la mano contraria.',
      '<strong>Desvío horario estable sin titileo:</strong> nuevo filtro inteligente que bloquea saltos falsos del servidor (como el cambio intermitente a <code>-50:xx</code> en avenidas compartidas) preservando siempre el desvío GPS real y los atrasos verdaderos.',
      '<strong>Cierre nocturno sin turnos fantasma:</strong> se corrigió el cruce de medianoche (<code>00:00–02:59</code>) en cambios de tipo de día para no duplicar viajes ni generar turnos inexistentes (como el T3 en la 904C), cambiando de día prolijamente a las <code>03:00</code>.',
      '<strong>Optimización y estabilidad general:</strong> cambio de día automático a las <code>03:00</code> sin recargar la app, reanudación fluida al volver del segundo plano (también al seguir un coche puntual), menor consumo de almacenamiento en Eventos cada 10 s y limpieza automática de cachés en memoria.'
    ]
  },
  {
    version: 'v2.4.14',
    date: '23/11/2026 · 06:50 hs',
    items: [
      '<strong>Tarjetas unificadas en Horarios → Paradas:</strong> tocar cualquier parada abre directo el Radar (se eliminó el botón redundante y la lista duplicada de horarios) y cada horario muestra su servicio y vuelta (por ejemplo <code>05:00 S1 V1</code>).',
      '<strong>Estabilidad en Radar:</strong> se corrigió un error interno que impedía cargar arribos y disparaba avisos intermitentes de conexión cada 10 s.'
    ]
  },
  {
    version: 'v2.4.13',
    date: '23/11/2026 · 06:15 hs',
    items: [
      '<strong>Detección automática de feriados y horarios especiales 24/7:</strong> el servidor revisa los horarios programados de las 25 líneas cada 10 minutos (hoy y próximos días) y adapta automáticamente el diagrama en Radar, <strong>Eventos globales</strong>, <strong>Flota / Servicios</strong>, <strong>Horarios por parada</strong> y <strong>Recorridos</strong>, unificando la etiqueta <strong>Domingo / Feriado</strong> y detectando líneas sin servicio.',
      '<strong>Mejoras en Eventos globales, Flota y Paradas:</strong> el scroll en Eventos ya no salta al actualizar cada 10 s (el botón <strong>Ahora</strong> centra cuando lo tocás), todos los títulos y horarios se muestran completos sin recortes, se habilitó avanzar hasta 7 días futuros en <strong>Flota / Servicios</strong> y se corrigió el ajuste de ancho en tarjetas de Paradas.'
    ]
  },
  {
    version: 'v2.4.12',
    date: '22/11/2026 · 12:35 hs',
    items: [
      '<strong>Línea cronológica global de Eventos:</strong> nuevo botón <strong>Eventos</strong> sobre el mapa que despliega en una línea de tiempo vertical todos los <strong>inicios de servicio</strong>, <strong>relevos de turno</strong> (quién sale y quién releva), <strong>inicios/fines de turno</strong> y <strong>fines de servicio</strong> de las 26 líneas con coche y chofer en cuanto se detectan.',
      '<strong>Navegación 7 días atrás y adelante + acceso directo al chip:</strong> usá las flechas <strong>‹</strong> y <strong>›</strong> para revisar el historial de eventos de los últimos 7 días o los eventos programados de los próximos 7 días, y tocá cualquier evento con coche asignado para ir directo a su chip en el mapa.'
    ]
  },
  {
    version: 'v2.4.11',
    date: '22/11/2026 · 10:55 hs',
    items: [
      '<strong>Modo offline completo automático al iniciar la PWA:</strong> al abrir la aplicación con conexión, ahora guarda automáticamente en caché local <strong>todo</strong>: el mapa de Corrientes, Puente y Resistencia (<code>z12–z15</code> con caché unificada), los <strong>26 recorridos y paradas</strong>, los <strong>horarios completos 24 h</strong>, y el <strong>paquete completo de flota de 7 días</strong> (coches, choferes, servicios, historial diario, búsqueda global y último estado de Modo libre), refrescándolo en segundo plano sin sacrificar fluidez.'
    ]
  },
  {
    version: 'v2.4.10',
    date: '22/11/2026 · 10:00 hs',
    items: [
      '<strong>Historial diario de 7 días también en Coches y Choferes:</strong> ahora podés retroceder y avanzar día por día con las flechas (<strong>‹</strong> / <strong>›</strong>) en las 3 pestañas (<strong>Coches</strong>, <strong>Choferes</strong> y <strong>Servicios</strong>) para ver exactamente qué coche, chofer y servicio trabajó cada día durante los últimos 7 días, sin que se borre el registro anterior cuando un chofer o coche vuelve a trabajar hoy.'
    ]
  },
  {
    version: 'v2.4.9',
    date: '22/11/2026 · 09:50 hs',
    items: [
      '<strong>Recuperación de turnos históricos en Servicios:</strong> se amplió la validación de viajes históricos para aceptar registros tomados dentro de la ventana real del turno (por ejemplo observaciones previas al retorno de cabecera), recuperando choferes de días anteriores incluso cuando vuelven a trabajar hoy en la misma línea.'
    ]
  },
  {
    version: 'v2.4.8',
    date: '22/11/2026 · 09:25 hs',
    items: [
      '<strong>Nuevo nombre de línea:</strong> <strong>SANTA ANA - INGENIO</strong> ahora figura en toda la aplicación y en el servidor como <strong>109C</strong>.'
    ]
  },
  {
    version: 'v2.4.7',
    date: '22/11/2026 · 09:05 hs',
    items: [
      '<strong>Modo libre 100% en vivo y sin datos viejos:</strong> se amplió el barrido directo en tiempo real a <strong>22 nodos bidireccionales</strong> (cubriendo Ida y Vuelta de las 26 líneas activas, incluyendo 104B, 106A, 902, 904A y Santa Ana), se priorizó siempre el timestamp GPS más reciente y se filtraron unidades fantasma inactivas (>15 min).',
      '<strong>Simulación EN VIVO más fiel en Modo libre:</strong> el servidor ahora entrega la traza GPS histórica (<code>gpsTrail</code>) desde el primer cuadro para conocer la velocidad y dirección real al instante; se eliminó el frenado/acelerón cada 7 s y el salto de animación cada 10 s, con detección real de unidades detenidas y desaceleración suave.'
    ]
  },
  {
    version: 'v2.4.6',
    date: '22/11/2026 · 08:45 hs',
    items: [
      '<strong>Horarios completos del día en vista Paradas:</strong> ahora la vista <strong>Líneas → Horarios → Paradas</strong> muestra también los horarios pasados del día actual (en tono gris atenuado), el <strong>próximo</strong> resaltado en azul y los siguientes en blanco/negro, deslizable horizontalmente en cada parada y con ubicación automática en el horario actual.',
      '<strong>Fluidez nativa a 60 fps:</strong> se eliminó el límite de 20 fps en el seguimiento EN VIVO de colectivos (Paradas, Modo libre y seguimiento en mapa), se ajustó el paneo suave de cámara al seguir una unidad y se activó composición por GPU y renderizado progresivo en listas largas sin quitar ninguna función.'
    ]
  },
  {
    version: 'v2.4.5',
    date: '22/11/2026 · 08:20 hs',
    items: [
      '<strong>Selector libre de color de fondo + Negro AMOLED puro:</strong> ahora podés elegir entre 14 colores (incluido <strong>Negro AMOLED #000000</strong>) o cualquier color personalizado; los textos, bordes y paneles se adaptan automáticamente para mantener siempre la máxima legibilidad (sin modificar el mapa).',
      '<strong>Lista completa en vivo en Modo libre:</strong> al activar todos los colectivos aparece un botón opcional para ver en tiempo real todos los <strong>Coches (orden numérico de menor a mayor)</strong> y <strong>Choferes (orden alfabético A–Z)</strong> en línea ahora, tocando cualquiera para seguirlo en el mapa.',
      '<strong>Nuevo ícono de la app:</strong> fondo negro puro con triángulo blanco de GPS apuntando hacia arriba.',
      '<strong>Corrección en historial de Servicios:</strong> se corrigió el texto "Historial undefined" en días pasados y ahora muestra la fecha, turnos cubiertos, coches y choferes registrados de ese día.'
    ]
  },
  {
    version: 'v2.4.4',
    date: '22/11/2026 · 07:45 hs',
    items: [
      '<strong>Actualización automática cada 10 segundos en toda la app:</strong> se estandarizó el refresco automático en vivo cada <strong>10 s</strong> en todas las vistas (Paradas, Modo libre, Seguimiento de unidad, listado de Líneas y Flota de cada línea: Coches, Choferes y Servicios), con sondeo directo en tiempo real contra SmartMovePro.',
      '<strong>Sin botones manuales de actualizar:</strong> se eliminaron todos los botones de actualización manual de la interfaz al quedar automatizada toda la aplicación cada 10 segundos.',
      '<strong>Corrección del registro automático en el servidor:</strong> se reparó el error que había detenido el escaneo automático y el guardado diario del historial a las 05:15 hs.'
    ]
  },
  {
    version: 'v2.4.3',
    date: '22/11/2026 · 06:44 hs',
    items: [
      '<strong>Limpieza definitiva de líneas inactivas:</strong> se eliminaron por completo de la app y del servidor las 7 líneas que no funcionan (904A CAMPUS / NAC, 904B SARM / NAC, 904C BQRAS / NAC, AEROBUS, CHAC RES / NAC, LINEA 110 / PROV y PTO. TIROL / PROV), incluyendo sus paradas exclusivas, recorridos, horarios, arribos y escaneos automáticos.',
      '<strong>Nuevos nombres de líneas:</strong> <strong>CHAC CORR / NAC</strong> ahora figura en toda la aplicación como <strong>902</strong> y <strong>RIACHUELO - ERSA</strong> como <strong>103D</strong>.'
    ]
  },
  {
    version: 'v2.4.2',
    date: '22/11/2026 · 05:10 hs',
    items: [
      '<strong>Historial de 7 días en Servicios:</strong> ahora podés retroceder y avanzar día por día con flechas rápidas (<strong>‹</strong> / <strong>›</strong>) dentro de <strong>Líneas → Servicios</strong> para revisar el diagrama y los choferes/coches que cubrieron cada turno en los últimos 7 días (adaptando automáticamente la grilla de Hábil, Sábado o Domingo de cada fecha).',
      '<strong>Registro automático por día en el servidor:</strong> se amplió la retención de viajes y observaciones diarias por coche y chofer a 7 días completos.'
    ]
  },
  {
    version: 'v2.4.1',
    date: '21/11/2026 · 21:12 hs',
    items: [
      '<strong>BANDERA real del colectivo en todas las líneas y vistas:</strong> se corrigió el cálculo de sentido en seguimiento de flota (Líneas → Mapa), Modo libre, lista de coches/choferes y modo parada para mostrar siempre la <strong>BANDERA actual</strong> en la que circula el colectivo (por vector GPS, carril/mano física y horario) en lugar de la bandera de la parada consultada, junto con movimiento fluido en <strong>EN VIVO</strong> al seguir unidades desde Flota.'
    ]
  },
  {
    version: 'v2.4 · PWA',
    date: '21/11/2026 · 20:25 hs',
    items: [
      '<strong>100% PWA:</strong> se eliminó por completo el soporte APK/Android nativo; ahora se instala directamente desde cualquier navegador como app.',
      '<strong>Borde inferior del mapa + seguimiento automático:</strong> al tocar el chip de un colectivo, el mapa lo sigue en vivo y muestra sus datos en una barra inferior que come espacio del mapa (no del menú), con <strong>✕</strong> arriba a la derecha y acceso directo a la línea (coches, choferes y servicios) tocando la placa de línea.',
      '<strong>Dirección real por BANDERA garantizada:</strong> bloqueo en 3 capas (vector GPS, grilla oficial y protección anti-retroceso) para que en modo EN VIVO ningún colectivo avance en sentido contrario.',
      '<strong>Sincronía total en "Siguiente vuelta":</strong> el desvío horario y la posición en mapa de cada tarjeta de siguiente vuelta ahora coinciden exactamente con el colectivo real.',
      '<strong>Horizonte de arribos ampliado:</strong> hasta <strong>180 min</strong> en "Todas las líneas" y hasta <strong>220 min</strong> por línea individual.',
      '<strong>Historial de cambios:</strong> acceso discreto desde la barra superior con fecha y hora de cada actualización.'
    ]
  },
  {
    version: 'v2.3',
    date: '21/11/2026 · 18:26 hs',
    items: [
      '<strong>Modo libre realmente en vivo:</strong> barrido simultáneo de 16 paradas troncales cada 12 s (GPS fresco de segundos en toda la ciudad) y movimiento fluido por calles en modo EN VIVO.'
    ]
  },
  {
    version: 'v2.2',
    date: '21/11/2026 · 17:46 hs',
    items: [
      '<strong>Emparejamiento global de servicios y choferes:</strong> corrección de Servicios, Choferes y Coches en las 33 líneas, eliminación de etiquetas viejas de turnos anteriores y filtro de viajes futuros en cabecera.'
    ]
  },
  {
    version: 'v2.1',
    date: '21/11/2026 · 16:25 hs',
    items: [
      '<strong>Horarios y turnos inamovibles (~7–8 h):</strong> desactivada la alteración dinámica de diagramas, sincronización automática de horarios programados, capa opcional de toda la flota circulando, grilla de paradas y horarios por línea y navegación inferior rediseñada.'
    ]
  }
];

function renderChangelogList() {
  if (!el.changelogList) return;
  el.changelogList.innerHTML = CHANGELOG_ENTRIES.map(
    (entry) => `
      <article class="changelog-item">
        <div class="changelog-item-head">
          <span class="changelog-ver">${escapeHtml(entry.version)}</span>
          <time class="changelog-date">${escapeHtml(entry.date)}</time>
        </div>
        <ul class="changelog-bullets">
          ${entry.items.map((txt) => `<li>${txt}</li>`).join('')}
        </ul>
      </article>
    `
  ).join('');
}

function openChangelogModal() {
  if (!el.changelogModal) return;
  lastModalTriggerEl = document.activeElement;
  renderChangelogList();
  el.changelogModal.classList.remove('hidden');
  el.btnChangelogClose?.focus();
}

function closeChangelogModal() {
  if (!el.changelogModal || el.changelogModal.classList.contains('hidden')) return;
  el.changelogModal.classList.add('hidden');
  if (lastModalTriggerEl && typeof lastModalTriggerEl.focus === 'function') {
    lastModalTriggerEl.focus();
  }
  lastModalTriggerEl = null;
}

let lastModalTriggerEl = null;

const transitMap = new TransitMap('map', {
  onBusSelect: (busKey) => openBusInspector(busKey),
  onAllFleetBusSelect: (busKey) => openAllFleetBusInspector(busKey),
  onStopPick: (stop) => openStopRadar(stop, '000'),
  onUserDrag: () => {
    if (state.followSelectedBus) {
      state.followSelectedBus = false;
      const cur = getCurrentlySelectedBus();
      if (cur && state.inspectorOpen) updateInspectorFields(cur);
    }
  }
});

async function resolveFavEntityLiveEnrichment(ent, quickSeed = null) {
  if (!ent) return null;
  const type = ent.type === 'chofer' ? 'chofer' : 'coche';
  const idUp = String(ent.id || '').trim().toUpperCase().replace(/^#/, '');
  const lblUp = String(ent.label || '').trim().toUpperCase();
  if (!idUp) return null;

  const matchesUnit = (u) => {
    if (!u) return false;
    if (type === 'coche') {
      return String(u.identificadorCoche || u.coche || '').trim().toUpperCase().replace(/^#/, '') === idUp;
    }
    const leg = String(u.choferLegajo || '').trim().toUpperCase();
    const nom = String(u.choferNombre || '').trim().toUpperCase();
    return (leg && leg === idUp) || nom === idUp || (lblUp && nom === lblUp);
  };

  let unit = quickSeed || null;
  if (!unit) {
    const localPool = [
      ...(state.allFleetBuses || []),
      ...(state.arribos || []).filter((b) => !b.isNextLap),
      ...(getCachedOfflineBundle()?.activeUnits || [])
    ];
    unit = localPool.find(matchesUnit) || null;
  }

  if (!unit) {
    try {
      const activeRes = await api.flotaActiva({ live: true }).catch(() => null);
      const activeUnits = Array.isArray(activeRes?.data?.units) ? activeRes.data.units : [];
      unit = activeUnits.find(matchesUnit) || null;
    } catch {
      // ignore
    }
  }
  if (!unit) {
    try {
      const searchRes = await api.flotaBuscar(idUp).catch(() => null);
      const found = Array.isArray(searchRes?.data?.results) ? searchRes.data.results : [];
      unit = found.find(matchesUnit) || found[0] || null;
    } catch {
      // ignore
    }
  }
  if (!unit) return null;

  const cod = Number(unit.codigoLinea ?? ent.codLinea) || 0;
  const lineName =
    String(unit.descripcionLinea || state.catalogo?.lineByCode?.get(cod)?.descripcion || ent.lineName || '').trim();
  const baseOut = {
    codLinea: cod,
    lineName,
    coche: String(unit.identificadorCoche || unit.coche || (type === 'coche' ? idUp : '')).trim(),
    choferNombre: String(unit.choferNombre || (type === 'chofer' ? ent.label || '' : '')).trim(),
    choferLegajo: String(unit.choferLegajo || (type === 'chofer' && /^\d+$/.test(idUp) ? idUp : '')).trim(),
    bandera: String(unit.realBandera || unit.descripcionBandera || unit.bandera || unit.lastBandera || '').trim(),
    desvioRaw: String(unit.desvio?.raw || unit.desvioRaw || unit.lastDesvioRaw || '').trim(),
    desvioSec: Number(unit.desvio?.seconds ?? unit.desvioSec ?? unit.lastDesvioSec) || 0,
    lat: Number(unit.rawLat ?? unit.lat ?? unit.lastLat) || 0,
    lng: Number(unit.rawLng ?? unit.lng ?? unit.lastLng) || 0,
    lastStopId: String(unit.lastStopId || unit.stopId || '').trim().toUpperCase(),
    lastGps: String(unit.ultimaFechaHoraGPS || unit.ultimaGps || unit.lastGps || '').trim(),
    enLineaAhora: unit.enLineaAhora !== undefined ? Boolean(unit.enLineaAhora) : true,
    serviceNum: Number(unit.serviceNumber ?? unit.lastServiceNum) || 0,
    turnoIdx: Number(unit.turnoIndex ?? unit.lastTurnoIdx) || 0,
    turnoStart: String(unit.startHHMM || unit.lastTurnoStart || '').trim(),
    turnoEnd: String(unit.endHHMM || unit.lastTurnoEnd || '').trim(),
    lapNum: Number(unit.lapNumber ?? unit.lastLapNum) || 0,
    shiftLaps: Number(unit.shiftLaps ?? unit.lastShiftLaps) || 0
  };

  if (cod > 0) {
    try {
      await ensureScheduleAssetsLoaded([cod]);
      const branches = state.routeBranchesCache.get(cod) || [];
      const { model } = buildEffectiveLineScheduleModel(cod, branches);
      if (model) {
        const meta = resolveUnitScheduleMeta(
          model,
          {
            ...unit,
            codigoLinea: cod,
            coche: baseOut.coche,
            lat: baseOut.lat,
            lng: baseOut.lng,
            bandera: baseOut.bandera,
            ultimaGps: baseOut.lastGps,
            desvioSec: baseOut.desvioSec,
            desvioRaw: baseOut.desvioRaw,
            enLineaAhora: baseOut.enLineaAhora
          },
          getArgentinaSecOfDay(),
          state.lastRealGpsByUnit
        );
        if (meta) {
          if (meta.serviceNumber) baseOut.serviceNum = Number(meta.serviceNumber) || baseOut.serviceNum;
          if (meta.turnoIndex) baseOut.turnoIdx = Number(meta.turnoIndex) || baseOut.turnoIdx;
          if (meta.startHHMM) baseOut.turnoStart = meta.startHHMM;
          if (meta.endHHMM) baseOut.turnoEnd = meta.endHHMM;
          if (meta.lapNumber) baseOut.lapNum = Number(meta.lapNumber) || baseOut.lapNum;
          if (meta.shiftLaps) baseOut.shiftLaps = Number(meta.shiftLaps) || baseOut.shiftLaps;
          const trips = Array.isArray(meta.blockInfo?.trips) ? meta.blockInfo.trips : [];
          if (trips.length > 0) {
            const curLegIdx = meta.trip ? trips.indexOf(meta.trip) : -1;
            baseOut.curLegIdxInShift = curLegIdx;
            baseOut.totalLegsInShift = trips.length;
            baseOut.isSecondHalfOfLap = curLegIdx >= 0 ? curLegIdx % 2 === 1 : false;
            baseOut.shiftLegs = trips.map((t, idx) => ({
              startSec: Math.round(Number(t.startSec) || 0),
              endSec: Math.round(Number(t.endSec) || 0),
              bandera: String(t.bandera || t.branch?.bandera || '').trim(),
              lapNum: Number(t.lapNumber) || Math.floor(idx / 2) + 1,
              isSecondHalf: idx % 2 === 1
            }));
          }
        }
      }
    } catch {
      // Non-fatal: Android service will still display live fleet & GPS telemetry
    }
  }

  return baseOut;
}

// ============================================================================
// Driver Mode ("Subir como chofer"): Phone GPS live override + real-time desvío
// Preserves the real bus telemetry internally on `bus._internalBusGps` at all times.
// ============================================================================

async function prepareDriverBoardContext(bus) {
  const cod = Number(bus?.codigoLinea) || 0;
  if (!cod) return null;
  await ensureScheduleAssetsLoaded([cod]).catch(() => {});
  const branches = state.routeBranchesCache.get(cod) || [];
  const { model } = buildEffectiveLineScheduleModel(cod, branches, getArgentinaDayKey());

  let branch = bus._matchedBranch || bus.trajectory?.branch || null;
  let branchIdx = -1;
  if (branch && branches.length > 0) {
    branchIdx = branches.indexOf(branch);
    if (branchIdx < 0) {
      const norm = normalizeBandera(branch.bandera || bus.realBandera || bus.descripcionBandera || '');
      branchIdx = norm ? branches.findIndex((b) => normalizeBandera(b.bandera || '') === norm) : -1;
    }
  }
  if (branchIdx < 0 && branches.length > 0) {
    const norm = normalizeBandera(bus.realBandera || bus.descripcionBandera || '');
    branchIdx = norm ? branches.findIndex((b) => normalizeBandera(b.bandera || '') === norm) : -1;
    if (branchIdx < 0) branchIdx = 0;
  }
  if (branchIdx >= 0 && branches[branchIdx]) {
    branch = branches[branchIdx];
  } else {
    branchIdx = 0;
  }

  const currentTrip = bus._matchedTrip || bus.scheduledTrip || null;
  const serviceNumber = Number(bus.serviceNumber || currentTrip?.serviceNumber) || null;
  const turnoIndex = Number(bus.turnoIndex || currentTrip?.turnoIndex) || null;
  const blockId = currentTrip?.blockId || bus.blockId || null;
  const driverTripLegs = model ? serializeDriverTripLegs(model, currentTrip, serviceNumber, 24) : [];

  return {
    model: model || null,
    branches,
    branch,
    branchIdx,
    currentTrip,
    serviceNumber,
    turnoIndex,
    blockId,
    driverTripLegs
  };
}

function isDriverModeTargetBus(bus) {
  const dm = state.driverMode;
  if (!dm?.active || !bus) return false;
  if (dm.codLinea && Number(bus.codigoLinea) !== dm.codLinea) return false;
  const busCar = String(bus.identificadorCoche || '').trim();
  if (dm.coche && busCar) {
    return busCar === dm.coche;
  }
  if (dm.busKey && bus.key === dm.busKey) return true;
  if (!dm.coche && dm.serviceNumber && !bus.isNextLap && Number(bus.serviceNumber) === Number(dm.serviceNumber)) {
    return true;
  }
  return false;
}

function snapshotInternalBusGps(bus) {
  if (!bus || bus._driverOverrideApplied) return;
  bus._internalBusGps = {
    lat: bus.lat,
    lng: bus.lng,
    rawLat: bus.rawLat,
    rawLng: bus.rawLng,
    realBandera: bus.realBandera,
    realBanderaColor: bus.realBanderaColor,
    descripcionBandera: bus.descripcionBandera,
    desvio: bus.desvio,
    desvioHorario: bus.desvioHorario,
    headingDeg: bus.headingDeg,
    simSpeedMps: bus.simSpeedMps,
    gpsLost: bus.gpsLost,
    serviceFinished: bus.serviceFinished,
    enLineaAhora: bus.enLineaAhora,
    routeMeters: bus.routeMeters,
    distanceMeters: bus.distanceMeters,
    serviceNumber: bus.serviceNumber,
    turnoIndex: bus.turnoIndex,
    lapNumber: bus.lapNumber,
    shiftLaps: bus.shiftLaps,
    _matchedBranch: bus._matchedBranch,
    _matchedTrip: bus._matchedTrip,
    scheduledTrip: bus.scheduledTrip
  };
}

function restoreInternalBusGps(bus) {
  if (!bus) return;
  const saved = bus._internalBusGps;
  if (saved) {
    bus.lat = saved.lat;
    bus.lng = saved.lng;
    bus.rawLat = saved.rawLat;
    bus.rawLng = saved.rawLng;
    bus.realBandera = saved.realBandera;
    bus.realBanderaColor = saved.realBanderaColor;
    bus.descripcionBandera = saved.descripcionBandera;
    bus.desvio = saved.desvio;
    bus.desvioHorario = saved.desvioHorario;
    bus.headingDeg = saved.headingDeg;
    bus.simSpeedMps = saved.simSpeedMps;
    bus.gpsLost = saved.gpsLost;
    bus.serviceFinished = saved.serviceFinished;
    bus.enLineaAhora = saved.enLineaAhora;
    bus.routeMeters = saved.routeMeters;
    bus.distanceMeters = saved.distanceMeters;
    bus.serviceNumber = saved.serviceNumber;
    bus.turnoIndex = saved.turnoIndex;
    bus.lapNumber = saved.lapNumber;
    bus.shiftLaps = saved.shiftLaps;
    bus._matchedBranch = saved._matchedBranch;
    bus._matchedTrip = saved._matchedTrip;
    bus.scheduledTrip = saved.scheduledTrip;
  }
  bus.driverModeActive = false;
  bus._driverOverrideApplied = false;
}

function applyDriverPhoneGpsOverrideToBus(bus) {
  if (!isDriverModeTargetBus(bus)) return false;
  const dm = state.driverMode;
  // Conservar SIEMPRE internamente los datos reales del GPS del colectivo antes de sobreescribir la vista
  snapshotInternalBusGps(bus);

  bus.driverModeActive = true;
  bus._driverOverrideApplied = true;

  const ev = dm.lastEval;
  const hasPhoneCoords = Number.isFinite(dm.phoneLat) && Number.isFinite(dm.phoneLng);
  if (!ev && !hasPhoneCoords) return true;

  const dispLat = ev && Number.isFinite(ev.lat) ? ev.lat : dm.phoneLat;
  const dispLng = ev && Number.isFinite(ev.lng) ? ev.lng : dm.phoneLng;

  bus.lat = dispLat;
  bus.lng = dispLng;
  bus.rawLat = hasPhoneCoords ? dm.phoneLat : dispLat;
  bus.rawLng = hasPhoneCoords ? dm.phoneLng : dispLng;
  bus.gpsLost = false;
  bus.serviceFinished = false;
  bus.enLineaAhora = true;

  if (Number.isFinite(dm.phoneSpeedMps) && dm.phoneSpeedMps >= 0) {
    bus.simSpeedMps = dm.phoneSpeedMps;
  }

  if (ev) {
    if (ev.bandera) {
      bus.realBandera = ev.bandera;
      bus.descripcionBandera = ev.bandera;
    }
    if (ev.banderaColor) {
      bus.realBanderaColor = ev.banderaColor;
    }
    if (ev.branch) {
      bus._matchedBranch = ev.branch;
    }
    if (ev.trip) {
      bus._matchedTrip = ev.trip;
      bus.scheduledTrip = ev.trip;
    }
    if (ev.desvio) {
      bus.desvio = ev.desvio;
      bus.desvioHorario = ev.desvio.raw;
    }
    if (Number.isFinite(dm.phoneHeading) && Number.isFinite(dm.phoneSpeedMps) && dm.phoneSpeedMps > 1.5) {
      bus.headingDeg = dm.phoneHeading;
    } else if (Number.isFinite(ev.headingDeg)) {
      bus.headingDeg = ev.headingDeg;
    }
    if (ev.serviceNumber) bus.serviceNumber = ev.serviceNumber;
    if (ev.turnoIndex) bus.turnoIndex = ev.turnoIndex;
    if (ev.lapNumber) bus.lapNumber = ev.lapNumber;
    if (ev.shiftLaps) bus.shiftLaps = ev.shiftLaps;
  } else if (Number.isFinite(dm.phoneHeading)) {
    bus.headingDeg = dm.phoneHeading;
  }

  // Si estamos mirando una parada en el radar, recalcular distancia desde el GPS del celular
  if (state.activeStop && !bus.isFreeTracked && !bus.isCityFleet) {
    const stopLat = Number(state.activeStop.lat);
    const stopLng = Number(state.activeStop.lng);
    if (Number.isFinite(stopLat) && Number.isFinite(stopLng) && Number.isFinite(dispLat) && Number.isFinite(dispLng)) {
      const straightM = Math.round(distanceMeters(dispLat, dispLng, stopLat, stopLng));
      bus.distanceMeters = straightM;
      if (ev?.branch?.pts?.length >= 2) {
        const stopProj = projectOnPolyline(ev.branch.pts, ev.branch.cum, stopLat, stopLng);
        if (stopProj && stopProj.perp <= 250 && stopProj.along >= ev.along - 30) {
          bus.routeMeters = Math.max(0, Math.round(stopProj.along - ev.along));
        } else {
          bus.routeMeters = straightM;
        }
      } else {
        bus.routeMeters = straightM;
      }
    }
  }

  return true;
}

function applyDriverOverrideAcrossAllPools({ updateUi = true, moveMap = true, forceFollow = false } = {}) {
  if (!state.driverMode?.active) return;
  let touchedArribos = false;
  let touchedFleet = false;
  let touchedTracked = false;

  for (const b of state.arribos || []) {
    if (applyDriverPhoneGpsOverrideToBus(b)) {
      touchedArribos = true;
      busSimulator.units?.delete?.(b.key);
      if (updateUi) {
        const row = arrivalRowCache.get(b.key);
        if (row) patchArrivalRow(row, b);
      }
    }
  }
  for (const b of state.allFleetBuses || []) {
    if (applyDriverPhoneGpsOverrideToBus(b)) {
      touchedFleet = true;
      cityFleetSim.delete(b.key);
    }
  }
  for (const b of state.trackedUnit?.buses || []) {
    if (applyDriverPhoneGpsOverrideToBus(b)) {
      touchedTracked = true;
      cityFleetSim.delete(b.key);
    }
  }
  if (state.trackedUnit?.bus) {
    applyDriverPhoneGpsOverrideToBus(state.trackedUnit.bus);
  }

  if (!updateUi) return;

  if (moveMap && !transitMap.isInteracting) {
    if (touchedArribos && !state.trackedUnit) transitMap.moveBusPositionsFast(state.arribos);
    if (touchedTracked && state.trackedUnit?.buses) transitMap.moveBusPositionsFast(state.trackedUnit.buses);
    if (touchedFleet) transitMap.moveAllFleetPositionsFast(state.allFleetBuses);
  }

  const focused = getCurrentlySelectedBus();
  if (focused && isDriverModeTargetBus(focused)) {
    if (state.inspectorOpen) updateInspectorFields(focused);
    if (moveMap && state.followSelectedBus && !transitMap.isInteracting && !state.driverMode.ledOpen) {
      transitMap.followBus(focused, { force: forceFollow });
    }
  }
  if (state.driverMode.ledOpen) {
    renderDriverLedOverlay();
  }
}

function cleanLedStopName(st) {
  const raw = String(st?.name || st?.descripcion || st?.nombre || '').trim();
  const formatted = formatStopName(raw);
  if (formatted && !/^(?:CT|CH|P|ST)?\d+$/i.test(formatted)) {
    return formatted;
  }
  return 'Parada sobre recorrido';
}

function getDriverUpcomingStops() {
  const dm = state.driverMode;
  if (!dm?.active) return [];
  if (Array.isArray(dm.lastEval?.upcomingStops) && dm.lastEval.upcomingStops.length > 0) {
    return dm.lastEval.upcomingStops;
  }
  // Respaldo inmediato desde el trazado en caché local (vuelta completa, incluso offline o antes del primer fix GPS)
  const branches = state.routeBranchesCache.get(dm.codLinea) || [];
  const safeIdx = dm.branchIdx >= 0 && dm.branchIdx < branches.length ? dm.branchIdx : 0;
  const activeBranch = branches[safeIdx] || branches[0] || null;
  if (!activeBranch?.orderedStops?.length) return [];
  const curAlong = Number.isFinite(Number(dm.previousAlong)) ? Number(dm.previousAlong) : 0;
  const seen = new Set();
  const out = [];
  const activeOrdered = activeBranch.orderedStops;
  for (let i = 0; i < activeOrdered.length; i += 1) {
    const st = activeOrdered[i];
    if (st.along < curAlong - 10) continue;
    const sid = String(st.id || '').toUpperCase();
    if (sid && seen.has(sid)) continue;
    if (sid) seen.add(sid);
    out.push({
      id: sid,
      name: cleanLedStopName(st),
      along: st.along,
      distM: curAlong > 0 ? Math.max(0, Math.round(st.along - curAlong)) : null,
      schedSec: null,
      schedHHMM: '',
      isNextBandera: false,
      isCabecera: i === activeOrdered.length - 1,
      bandera: activeBranch.bandera || '',
      banderaDisplay: formatBanderaName(activeBranch.bandera || '')
    });
  }
  if (branches.length >= 2) {
    const nextIdx = (safeIdx + 1) % branches.length;
    const nextBranch = branches[nextIdx];
    const nextOrdered = nextBranch?.orderedStops || [];
    const remainingOnCur = Math.max(0, (Number(activeBranch.totalLen) || 0) - curAlong);
    const seenNext = new Set();
    for (let i = 0; i < nextOrdered.length; i += 1) {
      const st = nextOrdered[i];
      const sid = String(st.id || '').toUpperCase();
      if (sid && seenNext.has(sid)) continue;
      if (sid) seenNext.add(sid);
      out.push({
        id: sid,
        name: cleanLedStopName(st),
        along: st.along,
        distM: curAlong > 0 ? Math.max(0, Math.round(remainingOnCur + (Number(st.along) || 0))) : null,
        schedSec: null,
        schedHHMM: '',
        isNextBandera: true,
        isCabecera: i === 0 || i === nextOrdered.length - 1,
        bandera: nextBranch.bandera || '',
        banderaDisplay: formatBanderaName(nextBranch.bandera || '')
      });
    }
  }
  return out;
}

function renderDriverLedStopsList() {
  const dm = state.driverMode;
  if (!dm?.active || !dm.ledStopsOpen || !el.ledStopsList) return;
  const stops = getDriverUpcomingStops();
  const ev = dm.lastEval;
  const bandLabel = formatBanderaName(
    ev?.bandera || state.routeBranchesCache.get(dm.codLinea)?.[dm.branchIdx]?.bandera || dm.lineName || ''
  );
  const curCount = stops.filter((s) => !s.isNextBandera).length;
  const nextCount = stops.filter((s) => s.isNextBandera).length;

  if (el.ledStopsTitle) {
    el.ledStopsTitle.textContent = nextCount > 0
      ? `Vuelta completa (${curCount} + ${nextCount})`
      : `Próximas paradas (${curCount})`;
  }
  if (el.ledStopsSub) {
    el.ledStopsSub.textContent = `${dm.lineName || ''}${dm.coche ? ` · #${dm.coche}` : ''}${bandLabel ? ` · ${bandLabel}` : ''}`;
  }

  if (stops.length === 0) {
    el.ledStopsList.innerHTML = `<div class="led-stops-empty">Sin paradas cargadas en esta bandera.</div>`;
    return;
  }

  let nextBanderaHeaderShown = false;
  let orderNum = 0;
  const rows = [];
  for (let i = 0; i < stops.length; i += 1) {
    const st = stops[i];
    if (st.isNextBandera && !nextBanderaHeaderShown) {
      nextBanderaHeaderShown = true;
      orderNum = 0;
      const nextBandDisp = formatBanderaName(st.banderaDisplay || st.bandera || 'Continuación');
      rows.push(
        `<div class="led-stop-divider">Siguiente bandera · ${escapeHtml(nextBandDisp)}</div>`
      );
    }
    orderNum += 1;
    const isFirst = i === 0 && !st.isNextBandera;
    const stopName = cleanLedStopName(st);
    const distTxt =
      Number.isFinite(st.distM) && st.distM !== null
        ? formatDistance(st.distM)
        : '—';
    const schedFmt = Number.isFinite(st.schedSec)
      ? formatScheduledSec(st.schedSec)
      : st.schedHHMM
        ? formatScheduledRaw(st.schedHHMM)
        : '';
    const isLastCur = !st.isNextBandera && st.isCabecera;
    const isFirstNext = st.isNextBandera && orderNum === 1;
    const isLastNext = st.isNextBandera && i === stops.length - 1;
    const schedPrefix = isLastCur || isLastNext ? 'Lleg.' : isFirstNext ? 'Sal.' : 'Prog.';
    const schedTxt = schedFmt ? `${schedPrefix} ${schedFmt}` : '';
    rows.push(`
      <div class="led-stop-item ${isFirst ? 'is-first' : ''}">
        <div class="led-stop-left">
          <span class="led-stop-order">${orderNum}</span>
          <span class="led-stop-name">${escapeHtml(stopName)}</span>
        </div>
        <div class="led-stop-right">
          <span class="led-stop-dist">${escapeHtml(distTxt)}</span>
          ${schedTxt ? `<span class="led-stop-sched">${escapeHtml(schedTxt)}</span>` : ''}
        </div>
      </div>
    `);
  }
  el.ledStopsList.innerHTML = rows.join('');
}

function openDriverLedStopsList() {
  const dm = state.driverMode;
  if (!dm?.active || !dm.ledOpen || !el.ledStopsPanel) return;
  dm.ledStopsOpen = true;
  el.ledStopsPanel.classList.remove('hidden');
  renderDriverLedStopsList();
}

function closeDriverLedStopsList() {
  const dm = state.driverMode;
  if (!dm) return;
  dm.ledStopsOpen = false;
  el.ledStopsPanel?.classList.add('hidden');
}

function renderDriverLedOverlay() {
  const dm = state.driverMode;
  if (!dm?.active || !dm.ledOpen || !el.driverLedOverlay) return;

  const ev = dm.lastEval;
  const lineName = dm.lineName || 'Línea';
  const lineColor = getLineColor(lineName);
  if (el.ledLinePill) {
    el.ledLinePill.textContent = lineName;
    el.ledLinePill.style.background = lineColor;
  }
  if (el.ledCochePill) {
    el.ledCochePill.textContent = dm.coche ? `#${dm.coche}` : 'PROG';
  }
  if (el.ledSrvPill) {
    const srvNum = ev?.serviceNumber || dm.serviceNumber;
    if (srvNum) {
      const parts = [`Srv ${srvNum}`];
      const tIdx = ev?.turnoIndex || dm.turnoIndex;
      if (tIdx) parts.push(`T${tIdx}`);
      if (ev?.lapNumber) {
        parts.push(`Vta ${formatLapNumber(ev.lapNumber)}${ev.shiftLaps ? `/${formatLapNumber(ev.shiftLaps)}` : ''}`);
      }
      el.ledSrvPill.textContent = parts.join(' · ');
      el.ledSrvPill.classList.remove('hidden');
    } else {
      el.ledSrvPill.classList.add('hidden');
    }
  }
  if (el.ledClock) {
    const now = new Date();
    el.ledClock.textContent = now.toLocaleTimeString('es-AR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    });
  }

  if (el.ledDesvioValue) {
    if (ev?.desvio) {
      el.ledDesvioValue.textContent = ev.desvio.raw;
      el.ledDesvioValue.className = `led-desvio-value${
        ev.desvio.status === 'ahead' ? ' is-ahead' : ev.desvio.status === 'late' ? ' is-late' : ''
      }`;
    } else {
      el.ledDesvioValue.textContent = Number.isFinite(dm.phoneLat) ? '00:00' : 'GPS…';
      el.ledDesvioValue.className = 'led-desvio-value is-waiting';
    }
  }

  if (el.ledBanderaName) {
    const cachedBand = state.routeBranchesCache.get(dm.codLinea)?.[dm.branchIdx]?.bandera || '';
    const prettyBand = formatBanderaName(ev?.banderaDisplay || ev?.bandera || cachedBand || '');
    el.ledBanderaName.textContent = prettyBand || 'GPS celular en vivo';
  }
  if (el.ledBanderaDot) {
    const cachedColor = state.routeBranchesCache.get(dm.codLinea)?.[dm.branchIdx]?.color || '';
    el.ledBanderaDot.style.background = ev?.banderaColor || cachedColor || lineColor;
  }

  if (el.ledNextStop && el.ledNextDist) {
    const ns = ev?.nextStop || getDriverUpcomingStops()[0] || null;
    if (ns) {
      el.ledNextStop.textContent = cleanLedStopName(ns);
      const distVal = Number.isFinite(ev?.distToNextStopM)
        ? ev.distToNextStopM
        : Number.isFinite(ns.distM)
          ? ns.distM
          : null;
      const schedPart = Number.isFinite(ns.schedSec) ? ` · ${formatScheduledSec(ns.schedSec)}` : '';
      el.ledNextDist.textContent =
        distVal !== null
          ? `A ${formatDistance(distVal)} (${formatBlocks(distVal)} c.)${schedPart}`
          : 'Tocá para ver vuelta completa';
    } else {
      el.ledNextStop.textContent = 'Fin de bandera';
      el.ledNextDist.textContent = 'Continúa siguiente bandera';
    }
  }

  if (el.ledSpeed && el.ledGpsTag) {
    const kmh = Number.isFinite(dm.phoneSpeedMps) && dm.phoneSpeedMps >= 0.4
      ? Math.round(dm.phoneSpeedMps * 3.6)
      : 0;
    el.ledSpeed.textContent = `${kmh} km/h`;
    const ageSec = dm.phoneGpsMs ? Math.max(0, Math.round((Date.now() - dm.phoneGpsMs) / 1000)) : null;
    el.ledGpsTag.textContent = ageSec !== null ? `GPS celular · hace ${ageSec}s` : 'GPS celular';
  }

  if (el.ledSched && el.ledShiftSpan) {
    el.ledSched.textContent = Number.isFinite(ev?.schedSecAtPos) ? formatScheduledSec(ev.schedSecAtPos) : '—';
    const startFmt = Number.isFinite(ev?.startSec)
      ? formatScheduledSec(ev.startSec)
      : ev?.startHHMM
        ? formatScheduledRaw(ev.startHHMM)
        : '';
    const endFmt = Number.isFinite(ev?.endSec)
      ? formatScheduledSec(ev.endSec)
      : ev?.endHHMM
        ? formatScheduledRaw(ev.endHHMM)
        : '';
    el.ledShiftSpan.textContent =
      startFmt && endFmt ? `Turno ${startFmt}–${endFmt}` : 'Horario programado';
  }

  if (dm.ledStopsOpen) {
    renderDriverLedStopsList();
  }
}

function openDriverLedMode() {
  const dm = state.driverMode;
  if (!dm?.active || !el.driverLedOverlay) return;
  dm.ledOpen = true;
  dm.ledStopsOpen = false;
  el.ledStopsPanel?.classList.add('hidden');
  el.driverLedOverlay.classList.remove('hidden');
  setKeepAwake(true);
  renderDriverLedOverlay();
}

function closeDriverLedMode() {
  const dm = state.driverMode;
  if (!dm) return;
  dm.ledOpen = false;
  dm.ledStopsOpen = false;
  el.ledStopsPanel?.classList.add('hidden');
  el.driverLedOverlay?.classList.add('hidden');
}

// ============================================================================
// Sección "Vueltas y cabeceras" de un Turno (Salidas, llegadas y duraciones)
// ============================================================================
let activeTurnoLapsCtx = null;

function renderTurnoCabeceraModalBody() {
  if (!activeTurnoLapsCtx || !el.turnoLapsBody) return;
  const { lineName, tipoLabel, turnoBlock, branches } = activeTurnoLapsCtx;
  const sched = buildTurnoCabeceraSchedule(turnoBlock, branches);
  const srvTxt = sched.serviceNumber ? `Srv ${sched.serviceNumber}` : 'Servicio';
  const turnoTxt = sched.turnoIndex ? `Turno ${sched.turnoIndex}` : 'Turno';

  if (el.turnoLapsTitle) {
    el.turnoLapsTitle.textContent = `Línea ${lineName} · ${srvTxt} · ${turnoTxt}`;
  }
  if (el.turnoLapsSub) {
    const spanTxt =
      sched.startSec !== null && sched.endSec !== null
        ? `${formatScheduledSec(sched.startSec)} – ${formatScheduledSec(sched.endSec)}`
        : '';
    const durTxt = sched.totalDurationSec > 0 ? sched.totalDurationText : '';
    const cleanTipo = String(tipoLabel || '').split('·').pop()?.trim() || '';
    el.turnoLapsSub.textContent = [cleanTipo, spanTxt, durTxt].filter(Boolean).join(' · ');
  }

  if (!sched.laps.length) {
    el.turnoLapsBody.innerHTML = `<div class="empty-state"><h3>Sin vueltas detalladas</h3><p>No se encontraron horarios de cabeceras para este turno.</p></div>`;
    return;
  }

  const lapsHtml = sched.laps
    .map((lap) => {
      const lapTitle = lap.isCompleteLap ? `Vuelta ${lap.lapIndex}` : `Media vuelta ${lap.lapIndex}`;
      const legsHtml = lap.legs
        .map((leg) => {
          const midWaitHtml =
            leg.isMidLapWait && leg.waitAfterText
              ? `<div class="turno-wait-row">Espera en ${escapeHtml(leg.destName)}: <strong>${escapeHtml(leg.waitAfterText)}</strong></div>`
              : '';
          const routeLabel =
            leg.originName && leg.destName && leg.originName !== leg.destName
              ? `${leg.originName} → ${leg.destName}`
              : leg.banderaDisplay;
          return `
            <div class="turno-leg-row">
              <div class="turno-leg-head">
                <span class="turno-leg-bandera">${escapeHtml(routeLabel)}</span>
                <span class="turno-leg-dur">${escapeHtml(leg.legDurationText)}</span>
              </div>
              <div class="turno-leg-times">
                <div class="turno-leg-point">
                  <div class="turno-leg-inline">
                    <span class="turno-leg-tag is-sal">Sal.</span>
                    <span class="turno-leg-time">${escapeHtml(formatScheduledSec(leg.startSec))}</span>
                  </div>
                  <span class="turno-leg-place">${escapeHtml(leg.originName)}</span>
                </div>
                <span class="turno-leg-arrow" aria-hidden="true">→</span>
                <div class="turno-leg-point is-end">
                  <div class="turno-leg-inline">
                    <span class="turno-leg-tag is-lleg">Lleg.</span>
                    <span class="turno-leg-time">${escapeHtml(formatScheduledSec(leg.endSec))}</span>
                  </div>
                  <span class="turno-leg-place">${escapeHtml(leg.destName)}</span>
                </div>
              </div>
            </div>
            ${midWaitHtml}
          `;
        })
        .join('');

      const lastLeg = lap.legs[lap.legs.length - 1];
      const endWaitHtml = lap.endWaitText
        ? `<div class="turno-wait-row">Espera en ${escapeHtml(lastLeg?.destName || 'cabecera')}: <strong>${escapeHtml(lap.endWaitText)}</strong></div>`
        : '';

      return `
        <article class="turno-lap-card">
          <div class="turno-lap-head">
            <span class="turno-lap-title">${escapeHtml(lapTitle)}</span>
            <span class="turno-lap-total-pill" title="Duración total de la vuelta completa contando esperas">${escapeHtml(lap.fullLapText)}</span>
          </div>
          <div class="turno-lap-legs">
            ${legsHtml}
            ${endWaitHtml}
          </div>
        </article>
      `;
    })
    .join('');

  el.turnoLapsBody.innerHTML = lapsHtml;
  el.turnoLapsBody.scrollTop = 0;
}

function openTurnoCabeceraModal({ codLinea, lineName, tipoLabel = '', model = null, blockId = '', serviceNumber = null, turnoIndex = null }) {
  if (!el.turnoLapsModal) return;
  const branches = state.routeBranchesCache.get(Number(codLinea)) || [];
  let turnoBlock = null;
  if (model?.blocks?.length) {
    if (blockId) {
      turnoBlock = model.blocks.find((b) => b.blockId === blockId) || null;
    }
    if (!turnoBlock && serviceNumber) {
      turnoBlock =
        model.blocks.find(
          (b) => Number(b.serviceNumber) === Number(serviceNumber) && (!turnoIndex || Number(b.turnoIndex) === Number(turnoIndex))
        ) ||
        model.blocks.find((b) => Number(b.serviceNumber) === Number(serviceNumber)) ||
        null;
    }
  }
  if (!turnoBlock) {
    showToast('No hay diagrama de vueltas cargado para este turno todavía.', 'info', 2600);
    return;
  }
  activeTurnoLapsCtx = {
    codLinea: Number(codLinea),
    lineName: lineName || String(codLinea),
    tipoLabel,
    turnoBlock,
    branches
  };
  renderTurnoCabeceraModalBody();
  el.turnoLapsModal.classList.remove('hidden');
  haptic('light');
}

function closeTurnoCabeceraModal() {
  activeTurnoLapsCtx = null;
  el.turnoLapsModal?.classList.add('hidden');
}

function rerenderActiveScheduleViews() {
  if (state.horariosOpen && state.activeStop && state.horariosLineCode) {
    loadAndRenderHorarios(state.horariosLineCode, state.horariosTipoDia);
  }
  if (state.drill?.step === 'flota') {
    renderLineFlotaView();
  } else if (state.drill?.step === 'recorrido') {
    renderLineRecorridoView();
  }
  if (state.inspectorOpen && state.selectedBusKey) {
    const bus =
      state.arribos.find((b) => b.key === state.selectedBusKey) ||
      state.trackedUnit?.bus ||
      state.allFleetBuses.find((b) => b.key === state.selectedBusKey) ||
      null;
    if (bus) updateInspectorFields(bus);
  }
  if (state.driverMode?.ledOpen) {
    renderDriverLedOverlay();
  }
  if (activeTurnoLapsCtx && el.turnoLapsModal && !el.turnoLapsModal.classList.contains('hidden')) {
    renderTurnoCabeceraModalBody();
  }
  if (state.eventsModalOpen) {
    renderEventsTimeline({ preserveScroll: true });
  }
}

function recomputeDriverModeTicker() {
  const dm = state.driverMode;
  if (!dm?.active) return;
  if (dm.lastEval && Number.isFinite(dm.lastEval.schedSecAtPos)) {
    const nowSec = getArgentinaSecOfDay();
    let effNow = nowSec;
    const tripStart = Number(dm.lastEval.trip?.startSec);
    if (Number.isFinite(tripStart)) {
      if (tripStart >= 86400 && effNow < 14400) effNow += 86400;
      else if (effNow - tripStart > 43200) effNow -= 86400;
    }
    const desvioSec = Math.round(dm.lastEval.schedSecAtPos - effNow);
    const desvioObj = buildExactDesvioObj(desvioSec);
    dm.lastEval.desvioSec = desvioSec;
    dm.lastEval.desvio = desvioObj;
    uiExtras?.setDriverLiveDesvio?.(desvioObj.raw, desvioSec);
    // Tick de reloj 1 Hz: actualiza desvío, inspector y LED sin re-centrar ni vibrar el mapa
    applyDriverOverrideAcrossAllPools({ updateUi: true, moveMap: false });
  } else if (dm.ledOpen) {
    renderDriverLedOverlay();
  }
}

function handleDriverPhoneGpsUpdate(fix) {
  const dm = state.driverMode;
  if (!dm?.active || !fix || fix.rideRole !== 'driver') return;
  const lat = Number(fix.lat);
  const lng = Number(fix.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

  const incomingSpeed =
    Number.isFinite(Number(fix.speedMps)) && Number(fix.speedMps) >= 0 ? Number(fix.speedMps) : null;
  const incomingAccuracy =
    Number.isFinite(Number(fix.accuracy)) && Number(fix.accuracy) > 0 ? Number(fix.accuracy) : null;
  const hadFix = Number.isFinite(dm.phoneLat) && Number.isFinite(dm.phoneLng);
  const movedM = hadFix ? distanceMeters(dm.phoneLat, dm.phoneLng, lat, lng) : Infinity;

  // Filtrar micro-rebote GPS estando detenido (< 4.5 m y < 2.5 km/h) para evitar vibración del marcador/mapa
  const isStationaryJitter = hadFix && movedM < 4.5 && (incomingSpeed === null || incomingSpeed < 0.7);

  dm.phoneGpsMs = Number(fix.gpsMs) || Date.now();
  if (incomingSpeed !== null) {
    dm.phoneSpeedMps = incomingSpeed;
  }
  if (Number.isFinite(Number(fix.heading)) && Number(fix.heading) >= 0) {
    dm.phoneHeading = Number(fix.heading);
  }

  if (isStationaryJitter) {
    recomputeDriverModeTicker();
    return;
  }

  // Calcular rumbo real de desplazamiento entre puntos GPS precisos (>= 20 m) para blindar sentido de bandera
  let anchorMovedM = null;
  if (incomingAccuracy === null || incomingAccuracy <= 60) {
    if (!Number.isFinite(dm.dirAnchorLat) || !Number.isFinite(dm.dirAnchorLng)) {
      dm.dirAnchorLat = lat;
      dm.dirAnchorLng = lng;
    } else {
      const dAnchor = distanceMeters(dm.dirAnchorLat, dm.dirAnchorLng, lat, lng);
      if (Number.isFinite(dAnchor) && dAnchor >= 20) {
        const f1 = (dm.dirAnchorLat * Math.PI) / 180;
        const f2 = (lat * Math.PI) / 180;
        const dl = ((lng - dm.dirAnchorLng) * Math.PI) / 180;
        const y = Math.sin(dl) * Math.cos(f2);
        const x = Math.cos(f1) * Math.sin(f2) - Math.sin(f1) * Math.cos(f2) * Math.cos(dl);
        if (Math.abs(x) > 1e-12 || Math.abs(y) > 1e-12) {
          dm.moveBearingDeg = (((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360;
        }
        anchorMovedM = dAnchor;
        dm.dirAnchorLat = lat;
        dm.dirAnchorLng = lng;
      }
    }
  }
  const effectiveBearing =
    Number.isFinite(dm.moveBearingDeg)
      ? dm.moveBearingDeg
      : Number.isFinite(dm.phoneHeading) && dm.phoneHeading >= 0 && Number.isFinite(dm.phoneSpeedMps) && dm.phoneSpeedMps >= 2.2
        ? dm.phoneHeading
        : null;

  dm.phoneLat = lat;
  dm.phoneLng = lng;

  const branches = state.routeBranchesCache.get(dm.codLinea) || [];
  const { model } = buildEffectiveLineScheduleModel(dm.codLinea, branches, getArgentinaDayKey());
  if (branches.length > 0) {
    const res = computeDriverRealTimeDesvio(model, {
      branches,
      currentBranchIdx: dm.branchIdx,
      currentTrip: dm.currentTrip,
      serviceNumber: dm.serviceNumber,
      blockId: dm.blockId,
      lat,
      lng,
      nowSec: getArgentinaSecOfDay(),
      previousAlong: dm.previousAlong,
      moveBearingDeg: effectiveBearing,
      speedMps: dm.phoneSpeedMps,
      accuracyM: incomingAccuracy,
      movedM: anchorMovedM !== null ? anchorMovedM : hadFix ? movedM : null,
      wrongDirState: dm.wrongDirState
    });
    if (res) {
      dm.lastEval = res;
      dm.branchIdx = res.branchIdx;
      dm.previousAlong = res.along;
      if (res.wrongDirState) dm.wrongDirState = res.wrongDirState;
      if (res.trip) dm.currentTrip = res.trip;
      if (res.serviceNumber) dm.serviceNumber = res.serviceNumber;
      if (res.turnoIndex) dm.turnoIndex = res.turnoIndex;
      if (res.trip?.blockId) dm.blockId = res.trip.blockId;
      if (res.desvio) {
        uiExtras?.setDriverLiveDesvio?.(res.desvio.raw, res.desvioSec);
      }
    }
  }

  applyDriverOverrideAcrossAllPools({ updateUi: true, moveMap: true, forceFollow: !hadFix });
}

function startDriverModeForBus(bus, driverCtx = null) {
  if (!bus) return;
  const dm = state.driverMode;
  if (dm.timerId) {
    clearInterval(dm.timerId);
    dm.timerId = null;
  }
  dm.active = true;
  dm.codLinea = Number(bus.codigoLinea) || 0;
  dm.lineName = bus.descripcionLinea || '';
  dm.coche = String(bus.identificadorCoche || '').trim();
  dm.busKey = bus.key || '';
  dm.serviceNumber = driverCtx?.serviceNumber || Number(bus.serviceNumber) || null;
  dm.turnoIndex = driverCtx?.turnoIndex || Number(bus.turnoIndex) || null;
  dm.blockId = driverCtx?.blockId || bus.blockId || null;
  dm.currentTrip = driverCtx?.currentTrip || bus._matchedTrip || bus.scheduledTrip || null;
  dm.branchIdx = Number.isInteger(driverCtx?.branchIdx) ? driverCtx.branchIdx : 0;
  dm.previousAlong = null;
  dm.phoneLat = null;
  dm.phoneLng = null;
  dm.dirAnchorLat = null;
  dm.dirAnchorLng = null;
  dm.moveBearingDeg = null;
  dm.wrongDirState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0, movedM: 0 };
  dm.phoneSpeedMps = null;
  dm.phoneHeading = null;
  dm.phoneGpsMs = 0;
  dm.lastEval = null;

  // Seguir automáticamente el colectivo en el mapa para máxima inmersión en Modo Chofer
  if (bus.key && state.selectedBusKey === bus.key) {
    state.followSelectedBus = true;
  }

  applyDriverOverrideAcrossAllPools({ updateUi: true, moveMap: false });
  dm.timerId = setInterval(recomputeDriverModeTicker, 1000);

  // Pedir un primer fix rápido del GPS del celular para respuesta instantánea
  getCurrentPosition({ timeout: 7000, maximumAge: 1500 })
    .then((pos) => {
      if (!state.driverMode.active) return;
      if (pos && Number.isFinite(pos.lat) && Number.isFinite(pos.lng)) {
        handleDriverPhoneGpsUpdate({
          lat: pos.lat,
          lng: pos.lng,
          speedMps: pos.speed ?? null,
          heading: pos.heading ?? null,
          accuracy: pos.accuracy ?? null,
          gpsMs: Date.now(),
          rideRole: 'driver',
          source: 'initial_fix'
        });
      }
    })
    .catch(() => {});
}

function stopDriverMode() {
  const dm = state.driverMode;
  closeDriverLedMode();
  if (!dm?.active) return;
  if (dm.timerId) {
    clearInterval(dm.timerId);
    dm.timerId = null;
  }
  dm.active = false;
  dm.lastEval = null;
  dm.phoneLat = null;
  dm.phoneLng = null;
  dm.dirAnchorLat = null;
  dm.dirAnchorLng = null;
  dm.moveBearingDeg = null;
  dm.wrongDirState = null;

  for (const b of state.arribos || []) {
    if (b.driverModeActive || b._driverOverrideApplied) {
      restoreInternalBusGps(b);
      const row = arrivalRowCache.get(b.key);
      if (row) patchArrivalRow(row, b);
    }
  }
  for (const b of state.allFleetBuses || []) {
    if (b.driverModeActive || b._driverOverrideApplied) restoreInternalBusGps(b);
  }
  for (const b of state.trackedUnit?.buses || []) {
    if (b.driverModeActive || b._driverOverrideApplied) restoreInternalBusGps(b);
  }
  if (state.trackedUnit?.bus && (state.trackedUnit.bus.driverModeActive || state.trackedUnit.bus._driverOverrideApplied)) {
    restoreInternalBusGps(state.trackedUnit.bus);
  }

  if (!transitMap.isInteracting) {
    if (state.arribos.length > 0 && !state.trackedUnit) transitMap.moveBusPositionsFast(state.arribos);
    if (state.trackedUnit?.buses?.length > 0) transitMap.moveBusPositionsFast(state.trackedUnit.buses);
    if (state.allFleetBuses.length > 0) transitMap.moveAllFleetPositionsFast(state.allFleetBuses);
  }
  const focused = getCurrentlySelectedBus();
  if (focused && state.inspectorOpen) updateInspectorFields(focused);
}

const uiExtras = createUiExtras({
  state,
  api,
  transitMap,
  showToast: (...args) => showToast(...args),
  announce: (...args) => announce(...args),
  locateUnitOnMap: (u) => {
    if (!u) return;
    if (state.allFleetMode && u.key && state.allFleetBuses.some((b) => b.key === u.key)) {
      openAllFleetBusInspector(u.key);
      return;
    }
    const cod = Number(u.codigoLinea);
    const lineName = u.descripcionLinea || state.catalogo?.lineByCode?.get(cod)?.descripcion || `L${cod}`;
    locateFleetUnitOnMap({
      codLinea: cod,
      lineName,
      coche: u.identificadorCoche || u.coche || '',
      choferNombre: u.choferNombre || '',
      choferLegajo: u.choferLegajo || '',
      esAdaptado: Boolean(u.esAdaptado),
      lat: u.rawLat ?? u.lat ?? u.lastLat,
      lng: u.rawLng ?? u.lng ?? u.lastLng,
      bandera: u.realBandera || u.descripcionBandera || u.lastBandera || '',
      lastGps: u.ultimaFechaHoraGPS || u.lastGps || '',
      lastStopId: u.lastStopId || '',
      desvioRaw: u.desvio?.raw || u.lastDesvioRaw || '',
      desvioSec: u.desvio?.seconds || u.lastDesvioSec || 0,
      enLineaAhora: u.enLineaAhora !== undefined ? Boolean(u.enLineaAhora) : true,
      entityType: u.entityType === 'chofer' ? 'chofer' : 'coche'
    });
  },
  onFavoritesChanged: () => {
    renderFavorites();
    refreshFavoritesLiveStatus({ force: false });
  },
  getOfflineBundleData: () => getCachedOfflineBundle(),
  getAllLiveUnits: () => {
    const out = [];
    const seen = new Set();
    const push = (u) => {
      if (!u) return;
      const key = `${Number(u.codigoLinea) || 0}:${String(u.identificadorCoche || u.coche || '').toUpperCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(u);
    };
    for (const b of state.allFleetBuses || []) push(b);
    for (const b of state.arribos || []) if (!b.isNextLap) push(b);
    const bUnits = getCachedOfflineBundle()?.activeUnits || [];
    for (const u of bUnits) push(u);
    return out;
  },
  applyThemeColor: (hex) => applyTheme(hex),
  getCurrentThemeHex: () => state.themeColor,
  saveFavorites: () => saveFavorites(),
  renderFavoritas: () => renderFavorites(),
  ensureLineBranchesLoaded: (codes) => ensureBranchesLoaded(codes),
  ensureScheduleAssetsLoaded: (codes) => ensureScheduleAssetsLoaded(codes),
  buildPatternServiceResolver: (opts) => buildPatternServiceResolver(opts),
  resolveFavEntityEnrichment: (ent, seed) => resolveFavEntityLiveEnrichment(ent, seed),
  onDriverPhoneGps: (fix) => handleDriverPhoneGpsUpdate(fix),
  onLiveTripAlight: () => {
    stopDriverMode();
    syncKeepAwake();
    const cur = getCurrentlySelectedBus();
    if (cur && state.inspectorOpen) updateInspectorFields(cur);
  },
  onLiveTripUpdate: (snap) => {
    if (snap?.phase === 'onboard' && snap.rideRole === 'driver' && !state.driverMode.active && snap.codLinea) {
      // Restaurar estado Driver Mode en la app si el servicio nativo Android siguió corriendo tras reabrir la app
      state.driverMode.active = true;
      state.driverMode.codLinea = Number(snap.codLinea) || 0;
      state.driverMode.lineName = snap.lineName || '';
      state.driverMode.coche = String(snap.coche || '').trim();
      state.driverMode.branchIdx = Number(snap.branchIdx) || 0;
      if (!state.driverMode.timerId) {
        state.driverMode.timerId = setInterval(recomputeDriverModeTicker, 1000);
      }
    }
    const cur = getCurrentlySelectedBus();
    if (cur && state.inspectorOpen) updateInspectorFields(cur);
  },
  prepareDriverBoardContext: (bus) => prepareDriverBoardContext(bus),
  startDriverModeForBus: (bus, driverCtx) => startDriverModeForBus(bus, driverCtx),
  onScheduleTimeFormatChanged: () => rerenderActiveScheduleViews()
});

function getCurrentlySelectedBus() {
  if (!state.selectedBusKey) return null;
  return (
    state.arribos.find((b) => b.key === state.selectedBusKey) ||
    state.trackedUnit?.buses?.find((b) => b.key === state.selectedBusKey) ||
    (state.trackedUnit?.bus?.key === state.selectedBusKey ? state.trackedUnit.bus : null) ||
    state.allFleetBuses.find((b) => b.key === state.selectedBusKey) ||
    null
  );
}

function syncInspectorLayoutHeight() {
  const isOpen = Boolean(state.inspectorOpen && !el.busInspector?.classList.contains('hidden'));
  el.appShell?.classList.toggle('inspector-open', isOpen);
  if (isOpen && el.busInspector) {
    requestAnimationFrame(() => {
      const h = Math.max(96, Math.round(el.busInspector.offsetHeight || 132));
      el.appShell?.style.setProperty('--insp-h', `${h}px`);
      transitMap.invalidateSize();
    });
  } else {
    el.appShell?.style.removeProperty('--insp-h');
    requestAnimationFrame(() => transitMap.invalidateSize());
  }
}

// ============================================================================
// Utilities, Screen-Reader Announcer & Toast
// ============================================================================
function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function describeTurnoPlaces(t, totalTurnos = 1) {
  if (!t) return { startVerb: '', startLoc: '', endVerb: '', endLoc: '', textPlain: '', textHtml: '', spoken: '' };
  const idx = Number(t.turnoIndex) || 1;
  const count = Math.max(idx, Number(totalTurnos || t.serviceTurnosCount) || 1);
  const isRelFromPrev = Boolean(t.relevoFromPrev);
  const isRelToNext = Boolean(t.relevoToNext);
  const endSecVal = typeof t.endSec === 'number' ? t.endSec : typeof t.turnoEndSec === 'number' ? t.turnoEndSec : null;
  const isGenuineCortado = Boolean(t.isCortado || t.isCortadoBlock);
  // Only genuine urban Lun–Vie horarios cortados say "Corta en" (never 904, weekends, holidays, or full ~8h shifts,
  // and never a final evening shift terminating for the night).
  const isCortadoEnd = !isRelToNext && isGenuineCortado && (idx < count || endSecVal === null || endSecVal < 17 * 3600);
  const isRetomaStart = idx > 1 && !isRelFromPrev && Boolean(t.resumesFromCortado);

  const startVerb = idx > 1 ? (isRelFromPrev ? 'Releva en' : isRetomaStart ? 'Retoma en' : 'Inicia en') : 'Inicia en';
  const startLoc = formatPlaceName((isRelFromPrev ? t.prevRelevoPlace : '') || t.startPlace || '');
  const endVerb = isRelToNext ? 'Relevo en' : isCortadoEnd ? 'Corta en' : 'Finaliza en';
  const endLoc = formatPlaceName((isRelToNext ? t.relevoPlace : '') || t.endPlace || '');

  if (!startLoc && !endLoc) {
    return { startVerb, startLoc: '', endVerb, endLoc: '', textPlain: '', textHtml: '', spoken: '' };
  }
  if (startLoc && !endLoc) {
    return {
      startVerb,
      startLoc,
      endVerb: '',
      endLoc: '',
      textPlain: `${startVerb} ${startLoc}`,
      textHtml: `${escapeHtml(startVerb)} <strong>${escapeHtml(startLoc)}</strong>`,
      spoken: `${startVerb.toLowerCase()} ${startLoc}`
    };
  }
  if (!startLoc && endLoc) {
    return {
      startVerb: '',
      startLoc: '',
      endVerb,
      endLoc,
      textPlain: `${endVerb} ${endLoc}`,
      textHtml: `${escapeHtml(endVerb)} <strong>${escapeHtml(endLoc)}</strong>`,
      spoken: `${endVerb.toLowerCase()} ${endLoc}`
    };
  }

  const endSpokenJoin = isRelToNext ? `con relevo en ${endLoc}` : `y ${endVerb.toLowerCase()} ${endLoc}`;
  return {
    startVerb,
    startLoc,
    endVerb,
    endLoc,
    textPlain: `${startVerb} ${startLoc} → ${endVerb} ${endLoc}`,
    textHtml: `${escapeHtml(startVerb)} <strong>${escapeHtml(startLoc)}</strong> <span class="srv-place-arrow" aria-hidden="true">→</span> ${escapeHtml(endVerb)} <strong>${escapeHtml(endLoc)}</strong>`,
    spoken: `${startVerb.toLowerCase()} ${startLoc} ${endSpokenJoin}`
  };
}

function buildServiceTurnosLineHtml(serviceNumber, turnos = [], activeBlockId = '') {
  if (!Array.isArray(turnos) || turnos.length === 0) return '';
  const pieces = [];
  turnos.forEach((tr, idx) => {
    const span = `${formatScheduledSec(tr.startSec)}–${formatScheduledSec(tr.endSec)}`;
    const lapsTxt = tr.shiftLaps ? formatShiftLaps(tr.shiftLaps) : '';
    const detail = [lapsTxt, tr.isCortado ? 'cortado' : null].filter(Boolean).join(', ');
    const label = `T${tr.turnoIndex} ${span}${detail ? ` (${detail})` : ''}`;
    const isSel = Boolean(activeBlockId && tr.blockId === activeBlockId) || (turnos.length === 1 && !activeBlockId);
    pieces.push(isSel ? `<strong>${escapeHtml(label)}</strong>` : escapeHtml(label));
    if (idx < turnos.length - 1) {
      const nextT = turnos[idx + 1];
      const isRel = tr.relevoToNext || (!tr.isCortado && nextT.startSec - tr.endSec <= 45 * 60);
      pieces.push(isRel ? ' → relevo · ' : ' · ');
    }
  });
  const prefix =
    turnos.length > 1 ? `Mismo Servicio ${serviceNumber}: ` : `Horario del Servicio ${serviceNumber}: `;
  return `${escapeHtml(prefix)}${pieces.join('')}`;
}

function buildServiceMilestonesHtml(turnos = [], activeBlockId = '') {
  if (!Array.isArray(turnos) || turnos.length === 0) return '';
  const chips = [];
  const firstT = turnos[0];
  const lastT = turnos[turnos.length - 1];

  if (firstT.startPlace) {
    const activeCls = activeBlockId && firstT.blockId === activeBlockId ? 'is-active-step' : '';
    chips.push(
      `<span class="rot-place-chip ${activeCls}"><span class="rot-place-dot is-inicio" aria-hidden="true"></span><span>Inicia: <strong>${escapeHtml(
        formatPlaceName(firstT.startPlace)
      )}</strong> (${escapeHtml(formatScheduledSec(firstT.startSec))})</span></span>`
    );
  }

  for (let i = 0; i < turnos.length - 1; i++) {
    const cur = turnos[i];
    const next = turnos[i + 1];
    const isRel = cur.relevoToNext || (!cur.isCortado && next.startSec - cur.endSec <= 45 * 60);
    if (isRel) {
      const relLoc = formatPlaceName(cur.relevoPlace || next.startPlace || cur.endPlace || '');
      if (relLoc) {
        const activeCls =
          activeBlockId && (cur.blockId === activeBlockId || next.blockId === activeBlockId) ? 'is-active-step' : '';
        const relTitle = turnos.length > 2 ? `Relevo T${cur.turnoIndex}→T${next.turnoIndex}` : 'Relevo';
        chips.push(
          `<span class="rot-place-chip ${activeCls}"><span class="rot-place-dot is-relevo" aria-hidden="true"></span><span>${escapeHtml(
            relTitle
          )}: <strong>${escapeHtml(relLoc)}</strong> (${escapeHtml(formatScheduledSec(next.startSec))})</span></span>`
        );
      }
    } else if (cur.isCortado) {
      if (cur.endPlace) {
        const activeCls = activeBlockId && cur.blockId === activeBlockId ? 'is-active-step' : '';
        chips.push(
          `<span class="rot-place-chip ${activeCls}"><span class="rot-place-dot is-corte" aria-hidden="true"></span><span>Corta T${
            cur.turnoIndex
          }: <strong>${escapeHtml(formatPlaceName(cur.endPlace))}</strong> (${escapeHtml(formatScheduledSec(cur.endSec))})</span></span>`
        );
      }
      if (next.startPlace) {
        const activeCls = activeBlockId && next.blockId === activeBlockId ? 'is-active-step' : '';
        chips.push(
          `<span class="rot-place-chip ${activeCls}"><span class="rot-place-dot is-inicio" aria-hidden="true"></span><span>Retoma T${
            next.turnoIndex
          }: <strong>${escapeHtml(formatPlaceName(next.startPlace))}</strong> (${escapeHtml(formatScheduledSec(next.startSec))})</span></span>`
        );
      }
    } else {
      if (cur.endPlace) {
        const activeCls = activeBlockId && cur.blockId === activeBlockId ? 'is-active-step' : '';
        chips.push(
          `<span class="rot-place-chip ${activeCls}"><span class="rot-place-dot is-fin" aria-hidden="true"></span><span>Fin T${
            cur.turnoIndex
          }: <strong>${escapeHtml(formatPlaceName(cur.endPlace))}</strong> (${escapeHtml(formatScheduledSec(cur.endSec))})</span></span>`
        );
      }
      if (next.startPlace) {
        const activeCls = activeBlockId && next.blockId === activeBlockId ? 'is-active-step' : '';
        chips.push(
          `<span class="rot-place-chip ${activeCls}"><span class="rot-place-dot is-inicio" aria-hidden="true"></span><span>Inicia T${
            next.turnoIndex
          }: <strong>${escapeHtml(formatPlaceName(next.startPlace))}</strong> (${escapeHtml(formatScheduledSec(next.startSec))})</span></span>`
        );
      }
    }
  }

  if (lastT.endPlace) {
    const activeCls = activeBlockId && lastT.blockId === activeBlockId ? 'is-active-step' : '';
    const isLastCortado = turnos.length === 1 && lastT.isCortado && (typeof lastT.endSec !== 'number' || lastT.endSec < 17 * 3600);
    const endKindCls = isLastCortado ? 'is-corte' : 'is-fin';
    const endTitle = isLastCortado ? 'Corta' : 'Finaliza';
    chips.push(
      `<span class="rot-place-chip ${activeCls}"><span class="rot-place-dot ${endKindCls}" aria-hidden="true"></span><span>${endTitle}: <strong>${escapeHtml(
        formatPlaceName(lastT.endPlace)
      )}</strong> (${escapeHtml(formatScheduledSec(lastT.endSec))})</span></span>`
    );
  }

  return chips.length ? `<div class="rotation-places-row">${chips.join('')}</div>` : '';
}

function buildServiceMilestonesSpoken(turnos = []) {
  if (!Array.isArray(turnos) || turnos.length === 0) return '';
  const phrases = [];
  const firstT = turnos[0];
  const lastT = turnos[turnos.length - 1];
  if (firstT.startPlace) {
    phrases.push(`inicia a las ${formatScheduledSec(firstT.startSec)} en ${formatPlaceName(firstT.startPlace)}`);
  }
  for (let i = 0; i < turnos.length - 1; i++) {
    const cur = turnos[i];
    const next = turnos[i + 1];
    const isRel = cur.relevoToNext || (!cur.isCortado && next.startSec - cur.endSec <= 45 * 60);
    if (isRel) {
      const relLoc = formatPlaceName(cur.relevoPlace || next.startPlace || cur.endPlace || '');
      phrases.push(
        `relevo${relLoc ? ` en ${relLoc}` : ''} a las ${formatScheduledSec(next.startSec)} hacia turno ${next.turnoIndex}`
      );
    } else if (cur.isCortado) {
      if (cur.endPlace) phrases.push(`corta turno ${cur.turnoIndex} a las ${formatScheduledSec(cur.endSec)} en ${formatPlaceName(cur.endPlace)}`);
      if (next.startPlace) phrases.push(`retoma turno ${next.turnoIndex} a las ${formatScheduledSec(next.startSec)} en ${formatPlaceName(next.startPlace)}`);
    } else {
      if (cur.endPlace) phrases.push(`finaliza turno ${cur.turnoIndex} a las ${formatScheduledSec(cur.endSec)} en ${formatPlaceName(cur.endPlace)}`);
      if (next.startPlace) phrases.push(`inicia turno ${next.turnoIndex} a las ${formatScheduledSec(next.startSec)} en ${formatPlaceName(next.startPlace)}`);
    }
  }
  if (lastT.endPlace) {
    const isLastCortado = turnos.length === 1 && lastT.isCortado && (typeof lastT.endSec !== 'number' || lastT.endSec < 17 * 3600);
    phrases.push(
      `${isLastCortado ? 'corta' : 'finaliza'} a las ${formatScheduledSec(lastT.endSec)} en ${formatPlaceName(lastT.endPlace)}`
    );
  }
  return phrases.join(', ');
}

function announce(message, { assertive = false } = {}) {
  const region = assertive ? el.srAlert : el.srAnnouncer;
  if (!region || !message) return;
  region.textContent = '';
  requestAnimationFrame(() => {
    region.textContent = String(message);
  });
}

function showToast(message, type = 'info', duration = 3200, { silent = false } = {}) {
  const div = document.createElement('div');
  div.className = `toast toast-${type}`;
  div.textContent = message;
  el.toastContainer.appendChild(div);
  if (!silent) {
    announce(message, { assertive: type === 'warn' });
  }
  setTimeout(() => {
    div.style.opacity = '0';
    div.style.transition = 'opacity 0.2s ease';
    setTimeout(() => div.remove(), 220);
  }, duration);
}

// ============================================================================
// Theme: Tactile Spatial Palette + Pure AMOLED + Automatic WCAG Contrast
// ============================================================================
const THEME_PRESETS = [
  { name: 'Direct Claro', hex: '#ffffff', tag: 'Predet.' },
  { name: 'Papel Técnico', hex: '#f4f7fa', tag: 'Claro' },
  { name: 'Piedra Clara', hex: '#edf0f4', tag: 'Claro' },
  { name: 'Arena Cálida', hex: '#f7f3ea', tag: 'Claro' },
  { name: 'Carbón Direct', hex: '#12161a', tag: 'Oscuro' },
  { name: 'Negro AMOLED', hex: '#000000', tag: 'AMOLED' },
  { name: 'Obsidiana', hex: '#10141c', tag: 'Oscuro' },
  { name: 'Grafito Cálido', hex: '#18181b', tag: 'Oscuro' },
  { name: 'Terracota Noche', hex: '#231114', tag: 'Oscuro' },
  { name: 'Azul Atlántico', hex: '#0b192c', tag: 'Oscuro' },
  { name: 'Verde Río', hex: '#0b1d17', tag: 'Oscuro' },
  { name: 'Café Espresso', hex: '#1d1511', tag: 'Oscuro' }
];

function normalizeHexColor(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'dark') return '#12161a';
  if (s === 'light') return '#ffffff';
  if (/^#[0-9a-f]{6}$/.test(s)) return s;
  if (/^#[0-9a-f]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`;
  }
  return '#ffffff';
}

function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function rgbToHex({ r, g, b }) {
  const clamp = (v) => Math.max(0, Math.min(255, Math.round(v)));
  return `#${[clamp(r), clamp(g), clamp(b)].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

function mixHex(hexA, hexB, weightB) {
  const a = hexToRgb(hexA);
  const b = hexToRgb(hexB);
  const w = Math.max(0, Math.min(1, weightB));
  return rgbToHex({
    r: a.r * (1 - w) + b.r * w,
    g: a.g * (1 - w) + b.g * w,
    b: a.b * (1 - w) + b.b * w
  });
}

function relativeLuminance(hex) {
  const { r, g, b } = hexToRgb(hex);
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function applyTheme(colorOrLegacy) {
  const hex = normalizeHexColor(colorOrLegacy);
  state.themeColor = hex;
  localStorage.setItem(STORAGE_THEME_KEY, hex);

  const lum = relativeLuminance(hex);
  const contrastWithWhite = 1.05 / (lum + 0.05);
  const contrastWithBlack = (lum + 0.05) / 0.055;
  const isLight = contrastWithBlack > contrastWithWhite;
  const isAmoled = hex === '#000000';
  const rgb = hexToRgb(hex);

  const root = document.documentElement;
  root.setAttribute('data-theme', isLight ? 'light' : 'dark');

  const vars = isAmoled
    ? {
        '--bg-canvas': '#000000',
        '--surface-0': '#000000',
        '--surface-1': '#0d0f11',
        '--surface-2': '#171a1d',
        '--surface-3': '#202529',
        '--surface-hover': '#1d2125',
        '--surface-active': '#282d33',
        '--surface-glass': 'rgba(0, 0, 0, 0.92)',
        '--border': 'rgba(255, 255, 255, 0.14)',
        '--border-strong': 'rgba(255, 255, 255, 0.26)',
        '--inset-rim': 'inset 0 1px 0 rgba(255, 255, 255, 0.08)',
        '--text-1': '#ffffff',
        '--text-2': 'rgba(255, 255, 255, 0.80)',
        '--text-3': 'rgba(255, 255, 255, 0.58)',
        '--accent': '#ef233c',
        '--accent-soft': 'rgba(239, 35, 60, 0.22)',
        '--accent-ink': '#ffffff',
        '--info': '#22d3ee',
        '--info-soft': 'rgba(34, 211, 238, 0.18)',
        '--ok': '#22c55e',
        '--ok-soft': 'rgba(34, 197, 94, 0.18)',
        '--warn': '#fbbf24',
        '--warn-soft': 'rgba(251, 191, 36, 0.18)',
        '--late': '#fb7185',
        '--late-soft': 'rgba(251, 113, 133, 0.18)',
        '--shadow-island': '0 22px 48px -12px rgba(0, 0, 0, 0.92), 0 4px 14px rgba(0, 0, 0, 0.78)',
        '--shadow-float': '0 14px 34px -8px rgba(0, 0, 0, 0.88), 0 2px 6px rgba(0, 0, 0, 0.72)',
        '--shadow-md': '0 8px 20px -4px rgba(0, 0, 0, 0.78)',
        '--shadow-sm': '0 2px 10px rgba(0, 0, 0, 0.68)'
      }
    : isLight
      ? {
          '--bg-canvas': mixHex(hex, '#0f172a', 0.045),
          '--surface-0': hex,
          '--surface-1': mixHex(hex, '#0f172a', 0.036),
          '--surface-2': mixHex(hex, '#0f172a', 0.072),
          '--surface-3': mixHex(hex, '#0f172a', 0.115),
          '--surface-hover': mixHex(hex, '#0f172a', 0.095),
          '--surface-active': mixHex(hex, '#0f172a', 0.145),
          '--surface-glass': `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.95)`,
          '--border': 'rgba(15, 23, 42, 0.09)',
          '--border-strong': 'rgba(15, 23, 42, 0.17)',
          '--inset-rim': 'inset 0 1px 0 rgba(255, 255, 255, 0.9)',
          '--text-1': '#111827',
          '--text-2': 'rgba(17, 24, 39, 0.74)',
          '--text-3': 'rgba(17, 24, 39, 0.54)',
          '--accent': '#c80000',
          '--accent-soft': 'rgba(200, 0, 0, 0.11)',
          '--accent-ink': '#ffffff',
          '--info': '#0284c7',
          '--info-soft': 'rgba(2, 132, 199, 0.13)',
          '--ok': '#15803d',
          '--ok-soft': 'rgba(21, 128, 61, 0.14)',
          '--warn': '#b45309',
          '--warn-soft': 'rgba(180, 83, 9, 0.14)',
          '--late': '#c80000',
          '--late-soft': 'rgba(200, 0, 0, 0.12)',
          '--shadow-island': '0 14px 36px -10px rgba(15, 23, 42, 0.18), 0 4px 10px rgba(15, 23, 42, 0.08)',
          '--shadow-float': '0 10px 26px -6px rgba(15, 23, 42, 0.16), 0 2px 6px rgba(15, 23, 42, 0.08)',
          '--shadow-md': '0 6px 16px -4px rgba(15, 23, 42, 0.13)',
          '--shadow-sm': '0 2px 7px rgba(15, 23, 42, 0.08)'
        }
      : {
          '--bg-canvas': mixHex(hex, '#000000', 0.22),
          '--surface-0': hex,
          '--surface-1': mixHex(hex, '#ffffff', 0.055),
          '--surface-2': mixHex(hex, '#ffffff', 0.105),
          '--surface-3': mixHex(hex, '#ffffff', 0.155),
          '--surface-hover': mixHex(hex, '#ffffff', 0.135),
          '--surface-active': mixHex(hex, '#ffffff', 0.19),
          '--surface-glass': `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, 0.92)`,
          '--border': 'rgba(255, 255, 255, 0.10)',
          '--border-strong': 'rgba(255, 255, 255, 0.20)',
          '--inset-rim': 'inset 0 1px 0 rgba(255, 255, 255, 0.065)',
          '--text-1': '#f5f7fa',
          '--text-2': 'rgba(245, 247, 250, 0.78)',
          '--text-3': 'rgba(245, 247, 250, 0.56)',
          '--accent': '#e11d2e',
          '--accent-soft': 'rgba(225, 29, 46, 0.18)',
          '--accent-ink': '#ffffff',
          '--info': '#06b6d4',
          '--info-soft': 'rgba(6, 182, 212, 0.17)',
          '--ok': '#4ade80',
          '--ok-soft': 'rgba(74, 222, 128, 0.17)',
          '--warn': '#fbbf24',
          '--warn-soft': 'rgba(251, 191, 36, 0.17)',
          '--late': '#fb7185',
          '--late-soft': 'rgba(251, 113, 133, 0.18)',
          '--shadow-island': '0 18px 42px -12px rgba(0, 0, 0, 0.62), 0 4px 12px rgba(0, 0, 0, 0.36)',
          '--shadow-float': '0 12px 30px -8px rgba(0, 0, 0, 0.56), 0 2px 8px rgba(0, 0, 0, 0.32)',
          '--shadow-md': '0 6px 18px -4px rgba(0, 0, 0, 0.44)',
          '--shadow-sm': '0 2px 8px rgba(0, 0, 0, 0.30)'
        };

  for (const [prop, val] of Object.entries(vars)) {
    root.style.setProperty(prop, val);
  }

  el.metaThemeColor?.setAttribute('content', '#C80000');
  el.btnThemeToggle?.setAttribute('aria-label', `Color de fondo actual ${hex.toUpperCase()}. Tocá para cambiar`);
  if (el.themeCustomColor) el.themeCustomColor.value = hex;
  if (el.themeCustomHex) el.themeCustomHex.textContent = hex.toUpperCase();
  setSystemBarsTheme('dark', '#a30000');
  renderThemeSwatches();
  uiExtras?.syncAutoMapStyle();
}

function renderThemeSwatches() {
  if (!el.themeSwatches) return;
  const activeHex = normalizeHexColor(state.themeColor);
  el.themeSwatches.innerHTML = THEME_PRESETS.map((p) => {
    const isActive = p.hex === activeHex;
    return `
      <button
        type="button"
        class="theme-swatch-btn ${isActive ? 'active' : ''}"
        data-theme-hex="${p.hex}"
        role="radio"
        aria-checked="${isActive}"
      >
        <span class="theme-swatch-chip" style="background:${p.hex}" aria-hidden="true"></span>
        <span class="theme-swatch-info">
          <span class="theme-swatch-name">${escapeHtml(p.name)}</span>
          <span class="theme-swatch-tag">${escapeHtml(p.tag)} · ${p.hex.toUpperCase()}</span>
        </span>
      </button>
    `;
  }).join('');
}

function openThemeModal() {
  if (!el.themeModal) return;
  renderThemeSwatches();
  if (el.themeCustomColor) el.themeCustomColor.value = normalizeHexColor(state.themeColor);
  if (el.themeCustomHex) el.themeCustomHex.textContent = normalizeHexColor(state.themeColor).toUpperCase();
  el.themeModal.classList.remove('hidden');
  haptic('light');
}

function closeThemeModal() {
  el.themeModal?.classList.add('hidden');
}

// ============================================================================
// Favorites
// ============================================================================
function loadFavorites() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_FAVS_KEY) || 'null');
    if (Array.isArray(saved)) {
      state.favorites = saved;
      renderFavorites();
      return;
    }
  } catch {
    // ignore
  }
  state.favorites = [];
  renderFavorites();
}

function saveFavorites() {
  localStorage.setItem(STORAGE_FAVS_KEY, JSON.stringify(state.favorites));
  updateFavStarButton();
  renderFavorites();
  proModules?.syncLiveBadge();
  if (!state.activeStop) {
    renderRadarWelcome();
  }
}

function isFavorite(stopId) {
  return Boolean(stopId) && state.favorites.some((f) => f.id === stopId);
}

function updateFavStarButton() {
  const stopId = state.activeStop?.id || '';
  const fav = stopId ? isFavorite(stopId) : false;
  el.btnToggleFav.classList.toggle('is-fav', fav);
  el.btnToggleFav.setAttribute('aria-pressed', String(fav));
  const label = fav
    ? `Quitar parada ${stopId} de favoritas`
    : `Guardar parada ${stopId} en favoritas`;
  el.btnToggleFav.title = label;
  el.btnToggleFav.setAttribute('aria-label', label);
}

function toggleActiveStopFavorite() {
  if (!state.activeStop) return;
  const s = state.activeStop;
  if (isFavorite(s.id)) {
    state.favorites = state.favorites.filter((f) => f.id !== s.id);
    showToast(`Parada ${s.id} quitada de favoritas`, 'info');
  } else {
    state.favorites.unshift({ id: s.id, nombre: s.nombre, alias: '', lat: s.lat, lng: s.lng });
    showToast(`Parada ${s.id} guardada en favoritas`, 'success');
  }
  haptic('medium');
  saveFavorites();
}

function normalizeFavMatchText(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/^#/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isLiveUnitCurrentlyActive(u) {
  if (!u) return false;
  if (u.serviceFinished) return false;
  if (u.enLineaAhora === false) return false;
  if (u.isPredicted && !u.nextLapSourceLive) return false;
  const gpsRaw = u.ultimaFechaHoraGPS || u.lastGps || '';
  if (gpsRaw) {
    const ms = parseGpsTimestampMs(gpsRaw);
    if (Number.isFinite(ms) && ms > 0) {
      const ageMin = (Date.now() - ms) / 60000;
      if (ageMin > 25) return false;
    }
  }
  return true;
}

function buildFavoritesLivePool() {
  // Priorizar siempre las unidades YA enriquecidas con trazado + horario programado (Inspector, Radar, Modo Libre)
  // por encima de copias crudas del caché offline, para que Favoritas muestre la bandera REAL exacta.
  const raw = [
    ...(state.trackedUnit?.buses || []).filter((b) => !b.isPredicted),
    ...(state.arribos || []).filter((b) => !b.isNextLap && !b.isPredicted),
    ...(state.allFleetBuses || []),
    ...(state.favoritesLiveUnits || []),
    ...(getCachedOfflineBundle()?.activeUnits || [])
  ];
  const byKey = new Map();
  const isEnriched = (u) => Boolean(u && (u._matchedTrip || u.scheduledTrip || u.serviceNumber || u._favScheduleEnriched));
  for (const u of raw) {
    if (!isLiveUnitCurrentlyActive(u)) continue;
    const cod = Number(u.codigoLinea) || 0;
    const car = normalizeFavMatchText(u.identificadorCoche || u.coche || '');
    const key = car ? `${cod}:${car}` : `${cod}:${normalizeFavMatchText(u.choferLegajo || u.choferNombre || u.chofer || '')}`;
    if (!key) continue;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, u);
      continue;
    }
    const exEnr = isEnriched(existing);
    const curEnr = isEnriched(u);
    if (curEnr && !exEnr) {
      byKey.set(key, u);
    }
  }
  return Array.from(byKey.values());
}

function findLiveUnitForFavoriteEntity(ent, livePool = null) {
  if (!ent) return null;
  const pool = Array.isArray(livePool) ? livePool : buildFavoritesLivePool();
  const idNorm = normalizeFavMatchText(ent.id);
  const labelNorm = normalizeFavMatchText(ent.label);
  const idNoZeros = idNorm.replace(/^0+(?=\d)/, '');

  return (
    pool.find((u) => {
      if (ent.type === 'coche') {
        const carNorm = normalizeFavMatchText(u.identificadorCoche || u.coche || '');
        if (!carNorm) return false;
        return carNorm === idNorm || carNorm.replace(/^0+(?=\d)/, '') === idNoZeros;
      }
      const leg = normalizeFavMatchText(u.choferLegajo || '');
      const nom = normalizeFavMatchText(u.choferNombre || u.chofer || '');
      if (leg && (leg === idNorm || leg.replace(/^0+(?=\d)/, '') === idNoZeros)) return true;
      if (nom && (nom === idNorm || (labelNorm && nom === labelNorm))) return true;
      // Match flexible por apellido/nombre cuando la tarjeta guardó etiqueta legible
      if (nom && labelNorm && labelNorm.length >= 4 && (nom.includes(labelNorm) || labelNorm.includes(nom))) {
        return true;
      }
      return false;
    }) || null
  );
}

let favLiveFetchSeq = 0;
async function refreshFavoritesLiveStatus({ force = false } = {}) {
  const favEntities = uiExtras ? uiExtras.getFavEntities() : [];
  if (favEntities.length === 0) return;
  const nowMs = Date.now();
  if (!force && state.favoritesLiveLoading) return;
  if (!force && nowMs - state.favoritesLiveUpdatedAt < 15000 && state.favoritesLiveUnits.length > 0) return;

  const seq = ++favLiveFetchSeq;
  state.favoritesLiveLoading = true;
  try {
    const res = await api.flotaActiva({ live: true }).catch(() => null);
    if (seq !== favLiveFetchSeq) return;
    const rawUnits = Array.isArray(res?.data?.units) ? res.data.units : [];
    if (rawUnits.length > 0) {
      const mapped = rawUnits.map((u) => {
        const cod = Number(u.codigoLinea) || 0;
        const lineDesc = u.descripcionLinea || state.catalogo?.lineByCode?.get(cod)?.descripcion || `L${cod}`;
        const carId = String(u.coche || u.identificadorCoche || '').trim();
        const lat = Number(u.lat);
        const lng = Number(u.lng);
        const gpsStr = u.ultimaGps || u.ultimaFechaHoraGPS || '';
        const desvioRaw = u.desvioRaw || u.desvioHorario || '';
        const parsedDesv = desvioRaw ? parseDesvioHorario(desvioRaw) : null;
        const dirBand = String(u.dirBandera || '').trim();
        const rawBand = String(u.bandera || u.descripcionBandera || '').trim();
        const serverTrail = Array.isArray(u.gpsTrail) ? u.gpsTrail : null;
        if (cod > 0 && carId && Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
          recordUnitGpsFix(`${cod}-c${carId}`, cod, carId, lat, lng, gpsStr, nowMs, serverTrail);
        }
        return {
          codigoLinea: cod,
          descripcionLinea: lineDesc,
          identificadorCoche: carId,
          coche: carId,
          choferNombre: String(u.choferNombre || u.chofer || '').trim(),
          choferLegajo: String(u.choferLegajo || '').trim(),
          esAdaptado: Boolean(u.esAdaptado),
          lat,
          lng,
          rawLat: lat,
          rawLng: lng,
          realBandera: dirBand || rawBand,
          descripcionBandera: dirBand || rawBand,
          dirBandera: dirBand,
          gpsTrail: serverTrail,
          ultimaFechaHoraGPS: gpsStr,
          lastSeenAt: Number(u.lastSeenAt) || nowMs,
          lastStopId: u.lastStopId || '',
          desvio: parsedDesv,
          lastDesvioRaw: desvioRaw,
          lastDesvioSec: Number(u.desvioSec) || parsedDesv?.seconds || 0,
          enLineaAhora: true
        };
      });

      // Enriquecer con trazado real + historial de posiciones GPS + horario programado las líneas
      // de los coches/choferes favoritos para deducir SIEMPRE la bandera real (igual que el Inspector del mapa)
      const favLineCodes = new Set();
      for (const ent of favEntities) {
        const hit = findLiveUnitForFavoriteEntity(ent, mapped);
        if (hit?.codigoLinea) favLineCodes.add(Number(hit.codigoLinea));
        if (ent.codLinea) favLineCodes.add(Number(ent.codLinea));
      }
      if (favLineCodes.size > 0) {
        await ensureScheduleAssetsLoaded(Array.from(favLineCodes)).catch(() => {});
        if (seq !== favLiveFetchSeq) return;
        const favLineUnits = mapped.filter((u) => favLineCodes.has(Number(u.codigoLinea)));
        if (favLineUnits.length > 0) {
          enrichCityFleetWithSchedules(
            favLineUnits,
            getArgentinaSecOfDay(),
            getTipoDiaForDayKey(getArgentinaDayKey())
          );
          for (const u of favLineUnits) u._favScheduleEnriched = true;
        }
      }

      state.favoritesLiveUnits = mapped;
      state.favoritesLiveUpdatedAt = Date.now();
    }
  } catch {
    // Non-fatal: fallback to local pools
  } finally {
    if (seq === favLiveFetchSeq) {
      state.favoritesLiveLoading = false;
      renderFavorites();
    }
  }
}

function renderFavorites() {
  const favEntities = uiExtras ? uiExtras.getFavEntities() : [];
  const totalCount = state.favorites.length + favEntities.length;
  if (el.favCountPill) {
    el.favCountPill.textContent = String(totalCount);
    el.favCountPill.classList.toggle('hidden', totalCount === 0);
  }
  if (el.tabFavDot) {
    el.tabFavDot.classList.toggle('hidden', totalCount === 0);
  }

  if (totalCount === 0) {
    el.favoritasList.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon" aria-hidden="true">★</div>
        <h3>Sin favoritos guardados</h3>
        <p>Guardá paradas con la estrella, o seguí tus coches y choferes favoritos desde el inspector o la lista en vivo.</p>
      </div>
    `;
    return;
  }

  const stopsHtml =
    state.favorites.length > 0
      ? `
        ${favEntities.length > 0 ? `<div class="fav-section-title">Paradas favoritas (${state.favorites.length})</div>` : ''}
        ${state.favorites
          .map((f) => {
            const prettyStop = formatStopName(f.nombre || f.id);
            const displayLabel = f.alias ? `${f.alias}, ${prettyStop}` : prettyStop;
            return `
          <div class="stop-list-card is-card-clickable" data-fav-id="${escapeHtml(f.id)}">
            <div class="stop-card-top">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span class="code-badge">${escapeHtml(f.id)}</span>
                ${f.alias ? `<span class="pilot-tag">${escapeHtml(f.alias)}</span>` : ''}
              </div>
              <div style="display:flex;gap:5px">
                <button type="button" class="mini-action-btn btn-edit-fav" data-id="${escapeHtml(f.id)}" title="Editar etiqueta" aria-label="Editar etiqueta de parada ${escapeHtml(f.id)}, ${escapeHtml(displayLabel)}">✎</button>
                <button type="button" class="mini-action-btn btn-del-fav" data-id="${escapeHtml(f.id)}" title="Eliminar" aria-label="Eliminar parada ${escapeHtml(f.id)}, ${escapeHtml(displayLabel)} de favoritas">✕</button>
              </div>
            </div>
            <div class="stop-card-name">${escapeHtml(prettyStop)}</div>
            <div class="stop-card-foot">
              <span class="mono-meta" aria-hidden="true">${f.lat ? `${f.lat.toFixed(4)}, ${f.lng.toFixed(4)}` : 'Corrientes Capital'}</span>
              <button type="button" class="seg-btn seg-btn-xs active btn-open-fav" data-id="${escapeHtml(f.id)}" aria-label="Abrir radar de parada ${escapeHtml(f.id)}, ${escapeHtml(displayLabel)}">Abrir radar →</button>
            </div>
          </div>
        `;
          })
          .join('')}
      `
      : '';

  const livePool = buildFavoritesLivePool();
  const findLiveForEntity = (ent) => findLiveUnitForFavoriteEntity(ent, livePool);

  const enrichedFavs = favEntities.map((ent, idx) => ({
    ent,
    idx,
    live: findLiveForEntity(ent)
  }));
  // Mostrar primero los coches/choferes que están EN LÍNEA ahora mismo
  enrichedFavs.sort((a, b) => Number(Boolean(b.live)) - Number(Boolean(a.live)) || a.idx - b.idx);
  const onlineCount = enrichedFavs.filter((x) => Boolean(x.live)).length;

  const entitiesHtml =
    favEntities.length > 0
      ? `
        <div class="fav-section-title">Coches y choferes seguidos (${favEntities.length}${onlineCount > 0 ? ` · ${onlineCount} en línea` : ''})</div>
        ${enrichedFavs
          .map(({ ent, idx, live }) => {
            const liveLine = live?.descripcionLinea || ent.lineName || '';
            const badgeColor = liveLine ? getLineColor(liveLine) : '#334155';
            const bandTxt = live ? formatBanderaName(live.realBandera || live.descripcionBandera || '') : '';
            const partnerTxt = live
              ? ent.type === 'chofer'
                ? live.identificadorCoche || live.coche
                  ? `#${live.identificadorCoche || live.coche}`
                  : ''
                : live.choferNombre || ''
              : '';
            const desvLabel = live?.desvio?.label || live?.lastDesvioRaw || '';
            const statusTxt = live
              ? [bandTxt || 'Circulando ahora', partnerTxt, desvLabel].filter(Boolean).join(' · ')
              : ent.sub || (ent.type === 'coche' ? 'Fuera de línea ahora' : 'Fuera de línea ahora');
            const liveOn = Boolean(ent.liveNotif);
            return `
              <div class="fav-entity-card ${live ? 'is-online' : ''}" data-fav-ent-idx="${idx}">
                <div class="fav-entity-main">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                    <strong style="font-size:13px">${escapeHtml(ent.label || ent.id)}</strong>
                    ${liveLine ? `<span class="fleet-roster-line-pill" style="background:${badgeColor}">${escapeHtml(liveLine)}</span>` : ''}
                    ${live ? `<span class="fav-online-pill"><span class="fav-online-dot" aria-hidden="true"></span>En línea</span>` : ''}
                    ${liveOn ? `<span class="pilot-tag" style="background:rgba(16,185,129,0.18);color:#34d399;border-color:rgba(16,185,129,0.35)">🔔 En vivo</span>` : ''}
                  </div>
                  <span class="mono-meta" style="${live ? 'color:#34d399;font-weight:700' : ''}">${escapeHtml(statusTxt)}</span>
                </div>
                <div class="fav-entity-actions">
                  <button type="button" class="seg-btn seg-btn-xs btn-fav-ent-live ${liveOn ? 'active' : ''}" data-idx="${idx}" aria-pressed="${liveOn ? 'true' : 'false'}" title="${liveOn ? 'Desactivar notificación en tiempo real' : 'Activar notificación en tiempo real en Android'}">${liveOn ? '🔔' : '🔕'}</button>
                  ${live ? `<button type="button" class="seg-btn seg-btn-xs active btn-fav-ent-locate" data-idx="${idx}">Mapa</button>` : ''}
                  <button type="button" class="seg-btn seg-btn-xs btn-fav-ent-profile" data-idx="${idx}" title="Ficha histórica de 14 días">14d</button>
                  <button type="button" class="mini-action-btn btn-fav-ent-del" data-idx="${idx}" title="Quitar de favoritos" aria-label="Quitar ${escapeHtml(ent.label || ent.id)} de favoritos">✕</button>
                </div>
              </div>
            `;
          })
          .join('')}
      `
      : '';

  el.favoritasList.innerHTML = `${stopsHtml}${entitiesHtml}`;

  el.favoritasList.querySelectorAll('.stop-list-card[data-fav-id]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('.btn-edit-fav, .btn-del-fav, .btn-open-fav')) return;
      const fav = state.favorites.find((x) => x.id === card.dataset.favId);
      if (fav) openStopRadar(fav, '000');
    });
  });

  el.favoritasList.querySelectorAll('.btn-open-fav').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fav = state.favorites.find((x) => x.id === btn.dataset.id);
      if (fav) openStopRadar(fav, '000');
    });
  });

  el.favoritasList.querySelectorAll('.btn-del-fav').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.favorites = state.favorites.filter((x) => x.id !== btn.dataset.id);
      saveFavorites();
      showToast('Parada eliminada de favoritas', 'info');
    });
  });

  el.favoritasList.querySelectorAll('.btn-edit-fav').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fav = state.favorites.find((x) => x.id === btn.dataset.id);
      if (fav) openAliasModal(fav);
    });
  });

  el.favoritasList.querySelectorAll('.btn-fav-ent-live').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ent = favEntities[Number(btn.dataset.idx)];
      if (!ent) return;
      await uiExtras?.setEntityFavoriteLiveNotif(ent.type, ent.id, !ent.liveNotif);
    });
  });

  el.favoritasList.querySelectorAll('.btn-fav-ent-locate').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ent = favEntities[Number(btn.dataset.idx)];
      if (!ent) return;
      const live = findLiveForEntity(ent);
      if (!live) return;
      const cod = Number(live.codigoLinea);
      const lineName = live.descripcionLinea || state.catalogo?.lineByCode?.get(cod)?.descripcion || `L${cod}`;
      locateFleetUnitOnMap({
        codLinea: cod,
        lineName,
        coche: live.identificadorCoche || live.coche || '',
        choferNombre: live.choferNombre || '',
        choferLegajo: live.choferLegajo || '',
        esAdaptado: Boolean(live.esAdaptado),
        lat: live.rawLat ?? live.lat ?? live.lastLat,
        lng: live.rawLng ?? live.lng ?? live.lastLng,
        bandera: live.realBandera || live.descripcionBandera || live.lastBandera || '',
        lastGps: live.ultimaFechaHoraGPS || live.lastGps || '',
        lastStopId: live.lastStopId || '',
        desvioRaw: live.desvio?.raw || live.lastDesvioRaw || '',
        desvioSec: live.desvio?.seconds || live.lastDesvioSec || 0,
        enLineaAhora: true,
        entityType: ent.type === 'chofer' ? 'chofer' : 'coche'
      });
    });
  });

  el.favoritasList.querySelectorAll('.btn-fav-ent-profile').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ent = favEntities[Number(btn.dataset.idx)];
      if (ent) uiExtras?.openEntityProfileModal(ent.type, ent.id, { lineName: ent.lineName, codLinea: ent.codLinea });
    });
  });

  el.favoritasList.querySelectorAll('.btn-fav-ent-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ent = favEntities[Number(btn.dataset.idx)];
      if (ent) uiExtras?.toggleEntityFavorite(ent);
    });
  });
}

function openAliasModal(fav) {
  if (!el.aliasModal) return;
  lastModalTriggerEl = document.activeElement;
  state.editingFavId = fav.id;
  el.aliasModalSub.textContent = `${fav.id} · ${fav.nombre || 'Parada guardada'}`;
  el.aliasModalInput.value = fav.alias || '';
  el.aliasModal.classList.remove('hidden');
  requestAnimationFrame(() => {
    el.aliasModalInput.focus();
    el.aliasModalInput.select();
  });
}

function closeAliasModal() {
  if (!el.aliasModal) return;
  state.editingFavId = null;
  el.aliasModal.classList.add('hidden');
  el.aliasModalInput.blur();
  if (lastModalTriggerEl && typeof lastModalTriggerEl.focus === 'function') {
    lastModalTriggerEl.focus();
    lastModalTriggerEl = null;
  }
}

// ============================================================================
// Tabs, Desktop Collapsible Island & Fixed Mobile Layout Modes
// ============================================================================
const TAB_TITLES = {
  mapa: 'Direct',
  radar: 'Radar',
  lineas: 'Líneas',
  cercanas: 'Cercanas',
  favoritas: 'Favoritas'
};

function getActiveTab() {
  const active = Array.from(el.tabs).find((t) => t.classList.contains('active'));
  if (active && active.dataset.tab !== 'mapa') return active.dataset.tab;
  return state.activePanelTab || 'radar';
}

function setDockTabVisualActive(tabName) {
  el.tabs.forEach((t) => {
    const active = t.dataset.tab === tabName;
    t.classList.toggle('active', active);
    t.setAttribute('aria-selected', String(active));
    t.setAttribute('tabindex', active ? '0' : '-1');
  });
}

function syncMobileLayoutMode() {
  const mobile = isBottomSheetLayout();
  const panelTab = state.activePanelTab || 'radar';

  if (!mobile) {
    document.body.classList.remove('mobile-map-mode', 'mobile-radar-split', 'mobile-full-panel');
    const visActive = Array.from(el.tabs).find((t) => t.classList.contains('active'));
    if (!visActive || visActive.dataset.tab === 'mapa') {
      setDockTabVisualActive(panelTab);
    }
    const deskTitle = panelTab === 'radar' && !state.activeStop ? 'Direct' : TAB_TITLES[panelTab] || 'Direct';
    proModules?.setTabTitle?.(deskTitle);
    return;
  }

  if (state.sheetIndex === 0) {
    document.body.classList.add('mobile-map-mode');
    document.body.classList.remove('mobile-radar-split', 'mobile-full-panel');
    setDockTabVisualActive('mapa');
    proModules?.setTabTitle?.('Direct');
  } else {
    document.body.classList.remove('mobile-map-mode');
    setDockTabVisualActive(panelTab);
    const useRadarSplit = panelTab === 'radar' && Boolean(state.activeStop) && !state.horariosOpen;
    document.body.classList.toggle('mobile-radar-split', useRadarSplit);
    document.body.classList.toggle('mobile-full-panel', !useRadarSplit);
    const mobTitle = panelTab === 'radar' && !state.activeStop ? 'Direct' : TAB_TITLES[panelTab] || 'Direct';
    proModules?.setTabTitle?.(mobTitle);
  }
  requestAnimationFrame(() => transitMap.invalidateSize());
}

function switchTab(tabName) {
  if (proModules?.isModuleOpen?.()) {
    proModules.closeModule({ focusMap: false });
  }
  if (tabName === 'mapa') {
    if (isBottomSheetLayout()) {
      setSheetIndex(0, { silent: true });
    } else {
      setDesktopCollapsed(true, { silent: true });
    }
    return;
  }

  state.activePanelTab = tabName;
  setDockTabVisualActive(tabName);
  el.panels.forEach((p) => {
    const active = p.id === `panel-${tabName}`;
    p.classList.toggle('active', active);
    p.setAttribute('aria-hidden', String(!active));
  });
  if (tabName !== 'lineas' && state.recorridoView.fullscreen) {
    state.recorridoView.fullscreen = false;
  }
  syncGrillaLayoutState();
  if (isBottomSheetLayout()) {
    setSheetIndex(1, { silent: true });
  } else {
    syncMobileLayoutMode();
  }
  if (state.desktopCollapsed) {
    setDesktopCollapsed(false, { silent: true });
  }
  if (tabName === 'lineas') {
    loadFlotaResumen(false);
  } else if (tabName === 'favoritas') {
    renderFavorites();
    refreshFavoritesLiveStatus({ force: true });
  }
}

const SHEET_STATES = ['sheet-peek', 'sheet-half', 'sheet-full'];

function getSheetIndex() {
  return typeof state.sheetIndex === 'number' ? state.sheetIndex : 1;
}

// Matches CSS breakpoints: fixed mobile layout on <= 900px except wide-landscape side-rail
function isBottomSheetLayout() {
  const isLandscapeRail = window.matchMedia('(max-height: 540px) and (min-width: 560px)').matches;
  return window.innerWidth <= 900 && !isLandscapeRail;
}

function clearSheetInlineSize() {
  el.dock.style.height = '';
  el.dock.classList.remove('is-dragging');
  el.appShell?.style.removeProperty('--sheet-live-h');
}

let cancelSheetDragFn = () => clearSheetInlineSize();
let viewportRecoveryTimers = [];

function cancelActiveSheetDrag() {
  cancelSheetDragFn();
}

function isSoftKeyboardLikelyOpen() {
  const active = document.activeElement;
  const isTextInput =
    active &&
    (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
  if (!isTextInput || !window.visualViewport) return false;
  return window.visualViewport.height > 0 && window.visualViewport.height < window.innerHeight * 0.78;
}

function syncViewportLayout({ forceRepaint = false } = {}) {
  const vw = window.innerWidth || 0;
  const vh = window.innerHeight || 0;
  if (vw <= 0 || vh <= 0) return;

  // Reset any stray viewport scroll offset introduced by Android Chrome when minimizing/restoring
  if (window.scrollX !== 0 || window.scrollY !== 0) {
    window.scrollTo(0, 0);
  }
  if (document.documentElement.scrollTop !== 0) document.documentElement.scrollTop = 0;
  if (document.documentElement.scrollLeft !== 0) document.documentElement.scrollLeft = 0;
  if (document.body.scrollTop !== 0) document.body.scrollTop = 0;
  if (document.body.scrollLeft !== 0) document.body.scrollLeft = 0;

  if (!isSoftKeyboardLikelyOpen()) {
    document.documentElement.style.setProperty('--app-h', `${Math.round(vh)}px`);
  }

  const topBar = document.querySelector('.top-bar');
  if (topBar && isBottomSheetLayout()) {
    const rect = topBar.getBoundingClientRect();
    if (rect.height > 20) {
      const hudTop = Math.min(140, Math.max(58, Math.ceil(rect.bottom + 8)));
      document.documentElement.style.setProperty('--top-bar-bottom', `${hudTop}px`);
    }
  } else {
    document.documentElement.style.removeProperty('--top-bar-bottom');
  }

  cancelActiveSheetDrag();
  setSheetIndex(getSheetIndex(), { silent: true });
  if (state.inspectorOpen) syncInspectorLayoutHeight();

  if (forceRepaint) {
    // Work around Android Chrome/Samsung WebView bug where fixed layers
    // disappear or clip partially after the EGL GPU surface is recreated on app resume.
    const floatingLayers = [
      topBar,
      document.querySelector('.map-hud-top'),
      document.querySelector('.map-controls'),
      el.dock,
      el.busInspector
    ].filter(Boolean);
    floatingLayers.forEach((node) => {
      node.style.willChange = 'transform, opacity';
    });
    void document.body.offsetHeight;
    requestAnimationFrame(() => {
      floatingLayers.forEach((node) => {
        node.style.willChange = '';
      });
      transitMap.invalidateSize();
    });
  } else {
    requestAnimationFrame(() => transitMap.invalidateSize());
  }
}

function scheduleViewportRecovery({ forceRepaint = false } = {}) {
  for (const tid of viewportRecoveryTimers) clearTimeout(tid);
  viewportRecoveryTimers = [];
  syncViewportLayout({ forceRepaint });
  // Android system bars and app-resume animations settle 120–360ms after visibilitychange/pageshow
  viewportRecoveryTimers.push(
    setTimeout(() => syncViewportLayout({ forceRepaint }), 140),
    setTimeout(() => syncViewportLayout({ forceRepaint: false }), 360)
  );
}

function setSheetIndex(idx = 1, { silent = false } = {}) {
  clearSheetInlineSize();
  const clamped = Math.max(0, Math.min(2, Number(idx) || 0));
  state.sheetIndex = clamped;
  const isPeek = clamped === 0;
  const expanded = clamped >= 2;
  state.dockExpanded = expanded;

  SHEET_STATES.forEach((s) => el.dock.classList.remove(s));
  el.dock.classList.add(SHEET_STATES[clamped]);
  el.appShell?.classList.toggle('dock-peek', isPeek);
  el.appShell?.classList.toggle('dock-expanded', expanded);

  syncMobileLayoutMode();
  requestAnimationFrame(() => transitMap.invalidateSize());
  if (!silent) haptic('light');
}

function setDesktopCollapsed(collapsed, { silent = false } = {}) {
  state.desktopCollapsed = Boolean(collapsed);
  el.appShell?.classList.toggle('desktop-collapsed', state.desktopCollapsed);
  el.btnDesktopCollapse?.setAttribute('aria-expanded', String(!state.desktopCollapsed));
  el.btnDesktopReopen?.classList.toggle('hidden', !state.desktopCollapsed);
  if (!silent) haptic('light');
  setTimeout(() => transitMap.invalidateSize(), 290);
}

function setupMobileSheet() {
  state.activePanelTab = 'radar';
  setSheetIndex(1, { silent: true });

  el.btnDesktopCollapse?.addEventListener('click', () => setDesktopCollapsed(true));
  el.btnDesktopReopen?.addEventListener('click', () => setDesktopCollapsed(false));

  syncViewportLayout({ forceRepaint: false });
}

// ============================================================================
// Intuitive Welcome Hub
// ============================================================================
function renderRadarWelcome() {
  el.stopHero.classList.add('hidden');
  el.lineFilterStrip.classList.add('hidden');
  el.bunchingBanner?.classList.add('hidden');
  el.horariosPanel.classList.add('hidden');
  el.arribosList.classList.remove('hidden');
  arrivalRowCache.clear();
  filterStripSig = '';

  const topFavs = state.favorites.slice(0, 3);
  const quickTrunk = state.quickStops.filter((qs) => !state.favorites.some((f) => f.id === qs.id)).slice(0, 4);

  const favsHtml =
    topFavs.length > 0
      ? `
      <div class="welcome-favs-block">
        <span class="micro-heading">Tus paradas favoritas</span>
        <div class="welcome-favs-list">
          ${topFavs
            .map(
              (f) => `
            <button type="button" class="welcome-fav-btn" data-welcome-fav="${escapeHtml(f.id)}">
              <span class="list-row-main">
                <span class="list-row-title">${escapeHtml(f.alias || f.nombre || f.id)}</span>
                ${f.alias && f.nombre ? `<span class="list-row-sub">${escapeHtml(f.nombre)}</span>` : ''}
              </span>
              <span class="code-badge">${escapeHtml(f.id)}</span>
            </button>
          `
            )
            .join('')}
        </div>
      </div>
    `
      : '';

  const quickStopsHtml =
    topFavs.length === 0 && quickTrunk.length > 0
      ? `
      <div class="welcome-favs-block">
        <span class="micro-heading">Paradas troncales rápidas</span>
        <div class="welcome-favs-list">
          ${quickTrunk
            .map(
              (qs) => `
            <button type="button" class="welcome-fav-btn" data-welcome-quick="${escapeHtml(qs.id)}">
              <span class="list-row-main">
                <span class="list-row-title">${escapeHtml(qs.nombreCorto || qs.nombre || qs.id)}</span>
                <span class="list-row-sub">${escapeHtml(Array.isArray(qs.lineas) ? qs.lineas.slice(0, 5).join(' · ') : 'Todas las líneas')}</span>
              </span>
              <span class="code-badge">${escapeHtml(qs.id)}</span>
            </button>
          `
            )
            .join('')}
        </div>
      </div>
    `
      : '';

  el.arribosList.innerHTML = `
    <div class="radar-welcome">
      <div class="welcome-hero-card">
        <div class="welcome-hero-head">
          <h2>¿Qué parada buscás?</h2>
          <p>Ingresá el código de una parada o elegí una de las paradas rápidas para ver arribos en vivo.</p>
        </div>

        <form id="welcome-stop-form" class="welcome-code-form">
          <input
            id="welcome-stop-input"
            type="text"
            class="welcome-code-input"
            placeholder="Código de parada (ej: CT31498)"
            autocomplete="off"
            aria-label="Código de parada"
          />
          <button type="submit" class="primary-action-btn">Abrir</button>
        </form>
      </div>

      ${favsHtml}
      ${quickStopsHtml}
    </div>
  `;

  const form = document.getElementById('welcome-stop-form');
  const input = document.getElementById('welcome-stop-input');
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    const raw = (input?.value || '').trim().toUpperCase();
    if (!raw) {
      showToast('Ingresá un código de parada (ej. CT31498)', 'info');
      return;
    }
    const known =
      state.quickStops.find((s) => s.id === raw) ||
      state.favorites.find((f) => f.id === raw) ||
      state.catalogo?.stopById?.get(raw);
    openStopRadar(known || { id: raw, nombre: `Parada ${raw}` }, '000');
  });

  el.arribosList.querySelectorAll('[data-welcome-fav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const fav = state.favorites.find((x) => x.id === btn.dataset.welcomeFav);
      if (fav) openStopRadar(fav, '000');
    });
  });
  el.arribosList.querySelectorAll('[data-welcome-quick]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const qs = state.quickStops.find((x) => x.id === btn.dataset.welcomeQuick);
      if (qs) openStopRadar(qs, '000');
    });
  });
}

function resetToWelcome() {
  state.activeStop = null;
  state.arribos = [];
  state.selectedBusKey = null;
  state.filterLine = 'ALL';
  state.routesVisible = false;
  state.horariosOpen = false;
  state.horariosSelectedBlockId = null;
  state.horariosSelectedHora = null;
  state.horariosViewCtx = null;
  arrivalRowCache.clear();
  filterStripSig = '';
  stopSimLoop();
  busSimulator.clear();
  el.btnShowRoutes.classList.remove('active');
  el.btnShowRoutes.setAttribute('aria-pressed', 'false');
  el.btnToggleHorarios.classList.remove('active');
  el.btnToggleHorarios.setAttribute('aria-pressed', 'false');
  closeBusInspector();
  transitMap.clearActiveStop();
  transitMap.clearRoutes();
  transitMap.resetViewToCity();

  const url = new URL(window.location.href);
  url.searchParams.delete('idParada');
  url.searchParams.delete('codLinea');
  window.history.replaceState({}, '', url.toString());

  switchTab('radar');
  renderRadarWelcome();
  syncKeepAwake();
  announce('Inicio de Direct. Elegí una parada para iniciar.');
}

// ============================================================================
// Core Radar: Stop Loading, Direction-Aware Trajectories & Zero-Lag Interpolation
// ============================================================================
function updateSignalPill() {
  el.btnLiveMode.classList.remove('is-gps', 'is-warn');
  el.btnLiveMode.setAttribute('aria-pressed', String(state.simulateMode));
  if (state.simulateMode) {
    el.signalLabel.textContent = 'EN VIVO';
    const desc = 'Modo EN VIVO activo: seguimiento continuo y predicción por horarios. Tocá para ver último GPS.';
    el.btnLiveMode.title = desc;
    el.btnLiveMode.setAttribute('aria-label', desc);
  } else {
    el.btnLiveMode.classList.add('is-gps');
    el.signalLabel.textContent = 'ULT. GPS';
    const desc = 'Modo último GPS activo: posición satelital estática. Tocá para volver a EN VIVO.';
    el.btnLiveMode.title = desc;
    el.btnLiveMode.setAttribute('aria-label', desc);
  }
}

function updateStopHeaderUI() {
  if (!state.activeStop) {
    el.stopHero.classList.add('hidden');
    el.lineFilterStrip.classList.add('hidden');
    return;
  }

  el.stopHero.classList.remove('hidden');
  el.lineFilterStrip.classList.toggle('hidden', state.horariosOpen);

  const s = state.activeStop;
  const isAll = !state.codLineaQuery || state.codLineaQuery === '0' || state.codLineaQuery === '000';
  el.stopCodeBadge.textContent = s.id;
  el.stopTitle.textContent = formatStopName(s.nombre || '') || `Parada ${s.id}`;
  const focusedLineName = !isAll
    ? state.stopLinesList.find((l) => String(l.codigo) === String(state.codLineaQuery))?.descripcion ||
      state.lineas.find((l) => String(l.codigo) === String(state.codLineaQuery))?.descripcion ||
      (state.filterLine !== 'ALL' ? state.filterLine : state.codLineaQuery)
    : '';
  el.stopPilotTag.textContent = isAll ? 'Todas las líneas' : `Línea ${focusedLineName}`;

  if (typeof s.lat === 'number' && typeof s.lng === 'number') {
    el.stopCoordsLabel.textContent = `${s.lat.toFixed(5)}, ${s.lng.toFixed(5)}`;
  } else {
    el.stopCoordsLabel.textContent = 'Corrientes Capital';
  }

  updateFavStarButton();

  const url = new URL(window.location.href);
  url.searchParams.set('idParada', s.id);
  url.searchParams.set('codLinea', isAll ? '000' : state.codLineaQuery);
  window.history.replaceState({}, '', url.toString());
}

async function openStopRadar(stopInfo, codLinea = '000') {
  stopTrackedUnit();
  const rawCode = String(codLinea ?? '000').trim();
  const stopId = String(stopInfo.id || stopInfo.identificador || '').trim().toUpperCase();
  if (!stopId) return;

  // Enrich stop name, coordinates, and serving lines immediately from offline catalogo.json
  if (!state.catalogo) {
    state.catalogo = await api.catalogo().catch(() => null);
  }
  const catStop = state.catalogo?.stopById?.get(stopId) || null;

  const isAll = !rawCode || rawCode === '0' || rawCode === '000';
  const lineObj = !isAll ? state.lineas.find((l) => String(l.codigo) === rawCode) : null;

  const rawName = stopInfo.nombre || stopInfo.descripcion || '';
  const bestName =
    rawName && rawName !== `Parada ${stopId}`
      ? rawName
      : catStop?.nombre || `Parada ${stopId}`;
  const bestLat =
    typeof stopInfo.lat === 'number' && !Number.isNaN(stopInfo.lat)
      ? stopInfo.lat
      : parseFloat(stopInfo.latitud) || catStop?.lat || null;
  const bestLng =
    typeof stopInfo.lng === 'number' && !Number.isNaN(stopInfo.lng)
      ? stopInfo.lng
      : parseFloat(stopInfo.longitud) || catStop?.lng || null;

  state.activeStop = {
    id: stopId,
    nombre: bestName,
    lat: bestLat,
    lng: bestLng
  };
  state.codLineaQuery = isAll ? '000' : rawCode;
  syncArmedAlertsForActiveStop();
  syncKeepAwake();
  state.focusedLineCode = isAll ? null : Number(rawCode);
  state.filterLine = lineObj ? lineObj.descripcion : 'ALL';
  state.selectedBusKey = null;
  state.routesVisible = false;
  state.horariosOpen = false;
  state.horariosLineCode = isAll ? null : Number(rawCode);
  state.horariosTipoDia = getArgentinaTodayTipo();
  state.horariosSelectedBlockId = null;
  state.horariosSelectedHora = null;
  state.horariosViewCtx = null;
  arrivalRowCache.clear();
  filterStripSig = '';
  uiExtras?.clearTriggeredCarAlerts();
  el.bunchingBanner?.classList.add('hidden');
  state.stopLinesList = (catStop?.lineas || [])
    .map((cod) => {
      const l = state.catalogo?.lineByCode?.get(Number(cod)) || state.lineas.find((x) => Number(x.codigo) === Number(cod));
      return l ? { codigo: Number(l.codigo), descripcion: l.descripcion } : null;
    })
    .filter(Boolean);
  if (state.focusedLineCode && !state.stopLinesList.some((l) => l.codigo === state.focusedLineCode) && lineObj) {
    state.stopLinesList.push({ codigo: Number(lineObj.codigo), descripcion: lineObj.descripcion });
  }
  // Prune stale (>10 min) GPS history instead of wiping it so penultimate-to-latest speed & heading survive stop switches!
  const pruneBefore = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of state.lastRealGpsByUnit.entries()) {
    if (!v?.latest || v.latest.ts < pruneBefore) state.lastRealGpsByUnit.delete(k);
  }
  busSimulator.clear();

  el.btnShowRoutes.classList.remove('active');
  el.btnShowRoutes.setAttribute('aria-pressed', 'false');
  el.btnToggleHorarios.classList.remove('active');
  el.btnToggleHorarios.setAttribute('aria-pressed', 'false');
  el.horariosPanel.classList.add('hidden');
  el.arribosList.classList.remove('hidden');

  transitMap.clearRoutes();
  closeBusInspector();

  switchTab('radar');
  updateStopHeaderUI();
  el.stopTitle?.focus({ preventScroll: true });

  if (state.activeStop.lat && state.activeStop.lng) {
    transitMap.setActiveStop(state.activeStop);
    transitMap.focusStop(15);
  }

  if (state.focusedLineCode && state.filterLine !== 'ALL') {
    uiExtras?.startLiveLineTrack({
      stop: state.activeStop,
      lineName: state.filterLine,
      codLinea: state.focusedLineCode
    });
  } else {
    uiExtras?.stopLiveTrip({ silent: true });
  }

  await fetchArribos(true, { announceSummary: true });
}

async function ensureBranchesLoaded(lineCodes) {
  const missing = lineCodes.filter((c) => c && !state.routeBranchesCache.has(Number(c)));
  if (missing.length === 0) return;

  await Promise.all(
    missing.map(async (cod) => {
      const numCod = Number(cod);
      try {
        const res = await api.recorridos(numCod);
        const branches = parseRouteBranches(Array.isArray(res.data) ? res.data : []);
        state.routeBranchesCache.set(numCod, branches);
      } catch {
        state.routeBranchesCache.set(numCod, []);
      }
    })
  );
}

async function ensureScheduleAssetsLoaded(lineCodes) {
  const cleanCodes = Array.from(new Set((lineCodes || []).map(Number).filter(Boolean)));
  if (cleanCodes.length === 0) return;
  await Promise.all([
    ensureBranchesLoaded(cleanCodes),
    ...cleanCodes
      .filter((c) => !state.horariosArchiveCache.has(c))
      .map(async (c) => {
        const file = await api.horariosLineArchive(c).catch(() => null);
        if (file) state.horariosArchiveCache.set(c, file);
      })
  ]);
}

function resolveEffectiveLineHorarios(codLinea, dayKey = getArgentinaDayKey(), explicitTipo = null) {
  const num = Number(codLinea);
  const archiveFile = state.horariosArchiveCache.get(num) || null;
  const fallbackTipo = explicitTipo || getTipoDiaForDayKey(dayKey);
  if (!archiveFile) {
    return {
      horariosFile: null,
      tipoDia: fallbackTipo,
      mode: 'archive',
      matchedTipo: fallbackTipo,
      isLiveOverride: false,
      liveCount: 0,
      lastScanAt: 0,
      labelOverride: ''
    };
  }
  if (explicitTipo) {
    return {
      horariosFile: archiveFile,
      tipoDia: explicitTipo,
      mode: 'explicit',
      matchedTipo: explicitTipo,
      isLiveOverride: false,
      liveCount: 0,
      lastScanAt: 0,
      labelOverride: ''
    };
  }
  const dayData = state.liveHorariosDays?.[dayKey] || null;
  const liveLine = dayData?.lineas?.[String(num)] || null;
  return resolveLiveHorariosForDay(archiveFile, liveLine, fallbackTipo, dayKey);
}

function buildEffectiveLineScheduleModel(codLinea, branches, dayKey = getArgentinaDayKey(), explicitTipo = null) {
  const resolved = resolveEffectiveLineHorarios(codLinea, dayKey, explicitTipo);
  if (!Array.isArray(branches) || branches.length === 0 || !resolved.horariosFile) {
    return { model: null, resolved };
  }
  const model = buildLineScheduleModel(Number(codLinea), branches, resolved.horariosFile, resolved.tipoDia);
  return { model, resolved };
}

function getScheduleAssetsSig() {
  return `${state.routeBranchesCache.size}:${state.horariosArchiveCache.size}:${state.liveHorariosSig || ''}`;
}

/**
 * Builds a fast, zero-network synchronous schedule service resolver for pattern analysis and Ficha 14d.
 * Uses local static horarios/<cod>.json + recorridos/<cod>.json cached in memory:
 *  - Tier 4 (confidence 4): live 1-to-1 Hungarian match (`matchFreeFleetUnitsToModel`) on todayKey
 *  - Tier 3 (confidence 3): exact validated `tripKey` lookup in `model.tripByKey`
 *  - Tier 2 (confidence 2): spatial-temporal GPS + bandera + desvío match (`resolveUnitScheduleMeta`)
 */
function buildPatternServiceResolver({ liveUnits = [], todayKey = getArgentinaDayKey(), nowSec = getArgentinaSecOfDay() } = {}) {
  const effToday = /^\d{4}-\d{2}-\d{2}$/.test(String(todayKey || '')) ? todayKey : getArgentinaDayKey();
  const effNowSec = nowSec > 0 ? nowSec : getArgentinaSecOfDay();
  const modelCache = new Map(); // `${cod}:${dayKey}` -> model | null
  const liveMatchCache = new Map(); // cod -> Map(coche -> meta)

  const liveByLine = new Map();
  for (const u of Array.isArray(liveUnits) ? liveUnits : []) {
    const cod = Number(u?.codigoLinea);
    const car = String(u?.identificadorCoche || u?.coche || '').trim().toUpperCase();
    if (!cod || !car) continue;
    if (!liveByLine.has(cod)) liveByLine.set(cod, []);
    liveByLine.get(cod).push({
      ...u,
      coche: car,
      identificadorCoche: car,
      lat: u.rawLat ?? u.lat ?? u.lastLat ?? null,
      lng: u.rawLng ?? u.lng ?? u.lastLng ?? null,
      bandera: u.realBandera || u.descripcionBandera || u.bandera || u.lastBandera || '',
      ultimaFechaHoraGPS: u.ultimaFechaHoraGPS || u.ultimaGps || u.lastGps || '',
      desvioRaw: u.desvio?.raw || u.desvioRaw || u.lastDesvioRaw || '',
      desvioSec: Number(u.desvio?.seconds ?? u.desvioSec ?? u.lastDesvioSec) || 0,
      enLineaAhora: true
    });
  }

  const getModel = (cod, dayKey) => {
    const num = Number(cod);
    if (!num) return null;
    const dk = /^\d{4}-\d{2}-\d{2}$/.test(String(dayKey || '')) ? dayKey : effToday;
    const key = `${num}:${dk}`;
    if (modelCache.has(key)) return modelCache.get(key);
    const branches = state.routeBranchesCache.get(num) || [];
    if (!branches.length || !state.horariosArchiveCache.has(num)) {
      modelCache.set(key, null);
      return null;
    }
    const { model } = buildEffectiveLineScheduleModel(num, branches, dk);
    modelCache.set(key, model || null);
    return model || null;
  };

  const getLiveMatches = (cod, model) => {
    const num = Number(cod);
    if (liveMatchCache.has(num)) return liveMatchCache.get(num);
    const units = liveByLine.get(num) || [];
    const matched =
      model && units.length > 0
        ? matchFreeFleetUnitsToModel(model, units, effNowSec, state.lastRealGpsByUnit)
        : new Map();
    liveMatchCache.set(num, matched);
    return matched;
  };

  const formatMeta = (meta, confidence) => {
    if (!meta || !Number(meta.serviceNumber)) return null;
    const bi = meta.blockInfo || null;
    return {
      serviceNumber: Number(meta.serviceNumber),
      turnoIndex: Number(meta.turnoIndex || bi?.turnoIndex) || 0,
      startHHMM: String(meta.startHHMM || (bi?.startSec != null ? formatSecHHMM(bi.startSec) : '') || '').trim(),
      endHHMM: String(meta.endHHMM || (bi?.endSec != null ? formatSecHHMM(bi.endSec) : '') || '').trim(),
      isCortado: Boolean(meta.isCortado || bi?.isCortado),
      resumesFromCortado: Boolean(meta.resumesFromCortado || bi?.resumesFromCortado),
      tripKey: String(meta.tripKey || '').trim(),
      confidence
    };
  };

  return function resolveUnitServiceForDay(codLinea, dayKey, obs = {}) {
    const num = Number(codLinea);
    if (!num) return null;
    const dk = /^\d{4}-\d{2}-\d{2}$/.test(String(dayKey || '')) ? dayKey : effToday;
    const model = getModel(num, dk);
    if (!model) return null;

    const car = String(obs.coche || obs.identificadorCoche || '').trim().toUpperCase();
    const isToday = dk === effToday;

    // Tier 4: Live global Hungarian match on effToday (matches the live map 100%!)
    if (isToday && car) {
      const liveMap = getLiveMatches(num, model);
      const liveMeta = liveMap.get(car);
      if (liveMeta?.serviceNumber) {
        const liveUnit = (liveByLine.get(num) || []).find((u) => u.coche === car);
        const obsLeg = String(obs.choferLegajo || '').trim().toUpperCase();
        const liveLeg = String(liveUnit?.choferLegajo || '').trim().toUpperCase();
        const obsNom = String(obs.choferNombre || '').trim().toUpperCase();
        const liveNom = String(liveUnit?.choferNombre || '').trim().toUpperCase();
        const sameDriver =
          (!obsLeg && !obsNom) ||
          (obsLeg && liveLeg && obsLeg === liveLeg) ||
          (!obsLeg && !liveLeg && obsNom && liveNom && obsNom === liveNom);
        if (sameDriver) {
          return formatMeta(liveMeta, 4);
        }
      }
    }

    const gpsRaw = String(obs.ultimaGps || obs.lastGps || obs.ultimaFechaHoraGPS || '').trim();
    const gpsClock = parseGpsStampSecOfDay(gpsRaw);
    const seenMs = Number(obs.lastSeenAt) || 0;
    const seenClock =
      seenMs > 0
        ? (() => {
            const art = new Date(seenMs - 3 * 3600_000);
            return art.getUTCHours() * 3600 + art.getUTCMinutes() * 60 + art.getUTCSeconds();
          })()
        : null;
    const evalSec = gpsClock !== null ? gpsClock : seenClock !== null ? seenClock : isToday ? effNowSec : 12 * 3600;

    // Tier 3: Exact validated tripKey lookup (only when consistent with obs clock, never stale cross-day tripKey!)
    const tk = String(obs.tripKey || obs.lastTripKey || '').trim();
    if (tk && model.tripByKey?.has(tk)) {
      const tr = model.tripByKey.get(tk);
      const bi = tr?.blockInfo || (tr?.blockId ? model.blockInfoById?.get(tr.blockId) : null);
      if (tr && bi) {
        const evalSvcSec = evalSec < 3 * 3600 ? evalSec + 86400 : evalSec;
        const fitsClock = evalSvcSec >= tr.startSec - 25 * 60 && evalSvcSec <= tr.endSec + 35 * 60;
        if (fitsClock || (gpsClock === null && seenClock === null)) {
          return formatMeta(
            {
              tripKey: tr.tripKey,
              blockInfo: bi,
              serviceNumber: bi.serviceNumber,
              turnoIndex: bi.turnoIndex,
              isCortado: bi.isCortado,
              resumesFromCortado: bi.resumesFromCortado,
              startHHMM: formatSecHHMM(bi.startSec),
              endHHMM: formatSecHHMM(bi.endSec)
            },
            3
          );
        }
      }
    }

    // Tier 2: Spatial-temporal projection against day's schedule model (strips any stale lastServiceNum!)
    const lat = parseFloat(obs.lat ?? obs.lastLat);
    const lng = parseFloat(obs.lng ?? obs.lastLng);
    const hasCoords = Number.isFinite(lat) && Number.isFinite(lng) && (Math.abs(lat) > 0.01 || Math.abs(lng) > 0.01);
    if (!hasCoords) return null;
    const resolved = resolveUnitScheduleMeta(
      model,
      {
        coche: car,
        lat,
        lng,
        bandera: obs.bandera || obs.lastBandera || '',
        ultimaFechaHoraGPS: gpsRaw,
        desvioRaw: obs.desvioRaw || obs.lastDesvioRaw || '',
        desvioSec: Number(obs.desvioSec ?? obs.lastDesvioSec) || 0,
        lastSeenAt: seenMs,
        enLineaAhora: Boolean(isToday && obs.enLineaAhora),
        vistoHoy: isToday
      },
      evalSec,
      isToday && obs.enLineaAhora ? state.lastRealGpsByUnit : null
    );
    return formatMeta(resolved, 2);
  };
}

function computeLiveHorariosSig(daysObj = {}) {
  let parts = [];
  for (const dk of Object.keys(daysObj || {}).sort()) {
    const lMap = daysObj[dk]?.lineas || {};
    let n = 0;
    for (const l of Object.values(lMap)) {
      for (const arr of Object.values(l?.stops || {})) n += Array.isArray(arr) ? arr.length : 0;
      n += Number(l?.windowsScanned) || 0;
    }
    parts.push(`${dk}:${n}:${daysObj[dk]?.updatedAt || 0}`);
  }
  return parts.join('|');
}

function applyLiveHorariosSnapshot(snapshot, { refreshActiveViews = false } = {}) {
  if (!snapshot || typeof snapshot !== 'object') return false;
  const days = snapshot.days && typeof snapshot.days === 'object' ? snapshot.days : {};
  const nextSig = computeLiveHorariosSig(days);
  state.liveHorariosDays = days;
  if (snapshot.meta) state.liveHorariosMeta = snapshot.meta;
  if (nextSig === state.liveHorariosSig) return false;
  state.liveHorariosSig = nextSig;

  // Invalidate derived caches so all views immediately pick up newly scanned SOAP timetables
  eventsLineModelCache.clear();
  state.horariosByLineCache.clear();
  if (state.flotaView?.serviceDayCache instanceof Map) {
    state.flotaView.serviceDayCache.clear();
  }

  if (refreshActiveViews) {
    if (state.drill.step === 'flota' && state.drill.linea) {
      computeLineScheduledFleetSummary(state.drill.linea.codigo).then((summary) => {
        if (state.drill.step === 'flota' && state.flotaView && summary) {
          state.flotaView.schedSummary = summary;
          renderLineFlotaView();
        }
      });
    }
    if (state.eventsModalOpen) {
      renderEventsTimeline({ preserveScroll: true });
    }
    if (state.allFleetMode && Array.isArray(state.allFleetBuses) && state.allFleetBuses.length > 0) {
      enrichCityFleetWithSchedules(state.allFleetBuses, getArgentinaSecOfDay(), getArgentinaTodayTipo());
    }
  }
  systemDayTipoCache.clear();
  return true;
}

const systemDayTipoCache = new Map(); // `${dayKey}:${sig}:${archCount}` -> { tipo, tipoLabel, isOverride }

function resolveSystemDayTipo(dayKey) {
  const calInfo = getCalendarTipoDiaWithHolidays(dayKey);
  const calTipo = calInfo.tipo;
  const holiday = calInfo.holiday;
  const defaultLabel = holiday
    ? `${calTipo === 'sabado' ? 'Sábado' : 'Feriado'} · ${holiday.name}`
    : calTipo === 'domingo'
      ? 'Domingo'
      : calTipo === 'sabado'
        ? 'Sábado'
        : calTipo === 'vacaciones'
          ? 'Vacaciones'
          : 'Lun–Vie';
  const dayData = state.liveHorariosDays?.[dayKey];
  if (!dayData || !dayData.lineas) {
    return { tipo: calTipo, tipoLabel: defaultLabel, isOverride: Boolean(holiday), holiday };
  }
  const cacheKey = `${dayKey}:${state.liveHorariosSig}:${state.horariosArchiveCache.size}`;
  if (systemDayTipoCache.has(cacheKey)) return systemDayTipoCache.get(cacheKey);

  const votes = { domingo: 0, sabado: 0, habil: 0, vacaciones: 0, custom: 0 };
  let evaluated = 0;
  let overrideVotes = 0;

  for (const [codStr, liveLine] of Object.entries(dayData.lineas)) {
    const cod = Number(codStr);
    const arch = state.horariosArchiveCache.get(cod);
    if (!arch) continue;
    const res = resolveLiveHorariosForDay(arch, liveLine, calTipo, dayKey);
    if (res.mode === 'archive' || res.mode === 'archive-pending') continue;
    evaluated++;
    const bucket = String(res.tipoDia).startsWith('live_') ? 'custom' : res.tipoDia;
    if (votes[bucket] !== undefined) votes[bucket]++;
    if (res.isLiveOverride) overrideVotes++;
  }

  let result = { tipo: calTipo, tipoLabel: defaultLabel, isOverride: Boolean(holiday), holiday };
  if (evaluated > 0 && overrideVotes > 0 && (overrideVotes >= 2 || overrideVotes / evaluated >= 0.5)) {
    let bestBucket = calTipo;
    let bestCount = votes[calTipo] || 0;
    for (const [b, cnt] of Object.entries(votes)) {
      if (cnt > bestCount) {
        bestCount = cnt;
        bestBucket = b;
      }
    }
    if (bestBucket !== calTipo) {
      const label =
        bestBucket === 'domingo'
          ? holiday
            ? `Feriado · ${holiday.name}`
            : 'Domingo / Feriado'
          : bestBucket === 'sabado'
            ? holiday
              ? `Sábado · ${holiday.name}`
              : 'Sábado / Feriado'
            : bestBucket === 'vacaciones'
              ? 'Vacaciones'
              : bestBucket === 'custom'
                ? 'Horario especial'
                : 'Lun–Vie';
      result = { tipo: bestBucket, tipoLabel: label, isOverride: true, holiday };
    }
  }
  systemDayTipoCache.set(cacheKey, result);
  return result;
}

async function syncLiveHorariosSilent({ refreshActiveViews = true } = {}) {
  try {
    const cached = await api.getLiveHorariosCached();
    if (cached?.days && Object.keys(cached.days).length > 0) {
      applyLiveHorariosSnapshot(cached, { refreshActiveViews: false });
    }
    const res = await api.horariosLive({ all: true });
    if (res?.data) {
      applyLiveHorariosSnapshot(res.data, { refreshActiveViews });
    }
  } catch {
    // Non-fatal: archived timetables remain available
  }
}

async function syncFleetMemory(lineCodes, { force = false, stopId = '' } = {}) {
  const nowMs = Date.now();
  const sameStop = !stopId || state.fleetMemory?.stopSnapshot?.idParada === stopId;
  if (!force && sameStop && nowMs - state.fleetMemoryLastFetchMs < 45000 && state.fleetMemory.trips.length > 0) {
    return state.fleetMemory;
  }
  state.fleetMemoryLastFetchMs = nowMs;
  const mem = await api.getFleetMemory(lineCodes, stopId).catch(() => null);
  if (mem) {
    state.fleetMemory = mem;
  }
  return state.fleetMemory;
}

/**
 * Maintains an internal multi-point GPS position trail (up to 8 spatially distinct moving fixes)
 * plus penultimate/latest fixes and route-aligned `confirmedDir` per physical bus unit.
 * Hydrates from server `FleetMemory` (`gpsTrail` + `dirBandera`) on cold start so direction
 * relative to the route polyline is known from Poll #1 and remains rock-steady through red lights.
 */
const MAX_UNIT_TRAIL_POINTS = 8;
const UNIT_TRAIL_MAX_AGE_MS = 12 * 60 * 1000;

function recordUnitGpsFix(baseId, codLinea, coche, lat, lng, gpsRaw, now = Date.now(), extraServerTrail = null) {
  const gpsMs = parseGpsTimestampMs(gpsRaw);
  const curFix = { lat, lng, gpsMs, ts: now };
  let hist = state.lastRealGpsByUnit.get(baseId);

  const pushToTrail = (trail, fix) => {
    if (!fix || typeof fix.lat !== 'number' || typeof fix.lng !== 'number') return;
    if (Number.isNaN(fix.lat) || Number.isNaN(fix.lng) || (fix.lat === 0 && fix.lng === 0)) return;
    const last = trail[trail.length - 1];
    if (!last) {
      trail.push(fix);
      return;
    }
    const moved = distanceMeters(last.lat, last.lng, fix.lat, fix.lng) || 0;
    // Update stationary point in place so traffic-light waits NEVER evict earlier moving trail points!
    if (moved < 10) {
      if ((fix.gpsMs ?? fix.ts) >= (last.gpsMs ?? last.ts)) {
        trail[trail.length - 1] = { ...last, gpsMs: fix.gpsMs ?? last.gpsMs, ts: Math.max(last.ts || 0, fix.ts || 0) };
      }
      return;
    }
    trail.push(fix);
    const refT = fix.gpsMs ?? fix.ts ?? now;
    while (trail.length > MAX_UNIT_TRAIL_POINTS) trail.shift();
    while (trail.length > 2 && refT - (trail[0].gpsMs ?? trail[0].ts ?? refT) > UNIT_TRAIL_MAX_AGE_MS) {
      trail.shift();
    }
  };

  if (!hist || !hist.latest) {
    // Cold-start hydration from central FleetMemory / /api/flota-activa gpsTrail (multi-point trail + confirmed direction)
    const initTrail = [];
    let memPrev = null;
    let initConfirmedDir = null;

    const memUnit =
      coche && Array.isArray(state.fleetMemory?.units)
        ? state.fleetMemory.units.find(
            (u) => Number(u.codigoLinea) === Number(codLinea) && String(u.coche || '').trim() === coche
          )
        : null;
    const combinedServerTrail = [
      ...(Array.isArray(extraServerTrail) ? extraServerTrail : []),
      ...(Array.isArray(memUnit?.gpsTrail) ? memUnit.gpsTrail : [])
    ];
    if (combinedServerTrail.length > 0 || memUnit) {
      const refMs = gpsMs ?? now;
      const sortedPts = combinedServerTrail
        .map((pt) => ({
          lat: Number(Array.isArray(pt) ? pt[0] : pt?.lat),
          lng: Number(Array.isArray(pt) ? pt[1] : pt?.lng),
          gpsMs: Number(Array.isArray(pt) ? pt[2] : pt?.gpsMs) || null
        }))
        .filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng) && (p.lat !== 0 || p.lng !== 0))
        .sort((a, b) => (a.gpsMs || 0) - (b.gpsMs || 0));

      for (const p of sortedPts) {
        if (p.gpsMs && refMs - p.gpsMs > UNIT_TRAIL_MAX_AGE_MS) continue;
        if (p.gpsMs && gpsMs && p.gpsMs >= gpsMs - 2000) continue;
        pushToTrail(initTrail, { lat: p.lat, lng: p.lng, gpsMs: p.gpsMs, ts: p.gpsMs || memUnit?.updatedAt || now });
      }

      // Fallback single point if server doesn't have gpsTrail yet
      if (initTrail.length === 0 && memUnit && typeof memUnit.lat === 'number' && typeof memUnit.lng === 'number') {
        const mMs = parseGpsTimestampMs(memUnit.ultimaGps);
        if (mMs && gpsMs && gpsMs - mMs >= 4000 && gpsMs - mMs <= UNIT_TRAIL_MAX_AGE_MS) {
          pushToTrail(initTrail, { lat: memUnit.lat, lng: memUnit.lng, gpsMs: mMs, ts: memUnit.updatedAt || mMs });
        }
      }

      if (initTrail.length > 0) {
        const lastServer = initTrail[initTrail.length - 1];
        const ageSec = gpsMs && lastServer.gpsMs ? (gpsMs - lastServer.gpsMs) / 1000 : 30;
        if (ageSec >= 3 && ageSec <= 180) memPrev = lastServer;
      }

      if (memUnit?.dirBandera && memUnit.updatedAt && now - memUnit.updatedAt <= 3.5 * 60 * 1000) {
        initConfirmedDir = {
          bandera: String(memUnit.dirBandera).trim(),
          confidence: 0.72,
          gpsMs: parseGpsTimestampMs(memUnit.ultimaGps),
          ts: memUnit.updatedAt,
          fromServer: true
        };
      }
    }

    pushToTrail(initTrail, curFix);
    const prevMovingCand =
      initTrail.length >= 2 ? initTrail[initTrail.length - 2] : memPrev;
    const movedMem = prevMovingCand ? distanceMeters(prevMovingCand.lat, prevMovingCand.lng, lat, lng) || 0 : 0;

    hist = {
      latest: curFix,
      prev: memPrev,
      prevMoving: prevMovingCand && movedMem >= 18 ? prevMovingCand : null,
      trail: initTrail,
      confirmedDir: initConfirmedDir,
      lastGoodDesvio: null
    };
    state.lastRealGpsByUnit.set(baseId, hist);
  } else {
    if (!Array.isArray(hist.trail)) hist.trail = [hist.latest];
    const movedFromLatest = distanceMeters(hist.latest.lat, hist.latest.lng, lat, lng) || 0;
    const gpsDeltaSec =
      gpsMs !== null && hist.latest.gpsMs !== null ? (gpsMs - hist.latest.gpsMs) / 1000 : null;
    const isNewerFix =
      (gpsDeltaSec !== null && gpsDeltaSec >= 3) ||
      (gpsDeltaSec === null && movedFromLatest >= 10);

    if (isNewerFix) {
      hist.prev = hist.latest;
      if (movedFromLatest >= 20) {
        hist.prevMoving = hist.latest;
      }
      hist.latest = curFix;
      pushToTrail(hist.trail, curFix);
    } else if (gpsDeltaSec === null || gpsDeltaSec >= -2) {
      hist.latest.ts = now;
      if (hist.trail.length > 0) hist.trail[hist.trail.length - 1].ts = now;
    }
  }

  // Continuously update confirmed direction relative to the line's route polylines from the multi-point trail
  const branches = state.routeBranchesCache.get(Number(codLinea)) || [];
  if (branches.length > 0) {
    const dir = resolveTrailDirection(hist, branches, { currentFix: curFix });
    if (dir && dir.source === 'trail' && dir.bandera) {
      hist.confirmedDir = {
        bandera: dir.bandera,
        branchIndex: dir.index,
        confidence: dir.confidence,
        along: dir.along,
        gpsMs,
        ts: now,
        fromServer: false
      };
    } else if (!dir && hist.confirmedDir) {
      // Clear stale/completed confirmed direction once bus reaches terminal or ages out
      hist.confirmedDir = null;
    }
  }

  const candHeading = hist.prevMoving || hist.prev;
  const headingPrevFix =
    candHeading && (distanceMeters(candHeading.lat, candHeading.lng, lat, lng) || 0) >= 20
      ? candHeading
      : null;

  const prevGpsFix =
    hist.prev && (hist.prev.gpsMs === null || gpsMs === null || hist.prev.gpsMs < gpsMs - 2000)
      ? hist.prev
      : null;

  return { headingPrevFix, prevGpsFix, gpsHist: hist, confirmedDir: hist.confirmedDir || null };
}

function normalizeArrivals(rawList, stopId, stopCoords) {
  const seenCounts = new Map();
  const primaryRouteByBaseId = new Map();
  const primaryBusByBaseId = new Map();
  const now = Date.now();

  // Sort by ascending ETA first so the 1st occurrence (`occ === 1`) of any coche is ALWAYS its earliest arrival,
  // and any subsequent occurrence (`occ > 1`) is cleanly linked as `Sig. vuelta`!
  const sortedRaw = [...(rawList || [])].sort(
    (a, b) => (parseEtaMinutes(a.tiempoRestanteArribo).minutes ?? 999) - (parseEtaMinutes(b.tiempoRestanteArribo).minutes ?? 999)
  );

  return sortedRaw.map((a) => {
    const lineName = (a.descripcionLinea || '').trim() || `L${a.codigoLinea}`;
    const coche = String(a.identificadorCoche || '').trim();
    const baseId = coche ? `${a.codigoLinea}-c${coche}` : `${a.codigoLinea}-${lineName}`;
    const occ = (seenCounts.get(baseId) || 0) + 1;
    seenCounts.set(baseId, occ);
    const key = occ > 1 ? `${baseId}-${occ}` : baseId;
    const isLiveNextLap = Boolean(coche && occ > 1);
    const primaryBus = isLiveNextLap ? primaryBusByBaseId.get(baseId) || null : null;

    const lat = parseFloat(a.latitud);
    const lng = parseFloat(a.longitud);
    const validPos = !Number.isNaN(lat) && !Number.isNaN(lng) && lat !== 0 && lng !== 0;

    const eta = parseEtaMinutes(a.tiempoRestanteArribo);
    const straightDist =
      validPos && stopCoords ? distanceMeters(lat, lng, stopCoords.lat, stopCoords.lng) : null;
    const desvio = primaryBus?.desvio || parseDesvioHorario(a.desvioHorario);
    const chofer = parseChoferInfo(a.identificadorChofer, a.choferNombre, a.choferLegajo);
    const gpsRaw = primaryBus?.ultimaFechaHoraGPS || String(a.ultimaFechaHoraGPS || '').trim();
    const gpsTimeOnly = primaryBus?.gpsTimeOnly || formatGpsTimeOnly(gpsRaw);
    const gpsMs = parseGpsTimestampMs(gpsRaw);

    let headingPrevFix = null;
    let prevGpsFix = null;
    let gpsHist = null;
    let confirmedDir = null;
    if (validPos && !isLiveNextLap) {
      const rec = recordUnitGpsFix(baseId, a.codigoLinea, coche, lat, lng, gpsRaw, now);
      headingPrevFix = rec.headingPrevFix;
      prevGpsFix = rec.prevGpsFix;
      gpsHist = rec.gpsHist;
      confirmedDir = rec.confirmedDir;
    } else if (validPos) {
      const hist = state.lastRealGpsByUnit.get(baseId);
      headingPrevFix = hist?.prevMoving || hist?.prev || null;
      prevGpsFix = hist?.prev || null;
      gpsHist = hist || null;
      confirmedDir = hist?.confirmedDir || null;
    }

    const branches = state.routeBranchesCache.get(a.codigoLinea) || [];

    const draftBus = {
      lat: primaryBus?.lat ?? (validPos ? lat : null),
      lng: primaryBus?.lng ?? (validPos ? lng : null),
      gpsMs,
      descripcionBandera: (a.descripcionBandera || a.descripcionCortaBandera || 'Servicio urbano').trim(),
      eta
    };

    const trajectory =
      draftBus.lat !== null && draftBus.lng !== null && stopCoords
        ? resolveBusTrajectory(draftBus, stopId, stopCoords, branches, gpsHist || headingPrevFix)
        : null;

    const routeMeters = trajectory ? trajectory.totalMeters : straightDist;
    if (!isLiveNextLap && typeof routeMeters === 'number') {
      primaryRouteByBaseId.set(baseId, routeMeters);
    }
    const primaryRem = primaryRouteByBaseId.get(baseId);
    const nextLapExtraMeters =
      isLiveNextLap && typeof routeMeters === 'number' && typeof primaryRem === 'number'
        ? Math.max(0, routeMeters - primaryRem)
        : 0;
    const etaSec = eta.minutes <= 0 ? 45 : eta.minutes * 60;

    const built = {
      key,
      codigoLinea: a.codigoLinea,
      descripcionLinea: lineName,
      descripcionBandera: draftBus.descripcionBandera,
      descripcionCartelBandera: (a.descripcionCartelBandera || a.descripcionCortaBandera || '').trim(),
      tiempoRaw: a.tiempoRestanteArribo || '',
      eta,
      hasOfficialSoapEta: Boolean(!a.esExtendido && a.tiempoRestanteArribo && eta.valid),
      etaSecondsRemaining: etaSec,
      esAdaptado: Boolean(a.esAdaptado || primaryBus?.esAdaptado),
      esLleno: a.esLleno === true,
      esExtendido: Boolean(a.esExtendido),
      viaParada: a.viaParada || null,
      turnoProgramado: null,
      serviceNumber: null,
      lapNumber: null,
      isCortadoBlock: false,
      nextLapStopTime: null,
      lat: draftBus.lat,
      lng: draftBus.lng,
      prevGpsFix,
      gpsTrail: Array.isArray(gpsHist?.trail) ? gpsHist.trail.slice() : null,
      confirmedDirectionBandera: trajectory?.confirmedDirectionBandera || confirmedDir?.bandera || '',
      directionSource: trajectory?.directionSource || (confirmedDir ? 'persisted' : 'eta'),
      distanceMeters: straightDist,
      routeMeters,
      proximityPct: computeProximityPercent(eta.minutes, routeMeters),
      identificadorCoche: coche,
      choferNombre: primaryBus?.choferNombre || chofer.nombre,
      choferLegajo: primaryBus?.choferLegajo || chofer.legajo,
      choferRaw: primaryBus?.choferRaw || chofer.raw,
      desvio,
      ultimaFechaHoraGPS: gpsRaw,
      gpsTimeOnly,
      trajectory,
      isPredicted: false,
      isNextLap: isLiveNextLap,
      nextLapOfKey: isLiveNextLap ? baseId : null,
      nextLapSourceLive: isLiveNextLap,
      nextLapExtraMeters,
      isOppositeLeg: Boolean(trajectory?.isOppositeLeg),
      isNextCycle: Boolean(trajectory?.isNextCycle || isLiveNextLap),
      realBandera: primaryBus?.realBandera || trajectory?.realBandera || draftBus.descripcionBandera,
      realBanderaColor: primaryBus?.realBanderaColor || trajectory?.realBanderaColor || getLineColor(lineName)
    };
    if (!isLiveNextLap) primaryBusByBaseId.set(baseId, built);
    return built;
  });
}

// Smooth ~20fps kinematic simulation loop (zero DOM rebuilds, zero querySelector scans, pauses during map pan!)
function syncSimCardsDom() {
  if (!state.horariosOpen && arrivalRowCache.size > 0) {
    for (let i = 0; i < state.arribos.length; i++) {
      const bus = state.arribos[i];
      const row = arrivalRowCache.get(bus.key);
      if (!row || !row._refs) continue;
      const r = row._refs;

      const etaDisp = bus.eta.display;
      const etaUnit = bus.eta.unit || 'aprox';
      const etaCls = `eta-block eta-${bus.eta.urgency}`;
      const etaChanged = r.etaVal.textContent !== etaDisp;
      if (etaChanged) r.etaVal.textContent = etaDisp;
      if (r.etaUnit.textContent !== etaUnit) r.etaUnit.textContent = etaUnit;
      if (r.etaBlock.className !== etaCls) r.etaBlock.className = etaCls;

      const distMeters = bus.routeMeters ?? bus.distanceMeters;
      if (distMeters !== null && distMeters !== undefined) {
        const distTxt = `${formatDistance(distMeters)} · ${formatBlocks(distMeters)} c.`;
        if (r.distVal.textContent !== distTxt) r.distVal.textContent = distTxt;
      }

      const prettyBandera = formatBanderaName(bus.realBandera || bus.descripcionBandera || '');
      if (prettyBandera && r.banderaTxt.textContent !== prettyBandera) {
        r.banderaTxt.textContent = prettyBandera;
        r.banderaWrap.title = prettyBandera;
      }
      if (bus.realBanderaColor && r.lastDirColor !== bus.realBanderaColor) {
        r.banderaDot.style.background = bus.realBanderaColor;
        r.lastDirColor = bus.realBanderaColor;
      }
      if (etaChanged && r.mainBtn) {
        const spoken = buildArrivalAriaLabel(bus);
        if (r.lastAriaLabel !== spoken) {
          r.mainBtn.setAttribute('aria-label', spoken);
          r.lastAriaLabel = spoken;
        }
      }
    }
  }

  if (state.inspectorOpen && state.selectedBusKey) {
    const focused = getCurrentlySelectedBus();
    if (focused) updateInspectorFields(focused);
  }

  // Sincronizar barra Uber y notificaciones Android desde Simulación EN VIVO (avance suave y continuo)
  if (state.activeStop && state.arribos.length > 0) {
    uiExtras?.updateLiveTripFromArrivals(state.arribos, state.activeStop, { fromSimTick: true });
    if (isNative && state.simulateMode && state.armedAlerts.size > 0) {
      const nowMs = Date.now();
      if (!syncSimCardsDom._lastWatchSimPushMs || nowMs - syncSimCardsDom._lastWatchSimPushMs >= 2600) {
        syncSimCardsDom._lastWatchSimPushMs = nowMs;
        for (const line of state.armedAlerts) {
          const bus = findPrimaryBusForLine(line);
          if (bus && bus.eta?.valid) {
            upsertNativeWatchAlert(buildNativeWatchPayloadForLine(state.activeStop, line, bus));
          }
        }
      }
    }
  }
}

function startSimLoop() {
  if (simRafId !== null) return;
  simLastFrameMs = performance.now();
  simLastDomMs = simLastFrameMs;
  let simLastFollowMs = simLastFrameMs;

  const frame = (now) => {
    const hasStopWork = Boolean(state.activeStop && state.arribos.length > 0 && !state.trackedUnit);
    const hasCityWork = Boolean(state.allFleetMode && state.allFleetBuses.length > 0);
    const hasTrackedWork = Boolean(state.trackedUnit?.buses?.length > 0);
    if (!state.simulateMode || (!state.activeStop && !state.allFleetMode && !hasTrackedWork)) {
      simRafId = null;
      return;
    }
    const elapsedMs = now - simLastFrameMs;
    // Native display refresh rate (60fps / 120fps) for ultra-fluid map marker motion
    if (elapsedMs >= 4 && (hasStopWork || hasCityWork || hasTrackedWork)) {
      const dtSec = Math.min(0.1, elapsedMs / 1000);
      simLastFrameMs = now;

      const shouldSyncDom = now - simLastDomMs >= 1000;
      const shouldFollow = now - simLastFollowMs >= 350;

      if (hasStopWork) {
        busSimulator.step(dtSec, state.arribos, { updateEta: shouldSyncDom });
        if (state.driverMode.active) {
          for (let i = 0; i < state.arribos.length; i += 1) applyDriverPhoneGpsOverrideToBus(state.arribos[i]);
        }
        if (!transitMap.isInteracting) {
          transitMap.moveBusPositionsFast(state.arribos);
        }
      }
      if (hasTrackedWork) {
        stepCityFleetSim(dtSec, state.trackedUnit.buses);
        if (state.driverMode.active) {
          for (let i = 0; i < state.trackedUnit.buses.length; i += 1) {
            applyDriverPhoneGpsOverrideToBus(state.trackedUnit.buses[i]);
          }
        }
        if (!transitMap.isInteracting) {
          transitMap.moveBusPositionsFast(state.trackedUnit.buses);
        }
      }
      if (hasCityWork) {
        stepCityFleetSim(dtSec, state.allFleetBuses);
        if (state.driverMode.active) {
          for (let i = 0; i < state.allFleetBuses.length; i += 1) {
            applyDriverPhoneGpsOverrideToBus(state.allFleetBuses[i]);
          }
        }
        if (!transitMap.isInteracting) {
          transitMap.moveAllFleetPositionsFast(state.allFleetBuses);
        }
      }

      if (shouldFollow) {
        simLastFollowMs = now;
        if (state.followSelectedBus && state.selectedBusKey && !transitMap.isInteracting && !state.driverMode.ledOpen) {
          const followed = getCurrentlySelectedBus();
          if (followed && !followed.driverModeActive) transitMap.followBus(followed);
        }
      }

      if (shouldSyncDom) {
        simLastDomMs = now;
        if (hasStopWork) {
          syncSimCardsDom();
        } else if (state.inspectorOpen && state.selectedBusKey) {
          const focused = getCurrentlySelectedBus();
          if (focused) updateInspectorFields(focused);
        }
      }
    }
    simRafId = requestAnimationFrame(frame);
  };

  simRafId = requestAnimationFrame(frame);
}

function stopSimLoop() {
  if (simRafId !== null) {
    cancelAnimationFrame(simRafId);
    simRafId = null;
  }
}

function renderLineFilters() {
  // Always keep every known line for this stop selectable in the strip (preserving horizontal scroll!)
  const lineEntries =
    state.stopLinesList.length > 0
      ? state.stopLinesList
      : Array.from(new Map(state.arribos.map((a) => [a.codigoLinea, { codigo: a.codigoLinea, descripcion: a.descripcionLinea }])).values());

  const sig = lineEntries.map((l) => `${l.codigo}:${l.descripcion}`).join('|');

  if (sig !== filterStripSig || el.lineFilterStrip.children.length === 0) {
    filterStripSig = sig;
    let html = `
      <button type="button" class="filter-chip" data-line="ALL" data-cod="000" aria-pressed="true" aria-label="Mostrar todas las líneas" style="--chip-color:#38bdf8">
        Todas
      </button>
    `;
    for (const item of lineEntries) {
      const line = item.descripcion;
      const color = getLineColor(line);
      html += `
        <button type="button" class="filter-chip" data-line="${escapeHtml(line)}" data-cod="${item.codigo}" aria-pressed="false" style="--chip-color:${color}">
          <span class="chip-dot" aria-hidden="true"></span>
          <span>${escapeHtml(line)}</span>
          <span class="chip-count"></span>
        </button>
      `;
    }
    el.lineFilterStrip.innerHTML = html;
  }

  // Fast in-place count and active-state patch (zero innerHTML teardown, preserves scrollLeft)
  const countsByLine = new Map();
  for (const a of state.arribos) {
    countsByLine.set(a.descripcionLinea, (countsByLine.get(a.descripcionLinea) || 0) + 1);
  }

  const chips = el.lineFilterStrip.children;
  for (let i = 0; i < chips.length; i++) {
    const chip = chips[i];
    const line = chip.dataset.line;
    const isActive = state.filterLine === line;
    chip.classList.toggle('active', isActive);
    chip.setAttribute('aria-pressed', String(isActive));
    if (line === 'ALL') {
      chip.setAttribute(
        'aria-label',
        `Mostrar todas las líneas, ${state.arribos.length} ${state.arribos.length === 1 ? 'unidad' : 'unidades'}`
      );
    } else {
      const count = countsByLine.get(line) || 0;
      const countEl = chip.querySelector('.chip-count');
      if (countEl) {
        const txt = (isActive || state.filterLine === 'ALL') && count > 0 ? ` (${count})` : '';
        if (countEl.textContent !== txt) countEl.textContent = txt;
      }
      chip.setAttribute(
        'aria-label',
        `Filtrar línea ${line}${count > 0 ? `, ${count} ${count === 1 ? 'unidad' : 'unidades'}` : ''}`
      );
    }
  }
}

async function handleLineFilterClick(e) {
  const chip = e.target.closest('.filter-chip');
  if (!chip || !el.lineFilterStrip.contains(chip)) return;

  const selectedLine = chip.dataset.line;
  const selectedCod = chip.dataset.cod;
  if (selectedLine === state.filterLine) return;

  closeBusInspector();
  state.filterLine = selectedLine;
  if (selectedLine === 'ALL') {
    state.focusedLineCode = null;
    state.codLineaQuery = '000';
  } else {
    state.focusedLineCode = Number(selectedCod) || null;
    state.codLineaQuery = String(selectedCod);
  }

  updateStopHeaderUI();
  renderLineFilters();

  // Immediately hide non-selected lines from Leaflet (zero ghost markers!)
  transitMap.updateBuses(state.arribos, {
    filterLine: state.filterLine,
    selectedBusKey: null,
    simulateMode: state.simulateMode
  });

  if (state.focusedLineCode) {
    showToast(`Siguiendo línea ${selectedLine} en barra en vivo...`, 'info', 2200);
    // Solicitar permiso de notificación Android dentro del gesto del usuario para mostrar la barra estilo Uber
    ensureNotificationPermission().catch(() => {});
    const nextBus = state.arribos.find((b) => !b.isNextLap && b.descripcionLinea === selectedLine) || null;
    uiExtras?.startLiveLineTrack({
      stop: state.activeStop,
      lineName: selectedLine,
      codLinea: state.focusedLineCode,
      bus: nextBus
    });
  } else {
    announce('Mostrando todas las líneas de esta parada.');
    uiExtras?.stopLiveTrip({ silent: true });
  }
  syncKeepAwake();
  await fetchArribos(true, { announceSummary: true });
}

const FRESH_FLEET_GPS_MAX_AGE_SEC = 180;

function getBusGpsClockHHMM(bus) {
  const fromTimeOnly = String(bus?.gpsTimeOnly || '')
    .replace(/^últ\.?\s*/i, '')
    .trim();
  if (fromTimeOnly) return fromTimeOnly.slice(0, 5);
  const fromRaw = formatGpsTimeOnly(bus?.ultimaFechaHoraGPS || '');
  return fromRaw ? fromRaw.slice(0, 5) : '';
}

function hasFreshFleetGps(bus, nowMs = Date.now()) {
  if (!bus || bus.gpsLost) return false;
  const gpsMs = parseGpsTimestampMs(bus.ultimaFechaHoraGPS || '');
  if (!gpsMs) return false;
  const ageSec = (nowMs - gpsMs) / 1000;
  return ageSec >= -120 && ageSec < FRESH_FLEET_GPS_MAX_AGE_SEC;
}

function describeArrivalGpsStatus(bus, nowMs = Date.now()) {
  const isPredictedCard = Boolean(bus?.isPredicted && !bus?.nextLapSourceLive);
  const isLost = Boolean(bus?.gpsLost);
  const clock = getBusGpsClockHHMM(bus);

  if (isLost) {
    return {
      mode: 'no-gps',
      cardText: clock ? `Sin GPS · últ. ${clock}` : 'Sin GPS',
      inspText: clock ? `Sin GPS · últ. ${clock}` : 'Sin GPS',
      title: bus?.gpsPunctualFallback
        ? 'Sin reporte GPS (≥ 5 min) · simulado puntual por horario programado (00:00)'
        : 'Sin reporte GPS reciente (3–5 min) · simulado con último desvío visto',
      warn: true
    };
  }
  if (isPredictedCard) {
    if (hasFreshFleetGps(bus, nowMs) && clock) {
      return {
        mode: 'fresh-fleet',
        cardText: `Est. · GPS ${clock}`,
        inspText: `En línea · GPS ${clock}`,
        title: 'GPS activo en otra zona · llegada estimada por horario',
        warn: false
      };
    }
    return {
      mode: 'no-gps',
      cardText: clock ? `Sin GPS · últ. ${clock}` : 'Est. horario',
      inspText: clock ? `Sin GPS · últ. ${clock}` : 'Est. horario',
      title: bus?.gpsPunctualFallback
        ? 'Sin reporte GPS (≥ 5 min) · simulado puntual por horario programado (00:00)'
        : clock
          ? 'Sin reporte GPS reciente (3–5 min) · simulado con último desvío visto'
          : 'Posición estimada por horarios programados (00:00)',
      warn: true
    };
  }
  const rawTime = String(bus?.gpsTimeOnly || '')
    .replace(/^últ\.?\s*/i, '')
    .trim() || clock;
  return {
    mode: 'live',
    cardText: rawTime,
    inspText: rawTime ? `GPS ${rawTime}` : '',
    title: rawTime ? 'Último reporte GPS' : '',
    warn: false
  };
}

function buildArrivalAriaLabel(bus) {
  const parts = [];
  const currentBandera = formatBanderaName(bus.realBandera || bus.descripcionBandera || '');
  parts.push(`Línea ${bus.descripcionLinea}, hacia ${currentBandera}.`);

  if (bus.eta.minutes === 0) {
    parts.push('Arribando ahora.');
  } else if (bus.eta.valid !== false) {
    parts.push(`Llega en ${bus.eta.minutes === 1 ? '1 minuto' : `${bus.eta.minutes} minutos`}.`);
  }

  const distMeters = bus.routeMeters ?? bus.distanceMeters;
  if (distMeters !== null && distMeters !== undefined) {
    const blocks = formatBlocks(distMeters);
    parts.push(`A ${formatDistance(distMeters)}, ${blocks === 1 ? '1 cuadra' : `${blocks} cuadras`}.`);
  }

  if (bus.identificadorCoche) {
    parts.push(`Coche ${bus.identificadorCoche}.`);
  }

  if (bus.desvio && bus.desvio.status !== 'none') {
    if (bus.desvio.status === 'ontime' || bus.desvio.status === 'ok') {
      parts.push('En hora.');
    } else {
      const absMin = Math.round(Math.abs(bus.desvio.seconds || 0) / 60);
      const minText = absMin <= 1 ? '1 minuto' : `${absMin} minutos`;
      parts.push(bus.desvio.status === 'late' ? `Atrasado ${minText}.` : `Adelantado ${minText}.`);
    }
  }

  if (bus.turnoProgramado) {
    parts.push(`Horario programado ${bus.turnoProgramado}.`);
  }

  if (bus.serviceNumber) {
    const shiftLapsSpoken = bus.shiftLaps ? formatShiftLapsSpoken(bus.shiftLaps) : '';
    const lapSpoken = bus.lapNumber ? formatLapSpoken(bus.lapNumber) : '';
    const lapPhrase = lapSpoken
      ? `vuelta ${lapSpoken}${shiftLapsSpoken ? ` de ${shiftLapsSpoken} del turno` : ' del turno'}`
      : null;
    const bi = bus.scheduledTrip?.blockInfo || null;
    const places = describeTurnoPlaces(bi || bus, bus.serviceTurnosCount || 1);
    const srvDesc = [
      `Servicio ${bus.serviceNumber}`,
      bus.serviceTurnosCount > 1 ? `turno ${bus.turnoIndex || 1}` : null,
      lapPhrase,
      bus.isCortadoBlock
        ? 'horario cortado'
        : bus.isRelevoEnLinea
          ? 'relevo en línea'
          : null,
      places.spoken || null
    ]
      .filter(Boolean)
      .join(', ');
    parts.push(`${srvDesc}.`);
  }

  if (bus.nextLapStopTime) {
    parts.push(`Próxima vuelta a las ${bus.nextLapStopTime}.`);
  } else if (bus.serviceNumber && bus.isCortadoBlock) {
    parts.push('Última vuelta del turno cortado.');
  }

  if (bus.isNextLap) {
    parts.push('Siguiente vuelta de la misma unidad.');
  }
  if (bus.esAdaptado) {
    parts.push('Unidad adaptada para silla de ruedas.');
  }
  if (bus.choferNombre) {
    parts.push(`Chofer ${bus.choferNombre}.`);
  }

  const gpsStatus = describeArrivalGpsStatus(bus);
  if (gpsStatus.mode === 'fresh-fleet') {
    parts.push('En línea en otra zona, llegada estimada por horario.');
  } else if (gpsStatus.mode === 'no-gps') {
    parts.push('Estimado por horario programado, sin señal GPS.');
  }

  return parts.join(' ');
}

function buildArrivalTagsHtml(bus) {
  const parts = [];
  if (bus.identificadorCoche) {
    parts.push(`<span class="coche-pill" title="Coche">${escapeHtml(bus.identificadorCoche)}</span>`);
  }
  if (bus.desvio && bus.desvio.status !== 'none') {
    parts.push(
      `<span class="desvio-pill desvio-${bus.desvio.status}" title="Desvío horario">${escapeHtml(bus.desvio.label)}</span>`
    );
  }
  if (bus.turnoProgramado) {
    parts.push(`<span class="turno-pill" title="Paso programado">${escapeHtml(bus.turnoProgramado)}</span>`);
  }
  if (bus.serviceNumber) {
    const lapTxt = bus.lapNumber ? formatLapNumber(bus.lapNumber) : '';
    const srvLabel = lapTxt ? `S${bus.serviceNumber}·V${lapTxt}` : `S${bus.serviceNumber}`;
    const turnoTag = bus.serviceTurnosCount > 1 ? ` · Turno ${bus.turnoIndex || 1}/${bus.serviceTurnosCount}` : '';
    const shiftLapsTxt = bus.shiftLaps ? ` (${formatShiftLaps(bus.shiftLaps)})` : '';
    const bi = bus.scheduledTrip?.blockInfo || null;
    const spanTxt =
      bus.turnoStart && bus.turnoEnd
        ? `${bus.turnoStart}–${bus.turnoEnd}`
        : bi
          ? `${formatSecHHMM(bi.startSec)}–${formatSecHHMM(bi.endSec)}`
          : '';
    const places = describeTurnoPlaces(bi || bus, bus.serviceTurnosCount || 1);
    const regimeTag = bus.isCortadoBlock
      ? 'Horario cortado'
      : bus.isRelevoEnLinea
        ? 'Relevo en línea'
        : 'Turno corrido';
    const srvTip = [
      `Servicio ${bus.serviceNumber}${turnoTag}${spanTxt ? ` (${spanTxt})` : ''}${lapTxt ? ` · Vuelta ${lapTxt} del turno` : ''}${shiftLapsTxt}`,
      regimeTag,
      places.textPlain || null,
      bus.nextLapStopTime ? `Sig. vuelta: ${bus.nextLapStopTime}` : null
    ]
      .filter(Boolean)
      .join(' · ');
    parts.push(`<span class="service-pill" title="${escapeHtml(srvTip)}">${escapeHtml(srvLabel)}</span>`);
  }
  if (bus.isNextLap) {
    parts.push(`<span class="next-lap-pill" title="Misma unidad en su siguiente vuelta">Sig. vuelta</span>`);
  }
  if (bus.esAdaptado) {
    parts.push(`<span class="adapted-icon-badge" title="Unidad adaptada">♿</span>`);
  }
  if (bus.esExtendido) {
    parts.push(
      `<span class="extended-pill" title="Detectado en parada previa (${escapeHtml(bus.viaParada || '')})">+Flota</span>`
    );
  }
  return parts.join('');
}

function createArrivalRow(bus) {
  const row = document.createElement('div');
  row.className = 'arrival-row';
  row.dataset.busKey = bus.key;
  row.setAttribute('role', 'listitem');

  // Non-nested accessible layout: main arrival button + sibling alert toggle button
  row.innerHTML = `
    <button type="button" class="arrival-row-main">
      <div class="arrival-row-top" aria-hidden="true">
        <div class="line-plate"></div>
        <div class="arrival-info">
          <div class="arrival-bandera">
            <span class="dir-dot"></span>
            <span class="arrival-bandera-txt"></span>
          </div>
          <div class="arrival-tags-row"></div>
        </div>
        <div class="eta-block">
          <span class="eta-value"></span>
          <span class="eta-unit"></span>
        </div>
      </div>
      <div class="arrival-row-foot" aria-hidden="true">
        <span class="driver-inline"></span>
        <span class="arrival-foot-right">
          <span class="arrival-dist-val"></span>
          <span class="arrival-gps-val"></span>
        </span>
      </div>
    </button>
    <button type="button" class="alert-bell-btn" aria-pressed="false">
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true" focusable="false">
        <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/>
        <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
      </svg>
      <span class="alert-bell-label" aria-hidden="true">Avisar</span>
    </button>
  `;

  row._refs = {
    mainBtn: row.querySelector('.arrival-row-main'),
    linePlate: row.querySelector('.line-plate'),
    banderaWrap: row.querySelector('.arrival-bandera'),
    banderaDot: row.querySelector('.dir-dot'),
    banderaTxt: row.querySelector('.arrival-bandera-txt'),
    tagsRow: row.querySelector('.arrival-tags-row'),
    etaBlock: row.querySelector('.eta-block'),
    etaVal: row.querySelector('.eta-value'),
    etaUnit: row.querySelector('.eta-unit'),
    alertBtn: row.querySelector('.alert-bell-btn'),
    alertSvg: row.querySelector('.alert-bell-btn svg'),
    alertLabel: row.querySelector('.alert-bell-label'),
    driverInline: row.querySelector('.driver-inline'),
    distVal: row.querySelector('.arrival-dist-val'),
    gpsVal: row.querySelector('.arrival-gps-val'),
    lastColor: '',
    lastDirColor: '',
    lastTagsSig: '',
    lastDriverSig: '',
    lastGpsSig: '',
    lastAriaLabel: ''
  };

  return row;
}

function patchArrivalRow(row, bus) {
  const r = row._refs;
  const color = getLineColor(bus.descripcionLinea);
  const isSelected = bus.key === state.selectedBusKey;
  const isArmed = state.armedAlerts.has(bus.descripcionLinea);
  const isOfflineStyled = (bus.isPredicted && !bus.nextLapSourceLive) || Boolean(bus.gpsLost);

  row.classList.toggle('is-selected', isSelected);
  row.classList.toggle('is-predicted', isOfflineStyled);

  if (r.lastColor !== color) {
    row.style.setProperty('--line-color', color);
    r.lastColor = color;
  }
  if (r.linePlate.textContent !== bus.descripcionLinea) {
    r.linePlate.textContent = bus.descripcionLinea;
  }

  const currentBandera = formatBanderaName(bus.realBandera || bus.descripcionBandera || '');
  const dirColor = bus.realBanderaColor || color;
  if (r.banderaTxt.textContent !== currentBandera) {
    r.banderaTxt.textContent = currentBandera;
    r.banderaWrap.title = currentBandera;
  }
  if (r.lastDirColor !== dirColor) {
    r.banderaDot.style.background = dirColor;
    r.lastDirColor = dirColor;
  }

  const tagsSig = `${bus.identificadorCoche}|${bus.desvio?.status || ''}:${bus.desvio?.label || ''}|${bus.turnoProgramado || ''}|${bus.serviceNumber || ''}:${bus.lapNumber || ''}:${bus.isCortadoBlock ? 1 : 0}:${bus.nextLapStopTime || ''}|${bus.isNextLap ? 1 : 0}|${bus.esAdaptado ? 1 : 0}|${bus.esExtendido ? 1 : 0}:${bus.viaParada || ''}`;
  if (r.lastTagsSig !== tagsSig) {
    r.tagsRow.innerHTML = buildArrivalTagsHtml(bus);
    r.lastTagsSig = tagsSig;
  }

  const etaCls = `eta-block eta-${bus.eta.urgency}`;
  const etaDisp = bus.eta.display;
  const etaUnit = bus.eta.unit || 'aprox';
  if (r.etaBlock.className !== etaCls) r.etaBlock.className = etaCls;
  if (r.etaVal.textContent !== etaDisp) r.etaVal.textContent = etaDisp;
  if (r.etaUnit.textContent !== etaUnit) r.etaUnit.textContent = etaUnit;

  r.alertBtn.dataset.alertLine = bus.descripcionLinea;
  r.alertBtn.classList.toggle('is-armed', isArmed);
  r.alertBtn.setAttribute('aria-pressed', String(isArmed));
  const leadMin = uiExtras?.getAlertLeadMinutes() || 3;
  const alertDesc = isArmed
    ? `Desactivar aviso de arribo para línea ${bus.descripcionLinea}`
    : `Activar aviso sonoro para línea ${bus.descripcionLinea} cuando falten ${leadMin} minutos o menos`;
  r.alertBtn.title = alertDesc;
  r.alertBtn.setAttribute('aria-label', alertDesc);
  r.alertSvg.setAttribute('fill', isArmed ? 'currentColor' : 'none');
  if (r.alertLabel) {
    const lblTxt = isArmed ? 'Activo' : 'Avisar';
    if (r.alertLabel.textContent !== lblTxt) r.alertLabel.textContent = lblTxt;
  }

  const driverSig = `${bus.choferNombre || ''}|${bus.choferLegajo || ''}`;
  if (r.lastDriverSig !== driverSig) {
    r.driverInline.innerHTML = bus.choferNombre
      ? `<strong>${escapeHtml(bus.choferNombre)}</strong>${
          bus.choferLegajo ? `<span class="legajo-chip">${escapeHtml(bus.choferLegajo)}</span>` : ''
        }`
      : '<span>—</span>';
    r.lastDriverSig = driverSig;
  }

  const distMeters = bus.routeMeters ?? bus.distanceMeters;
  const distTxt =
    distMeters !== null && distMeters !== undefined
      ? `${formatDistance(distMeters)} · ${formatBlocks(distMeters)} c.`
      : '';
  if (r.distVal.textContent !== distTxt) r.distVal.textContent = distTxt;

  const gpsStatus = describeArrivalGpsStatus(bus);
  const gpsSig = `${gpsStatus.mode}|${gpsStatus.warn ? 1 : 0}|${gpsStatus.cardText}`;
  if (r.lastGpsSig !== gpsSig) {
    r.gpsVal.className = gpsStatus.warn ? 'arrival-gps-val pred-meta' : 'arrival-gps-val';
    r.gpsVal.title = gpsStatus.title;
    r.gpsVal.textContent = gpsStatus.cardText;
    r.lastGpsSig = gpsSig;
  }

  const spoken = buildArrivalAriaLabel(bus);
  if (r.lastAriaLabel !== spoken) {
    r.mainBtn.setAttribute('aria-label', spoken);
    r.lastAriaLabel = spoken;
  }
}

function renderArribosList() {
  if (!state.activeStop) {
    renderRadarWelcome();
    return;
  }

  const visible =
    state.filterLine === 'ALL'
      ? state.arribos
      : state.arribos.filter((a) => a.descripcionLinea === state.filterLine);

  // Bunching ("tren de colectivos") & frequency gap detector
  if (el.bunchingBanner) {
    const alerts = detectBunchingAndGaps(visible);
    if (alerts.length > 0 && !state.horariosOpen) {
      el.bunchingBanner.innerHTML = alerts
        .slice(0, 2)
        .map((a) => `<div><strong>${a.kind === 'bunching' ? '⚡ Tren:' : '⏳ Hueco:'}</strong> ${escapeHtml(a.message)}</div>`)
        .join('');
      el.bunchingBanner.classList.remove('hidden');
    } else {
      el.bunchingBanner.classList.add('hidden');
      el.bunchingBanner.innerHTML = '';
    }
  }

  if (visible.length === 0) {
    arrivalRowCache.clear();
    el.arribosList.innerHTML = `
      <div class="empty-state">
        <div class="empty-state-icon" aria-hidden="true">◎</div>
        <h3>Sin unidades reportando arribos</h3>
        <p>En este momento no hay colectivos en camino hacia <strong>${escapeHtml(
          state.activeStop.id
        )}</strong>. Podés consultar los <strong>Horarios 24h</strong> programados arriba.</p>
      </div>
    `;
    return;
  }

  // Remove any non-row placeholder (welcome, skeleton, empty state) before keyed reconciliation
  if (el.arribosList.firstElementChild && !el.arribosList.firstElementChild.classList.contains('arrival-row')) {
    el.arribosList.textContent = '';
    arrivalRowCache.clear();
  }

  const activeKeys = new Set();
  for (let i = 0; i < visible.length; i++) {
    const bus = visible[i];
    activeKeys.add(bus.key);
    let row = arrivalRowCache.get(bus.key);
    if (!row) {
      row = createArrivalRow(bus);
      arrivalRowCache.set(bus.key, row);
    }
    patchArrivalRow(row, bus);

    const currentAtIdx = el.arribosList.children[i];
    if (currentAtIdx !== row) {
      el.arribosList.insertBefore(row, currentAtIdx || null);
    }
  }

  // Prune rows no longer present
  for (const [key, row] of arrivalRowCache.entries()) {
    if (!activeKeys.has(key)) {
      row.remove();
      arrivalRowCache.delete(key);
    }
  }
}

// Persistent stop-scoped armed bells: Map<`${stopId}::${lineName}`, meta>
const persistedStopAlerts = new Map();
const webWatchProgressRef = new Map(); // key -> { initialDistM, lastSpokenEtaMin }

function makeStopAlertKey(stopId, lineName) {
  return `${String(stopId || '').trim().toUpperCase()}::${String(lineName || '').trim()}`;
}

function savePersistedStopAlerts() {
  try {
    localStorage.setItem(STORAGE_ARMED_ALERTS_KEY, JSON.stringify([...persistedStopAlerts.values()]));
  } catch {
    // ignore storage errors
  }
}

function syncArmedAlertsForActiveStop() {
  state.armedAlerts.clear();
  state.triggeredAlerts.clear();
  const sid = String(state.activeStop?.id || '').trim().toUpperCase();
  if (!sid) return;
  for (const item of persistedStopAlerts.values()) {
    if (item.stopId === sid && !item.lockCar && item.lineName) {
      state.armedAlerts.add(item.lineName);
    }
  }
}

async function restorePersistedArmedAlerts() {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_ARMED_ALERTS_KEY) || '[]');
    if (Array.isArray(raw)) {
      persistedStopAlerts.clear();
      for (const it of raw) {
        if (!it || !it.stopId || !it.lineName) continue;
        const key = it.key || makeStopAlertKey(it.stopId, it.lineName);
        persistedStopAlerts.set(key, { ...it, key, stopId: String(it.stopId).toUpperCase() });
      }
    }
  } catch {
    // ignore
  }

  // En Android APK, el Foreground Service nativo es la fuente de verdad (pudo quitarse desde la notificación)
  if (isNative) {
    const nativeAlerts = await getNativeWatchedAlerts();
    if (Array.isArray(nativeAlerts)) {
      persistedStopAlerts.clear();
      for (const w of nativeAlerts) {
        if (!w || !w.stopId || !w.lineName || w.lockCar) continue;
        const key = w.key || makeStopAlertKey(w.stopId, w.lineName);
        persistedStopAlerts.set(key, {
          key,
          stopId: String(w.stopId).toUpperCase(),
          stopName: w.stopName || w.stopId,
          stopLat: Number(w.stopLat) || 0,
          stopLng: Number(w.stopLng) || 0,
          lineName: w.lineName,
          codLinea: Number(w.codLinea) || 0,
          lockCar: false
        });
      }
      savePersistedStopAlerts();
    }
    onNativeWatchedAlertsChanged((alerts) => {
      persistedStopAlerts.clear();
      for (const w of alerts || []) {
        if (!w || !w.stopId || !w.lineName || w.lockCar) continue;
        const key = w.key || makeStopAlertKey(w.stopId, w.lineName);
        persistedStopAlerts.set(key, {
          key,
          stopId: String(w.stopId).toUpperCase(),
          stopName: w.stopName || w.stopId,
          stopLat: Number(w.stopLat) || 0,
          stopLng: Number(w.stopLng) || 0,
          lineName: w.lineName,
          codLinea: Number(w.codLinea) || 0,
          lockCar: false
        });
      }
      savePersistedStopAlerts();
      syncArmedAlertsForActiveStop();
      syncKeepAwake();
      if (state.activeStop) renderArribosList();
    });
  }

  syncArmedAlertsForActiveStop();
  syncKeepAwake();
}

function isCoherentRouteDist(distM, etaMin) {
  if (!Number.isFinite(distM) || distM < 0) return false;
  if (!Number.isFinite(etaMin) || etaMin < 5) return true;
  return distM / (etaMin * 60) >= 1.3;
}

function buildNativeWatchPayloadForLine(stop, lineName, bus = null) {
  const sid = String(stop?.id || '').trim().toUpperCase();
  const key = makeStopAlertKey(sid, lineName);
  const etaMin = bus?.eta?.valid && Number.isFinite(Number(bus.eta.minutes)) ? Math.max(0, Math.round(bus.eta.minutes)) : -1;
  const rawEtaSec = Number(bus?.etaSecondsRemaining);
  const etaSec = Number.isFinite(rawEtaSec) && rawEtaSec >= 0 ? Math.round(rawEtaSec) : etaMin >= 0 ? etaMin * 60 : -1;
  const rawDist = bus ? Number(bus.routeMeters ?? bus.distanceMeters) : NaN;
  const distM = isCoherentRouteDist(rawDist, etaMin) ? Math.round(rawDist) : -1;
  const simSpeedMps =
    Number.isFinite(Number(bus?.simSpeedMps)) && Number(bus.simSpeedMps) > 0.3
      ? Number(Number(bus.simSpeedMps).toFixed(2))
      : -1;
  const codLinea =
    Number(bus?.codigoLinea) ||
    Number(state.lineas?.find((l) => String(l.descripcion).toUpperCase() === String(lineName).toUpperCase())?.codigo) ||
    0;
  return {
    key,
    apiBase: getApiBase(),
    stopId: sid,
    stopName: stop?.nombre || sid,
    stopLat: Number.isFinite(Number(stop?.lat)) ? Number(stop.lat) : 0,
    stopLng: Number.isFinite(Number(stop?.lng)) ? Number(stop.lng) : 0,
    lineName: String(lineName),
    codLinea,
    coche: String(bus?.identificadorCoche || '').trim(),
    lockCar: false,
    choferNombre: String(bus?.choferNombre || '').trim(),
    bandera: String(bus?.realBandera || bus?.descripcionBandera || '').trim(),
    desvioHorario: String(bus?.desvioHorario || bus?.desvio?.raw || '').trim(),
    scheduledHHMM: /^\d{1,2}:\d{2}/.test(String(bus?.turnoProgramado || '')) ? String(bus.turnoProgramado).slice(0, 5) : '',
    distM,
    etaMin,
    etaSec,
    simSpeedMps,
    fromLiveSim: Boolean(state.simulateMode && bus?.simActive),
    leadMin: uiExtras?.getAlertLeadMinutes() || 3,
    minuteByMinute: Boolean(uiExtras?.isMinuteByMinuteEnabled()),
    ttsEnabled: Boolean(uiExtras?.isTtsEnabled()),
    soundEnabled: Boolean(state.soundEnabled)
  };
}

function findPrimaryBusForLine(lineName) {
  return (
    state.arribos.find((b) => !b.isNextLap && b.descripcionLinea === lineName) ||
    state.arribos.find((b) => b.descripcionLinea === lineName) ||
    null
  );
}

function handleArribosListClick(e) {
  const bellBtn = e.target.closest('.alert-bell-btn');
  if (bellBtn && el.arribosList.contains(bellBtn)) {
    e.stopPropagation();
    const line = bellBtn.dataset.alertLine;
    if (!line || !state.activeStop) return;
    const stop = state.activeStop;
    const key = makeStopAlertKey(stop.id, line);

    if (state.armedAlerts.has(line)) {
      state.armedAlerts.delete(line);
      state.triggeredAlerts.delete(line);
      persistedStopAlerts.delete(key);
      webWatchProgressRef.delete(key);
      savePersistedStopAlerts();
      if (isNative) {
        removeNativeWatchAlert(key);
      } else {
        closeSystemNotification(`direct-gps-watch-${stop.id}-${line}`);
      }
      showToast(`Alerta desactivada para línea ${line}`, 'info');
      haptic('light');
    } else {
      state.armedAlerts.add(line);
      state.triggeredAlerts.delete(line);
      const matchBus = findPrimaryBusForLine(line);
      persistedStopAlerts.set(key, {
        key,
        stopId: String(stop.id).toUpperCase(),
        stopName: stop.nombre || stop.id,
        stopLat: Number(stop.lat) || 0,
        stopLng: Number(stop.lng) || 0,
        lineName: line,
        codLinea: Number(matchBus?.codigoLinea) || 0,
        lockCar: false
      });
      savePersistedStopAlerts();
      if (state.soundEnabled) playSubtleTick();
      haptic('medium');
      const leadMin = uiExtras?.getAlertLeadMinutes() || 3;
      showToast(`Aviso en vivo activado para línea ${line} (se actualiza en tu barra de notificaciones)`, 'success');
      ensureNotificationPermission().then((ok) => {
        if (isNative) {
          upsertNativeWatchAlert(buildNativeWatchPayloadForLine(stop, line, matchBus));
        } else if (ok && matchBus) {
          checkProximityAlerts();
        }
        if (!ok && isNative) {
          showToast('Activá las notificaciones de Direct para recibir el aviso con la app cerrada', 'warn', 4500);
        }
      });
    }
    syncKeepAwake();
    renderArribosList();
    return;
  }

  const mainBtn = e.target.closest('.arrival-row-main');
  const row = mainBtn ? mainBtn.closest('.arrival-row') : null;
  if (row && el.arribosList.contains(row)) {
    focusBusOnMap(row.dataset.busKey);
  }
}

// Keep the screen/session awake while waiting for armed arrival alerts or an active Uber/A Bordo trip
function syncKeepAwake() {
  setKeepAwake(
    persistedStopAlerts.size > 0 ||
      (Boolean(state.activeStop) && state.armedAlerts.size > 0) ||
      Boolean(uiExtras?.hasActiveTrackingSession())
  );
}

function checkProximityAlerts() {
  if (!state.activeStop) return;
  const leadMin = uiExtras?.getAlertLeadMinutes() || 3;
  const minByMin = Boolean(uiExtras?.isMinuteByMinuteEnabled());

  // Evaluar cada línea con campanita activa (1 sola tarjeta actualizada EN EL LUGAR, nunca duplicada)
  for (const line of state.armedAlerts) {
    const bus = findPrimaryBusForLine(line);
    if (!bus || !bus.eta?.valid) continue;

    // En Android APK, el Foreground Service nativo actualiza la MISMA notificación en tiempo real con barra Uber,
    // suena el timbre real del celular y lee TTS aunque cierres la app. Solo le enviamos telemetría enriquecida!
    if (isNative) {
      upsertNativeWatchAlert(buildNativeWatchPayloadForLine(state.activeStop, line, bus));
      if (!state.triggeredAlerts.has(line) && bus.eta.minutes <= leadMin) {
        state.triggeredAlerts.add(line);
        const cocheTag = bus.identificadorCoche ? `, coche #${bus.identificadorCoche}` : '';
        const etaTxt = bus.eta.minutes === 0 ? 'arribando ahora' : `a ${bus.eta.minutes} ${bus.eta.minutes === 1 ? 'minuto' : 'minutos'}`;
        showToast(`Atención: Línea ${line}${cocheTag}, ${etaTxt}.`, 'success', 5500, { silent: true });
      }
      continue;
    }

    // En Web/PWA: actualizar en el lugar usando el MISMO tag con barra recta Uber
    const key = makeStopAlertKey(state.activeStop.id, line);
    const etaMin = Math.max(0, Math.round(bus.eta.minutes));
    const rawDist = Number(bus.routeMeters ?? bus.distanceMeters);
    const distM = isCoherentRouteDist(rawDist, etaMin) ? Math.round(rawDist) : null;
    const etaRefDist = etaMin > 0 ? Math.max(1200, etaMin * 260) : 2600;
    const ref = webWatchProgressRef.get(key) || {
      initialDistM: Math.min(25000, Math.max(distM ? distM * 1.12 : etaRefDist, etaRefDist)),
      lastSpokenEtaMin: null
    };
    if (distM !== null && distM > ref.initialDistM) ref.initialDistM = Math.min(25000, distM * 1.12);
    const progCap = etaMin >= 20 ? 0.42 : etaMin >= 12 ? 0.62 : etaMin >= 6 ? 0.8 : etaMin >= 2 ? 0.92 : 0.98;
    const rawProg =
      distM !== null
        ? 1 - distM / Math.max(450, Math.max(ref.initialDistM, distM * 1.08))
        : 1 - etaMin / Math.max(18, etaMin * 1.25);
    const progress01 = etaMin === 0 ? 1 : Math.max(0.05, Math.min(progCap, rawProg));

    let shouldRing = false;
    if (!state.triggeredAlerts.has(line) && etaMin <= leadMin) {
      state.triggeredAlerts.add(line);
      ref.lastSpokenEtaMin = etaMin;
      shouldRing = true;
    } else if (minByMin && etaMin <= Math.max(leadMin, 10)) {
      const isLower = ref.lastSpokenEtaMin === null || etaMin < ref.lastSpokenEtaMin;
      const reachedNow = etaMin === 0 && ref.lastSpokenEtaMin !== 0;
      if (isLower || reachedNow) {
        state.triggeredAlerts.add(line);
        ref.lastSpokenEtaMin = etaMin;
        shouldRing = true;
      }
    } else if (etaMin === 0 && ref.lastSpokenEtaMin !== 0) {
      state.triggeredAlerts.add(line);
      ref.lastSpokenEtaMin = 0;
      shouldRing = true;
    }
    webWatchProgressRef.set(key, ref);

    const cocheTxt = bus.identificadorCoche ? `#${bus.identificadorCoche}` : 's/d';
    const driverTxt = bus.choferNombre || 'Sin datos';
    const schedTxt = bus.turnoProgramado || 's/d';
    const etaCompact = etaMin <= 0 ? 'ARRIBANDO' : `${etaMin} min`;
    const bar = buildUberProgressLine(progress01, { segments: 12 });
    const stopShort = String(state.activeStop.nombre || state.activeStop.id).slice(0, 22);
    const distLine = distM !== null && distM > 0 ? `A ${formatDistance(distM)} (${formatBlocks(distM)} c.)` : 'En camino';

    const speechMsg = buildArrivalSpeechMessage({
      lineName: line,
      coche: bus.identificadorCoche,
      etaMin,
      stopName: etaMin === 0 || !minByMin ? state.activeStop.nombre || '' : ''
    });

    if (shouldRing) {
      const cocheTag = bus.identificadorCoche ? `, coche #${bus.identificadorCoche}` : '';
      const etaTxt = etaMin === 0 ? 'arribando ahora' : `a ${etaMin} ${etaMin === 1 ? 'minuto' : 'minutos'}`;
      const toastMsg = `Atención: Línea ${line}${cocheTag}, ${etaTxt}.`;
      showToast(toastMsg, 'success', 6000, { silent: true });
      announce(toastMsg, { assertive: true });
    }

    showSystemNotification({
      title: `${etaMin === 0 ? '🔔 ' : '🚌 '}${line} · ${etaCompact} · Coche ${cocheTxt}`,
      body: `${bar} ${stopShort}\nChofer: ${driverTxt} · Coche ${cocheTxt}\nArribo: ${etaCompact} · Prog. real: ${schedTxt}\n${distLine}`,
      tag: `direct-gps-watch-${state.activeStop.id}-${line}`,
      silent: !shouldRing,
      renotify: shouldRing,
      vibrate: shouldRing ? [160, 80, 160] : null,
      data: { stopId: state.activeStop.id, lineName: line }
    }).then((res) => {
      if (shouldRing) {
        if (!res?.delivered && state.soundEnabled) playArrivalChime();
        uiExtras?.speakIfEnabled(speechMsg, { afterChime: true, delayMs: 950 });
      }
    });
  }

  uiExtras?.checkCarAlerts(state.arribos, state.activeStop, {
    soundEnabled: state.soundEnabled,
    playArrivalChime,
    notifyArrival
  });
  uiExtras?.updateLiveTripFromArrivals(state.arribos, state.activeStop);
}

function updateInspectorFields(bus) {
  const color = getLineColor(bus.descripcionLinea);
  const currentBandera = formatBanderaName(bus.realBandera || bus.descripcionBandera || '');
  const dirColor = bus.realBanderaColor || color;

  el.inspLineBadge.textContent = bus.descripcionLinea;
  el.inspLineBadge.style.setProperty('--line-color', color);
  el.inspLineBadge.dataset.codLinea = bus.codigoLinea || '';
  el.inspLineBadge.dataset.lineName = bus.descripcionLinea || '';
  el.inspLineBadge.title = `Ver coches, choferes y servicios de Línea ${bus.descripcionLinea}`;
  el.inspBandera.innerHTML = `<span class="dir-dot" style="background:${dirColor}"></span><span class="arrival-bandera-txt">${escapeHtml(
    currentBandera
  )}</span>`;

  if (bus.identificadorCoche) {
    el.inspCochePill.textContent = bus.identificadorCoche;
    el.inspCochePill.classList.remove('hidden');
  } else {
    el.inspCochePill.classList.add('hidden');
  }

  if (bus.desvio && bus.desvio.status !== 'none' && bus.desvio.label) {
    el.inspDesvioPill.className = `desvio-pill desvio-${bus.desvio.status}`;
    el.inspDesvioPill.textContent = bus.desvio.label;
  } else {
    el.inspDesvioPill.className = 'desvio-pill hidden';
    el.inspDesvioPill.textContent = '';
  }

  if (bus.turnoProgramado) {
    el.inspTurnoPill.textContent = formatScheduledRaw(bus.turnoProgramado);
    el.inspTurnoPill.classList.remove('hidden');
  } else {
    el.inspTurnoPill.classList.add('hidden');
  }

  const inspBi = bus.scheduledTrip?.blockInfo || bus._matchedTrip?.blockInfo || null;
  const inspPlaces = bus.serviceNumber ? describeTurnoPlaces(inspBi || bus, bus.serviceTurnosCount || 1) : null;
  const inspSpan = inspBi
    ? `${formatScheduledSec(inspBi.startSec)}–${formatScheduledSec(inspBi.endSec)}`
    : bus.serviceSpan || (bus.turnoStart && bus.turnoEnd ? `${bus.turnoStart}–${bus.turnoEnd}` : '');

  if (el.inspServicePill) {
    if (bus.serviceNumber) {
      const lapTxt = bus.lapNumber ? formatLapNumber(bus.lapNumber) : '';
      const shiftLapsTxt = bus.shiftLaps ? ` (${formatShiftLaps(bus.shiftLaps)})` : '';
      el.inspServicePill.textContent = lapTxt
        ? `Srv ${bus.serviceNumber} · Vta ${lapTxt}`
        : `Srv ${bus.serviceNumber}`;
      const regimeDesc = bus.isCortadoBlock
        ? 'Horario cortado'
        : bus.isRelevoEnLinea
          ? 'Relevo en línea'
          : bus.serviceTurnosCount > 1
            ? `Turno ${bus.turnoIndex || 1} de ${bus.serviceTurnosCount}`
            : 'Turno corrido';
      el.inspServicePill.title = [
        `Rotación estimada · ${regimeDesc}${shiftLapsTxt}`,
        inspSpan || null,
        inspPlaces?.textPlain || null
      ]
        .filter(Boolean)
        .join(' · ');
      el.inspServicePill.classList.remove('hidden');
    } else {
      el.inspServicePill.classList.add('hidden');
    }
  }

  if (el.inspServiceRoute) {
    if (bus.serviceNumber && (inspPlaces?.textHtml || inspSpan)) {
      const tTag = bus.serviceTurnosCount > 1 ? ` · T${bus.turnoIndex || 1}/${bus.serviceTurnosCount}` : '';
      const headHtml = `<strong>Srv ${bus.serviceNumber}${escapeHtml(tTag)}${inspSpan ? ` (${escapeHtml(inspSpan)})` : ''}</strong>`;
      const lapsBtnHtml = ` <button type="button" class="btn-turno-laps" id="btn-insp-turno-laps" title="Ver salidas, llegadas de cabecera y duración de cada vuelta">⏱ Vueltas</button>`;
      el.inspServiceRoute.innerHTML = (inspPlaces?.textHtml ? `${headHtml} · ${inspPlaces.textHtml}` : headHtml) + lapsBtnHtml;
      el.inspServiceRoute.classList.remove('hidden');
      const lapsBtn = document.getElementById('btn-insp-turno-laps');
      if (lapsBtn) {
        lapsBtn.onclick = async (e) => {
          e.stopPropagation();
          const cod = Number(bus.codigoLinea);
          if (!cod) return;
          await ensureScheduleAssetsLoaded([cod]);
          const branches = state.routeBranchesCache.get(cod) || [];
          const { model } = buildEffectiveLineScheduleModel(cod, branches, getArgentinaDayKey());
          openTurnoCabeceraModal({
            codLinea: cod,
            lineName: bus.descripcionLinea || String(cod),
            tipoLabel: 'Diagrama de hoy',
            model,
            blockId: inspBi?.blockId || bus.blockId || '',
            serviceNumber: bus.serviceNumber,
            turnoIndex: bus.turnoIndex || inspBi?.turnoIndex || 1
          });
        };
      }
    } else {
      el.inspServiceRoute.innerHTML = '';
      el.inspServiceRoute.classList.add('hidden');
    }
  }

  el.inspAccessBadge.classList.toggle('hidden', !bus.esAdaptado);

  const etaLabelEl = el.inspEta?.closest('.insp-metric')?.querySelector('.insp-metric-label');
  const distLabelEl = el.inspDist?.closest('.insp-metric')?.querySelector('.insp-metric-label');

  if (bus.isFreeTracked) {
    if (etaLabelEl) etaLabelEl.textContent = 'Horario servicio';
    if (distLabelEl) distLabelEl.textContent = 'Estado · Vuelta';
    const schedSpan = inspSpan || '—';
    el.inspEta.textContent = schedSpan;
    const lapPart = bus.lapNumber
      ? `Vta ${formatLapNumber(bus.lapNumber)}${bus.shiftLaps ? `/${formatLapNumber(bus.shiftLaps)}` : ''}`
      : bus.shiftLaps
        ? formatShiftLaps(bus.shiftLaps)
        : '';
    el.inspDist.textContent = bus.serviceFinished
      ? bus.finishedLabel || 'Finalizó'
      : bus.enLineaAhora
        ? 'En línea'
        : 'Últ. posición';
    el.inspBlocks.textContent = bus.serviceFinished
      ? formatPlaceName(bus.finishedPlace || '') || lapPart || 'Cabecera'
      : lapPart || (bus.serviceNumber ? `Srv ${bus.serviceNumber}` : 'GPS');
  } else {
    if (etaLabelEl) etaLabelEl.textContent = 'Arribo';
    if (distLabelEl) distLabelEl.textContent = 'Distancia';
    const distMeters = bus.routeMeters ?? bus.distanceMeters;
    el.inspEta.textContent = bus.eta.minutes === 0 ? 'Arribando' : `${bus.eta.display} min`;
    el.inspDist.textContent = formatDistance(distMeters);
    el.inspBlocks.textContent = `${formatBlocks(distMeters)} c.`;
  }

  el.inspChofer.textContent = bus.choferNombre || '—';
  if (bus.choferLegajo) {
    el.inspLegajo.textContent = bus.choferLegajo;
    el.inspLegajo.classList.remove('hidden');
  } else {
    el.inspLegajo.classList.add('hidden');
  }

  if (el.inspNextLapCell && el.inspNextLap) {
    const nextLapLabelEl = el.inspNextLapCell.querySelector('.insp-metric-label');
    const serviceSpan =
      bus.serviceSpan ||
      (bus.scheduledTrip?.blockInfo
        ? `${formatSecHHMM(bus.scheduledTrip.blockInfo.startSec)}–${formatSecHHMM(bus.scheduledTrip.blockInfo.endSec)}`
        : '');
    if (bus.isFreeTracked) {
      el.inspNextLapCell.classList.add('hidden');
      const driverCell = el.inspChofer.closest('.insp-metric');
      if (driverCell) driverCell.style.gridColumn = '1 / -1';
    } else {
      const showNextLap = Boolean(bus.nextLapStopTime || serviceSpan || (bus.serviceNumber && bus.isCortadoBlock));
      if (showNextLap) {
        if (nextLapLabelEl) nextLapLabelEl.textContent = bus.nextLapStopTime ? 'Sig. vuelta' : 'Turno';
        el.inspNextLap.textContent = bus.nextLapStopTime || serviceSpan || 'Fin turno (cortado)';
        el.inspNextLapCell.classList.remove('hidden');
      } else {
        el.inspNextLapCell.classList.add('hidden');
      }
      const driverCell = el.inspChofer.closest('.insp-metric');
      if (driverCell) {
        driverCell.style.gridColumn = showNextLap ? '' : '1 / -1';
      }
    }
  }

  const gpsParts = [];
  const isFollowing = Boolean(state.followSelectedBus && state.selectedBusKey === bus.key);
  if (bus.driverModeActive) {
    if (isFollowing) gpsParts.push('Siguiendo');
    gpsParts.push('GPS celular en vivo · desvío real');
  } else if (bus.serviceFinished) {
    gpsParts.push(bus.finishedPlace ? `Punta de línea · ${formatPlaceName(bus.finishedPlace)}` : 'Finalizó servicio');
    if (bus.gpsTimeOnly) gpsParts.push(`Últ. GPS ${bus.gpsTimeOnly}`);
  } else {
    if (isFollowing) gpsParts.push('Siguiendo');
    if (bus.isFreeTracked) {
      if (bus.gpsLost) {
        const clock = getBusGpsClockHHMM(bus);
        gpsParts.push(clock ? `Sin GPS · últ. ${clock}` : 'Sin GPS');
      } else {
        if (bus.enLineaAhora && !isFollowing) gpsParts.push('En vivo');
        else if (!bus.enLineaAhora) gpsParts.push('Última ubicación');
        if (bus.gpsTimeOnly) gpsParts.push(`GPS ${bus.gpsTimeOnly}`);
        else if (bus.lastSeenLabel) gpsParts.push(bus.lastSeenLabel);
      }
    } else {
      const gpsStatus = describeArrivalGpsStatus(bus);
      if (gpsStatus.inspText) gpsParts.push(gpsStatus.inspText);
      if (gpsStatus.mode === 'live' && bus.esExtendido) gpsParts.push('+Flota');
    }
  }
  el.inspGps.textContent = gpsParts.join(' · ') || '—';

  el.btnInspRoute.dataset.codLinea = bus.codigoLinea;
  el.btnInspRoute.dataset.lineName = bus.descripcionLinea;
  if (el.btnInspTrack) {
    const showTrackBtn = Boolean(bus.isCityFleet);
    el.btnInspTrack.classList.toggle('hidden', !showTrackBtn);
    el.btnInspTrack.dataset.busKey = bus.key || '';
  }

  // Live physical telemetry (km/h, state) + Última vuelta / Corta badge (only when still active)
  const gpsHistKey = bus.identificadorCoche ? `${bus.codigoLinea}-c${bus.identificadorCoche}` : '';
  const gpsHist = gpsHistKey ? state.lastRealGpsByUnit.get(gpsHistKey) : null;
  const simState = busSimulator.tracks?.get(bus.key) || cityFleetSim.get(bus.key) || null;
  const phys = computeBusPhysicalTelemetry(bus, gpsHist, simState);

  let endingBadge = bus.serviceFinished ? null : classifyBusEndingBadge(bus, null);
  if (endingBadge && bus.isCortadoBlock && !bus.resumesFromCortado) {
    endingBadge = { kind: 'cortado', label: 'Corta al llegar', detail: endingBadge.detail || 'Entra en corte al finalizar vuelta' };
  }

  if (el.inspTelemetryStrip) {
    const chips = [];
    if (bus.driverModeActive) {
      const kmh = Number.isFinite(state.driverMode.phoneSpeedMps) && state.driverMode.phoneSpeedMps >= 0.5
        ? ` · ${Math.round(state.driverMode.phoneSpeedMps * 3.6)} km/h`
        : '';
      chips.push(`<span class="telemetry-chip is-moving">🎛️ Modo Chofer · GPS celular${kmh}</span>`);
    } else {
      chips.push(`<span class="telemetry-chip is-${escapeHtml(phys.stateKind)}">${escapeHtml(phys.stateLabel)}</span>`);
    }
    if (endingBadge) {
      chips.push(
        `<span class="ending-pill ${endingBadge.kind === 'cortado' ? 'is-cortado' : ''}" title="${escapeHtml(endingBadge.detail || '')}">${escapeHtml(endingBadge.label)}</span>`
      );
    }
    el.inspTelemetryStrip.innerHTML = chips.join('');
    el.inspTelemetryStrip.classList.remove('hidden');
  }

  // v3.2.1: Subir (Pasajero ilimitado / Chofer GPS celular) / Bajar + Favorito, Ficha 7d y Alerta
  const carId = String(bus.identificadorCoche || '').trim();
  const hasCar = Boolean(carId);
  if (el.btnInspBoard) {
    const canBoard = Boolean(!bus.serviceFinished && Number(bus.codigoLinea) > 0);
    el.btnInspBoard.classList.toggle('hidden', !canBoard);
    if (canBoard) {
      const snap = uiExtras?.getLiveTripSnapshot();
      const isThisOnboard = Boolean(
        snap?.phase === 'onboard' &&
          ((carId && snap.coche === carId) || Number(snap.codLinea) === Number(bus.codigoLinea))
      );
      const isThisArmed = Boolean(
        snap?.phase === 'boarding_armed' &&
          ((carId && snap.coche === carId) || Number(snap.codLinea) === Number(bus.codigoLinea))
      );
      const isDriverRole = isThisOnboard && snap?.rideRole === 'driver';
      el.btnInspBoard.textContent = isThisOnboard
        ? isDriverRole
          ? 'Bajar (Chofer)'
          : 'Bajar'
        : isThisArmed
          ? 'Ya subí'
          : 'Subir';
      el.btnInspBoard.classList.toggle('active', isThisOnboard || isThisArmed);
      el.btnInspBoard.classList.toggle('is-alight', isThisOnboard);
      el.btnInspBoard.title = isThisOnboard
        ? isDriverRole
          ? 'Finalizar Modo Chofer y volver al GPS del colectivo'
          : 'Salir del modo viaje (Bajar del colectivo)'
        : 'Elegir Subir como pasajero o Subir como chofer (GPS del celular)';
    }
  }
  if (el.btnInspLed) {
    const showLedBtn = Boolean(bus.driverModeActive || (state.driverMode.active && isDriverModeTargetBus(bus)));
    el.btnInspLed.classList.toggle('hidden', !showLedBtn);
  }
  if (el.btnInspFavCar) {
    el.btnInspFavCar.classList.toggle('hidden', !hasCar);
    if (hasCar) {
      const isFavCar = Boolean(uiExtras?.isEntityFavorite('coche', carId));
      el.btnInspFavCar.textContent = isFavCar ? '★' : '☆';
      el.btnInspFavCar.classList.toggle('active', isFavCar);
      el.btnInspFavCar.title = isFavCar ? `Quitar coche #${carId} de favoritos` : `Seguir coche #${carId} en Favoritos`;
      el.btnInspFavCar.dataset.carId = carId;
      el.btnInspFavCar.dataset.codLinea = bus.codigoLinea || '';
      el.btnInspFavCar.dataset.lineName = bus.descripcionLinea || '';
    }
  }
  if (el.btnInspProfile) {
    el.btnInspProfile.classList.toggle('hidden', !hasCar);
    if (hasCar) {
      el.btnInspProfile.dataset.carId = carId;
      el.btnInspProfile.dataset.codLinea = bus.codigoLinea || '';
      el.btnInspProfile.dataset.lineName = bus.descripcionLinea || '';
    }
  }
  if (el.btnInspCarAlert) {
    const showCarAlert = Boolean(hasCar && state.activeStop && !bus.isFreeTracked && !bus.isCityFleet);
    el.btnInspCarAlert.classList.toggle('hidden', !showCarAlert);
    if (showCarAlert) {
      const armed = Boolean(uiExtras?.isCarAlertArmed(bus.codigoLinea, carId));
      el.btnInspCarAlert.textContent = armed ? '🔔✓' : '🔔';
      el.btnInspCarAlert.classList.toggle('active', armed);
      el.btnInspCarAlert.title = armed
        ? `Quitar alerta del coche #${carId}`
        : `Avisarme cuando el coche #${carId} esté cerca`;
      el.btnInspCarAlert.dataset.carId = carId;
      el.btnInspCarAlert.dataset.codLinea = bus.codigoLinea || '';
      el.btnInspCarAlert.dataset.lineName = bus.descripcionLinea || '';
    }
  }
}

function resolvePrimaryBusForSelection(bus) {
  if (!bus || !bus.isNextLap) return bus;
  if (bus.nextLapOfKey) {
    const direct = state.arribos.find((b) => b.key === bus.nextLapOfKey);
    if (direct) return direct;
  }
  if (bus.identificadorCoche) {
    const sameCar = state.arribos.find(
      (b) =>
        !b.isNextLap &&
        Number(b.codigoLinea) === Number(bus.codigoLinea) &&
        String(b.identificadorCoche) === String(bus.identificadorCoche)
    );
    if (sameCar) return sameCar;
  }
  return bus;
}

// Tapping an arrival row in the dock: pan, auto-follow & open docked bottom edge strip on the map
function focusBusOnMap(busKey) {
  const bus = state.arribos.find((b) => b.key === busKey);
  if (!bus) return;
  const mapTarget = resolvePrimaryBusForSelection(bus);

  state.selectedBusKey = mapTarget.key;
  state.inspectorOpen = true;
  state.followSelectedBus = true;

  // On mobile, show Full Map mode so the tracked bus and inspector card have unobstructed space
  if (isBottomSheetLayout()) {
    setSheetIndex(0, { silent: true });
  }
  haptic('light');

  updateInspectorFields(mapTarget);
  el.busInspector.classList.remove('hidden');
  syncInspectorLayoutHeight();

  if (!state.horariosOpen) renderArribosList();
  transitMap.updateBuses(state.arribos, {
    filterLine: state.filterLine,
    selectedBusKey: state.selectedBusKey,
    simulateMode: state.simulateMode
  });
  transitMap.focusBus(mapTarget, 16);
  requestAnimationFrame(() => {
    if (state.inspectorOpen && state.selectedBusKey === mapTarget.key) {
      transitMap.focusBus(mapTarget, 16);
    }
  });
  announce(`Siguiendo: ${buildArrivalAriaLabel(mapTarget)}`);
}

// Tapping a bus chip directly on the map: open docked bottom edge strip & auto-follow the bus
function openBusInspector(busKey) {
  const trackedPool = state.trackedUnit?.buses || [];
  const rawBus =
    state.arribos.find((b) => b.key === busKey) ||
    trackedPool.find((b) => b.key === busKey) ||
    (state.trackedUnit?.bus?.key === busKey ? state.trackedUnit.bus : null) ||
    state.allFleetBuses.find((b) => b.key === busKey) ||
    null;
  if (!rawBus) {
    closeBusInspector();
    return;
  }
  const bus = resolvePrimaryBusForSelection(rawBus);

  state.selectedBusKey = bus.key;
  state.inspectorOpen = true;
  state.followSelectedBus = !bus.serviceFinished;
  if (bus.isFreeTracked && state.trackedUnit) {
    state.trackedUnit.bus = bus;
    state.trackedUnit.coche = bus.identificadorCoche || state.trackedUnit.coche;
  }
  if (isBottomSheetLayout()) {
    setSheetIndex(0, { silent: true });
  }
  haptic('light');
  updateInspectorFields(bus);
  el.busInspector.classList.remove('hidden');
  syncInspectorLayoutHeight();

  if (!bus.isFreeTracked && !bus.isCityFleet && !state.horariosOpen) renderArribosList();
  const displayList = bus.isFreeTracked && trackedPool.length > 0 ? trackedPool : state.arribos;
  transitMap.updateBuses(displayList, {
    filterLine: bus.isFreeTracked ? 'ALL' : state.filterLine,
    selectedBusKey: state.selectedBusKey,
    simulateMode: state.simulateMode
  });
  if (state.allFleetMode) {
    transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: state.selectedBusKey, simulateMode: state.simulateMode });
  }
  const targetZoom = Math.max(15.5, transitMap.map.getZoom());
  transitMap.focusBus(bus, targetZoom);
  requestAnimationFrame(() => {
    if (state.inspectorOpen && state.selectedBusKey === bus.key) {
      transitMap.focusBus(bus, targetZoom);
    }
  });
}

function stopTrackedUnit() {
  if (state.trackedUnit?.timerId) {
    clearInterval(state.trackedUnit.timerId);
  }
  state.trackedUnit = null;
  for (const k of cityFleetSim.keys()) {
    if (k.startsWith('track:')) cityFleetSim.delete(k);
  }
}

function closeBusInspector() {
  const wasFreeTracked = Boolean(state.trackedUnit);
  stopTrackedUnit();
  state.inspectorOpen = false;
  state.followSelectedBus = false;
  state.selectedBusKey = null;
  el.busInspector.classList.add('hidden');
  syncInspectorLayoutHeight();
  transitMap.drawFocusVector(null);
  transitMap.updateBuses(state.arribos, {
    filterLine: state.filterLine,
    selectedBusKey: null,
    simulateMode: state.simulateMode
  });
  if (state.allFleetMode) {
    transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: null, simulateMode: state.simulateMode });
  }
  if (wasFreeTracked && !state.activeStop) {
    transitMap.clearRoutes();
  }
  if (state.activeStop && !state.horariosOpen) renderArribosList();
}

// ============================================================================
// Optional Citywide Circulating Fleet ("Todos los colectivos" across all lines)
// ============================================================================
function updateAllFleetButtonUi() {
  if (!el.btnAllBuses) return;
  el.btnAllBuses.setAttribute('aria-pressed', String(state.allFleetMode));
  el.btnAllBuses.classList.toggle('is-active', state.allFleetMode);
  el.btnAllBuses.classList.toggle('is-loading', state.allFleetLoading);
  if (el.allBusesCount) {
    const n = state.allFleetBuses.length;
    el.allBusesCount.textContent = String(n);
    el.allBusesCount.classList.toggle('hidden', !state.allFleetMode || n === 0);
  }
  if (el.btnAllBusesList) {
    el.btnAllBusesList.classList.toggle('hidden', !state.allFleetMode);
    el.btnAllBusesList.classList.toggle('active', state.allFleetMode && state.allFleetRosterOpen);
    el.btnAllBusesList.setAttribute('aria-pressed', String(state.allFleetMode && state.allFleetRosterOpen));
  }
  proModules?.syncLiveBadge?.();
}

function compareCocheNumericAsc(a, b) {
  const sA = String(a || '').trim();
  const sB = String(b || '').trim();
  const nA = parseInt(sA.replace(/\D+/g, ''), 10);
  const nB = parseInt(sB.replace(/\D+/g, ''), 10);
  if (Number.isFinite(nA) && Number.isFinite(nB) && nA !== nB) return nA - nB;
  return sA.localeCompare(sB, 'es', { numeric: true });
}

function renderAllFleetRoster() {
  if (!el.allFleetRosterBody || !state.allFleetRosterOpen) return;
  const buses = Array.isArray(state.allFleetBuses) ? state.allFleetBuses : [];
  const q = String(state.allFleetRosterQuery || '').trim().toLowerCase();
  const tab = state.allFleetRosterTab === 'choferes' ? 'choferes' : 'coches';
  const qf = state.allFleetRosterQuickFilter || 'all';

  const getEndingBadge = (b) => {
    let badge = classifyBusEndingBadge(b, null);
    if (badge && b.isCortadoBlock && !b.resumesFromCortado) {
      badge = { kind: 'cortado', label: 'Corta al llegar', detail: badge.detail || 'Entra en corte al finalizar vuelta' };
    }
    return badge;
  };

  const matchesQuickFilter = (b) => {
    if (qf === 'all') return true;
    if (qf === 'late') return b.desvio && typeof b.desvio.seconds === 'number' && b.desvio.seconds <= -4 * 60;
    if (qf === 'ahead') return b.desvio && typeof b.desvio.seconds === 'number' && b.desvio.seconds >= 3 * 60;
    if (qf === 'adapted') return Boolean(b.esAdaptado);
    if (qf === 'ending') return Boolean(getEndingBadge(b));
    return true;
  };

  // Puente General Belgrano monitor + Network punctuality thermometer
  if (el.fleetBridgeBar) {
    const bridge = computeBridgeStatus(buses);
    const punct = computeNetworkPunctuality(buses);
    const parts = [];
    if (bridge.available) {
      const delayTxt = bridge.avgDelayMin > 0 ? ` (~${bridge.avgDelayMin}m atraso)` : '';
      const onBrTxt = bridge.onBridgeCount > 0 ? ` · ${bridge.onBridgeCount} en puente` : '';
      parts.push(
        `<span class="bridge-pill status-${escapeHtml(bridge.status)}" title="${bridge.activeCount} coches interprovinciales (904/902) activos">🌉 Puente: ${escapeHtml(bridge.label)}${escapeHtml(delayTxt)}${escapeHtml(onBrTxt)}</span>`
      );
    }
    if (punct.totalWithDesvio > 0) {
      parts.push(
        `<span class="punctuality-pill" title="${punct.onTime} a horario · ${punct.late} atrasados · ${punct.ahead} adelantados">📊 Red: <strong>${punct.onTimePct}% a horario</strong>${punct.late > 0 ? ` · ${punct.late} atras.` : ''}</span>`
      );
    }
    if (parts.length > 0) {
      el.fleetBridgeBar.innerHTML = parts.join('');
      el.fleetBridgeBar.classList.remove('hidden');
    } else {
      el.fleetBridgeBar.classList.add('hidden');
      el.fleetBridgeBar.innerHTML = '';
    }
  }

  if (el.fleetRosterQuickFilters) {
    el.fleetRosterQuickFilters.querySelectorAll('[data-roster-quick]').forEach((btn) => {
      const active = btn.dataset.rosterQuick === qf;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  const busesWithDrivers = buses.filter((b) => String(b.choferNombre || '').trim().length > 0);
  const withoutDriverCount = Math.max(0, buses.length - busesWithDrivers.length);

  if (el.allFleetRosterSub) {
    const clock = formatRosterClockArtWithSec(Date.now());
    el.allFleetRosterSub.textContent = `${buses.length} ${buses.length === 1 ? 'unidad' : 'unidades'} en línea · Act. ${clock} · Auto cada ${REFRESH_INTERVAL_SEC}s`;
  }
  if (el.btnRosterTabCoches) {
    el.btnRosterTabCoches.textContent = `Coches (${buses.length})`;
    el.btnRosterTabCoches.classList.toggle('active', tab === 'coches');
    el.btnRosterTabCoches.setAttribute('aria-selected', String(tab === 'coches'));
  }
  if (el.btnRosterTabChoferes) {
    el.btnRosterTabChoferes.textContent = `Choferes (${busesWithDrivers.length})`;
    el.btnRosterTabChoferes.classList.toggle('active', tab === 'choferes');
    el.btnRosterTabChoferes.setAttribute('aria-selected', String(tab === 'choferes'));
  }

  const prevScroll = el.allFleetRosterBody.scrollTop;

  if (tab === 'coches') {
    const sorted = [...buses].sort((a, b) => {
      const cmp = compareCocheNumericAsc(a.identificadorCoche, b.identificadorCoche);
      if (cmp !== 0) return cmp;
      return String(a.descripcionLinea || '').localeCompare(String(b.descripcionLinea || ''), 'es', { numeric: true });
    });
    const filtered = sorted.filter((b) => {
      if (!matchesQuickFilter(b)) return false;
      if (!q) return true;
      return `${b.identificadorCoche} ${b.descripcionLinea} ${b.choferNombre || ''} ${b.choferLegajo || ''} ${b.realBandera || b.descripcionBandera || ''} ${b.startPlace || ''} ${b.endPlace || ''}`
        .toLowerCase()
        .includes(q);
    });

    if (filtered.length === 0) {
      el.allFleetRosterBody.innerHTML = `<div class="fleet-roster-empty">${
        buses.length === 0 ? 'Consultando colectivos en línea...' : 'Sin coches que coincidan con el filtro.'
      }</div>`;
      return;
    }

    const buildRosterSrvHtml = (b) => {
      if (!b.serviceNumber) return '';
      const bi = b._matchedTrip?.blockInfo || null;
      const places = describeTurnoPlaces(bi || b, b.serviceTurnosCount || 1);
      const tTag = b.serviceTurnosCount > 1 ? ` · T${b.turnoIndex || 1}/${b.serviceTurnosCount}` : '';
      const span = b.serviceSpan ? ` (${b.serviceSpan})` : '';
      const head = `Srv ${b.serviceNumber}${tTag}${span}`;
      return `<div class="fleet-roster-meta">${escapeHtml(head)}${places.textPlain ? ` · ${escapeHtml(places.textPlain)}` : ''}</div>`;
    };

    el.allFleetRosterBody.innerHTML = filtered
      .map((b) => {
        const lineColor = getLineColor(b.descripcionLinea);
        const bandera = formatBanderaName(b.realBandera || b.descripcionBandera || '');
        const driverText = b.choferNombre
          ? `${b.choferNombre}${b.choferLegajo ? ` (${b.choferLegajo})` : ''}`
          : 'Chofer sin informar';
        const desv = b.desvio && b.desvio.status !== 'none' && b.desvio.label ? b.desvio : null;
        const desvHtml = desv ? `<span class="desvio-pill desvio-${escapeHtml(desv.status)}">${escapeHtml(desv.label)}</span>` : '';
        const endBadge = getEndingBadge(b);
        const endHtml = endBadge
          ? `<span class="ending-pill ${endBadge.kind === 'cortado' ? 'is-cortado' : ''}" title="${escapeHtml(endBadge.detail || '')}">${escapeHtml(endBadge.label)}</span>`
          : '';
        const carId = String(b.identificadorCoche || '').trim();
        const isFav = carId && Boolean(uiExtras?.isEntityFavorite('coche', carId));
        return `
          <div role="button" tabindex="0" class="fleet-roster-row" data-roster-bus-key="${escapeHtml(b.key)}">
            <div class="fleet-roster-main">
              <div class="fleet-roster-top">
                <span class="fleet-roster-primary mono">Coche ${escapeHtml(b.identificadorCoche)}</span>
                <span class="fleet-roster-line-pill" style="background:${lineColor}">${escapeHtml(b.descripcionLinea)}</span>
                ${b.esAdaptado ? `<span class="adapted-icon-badge" title="Unidad adaptada">♿</span>` : ''}
                ${endHtml}
              </div>
              <div class="fleet-roster-sub">${escapeHtml(driverText)}</div>
              ${bandera ? `<div class="fleet-roster-meta">${escapeHtml(bandera)}</div>` : ''}
              ${buildRosterSrvHtml(b)}
            </div>
            <div class="fleet-roster-right">
              ${desvHtml}
              ${
                carId
                  ? `<div class="fleet-roster-actions-inline">
                      <button type="button" class="mini-pill-btn btn-roster-profile" data-ent-type="coche" data-ent-id="${escapeHtml(carId)}" data-ent-line="${escapeHtml(b.descripcionLinea || '')}" data-ent-cod="${b.codigoLinea || 0}" title="Ficha histórica 14 días">14d</button>
                      <button type="button" class="mini-pill-btn btn-roster-fav ${isFav ? 'is-active' : ''}" data-ent-type="coche" data-ent-id="${escapeHtml(carId)}" data-ent-label="Coche #${escapeHtml(carId)}" data-ent-line="${escapeHtml(b.descripcionLinea || '')}" data-ent-cod="${b.codigoLinea || 0}" title="${isFav ? 'Quitar de favoritos' : 'Seguir en Favoritos'}">${isFav ? '★' : '☆'}</button>
                    </div>`
                  : ''
              }
            </div>
          </div>
        `;
      })
      .join('');
    el.allFleetRosterBody.scrollTop = prevScroll;
    return;
  }

  // Tab: Choferes (strict alphabetical A-Z)
  const sortedDrivers = [...busesWithDrivers].sort((a, b) => {
    const cmp = String(a.choferNombre || '').localeCompare(String(b.choferNombre || ''), 'es', { sensitivity: 'base' });
    if (cmp !== 0) return cmp;
    return compareCocheNumericAsc(a.identificadorCoche, b.identificadorCoche);
  });
  const filteredDrivers = sortedDrivers.filter((b) => {
    if (!matchesQuickFilter(b)) return false;
    if (!q) return true;
    return `${b.choferNombre || ''} ${b.choferLegajo || ''} ${b.identificadorCoche} ${b.descripcionLinea} ${b.realBandera || b.descripcionBandera || ''} ${b.startPlace || ''} ${b.endPlace || ''}`
      .toLowerCase()
      .includes(q);
  });

  if (filteredDrivers.length === 0) {
    el.allFleetRosterBody.innerHTML = `<div class="fleet-roster-empty">${
      buses.length === 0
        ? 'Consultando choferes en línea...'
        : busesWithDrivers.length === 0
          ? 'Las unidades activas aún no reportaron nombre de chofer.'
          : 'Sin choferes que coincidan con el filtro.'
    }</div>`;
    return;
  }

  const rowsHtml = filteredDrivers
    .map((b) => {
      const lineColor = getLineColor(b.descripcionLinea);
      const bandera = formatBanderaName(b.realBandera || b.descripcionBandera || '');
      const desv = b.desvio && b.desvio.status !== 'none' && b.desvio.label ? b.desvio : null;
      const desvHtml = desv ? `<span class="desvio-pill desvio-${escapeHtml(desv.status)}">${escapeHtml(desv.label)}</span>` : '';
      const endBadge = getEndingBadge(b);
      const endHtml = endBadge
        ? `<span class="ending-pill ${endBadge.kind === 'cortado' ? 'is-cortado' : ''}" title="${escapeHtml(endBadge.detail || '')}">${escapeHtml(endBadge.label)}</span>`
        : '';
      const bi = b._matchedTrip?.blockInfo || null;
      const places = b.serviceNumber ? describeTurnoPlaces(bi || b, b.serviceTurnosCount || 1) : null;
      const srvMetaTxt = b.serviceNumber
        ? `Srv ${b.serviceNumber}${b.serviceTurnosCount > 1 ? ` · T${b.turnoIndex || 1}/${b.serviceTurnosCount}` : ''}${b.serviceSpan ? ` (${b.serviceSpan})` : ''}${places?.textPlain ? ` · ${places.textPlain}` : ''}`
        : '';
      const drvId = String(b.choferLegajo || b.choferNombre || '').trim();
      const isFav = drvId && Boolean(uiExtras?.isEntityFavorite('chofer', drvId));
      return `
        <div role="button" tabindex="0" class="fleet-roster-row" data-roster-bus-key="${escapeHtml(b.key)}">
          <div class="fleet-roster-main">
            <div class="fleet-roster-top">
              <span class="fleet-roster-primary">${escapeHtml(b.choferNombre)}</span>
              <span class="fleet-roster-line-pill" style="background:${lineColor}">${escapeHtml(b.descripcionLinea)}</span>
              ${b.esAdaptado ? `<span class="adapted-icon-badge" title="Unidad adaptada">♿</span>` : ''}
              ${endHtml}
            </div>
            <div class="fleet-roster-sub">Coche ${escapeHtml(b.identificadorCoche)}${b.choferLegajo ? ` · Leg. ${escapeHtml(b.choferLegajo)}` : ''}</div>
            ${bandera ? `<div class="fleet-roster-meta">${escapeHtml(bandera)}</div>` : ''}
            ${srvMetaTxt ? `<div class="fleet-roster-meta">${escapeHtml(srvMetaTxt)}</div>` : ''}
          </div>
          <div class="fleet-roster-right">
            ${desvHtml}
            ${
              drvId
                ? `<div class="fleet-roster-actions-inline">
                    <button type="button" class="mini-pill-btn btn-roster-profile" data-ent-type="chofer" data-ent-id="${escapeHtml(drvId)}" data-ent-line="${escapeHtml(b.descripcionLinea || '')}" data-ent-cod="${b.codigoLinea || 0}" title="Ficha histórica 14 días">14d</button>
                    <button type="button" class="mini-pill-btn btn-roster-fav ${isFav ? 'is-active' : ''}" data-ent-type="chofer" data-ent-id="${escapeHtml(drvId)}" data-ent-label="${escapeHtml(b.choferNombre || drvId)}" data-ent-sub="${b.choferLegajo ? `Legajo ${escapeHtml(b.choferLegajo)}` : ''}" data-ent-line="${escapeHtml(b.descripcionLinea || '')}" data-ent-cod="${b.codigoLinea || 0}" title="${isFav ? 'Quitar de favoritos' : 'Seguir en Favoritos'}">${isFav ? '★' : '☆'}</button>
                  </div>`
                : ''
            }
          </div>
        </div>
      `;
    })
    .join('');

  const noteHtml =
    withoutDriverCount > 0 && !q && qf === 'all'
      ? `<div class="fleet-roster-note">+ ${withoutDriverCount} ${withoutDriverCount === 1 ? 'unidad sin chofer informado' : 'unidades sin chofer informado'} (visibles en pestaña Coches)</div>`
      : '';

  el.allFleetRosterBody.innerHTML = `${rowsHtml}${noteHtml}`;
  el.allFleetRosterBody.scrollTop = prevScroll;
}

function openAllFleetRosterModal() {
  if (!state.allFleetMode || !el.allFleetRoster) return;
  state.allFleetRosterOpen = true;
  el.allFleetRoster.classList.remove('hidden');
  updateAllFleetButtonUi();
  renderAllFleetRoster();
  haptic('light');
}

function closeAllFleetRosterModal() {
  state.allFleetRosterOpen = false;
  el.allFleetRoster?.classList.add('hidden');
  updateAllFleetButtonUi();
}

function toggleAllFleetRosterModal() {
  if (state.allFleetRosterOpen) closeAllFleetRosterModal();
  else openAllFleetRosterModal();
}

function buildCityFleetBusObject(u) {
  const numCod = Number(u.codigoLinea);
  const lineName =
    String(u.descripcionLinea || '').trim() ||
    state.lineas.find((l) => Number(l.codigo) === numCod)?.descripcion ||
    state.catalogo?.lineByCode?.get(numCod)?.descripcion ||
    `L${numCod}`;
  const coche = String(u.coche || u.identificadorCoche || '').trim();
  const parsedDesv =
    u.desvioRaw || u.desvioHorario
      ? parseDesvioHorario(u.desvioRaw || u.desvioHorario)
      : Number.isFinite(Number(u.desvioSec)) && Number(u.desvioSec) !== 0
        ? parseDesvioHorario(
            `${Number(u.desvioSec) >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(Number(u.desvioSec)) / 60)).padStart(2, '0')}:${String(Math.abs(Number(u.desvioSec)) % 60).padStart(2, '0')}`
          )
        : { status: 'none', label: '', seconds: 0, raw: '' };
  const gpsRaw = String(u.ultimaGps || u.ultimaFechaHoraGPS || '').trim();
  const startHH = String(u.lastTurnoStart || '').trim();
  const endHH = String(u.lastTurnoEnd || '').trim();
  return {
    key: `city:${numCod}:${coche}`,
    codigoLinea: numCod,
    descripcionLinea: lineName,
    descripcionBandera: u.bandera || u.descripcionBandera || `Línea ${lineName}`,
    realBandera: u.bandera || u.descripcionBandera || `Línea ${lineName}`,
    realBanderaColor: getLineColor(lineName),
    identificadorCoche: coche,
    choferNombre: u.choferNombre || '',
    choferLegajo: u.choferLegajo || '',
    esAdaptado: Boolean(u.esAdaptado),
    desvio: parsedDesv,
    eta: { minutes: 0, display: '—' },
    distanceMeters: 0,
    routeMeters: 0,
    lat: Number(u.lat),
    lng: Number(u.lng),
    rawLat: Number(u.lat),
    rawLng: Number(u.lng),
    ultimaFechaHoraGPS: gpsRaw,
    gpsTimeOnly: formatGpsTimeOnly(gpsRaw),
    gpsTrail: Array.isArray(u.gpsTrail) ? u.gpsTrail : [],
    lastStopId: u.lastStopId || '',
    lastTripKey: u.lastTripKey || '',
    lastSeenAt: u.lastSeenAt || Date.now(),
    serviceNumber: Number(u.lastServiceNum) || null,
    turnoIndex: Number(u.lastTurnoIdx) || 1,
    serviceTurnosCount: 1,
    lapNumber: Number(u.lastLapNum) || null,
    shiftLaps: Number(u.lastShiftLaps) || null,
    turnoStart: startHH,
    turnoEnd: endHH,
    serviceSpan: startHH && endHH ? `${startHH}–${endHH}` : '',
    enLineaAhora: true,
    isFreeTracked: true,
    isCityFleet: true,
    isPredicted: false
  };
}

// Lightweight 20fps street-following kinematics for citywide Modo Libre (allFleetBuses)
const cityFleetSim = new Map(); // bus.key -> { branch, along, gpsAlong, targetAlong, maxAlong, speedMps, lastGpsMs, isStopped }

function pickCityBusBranch(bus, branches, rec, gpsMs) {
  if (!Array.isArray(branches) || branches.length === 0) return null;
  const lat = bus.rawLat ?? bus.lat;
  const lng = bus.rawLng ?? bus.lng;
  if (typeof lat !== 'number' || typeof lng !== 'number') return null;

  // Layer 1: Direct physical GPS movement vector (prevGpsFix -> curGps) strictly advancing along a branch
  const prevFix = rec?.prevGpsFix;
  if (prevFix && typeof prevFix.lat === 'number' && typeof prevFix.lng === 'number') {
    const dtPrev = gpsMs && prevFix.gpsMs ? (gpsMs - prevFix.gpsMs) / 1000 : 30;
    const moved = distanceMeters(prevFix.lat, prevFix.lng, lat, lng) ?? 0;
    if (dtPrev >= 4 && dtPrev <= 240 && moved >= 18 && moved <= Math.max(2500, dtPrev * 32)) {
      let bestFwd = null;
      let bestFwdScore = Infinity;
      for (const b of branches) {
        const pCur = projectOnPolyline(b.pts, b.cum, lat, lng);
        if (!pCur || pCur.perp > 260) continue;
        const pPrev = projectOnPolyline(b.pts, b.cum, prevFix.lat, prevFix.lng);
        if (!pPrev || pPrev.perp > 260) continue;
        const deltaAlong = pCur.along - pPrev.along;
        if (deltaAlong >= Math.max(8, moved * 0.35)) {
          const score = pCur.perp + pPrev.perp * 0.5 - Math.min(80, deltaAlong * 0.15);
          if (score < bestFwdScore) {
            bestFwdScore = score;
            bestFwd = { branch: b, proj: pCur, dirSource: 'vector', ambiguous: false };
          }
        }
      }
      if (bestFwd) return bestFwd;
    }
  }

  // Layer 2: Fresh multi-point local GPS trail direction (NEVER stale server-persisted dirBandera!)
  const confirmedDir = rec?.confirmedDir;
  if (
    confirmedDir &&
    !confirmedDir.fromServer &&
    typeof confirmedDir.branchIndex === 'number' &&
    branches[confirmedDir.branchIndex]
  ) {
    const cb = branches[confirmedDir.branchIndex];
    const cp = projectOnPolyline(cb.pts, cb.cum, lat, lng);
    if (cp && cp.perp <= 260) return { branch: cb, proj: cp, dirSource: 'trail', ambiguous: false };
  }

  // Precompute pure geometric projections (NEVER biased by SmartMovePro's queried-stop descripcionBandera!)
  const projs = [];
  for (const b of branches) {
    const proj = projectOnPolyline(b.pts, b.cum, lat, lng);
    if (proj && proj.perp <= 340) {
      projs.push({ branch: b, proj });
    }
  }
  projs.sort((a, b) => a.proj.perp - b.proj.perp);

  // Layer 3: Distinct physical carriageway / one-way street (e.g. Av. Independencia, Av. Pedro Ferré, 3 de Abril)
  if (projs.length > 0) {
    const best = projs[0];
    const secondPerp = projs.length > 1 ? projs[1].proj.perp : Infinity;
    const nearTerm = best.proj.along <= 180 || (best.branch.totalLen || 0) - best.proj.along <= 180;
    if (!nearTerm && best.proj.perp <= 28 && (projs.length === 1 || secondPerp - best.proj.perp >= 9)) {
      return { branch: best.branch, proj: best.proj, dirSource: 'lane', ambiguous: false };
    }
  }

  // Layer 4: Matched schedule trip branch (knows exact BANDERA for this time & service on shared 2-way streets)
  if (bus._matchedBranch && branches.includes(bus._matchedBranch)) {
    const mp = projectOnPolyline(bus._matchedBranch.pts, bus._matchedBranch.cum, lat, lng);
    if (mp && mp.perp <= 260) return { branch: bus._matchedBranch, proj: mp, dirSource: 'schedule', ambiguous: false };
  }

  // Layer 5: Server-persisted confirmedDir (only if schedule didn't resolve and server hint is fresh)
  if (confirmedDir && confirmedDir.fromServer && confirmedDir.bandera) {
    const targetBand = normalizeBandera(confirmedDir.bandera);
    const matched = branches.find(
      (b) => b.bandera && normalizeBandera(b.bandera) === targetBand
    );
    if (matched) {
      const cp = projectOnPolyline(matched.pts, matched.cum, lat, lng);
      if (cp && cp.perp <= 260) return { branch: matched, proj: cp, dirSource: 'persisted', ambiguous: false };
    }
  }

  // Layer 6: Pure closest branch without stop-bandera distortion (flagged ambiguous if 2+ branches overlap within 100m)
  if (projs.length === 0) return null;
  const nearCount = projs.filter((p) => p.proj.perp <= 100).length;
  return {
    branch: projs[0].branch,
    proj: projs[0].proj,
    dirSource: 'fallback',
    ambiguous: nearCount >= 2
  };
}

function applyScheduleMetaToCityBus(bus, meta, model = null) {
  if (!meta) return;
  if (meta.trip?.branch) {
    bus._matchedBranch = meta.trip.branch;
    bus._matchedTrip = meta.trip;
    if (model) bus._scheduleModel = model;
    if (meta.trip.branch.bandera) {
      bus.realBandera = meta.trip.branch.bandera;
      bus.realBanderaColor = meta.trip.branch.color || getLineColor(bus.descripcionLinea);
    }
  }
  bus.serviceNumber = meta.serviceNumber;
  bus.turnoIndex = meta.turnoIndex;
  bus.serviceTurnosCount = meta.serviceTurnosCount;
  bus.lapNumber = meta.lapNumber;
  bus.shiftLaps = meta.shiftLaps;
  bus.isCortadoBlock = meta.isCortado;
  bus.resumesFromCortado = Boolean(meta.resumesFromCortado ?? meta.blockInfo?.resumesFromCortado);
  bus.isRelevoEnLinea = meta.isRelevoEnLinea;
  bus.turnoStart = meta.startHHMM;
  bus.turnoEnd = meta.endHHMM;
  bus.turnoEndSec = typeof meta.endSec === 'number' ? meta.endSec : meta.blockInfo?.endSec ?? null;
  bus.serviceSpan = meta.startHHMM && meta.endHHMM ? `${meta.startHHMM}–${meta.endHHMM}` : '';
  bus.startPlace = meta.startPlace || meta.blockInfo?.startPlace || '';
  bus.endPlace = meta.endPlace || meta.blockInfo?.endPlace || '';
  bus.relevoToNext = Boolean(meta.relevoToNext ?? meta.blockInfo?.relevoToNext);
  bus.relevoFromPrev = Boolean(meta.relevoFromPrev ?? meta.blockInfo?.relevoFromPrev);
  bus.relevoPlace = meta.relevoPlace || meta.blockInfo?.relevoPlace || '';
  bus.prevRelevoPlace = meta.prevRelevoPlace || meta.blockInfo?.prevRelevoPlace || '';
}

function enrichCityFleetWithSchedules(buses, nowSec, todayTipo) {
  const byLine = new Map();
  const missingAssetLines = [];
  const nowMs = Date.now();
  for (const bus of buses) {
    const cod = Number(bus.codigoLinea);
    if (!byLine.has(cod)) byLine.set(cod, []);
    byLine.get(cod).push(bus);
  }
  for (const [cod, lineBuses] of byLine.entries()) {
    const branches = state.routeBranchesCache.get(cod);
    const horFile = state.horariosArchiveCache.get(cod);
    if (!branches?.length || !horFile) {
      missingAssetLines.push(cod);
      continue;
    }
    const { model } = buildEffectiveLineScheduleModel(cod, branches, getArgentinaDayKey());
    if (!model) continue;
    const matchInputs = lineBuses.map((bus) => ({
      identificadorCoche: bus.identificadorCoche,
      coche: bus.identificadorCoche,
      lat: bus.rawLat ?? bus.lat,
      lng: bus.rawLng ?? bus.lng,
      bandera: bus.descripcionBandera,
      ultimaFechaHoraGPS: bus.ultimaFechaHoraGPS,
      lastGps: bus.ultimaFechaHoraGPS,
      desvioSec: bus.desvio?.seconds || 0,
      desvioRaw: bus.desvio?.raw || '',
      lastSeenAt: bus.lastSeenAt,
      enLineaAhora: true
    }));
    const globalMatched = matchFreeFleetUnitsToModel(model, matchInputs, nowSec, state.lastRealGpsByUnit);
    for (let i = 0; i < lineBuses.length; i++) {
      const bus = lineBuses[i];
      const meta =
        globalMatched.get(bus.identificadorCoche) ||
        resolveUnitScheduleMeta(model, matchInputs[i], nowSec, state.lastRealGpsByUnit);
      if (meta) applyScheduleMetaToCityBus(bus, meta, model);

      // Sanitize intermittent SmartMovePro opposite-direction desvio glitches (e.g. -01:39 -> -50:xx) in Modo Libre too!
      if (bus.desvio && bus.identificadorCoche) {
        const unitHist = state.lastRealGpsByUnit.get(`${cod}-c${bus.identificadorCoche}`);
        const gpsClock = parseGpsStampSecOfDay(bus.ultimaFechaHoraGPS) ?? nowSec;
        const san = sanitizeLiveDesvio(
          bus.desvio,
          meta?.trip || null,
          bus.rawLat ?? bus.lat,
          bus.rawLng ?? bus.lng,
          gpsClock,
          unitHist?.lastGoodDesvio || null,
          nowMs
        );
        if (san.wasGlitch) {
          bus.desvio = san.desvio;
        } else if (san.isGood && unitHist) {
          unitHist.lastGoodDesvio = { sec: bus.desvio.seconds, raw: bus.desvio.raw, ts: nowMs };
        }
      }
    }
  }
  return missingAssetLines;
}

function getCitySimVisualPos(sim) {
  if (!sim) return null;
  if (sim.correctionGlide?.type === 'latlng' && Number.isFinite(sim.correctionGlide.curLat)) {
    return { lat: sim.correctionGlide.curLat, lng: sim.correctionGlide.curLng };
  }
  if (sim.branch) {
    return sampleBranchAtAlong(sim.branch, sim.along || 0);
  }
  return null;
}

function buildCitySimCorrectionGlide(prevSim, targetBranch, targetAlong, followSpeed = 0) {
  if (!prevSim || !prevSim.branch || !targetBranch) return null;
  const fromPos = getCitySimVisualPos(prevSim);
  const toPos = sampleBranchAtAlong(targetBranch, targetAlong);
  if (!fromPos || !toPos) return null;
  const corrDist = distanceMeters(fromPos.lat, fromPos.lng, toPos.lat, toPos.lng) ?? 0;
  if (corrDist < 6) return null;
  const safeFollow = Math.max(0, Math.min(20, Number.isFinite(followSpeed) ? followSpeed : 0));

  if (prevSim.branch === targetBranch) {
    const fromAlong = Math.max(0, Math.min(targetBranch.totalLen || 0, prevSim.along || 0));
    const alongDist = Math.abs(targetAlong - fromAlong);
    const dur = Math.max(0.65, Math.min(1.45, 0.65 + alongDist / 1100));
    return {
      type: 'along',
      fromAlong,
      targetAlong,
      elapsedSec: 0,
      durationSec: dur,
      followSpeed: safeFollow
    };
  }
  const dur = Math.max(0.70, Math.min(1.35, 0.68 + corrDist / 1200));
  return {
    type: 'latlng',
    fromLat: fromPos.lat,
    fromLng: fromPos.lng,
    targetAlong,
    elapsedSec: 0,
    durationSec: dur,
    followSpeed: safeFollow,
    curLat: fromPos.lat,
    curLng: fromPos.lng
  };
}

function reconcileCityFleetSim(buses = [], { keepOtherKeys = false } = {}) {
  const nowMs = Date.now();
  const nowSec = getArgentinaSecOfDay(new Date(nowMs));
  const effNowSvc = nowSec < 3 * 3600 ? nowSec + 86400 : nowSec;
  const todayKey = getArgentinaDayKey();
  const seenKeys = new Set();

  for (const bus of buses) {
    if (bus.driverModeActive || isDriverModeTargetBus(bus)) {
      cityFleetSim.delete(bus.key);
      applyDriverPhoneGpsOverrideToBus(bus);
      continue;
    }
    if (bus.serviceFinished) {
      cityFleetSim.delete(bus.key);
      bus.gpsLost = false;
      bus.gpsPunctualFallback = false;
      continue;
    }

    // Cross-check schedule/GPS coherence FIRST (even for offline units):
    // once end of service/turno (not relevo) arrives + >= 3 min no GPS, snap to ending punta de línea!
    const completion = evaluateServiceCompletionStatus(bus, bus._scheduleModel || null, nowSec, {
      entityType: bus._trackedEntityType || 'coche',
      nowMs
    });
    if (completion.finished) {
      bus.serviceFinished = true;
      bus.enLineaAhora = false;
      bus.finishedReason = completion.reason;
      bus.finishedLabel = completion.label;
      bus.finishedPlace = completion.endPlace;
      bus.finishedAtHHMM = completion.expectedEndHHMM;
      bus.gpsLost = false;
      bus.gpsPunctualFallback = false;
      if (completion.snapToTerminal && Number.isFinite(completion.terminalLat) && Number.isFinite(completion.terminalLng)) {
        bus.lat = completion.terminalLat;
        bus.lng = completion.terminalLng;
        bus.rawLat = completion.terminalLat;
        bus.rawLng = completion.terminalLng;
        bus.terminalSnapped = true;
      }
      cityFleetSim.delete(bus.key);
      continue;
    }

    // Offline units stay stationary at their last known position — NEVER simulated moving!
    if (bus.enLineaAhora === false) {
      cityFleetSim.delete(bus.key);
      bus.gpsLost = false;
      bus.gpsPunctualFallback = false;
      continue;
    }

    const rawLat = typeof bus.rawLat === 'number' ? bus.rawLat : bus.lat;
    const rawLng = typeof bus.rawLng === 'number' ? bus.rawLng : bus.lng;
    if (typeof rawLat !== 'number' || typeof rawLng !== 'number') continue;

    seenKeys.add(bus.key);

    const baseId = `${bus.codigoLinea}-c${bus.identificadorCoche}`;
    const rec = recordUnitGpsFix(
      baseId,
      bus.codigoLinea,
      bus.identificadorCoche,
      rawLat,
      rawLng,
      bus.ultimaFechaHoraGPS,
      nowMs,
      bus.gpsTrail
    );
    const gpsMs = parseGpsTimestampMs(bus.ultimaFechaHoraGPS);
    const gpsAgeSec = gpsMs ? Math.max(0, (nowMs - gpsMs) / 1000) : 999;

    const branches = state.routeBranchesCache.get(bus.codigoLinea) || [];
    const picked = pickCityBusBranch(bus, branches, rec, gpsMs);
    if (!picked) {
      cityFleetSim.delete(bus.key);
      continue;
    }

    let { branch, proj, dirSource, ambiguous } = picked;
    let gpsAlong = proj.along;
    const prevSim = cityFleetSim.get(bus.key);

    // Two-tier schedule continuation in EN VIVO mode when GPS has been silent/frozen:
    //  - 3–5 min (`180 <= gpsAgeSec < 300`): simulate using its last-seen desvioHorario
    //  - >= 5 min (`gpsAgeSec >= 300`): strictly follow official stop-by-stop timetable as 100% punctual (00:00)
    if (state.simulateMode && gpsAgeSec >= 180 && branches.length > 0) {
      const model =
        bus._scheduleModel || buildEffectiveLineScheduleModel(bus.codigoLinea, branches, todayKey).model || null;
      let seedTrip = bus._matchedTrip || null;
      if (!seedTrip && model) {
        const resolved = resolveUnitScheduleMeta(
          model,
          {
            coche: bus.identificadorCoche,
            lat: rawLat,
            lng: rawLng,
            bandera: bus.descripcionBandera,
            ultimaFechaHoraGPS: bus.ultimaFechaHoraGPS,
            desvioSec: bus.desvio?.seconds || 0,
            enLineaAhora: Boolean(bus.enLineaAhora ?? true)
          },
          nowSec,
          state.lastRealGpsByUnit
        );
        if (resolved?.trip) {
          seedTrip = resolved.trip;
          bus._matchedTrip = seedTrip;
          bus._scheduleModel = model;
        }
      }

      const isActiveUnit = bus.enLineaAhora !== false;
      const shiftEndSec = seedTrip?.blockInfo?.endSec ?? seedTrip?.endSec ?? 0;
      const isHistoricalFinished = !isActiveUnit && shiftEndSec > 0 && effNowSvc > shiftEndSec + 25 * 60;

      if (seedTrip && !isHistoricalFinished) {
        const isPunctual = gpsAgeSec >= 300;
        const hasExplicitDesvio = Boolean(bus.desvio && bus.desvio.status && bus.desvio.status !== 'none');
        const lastDesvioSec = isPunctual ? 0 : (bus.desvio?.seconds || 0);
        const lastGpsSec = parseGpsStampSecOfDay(bus.ultimaFechaHoraGPS);
        const originSeedTrip =
          prevSim && prevSim.mode === 'schedule' && prevSim.lastGpsMs === gpsMs && prevSim.seedTrip
            ? prevSim.seedTrip
            : seedTrip;
        const schedPos = evaluateFreeBusSchedulePos(originSeedTrip, model, nowSec, {
          desvioSec: lastDesvioSec,
          hasExplicitDesvio: !isPunctual && hasExplicitDesvio,
          lastGpsSec,
          gpsAgeSec,
          anchorLat: isPunctual ? null : rawLat,
          anchorLng: isPunctual ? null : rawLng,
          allowShiftContinuation: isActiveUnit,
          strictPunctual: isPunctual
        });
        if (schedPos && schedPos.branch && !schedPos.finished) {
          bus.gpsLost = true;
          bus.gpsPunctualFallback = isPunctual;
          bus.realBandera = schedPos.branch.bandera || bus.realBandera;
          bus.realBanderaColor = schedPos.branch.color || getLineColor(bus.descripcionLinea);
          if (schedPos.trip?.lapNumber) bus.lapNumber = schedPos.trip.lapNumber;
          if (schedPos.trip?.turnoIndex) bus.turnoIndex = schedPos.trip.turnoIndex;

          const justSwitchedTier =
            !prevSim ||
            prevSim.mode !== 'schedule' ||
            Boolean(prevSim.schedulePunctual) !== isPunctual;

          let correctionGlide = null;
          let curAlong = schedPos.along;
          if (prevSim && justSwitchedTier) {
            correctionGlide = buildCitySimCorrectionGlide(
              prevSim,
              schedPos.branch,
              schedPos.along,
              schedPos.isAtTerminal ? 0 : schedPos.speedMps
            );
            if (correctionGlide?.type === 'along') curAlong = correctionGlide.fromAlong;
          } else if (prevSim?.correctionGlide && prevSim.branch === schedPos.branch) {
            correctionGlide = prevSim.correctionGlide;
            curAlong = prevSim.along;
          } else if (
            prevSim &&
            prevSim.branch === schedPos.branch &&
            Math.abs(schedPos.along - prevSim.along) <= 450
          ) {
            curAlong = prevSim.along;
          } else if (prevSim) {
            correctionGlide = buildCitySimCorrectionGlide(
              prevSim,
              schedPos.branch,
              schedPos.along,
              schedPos.isAtTerminal ? 0 : schedPos.speedMps
            );
            if (correctionGlide?.type === 'along') curAlong = correctionGlide.fromAlong;
          }

          const nextState = {
            mode: 'schedule',
            schedulePunctual: isPunctual,
            seedTrip: originSeedTrip,
            activeTrip: schedPos.trip || originSeedTrip,
            model,
            desvioSec: lastDesvioSec,
            hasExplicitDesvio: !isPunctual && hasExplicitDesvio,
            lastGpsSec,
            anchorLat: isPunctual ? null : rawLat,
            anchorLng: isPunctual ? null : rawLng,
            allowShiftContinuation: isActiveUnit,
            branch: schedPos.branch,
            along: curAlong,
            gpsAlong,
            expectedAlong: schedPos.along,
            maxAlong: schedPos.branch.totalLen || curAlong,
            speedMps: schedPos.speedMps,
            lastGpsMs: gpsMs,
            wasSimulating: Boolean(state.simulateMode),
            correctionGlide,
            isStopped: schedPos.isAtTerminal || schedPos.speedMps <= 0.05
          };
          cityFleetSim.set(bus.key, nextState);

          const pt = getCitySimVisualPos(nextState);
          if (pt) {
            bus.lat = pt.lat;
            bus.lng = pt.lng;
          }
          continue;
        }
      }
    }

    const recoveredFromSchedule = prevSim?.mode === 'schedule';
    bus.gpsLost = false;
    bus.gpsPunctualFallback = false;

    // Anti-backwards safety guard: if real GPS moved backwards along our chosen branch (> 55m),
    // immediately flip to the paired return BANDERA (or whichever nearby branch advances forward)!
    if (prevSim && prevSim.branch === branch && gpsAlong < prevSim.gpsAlong - 55) {
      let flipped = null;
      const paired = pickPairedReturnBranch(branches, branch);
      if (paired && paired !== branch) {
        const pp = projectOnPolyline(paired.pts, paired.cum, rawLat, rawLng);
        if (pp && pp.perp <= 260) {
          flipped = { branch: paired, proj: pp };
        }
      }
      if (!flipped && rec?.prevGpsFix) {
        let bestAlt = null;
        let bestPerp = Infinity;
        for (const alt of branches) {
          if (alt === branch) continue;
          const pCur = projectOnPolyline(alt.pts, alt.cum, rawLat, rawLng);
          const pPrev = projectOnPolyline(alt.pts, alt.cum, rec.prevGpsFix.lat, rec.prevGpsFix.lng);
          if (pCur && pPrev && pCur.perp <= 260 && pCur.along - pPrev.along > 15 && pCur.perp < bestPerp) {
            bestPerp = pCur.perp;
            bestAlt = { branch: alt, proj: pCur };
          }
        }
        flipped = bestAlt;
      }
      if (flipped) {
        branch = flipped.branch;
        proj = flipped.proj;
        gpsAlong = proj.along;
        dirSource = 'reversal';
        ambiguous = false;
      }
    }

    const dirConfirmed =
      dirSource === 'vector' ||
      dirSource === 'trail' ||
      dirSource === 'lane' ||
      dirSource === 'schedule' ||
      dirSource === 'reversal';
    if ((dirConfirmed || !ambiguous) && branch.bandera) {
      bus.realBandera = branch.bandera;
      bus.realBanderaColor = branch.color || getLineColor(bus.descripcionLinea);
    }

    const matchedTrip = bus._matchedTrip && bus._matchedTrip.branch === branch ? bus._matchedTrip : null;
    const localSchedV = matchedTrip ? getTripLocalSpeedMps(matchedTrip, gpsAlong) : null;
    const nearTerminal = gpsAlong <= 120 || (branch.totalLen || 0) - gpsAlong <= 120;
    const isFreshNewFix = Boolean(gpsMs && prevSim?.lastGpsMs && gpsMs > prevSim.lastGpsMs);
    const isSameGpsFix = Boolean(
      prevSim && prevSim.mode === 'gps' && prevSim.branch === branch && !isFreshNewFix && gpsMs && prevSim.lastGpsMs === gpsMs
    );

    // Learn real reporting cadence (15–135 s) from multi-point gpsTrail + fresh fix deltas
    let cadenceSec = prevSim?.cadenceSec || null;
    if (isFreshNewFix && gpsMs && prevSim?.lastGpsMs) {
      const dtFix = (gpsMs - prevSim.lastGpsMs) / 1000;
      if (dtFix >= 5 && dtFix <= 165) {
        const samp = Math.max(15, Math.min(135, dtFix));
        cadenceSec = cadenceSec !== null ? (samp > cadenceSec ? 0.65 * samp + 0.35 * cadenceSec : 0.45 * samp + 0.55 * cadenceSec) : samp;
      }
    }
    if (cadenceSec === null && Array.isArray(rec?.gpsHist?.trail) && rec.gpsHist.trail.length >= 2) {
      const dts = [];
      const tr = rec.gpsHist.trail;
      for (let tIdx = 1; tIdx < tr.length; tIdx++) {
        const msA = tr[tIdx - 1]?.gpsMs;
        const msB = tr[tIdx]?.gpsMs;
        if (typeof msA === 'number' && typeof msB === 'number') {
          const dt = (msB - msA) / 1000;
          if (dt >= 5 && dt <= 165) dts.push(dt);
        }
      }
      if (dts.length > 0) {
        const sorted = dts.slice(-4).sort((a, b) => a - b);
        cadenceSec = Math.max(15, Math.min(135, sorted[Math.floor(sorted.length / 2)]));
      }
    }
    const effCadenceSec = Math.max(15, Math.min(135, cadenceSec || 75));

    // Learn real cruising speed & corridor pace factor from penultimate -> latest real GPS fix
    let paceFactor = Number.isFinite(prevSim?.paceFactor) ? prevSim.paceFactor : 1.0;
    let speedMps =
      prevSim && prevSim.mode === 'gps' && prevSim.speedMps > 1.0
        ? prevSim.speedMps
        : localSchedV ?? 4.8;
    let isStopped = nearTerminal || (!dirConfirmed && ambiguous) || (gpsAgeSec >= 175 && !matchedTrip);
    let hasConfirmedMove = Boolean(prevSim?.hasConfirmedMove);
    const prevFix = rec?.prevGpsFix;
    if (!isStopped && prevFix && gpsMs && prevFix.gpsMs) {
      const dtPrev = (gpsMs - prevFix.gpsMs) / 1000;
      if (dtPrev >= 4 && dtPrev <= 195) {
        const moved = distanceMeters(prevFix.lat, prevFix.lng, rawLat, rawLng) ?? 0;
        if (moved < 14 && dtPrev >= 12) {
          isStopped = true;
          speedMps = 0;
        } else if (moved >= 14 && moved < Math.max(2400, dtPrev * 30)) {
          const measured = Math.max(1.5, Math.min(22.0, (moved * 1.03) / dtPrev));
          hasConfirmedMove = true;
          speedMps =
            prevSim && !prevSim.isStopped && prevSim.speedMps > 1.0 && isFreshNewFix
              ? measured * 0.65 + prevSim.speedMps * 0.35
              : measured;
          if (matchedTrip && (!isSameGpsFix || !prevSim)) {
            const pPrev = projectOnPolyline(branch.pts, branch.cum, prevFix.lat, prevFix.lng);
            if (pPrev && pPrev.perp <= 165 && gpsAlong - pPrev.along >= 18) {
              const instPace = measureTripPaceFactor(matchedTrip, pPrev.along, gpsAlong, dtPrev);
              if (instPace !== null) {
                paceFactor = prevSim && isFreshNewFix
                  ? Math.max(0.55, Math.min(1.55, 0.65 * instPace + 0.35 * paceFactor))
                  : instPace;
              }
            }
          }
        }
      }
    }

    // Time-compensated position at NOW: project from P(ultimaFechaHoraGPS) over gpsAgeSec using corridor speed profile!
    const branchEnd = Math.max(0, (branch.totalLen || 0) - 12);
    const maxCompSec = Math.max(120, Math.min(165, effCadenceSec * 1.25));
    let ageAdvance = 0;
    if (!isStopped && gpsAgeSec > 0.5 && gpsAgeSec < 178) {
      const effAgeSec = Math.min(gpsAgeSec, maxCompSec) * (hasConfirmedMove ? 1.0 : 0.88);
      if (matchedTrip) {
        const projNow = projectAlongTripBySeconds(matchedTrip, gpsAlong, effAgeSec, paceFactor, branchEnd);
        if (projNow && Number.isFinite(projNow.deltaMeters)) {
          ageAdvance = projNow.deltaMeters;
          if (projNow.localSpeedMps > 1.2) speedMps = projNow.localSpeedMps;
        } else {
          ageAdvance = effAgeSec * speedMps;
        }
      } else {
        ageAdvance = effAgeSec * speedMps;
      }
    }

    const targetAlong = Math.min(branchEnd, gpsAlong + ageAdvance);
    const refSpeed = Math.max(speedMps, localSchedV || 0, 4.5);
    const maxLeadMeters = Math.min(2400, Math.max(220, refSpeed * Math.max(effCadenceSec * 1.45, 135)));
    const maxAlong = isStopped ? gpsAlong : Math.min(branchEnd, gpsAlong + maxLeadMeters);

    let curAlong = targetAlong;
    let nextExpectedAlong = Math.min(maxAlong, targetAlong);
    let correctionGlide = null;

    if (state.simulateMode && recoveredFromSchedule && prevSim) {
      // GPS returned after 3–5 min / 5+ min schedule simulation:
      // Smooth, brisk (~0.65–1.45 s), exact correction directly to the new real GPS position!
      correctionGlide = buildCitySimCorrectionGlide(prevSim, branch, targetAlong, isStopped ? 0 : speedMps);
      if (correctionGlide?.type === 'along') curAlong = correctionGlide.fromAlong;
      nextExpectedAlong = Math.min(maxAlong, targetAlong);
    } else if (prevSim && prevSim.branch === branch) {
      if (isSameGpsFix && prevSim.wasSimulating) {
        // Same GPS fix across 10s polls: keep smooth 60fps marker position (and any active recovery glide) untouched!
        curAlong = prevSim.along;
        correctionGlide = prevSim.correctionGlide || null;
        nextExpectedAlong = Math.min(maxAlong, Math.max(prevSim.expectedAlong ?? prevSim.along, targetAlong));
      } else if (isStopped) {
        if (state.simulateMode && Math.abs(gpsAlong - prevSim.along) > 12) {
          correctionGlide = buildCitySimCorrectionGlide(prevSim, branch, gpsAlong, 0);
          curAlong = correctionGlide?.type === 'along' ? correctionGlide.fromAlong : gpsAlong;
        } else {
          curAlong = gpsAlong;
        }
        nextExpectedAlong = gpsAlong;
      } else if (prevSim.wasSimulating) {
        // Fresh GPS fix (NOW vs NOW): smooth continuous motion for moderate drift; brisk glide for large jumps!
        const diff = targetAlong - prevSim.along;
        if (diff >= -320 && diff <= 750) {
          curAlong = prevSim.along;
        } else if (state.simulateMode) {
          correctionGlide = buildCitySimCorrectionGlide(prevSim, branch, targetAlong, speedMps);
          if (correctionGlide?.type === 'along') curAlong = correctionGlide.fromAlong;
        }
      }
    } else if (state.simulateMode && prevSim && prevSim.wasSimulating && prevSim.branch !== branch) {
      // Branch/leg change on fresh GPS: brisk smooth glide instead of instant teleport
      correctionGlide = buildCitySimCorrectionGlide(prevSim, branch, targetAlong, isStopped ? 0 : speedMps);
    }
    curAlong = Math.max(0, Math.min(branch.totalLen, curAlong));

    const nextGpsState = {
      mode: 'gps',
      schedulePunctual: false,
      branch,
      matchedTrip,
      paceFactor,
      cadenceSec: effCadenceSec,
      hasConfirmedMove,
      wasSimulating: Boolean(state.simulateMode),
      along: curAlong,
      gpsAlong,
      expectedAlong: Math.min(maxAlong, nextExpectedAlong),
      maxAlong,
      speedMps: isStopped ? 0 : speedMps,
      lastGpsMs: gpsMs,
      correctionGlide,
      isStopped
    };
    cityFleetSim.set(bus.key, nextGpsState);

    if (state.simulateMode) {
      const pt = getCitySimVisualPos(nextGpsState);
      if (pt) {
        bus.lat = pt.lat;
        bus.lng = pt.lng;
      }
    } else {
      bus.lat = rawLat;
      bus.lng = rawLng;
    }
  }

  if (!keepOtherKeys) {
    for (const k of cityFleetSim.keys()) {
      if (!seenKeys.has(k) && !k.startsWith('track:')) cityFleetSim.delete(k);
    }
  }
}

function stepCityFleetSim(dtSec, busesList = state.allFleetBuses) {
  if (!state.simulateMode || !Array.isArray(busesList) || busesList.length === 0) return;
  const nowMs = Date.now();
  const nowSec = getArgentinaSecOfDay(new Date(nowMs));

  for (let i = 0; i < busesList.length; i++) {
    const bus = busesList[i];
    if (bus.driverModeActive || isDriverModeTargetBus(bus)) continue;
    const sim = cityFleetSim.get(bus.key);
    if (!sim || !sim.branch) continue;

    // ── Crisp, smooth ease-out glide on GPS recovery or 5-min punctual transition ──
    if (sim.correctionGlide) {
      const g = sim.correctionGlide;
      g.elapsedSec += dtSec;
      const u = Math.max(0, Math.min(1, g.elapsedSec / Math.max(0.15, g.durationSec)));
      const eased = 1 - Math.pow(1 - u, 3);
      const maxBranchAlong = sim.branch.totalLen || g.targetAlong || 0;
      const liveTargetAlong = Math.max(0, Math.min(maxBranchAlong, g.targetAlong + g.followSpeed * g.elapsedSec));

      if (g.type === 'along') {
        sim.along = Math.max(0, Math.min(maxBranchAlong, g.fromAlong + (liveTargetAlong - g.fromAlong) * eased));
        sim.expectedAlong = Math.min(sim.maxAlong ?? maxBranchAlong, liveTargetAlong);
      } else {
        sim.along = liveTargetAlong;
        sim.expectedAlong = Math.min(sim.maxAlong ?? maxBranchAlong, liveTargetAlong);
        const tp = sampleBranchAtAlong(sim.branch, liveTargetAlong);
        if (tp) {
          g.curLat = g.fromLat + (tp.lat - g.fromLat) * eased;
          g.curLng = g.fromLng + (tp.lng - g.fromLng) * eased;
        }
      }

      if (u >= 1) {
        sim.along = liveTargetAlong;
        sim.expectedAlong = Math.min(sim.maxAlong ?? maxBranchAlong, liveTargetAlong);
        sim.correctionGlide = null;
      }

      const pt = getCitySimVisualPos(sim);
      if (pt) {
        bus.lat = pt.lat;
        bus.lng = pt.lng;
        bus._posChanged = true;
      }
      continue;
    }

    // ── Schedule-driven smooth 60fps motion (3–5 min last-seen desvio; >= 5 min strict 00:00 punctual) ──
    if (sim.mode === 'schedule' && sim.seedTrip) {
      const liveAgeSec = sim.lastGpsMs ? Math.max(0, (nowMs - sim.lastGpsMs) / 1000) : 999;
      let justUpgradedPunctual = false;
      if (!sim.schedulePunctual && liveAgeSec >= 300) {
        sim.schedulePunctual = true;
        sim.desvioSec = 0;
        sim.hasExplicitDesvio = false;
        sim.anchorLat = null;
        sim.anchorLng = null;
        bus.gpsPunctualFallback = true;
        justUpgradedPunctual = true;
      }

      const pos = evaluateFreeBusSchedulePos(sim.seedTrip, sim.model, nowSec, {
        desvioSec: sim.schedulePunctual ? 0 : (sim.desvioSec || 0),
        hasExplicitDesvio: !sim.schedulePunctual && Boolean(sim.hasExplicitDesvio),
        lastGpsSec: sim.lastGpsSec ?? null,
        gpsAgeSec: liveAgeSec,
        anchorLat: sim.schedulePunctual ? null : (sim.anchorLat ?? null),
        anchorLng: sim.schedulePunctual ? null : (sim.anchorLng ?? null),
        allowShiftContinuation: Boolean(sim.allowShiftContinuation),
        strictPunctual: Boolean(sim.schedulePunctual)
      });
      if (!pos || !pos.branch || pos.finished) {
        sim.isStopped = true;
        sim.speedMps = 0;
        continue;
      }

      if (justUpgradedPunctual) {
        const glide = buildCitySimCorrectionGlide(
          sim,
          pos.branch,
          pos.along,
          pos.isAtTerminal ? 0 : pos.speedMps
        );
        sim.branch = pos.branch;
        sim.activeTrip = pos.trip || sim.activeTrip || sim.seedTrip;
        if (pos.branch.bandera) {
          bus.realBandera = pos.branch.bandera;
          bus.realBanderaColor = pos.branch.color || getLineColor(bus.descripcionLinea);
        }
        if (pos.trip?.lapNumber) bus.lapNumber = pos.trip.lapNumber;
        if (pos.trip?.turnoIndex) bus.turnoIndex = pos.trip.turnoIndex;
        if (glide) {
          sim.correctionGlide = glide;
          sim.along = glide.type === 'along' ? glide.fromAlong : pos.along;
          const pt = getCitySimVisualPos(sim);
          if (pt) {
            bus.lat = pt.lat;
            bus.lng = pt.lng;
            bus._posChanged = true;
          }
          continue;
        }
        sim.along = pos.along;
      } else if (pos.branch !== sim.branch) {
        const glide = buildCitySimCorrectionGlide(
          sim,
          pos.branch,
          pos.along,
          pos.isAtTerminal ? 0 : pos.speedMps
        );
        sim.branch = pos.branch;
        sim.along = pos.along;
        sim.activeTrip = pos.trip || sim.activeTrip || sim.seedTrip;
        if (pos.branch.bandera) {
          bus.realBandera = pos.branch.bandera;
          bus.realBanderaColor = pos.branch.color || getLineColor(bus.descripcionLinea);
        }
        if (pos.trip?.lapNumber) bus.lapNumber = pos.trip.lapNumber;
        if (pos.trip?.turnoIndex) bus.turnoIndex = pos.trip.turnoIndex;
        if (glide) {
          sim.correctionGlide = glide;
          const pt = getCitySimVisualPos(sim);
          if (pt) {
            bus.lat = pt.lat;
            bus.lng = pt.lng;
            bus._posChanged = true;
          }
          continue;
        }
      } else {
        sim.activeTrip = pos.trip || sim.activeTrip || sim.seedTrip;
        if (pos.trip?.lapNumber) bus.lapNumber = pos.trip.lapNumber;
        if (pos.trip?.turnoIndex) bus.turnoIndex = pos.trip.turnoIndex;
        if (pos.isAtTerminal && pos.speedMps <= 0.05) {
          sim.isStopped = true;
          sim.speedMps = 0;
          if (Math.abs(pos.along - sim.along) > 1) {
            sim.along = pos.along;
          }
        } else {
          sim.isStopped = false;
          const gap = pos.along - sim.along;
          let effSpeed;
          if (gap < -8) {
            effSpeed = Math.max(0.4, pos.speedMps * 0.25);
          } else {
            effSpeed = Math.max(0.5, Math.min(25.0, pos.speedMps + Math.max(0, Math.min(6.0, gap / 4.0))));
          }
          sim.speedMps = effSpeed;
          const nextAlong = Math.min(sim.branch.totalLen || pos.along, sim.along + effSpeed * dtSec);
          if (nextAlong - sim.along < 0.005) continue;
          sim.along = nextAlong;
        }
      }

      const pt = sampleBranchAtAlong(sim.branch, sim.along);
      if (pt) {
        bus.lat = pt.lat;
        bus.lng = pt.lng;
        bus._posChanged = true;
      }
      continue;
    }

    if (sim.isStopped) continue;

    const localSchedSpeed = sim.matchedTrip
      ? getPaceAdjustedTripSpeedMps(sim.matchedTrip, sim.along, sim.paceFactor || 1.0)
      : null;
    const baseSpeed = localSchedSpeed ?? sim.speedMps;
    if (baseSpeed <= 0.1) continue;
    sim.speedMps = baseSpeed;

    // Advance expectedAlong continuously at corridor-adapted pace so 60–120 s AVL gaps track physical street progress
    sim.expectedAlong = Math.min(sim.maxAlong, (sim.expectedAlong ?? sim.along) + baseSpeed * dtSec);

    const gap = sim.expectedAlong - sim.along;
    let effSpeed = baseSpeed;
    if (gap < -12) {
      // Gently bleed genuine overshoot so real GPS catches up without backjumping
      effSpeed *= Math.max(0.30, 1 + gap / 180);
    } else if (gap > 12) {
      // Smoothly close real lag when bus moved ahead of prior estimate
      effSpeed *= Math.min(1.65, 1 + gap / 90);
    }

    // Soft coast-down near maxAlong ceiling (preserving motion until 180 s schedule handoff when matched)
    const remToMax = sim.maxAlong - sim.along;
    if (remToMax <= 0.05) continue;
    if (remToMax < 45) {
      const floorRatio = sim.matchedTrip ? 0.45 : 0.12;
      effSpeed *= Math.max(floorRatio, remToMax / 45);
    }

    const nextAlong = Math.min(sim.maxAlong, sim.along + effSpeed * dtSec);
    if (nextAlong - sim.along < 0.005) continue;
    sim.along = nextAlong;
    const pt = sampleBranchAtAlong(sim.branch, sim.along);
    if (pt) {
      bus.lat = pt.lat;
      bus.lng = pt.lng;
      bus._posChanged = true;
    }
  }
}

function filterActiveCityFleetBuses(buses, nowSec = getArgentinaSecOfDay(), nowMs = Date.now()) {
  if (!Array.isArray(buses) || buses.length === 0) return [];
  const active = [];
  for (const bus of buses) {
    if (bus.serviceFinished || bus.enLineaAhora === false) {
      cityFleetSim.delete(bus.key);
      continue;
    }
    const comp = evaluateServiceCompletionStatus(bus, bus._scheduleModel || null, nowSec, {
      entityType: 'coche',
      nowMs
    });
    if (comp.finished) {
      bus.serviceFinished = true;
      bus.enLineaAhora = false;
      bus.finishedReason = comp.reason;
      bus.finishedLabel = comp.label;
      bus.finishedPlace = comp.endPlace;
      bus.finishedAtHHMM = comp.expectedEndHHMM;
      if (comp.snapToTerminal && Number.isFinite(comp.terminalLat) && Number.isFinite(comp.terminalLng)) {
        bus.lat = comp.terminalLat;
        bus.lng = comp.terminalLng;
        bus.rawLat = comp.terminalLat;
        bus.rawLng = comp.terminalLng;
        bus.terminalSnapped = true;
      }
      cityFleetSim.delete(bus.key);
      continue;
    }
    active.push(bus);
  }
  return active;
}

/**
 * Reconciles stale Worker "enLineaAhora" flags against the real schedule + GPS + terminal
 * coherence engine (`evaluateServiceCompletionStatus`), returning shallow copies where cars
 * or drivers whose service/turno already finished are immediately marked offline (`Finalizó`)
 * and snapped to their ending punta de línea when applicable.
 */
function sanitizeLiveFleetAgainstSchedule(allCoches, allChoferes, model, nowSec) {
  const rawCars = Array.isArray(allCoches) ? allCoches : [];
  const rawDrivers = Array.isArray(allChoferes) ? allChoferes : [];
  if (!model) {
    return { coches: rawCars, choferes: rawDrivers, liveMatchByCoche: new Map() };
  }
  const nowMs = Date.now();
  const rawLiveCoches = rawCars.filter((c) => c.enLineaAhora);
  const rawMatchByCoche =
    rawLiveCoches.length > 0
      ? matchFreeFleetUnitsToModel(model, rawLiveCoches, nowSec, state.lastRealGpsByUnit)
      : new Map();

  const normDrv = (s) => String(s || '').trim().toUpperCase().replace(/\s+/g, ' ');
  const sameDrv = (legA, nameA, legB, nameB) => {
    const la = String(legA || '').trim().toUpperCase();
    const lb = String(legB || '').trim().toUpperCase();
    if (la && lb) return la === lb;
    const na = normDrv(nameA);
    const nb = normDrv(nameB);
    return Boolean(na && nb && na === nb);
  };
  const applyTerminalCoords = (comp) =>
    comp?.snapToTerminal && Number.isFinite(comp.terminalLat) && Number.isFinite(comp.terminalLng)
      ? {
          lat: comp.terminalLat,
          lng: comp.terminalLng,
          lastLat: comp.terminalLat,
          lastLng: comp.terminalLng,
          terminalSnapped: true
        }
      : {};

  const liveCarById = new Map();
  const finishedCarIds = new Set();
  const coches = rawCars.map((c) => {
    const meta = c.enLineaAhora
      ? rawMatchByCoche.get(c.coche) || resolveUnitScheduleMeta(model, c, nowSec)
      : resolveUnitScheduleMeta(model, c, nowSec);
    const comp = meta
      ? evaluateServiceCompletionStatus(c, model, nowSec, {
          entityType: 'coche',
          srvMeta: meta,
          nowMs
        })
      : null;
    if (c.enLineaAhora) {
      if (comp?.finished) {
        finishedCarIds.add(c.coche);
        return {
          ...c,
          ...applyTerminalCoords(comp),
          enLineaAhora: false,
          serviceFinished: true,
          finishedReason: comp.reason,
          finishedLabel: comp.label,
          finishedPlace: comp.endPlace,
          finishedAtHHMM: comp.expectedEndHHMM
        };
      }
      liveCarById.set(c.coche, c);
      return c;
    }
    if (comp?.finished) {
      return {
        ...c,
        ...applyTerminalCoords(comp),
        serviceFinished: true,
        finishedReason: comp.reason,
        finishedLabel: comp.label,
        finishedPlace: comp.endPlace,
        finishedAtHHMM: comp.expectedEndHHMM
      };
    }
    return c;
  });

  const liveMatchByCoche = new Map();
  for (const [carId, meta] of rawMatchByCoche.entries()) {
    if (!finishedCarIds.has(carId)) liveMatchByCoche.set(carId, meta);
  }

  const choferes = rawDrivers.map((d) => {
    const liveCar = d.lastCoche ? liveCarById.get(d.lastCoche) || null : null;
    const carTakenByOtherDriver = Boolean(
      liveCar &&
        (liveCar.lastChoferLegajo || liveCar.lastChoferNombre) &&
        !sameDrv(d.choferLegajo, d.choferNombre, liveCar.lastChoferLegajo, liveCar.lastChoferNombre)
    );
    const meta =
      (!carTakenByOtherDriver && d.enLineaAhora && d.lastCoche && rawMatchByCoche.get(d.lastCoche)) ||
      resolveUnitScheduleMeta(model, d, nowSec);
    const comp = meta
      ? evaluateServiceCompletionStatus(d, model, nowSec, {
          entityType: 'chofer',
          srvMeta: meta,
          nowMs
        })
      : null;

    if (d.enLineaAhora) {
      if (comp?.finished || carTakenByOtherDriver || (d.lastCoche && finishedCarIds.has(d.lastCoche))) {
        return {
          ...d,
          ...applyTerminalCoords(comp),
          enLineaAhora: false,
          serviceFinished: true,
          finishedReason: comp?.reason || (carTakenByOtherDriver ? 'turno_ended' : 'service_ended'),
          finishedLabel: comp?.label || (carTakenByOtherDriver ? 'Turno finalizado' : 'Servicio finalizado'),
          finishedPlace: comp?.endPlace || '',
          finishedAtHHMM: comp?.expectedEndHHMM || ''
        };
      }
      return d;
    }
    if (comp?.finished) {
      return {
        ...d,
        ...applyTerminalCoords(comp),
        serviceFinished: true,
        finishedReason: comp.reason,
        finishedLabel: comp.label,
        finishedPlace: comp.endPlace,
        finishedAtHHMM: comp.expectedEndHHMM
      };
    }
    return d;
  });

  return { coches, choferes, liveMatchByCoche };
}

let allFleetFetchSeq = 0;
async function refreshAllFleetBuses({ fit = false, silent = true } = {}) {
  if (!state.allFleetMode) return;
  const seq = ++allFleetFetchSeq;
  state.allFleetLoading = true;
  updateAllFleetButtonUi();
  try {
    const res = await api.flotaActiva({ live: true });
    if (!state.allFleetMode || seq !== allFleetFetchSeq) return;
    const rawUnits = Array.isArray(res?.data?.units) ? res.data.units : [];
    const byKey = new Map();
    for (const u of rawUnits) {
      if (!u.codigoLinea || !u.coche) continue;
      if (!Number.isFinite(Number(u.lat)) || !Number.isFinite(Number(u.lng))) continue;
      const obj = buildCityFleetBusObject(u);
      byKey.set(obj.key, obj);
    }
    // Also merge any fresh live buses currently seen at the active stop or corridor radar
    for (const b of [...(state.arribos || []), ...(state.corridorFleet || [])]) {
      if (b.isPredicted || b.gpsLost || b.serviceFinished) continue;
      const cod = Number(b.codigoLinea);
      const coche = String(b.identificadorCoche || b.coche || '').trim();
      const la = typeof b.lat === 'number' ? b.lat : parseFloat(b.latitud);
      const ln = typeof b.lng === 'number' ? b.lng : parseFloat(b.longitud);
      if (!cod || !coche || Number.isNaN(la) || Number.isNaN(ln) || (la === 0 && ln === 0)) continue;
      const key = `city:${cod}:${coche}`;
      const existing = byKey.get(key);
      const bMs = parseGpsTimestampMs(b.ultimaFechaHoraGPS) || 0;
      const exMs = existing ? parseGpsTimestampMs(existing.ultimaFechaHoraGPS) || 0 : 0;
      if (!existing || bMs > exMs) {
        byKey.set(
          key,
          buildCityFleetBusObject({
            codigoLinea: cod,
            descripcionLinea: b.descripcionLinea,
            coche,
            choferNombre: b.choferNombre || existing?.choferNombre,
            choferLegajo: b.choferLegajo || existing?.choferLegajo,
            esAdaptado: b.esAdaptado || existing?.esAdaptado,
            bandera: b.realBandera || b.descripcionBandera || existing?.descripcionBandera,
            lat: la,
            lng: ln,
            desvioRaw: b.desvio?.raw || b.desvioHorario || existing?.desvio?.raw || '',
            desvioSec: b.desvio?.seconds || existing?.desvio?.seconds || 0,
            ultimaGps: b.ultimaFechaHoraGPS || existing?.ultimaFechaHoraGPS || ''
          })
        );
      }
    }

    // Enrich with cached immutable schedule models immediately when already loaded
    const nowSec = getArgentinaSecOfDay();
    const todayTipo = getArgentinaTodayTipo();
    const candidateBuses = Array.from(byKey.values());
    const missingAssetLines = enrichCityFleetWithSchedules(candidateBuses, nowSec, todayTipo);
    state.allFleetBuses = filterActiveCityFleetBuses(candidateBuses, nowSec);

    if (state.driverMode.active) applyDriverOverrideAcrossAllPools({ updateUi: false, moveMap: false });
    reconcileCityFleetSim(state.allFleetBuses);
    transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: state.selectedBusKey, simulateMode: state.simulateMode });
    updateAllFleetButtonUi();
    proModules?.syncLiveBadge();
    if (state.allFleetRosterOpen) renderAllFleetRoster();
    if (state.simulateMode && state.allFleetBuses.length > 0) {
      startSimLoop();
    }

    // Load both street polylines AND immutable schedules for active lines in the background (cached forever)
    // so every bus has exact BANDERA direction lock + Service/Turno/Vuelta + completion coherence in EN VIVO mode
    if (missingAssetLines.length > 0) {
      ensureScheduleAssetsLoaded(missingAssetLines)
        .then(() => {
          if (!state.allFleetMode || seq !== allFleetFetchSeq) return;
          const postNowSec = getArgentinaSecOfDay();
          enrichCityFleetWithSchedules(state.allFleetBuses, postNowSec, getArgentinaTodayTipo());
          state.allFleetBuses = filterActiveCityFleetBuses(state.allFleetBuses, postNowSec);
          if (state.driverMode.active) applyDriverOverrideAcrossAllPools({ updateUi: false, moveMap: false });
          reconcileCityFleetSim(state.allFleetBuses);
          transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: state.selectedBusKey, simulateMode: state.simulateMode });
          updateAllFleetButtonUi();
          if (state.allFleetRosterOpen) renderAllFleetRoster();
          if (state.inspectorOpen && state.selectedBusKey?.startsWith('city:')) {
            const refreshed = state.allFleetBuses.find((b) => b.key === state.selectedBusKey);
            if (refreshed) updateInspectorFields(refreshed);
            else closeBusInspector();
          }
          if (state.simulateMode && state.allFleetBuses.length > 0) {
            startSimLoop();
          }
        })
        .catch(() => {});
    }

    // If user currently has a city-fleet bus open in the docked strip, refresh fields & keep following
    if (state.inspectorOpen && state.selectedBusKey?.startsWith('city:')) {
      const refreshed = state.allFleetBuses.find((b) => b.key === state.selectedBusKey);
      if (refreshed) {
        updateInspectorFields(refreshed);
        if (state.followSelectedBus && !refreshed.driverModeActive) transitMap.followBus(refreshed);
      }
    }

    if (fit && state.allFleetBuses.length > 0 && !state.activeStop) {
      transitMap.fitFleet(state.allFleetBuses);
    }
    if (!silent) {
      const fromCache = Boolean(res?.isOfflineCache || state.isOffline);
      showToast(
        state.allFleetBuses.length > 0
          ? fromCache
            ? `Sin conexión · ${state.allFleetBuses.length} colectivos desde caché local`
            : `${state.allFleetBuses.length} colectivos circulando en todas las líneas`
          : 'No se detectaron colectivos activos en este momento',
        state.allFleetBuses.length > 0 ? (fromCache ? 'info' : 'success') : 'info',
        2600
      );
      announce(
        `${state.allFleetBuses.length} colectivos ${fromCache ? 'guardados en caché local' : 'circulando'} visibles en el mapa. Tocá cualquier unidad para ver sus datos.`
      );
    }
  } catch {
    if (!silent) {
      showToast('No se pudo consultar la flota general en este momento', 'warn', 2600);
    }
  } finally {
    if (seq === allFleetFetchSeq) {
      state.allFleetLoading = false;
      updateAllFleetButtonUi();
    }
  }
}

async function openAllFleetBusInspector(busKey) {
  const bus = state.allFleetBuses.find((b) => b.key === busKey);
  if (!bus) return;

  if (state.dockExpanded) {
    setSheetIndex(1, { silent: true });
  }
  haptic('light');
  state.selectedBusKey = bus.key;
  state.inspectorOpen = true;
  state.followSelectedBus = !bus.serviceFinished;
  updateInspectorFields(bus);
  el.busInspector.classList.remove('hidden');
  syncInspectorLayoutHeight();
  transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: bus.key, simulateMode: state.simulateMode });
  const targetZoom = Math.max(15.5, transitMap.map.getZoom());
  transitMap.focusBus(bus, targetZoom);
  requestAnimationFrame(() => {
    if (state.inspectorOpen && state.selectedBusKey === bus.key) {
      syncInspectorLayoutHeight();
      transitMap.focusBus(bus, targetZoom);
    }
  });

  // Resolve exact immutable Service / Turno / Vuelta & true BANDERA asynchronously if that line's archive wasn't loaded yet
  await ensureScheduleAssetsLoaded([bus.codigoLinea]);
  const branches = state.routeBranchesCache.get(bus.codigoLinea) || [];
  const horFile = state.horariosArchiveCache.get(bus.codigoLinea) || null;
  if (branches.length && horFile) {
    const { model } = buildEffectiveLineScheduleModel(bus.codigoLinea, branches, getArgentinaDayKey());
    const nowSec = getArgentinaSecOfDay();
    const meta = resolveUnitScheduleMeta(
      model,
      {
        lat: bus.rawLat ?? bus.lat,
        lng: bus.rawLng ?? bus.lng,
        bandera: bus.descripcionBandera,
        lastGps: bus.ultimaFechaHoraGPS,
        desvioSec: bus.desvio?.seconds || 0,
        desvioRaw: bus.desvio?.raw || '',
        lastSeenAt: bus.lastSeenAt,
        enLineaAhora: true
      },
      nowSec
    );
    if (meta) {
      applyScheduleMetaToCityBus(bus, meta);
      bus._scheduleModel = model;
      reconcileCityFleetSim(state.allFleetBuses);
      transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: state.selectedBusKey, simulateMode: state.simulateMode });
      if (state.inspectorOpen && state.selectedBusKey === bus.key) {
        updateInspectorFields(bus);
      }
    }
  }
}

function toggleAllFleetMode(forceState = null) {
  const next = typeof forceState === 'boolean' ? forceState : !state.allFleetMode;
  state.allFleetMode = next;
  if (state.allFleetTimerId) {
    clearInterval(state.allFleetTimerId);
    state.allFleetTimerId = null;
  }
  haptic('light');
  if (!next) {
    state.allFleetBuses = [];
    state.allFleetLoading = false;
    closeAllFleetRosterModal();
    cityFleetSim.clear();
    if (!state.activeStop && !state.trackedUnit) stopSimLoop();
    transitMap.clearAllFleetBuses();
    if (state.selectedBusKey?.startsWith('city:')) {
      closeBusInspector();
    }
    updateAllFleetButtonUi();
    showToast('Capa de todos los colectivos ocultada', 'info', 1800);
    announce('Capa de todos los colectivos desactivada.');
    return;
  }

  if (state.dockExpanded) {
    setSheetIndex(1, { silent: true });
  }
  updateAllFleetButtonUi();
  refreshAllFleetBuses({ fit: !state.activeStop, silent: false });
  state.allFleetTimerId = setInterval(() => {
    if (!state.isAppPaused && state.allFleetMode) {
      refreshAllFleetBuses({ fit: false, silent: true });
    }
  }, REFRESH_INTERVAL_SEC * 1000);
}

// ============================================================================
// Global Vertical Chronological Events Timeline (-7d History / Today / +7d)
// ============================================================================
const EVENTS_MAX_PAST_DAYS = 14;
const EVENTS_MAX_FUTURE_DAYS = 7;
const eventsLineModelCache = new Map(); // `${codLinea}:${tipoDia}` -> LineScheduleModel | null

function formatEventsDayNavLabel(dayKey, todayKey, offset = 0) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  const ddmm = m ? `${m[3]}/${m[2]}` : dayKey;
  const dowIdx = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay() : 0;
  const dowShort = SHORT_DOW_ES[dowIdx] || '';
  const sysDay = resolveSystemDayTipo(dayKey);
  const tipo = sysDay.tipo;
  const tipoLabel = sysDay.tipoLabel;
  if (offset === 0 || dayKey === todayKey) {
    return { main: `Hoy · ${dowShort} ${ddmm}`, shortBadge: 'Hoy', tipo, tipoLabel };
  }
  if (offset === -1 || dayKey === shiftDayKey(todayKey, -1)) {
    return { main: `Ayer · ${dowShort} ${ddmm}`, shortBadge: 'Ayer', tipo, tipoLabel };
  }
  if (offset === 1 || dayKey === shiftDayKey(todayKey, 1)) {
    return { main: `Mañana · ${dowShort} ${ddmm}`, shortBadge: 'Mañana', tipo, tipoLabel };
  }
  return { main: `${dowShort} ${ddmm}`, shortBadge: `${dowShort} ${ddmm}`, tipo, tipoLabel };
}

function formatRelativeEventTime(diffSec) {
  if (Math.abs(diffSec) <= 900) return 'AHORA';
  const absMin = Math.round(Math.abs(diffSec) / 60);
  const h = Math.floor(absMin / 60);
  const m = absMin % 60;
  const span = h > 0 ? (m > 0 ? `${h}h ${m}m` : `${h}h`) : `${Math.max(1, absMin)}m`;
  return diffSec > 0 ? `en ${span}` : `hace ${span}`;
}

function getOrBuildEventsLineModel(codLinea, tipoDia, dayKey = '') {
  const key = dayKey ? `${codLinea}:${dayKey}` : `${codLinea}:${tipoDia}`;
  if (eventsLineModelCache.has(key)) return eventsLineModelCache.get(key);
  const branches = state.routeBranchesCache.get(Number(codLinea)) || [];
  if (!branches.length) return null;
  const { model } = dayKey
    ? buildEffectiveLineScheduleModel(Number(codLinea), branches, dayKey)
    : buildEffectiveLineScheduleModel(Number(codLinea), branches, getArgentinaDayKey(), tipoDia);
  eventsLineModelCache.set(key, model || null);
  return model || null;
}

function buildGlobalEventsForDay(dayOffset = 0, bundleData = null) {
  const todayKey = getArgentinaDayKey();
  const clampedOffset = Math.max(-EVENTS_MAX_PAST_DAYS, Math.min(EVENTS_MAX_FUTURE_DAYS, Number(dayOffset) || 0));
  const targetDayKey = shiftDayKey(todayKey, clampedOffset);
  const targetTipo = getTipoDiaForDayKey(targetDayKey);
  const isToday = clampedOffset === 0;
  const isPastDay = clampedOffset < 0;
  const isFutureDay = clampedOffset > 0;
  const nowSec = getArgentinaSecOfDay();
  const nowSvcSec = nowSec < 3 * 3600 ? nowSec + 86400 : nowSec;

  const lines = Array.isArray(state.lineas) ? state.lineas : [];
  const events = [];

  for (const linea of lines) {
    const cod = Number(linea?.codigo);
    if (!cod) continue;
    const lineName = String(linea.descripcion || `L${cod}`);
    const model = getOrBuildEventsLineModel(cod, targetTipo, targetDayKey);
    const services = Array.isArray(model?.fleetSummary?.services) ? model.fleetSummary.services : [];
    if (services.length === 0) continue;

    let blockAssignMap = new Map();
    if (!isFutureDay) {
      const lineBundle = bundleData?.lines?.[String(cod)] || null;
      const allCoches = Array.isArray(lineBundle?.coches) ? [...lineBundle.coches] : [];
      const allChoferes = Array.isArray(lineBundle?.choferes) ? [...lineBundle.choferes] : [];
      const dayTrips = Array.isArray(lineBundle?.dayTripsByDay?.[targetDayKey])
        ? lineBundle.dayTripsByDay[targetDayKey]
        : [];
      const dayObs = Array.isArray(lineBundle?.dayObsByDay?.[targetDayKey])
        ? lineBundle.dayObsByDay[targetDayKey]
        : [];

      // Overlay any live Modo Libre units on Hoy for instant 10s driver/car accuracy
      if (isToday && Array.isArray(state.allFleetBuses) && state.allFleetBuses.length > 0) {
        const byNum = new Map(allCoches.map((c) => [String(c.coche), c]));
        for (const b of state.allFleetBuses) {
          if (Number(b.codigoLinea) !== cod) continue;
          const num = String(b.identificadorCoche || b.coche || '').trim();
          if (!num) continue;
          const prev = byNum.get(num);
          const merged = {
            ...(prev || {}),
            coche: num,
            esAdaptado: Boolean(b.esAdaptado || prev?.esAdaptado),
            vistoHoy: true,
            enLineaAhora: true,
            lastChoferNombre: b.choferNombre || prev?.lastChoferNombre || '',
            lastChoferLegajo: b.choferLegajo || prev?.lastChoferLegajo || '',
            lastBandera: b.realBandera || b.descripcionBandera || prev?.lastBandera || '',
            lastGps: b.ultimaFechaHoraGPS || prev?.lastGps || '',
            lastLat: typeof b.rawLat === 'number' ? b.rawLat : prev?.lastLat ?? null,
            lastLng: typeof b.rawLng === 'number' ? b.rawLng : prev?.lastLng ?? null,
            lastDesvioRaw: b.desvio?.raw || prev?.lastDesvioRaw || '',
            lastDesvioSec: b.desvio?.seconds || prev?.lastDesvioSec || 0,
            lastSeenAt: Math.max(Number(b.lastSeenAt) || 0, Number(prev?.lastSeenAt) || 0, Date.now()),
            lastDayKey: todayKey
          };
          byNum.set(num, merged);
        }
        allCoches.length = 0;
        allCoches.push(...byNum.values());
      }

      const sanitized = isToday
        ? sanitizeLiveFleetAgainstSchedule(allCoches, allChoferes, model, nowSec)
        : { coches: allCoches, choferes: allChoferes, liveMatchByCoche: new Map() };

      const built = buildFlotaDayAssignments({
        model,
        schedSummary: model.fleetSummary,
        trips: dayTrips,
        dayObs,
        allCoches: sanitized.coches,
        allChoferes: sanitized.choferes,
        dayKey: targetDayKey,
        isToday,
        nowSec: isToday ? nowSec : 26 * 3600,
        liveMatchByCoche: sanitized.liveMatchByCoche
      });
      blockAssignMap = built.blockAssignMap || new Map();
    }

    const packTarget = (assign, turno, srv) => {
      if (!assign?.coche) return null;
      return {
        codLinea: cod,
        lineName,
        coche: assign.coche,
        choferNombre: assign.choferNombre || '',
        choferLegajo: assign.choferLegajo || '',
        esAdaptado: Boolean(assign.esAdaptado),
        lat: assign.lat ?? null,
        lng: assign.lng ?? null,
        bandera: assign.bandera || '',
        lastGps: assign.lastGps || '',
        lastStopId: assign.lastStopId || '',
        desvioRaw: assign.desvioRaw || '',
        desvioSec: assign.desvioSec || 0,
        enLineaAhora: Boolean(isToday && assign.enLineaAhora),
        lastSeenLabel: isToday ? (assign.enLineaAhora ? 'En línea' : 'Hoy') : formatEventsDayNavLabel(targetDayKey, todayKey, clampedOffset).shortBadge,
        serviceMeta: {
          serviceNumber: srv.serviceNumber,
          turnoIndex: turno.turnoIndex,
          serviceTurnosCount: (srv.turnos || []).length,
          lapNumber: assign.lapNumber || null,
          shiftLaps: turno.shiftLaps || null,
          isCortado: Boolean(turno.isCortado),
          resumesFromCortado: Boolean(turno.resumesFromCortado),
          isRelevoEnLinea: Boolean(turno.isRelevoEnLinea),
          relevoFromPrev: Boolean(turno.relevoFromPrev),
          relevoToNext: Boolean(turno.relevoToNext),
          startPlace: turno.startPlace || '',
          endPlace: turno.endPlace || '',
          relevoPlace: turno.relevoPlace || '',
          prevRelevoPlace: turno.prevRelevoPlace || '',
          endSec: turno.endSec,
          startHHMM: formatSecHHMM(turno.startSec),
          endHHMM: formatSecHHMM(turno.endSec)
        }
      };
    };

    for (const srv of services) {
      const turnos = Array.isArray(srv.turnos) ? srv.turnos : [];
      if (turnos.length === 0) continue;

      const firstT = turnos[0];
      const firstAssign = blockAssignMap.get(firstT.blockId) || null;
      const firstNextT = turnos.length > 1 ? turnos[1] : null;
      const firstIsRel = Boolean(firstNextT && (firstT.relevoToNext || (!firstT.isCortado && firstNextT.startSec - firstT.endSec <= 45 * 60)));
      const firstIsCortadoEnd = Boolean(!firstIsRel && firstT.isCortado && (turnos.length > 1 || firstT.endSec < 17 * 3600));
      const firstEndSummary = firstIsRel
        ? firstT.relevoPlace || firstT.endPlace
          ? `relevo en ${formatPlaceName(firstT.relevoPlace || firstT.endPlace)}`
          : ''
        : firstIsCortadoEnd
          ? firstT.endPlace
            ? `corta en ${formatPlaceName(firstT.endPlace)}`
            : ''
          : firstT.endPlace
            ? `finaliza en ${formatPlaceName(firstT.endPlace)}`
            : '';

      const firstStartPretty = formatPlaceName(firstT.startPlace || '');
      events.push({
        kind: 'inicio_servicio',
        category: 'inicio',
        eventSec: firstT.startSec,
        codLinea: cod,
        lineName,
        serviceNumber: srv.serviceNumber,
        turnosCount: turnos.length,
        title: turnos.length > 1 ? 'Inicio de servicio · T1' : 'Inicio de servicio',
        placeHtml: firstStartPretty
          ? `<span class="rot-place-dot is-inicio" aria-hidden="true"></span><span>Inicia en <strong>${escapeHtml(firstStartPretty)}</strong></span>`
          : '',
        placeText: firstStartPretty ? `Inicia en ${firstStartPretty}` : '',
        metaText: [
          `${formatScheduledSec(firstT.startSec)}–${formatScheduledSec(firstT.endSec)}`,
          firstT.shiftLaps ? formatShiftLaps(firstT.shiftLaps) : '',
          firstEndSummary
        ]
          .filter(Boolean)
          .join(' · '),
        actorLabel: 'Inicia',
        actor: firstAssign,
        outActor: null,
        inActor: null,
        target: packTarget(firstAssign, firstT, srv)
      });

      for (let i = 0; i < turnos.length - 1; i++) {
        const curT = turnos[i];
        const nextT = turnos[i + 1];
        const curAssign = blockAssignMap.get(curT.blockId) || null;
        const nextAssign = blockAssignMap.get(nextT.blockId) || null;
        const gapSec = nextT.startSec - curT.endSec;
        const curEndPretty = formatPlaceName(curT.endPlace || '');
        const curStartPretty = formatPlaceName(curT.startPlace || '');
        const nextStartPretty = formatPlaceName(nextT.startPlace || '');
        const nextEndPretty = formatPlaceName(nextT.endPlace || '');
        const curRelPretty = formatPlaceName(curT.relevoPlace || '');
        const nextRelPretty = formatPlaceName(nextT.relevoPlace || '');

        if (curT.relevoToNext || (!curT.isCortado && gapSec <= 45 * 60)) {
          // Continuous shift handoff / relevo
          const preferredAssign =
            nextAssign?.coche && (!isToday || nowSvcSec >= nextT.startSec - 1800 || !curAssign?.coche)
              ? { assign: nextAssign, turno: nextT }
              : curAssign?.coche
                ? { assign: curAssign, turno: curT }
                : nextAssign?.coche
                  ? { assign: nextAssign, turno: nextT }
                  : null;
          const relLoc = curRelPretty || nextStartPretty || curEndPretty || '';
          const diffEndStart = Boolean(curEndPretty && nextStartPretty && curEndPretty !== nextStartPretty);
          const relPlaceHtml = diffEndStart
            ? `<span class="rot-place-dot is-relevo" aria-hidden="true"></span><span>Llega a <strong>${escapeHtml(curEndPretty)}</strong> · Releva en <strong>${escapeHtml(nextStartPretty)}</strong></span>`
            : relLoc
              ? `<span class="rot-place-dot is-relevo" aria-hidden="true"></span><span>Relevo en <strong>${escapeHtml(relLoc)}</strong></span>`
              : '';
          const relPlaceText = diffEndStart
            ? `Llega a ${curEndPretty} · Releva en ${nextStartPretty}`
            : relLoc
              ? `Relevo en ${relLoc}`
              : '';
          const afterNextT = i + 2 < turnos.length ? turnos[i + 2] : null;
          const nextIsRel = Boolean(afterNextT && (nextT.relevoToNext || (!nextT.isCortado && afterNextT.startSec - nextT.endSec <= 45 * 60)));
          const nextIsCortadoEnd = Boolean(!nextIsRel && nextT.isCortado && (nextT.turnoIndex < turnos.length || nextT.endSec < 17 * 3600));
          const nextEndSummary = nextIsRel
            ? nextRelPretty || nextEndPretty
              ? `sig. relevo en ${nextRelPretty || nextEndPretty}`
              : ''
            : nextIsCortadoEnd
              ? nextEndPretty
                ? `corta en ${nextEndPretty}`
                : ''
              : nextEndPretty
                ? `finaliza en ${nextEndPretty}`
                : '';

          events.push({
            kind: 'relevo',
            category: 'relevo',
            eventSec: nextT.startSec,
            codLinea: cod,
            lineName,
            serviceNumber: srv.serviceNumber,
            turnosCount: turnos.length,
            title: `Relevo · T${curT.turnoIndex} → T${nextT.turnoIndex}`,
            placeHtml: relPlaceHtml,
            placeText: relPlaceText,
            metaText: [
              `T${nextT.turnoIndex} ${formatScheduledSec(nextT.startSec)}–${formatScheduledSec(nextT.endSec)}`,
              nextT.shiftLaps ? formatShiftLaps(nextT.shiftLaps) : '',
              nextEndSummary
            ]
              .filter(Boolean)
              .join(' · '),
            actorLabel: 'Relevo',
            actor: null,
            outActor: curAssign,
            inActor: nextAssign,
            target: preferredAssign ? packTarget(preferredAssign.assign, preferredAssign.turno, srv) : null
          });
        } else {
          // Non-relevo transition: genuine urban Lun–Vie horario cortado ("Corta / Retoma") vs.
          // two full shifts separated by a rest gap on 904, weekends, holidays, or corridos ("Finaliza / Inicia")
          const isCurCortado = Boolean(curT.isCortado);
          const afterNextT = i + 2 < turnos.length ? turnos[i + 2] : null;
          const nextIsRel = Boolean(afterNextT && (nextT.relevoToNext || (!nextT.isCortado && afterNextT.startSec - nextT.endSec <= 45 * 60)));
          const nextIsCortadoEnd = Boolean(!nextIsRel && nextT.isCortado && (nextT.turnoIndex < turnos.length || nextT.endSec < 17 * 3600));
          const nextEndSummary = nextIsRel
            ? nextRelPretty || nextEndPretty
              ? `relevo en ${nextRelPretty || nextEndPretty}`
              : ''
            : nextIsCortadoEnd
              ? nextEndPretty
                ? `corta en ${nextEndPretty}`
                : ''
              : nextEndPretty
                ? `finaliza en ${nextEndPretty}`
                : '';

          events.push({
            kind: 'fin_turno',
            category: 'fin',
            eventSec: curT.endSec,
            codLinea: cod,
            lineName,
            serviceNumber: srv.serviceNumber,
            turnosCount: turnos.length,
            title: isCurCortado ? `Corte de turno T${curT.turnoIndex}` : `Fin de turno T${curT.turnoIndex}`,
            placeHtml: curEndPretty
              ? `<span class="rot-place-dot ${isCurCortado ? 'is-corte' : 'is-fin'}" aria-hidden="true"></span><span>${
                  isCurCortado ? 'Corta' : 'Finaliza'
                } en <strong>${escapeHtml(curEndPretty)}</strong></span>`
              : '',
            placeText: curEndPretty ? `${isCurCortado ? 'Corta' : 'Finaliza'} en ${curEndPretty}` : '',
            metaText: [
              curStartPretty ? `Inició en ${curStartPretty}` : isCurCortado ? 'Cortado' : 'Turno corrido',
              `${isCurCortado ? 'retoma' : `T${nextT.turnoIndex} inicia`} ${formatScheduledSec(nextT.startSec)}${
                nextStartPretty ? ` en ${nextStartPretty}` : ''
              }`
            ]
              .filter(Boolean)
              .join(' · '),
            actorLabel: 'Finaliza',
            actor: curAssign,
            outActor: null,
            inActor: null,
            target: packTarget(curAssign, curT, srv)
          });
          events.push({
            kind: 'inicio_turno',
            category: 'inicio',
            eventSec: nextT.startSec,
            codLinea: cod,
            lineName,
            serviceNumber: srv.serviceNumber,
            turnosCount: turnos.length,
            title: `Inicio de turno T${nextT.turnoIndex}`,
            placeHtml: nextStartPretty
              ? `<span class="rot-place-dot is-inicio" aria-hidden="true"></span><span>${
                  isCurCortado ? 'Retoma' : 'Inicia'
                } en <strong>${escapeHtml(nextStartPretty)}</strong></span>`
              : '',
            placeText: nextStartPretty ? `${isCurCortado ? 'Retoma' : 'Inicia'} en ${nextStartPretty}` : '',
            metaText: [
              `${formatScheduledSec(nextT.startSec)}–${formatScheduledSec(nextT.endSec)}`,
              nextT.shiftLaps ? formatShiftLaps(nextT.shiftLaps) : '',
              nextEndSummary
            ]
              .filter(Boolean)
              .join(' · '),
            actorLabel: 'Inicia',
            actor: nextAssign,
            outActor: null,
            inActor: null,
            target: packTarget(nextAssign, nextT, srv)
          });
        }
      }

      const lastT = turnos[turnos.length - 1];
      const lastAssign = blockAssignMap.get(lastT.blockId) || null;
      const lastEndPretty = formatPlaceName(lastT.endPlace || '');
      events.push({
        kind: 'fin_servicio',
        category: 'fin',
        eventSec: lastT.endSec,
        codLinea: cod,
        lineName,
        serviceNumber: srv.serviceNumber,
        turnosCount: turnos.length,
        title: turnos.length > 1 ? `Fin de servicio · T${lastT.turnoIndex}` : 'Fin de servicio',
        placeHtml: lastEndPretty
          ? `<span class="rot-place-dot is-fin" aria-hidden="true"></span><span>Finaliza en <strong>${escapeHtml(lastEndPretty)}</strong></span>`
          : '',
        placeText: lastEndPretty ? `Finaliza en ${lastEndPretty}` : '',
        metaText: [
          `Fin de jornada · Srv ${srv.serviceNumber}`,
          firstStartPretty ? `inició ${formatScheduledSec(firstT.startSec)} en ${firstStartPretty}` : ''
        ]
          .filter(Boolean)
          .join(' · '),
        actorLabel: 'Finaliza',
        actor: lastAssign,
        outActor: null,
        inActor: null,
        target: packTarget(lastAssign, lastT, srv)
      });
    }
  }

  events.sort((a, b) => {
    if (a.eventSec !== b.eventSec) return a.eventSec - b.eventSec;
    const lineCmp = a.lineName.localeCompare(b.lineName, 'es', { numeric: true });
    if (lineCmp !== 0) return lineCmp;
    return (a.serviceNumber || 0) - (b.serviceNumber || 0);
  });

  for (const ev of events) {
    if (isPastDay) {
      ev.phase = 'past';
      ev.relText = '';
    } else if (isFutureDay) {
      ev.phase = 'upcoming';
      ev.relText = 'Prog.';
    } else {
      const diff = ev.eventSec - nowSvcSec;
      ev.phase = Math.abs(diff) <= 900 ? 'now' : diff < 0 ? 'past' : 'upcoming';
      ev.relText = formatRelativeEventTime(diff);
    }
  }

  return {
    todayKey,
    targetDayKey,
    clampedOffset,
    isToday,
    isPastDay,
    isFutureDay,
    nowSvcSec,
    navInfo: formatEventsDayNavLabel(targetDayKey, todayKey, clampedOffset),
    events
  };
}

function scrollEventsToNow(behavior = 'auto') {
  if (!el.eventsTimelineBody) return;
  const anchor =
    el.eventsTimelineBody.querySelector('#events-now-anchor') ||
    el.eventsTimelineBody.querySelector('.ev-item.is-now') ||
    el.eventsTimelineBody.querySelector('.ev-item.is-upcoming');
  if (!anchor) return;
  const container = el.eventsTimelineBody;
  const targetTop = Math.max(0, anchor.offsetTop - Math.round(container.clientHeight * 0.28));
  container.scrollTo({ top: targetTop, behavior });
}

function renderEventsTimeline({ scrollToNow = false, preserveScroll = false } = {}) {
  if (!el.eventsTimelineBody) return;
  const prevScroll = preserveScroll ? el.eventsTimelineBody.scrollTop : 0;

  const offset = Math.max(-EVENTS_MAX_PAST_DAYS, Math.min(EVENTS_MAX_FUTURE_DAYS, Number(state.eventsDayOffset) || 0));
  const todayKey = getArgentinaDayKey();
  const targetDayKey = shiftDayKey(todayKey, offset);
  const navInfo = formatEventsDayNavLabel(targetDayKey, todayKey, offset);

  if (el.btnEventsPrevDay) el.btnEventsPrevDay.disabled = offset <= -EVENTS_MAX_PAST_DAYS;
  if (el.btnEventsNextDay) el.btnEventsNextDay.disabled = offset >= EVENTS_MAX_FUTURE_DAYS;
  if (el.eventsDayMain) el.eventsDayMain.textContent = navInfo.main;
  if (el.btnEventsTodayReset) {
    el.btnEventsTodayReset.classList.toggle('is-historical', offset !== 0);
    el.btnEventsTodayReset.title = offset !== 0 ? 'Tocá para volver a hoy' : 'Eventos de hoy';
  }
  if (el.btnEventsJumpNow) {
    el.btnEventsJumpNow.classList.toggle('hidden', offset !== 0);
  }
  if (el.eventsTypeFilters) {
    el.eventsTypeFilters.querySelectorAll('[data-events-filter]').forEach((btn) => {
      const active = btn.dataset.eventsFilter === state.eventsFilter;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }

  if (state.eventsLoading) {
    if (el.eventsDaySub) el.eventsDaySub.textContent = `${navInfo.tipoLabel} · Cargando cronología...`;
    el.eventsTimelineBody.innerHTML = `<div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div>`;
    return;
  }

  const built = buildGlobalEventsForDay(offset, state.eventsBundle);
  const normQ = String(state.eventsQuery || '')
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  const filtered = built.events.filter((ev) => {
    if (state.eventsFilter !== 'all' && ev.category !== state.eventsFilter) return false;
    if (!normQ) return true;
    const hay = [
      ev.lineName,
      `servicio ${ev.serviceNumber}`,
      `srv ${ev.serviceNumber}`,
      ev.title,
      ev.placeText || '',
      ev.metaText || '',
      formatSecHHMM(ev.eventSec),
      ev.actor?.coche || '',
      ev.actor?.choferNombre || '',
      ev.outActor?.coche || '',
      ev.outActor?.choferNombre || '',
      ev.inActor?.coche || '',
      ev.inActor?.choferNombre || ''
    ]
      .join(' ')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    return hay.includes(normQ);
  });

  const isRealOffline = Boolean(state.isOffline || (typeof navigator !== 'undefined' && navigator.onLine === false) || state.eventsIsOfflineCache);
  const isServerFallback = Boolean(!isRealOffline && state.eventsIsServerFallback);
  const modeTag = built.isPastDay
    ? 'Historial'
    : built.isFutureDay
      ? 'Programado'
      : isRealOffline
        ? 'Caché local'
        : isServerFallback
          ? 'En vivo + respaldo'
          : 'En vivo';

  if (el.eventsDaySub) {
    el.eventsDaySub.textContent = `${navInfo.tipoLabel} · ${filtered.length} ${filtered.length === 1 ? 'evento' : 'eventos'} · ${modeTag}${offset !== 0 ? ' · Volver a hoy' : ''}`;
  }
  if (el.eventsModalSub) {
    if (built.isToday) {
      const clock = formatRosterClockArtWithSec(state.eventsBundleSavedAt || Date.now());
      el.eventsModalSub.textContent = isRealOffline
        ? `Sin conexión · Caché local${clock ? ` · ${clock}` : ''}`
        : isServerFallback
          ? `En vivo + respaldo local${clock ? ` · ${clock}` : ''}`
          : `En vivo cada ${REFRESH_INTERVAL_SEC} s${clock ? ` · ${clock}` : ''}`;
    } else if (built.isPastDay) {
      el.eventsModalSub.textContent = 'Historial (últimos 14 días) · Tocá un coche';
    } else {
      el.eventsModalSub.textContent = 'Programado (próximos 7 días) · Todas las líneas';
    }
  }

  if (filtered.length === 0) {
    state.eventsClickTargets = [];
    el.eventsTimelineBody.innerHTML = `<div class="fleet-roster-empty">${
      normQ || state.eventsFilter !== 'all'
        ? 'No hay eventos que coincidan con ese filtro.'
        : 'No se encontraron eventos programados para este día.'
    }</div>`;
    return;
  }

  const targets = [];
  const renderSingleActor = (label, a, isFuture, isPast) => {
    if (a?.coche || a?.choferNombre) {
      const carHtml = a.coche ? `<span class="ev-car-chip">#${escapeHtml(a.coche)}</span>` : '';
      const drvHtml = a.choferNombre ? `<span class="ev-driver-name">${escapeHtml(a.choferNombre)}</span>` : '';
      return `<div class="ev-actor-row"><span class="ev-actor-label">${escapeHtml(label)}:</span>${carHtml}${drvHtml}</div>`;
    }
    return `<div class="ev-actor-row"><span class="ev-pending-txt">${
      isFuture
        ? 'Programado · coche y chofer por confirmar'
        : isPast
          ? 'Sin registro de coche/chofer guardado'
          : 'Por confirmar al detectarse en línea'
    }</span></div>`;
  };

  let nowDividerInserted = false;
  const nowClockHHMM = formatSecHHMM(built.nowSvcSec);
  const nowDividerHtml = `<div id="events-now-anchor" class="ev-now-divider" role="separator" aria-label="Hora actual ${escapeHtml(nowClockHHMM)}"><span class="ev-now-pill"><span class="ev-now-dot" aria-hidden="true"></span>AHORA · ${escapeHtml(nowClockHHMM)}</span><span class="ev-now-line" aria-hidden="true"></span></div>`;

  const htmlParts = ['<div class="events-timeline-list">'];
  for (const ev of filtered) {
    if (built.isToday && !nowDividerInserted && ev.eventSec >= built.nowSvcSec) {
      htmlParts.push(nowDividerHtml);
      nowDividerInserted = true;
    }

    const color = getLineColor(ev.lineName);
    const phaseCls = ev.phase === 'now' ? 'is-now' : ev.phase === 'past' ? 'is-past' : 'is-upcoming';
    const hhmm = formatScheduledSec(ev.eventSec);

    let actorsHtml = '';
    if (ev.kind === 'relevo') {
      const outHas = Boolean(ev.outActor?.coche || ev.outActor?.choferNombre);
      const inHas = Boolean(ev.inActor?.coche || ev.inActor?.choferNombre);
      if (!outHas && !inHas) {
        actorsHtml = `<div class="ev-actor-row"><span class="ev-pending-txt">${
          built.isFutureDay
            ? 'Relevo programado · choferes por confirmar'
            : built.isPastDay
              ? 'Sin registro de relevo guardado'
              : 'Relevo programado · se completará al detectarse'
        }</span></div>`;
      } else {
        const outRow = outHas
          ? `<div class="ev-actor-row"><span class="ev-actor-label">Sale:</span>${
              ev.outActor.coche ? `<span class="ev-car-chip">#${escapeHtml(ev.outActor.coche)}</span>` : ''
            }${ev.outActor.choferNombre ? `<span class="ev-driver-name">${escapeHtml(ev.outActor.choferNombre)}</span>` : ''}</div>`
          : '';
        const inRow = inHas
          ? `<div class="ev-actor-row"><span class="ev-actor-label">Releva:</span>${
              ev.inActor.coche ? `<span class="ev-car-chip">#${escapeHtml(ev.inActor.coche)}</span>` : ''
            }${ev.inActor.choferNombre ? `<span class="ev-driver-name">${escapeHtml(ev.inActor.choferNombre)}</span>` : ''}</div>`
          : `<div class="ev-actor-row"><span class="ev-actor-label">Releva:</span><span class="ev-pending-txt">por confirmar</span></div>`;
        actorsHtml = outRow + inRow;
      }
    } else {
      actorsHtml = renderSingleActor(ev.actorLabel, ev.actor, built.isFutureDay, built.isPastDay);
    }

    const idx = targets.length;
    targets.push({
      codLinea: ev.codLinea,
      lineName: ev.lineName,
      busTarget: ev.target
    });

    const placeRowHtml = ev.placeHtml ? `<div class="ev-place-row"><span class="ev-place-pill">${ev.placeHtml}</span></div>` : '';

    htmlParts.push(`
      <div class="ev-item ${phaseCls}" role="listitem">
        <div class="ev-time-col" aria-hidden="true">
          <span class="ev-time-hhmm">${escapeHtml(hhmm)}</span>
          ${ev.relText ? `<span class="ev-time-rel">${escapeHtml(ev.relText)}</span>` : ''}
        </div>
        <div class="ev-rail-col" aria-hidden="true">
          <span class="ev-node ev-node-${escapeHtml(ev.kind)}"></span>
        </div>
        <div class="ev-card-wrap">
          <button type="button" class="ev-card" data-event-idx="${idx}">
            <div class="ev-card-head">
              <div class="ev-card-head-left">
                <span class="fleet-roster-line-pill" style="background:${color}">${escapeHtml(ev.lineName)}</span>
                <span class="ev-type-title">${escapeHtml(ev.title)}</span>
              </div>
              <span class="ev-srv-tag">Srv ${ev.serviceNumber}</span>
            </div>
            ${placeRowHtml}
            <div class="ev-actors">${actorsHtml}</div>
            <div class="ev-card-foot">
              <span class="ev-meta-txt">${escapeHtml(ev.metaText)}</span>
            </div>
          </button>
        </div>
      </div>
    `);
  }
  if (built.isToday && !nowDividerInserted) {
    htmlParts.push(nowDividerHtml);
  }
  htmlParts.push('</div>');

  const nextHtml = htmlParts.join('');
  state.eventsClickTargets = targets;

  if (preserveScroll && eventsUserTouching) {
    eventsDeferredSilentRender = true;
    return;
  }

  if (preserveScroll && nextHtml === eventsLastRenderedHtml) {
    return;
  }

  const savedTop = preserveScroll ? el.eventsTimelineBody.scrollTop : prevScroll;
  el.eventsTimelineBody.innerHTML = nextHtml;
  eventsLastRenderedHtml = nextHtml;

  if (scrollToNow && built.isToday) {
    requestAnimationFrame(() => scrollEventsToNow('auto'));
  } else if (preserveScroll) {
    el.eventsTimelineBody.scrollTop = savedTop;
  }
}

let eventsLastRenderedHtml = '';
let eventsUserTouching = false;
let eventsDeferredSilentRender = false;
let eventsTouchReleaseTimer = null;

let eventsLoadSeq = 0;
let eventsSilentInFlight = false;
async function loadEventsTimelineData({ forceBundle = false, scrollToNow = false, silent = false } = {}) {
  if (silent && eventsSilentInFlight) return;
  const mySeq = ++eventsLoadSeq;
  if (silent) eventsSilentInFlight = true;
  if (!silent) {
    state.eventsLoading = true;
    eventsLastRenderedHtml = '';
    renderEventsTimeline();
  }
  try {
    const allCodes = (state.lineas || []).map((l) => Number(l.codigo)).filter(Boolean);
    const needLiveSync = !state.liveHorariosDays || Object.keys(state.liveHorariosDays).length === 0;
    const [, bundleRes] = await Promise.all([
      ensureScheduleAssetsLoaded(allCodes),
      api.getOfflineBundleCached({ maxAgeMs: forceBundle ? 0 : 20000, force: forceBundle }),
      needLiveSync ? syncLiveHorariosSilent({ refreshActiveViews: false }) : Promise.resolve()
    ]);
    if (mySeq !== eventsLoadSeq || !state.eventsModalOpen) return;
    if (bundleRes?.data?.liveHorarios) {
      applyLiveHorariosSnapshot(bundleRes.data.liveHorarios, { refreshActiveViews: false });
    }
    state.eventsBundle = bundleRes?.data || state.eventsBundle;
    state.eventsBundleSavedAt = Number(bundleRes?.savedAt) || Date.now();
    state.eventsIsOfflineCache = Boolean(bundleRes?.isOfflineCache);
    state.eventsIsServerFallback = Boolean(bundleRes?.isServerFallback && !bundleRes?.isOfflineCache);
    state.eventsLoading = false;
    renderEventsTimeline({ scrollToNow: false, preserveScroll: silent });
  } catch {
    if (mySeq !== eventsLoadSeq || !state.eventsModalOpen) return;
    state.eventsLoading = false;
    renderEventsTimeline({ scrollToNow: false, preserveScroll: silent });
  } finally {
    if (silent) eventsSilentInFlight = false;
  }
}

function openEventsModal({ fromProModules = false } = {}) {
  if (!el.eventsModal) return;
  if (!fromProModules && proModules?.openModule) {
    proModules.openModule('eventos');
    return;
  }
  haptic('light');
  state.eventsModalOpen = true;
  state.eventsDayOffset = 0;
  state.eventsFilter = 'all';
  state.eventsQuery = '';
  eventsLastRenderedHtml = '';
  eventsDeferredSilentRender = false;
  if (el.eventsFilterInput) el.eventsFilterInput.value = '';
  el.eventsModal.classList.remove('hidden');
  if (el.eventsTimelineBody) el.eventsTimelineBody.scrollTop = 0;
  loadEventsTimelineData({ forceBundle: false, scrollToNow: false, silent: false });

  if (state.eventsTimerId) clearInterval(state.eventsTimerId);
  state.eventsTimerId = setInterval(() => {
    if (state.eventsModalOpen && state.eventsDayOffset === 0 && !state.isAppPaused) {
      if (state.isOffline) {
        renderEventsTimeline({ preserveScroll: true });
      } else {
        loadEventsTimelineData({ forceBundle: true, scrollToNow: false, silent: true });
      }
    }
  }, REFRESH_INTERVAL_SEC * 1000);
}

function closeEventsModal({ fromProModules = false, focusMap = false } = {}) {
  state.eventsModalOpen = false;
  eventsUserTouching = false;
  eventsDeferredSilentRender = false;
  if (eventsTouchReleaseTimer) {
    clearTimeout(eventsTouchReleaseTimer);
    eventsTouchReleaseTimer = null;
  }
  if (state.eventsTimerId) {
    clearInterval(state.eventsTimerId);
    state.eventsTimerId = null;
  }
  el.eventsModal?.classList.add('hidden');
  if (!fromProModules && proModules?.isModuleOpen?.()) {
    proModules.closeModule({ focusMap, fromEvents: true });
  }
}

function changeEventsDay(nextOffset) {
  const clamped = Math.max(-EVENTS_MAX_PAST_DAYS, Math.min(EVENTS_MAX_FUTURE_DAYS, Number(nextOffset) || 0));
  if (clamped === state.eventsDayOffset) return;
  state.eventsDayOffset = clamped;
  eventsLastRenderedHtml = '';
  haptic('light');
  renderEventsTimeline({ scrollToNow: false, preserveScroll: false });
  if (el.eventsTimelineBody) {
    el.eventsTimelineBody.scrollTop = 0;
  }
}

function handleEventsTimelineClick(e) {
  const btn = e.target.closest('[data-event-idx]');
  if (!btn) return;
  const idx = Number(btn.dataset.eventIdx);
  const entry = state.eventsClickTargets[idx];
  if (!entry) return;
  haptic('light');
  const target = entry.busTarget;
  closeEventsModal({ focusMap: Boolean(target?.coche) });
  if (target?.coche) {
    // If Modo Libre is active and this bus chip is live on the map, fly straight to it identically to Modo Libre roster!
    const liveCityBus = state.allFleetMode
      ? state.allFleetBuses.find(
          (b) =>
            Number(b.codigoLinea) === Number(target.codLinea) &&
            String(b.identificadorCoche || b.coche || '').trim() === String(target.coche).trim()
        )
      : null;
    if (liveCityBus) {
      openAllFleetBusInspector(liveCityBus.key);
      return;
    }
    locateFleetUnitOnMap(target);
    return;
  }

  // Programmed / unassigned event: open that line's Servicios schedule directly
  const lineaObj = state.lineas.find((l) => Number(l.codigo) === Number(entry.codLinea)) || {
    codigo: entry.codLinea,
    descripcion: entry.lineName
  };
  switchTab('lineas');
  openLineFlota(lineaObj, { initialTab: 'servicios' });
  showToast(`Línea ${entry.lineName} · Aún sin coche asignado a este evento`, 'info', 2400);
}

/**
 * Free-form Map Locator: shows ANY car or driver directly on the map WITHOUT needing to pick a stop!
 * Draws the line's full route polylines + stops, places the unit marker immediately, opens the live
 * telemetry inspector (service, current lap, start-end schedule, driver, car), and keeps refreshing
 * live GPS via Corridor Radar every 10s while tracking.
 */
let trackedUnitSeq = 0;
async function locateFleetUnitOnMap({
  codLinea,
  lineName = '',
  coche = '',
  choferNombre = '',
  choferLegajo = '',
  esAdaptado = false,
  lat = null,
  lng = null,
  bandera = '',
  lastGps = '',
  lastStopId = '',
  desvioRaw = '',
  desvioSec = 0,
  enLineaAhora = false,
  lastSeenLabel = '',
  serviceMeta = null,
  entityType = 'coche'
} = {}) {
  const numCod = Number(codLinea);
  if (!numCod) return;
  stopTrackedUnit();
  const mySeq = ++trackedUnitSeq;
  const resolvedEntityType = entityType === 'chofer' ? 'chofer' : 'coche';

  const resolvedLineName =
    lineName ||
    state.lineas.find((l) => Number(l.codigo) === numCod)?.descripcion ||
    state.catalogo?.lineByCode?.get(numCod)?.descripcion ||
    `L${numCod}`;

  haptic('light');
  // Lower the mobile bottom sheet so the map, route polylines, stops, and bus pin are clearly visible!
  if (isBottomSheetLayout()) {
    setSheetIndex(0, { silent: true });
  }

  // 1) Load route polylines + stops AND schedule model for this line
  await ensureScheduleAssetsLoaded([numCod]);
  if (mySeq !== trackedUnitSeq) return;

  const recRes = await api.recorridos(numCod).catch(() => null);
  if (mySeq !== trackedUnitSeq) return;
  const recorridos = Array.isArray(recRes?.data) ? recRes.data : [];
  if (recorridos.length > 0) {
    transitMap.clearRoutes();
    transitMap.drawRouteCollection(recorridos, resolvedLineName, { showStops: true, fit: false });
    state.routesVisible = true;
  }

  const branches = state.routeBranchesCache.get(numCod) || [];
  const { model } = buildEffectiveLineScheduleModel(numCod, branches, getArgentinaDayKey());

  // Pick a strategic anchor stop on this line for live Corridor Radar sweeps
  const pickAnchorStop = () => {
    if (lastStopId) return String(lastStopId).trim().toUpperCase();
    for (const r of recorridos) {
      const paradas = Array.isArray(r.paradas) ? r.paradas : [];
      if (paradas.length > 2) {
        const mid = paradas[Math.floor(paradas.length * 0.5)];
        const rawId = mid?.identificador || mid?.Identificador || mid?.id;
        if (rawId) return String(rawId).trim().toUpperCase();
      }
    }
    return '';
  };

  const focusBusAfterLayout = (targetBus, zoom = 15.5) => {
    if (!targetBus) return;
    transitMap.focusBus(targetBus, zoom);
    requestAnimationFrame(() => {
      if (state.trackedUnit?.seq === mySeq && state.inspectorOpen && state.selectedBusKey === targetBus.key) {
        syncInspectorLayoutHeight();
        transitMap.focusBus(targetBus, zoom);
      }
    });
  };

  const buildTrackedBusObj = (raw, meta, isLiveNow, evalEntityType = 'coche') => {
    const bLat = parseFloat(raw.lat ?? raw.latitud);
    const bLng = parseFloat(raw.lng ?? raw.longitud);
    const hasCoords = !Number.isNaN(bLat) && !Number.isNaN(bLng) && (bLat !== 0 || bLng !== 0);
    const parsedDesv = raw.desvioRaw || raw.desvioHorario
      ? parseDesvioHorario(raw.desvioRaw || raw.desvioHorario)
      : { status: 'none', label: '', seconds: Number(raw.desvioSec) || 0, raw: '' };
    const resolvedBi =
      meta?.blockInfo ||
      (meta?.serviceNumber && model?.blocks
        ? model.blocks.find(
            (b) => b.serviceNumber === Number(meta.serviceNumber) && b.turnoIndex === Number(meta.turnoIndex || 1)
          ) ||
          model.blocks.find((b) => b.serviceNumber === Number(meta.serviceNumber)) ||
          null
        : null);
    const startHHMM = meta?.startHHMM || (resolvedBi ? formatSecHHMM(resolvedBi.startSec) : '');
    const endHHMM = meta?.endHHMM || (resolvedBi ? formatSecHHMM(resolvedBi.endSec) : '');
    const serviceSpan = startHHMM && endHHMM ? `${startHHMM}–${endHHMM}` : '';
    const bCoche = String(raw.coche || raw.identificadorCoche || coche || '').trim();
    const gpsRaw = raw.ultimaFechaHoraGPS || raw.lastGps || lastGps || '';
    const fallbackBandera = raw.descripcionBandera || raw.bandera || bandera || `Línea ${resolvedLineName}`;
    const matchedBranch = meta?.trip?.branch || null;
    const obj = {
      key: `track:${numCod}:${bCoche || choferNombre || 'unit'}`,
      codigoLinea: numCod,
      descripcionLinea: resolvedLineName,
      descripcionBandera: fallbackBandera,
      realBandera: matchedBranch?.bandera || fallbackBandera,
      realBanderaColor: matchedBranch?.color || getLineColor(resolvedLineName),
      _matchedBranch: matchedBranch,
      _matchedTrip: meta?.trip || null,
      _scheduleModel: model || null,
      identificadorCoche: bCoche,
      choferNombre: raw.choferNombre || choferNombre || '',
      choferLegajo: raw.choferLegajo || choferLegajo || '',
      esAdaptado: Boolean(raw.esAdaptado ?? esAdaptado),
      desvio: parsedDesv,
      eta: { minutes: 0, display: '—' },
      distanceMeters: 0,
      routeMeters: 0,
      lat: hasCoords ? bLat : null,
      lng: hasCoords ? bLng : null,
      rawLat: hasCoords ? bLat : null,
      rawLng: hasCoords ? bLng : null,
      ultimaFechaHoraGPS: gpsRaw,
      gpsTimeOnly: formatGpsTimeOnly(gpsRaw),
      lastSeenLabel,
      serviceNumber: meta?.serviceNumber || resolvedBi?.serviceNumber || null,
      turnoIndex: meta?.turnoIndex || resolvedBi?.turnoIndex || 1,
      serviceTurnosCount: meta?.serviceTurnosCount || resolvedBi?.serviceTurnosCount || 1,
      lapNumber: meta?.lapNumber || null,
      shiftLaps: meta?.shiftLaps || resolvedBi?.shiftLaps || null,
      isCortadoBlock: Boolean(meta?.isCortado ?? resolvedBi?.isCortado),
      resumesFromCortado: Boolean(meta?.resumesFromCortado ?? resolvedBi?.resumesFromCortado),
      isRelevoEnLinea: Boolean(meta?.isRelevoEnLinea ?? resolvedBi?.isRelevoEnLinea),
      relevoFromPrev: Boolean(meta?.relevoFromPrev ?? resolvedBi?.relevoFromPrev),
      relevoToNext: Boolean(meta?.relevoToNext ?? resolvedBi?.relevoToNext),
      startPlace: meta?.startPlace || resolvedBi?.startPlace || '',
      endPlace: meta?.endPlace || resolvedBi?.endPlace || '',
      relevoPlace: meta?.relevoPlace || resolvedBi?.relevoPlace || '',
      prevRelevoPlace: meta?.prevRelevoPlace || resolvedBi?.prevRelevoPlace || '',
      turnoStart: startHHMM,
      turnoEnd: endHHMM,
      turnoEndSec: typeof meta?.endSec === 'number' ? meta.endSec : resolvedBi?.endSec ?? null,
      serviceSpan,
      enLineaAhora: Boolean(isLiveNow),
      serviceFinished: false,
      _trackedEntityType: evalEntityType,
      isFreeTracked: true,
      isPredicted: false
    };

    // Cross-check schedule + desvio + last GPS + terminal distance coherence:
    // If service/turno already finished, park stationary at the finishing punta de línea and never simulate movement!
    const completion = evaluateServiceCompletionStatus(obj, model, getArgentinaSecOfDay(), {
      entityType: evalEntityType,
      srvMeta: meta,
      blockInfo: resolvedBi
    });
    if (completion.finished) {
      obj.serviceFinished = true;
      obj.enLineaAhora = false;
      obj.finishedReason = completion.reason;
      obj.finishedLabel = completion.label;
      obj.finishedPlace = completion.endPlace;
      obj.finishedAtHHMM = completion.expectedEndHHMM;
      if (completion.snapToTerminal && Number.isFinite(completion.terminalLat) && Number.isFinite(completion.terminalLng)) {
        obj.lat = completion.terminalLat;
        obj.lng = completion.terminalLng;
        obj.rawLat = completion.terminalLat;
        obj.rawLng = completion.terminalLng;
        obj.terminalSnapped = true;
      }
      const lastBiTrip = Array.isArray(resolvedBi?.trips) && resolvedBi.trips.length > 0
        ? resolvedBi.trips[resolvedBi.trips.length - 1]
        : null;
      if (lastBiTrip?.branch?.bandera) {
        obj._matchedBranch = lastBiTrip.branch;
        obj.realBandera = lastBiTrip.branch.bandera;
        obj.realBanderaColor = lastBiTrip.branch.color || getLineColor(resolvedLineName);
      }
    } else if (hasCoords && branches.length > 0) {
      // Resolve the bus's true current BANDERA from physical GPS vector, trail, carriageway lane, or schedule
      // (NEVER showing the queried anchor stop's bandera when the bus is physically heading the opposite way!)
      const gpsMs = parseGpsTimestampMs(gpsRaw);
      const rec = bCoche
        ? recordUnitGpsFix(`${numCod}-c${bCoche}`, numCod, bCoche, bLat, bLng, gpsRaw, Date.now())
        : null;
      const picked = pickCityBusBranch(obj, branches, rec, gpsMs);
      if (picked?.branch?.bandera) {
        obj._matchedBranch = picked.branch;
        obj.realBandera = picked.branch.bandera;
        obj.realBanderaColor = picked.branch.color || getLineColor(resolvedLineName);
      }
    }
    return obj;
  };

  // Resolve initial metadata & render immediately if coordinates exist
  // Preserve explicit serviceMeta blockInfo (from Servicios / Coches / Choferes / Buscador) so finished
  // units always snap to their exact ending punta de línea even if their last GPS was old or mid-route!
  const explicitServiceMeta = (() => {
    if (!serviceMeta) return null;
    if (serviceMeta.trip || serviceMeta.blockInfo) return serviceMeta;
    if (serviceMeta.blockId && model?.blockInfoById?.has(serviceMeta.blockId)) {
      return { ...serviceMeta, blockInfo: model.blockInfoById.get(serviceMeta.blockId) };
    }
    if (serviceMeta.serviceNumber > 0 && Array.isArray(model?.blocks)) {
      const blk =
        model.blocks.find(
          (b) =>
            b.serviceNumber === Number(serviceMeta.serviceNumber) &&
            b.turnoIndex === Number(serviceMeta.turnoIndex || 1)
        ) || model.blocks.find((b) => b.serviceNumber === Number(serviceMeta.serviceNumber));
      if (blk) return { ...serviceMeta, blockInfo: blk };
    }
    return null;
  })();
  const initialMeta =
    explicitServiceMeta ||
    resolveUnitScheduleMeta(
      model,
      {
        coche,
        lat,
        lng,
        bandera,
        lastGps,
        desvioSec,
        desvioRaw,
        enLineaAhora
      },
      getArgentinaSecOfDay(),
      state.lastRealGpsByUnit
    ) ||
    serviceMeta;
  const initBus = buildTrackedBusObj(
    { lat, lng, coche, choferNombre, choferLegajo, esAdaptado, bandera, lastGps, desvioRaw, desvioSec },
    initialMeta,
    enLineaAhora,
    resolvedEntityType
  );

  const tracker = {
    codLinea: numCod,
    lineName: resolvedLineName,
    entityType: resolvedEntityType,
    coche: String(coche || '').trim(),
    choferNombre: String(choferNombre || '').trim(),
    choferLegajo: String(choferLegajo || '').trim(),
    bus: initBus,
    buses: initBus.lat !== null ? [initBus] : [],
    timerId: null,
    seq: mySeq
  };
  state.trackedUnit = tracker;

  if (initBus.lat !== null && initBus.lng !== null) {
    reconcileCityFleetSim(tracker.buses, { keepOtherKeys: true });
    state.selectedBusKey = initBus.key;
    state.inspectorOpen = true;
    state.followSelectedBus = !initBus.serviceFinished;
    updateInspectorFields(initBus);
    el.busInspector.classList.remove('hidden');
    syncInspectorLayoutHeight();
    transitMap.updateBuses(tracker.buses, {
      filterLine: 'ALL',
      selectedBusKey: initBus.key,
      simulateMode: state.simulateMode
    });
    if (state.simulateMode && tracker.buses.some((b) => !b.serviceFinished && b.enLineaAhora !== false)) {
      startSimLoop();
    }
    focusBusAfterLayout(initBus, 15.5);
  } else {
    showToast(`Buscando ubicación en vivo de ${choferNombre || `Coche #${coche}`} (${resolvedLineName})...`, 'info', 2200);
  }

  // 2) Live Corridor Radar refresh function for this line (updates exact GPS position + true BANDERA + service/vuelta!)
  const refreshTrackedLive = async (isFirst = false) => {
    if (!state.trackedUnit || state.trackedUnit.seq !== mySeq) return;
    const anchorStop = pickAnchorStop();
    if (!anchorStop) return;
    try {
      const liveRes = await api.arribosLineaCompleto(anchorStop, numCod);
      if (!state.trackedUnit || state.trackedUnit.seq !== mySeq) return;
      const rawList = [
        ...(Array.isArray(liveRes?.data?.arribos) ? liveRes.data.arribos : []),
        ...(Array.isArray(liveRes?.data?.corridorFleet) ? liveRes.data.corridorFleet : [])
      ];
      const byCoche = new Map();
      const nowRecordMs = Date.now();
      for (const a of rawList) {
        if (Number(a.codigoLinea) !== numCod) continue;
        const c = String(a.identificadorCoche || '').trim();
        const la = parseFloat(a.latitud);
        const ln = parseFloat(a.longitud);
        if (!c || Number.isNaN(la) || Number.isNaN(ln) || (la === 0 && ln === 0)) continue;
        if (!byCoche.has(c)) {
          byCoche.set(c, a);
          recordUnitGpsFix(`${numCod}-c${c}`, numCod, c, la, ln, String(a.ultimaFechaHoraGPS || '').trim(), nowRecordMs);
        }
      }
      const liveUnits = Array.from(byCoche.values());
      const nowSec = getArgentinaSecOfDay();
      const matchedMap = model
        ? matchFreeFleetUnitsToModel(model, liveUnits, nowSec, state.lastRealGpsByUnit)
        : new Map();

      const liveBuses = liveUnits.map((u) => {
        const c = String(u.identificadorCoche || '').trim();
        const meta = matchedMap.get(c) || resolveUnitScheduleMeta(model, u, nowSec, state.lastRealGpsByUnit);
        return buildTrackedBusObj(u, meta, true, 'coche');
      });

      const normTargetName = tracker.choferNombre.toUpperCase();
      const matchesDriver = (b) =>
        (tracker.choferLegajo && b.choferLegajo && b.choferLegajo === tracker.choferLegajo) ||
        (normTargetName && b.choferNombre && b.choferNombre.toUpperCase().includes(normTargetName));

      let found = null;
      if (tracker.entityType === 'chofer') {
        found =
          liveBuses.find(matchesDriver) ||
          (!initBus.serviceFinished
            ? liveBuses.find((b) => tracker.coche && b.identificadorCoche === tracker.coche && !b.choferNombre && !b.choferLegajo)
            : null) ||
          null;
        if (found) {
          const drvComp = evaluateServiceCompletionStatus(found, model, nowSec, { entityType: 'chofer' });
          if (drvComp.finished) {
            found.serviceFinished = true;
            found.enLineaAhora = false;
            found.finishedReason = drvComp.reason;
            found.finishedLabel = drvComp.label;
            found.finishedPlace = drvComp.endPlace;
            found.finishedAtHHMM = drvComp.expectedEndHHMM;
            if (drvComp.snapToTerminal && Number.isFinite(drvComp.terminalLat) && Number.isFinite(drvComp.terminalLng)) {
              found.lat = drvComp.terminalLat;
              found.lng = drvComp.terminalLng;
              found.rawLat = drvComp.terminalLat;
              found.rawLng = drvComp.terminalLng;
              found.terminalSnapped = true;
            }
          }
        }
      } else {
        found =
          liveBuses.find((b) => tracker.coche && b.identificadorCoche === tracker.coche) ||
          liveBuses.find(matchesDriver) ||
          null;
      }

      const activeOtherBuses = liveBuses.filter((b) => !b.serviceFinished);

      if (found) {
        tracker.bus = found;
        tracker.coche = found.identificadorCoche || tracker.coche;
        tracker.buses = [found, ...activeOtherBuses.filter((b) => b.key !== found.key)];
        if (state.driverMode.active) {
          for (const tb of tracker.buses) applyDriverPhoneGpsOverrideToBus(tb);
        }
        reconcileCityFleetSim(tracker.buses, { keepOtherKeys: true });
        state.selectedBusKey = found.key;
        state.inspectorOpen = true;
        if (isFirst) state.followSelectedBus = !found.serviceFinished;
        updateInspectorFields(found);
        uiExtras?.updateLiveTripFromBus(found);
        el.busInspector.classList.remove('hidden');
        syncInspectorLayoutHeight();
        transitMap.updateBuses(tracker.buses, {
          filterLine: 'ALL',
          selectedBusKey: found.key,
          simulateMode: state.simulateMode
        });
        if (state.simulateMode && tracker.buses.some((b) => !b.serviceFinished && b.enLineaAhora !== false)) {
          startSimLoop();
        }
        if (isFirst) {
          focusBusAfterLayout(found, 15.5);
          const srvTxt = found.serviceNumber ? `Servicio ${found.serviceNumber}` : '';
          const lapTxt = found.lapNumber ? `, vuelta ${formatLapSpoken(found.lapNumber)}` : '';
          const spanTxt = found.serviceSpan ? `, horario ${found.serviceSpan}` : '';
          announce(
            found.serviceFinished
              ? `Línea ${resolvedLineName}, coche ${found.identificadorCoche}, ${found.finishedLabel || 'servicio finalizado'}${
                  found.finishedPlace ? ` en ${formatPlaceName(found.finishedPlace)}` : ''
                }.`
              : `Ubicado en vivo: Línea ${resolvedLineName}, coche ${found.identificadorCoche}${
                  found.choferNombre ? `, chofer ${found.choferNombre}` : ''
                }${srvTxt ? `, ${srvTxt}` : ''}${lapTxt}${spanTxt}.`
          );
        } else if (state.followSelectedBus && !found.serviceFinished && !found.driverModeActive) {
          transitMap.followBus(found);
        }
      } else if (isFirst) {
        if (initBus.lat === null) {
          showToast(
            `${choferNombre || `Coche #${coche}`} no transmite GPS en este momento. Mostrando recorrido de ${resolvedLineName}.`,
            'warn',
            3200
          );
          if (recorridos.length > 0) {
            transitMap.drawRouteCollection(recorridos, resolvedLineName, { showStops: true, fit: true });
          }
          if (activeOtherBuses.length > 0) {
            tracker.buses = activeOtherBuses;
            reconcileCityFleetSim(tracker.buses, { keepOtherKeys: true });
            transitMap.updateBuses(activeOtherBuses, { filterLine: 'ALL', selectedBusKey: null, simulateMode: state.simulateMode });
            if (state.simulateMode) startSimLoop();
          }
        } else {
          // Keep last-known/terminal pin + also show any other currently active buses of the line
          const merged = [initBus, ...activeOtherBuses.filter((b) => b.key !== initBus.key)];
          tracker.buses = merged;
          reconcileCityFleetSim(tracker.buses, { keepOtherKeys: true });
          transitMap.updateBuses(merged, { filterLine: 'ALL', selectedBusKey: initBus.key, simulateMode: state.simulateMode });
          if (state.inspectorOpen && state.selectedBusKey === initBus.key) {
            updateInspectorFields(initBus);
          }
          if (state.simulateMode && merged.some((b) => !b.serviceFinished && b.enLineaAhora !== false)) {
            startSimLoop();
          }
          if (initBus.serviceFinished) {
            announce(
              `Línea ${resolvedLineName}, coche ${initBus.identificadorCoche}${
                initBus.choferNombre ? `, chofer ${initBus.choferNombre}` : ''
              }, ${initBus.finishedLabel || 'servicio finalizado'}${
                initBus.finishedPlace ? ` en ${formatPlaceName(initBus.finishedPlace)}` : ''
              }.`
            );
          }
        }
      } else if (tracker.bus && tracker.bus.lat !== null) {
        // Tracked bus is currently absent from live GPS -> re-check completion; if still active, keep smooth simulation, if finished, keep stationary at terminal!
        const keptBus = tracker.bus;
        if (!keptBus.serviceFinished) {
          const reComp = evaluateServiceCompletionStatus(keptBus, model, nowSec, { entityType: tracker.entityType });
          if (reComp.finished) {
            keptBus.serviceFinished = true;
            keptBus.enLineaAhora = false;
            keptBus.finishedReason = reComp.reason;
            keptBus.finishedLabel = reComp.label;
            keptBus.finishedPlace = reComp.endPlace;
            keptBus.finishedAtHHMM = reComp.expectedEndHHMM;
            if (reComp.snapToTerminal && Number.isFinite(reComp.terminalLat) && Number.isFinite(reComp.terminalLng)) {
              keptBus.lat = reComp.terminalLat;
              keptBus.lng = reComp.terminalLng;
              keptBus.rawLat = reComp.terminalLat;
              keptBus.rawLng = reComp.terminalLng;
              keptBus.terminalSnapped = true;
            }
          }
        }
        const merged = [keptBus, ...activeOtherBuses.filter((b) => b.key !== keptBus.key)];
        tracker.buses = merged;
        reconcileCityFleetSim(tracker.buses, { keepOtherKeys: true });
        transitMap.updateBuses(merged, { filterLine: 'ALL', selectedBusKey: keptBus.key, simulateMode: state.simulateMode });
        if (state.inspectorOpen && state.selectedBusKey === keptBus.key) {
          updateInspectorFields(keptBus);
        }
        if (state.simulateMode && merged.some((b) => !b.serviceFinished && b.enLineaAhora !== false)) {
          startSimLoop();
        }
      }
    } catch {
      // Keep last-known pin on transient error
    }
  };

  await refreshTrackedLive(true);
  if (state.trackedUnit && state.trackedUnit.seq === mySeq) {
    state.trackedUnit.timerId = setInterval(() => {
      if (!state.isAppPaused) refreshTrackedLive(false);
    }, REFRESH_INTERVAL_SEC * 1000);
  }
}

function getMergedFleetMemory() {
  const merged = new Map();
  for (const t of state.fleetMemory?.trips || []) {
    merged.set(`${t.codigoLinea}:${t.tripKey}`, t);
  }
  const todayKey = getArgentinaDayKey();
  const nowMs = Date.now();
  for (const [k, rec] of state.sessionObservedTrips.entries()) {
    if (rec.dayKey === todayKey || (rec.updatedAt && nowMs - rec.updatedAt < 4 * 3600 * 1000)) {
      merged.set(k, rec);
    }
  }
  return {
    dayKey: todayKey,
    trips: Array.from(merged.values()),
    units: state.fleetMemory?.units || []
  };
}

/**
 * Unified Online <-> Lost-GPS <-> Offline <-> GPS-Recovery continuity engine:
 *  1) Matches every live GPS bus to its canonical scheduled `tripKey` & `turnoProgramado`.
 *  2) Reports fresh `(tripKey -> coche, chofer, desvio)` assignments to central system FleetMemory.
 *  3) Transfers BusSimulator kinematic state across `predicted <-> gps` handoffs (0 m jump!).
 *  4) In EN VIVO mode, predicts positions along street polylines for offline / no-GPS / lost-GPS turns.
 */
function reconcileWithSchedulePrediction(
  liveBuses,
  stopId,
  stopCoords,
  targetLineCodes,
  { isOffline = false, skipReport = false } = {}
) {
  const prevArribos = state.arribos || [];
  const prevByTripKey = new Map();
  const prevByCoche = new Map();
  const activePredKeys = new Set();
  for (const b of prevArribos) {
    if (b.tripKey) prevByTripKey.set(`${b.codigoLinea}:${b.tripKey}`, b);
    if (b.identificadorCoche) prevByCoche.set(`${b.codigoLinea}:${b.identificadorCoche}`, b);
    if (b.isPredicted) activePredKeys.add(b.key);
  }

  const nowSec = getArgentinaSecOfDay();
  const todayDayKey = getArgentinaDayKey();
  const nowMs = Date.now();
  const completedStopKey = `${todayDayKey}:${stopId}`;
  if (!state.completedTripsByStop.has(completedStopKey)) {
    state.completedTripsByStop.set(completedStopKey, new Set());
  }
  const completedSet = state.completedTripsByStop.get(completedStopKey);

  // Prune stale sticky & service-evidence entries (> 2 hours old or from prior service day)
  for (const [k, v] of state.stickyLiveTripByCoche.entries()) {
    if (nowMs - v.updatedAt > 2 * 3600 * 1000) {
      state.stickyLiveTripByCoche.delete(k);
    }
  }
  for (const [k, v] of state.serviceEvidenceByCoche.entries()) {
    if (v.dayKey !== todayDayKey || nowMs - v.updatedAt > 6 * 3600 * 1000) {
      state.serviceEvidenceByCoche.delete(k);
    }
  }

  const liveByLine = new Map();
  const curLiveCoches = new Set();
  for (const b of liveBuses) {
    const cod = Number(b.codigoLinea);
    if (!liveByLine.has(cod)) liveByLine.set(cod, []);
    liveByLine.get(cod).push(b);
    if (b.identificadorCoche) curLiveCoches.add(`${cod}:${b.identificadorCoche}`);
  }

  // If a live GPS bus was right about to pass this stop (<= 3 min or <= 950 m) on the previous online poll
  // and is now gone from live arrivals, mark its trip completed at this stop so we NEVER spawn a phantom
  // scheduled bus for a unit that already passed ahead of schedule!
  if (!isOffline) {
    for (const prev of prevArribos) {
      if (prev.isPredicted || prev.isNextLap || !prev.tripKey || !prev.identificadorCoche) continue;
      const ck = `${prev.codigoLinea}:${prev.identificadorCoche}`;
      if (!curLiveCoches.has(ck)) {
        const wasPassing =
          (prev.eta?.valid && prev.eta.minutes <= 3) ||
          (typeof prev.routeMeters === 'number' && prev.routeMeters <= 950);
        if (wasPassing) {
          completedSet.add(`${prev.codigoLinea}:${prev.tripKey}`);
        }
      }
    }
  }

  const liveMatchedTripKeysByLine = new Map();
  const liveMatchedCochesByLine = new Map();
  const liveBusByTripKeyByLine = new Map();
  const seenReports = [];

  for (const [cod, buses] of liveByLine.entries()) {
    const branches = state.routeBranchesCache.get(cod) || [];
    const { model } = buildEffectiveLineScheduleModel(cod, branches, todayDayKey);

    const matchedTrips = new Set();
    const matchedCoches = new Set();
    const liveBusByTrip = new Map();
    liveMatchedTripKeysByLine.set(cod, matchedTrips);
    liveMatchedCochesByLine.set(cod, matchedCoches);
    liveBusByTripKeyByLine.set(cod, liveBusByTrip);

    for (const b of buses) {
      if (b.identificadorCoche) matchedCoches.add(b.identificadorCoche);
    }

    const lineCorridorBuses = (state.corridorFleet || []).filter((u) => Number(u.codigoLinea) === Number(cod));

    if (model && stopCoords) {
      // Pre-filter returning buses whose active opposite-branch trip ends service / cuts at the terminal
      // (`nextTrip === null`) so they NEVER appear as boarding arrivals at outbound stops or steal another service's slot!
      const busesForMatching = [];
      for (const b of buses) {
        if (!b.isNextLap && b.trajectory && b.trajectory.leg !== 'direct') {
          const cKey = b.identificadorCoche ? `${cod}:${b.identificadorCoche}` : null;
          const endCheck = detectEndingServiceBusForStop(model, stopId, stopCoords, b, nowSec, {
            stickyRec: cKey ? state.stickyLiveTripByCoche.get(cKey) || null : null,
            evidenceRec: cKey ? state.serviceEvidenceByCoche.get(cKey) || null : null
          });
          if (endCheck?.isEndingService) {
            b._dropPassedGhost = true;
            if (b.identificadorCoche) matchedCoches.delete(b.identificadorCoche);
            // Still persist its live returning trip to FleetMemory so Flota & Modo libre keep tracking it!
            const endTr = endCheck.endingTrip;
            if (b.identificadorCoche && endTr) {
              const endBi = endTr.blockInfo || (endTr.blockId ? model.blockInfoById?.get(endTr.blockId) : null);
              seenReports.push({
                codigoLinea: cod,
                descripcionLinea: b.descripcionLinea || '',
                tripKey: endTr.tripKey,
                turnoHora: formatSecHHMM(endTr.startSec),
                coche: b.identificadorCoche,
                choferNombre: b.choferNombre || '',
                choferLegajo: b.choferLegajo || '',
                choferRaw: b.choferRaw || '',
                esAdaptado: Boolean(b.esAdaptado),
                desvioSec: b.desvio?.seconds || 0,
                desvioRaw: b.desvio?.raw || '',
                ultimaGps: b.ultimaFechaHoraGPS || '',
                lat: b.lat,
                lng: b.lng,
                stopId,
                bandera: endTr.branch?.bandera || b.realBandera || '',
                dirBandera: endTr.branch?.bandera || '',
                serviceNumber: endTr.serviceNumber || 0,
                turnoIndex: endTr.turnoIndex || 1,
                turnoStart: endBi ? formatSecHHMM(endBi.startSec) : '',
                turnoEnd: endBi ? formatSecHHMM(endBi.endSec) : '',
                lapNumber: endTr.lapNumber || 0,
                shiftLaps: endTr.shiftLaps || 0
              });
            }
            continue;
          }
        }
        busesForMatching.push(b);
      }

      const matches = matchLiveBusesToTrips(model, stopId, stopCoords, busesForMatching, nowSec, {
        stickyTripByCoche: state.stickyLiveTripByCoche,
        corridorBuses: lineCorridorBuses,
        gpsHistoryByUnit: state.lastRealGpsByUnit,
        serviceEvidenceByCoche: state.serviceEvidenceByCoche
      });
      for (const b of busesForMatching) {
        const m = matches.get(b.key);
        if (!m) {
          if (!b.isNextLap && b.trajectory && b.routeMeters > 0) {
            const isFullCycle = b.trajectory.leg === 'full_cycle';
            const impliedSpeedMps =
              b.eta?.valid && b.eta.minutes > 0 ? b.routeMeters / (b.eta.minutes * 60) : 99;
            // Drop +Flota or stale just-departed ghosts already moving AWAY on full_cycle
            if (
              isFullCycle &&
              b.routeMeters >= 3000 &&
              (b.esExtendido || (!b.trajectory.isAtTerminal && impliedSpeedMps > 14.5 && (b.eta?.minutes ?? 99) <= 20))
            ) {
              b._dropPassedGhost = true;
              if (b.identificadorCoche) matchedCoches.delete(b.identificadorCoche);
              continue;
            }
            if (!b.hasOfficialSoapEta && (b.isOppositeLeg || isFullCycle) && impliedSpeedMps > 13.5) {
              const estSec = Math.max(Math.round(b.routeMeters / 10.5), Math.round(b.routeMeters / 5.8));
              const estMin = Math.max(1, Math.round(estSec / 60));
              b.eta = parseEtaMinutes(`${estMin} min`);
              b.etaSecondsRemaining = estSec;
              b.tiempoRaw = `${estMin} min`;
              b.proximityPct = computeProximityPercent(estMin, b.routeMeters);
              b.trajectory.speedMps = Math.max(3.5, Math.min(12.5, b.routeMeters / Math.max(60, estSec)));
            }
          }
          continue;
        }
        matchedTrips.add(m.tripKey);
        liveBusByTrip.set(m.tripKey, b);
        completedSet.delete(`${cod}:${m.tripKey}`); // bus is actively approaching, definitely not completed

        if (!b.isNextLap && b.identificadorCoche) {
          const cocheKey = `${cod}:${b.identificadorCoche}`;

          // If the global assignment auto-corrected this car to a different service, clean up the stale
          // local observation so no phantom duplicate remains on the old trip!
          if (m.wasAutoCorrected && m.supersededTripKey) {
            const staleKey = `${cod}:${m.supersededTripKey}`;
            const staleObs = state.sessionObservedTrips.get(staleKey);
            if (staleObs && String(staleObs.coche || '').trim() === String(b.identificadorCoche).trim()) {
              state.sessionObservedTrips.delete(staleKey);
            }
          }

          state.stickyLiveTripByCoche.set(cocheKey, {
            tripKey: m.tripKey,
            serviceNumber: m.serviceNumber || null,
            blockId: m.blockId || null,
            dayKey: todayDayKey,
            updatedAt: nowMs
          });

          if (m.serviceNumber) {
            const prevEv = state.serviceEvidenceByCoche.get(cocheKey);
            const curErr = typeof m.rawErrorSec === 'number' ? m.rawErrorSec : 300;
            if (prevEv && prevEv.serviceNumber === m.serviceNumber && !m.wasAutoCorrected) {
              state.serviceEvidenceByCoche.set(cocheKey, {
                serviceNumber: m.serviceNumber,
                blockId: m.blockId || prevEv.blockId || null,
                dayKey: todayDayKey,
                avgErrSec: Math.round(prevEv.avgErrSec * 0.65 + curErr * 0.35),
                count: Math.min(20, (prevEv.count || 1) + 1),
                updatedAt: nowMs
              });
            } else {
              state.serviceEvidenceByCoche.set(cocheKey, {
                serviceNumber: m.serviceNumber,
                blockId: m.blockId || null,
                dayKey: todayDayKey,
                avgErrSec: curErr,
                count: 1,
                updatedAt: nowMs
              });
            }
          }
        }

        // 1) Sanitize intermittent SmartMovePro opposite-direction desvio glitches (e.g. -01:39 flickering to -50:xx)
        //    and refine trajectory + BANDERA + impossible ETA whenever global schedule lock proves the true physical leg!
        const unitHist =
          !b.isNextLap && b.identificadorCoche
            ? state.lastRealGpsByUnit.get(`${cod}-c${b.identificadorCoche}`) || null
            : null;
        const gpsClock = !b.isNextLap ? parseGpsStampSecOfDay(b.ultimaFechaHoraGPS) ?? nowSec : nowSec;
        const trueActiveTrip = m.activeTrip || m.trip;

        if (!b.isNextLap && b.desvio) {
          const san = sanitizeLiveDesvio(
            b.desvio,
            trueActiveTrip,
            b.lat,
            b.lng,
            gpsClock,
            unitHist?.lastGoodDesvio || null,
            nowMs
          );
          if (san.wasGlitch) {
            b.desvio = san.desvio;
          } else if (san.isGood && unitHist) {
            unitHist.lastGoodDesvio = { sec: b.desvio.seconds, raw: b.desvio.raw, ts: nowMs };
          }
        }

        // Refine trajectory whenever global spatial-temporal lock proves the bus is physically on a different
        // BANDERA/leg — NEVER let stale server-persisted `dirBandera` or bogus SmartMovePro ETA block correction!
        // Only a fresh multi-point local GPS trail (`directionSource === 'trail'`) overrides schedule geometry.
        let resolvedPhysicalTrip = trueActiveTrip;
        if (
          !b.isNextLap &&
          m.trip &&
          b.stopProj &&
          typeof b.lat === 'number' &&
          typeof b.lng === 'number'
        ) {
          const safeCleanDesvio = Math.abs(b.desvio?.seconds || 0) <= 38 * 60 ? (b.desvio?.seconds || 0) : 0;
          const liveAnchor = buildGpsAnchorForTrip(m.trip, b.lat, b.lng, gpsClock, safeCleanDesvio, {
            prevFix: b.prevGpsFix
          });
          const candTrip =
            m.activeLegDepth >= 1 && m.activeTrip?.branch
              ? m.activeTrip
              : liveAnchor?.trip?.branch && !liveAnchor.atOriginTerminal
                ? liveAnchor.trip
                : trueActiveTrip;
          if (candTrip?.branch) {
            resolvedPhysicalTrip = candTrip;
            const resProj = projectOnPolyline(candTrip.branch.pts, candTrip.branch.cum, b.lat, b.lng);
            const resLegDepth =
              candTrip === m.trip ? 0 : candTrip === m.trip.prevTrip ? 1 : Math.max(1, m.activeLegDepth || 1);
            const freshTrailLocksCurrent =
              b.directionSource === 'trail' &&
              b.confirmedDirectionBandera &&
              b.realBandera &&
              b.confirmedDirectionBandera === b.realBandera;
            const dirDiffers =
              resProj &&
              resProj.perp <= 260 &&
              resProj.along > 220 &&
              ((resLegDepth >= 1 && b.trajectory?.leg === 'direct') ||
                (candTrip.branch.bandera && b.realBandera && candTrip.branch.bandera !== b.realBandera));

            if (dirDiffers && !freshTrailLocksCurrent) {
              const refinedTraj = buildTrajectoryFromBranchAlong(
                candTrip.branch,
                resProj.along,
                m.trip.branch,
                b.stopProj,
                {
                  isAtTerminal: Boolean(b.trajectory?.isAtTerminal),
                  etaSec: b.etaSecondsRemaining || 600
                }
              );
              if (refinedTraj) {
                b.trajectory = refinedTraj;
                b.routeMeters = refinedTraj.totalMeters;
                b.isOppositeLeg = Boolean(refinedTraj.isOppositeLeg);
                b.realBandera = refinedTraj.realBandera || candTrip.branch.bandera || b.realBandera;
                b.realBanderaColor = refinedTraj.realBanderaColor || candTrip.branch.color || b.realBanderaColor;
                b.directionSource = 'schedule';
                b.confirmedDirectionBandera = b.realBandera;
                if (unitHist?.confirmedDir?.fromServer && unitHist.confirmedDir.bandera !== b.realBandera) {
                  unitHist.confirmedDir = null;
                }
              }
            }
          }

          // If this bus is physically on the opposite leg OR already passed stopId (`full_cycle`),
          // drop false +Flota / stale just-departed ghosts and recompute any physically impossible ETA
          // (e.g. 16 min for 39.83 km = 149 km/h!).
          const isFullCycle = b.trajectory?.leg === 'full_cycle';
          if ((b.isOppositeLeg || isFullCycle) && b.trajectory && b.routeMeters > 0) {
            const effNowSvc = nowSec < 3 * 3600 ? nowSec + 86400 : nowSec;
            const impliedSpeedMps =
              b.eta?.valid && b.eta.minutes > 0 ? b.routeMeters / (b.eta.minutes * 60) : 99;
            const schedRemSec =
              typeof m.targetStopSec === 'number'
                ? m.targetStopSec - (b.desvio?.seconds || 0) - effNowSvc
                : null;

            const endingAfterPass = isFullCycle
              ? detectEndingServiceBusForStop(model, stopId, stopCoords, b, nowSec, { matchedTrip: m.trip })
              : null;

            if (
              endingAfterPass?.isEndingService ||
              (isFullCycle &&
                b.routeMeters >= 3000 &&
                (b.esExtendido ||
                  (!b.trajectory.isAtTerminal &&
                    impliedSpeedMps > 14.5 &&
                    (schedRemSec !== null ? schedRemSec < -90 : (b.eta?.minutes ?? 99) <= 20))))
            ) {
              b._dropPassedGhost = true;
              completedSet.add(`${cod}:${m.tripKey}`);
              liveBusByTrip.delete(m.tripKey);
              if (b.identificadorCoche) matchedCoches.delete(b.identificadorCoche);
            } else {
              const validSchedRem = schedRemSec !== null && schedRemSec >= 120 && schedRemSec <= 4 * 3600;
              const etaMismatchSec =
                validSchedRem && b.eta?.valid ? Math.abs(schedRemSec - b.eta.minutes * 60) : 0;

              if (!b.hasOfficialSoapEta && (impliedSpeedMps > 13.5 || etaMismatchSec >= 20 * 60)) {
                const minPhysSec = Math.round(b.routeMeters / 10.5);
                const estSec = validSchedRem
                  ? Math.max(minPhysSec, Math.round(schedRemSec))
                  : Math.max(minPhysSec, Math.round(b.routeMeters / 5.8));
                const estMin = Math.max(1, Math.round(estSec / 60));
                b.eta = parseEtaMinutes(`${estMin} min`);
                b.etaSecondsRemaining = estSec;
                b.tiempoRaw = `${estMin} min`;
                b.proximityPct = computeProximityPercent(estMin, b.routeMeters);
                b.trajectory.speedMps = Math.max(3.5, Math.min(12.5, b.routeMeters / Math.max(60, estSec)));
              }
            }
          }
        }

        // Seamless GPS recovery handoff: transfer simulator state from prior predicted marker!
        if (!b.isNextLap && !b._dropPassedGhost) {
          const predKey = `pred:${cod}:${m.tripKey}`;
          if (busSimulator.transferState(predKey, b.key)) {
            if (state.selectedBusKey === predKey) state.selectedBusKey = b.key;
          }
        }

        // Persist last-seen online vehicle, GPS position trail & confirmed direction into central FleetMemory
        if (!b.isNextLap && b.identificadorCoche) {
          const compactTrail = Array.isArray(unitHist?.trail)
            ? unitHist.trail
                .slice(-6)
                .map((pt) => [Number(pt.lat.toFixed(6)), Number(pt.lng.toFixed(6)), pt.gpsMs || pt.ts || nowMs])
            : [];
          const hasTrustedDir =
            b.directionSource === 'trail' || b.directionSource === 'lane' || b.directionSource === 'schedule';
          const dirBandera = hasTrustedDir
            ? b.confirmedDirectionBandera || b.realBandera || ''
            : !unitHist?.confirmedDir?.fromServer
              ? unitHist?.confirmedDir?.bandera || ''
              : '';

          // Resolve the trip the bus is PHYSICALLY driving right now (not a future leg / next-turno trip approaching stopId!)
          const gpsSvcSec = gpsClock < 3 * 3600 ? gpsClock + 86400 : gpsClock;
          let recTrip = resolvedPhysicalTrip || m.trip;
          if (recTrip === m.trip && m.trip && typeof b.lat === 'number' && typeof b.lng === 'number') {
            const safeDesvio = Math.abs(b.desvio?.seconds || 0) <= 38 * 60 ? (b.desvio?.seconds || 0) : 0;
            const curAnchor = buildGpsAnchorForTrip(m.trip, b.lat, b.lng, gpsClock, safeDesvio);
            if (curAnchor?.trip && curAnchor.legDepth >= 1) {
              recTrip = curAnchor.trip;
            }
          }
          const recBi = recTrip?.blockInfo || (recTrip?.blockId ? model.blockInfoById?.get(recTrip.blockId) : null);
          const recTripKey = recTrip?.tripKey || m.tripKey;
          const recInWindow = Boolean(
            recTrip && gpsSvcSec >= recTrip.startSec - 20 * 60 && gpsSvcSec <= recTrip.endSec + 30 * 60
          );

          const rec = {
            dayKey: todayDayKey,
            codigoLinea: cod,
            tripKey: recTripKey,
            supersededTripKey: recTripKey === m.tripKey ? (m.supersededTripKey || '') : '',
            turnoHora: recTripKey === m.tripKey ? m.turnoHora : formatSecHHMM(recTrip?.startSec ?? 0),
            coche: b.identificadorCoche,
            choferNombre: b.choferNombre || '',
            choferLegajo: b.choferLegajo || '',
            choferRaw: b.choferRaw || '',
            esAdaptado: Boolean(b.esAdaptado),
            desvioSec: b.desvio?.seconds || 0,
            desvioRaw: b.desvio?.raw || '',
            bandera: b.realBandera || b.descripcionBandera || '',
            dirBandera,
            gpsTrail: compactTrail,
            realLeg: b.trajectory?.leg || null,
            prevFix: b.prevGpsFix || null,
            ultimaGps: b.ultimaFechaHoraGPS || '',
            lat: b.lat,
            lng: b.lng,
            stopId,
            serviceNumber: recBi?.serviceNumber || b.serviceNumber || 0,
            turnoIndex: recBi?.turnoIndex || b.turnoIndex || 0,
            turnoStart: recBi ? formatSecHHMM(recBi.startSec) : '',
            turnoEnd: recBi ? formatSecHHMM(recBi.endSec) : '',
            lapNumber: recTrip?.lapNumber || b.lapNumber || 0,
            shiftLaps: recBi?.shiftLaps || b.shiftLaps || 0,
            updatedAt: nowMs
          };
          state.sessionObservedTrips.set(`${cod}:${m.tripKey}`, { ...rec, tripKey: m.tripKey, turnoHora: m.turnoHora });
          if (recInWindow) {
            state.sessionObservedTrips.set(`${cod}:${recTripKey}`, rec);
            seenReports.push(rec);
          }
        }
      }
    }
  }

  if (seenReports.length > 0 && !isOffline && !skipReport) {
    api.reportFleetSeen(seenReports, todayDayKey);
  }

  // Final synchronizer: guarantees every "Siguiente vuelta" card mirrors the EXACT live position,
  // desvio, BANDERA, GPS timestamp, and driver of its primary vehicle (both EN VIVO & ULT. GPS).
  const syncNextLapCardsToPrimary = (list) => {
    const primaryByKey = new Map();
    const primaryByCar = new Map();
    for (const b of list) {
      if (b.isNextLap) continue;
      primaryByKey.set(b.key, b);
      if (b.identificadorCoche) {
        const ck = `${b.codigoLinea}:${b.identificadorCoche}`;
        if (!primaryByCar.has(ck) || (b.etaSecondsRemaining ?? 99999) < (primaryByCar.get(ck).etaSecondsRemaining ?? 99999)) {
          primaryByCar.set(ck, b);
        }
      }
    }
    for (const b of list) {
      if (!b.isNextLap) continue;
      const src =
        (b.nextLapOfKey ? primaryByKey.get(b.nextLapOfKey) : null) ||
        (b.identificadorCoche ? primaryByCar.get(`${b.codigoLinea}:${b.identificadorCoche}`) : null) ||
        null;
      if (!src) continue;
      b.nextLapOfKey = src.key;
      if (typeof src.lat === 'number' && typeof src.lng === 'number') {
        b.lat = src.lat;
        b.lng = src.lng;
      }
      if (src.desvio) b.desvio = { ...src.desvio };
      if (src.ultimaFechaHoraGPS) b.ultimaFechaHoraGPS = src.ultimaFechaHoraGPS;
      if (src.gpsTimeOnly) b.gpsTimeOnly = src.gpsTimeOnly;
      if (src.realBandera) b.realBandera = src.realBandera;
      if (src.realBanderaColor) b.realBanderaColor = src.realBanderaColor;
      if (src.choferNombre && !b.choferNombre) b.choferNombre = src.choferNombre;
      if (src.choferLegajo && !b.choferLegajo) b.choferLegajo = src.choferLegajo;
    }
    return list;
  };

  const visibleLiveBuses = liveBuses.filter((b) => !b._dropPassedGhost);

  // ULT. GPS (blue mode): show ONLY static last GPS positions without schedule-synthesized units
  if (!state.simulateMode) {
    return syncNextLapCardsToPrimary(visibleLiveBuses).sort(
      (a, b) => (a.etaSecondsRemaining ?? 99999) - (b.etaSecondsRemaining ?? 99999)
    );
  }

  // EN VIVO (green mode): synthesize realistic street-following buses for active turns without live GPS
  const fleetMem = getMergedFleetMemory();
  const predictedAll = [];
  const lineNameOf = (cod) =>
    state.stopLinesList.find((l) => Number(l.codigo) === Number(cod))?.descripcion ||
    state.catalogo?.lineByCode?.get(Number(cod))?.descripcion ||
    state.lineas.find((l) => Number(l.codigo) === Number(cod))?.descripcion ||
    `L${cod}`;

  // UNIFIED caps across online & offline so brief network hiccups NEVER make scheduled arrivals blink in/out!
  // "Todas las líneas de la parada" shows up to 180 min; individual line shows up to 220 min.
  const isSingleLine = Boolean(state.focusedLineCode);
  const maxUpcoming = isSingleLine ? 12 : 8;
  const maxAheadMin = isSingleLine ? 220 : 180;

  for (const cod of targetLineCodes) {
    const branches = state.routeBranchesCache.get(cod) || [];
    const effHor = resolveEffectiveLineHorarios(cod, todayDayKey);
    const horFile = effHor.horariosFile;
    if (!branches.length || !horFile || !stopCoords) continue;

    const matchedTrips = liveMatchedTripKeysByLine.get(cod) || new Set();
    const matchedCoches = liveMatchedCochesByLine.get(cod) || new Set();
    const liveBusByTrip = liveBusByTripKeyByLine.get(cod) || new Map();
    const lineLive = liveByLine.get(cod) || [];

    // Live corridor-radar units discovered in parallel upstream/downstream/opposite stops by the Worker
    const corridorBuses = (state.corridorFleet || []).filter((u) => Number(u.codigoLinea) === Number(cod));

    // Gather any fresh (< 90 s) fallback downstream terminal probe results for this line
    const downstreamBuses = [...corridorBuses];
    for (const [k, entry] of state.downstreamProbeCache.entries()) {
      if (k.startsWith(`${cod}:`) && nowMs - entry.ts <= 90000 && Array.isArray(entry.arribos)) {
        downstreamBuses.push(...entry.arribos);
      }
    }

    // Detect trips that ALREADY PASSED `stopId` (e.g. a bus running 5+ min ahead of schedule) via:
    //  1) live full_cycle buses past stopId, 2) parallel corridor-radar probes, 3) FleetMemory units/trips
    const alreadyPassed = detectAlreadyPassedTrips({
      codLinea: cod,
      stopId,
      stopCoords,
      branches,
      horariosFile: horFile,
      tipoDia: effHor.tipoDia,
      liveBuses: lineLive,
      downstreamBuses,
      fleetMemory: fleetMem,
      nowSec
    });
    for (const tk of alreadyPassed) {
      completedSet.add(`${cod}:${tk}`);
    }

    const preds = predictLineBusesForStop({
      codLinea: cod,
      lineName: lineNameOf(cod),
      stopId,
      stopCoords,
      branches,
      horariosFile: horFile,
      tipoDia: effHor.tipoDia,
      nowSec,
      liveMatchedTripKeys: matchedTrips,
      liveMatchedCoches: matchedCoches,
      liveBusByTripKey: liveBusByTrip,
      corridorBuses,
      completedTripKeys: completedSet,
      activePredKeys,
      fleetMemory: fleetMem,
      gpsHistoryByUnit: state.lastRealGpsByUnit,
      maxUpcoming,
      maxAheadMin
    });

    for (const p of preds) {
      // Next-lap (`Sig. vuelta`) virtual cards mirror their active source bus; never steal live simulator state!
      if (p.isNextLap) {
        p.stopId = stopId;
        predictedAll.push(p);
        continue;
      }

      // Spatial de-duplication: if an unmatched live GPS bus of the same line & branch is right next to
      // this predicted slot (e.g., running >16 min late), bind the live bus instead of spawning a ghost!
      const nearbyUnmatchedLive = lineLive.find(
        (lb) =>
          !lb._dropPassedGhost &&
          !lb.tripKey &&
          typeof lb.lat === 'number' &&
          typeof lb.lng === 'number' &&
          (distanceMeters(lb.lat, lb.lng, p.lat, p.lng) ?? Infinity) <= 450 &&
          lb.realBandera === p.realBandera
      );
      if (nearbyUnmatchedLive) {
        nearbyUnmatchedLive.tripKey = p.tripKey;
        nearbyUnmatchedLive.turnoProgramado = p.turnoProgramado;
        nearbyUnmatchedLive.scheduledTrip = p.scheduledTrip;
        nearbyUnmatchedLive.stopProj = p.stopProj;
        nearbyUnmatchedLive.serviceNumber = p.serviceNumber || null;
        nearbyUnmatchedLive.turnoIndex = p.turnoIndex || 1;
        nearbyUnmatchedLive.serviceTurnosCount = p.serviceTurnosCount || 1;
        nearbyUnmatchedLive.lapNumber = p.lapNumber || null;
        nearbyUnmatchedLive.shiftLaps = p.shiftLaps || null;
        nearbyUnmatchedLive.isHalfLap = Boolean(p.isHalfLap);
        nearbyUnmatchedLive.isCortadoBlock = Boolean(p.isCortadoBlock);
        nearbyUnmatchedLive.isRelevoEnLinea = Boolean(p.isRelevoEnLinea);
        nearbyUnmatchedLive.nextLapStopTime = p.nextLapStopTime || null;
        matchedTrips.add(p.tripKey);
        if (nearbyUnmatchedLive.identificadorCoche) {
          state.stickyLiveTripByCoche.set(`${cod}:${nearbyUnmatchedLive.identificadorCoche}`, {
            tripKey: p.tripKey,
            serviceNumber: p.serviceNumber || null,
            blockId: p.scheduledTrip?.blockId || null,
            dayKey: todayDayKey,
            updatedAt: nowMs
          });
        }
        const predKey = p.key;
        if (busSimulator.transferState(predKey, nearbyUnmatchedLive.key)) {
          if (state.selectedBusKey === predKey) state.selectedBusKey = nearbyUnmatchedLive.key;
        }
        continue;
      }

      // Seamless GPS-loss handoff: if a live unit just disappeared from SmartMovePro on this trip/coche,
      // transfer its exact visual position & speed to the predicted unit!
      const prevSameTrip = prevByTripKey.get(`${cod}:${p.tripKey}`);
      const prevSameCoche = p.identificadorCoche ? prevByCoche.get(`${cod}:${p.identificadorCoche}`) : null;
      const prevSource =
        prevSameTrip && !prevSameTrip.isPredicted
          ? prevSameTrip
          : prevSameCoche && !prevSameCoche.isPredicted
            ? prevSameCoche
            : null;
      if (prevSource) {
        if (busSimulator.transferState(prevSource.key, p.key)) {
          if (state.selectedBusKey === prevSource.key) state.selectedBusKey = p.key;
        }
      }

      p.stopId = stopId;
      predictedAll.push(p);
    }
  }

  return syncNextLapCardsToPrimary([...visibleLiveBuses, ...predictedAll]).sort(
    (a, b) => (a.etaSecondsRemaining ?? 99999) - (b.etaSecondsRemaining ?? 99999)
  );
}

/**
 * Fallback downstream probe when online in multi-line ("Todas") mode and an imminent (<= 14 min)
 * unmatched scheduled turn belongs to a diverging branch not covered by the main avenue corridor probe.
 */
async function probeDownstreamForImminentGhosts(buses, stopId, stopCoords) {
  if (state.isOffline || !stopCoords || !Array.isArray(buses) || buses.length === 0) return false;
  const nowMs = Date.now();
  const toProbe = [];
  const seenProbe = new Set();

  for (const b of buses) {
    if (!b.isPredicted || b.predictionReason !== 'schedule') continue;
    if ((b.etaSecondsRemaining ?? 99999) > 14 * 60) continue;
    const cod = Number(b.codigoLinea);
    const branches = state.routeBranchesCache.get(cod) || [];
    const sbs = pickStopBranches(branches, stopId, stopCoords);
    for (const sb of sbs) {
      if (!sb.orderedStops?.length) continue;
      const stopProj = projectOnPolyline(sb.pts, sb.cum, stopCoords.lat, stopCoords.lng);
      const lastStop = sb.orderedStops[sb.orderedStops.length - 1];
      if (!lastStop || lastStop.id === stopId) continue;
      if (stopProj && lastStop.along <= stopProj.along + 350) continue;
      const pKey = `${cod}:${lastStop.id}`;
      if (seenProbe.has(pKey)) continue;
      const cached = state.downstreamProbeCache.get(pKey);
      if (cached && nowMs - cached.ts < 75000) continue;
      seenProbe.add(pKey);
      toProbe.push({ cod, termStopId: lastStop.id, pKey });
    }
    if (toProbe.length >= 3) break;
  }

  if (toProbe.length === 0) return false;

  let anyFresh = false;
  await Promise.all(
    toProbe.map(async ({ cod, termStopId, pKey }) => {
      try {
        const res = await api.arribos(termStopId, String(cod), { skipCorridor: true });
        const arribos = Array.isArray(res?.data?.arribos) ? res.data.arribos : [];
        state.downstreamProbeCache.set(pKey, { ts: Date.now(), arribos });
        if (arribos.length > 0) anyFresh = true;
      } catch {
        state.downstreamProbeCache.set(pKey, { ts: Date.now(), arribos: [] });
      }
    })
  );
  return anyFresh;
}

async function renderOfflineOrFallback(showSkeleton = false, mySeq = null) {
  if (!state.activeStop) return;
  const stopId = state.activeStop.id;
  state.corridorFleet = [];

  if (!state.catalogo) {
    state.catalogo = await api.catalogo().catch(() => null);
  }
  if (mySeq !== null && mySeq !== fetchSeq) return;

  const catStop = state.catalogo?.stopById?.get(stopId) || null;
  if (catStop) {
    if (state.activeStop.nombre === `Parada ${stopId}` && catStop.nombre) {
      state.activeStop.nombre = catStop.nombre;
    }
    if (!state.activeStop.lat && catStop.lat) {
      state.activeStop.lat = catStop.lat;
      state.activeStop.lng = catStop.lng;
      updateStopHeaderUI();
    }
    if (state.stopLinesList.length === 0 && catStop.lineas?.length) {
      state.stopLinesList = catStop.lineas
        .map((cod) => {
          const l =
            state.catalogo.lineByCode.get(Number(cod)) ||
            state.lineas.find((x) => Number(x.codigo) === Number(cod));
          return l ? { codigo: Number(l.codigo), descripcion: l.descripcion } : null;
        })
        .filter(Boolean);
    }
  }

  if (state.activeStop.lat && state.activeStop.lng) {
    transitMap.setActiveStop(state.activeStop);
  }

  const targetLineCodes = state.focusedLineCode
    ? [state.focusedLineCode]
    : state.stopLinesList.map((l) => Number(l.codigo)).filter(Boolean);

  await ensureScheduleAssetsLoaded(targetLineCodes);
  await syncFleetMemory(targetLineCodes, { force: false, stopId });
  if (mySeq !== null && mySeq !== fetchSeq) return;

  const stopCoords =
    typeof state.activeStop.lat === 'number' && typeof state.activeStop.lng === 'number'
      ? { lat: state.activeStop.lat, lng: state.activeStop.lng }
      : state.fleetMemory?.stopSnapshot?.stopCoords || null;

  if (state.simulateMode) {
    state.dataSource = 'offline-schedule';
    state.arribos = reconcileWithSchedulePrediction([], stopId, stopCoords, targetLineCodes, { isOffline: true });
    busSimulator.reconcile(state.arribos, { applyPositions: true, stopId });
    el.lastSyncLabel.textContent = 'Sin conexión · Por horarios';
  } else {
    // ULT. GPS offline: restore last consulted arrivals snapshot from system mirror if none in memory
    if (state.arribos.length === 0 && state.fleetMemory?.stopSnapshot?.arribos?.length > 0) {
      const snap = state.fleetMemory.stopSnapshot;
      const snapCodes = Array.from(new Set(snap.arribos.map((a) => Number(a.codigoLinea)).filter(Boolean)));
      await ensureBranchesLoaded(snapCodes);
      if (mySeq !== null && mySeq !== fetchSeq) return;
      state.arribos = normalizeArrivals(snap.arribos, stopId, stopCoords);
      if (snap.savedAt) state.lastSyncAt = new Date(snap.savedAt);
    }
    el.lastSyncLabel.textContent = state.lastSyncAt
      ? `Sin conexión · Últ. GPS ${state.lastSyncAt.toLocaleTimeString('es-AR', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: false
        })}`
      : 'Sin conexión · Cambiá a EN VIVO';
  }

  updateSignalPill();
  renderLineFilters();
  if (!state.horariosOpen) renderArribosList();
  else refreshHorariosLiveTags();

  transitMap.updateBuses(state.arribos, {
    filterLine: state.filterLine,
    selectedBusKey: state.selectedBusKey,
    simulateMode: state.simulateMode
  });

  if (state.simulateMode && state.arribos.length > 0) {
    startSimLoop();
  }

  if (showSkeleton && state.arribos.length > 0) {
    const visibleForFit =
      state.filterLine === 'ALL'
        ? state.arribos
        : state.arribos.filter((b) => b.descripcionLinea === state.filterLine);
    transitMap.fitFleet(visibleForFit);
  }

  if (state.selectedBusKey) {
    const stillHere = state.arribos.find((b) => b.key === state.selectedBusKey);
    if (stillHere) {
      if (state.inspectorOpen) updateInspectorFields(stillHere);
      transitMap.drawFocusVector(stillHere);
    } else {
      closeBusInspector();
    }
  }

  checkProximityAlerts();
}

function announceArrivalsSummary({ isRefresh = false } = {}) {
  if (!state.activeStop || state.horariosOpen) return;
  const visible =
    state.filterLine === 'ALL'
      ? state.arribos
      : state.arribos.filter((a) => a.descripcionLinea === state.filterLine);
  const prefix = isRefresh
    ? 'Actualizado.'
    : `Parada ${state.activeStop.id}, ${state.activeStop.nombre || ''}.`;

  if (visible.length === 0) {
    announce(`${prefix} Sin colectivos reportando arribos en este momento. Podés abrir Horarios 24 horas.`);
    return;
  }
  const first = visible[0];
  const etaTxt =
    first.eta.minutes === 0
      ? 'arribando ahora'
      : `en ${first.eta.minutes === 1 ? '1 minuto' : `${first.eta.minutes} minutos`}`;
  const countTxt = visible.length === 1 ? '1 colectivo' : `${visible.length} colectivos`;
  announce(`${prefix} ${countTxt} en camino. Próximo: línea ${first.descripcionLinea}, ${etaTxt}.`);
}

let arribosBgInFlightStop = '';

async function fetchArribos(showSkeleton = false, { announceSummary = false, isRefresh = false } = {}) {
  if (!state.activeStop) return;
  const stopId = state.activeStop.id;
  const isBgPoll = !showSkeleton && !announceSummary && !isRefresh;
  if (isBgPoll && arribosBgInFlightStop === stopId) return;
  const mySeq = ++fetchSeq;
  if (isBgPoll) arribosBgInFlightStop = stopId;

  if (showSkeleton && !state.horariosOpen) {
    arrivalRowCache.clear();
    el.arribosList.innerHTML = `<div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div><div class="skeleton-row"></div>`;
  }

  try {
    // Pass first known line on this stop as corridor hint in "Todas" mode so the Worker probes
    // 1 upstream + 1 downstream stop in parallel even if 0 buses are currently returned at stopId!
    const catStop = state.catalogo?.stopById?.get(stopId);
    const hintLinea = Number(state.stopLinesList[0]?.codigo) || Number(catStop?.lineas?.[0]) || null;

    // When focused on a single line, /api/arribos-linea runs full 3-zone corridor radar (upstream + downstream + opposite)!
    const res = state.focusedLineCode
      ? await api.arribosLineaCompleto(stopId, state.focusedLineCode)
      : await api.arribos(stopId, '000', { hintLinea });

    if (mySeq !== fetchSeq || !state.activeStop || state.activeStop.id !== stopId) return;

    const wasOffline = state.isOffline;
    state.isOffline = false;
    if (wasOffline) {
      showToast('Conexión recuperada · GPS en línea', 'success', 2400);
    }

    const payload = res.data || {};
    state.dataSource = res.source || 'smartmovepro-soap';
    state.lastSyncAt = new Date();
    state.corridorFleet = Array.isArray(payload.corridorFleet) ? payload.corridorFleet : [];

    if (payload.knownStop && state.activeStop.nombre === `Parada ${state.activeStop.id}`) {
      state.activeStop.nombre = payload.knownStop.nombre;
    }

    if (payload.stopCoords && (!state.activeStop.lat || !state.activeStop.lng)) {
      state.activeStop.lat = payload.stopCoords.lat;
      state.activeStop.lng = payload.stopCoords.lng;
      updateStopHeaderUI();
      transitMap.setActiveStop(state.activeStop);
    } else if (state.activeStop.lat && state.activeStop.lng) {
      transitMap.setActiveStop(state.activeStop);
    }

    const rawArribos = Array.isArray(payload.arribos) ? payload.arribos : [];

    // Keep full stopLinesList when viewing '000' (merged with offline catalogo + live lines)
    if (!state.focusedLineCode) {
      const linesMap = new Map(state.stopLinesList.map((l) => [Number(l.codigo), l.descripcion]));
      for (const a of rawArribos) {
        if (a.codigoLinea && a.descripcionLinea) {
          linesMap.set(Number(a.codigoLinea), a.descripcionLinea);
        }
      }
      state.stopLinesList = Array.from(linesMap.entries()).map(([codigo, descripcion]) => ({ codigo, descripcion }));
    } else if (state.stopLinesList.length === 0 && rawArribos.length > 0) {
      state.stopLinesList = [{ codigo: state.focusedLineCode, descripcion: rawArribos[0].descripcionLinea }];
    }

    const targetLineCodes = state.focusedLineCode
      ? [state.focusedLineCode]
      : Array.from(
          new Set([
            ...state.stopLinesList.map((l) => Number(l.codigo)),
            ...rawArribos.map((a) => Number(a.codigoLinea))
          ].filter(Boolean))
        );

    await Promise.all([
      ensureScheduleAssetsLoaded(targetLineCodes),
      syncFleetMemory(targetLineCodes, { force: showSkeleton || wasOffline, stopId })
    ]);

    if (mySeq !== fetchSeq || !state.activeStop || state.activeStop.id !== stopId) return;

    const stopCoords =
      typeof state.activeStop.lat === 'number' && typeof state.activeStop.lng === 'number'
        ? { lat: state.activeStop.lat, lng: state.activeStop.lng }
        : payload.stopCoords || null;

    const liveBuses = normalizeArrivals(rawArribos, stopId, stopCoords);

    // Also record Corridor Radar sightings so buses spotted along the route already have penultimate GPS speed when entering arrivals
    const nowRecordMs = Date.now();
    for (const cb of state.corridorFleet) {
      const cbCoche = String(cb.identificadorCoche || '').trim();
      const cbLat = parseFloat(cb.latitud);
      const cbLng = parseFloat(cb.longitud);
      if (cbCoche && cb.codigoLinea && !Number.isNaN(cbLat) && !Number.isNaN(cbLng) && cbLat !== 0 && cbLng !== 0) {
        recordUnitGpsFix(
          `${cb.codigoLinea}-c${cbCoche}`,
          cb.codigoLinea,
          cbCoche,
          cbLat,
          cbLng,
          String(cb.ultimaFechaHoraGPS || '').trim(),
          nowRecordMs
        );
      }
    }

    let reconciled = reconcileWithSchedulePrediction(
      liveBuses,
      stopId,
      stopCoords,
      targetLineCodes,
      { isOffline: false }
    );

    // Single-line mode already probed downstream inside the Worker; only run client fallback in multi-line mode
    // or if Worker returned 0 corridor probes!
    const needsFallbackProbe =
      state.simulateMode && !(state.focusedLineCode && (payload.corridorProbeCount || 0) >= 2);
    if (needsFallbackProbe) {
      const probed = await probeDownstreamForImminentGhosts(reconciled, stopId, stopCoords);
      if (mySeq !== fetchSeq || !state.activeStop || state.activeStop.id !== stopId) return;
      if (probed) {
        reconciled = reconcileWithSchedulePrediction(
          liveBuses,
          stopId,
          stopCoords,
          targetLineCodes,
          { isOffline: false, skipReport: true }
        );
      }
    }

    state.arribos = reconciled;

    // En Modo Chofer ignorar por completo el GPS del colectivo antes de reconciliar el simulador
    if (state.driverMode.active) applyDriverOverrideAcrossAllPools({ updateUi: false, moveMap: false });

    // Always learn real speeds & stopped states from fresh GPS fixes; apply smooth non-backjumping motion in EN VIVO
    busSimulator.reconcile(state.arribos, { applyPositions: state.simulateMode, stopId });

    const extLabel = payload.extendedCount > 0 ? ` · +${payload.extendedCount} flota` : '';
    el.lastSyncLabel.textContent = `Act. ${state.lastSyncAt.toLocaleTimeString('es-AR', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    })}${extLabel}`;

    updateSignalPill();
    renderLineFilters();
    if (!state.horariosOpen) renderArribosList();
    else refreshHorariosLiveTags();

    transitMap.updateBuses(state.arribos, {
      filterLine: state.filterLine,
      selectedBusKey: state.selectedBusKey,
      simulateMode: state.simulateMode
    });

    if (state.simulateMode && state.arribos.length > 0) {
      startSimLoop();
    }

    if (showSkeleton && state.arribos.length > 0) {
      const visibleForFit =
        state.filterLine === 'ALL'
          ? state.arribos
          : state.arribos.filter((b) => b.descripcionLinea === state.filterLine);
      transitMap.fitFleet(visibleForFit);
    }

    if (state.selectedBusKey && !state.selectedBusKey.startsWith('city:') && !state.selectedBusKey.startsWith('track:')) {
      const stillHere = state.arribos.find((b) => b.key === state.selectedBusKey);
      if (stillHere) {
        if (state.inspectorOpen) updateInspectorFields(stillHere);
        transitMap.drawFocusVector(stillHere);
        if (state.followSelectedBus && !stillHere.driverModeActive) transitMap.followBus(stillHere);
      } else if (!state.driverMode.active) {
        closeBusInspector();
      }
    }

    checkProximityAlerts();
    if (announceSummary) announceArrivalsSummary({ isRefresh });
  } catch (err) {
    if (mySeq !== fetchSeq || !state.activeStop || state.activeStop.id !== stopId) return;
    const enteringOffline = !state.isOffline;
    state.isOffline = true;
    if (enteringOffline) {
      showToast(
        state.simulateMode
          ? 'Sin conexión · Predicción activa por horarios'
          : 'Sin conexión · Cambiá a EN VIVO para predicción por horarios',
        'info',
        3200
      );
    }
    await renderOfflineOrFallback(showSkeleton, mySeq);
    if (announceSummary) announceArrivalsSummary({ isRefresh });
  } finally {
    if (isBgPoll && arribosBgInFlightStop === stopId) {
      arribosBgInFlightStop = '';
    }
    if (mySeq === fetchSeq) {
      state.countdownSec = REFRESH_INTERVAL_SEC;
    }
  }
}

// ============================================================================
// Horarios Programados 24h + Inspector Interactivo de Rotaciones de Servicio
// Reconstruye vueltas del mismo coche por DP FIFO respetando horarios cortados
// ============================================================================
function toServiceMinuteOfDay(minOfDay) {
  return minOfDay < 180 ? minOfDay + 1440 : minOfDay;
}

function formatMinuteOfDayHHMM(minOfDay) {
  const m = ((minOfDay % 1440) + 1440) % 1440;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

function lookupSlotBlockMeta(slotMetaByHora, hora, minuteOfDay, bandera = '') {
  if (!slotMetaByHora || slotMetaByHora.size === 0) return null;
  const normB = bandera ? normalizeBandera(bandera) : '';
  if (normB) {
    const exactBandKey = `${hora}|${normB}`;
    if (slotMetaByHora.has(exactBandKey)) return slotMetaByHora.get(exactBandKey);
    for (const [k, v] of slotMetaByHora.entries()) {
      if (!k.startsWith(`${hora}|`)) continue;
      const kb = k.slice(hora.length + 1);
      if (kb && (kb.includes(normB) || normB.includes(kb))) return v;
    }
    if (typeof minuteOfDay === 'number') {
      const prev = formatMinuteOfDayHHMM(minuteOfDay - 1);
      const next = formatMinuteOfDayHHMM(minuteOfDay + 1);
      if (slotMetaByHora.has(`${prev}|${normB}`)) return slotMetaByHora.get(`${prev}|${normB}`);
      if (slotMetaByHora.has(`${next}|${normB}`)) return slotMetaByHora.get(`${next}|${normB}`);
    }
  }
  if (slotMetaByHora.has(hora)) return slotMetaByHora.get(hora);
  if (typeof minuteOfDay === 'number') {
    const prev = formatMinuteOfDayHHMM(minuteOfDay - 1);
    if (slotMetaByHora.has(prev)) return slotMetaByHora.get(prev);
    const next = formatMinuteOfDayHHMM(minuteOfDay + 1);
    if (slotMetaByHora.has(next)) return slotMetaByHora.get(next);
  }
  return null;
}

function computeHorariosLiveMatch(ctx) {
  const effToday = resolveEffectiveLineHorarios(ctx.codLinea, getArgentinaDayKey());
  const todayTipo = effToday.tipoDia || getArgentinaTodayTipo();
  const isTodayScheme = ctx.tipoDia === todayTipo;
  const nowArt = getArgentinaNow();
  const nowRawMin = nowArt.getUTCHours() * 60 + nowArt.getUTCMinutes();
  const nowSvcMin = toServiceMinuteOfDay(nowRawMin);

  let slotToBus = new Map();
  if (isTodayScheme && ctx.horarios.length > 0) {
    const lineBuses = state.arribos.filter((b) => Number(b.codigoLinea) === ctx.codLinea);
    slotToBus = matchBusesWithHorarios(lineBuses, ctx.horarios);
  }

  let nextHora = '';
  if (isTodayScheme && ctx.horarios.length > 0) {
    let bestSvc = Infinity;
    for (const h of ctx.horarios) {
      const sm = toServiceMinuteOfDay(h.minuteOfDay);
      if (sm >= nowSvcMin && sm < bestSvc) {
        bestSvc = sm;
        nextHora = h.hora;
      }
    }
  }

  return { isTodayScheme, nowSvcMin, nextHora, slotToBus };
}

function formatFleetSummaryShort(fleetSummary) {
  if (!fleetSummary || !fleetSummary.totalServices) return '';
  const n = fleetSummary.totalServices;
  const sWord = n === 1 ? 'servicio' : 'servicios';
  if (fleetSummary.cortadosCount > 0) {
    return `${n} ${sWord} (${fleetSummary.corridosCount} corridos · ${fleetSummary.cortadosCount} cortados)`;
  }
  return `${n} ${sWord} ${n === 1 ? 'continuo' : 'continuos'}`;
}

function renderRotationBannerContent(ctx, liveInfo, { speakSelection = false } = {}) {
  const banner = document.getElementById('horarios-rotation-banner');
  if (!banner) return;

  const model = ctx?.model;
  if (!model || !model.blocks?.length) {
    banner.classList.add('hidden');
    return;
  }
  banner.classList.remove('hidden');

  const selBlockId = state.horariosSelectedBlockId;
  const selHora = state.horariosSelectedHora;
  const blockSlots = selBlockId ? ctx.blockData?.blockSlotsById?.get(selBlockId) : null;
  const blockInfo = selBlockId ? model.blockInfoById?.get(selBlockId) : null;

  if (!selBlockId || !blockSlots || !blockInfo) {
    const fs = model.fleetSummary;
    const regimeTag = model.isInterprovincial
      ? '<span class="rotation-tag is-continuo">Interprovincial · continuo</span>'
      : fs && fs.cortadosCount > 0 && fs.middayValleyCount < fs.totalServices
        ? `<span class="rotation-tag is-cortado">Valle: ${fs.middayValleyCount} en línea</span>`
        : '<span class="rotation-tag is-continuo">Turno corrido</span>';
    banner.innerHTML = `
      <div class="rotation-banner-head">
        <span class="rotation-hint">Tocá un horario para ver vueltas y turnos del mismo servicio.</span>
        ${regimeTag}
      </div>
    `;
    return;
  }

  const tagCls = blockInfo.isCortado
    ? 'is-cortado'
    : blockInfo.isRelevoEnLinea
      ? 'is-relevo'
      : 'is-continuo';
  const tagText = blockInfo.isCortado
    ? 'Horario cortado'
    : blockInfo.isRelevoEnLinea
      ? 'Relevo en línea'
      : 'Turno corrido';
  const turnoLabel =
    blockInfo.serviceTurnosCount > 1
      ? `Servicio ${blockInfo.serviceNumber} · Turno ${blockInfo.turnoIndex}/${blockInfo.serviceTurnosCount}`
      : `Servicio ${blockInfo.serviceNumber}`;

  const chainHtml = blockSlots
    .map((s, idx) => {
      const delta =
        idx > 0 && typeof s.deltaPrevMin === 'number'
          ? `<span class="rotation-lap-delta" aria-hidden="true">+${s.deltaPrevMin}m →</span>`
          : '';
      const isCur = s.hora === selHora;
      return `${delta}<span class="rotation-lap-chip ${isCur ? 'is-current' : ''}">${escapeHtml(s.hora)}</span>`;
    })
    .join('');

  // Full service schedule (1-turno AND multi-turno!) + start / relevo / corte / end cabeceras
  let continuityHtml = '';
  let continuitySpoken = '';
  const allTurnos =
    Array.isArray(blockInfo.serviceTurnos) && blockInfo.serviceTurnos.length > 0
      ? blockInfo.serviceTurnos
      : [
          {
            blockId: blockInfo.blockId,
            turnoIndex: blockInfo.turnoIndex || 1,
            startSec: blockInfo.startSec,
            endSec: blockInfo.endSec,
            shiftLaps: blockInfo.shiftLaps,
            isCortado: blockInfo.isCortado,
            resumesFromCortado: Boolean(blockInfo.resumesFromCortado),
            isRelevoEnLinea: blockInfo.isRelevoEnLinea,
            relevoFromPrev: blockInfo.relevoFromPrev,
            relevoToNext: blockInfo.relevoToNext,
            startPlace: blockInfo.startPlace || '',
            endPlace: blockInfo.endPlace || '',
            relevoPlace: blockInfo.relevoPlace || '',
            prevRelevoPlace: blockInfo.prevRelevoPlace || ''
          }
        ];

  const turnosLineHtml = buildServiceTurnosLineHtml(blockInfo.serviceNumber, allTurnos, blockInfo.blockId);
  const milestonesHtml = buildServiceMilestonesHtml(allTurnos, blockInfo.blockId);
  const milestonesSpoken = buildServiceMilestonesSpoken(allTurnos);

  if (turnosLineHtml || milestonesHtml) {
    continuityHtml = `
      <div class="rotation-continuity">
        ${turnosLineHtml ? `<div class="rotation-turnos-line">${turnosLineHtml}</div>` : ''}
        ${milestonesHtml}
      </div>
    `;
  }

  if (allTurnos.length > 1) {
    const otherTurnos = allTurnos.filter((tr) => tr.blockId !== blockInfo.blockId);
    const otherSpoken = otherTurnos
      .map((tr) => {
        const lapsSpoken = tr.shiftLaps ? ` de ${formatShiftLapsSpoken(tr.shiftLaps)}` : '';
        const relPhrase =
          tr.turnoIndex === blockInfo.turnoIndex + 1 && blockInfo.relevoToNext
            ? 'continúa por relevo en línea'
            : tr.turnoIndex > blockInfo.turnoIndex
              ? blockInfo.isCortado
                ? 'retoma'
                : 'continúa'
              : 'salió antes';
        return `Mismo Servicio ${blockInfo.serviceNumber} ${relPhrase} en turno ${tr.turnoIndex}${lapsSpoken}, de ${formatSecHHMM(
          tr.startSec
        )} a ${formatSecHHMM(tr.endSec)}.`;
      })
      .join(' ');
    continuitySpoken = ` Turno actual de ${formatSecHHMM(blockInfo.startSec)} a ${formatSecHHMM(blockInfo.endSec)}. ${otherSpoken}${
      milestonesSpoken ? ` Recorrido del servicio: ${milestonesSpoken}.` : ''
    }`;
  } else {
    continuitySpoken = ` Horario del Servicio ${blockInfo.serviceNumber}: de ${formatSecHHMM(
      blockInfo.startSec
    )} a ${formatSecHHMM(blockInfo.endSec)}${milestonesSpoken ? `, ${milestonesSpoken}` : ''}.`;
  }

  // Identify live bus currently serving this block TODAY (never across different days!)
  let liveBlockBus = null;
  if (liveInfo.isTodayScheme) {
    for (const s of blockSlots) {
      const matched = liveInfo.slotToBus.get(s.hora);
      if (matched?.identificadorCoche) {
        liveBlockBus = matched;
        break;
      }
    }
    if (!liveBlockBus) {
      liveBlockBus = state.arribos.find(
        (b) =>
          Number(b.codigoLinea) === ctx.codLinea &&
          b.scheduledTrip?.blockId === selBlockId &&
          b.identificadorCoche
      );
    }
  }

  const shiftLapsVisual = blockInfo.shiftLaps
    ? formatShiftLaps(blockInfo.shiftLaps)
    : `${blockSlots.length} ${blockSlots.length === 1 ? 'vuelta' : 'vueltas'}`;
  const shiftLapsSpoken = blockInfo.shiftLaps
    ? formatShiftLapsSpoken(blockInfo.shiftLaps)
    : `${blockSlots.length} ${blockSlots.length === 1 ? 'vuelta' : 'vueltas'}`;
  const stopPassesNote =
    blockInfo.shiftLaps && Math.abs(blockSlots.length - blockInfo.shiftLaps) > 0.01
      ? ` · ${blockSlots.length} ${blockSlots.length === 1 ? 'paso' : 'pasos'} por esta parada`
      : '';

  const liveNote = liveBlockBus
    ? `Turno de ${escapeHtml(shiftLapsVisual)} · Hoy en servicio: <strong>Coche #${escapeHtml(liveBlockBus.identificadorCoche)}</strong>${
        liveBlockBus.choferNombre ? ` · ${escapeHtml(liveBlockBus.choferNombre)}` : ''
      } (asignación diaria)`
    : `Turno de ${escapeHtml(shiftLapsVisual)}${stopPassesNote} · Coche y chofer rotan cada día.`;

  banner.innerHTML = `
    <div class="rotation-banner-head">
      <div class="rotation-banner-title">
        <span>${escapeHtml(turnoLabel)}</span>
        <span class="rotation-tag ${tagCls}">${tagText}</span>
      </div>
      <button type="button" class="mini-close-btn" data-clear-rotation aria-label="Limpiar selección de servicio">✕</button>
    </div>
    <div class="rotation-laps-chain">${chainHtml}</div>
    ${continuityHtml}
    <div class="rotation-hint">${liveNote}</div>
  `;

  if (speakSelection) {
    const spokenChain = blockSlots
      .map((s, idx) => (idx > 0 && typeof s.deltaPrevMin === 'number' ? `${s.hora} a los ${s.deltaPrevMin} minutos` : s.hora))
      .join(', ');
    const spokenLive = liveBlockBus
      ? ` Hoy en servicio: coche ${liveBlockBus.identificadorCoche}.`
      : ' Coche y chofer rotan cada día.';
    announce(
      `${turnoLabel}, ${tagText}, turno de ${shiftLapsSpoken}. ${blockSlots.length} ${
        blockSlots.length === 1 ? 'paso' : 'pasos'
      } por esta parada: ${spokenChain}.${continuitySpoken}${spokenLive}`
    );
  }
}

function buildHoraPillAriaLabel(hora, slotMeta, matchedBus, isNext) {
  const parts = [hora];
  if (isNext && !matchedBus) parts.push('próximo paso');
  if (matchedBus?.identificadorCoche) {
    parts.push(`coche ${matchedBus.identificadorCoche} en servicio hoy`);
  }
  if (slotMeta?.blockInfo?.serviceNumber) {
    const bi = slotMeta.blockInfo;
    const turnoPart = bi.serviceTurnosCount > 1 ? `, turno ${bi.turnoIndex} de ${bi.serviceTurnosCount}` : '';
    const spanPart = `, horario ${formatSecHHMM(bi.startSec)} a ${formatSecHHMM(bi.endSec)}`;
    const kindPart = bi.isCortado ? ', horario cortado' : bi.isRelevoEnLinea ? ', relevo en línea' : '';
    const places = describeTurnoPlaces(bi, bi.serviceTurnosCount || 1);
    const placePart = places.spoken ? `, ${places.spoken}` : '';
    const tripLap = slotMeta.trip?.lapNumber;
    const lapPart = tripLap
      ? `, vuelta ${formatLapSpoken(tripLap)}${
          bi.shiftLaps ? ` de ${formatShiftLapsSpoken(bi.shiftLaps)} del turno` : ' del turno'
        }`
      : `, vuelta ${slotMeta.lapAtStop} de ${slotMeta.totalLapsAtStop}`;
    parts.push(`Servicio ${bi.serviceNumber}${turnoPart}${spanPart}${lapPart}${kindPart}${placePart}`);
  }
  return parts.join(', ');
}

function updateHorariosRotationHighlights({ speakSelection = false } = {}) {
  const ctx = state.horariosViewCtx;
  if (!ctx || !state.horariosOpen) return;
  const selBlockId = state.horariosSelectedBlockId;
  const selHora = state.horariosSelectedHora;
  const selInfo = selBlockId ? ctx.model?.blockInfoById?.get(selBlockId) : null;
  const selSrvStr = selInfo?.serviceNumber ? String(selInfo.serviceNumber) : '';
  const liveInfo = computeHorariosLiveMatch(ctx);

  el.horariosPanel.querySelectorAll('.hora-pill[data-hora]').forEach((pill) => {
    const bId = pill.dataset.blockId || '';
    const srv = pill.dataset.srv || '';
    const hora = pill.dataset.hora || '';
    const inBlock = Boolean(selBlockId && bId && bId === selBlockId);
    const inSiblingTurno = Boolean(!inBlock && selSrvStr && srv === selSrvStr);
    const isSel = inBlock && hora === selHora;
    pill.classList.toggle('is-block-active', inBlock);
    pill.classList.toggle('is-service-sibling', inSiblingTurno);
    pill.classList.toggle('is-block-selected', isSel);
    pill.setAttribute('aria-pressed', String(isSel));
  });

  renderRotationBannerContent(ctx, liveInfo, { speakSelection });
}

function refreshHorariosLiveTags() {
  const ctx = state.horariosViewCtx;
  if (!ctx || !state.horariosOpen) return;
  if (!state.activeStop || ctx.stopId !== state.activeStop.id) return;

  const liveInfo = computeHorariosLiveMatch(ctx);
  const { isTodayScheme, nowSvcMin, nextHora, slotToBus } = liveInfo;

  el.horariosPanel.querySelectorAll('.hora-pill[data-hora]').forEach((pill) => {
    const hora = pill.dataset.hora || '';
    const minOfDay = Number(pill.dataset.min || 0);
    const srvNum = pill.dataset.srv || '';
    const matchedBus = slotToBus.get(hora);
    const svcMin = toServiceMinuteOfDay(minOfDay);
    const isNext = !matchedBus && isTodayScheme && hora === nextHora;

    pill.classList.toggle('has-bus', Boolean(matchedBus));
    pill.classList.toggle('is-next', isNext);
    pill.classList.toggle('is-past', !matchedBus && isTodayScheme && hora !== nextHora && svcMin < nowSvcMin);

    const slotMeta = lookupSlotBlockMeta(ctx.blockData?.slotMetaByHora, hora, minOfDay, pill.dataset.bandera || '');
    pill.setAttribute('aria-label', buildHoraPillAriaLabel(hora, slotMeta, matchedBus, isNext));

    const sub = pill.querySelector('[data-hora-sub]');
    if (sub) {
      if (matchedBus?.identificadorCoche) {
        sub.className = 'hora-bus-tag';
        sub.textContent = `#${matchedBus.identificadorCoche}`;
      } else if (srvNum) {
        sub.className = 'hora-srv-tag';
        sub.textContent = `S${srvNum}`;
      } else {
        sub.className = 'hora-srv-tag';
        sub.textContent = '';
      }
    }
  });

  renderRotationBannerContent(ctx, liveInfo);
}

async function toggleHorariosView() {
  if (!state.activeStop) return;
  state.horariosOpen = !state.horariosOpen;
  el.btnToggleHorarios.classList.toggle('active', state.horariosOpen);
  el.btnToggleHorarios.setAttribute('aria-pressed', String(state.horariosOpen));
  el.horariosPanel.classList.toggle('hidden', !state.horariosOpen);
  el.arribosList.classList.toggle('hidden', state.horariosOpen);
  el.lineFilterStrip.classList.toggle('hidden', state.horariosOpen);
  syncMobileLayoutMode();

  if (!state.horariosOpen) {
    renderArribosList();
    announce('Volviendo al tablero de arribos en vivo.');
    return;
  }

  if (state.stopLinesList.length === 0) {
    try {
      const bRes = await api.banderas(state.activeStop.id);
      const names = Array.from(new Set((bRes.data || []).map((b) => String(b.DescripcionLinea || '').trim())));
      state.stopLinesList = names
        .map((desc) => state.lineas.find((l) => l.descripcion === desc))
        .filter(Boolean)
        .map((l) => ({ codigo: l.codigo, descripcion: l.descripcion }));
    } catch {
      // ignore
    }
  }

  if (state.stopLinesList.length === 0) {
    el.horariosPanel.innerHTML = `
      <div class="empty-state">
        <h3>Sin líneas detectadas</h3>
        <p>Elegí una parada o línea primero para ver sus horarios programados.</p>
      </div>
    `;
    return;
  }

  if (state.focusedLineCode) {
    state.horariosLineCode = state.focusedLineCode;
  } else if (!state.horariosLineCode) {
    state.horariosLineCode = state.stopLinesList[0].codigo;
  }
  await ensureScheduleAssetsLoaded([state.horariosLineCode]);
  const effToday = resolveEffectiveLineHorarios(state.horariosLineCode, getArgentinaDayKey());
  if (effToday.tipoDia === 'habil' || effToday.tipoDia === 'vacaciones' || effToday.tipoDia === 'sabado' || effToday.tipoDia === 'domingo') {
    state.horariosTipoDia = effToday.tipoDia;
  }
  await loadAndRenderHorarios(state.horariosLineCode, state.horariosTipoDia, { autoLive: true });
}

async function loadAndRenderHorarios(codLinea, tipoDia = state.horariosTipoDia, { autoLive = false } = {}) {
  state.horariosLineCode = Number(codLinea);
  state.horariosTipoDia = tipoDia;
  state.horariosSelectedBlockId = null;
  state.horariosSelectedHora = null;
  state.horariosViewCtx = null;

  const stopId = state.activeStop.id;
  const lineObj = state.stopLinesList.find((l) => l.codigo === state.horariosLineCode) || {
    codigo: state.horariosLineCode,
    descripcion: String(state.horariosLineCode)
  };

  const tabsHtml = state.stopLinesList
    .map((l) => {
      const color = getLineColor(l.descripcion);
      const active = l.codigo === state.horariosLineCode;
      return `<button type="button" class="filter-chip ${active ? 'active' : ''}" data-hor-line="${l.codigo}" aria-pressed="${active}" aria-label="Horarios de línea ${escapeHtml(l.descripcion)}" style="--chip-color:${color}">${escapeHtml(
        l.descripcion
      )}</button>`;
    })
    .join('');

  const dayTabs = [
    { key: 'habil', label: 'Lun–Vie', spoken: 'Lunes a viernes' },
    { key: 'vacaciones', label: 'Vacaciones', spoken: 'Vacaciones' },
    { key: 'sabado', label: 'Sábado', spoken: 'Sábado' },
    { key: 'domingo', label: 'Domingo', spoken: 'Domingo' }
  ];
  const dayTabsHtml = `
    <div class="day-type-tabs" role="tablist" aria-label="Tipo de día">
      ${dayTabs
        .map(
          (d) => {
            const active = state.horariosTipoDia === d.key;
            return `<button type="button" role="tab" aria-selected="${active}" aria-label="${d.spoken}" class="day-tab-btn ${active ? 'active' : ''}" data-hor-day="${d.key}">${d.label}</button>`;
          }
        )
        .join('')}
    </div>
  `;

  el.horariosPanel.innerHTML = `
    <div class="horarios-head">
      <h3>Horarios programados</h3>
      <button type="button" id="btn-close-horarios" class="seg-btn seg-btn-xs" aria-label="Volver a arribos en vivo">← Arribos</button>
    </div>
    <div class="horarios-line-tabs" role="group" aria-label="Seleccionar línea">${tabsHtml}</div>
    ${dayTabsHtml}
    <div class="skeleton-card"></div>
    <div class="skeleton-card"></div>
  `;
  bindHorariosControls();

  try {
    await ensureScheduleAssetsLoaded([state.horariosLineCode]);
    const effLive = autoLive ? resolveEffectiveLineHorarios(state.horariosLineCode, getArgentinaDayKey()) : null;
    const activeHorFile = effLive?.horariosFile || state.horariosArchiveCache.get(state.horariosLineCode) || null;
    const activeTipoDia = effLive?.tipoDia || state.horariosTipoDia;
    const res = await api.horarios(stopId, state.horariosLineCode, state.horariosTipoDia, {
      resolvedFile: effLive?.isLiveOverride ? activeHorFile : null,
      resolvedTipoOverride: effLive?.isLiveOverride ? activeTipoDia : null
    });
    if (!state.activeStop || state.activeStop.id !== stopId || !state.horariosOpen) return;

    const data = res.data || {};
    const rawHorarios = Array.isArray(data.horarios) ? data.horarios : [];

    // Reconstruct vehicle rotation blocks for this line & day type (FIFO DP + horarios cortados)
    const branches = state.routeBranchesCache.get(state.horariosLineCode) || [];
    const horFile = activeHorFile;
    const stopCoords =
      typeof state.activeStop.lat === 'number' && typeof state.activeStop.lng === 'number'
        ? { lat: state.activeStop.lat, lng: state.activeStop.lng }
        : null;
    const model =
      branches.length && horFile
        ? buildLineScheduleModel(state.horariosLineCode, branches, horFile, activeTipoDia)
        : null;
    const blockData = model && stopCoords ? buildStopTimetableBlocks(model, stopId, stopCoords) : null;

    // Si esta parada es cabecera / punta de línea de llegada de alguna bandera, anexar los horarios exactos de LLEGADA (tr.endSec)
    const upperStopId = String(stopId || '').trim().toUpperCase();
    const arrivalBranches = new Set();
    for (const br of branches) {
      const ord = br?.orderedStops || [];
      const lastSt = ord.length > 0 ? ord[ord.length - 1] : null;
      const lastId = String(lastSt?.id || '').trim().toUpperCase();
      if (lastId && lastId === upperStopId) {
        arrivalBranches.add(br);
        continue;
      }
      if (stopCoords && br?.pts?.length > 0) {
        const lastPt = br.pts[br.pts.length - 1];
        if (lastPt && distanceMeters(stopCoords.lat, stopCoords.lng, lastPt[0], lastPt[1]) <= 180) {
          arrivalBranches.add(br);
        }
      }
    }

    const cabeceraArrivals = [];
    if (model?.blocks?.length && arrivalBranches.size > 0) {
      const seenArr = new Set();
      for (const blk of model.blocks) {
        for (const tr of blk.trips || []) {
          if (!tr || !Number.isFinite(tr.endSec)) continue;
          const matchesBr =
            arrivalBranches.has(tr.branch) ||
            Array.from(arrivalBranches).some(
              (ab) => normalizeBandera(ab.bandera || '') && normalizeBandera(ab.bandera || '') === normalizeBandera(tr.bandera || '')
            );
          if (!matchesBr) continue;
          const normEndSec = ((Math.round(tr.endSec) % 86400) + 86400) % 86400;
          const minuteOfDay = Math.floor(normEndSec / 60);
          const hora = formatSecHHMM(tr.endSec);
          const horaPaso = formatScheduledSec(tr.endSec, 'ss');
          const normBand = normalizeBandera(tr.bandera || tr.branch?.bandera || '');
          const dedupeKey = `${blk.blockId}|${normBand}|${Math.round(normEndSec / 60)}`;
          if (seenArr.has(dedupeKey)) continue;
          // Evitar duplicar si ya figura exactamente ese mismo paso + misma bandera en rawHorarios
          const dupInRaw = rawHorarios.some(
            (rh) =>
              Math.abs((Number(rh.minuteOfDay) || 0) - minuteOfDay) <= 1 &&
              normalizeBandera(rh.bandera || '') === normBand
          );
          if (dupInRaw) continue;
          seenArr.add(dedupeKey);
          cabeceraArrivals.push({
            hora,
            horaPaso,
            minuteOfDay,
            bandera: tr.bandera || tr.branch?.bandera || '',
            isCabeceraArrival: true,
            blockId: blk.blockId,
            serviceNumber: blk.serviceNumber || null
          });
        }
      }
    }

    const hasCabeceraArrivals = cabeceraArrivals.length > 0;
    const hasRegularDepartures = rawHorarios.length > 0;
    const horarios = [...rawHorarios, ...cabeceraArrivals].sort((a, b) => {
      const diff = toServiceMinuteOfDay(a.minuteOfDay) - toServiceMinuteOfDay(b.minuteOfDay);
      if (diff !== 0) return diff;
      if (Boolean(a.isCabeceraArrival) !== Boolean(b.isCabeceraArrival)) {
        return a.isCabeceraArrival ? -1 : 1;
      }
      return String(a.horaPaso || a.hora).localeCompare(String(b.horaPaso || b.hora));
    });

    const ctx = {
      stopId,
      codLinea: state.horariosLineCode,
      tipoDia: activeTipoDia,
      horarios,
      model,
      blockData
    };
    state.horariosViewCtx = ctx;

    const liveInfo = computeHorariosLiveMatch(ctx);
    const { isTodayScheme, nowSvcMin, nextHora, slotToBus } = liveInfo;

    if (isTodayScheme && horarios.length > 0) {
      state.horariosByLineCache.set(`${stopId}:${state.horariosLineCode}:${state.horariosTipoDia}`, horarios);
    }

    const groups = [
      { title: 'Mañana (03:00 – 11:59)', items: horarios.filter((h) => h.minuteOfDay >= 180 && h.minuteOfDay < 720) },
      { title: 'Tarde (12:00 – 19:59)', items: horarios.filter((h) => h.minuteOfDay >= 720 && h.minuteOfDay < 1200) },
      { title: 'Noche y Madrugada (20:00 – 02:59)', items: horarios.filter((h) => h.minuteOfDay >= 1200 || h.minuteOfDay < 180) }
    ].filter((g) => g.items.length > 0);

    const freqText = hasCabeceraArrivals && hasRegularDepartures
      ? `${rawHorarios.length} sal. · ${cabeceraArrivals.length} lleg.`
      : data.frecuenciaMin
        ? `Cada ~${data.frecuenciaMin} min`
        : `${horarios.length} pasos`;
    const fleetShort = formatFleetSummaryShort(model?.fleetSummary);
    const statusTag = res.archived
      ? 'Grilla completa'
      : res.cached
        ? 'Caché 24h local'
        : data.partial
          ? 'Restante de hoy (sin mezclar días)'
          : `Día completo (${data.fechaConsultada || '24h'})`;

    let bodyHtml;
    if ((!data.available && horarios.length === 0) || horarios.length === 0) {
      bodyHtml = `
        <div class="empty-state">
          <h3>Programación aún no publicada</h3>
          <p>${escapeHtml(
            data.mensaje ||
              `No hay salidas disponibles para ${lineObj.descripcion} en este tipo de día todavía.`
          )}</p>
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="horarios-meta-bar">
          <span><strong>Línea ${escapeHtml(lineObj.descripcion)}</strong>${fleetShort ? ` · ${escapeHtml(fleetShort)}` : ''} · ${escapeHtml(freqText)}</span>
          <span class="mono-meta">${escapeHtml(statusTag)}</span>
        </div>
        <div id="horarios-rotation-banner" class="rotation-banner hidden"></div>
        ${groups
          .map(
            (g) => `
            <div class="horarios-group">
              <span class="micro-heading">${escapeHtml(g.title)}</span>
              <div class="horarios-grid">
                ${g.items
                  .map((h) => {
                    const matchedBus = h.isCabeceraArrival ? null : slotToBus.get(h.hora);
                    const slotMeta = h.isCabeceraArrival
                      ? { blockId: h.blockId, blockInfo: model?.blockInfoById?.get(h.blockId) || null }
                      : lookupSlotBlockMeta(blockData?.slotMetaByHora, h.hora, h.minuteOfDay, h.bandera || '');
                    const bId = h.blockId || slotMeta?.blockId || '';
                    const srvNum = h.serviceNumber || slotMeta?.blockInfo?.serviceNumber || '';
                    const svcMin = toServiceMinuteOfDay(h.minuteOfDay);
                    const isNext = !matchedBus && !h.isCabeceraArrival && isTodayScheme && h.hora === nextHora;

                    const clsParts = [];
                    if (h.isCabeceraArrival) clsParts.push('is-cabecera-arrival');
                    if (matchedBus) clsParts.push('has-bus');
                    else if (isNext) clsParts.push('is-next');
                    else if (isTodayScheme && svcMin < nowSvcMin) clsParts.push('is-past');
                    const cls = clsParts.join(' ');

                    const cabTagHtml = h.isCabeceraArrival
                      ? `<span class="hora-cab-tag" aria-hidden="true">Lleg.</span>`
                      : hasCabeceraArrivals && hasRegularDepartures
                        ? `<span class="hora-cab-tag is-dep" aria-hidden="true">Sal.</span>`
                        : '';

                    const subHtml = matchedBus?.identificadorCoche
                      ? `<span class="hora-bus-tag" data-hora-sub aria-hidden="true">#${escapeHtml(matchedBus.identificadorCoche)}</span>`
                      : srvNum
                        ? `<span class="hora-srv-tag" data-hora-sub aria-hidden="true">S${srvNum}</span>`
                        : `<span class="hora-srv-tag" data-hora-sub aria-hidden="true"></span>`;

                    const dispHora = formatScheduledRaw(h.horaPaso || h.hora);
                    const baseAria = buildHoraPillAriaLabel(dispHora, slotMeta, matchedBus, isNext);
                    const ariaLabel = h.isCabeceraArrival ? `Llegada a cabecera ${baseAria}` : baseAria;
                    return `<button type="button" class="hora-pill ${cls}" data-hora="${escapeHtml(h.hora)}" data-min="${h.minuteOfDay}" data-bandera="${escapeHtml(h.bandera || '')}" data-block-id="${escapeHtml(bId)}" data-srv="${srvNum}" aria-pressed="false" aria-label="${escapeHtml(ariaLabel)}" title="${escapeHtml(ariaLabel)}">${cabTagHtml}<span aria-hidden="true">${escapeHtml(
                      dispHora
                    )}</span>${subHtml}</button>`;
                  })
                  .join('')}
              </div>
            </div>
          `
          )
          .join('')}
      `;
    }

    el.horariosPanel.innerHTML = `
      <div class="horarios-head">
        <h3>Horarios programados</h3>
        <button type="button" id="btn-close-horarios" class="seg-btn seg-btn-xs" aria-label="Volver a arribos en vivo">← Arribos</button>
      </div>
      <div class="horarios-line-tabs" role="group" aria-label="Seleccionar línea">${tabsHtml}</div>
      ${dayTabsHtml}
      ${bodyHtml}
    `;
    renderRotationBannerContent(ctx, liveInfo);
    bindHorariosControls();

    const daySpoken = dayTabs.find((d) => d.key === state.horariosTipoDia)?.spoken || state.horariosTipoDia;
    if (!data.available || horarios.length === 0) {
      announce(`Línea ${lineObj.descripcion}, ${daySpoken}. Programación aún no publicada.`);
    } else {
      const nextHint = nextHora ? ` Próximo paso programado: ${nextHora}.` : '';
      announce(`Horarios de línea ${lineObj.descripcion}, ${daySpoken}. ${horarios.length} pasos programados.${nextHint}`);
    }
  } catch (err) {
    el.horariosPanel.innerHTML = `
      <div class="horarios-head">
        <h3>Horarios programados</h3>
        <button type="button" id="btn-close-horarios" class="seg-btn seg-btn-xs" aria-label="Volver a arribos en vivo">← Arribos</button>
      </div>
      <div class="horarios-line-tabs" role="group" aria-label="Seleccionar línea">${tabsHtml}</div>
      ${dayTabsHtml}
      <div class="empty-state"><h3>Error al cargar horarios</h3><p>${escapeHtml(err.message)}</p></div>
    `;
    bindHorariosControls();
  }
}

function bindHorariosControls() {
  document.getElementById('btn-close-horarios')?.addEventListener('click', () => {
    if (state.horariosOpen) toggleHorariosView();
  });
  el.horariosPanel.querySelectorAll('[data-hor-line]').forEach((btn) => {
    btn.addEventListener('click', () => loadAndRenderHorarios(Number(btn.dataset.horLine), state.horariosTipoDia));
  });
  el.horariosPanel.querySelectorAll('[data-hor-day]').forEach((btn) => {
    btn.addEventListener('click', () => loadAndRenderHorarios(state.horariosLineCode, btn.dataset.horDay));
  });
}

function handleHorariosPanelClick(e) {
  if (e.target.closest('[data-clear-rotation]')) {
    state.horariosSelectedBlockId = null;
    state.horariosSelectedHora = null;
    updateHorariosRotationHighlights();
    announce('Selección de servicio limpiada.');
    return;
  }

  const pill = e.target.closest('.hora-pill[data-hora]');
  if (!pill || !el.horariosPanel.contains(pill)) return;
  const bId = pill.dataset.blockId || '';
  const hora = pill.dataset.hora || '';
  if (!bId) {
    showToast('Sin datos de rotación disponibles para este horario', 'info', 1800);
    return;
  }

  if (state.horariosSelectedBlockId === bId && state.horariosSelectedHora === hora) {
    state.horariosSelectedBlockId = null;
    state.horariosSelectedHora = null;
    haptic('light');
    updateHorariosRotationHighlights();
    announce('Selección de servicio limpiada.');
  } else {
    state.horariosSelectedBlockId = bId;
    state.horariosSelectedHora = hora;
    haptic('light');
    updateHorariosRotationHighlights({ speakSelection: true });
  }
}

// ============================================================================
// Route Polylines Overlay
// ============================================================================
async function loadRouteForLine(codLinea, lineName, { clearExisting = true, fit = true } = {}) {
  if (clearExisting) transitMap.clearRoutes();
  showToast(`Cargando recorrido de línea ${lineName}...`, 'info', 2000);
  try {
    const res = await api.recorridos(codLinea);
    const list = Array.isArray(res.data) ? res.data : [];
    state.routeBranchesCache.set(Number(codLinea), parseRouteBranches(list));
    if (list.length === 0) {
      showToast(`Sin traza disponible para ${lineName}`, 'warn');
      return;
    }
    transitMap.drawRouteCollection(list, lineName, { showStops: true, fit });
    state.routesVisible = true;
    el.btnShowRoutes.classList.add('active');
    el.btnShowRoutes.setAttribute('aria-pressed', 'true');
    showToast(`Recorrido ${lineName} dibujado (${list.length} ramales)`, 'success');
  } catch (err) {
    showToast(err.message || `No se pudo cargar el recorrido de ${lineName}`, 'warn');
  }
}

async function toggleActiveStopRoutes() {
  if (state.routesVisible) {
    transitMap.clearRoutes();
    state.routesVisible = false;
    el.btnShowRoutes.classList.remove('active');
    el.btnShowRoutes.setAttribute('aria-pressed', 'false');
    announce('Recorridos ocultados del mapa.');
    return;
  }

  const unique = [];
  if (state.focusedLineCode) {
    const focused =
      state.stopLinesList.find((l) => Number(l.codigo) === state.focusedLineCode) ||
      state.lineas.find((l) => Number(l.codigo) === state.focusedLineCode);
    unique.push({
      codigoLinea: state.focusedLineCode,
      lineName: focused?.descripcion || state.filterLine || String(state.focusedLineCode)
    });
  } else {
    for (const a of state.arribos) {
      if (!unique.some((u) => u.codigoLinea === a.codigoLinea)) {
        unique.push({ codigoLinea: a.codigoLinea, lineName: a.descripcionLinea });
      }
      if (unique.length >= 3) break;
    }
    if (unique.length === 0) {
      for (const l of state.stopLinesList) {
        unique.push({ codigoLinea: l.codigo, lineName: l.descripcion });
        if (unique.length >= 3) break;
      }
    }
  }

  if (unique.length === 0) {
    showToast('Seleccioná una línea en la pestaña Líneas para trazar su recorrido', 'info');
    return;
  }

  transitMap.clearRoutes();
  for (let i = 0; i < unique.length; i++) {
    await loadRouteForLine(unique[i].codigoLinea, unique[i].lineName, {
      clearExisting: false,
      fit: i === 0
    });
  }
}

// ============================================================================
// TAB 2: Líneas -> Calles -> Intersecciones -> Paradas | Flota y Choferes
// ============================================================================
function formatRosterClockArt(tsMs) {
  if (!tsMs || !Number.isFinite(Number(tsMs))) return '';
  const d = new Date(Number(tsMs) - 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function formatRosterClockArtWithSec(tsMs) {
  if (!tsMs || !Number.isFinite(Number(tsMs))) return '';
  const d = new Date(Number(tsMs) - 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

function formatRosterSeenInfo(tsMs, lastDayKey, todayDayKey) {
  const clock = formatRosterClockArt(tsMs);
  if (lastDayKey && todayDayKey && lastDayKey === todayDayKey) {
    return {
      isToday: true,
      badge: 'Hoy',
      whenShort: clock ? `Hoy ${clock}` : 'Hoy',
      whenSpoken: clock ? `hoy a las ${clock}` : 'hoy'
    };
  }
  const d = tsMs ? new Date(Number(tsMs) - 3 * 3600 * 1000) : null;
  const pad = (n) => String(n).padStart(2, '0');
  const dateStr = d ? `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}` : lastDayKey || '';

  let daysAgo = null;
  if (lastDayKey && todayDayKey) {
    const t1 = Date.parse(`${todayDayKey}T12:00:00Z`);
    const t2 = Date.parse(`${lastDayKey}T12:00:00Z`);
    if (Number.isFinite(t1) && Number.isFinite(t2)) {
      daysAgo = Math.max(1, Math.round((t1 - t2) / 86400000));
    }
  }
  if (daysAgo === null && tsMs) {
    daysAgo = Math.max(1, Math.round((Date.now() - Number(tsMs)) / 86400000));
  }

  if (daysAgo === 1) {
    return {
      isToday: false,
      badge: 'Ayer',
      whenShort: clock ? `Ayer ${clock}` : 'Ayer',
      whenSpoken: clock ? `ayer a las ${clock}` : 'ayer'
    };
  }
  return {
    isToday: false,
    badge: daysAgo ? `Hace ${daysAgo}d` : dateStr || 'Reciente',
    whenShort: dateStr && clock ? `${dateStr} ${clock}` : dateStr || 'Reciente',
    whenSpoken: dateStr && clock ? `el ${dateStr} a las ${clock}` : dateStr || 'recientemente'
  };
}

let flotaResumenInFlight = false;
async function loadFlotaResumen(force = false) {
  if (flotaResumenInFlight) return;
  if (state.isOffline && state.flotaSummaryByLine.size > 0) return;
  const now = Date.now();
  if (!force && !state.isOffline && now - state.flotaSummaryLastFetchMs < 9000) return;
  flotaResumenInFlight = true;
  try {
    const res = await api.flotaResumen({ live: true });
    const data = res?.data;
    if (data && Array.isArray(data.lineas)) {
      const nextMap = new Map();
      for (const item of data.lineas) {
        nextMap.set(Number(item.codigoLinea), item);
      }
      state.flotaSummaryByLine = nextMap;
      state.flotaSummaryMeta = data.meta || null;
      state.flotaSummaryLastFetchMs = Date.now();
      if (state.drill.step === 'lineas') {
        const prevScroll = el.lineasContent.scrollTop;
        renderDrilldown();
        el.lineasContent.scrollTop = prevScroll;
      }
    }
  } catch {
    // Non-fatal: keep UI responsive even if backend summary is temporarily unavailable
  } finally {
    flotaResumenInFlight = false;
  }
}

function syncLineasFilterPlaceholder() {
  const { step, linea } = state.drill;
  if (step === 'recorrido') {
    el.lineasFilterInput.placeholder = 'Filtrar parada por calle o código...';
    el.lineasFilterInput.setAttribute(
      'aria-label',
      `Filtrar paradas en orden de recorrido de línea ${linea?.descripcion || ''}`.trim()
    );
  } else if (step === 'flota') {
    el.lineasFilterInput.placeholder = 'Filtrar por coche, chofer o servicio...';
    el.lineasFilterInput.setAttribute(
      'aria-label',
      `Filtrar coches, choferes o servicios de línea ${linea?.descripcion || ''}`.trim()
    );
  } else if (step === 'calles') {
    el.lineasFilterInput.placeholder = 'Filtrar calle...';
    el.lineasFilterInput.setAttribute('aria-label', 'Filtrar calles de la línea');
  } else if (step === 'intersecciones') {
    el.lineasFilterInput.placeholder = 'Filtrar intersección...';
    el.lineasFilterInput.setAttribute('aria-label', 'Filtrar intersecciones');
  } else if (step === 'paradas') {
    el.lineasFilterInput.placeholder = 'Filtrar parada...';
    el.lineasFilterInput.setAttribute('aria-label', 'Filtrar paradas');
  } else {
    el.lineasFilterInput.placeholder = 'Filtrar línea...';
    el.lineasFilterInput.setAttribute('aria-label', 'Filtrar lista de líneas');
  }
}

function renderLineasBreadcrumb() {
  const { step, linea, calle, interseccion } = state.drill;
  if (step !== 'recorrido' && state.recorridoView.fullscreen) {
    state.recorridoView.fullscreen = false;
  }
  syncGrillaLayoutState();
  syncLineasFilterPlaceholder();

  if (step === 'lineas') {
    el.lineasBreadcrumb.innerHTML = `<span class="crumb-current">Todas las líneas · Corrientes (${state.lineas.length})</span>`;
    return;
  }

  const lineColor = linea ? getLineColor(linea.descripcion) : 'var(--accent)';
  const isRec = step === 'recorrido';
  const isSrv = step === 'flota' && state.flotaView.tab === 'servicios';
  const isFlota = step === 'flota' && state.flotaView.tab !== 'servicios';
  const isCallesTree = step === 'calles' || step === 'intersecciones' || step === 'paradas';

  const trailParts = [`<button type="button" class="crumb-btn" data-back="lineas">← Líneas</button>`];
  if (linea) {
    trailParts.push(
      `<span class="line-plate-mini" style="--line-color:${lineColor}" aria-hidden="true">${escapeHtml(linea.descripcion)}</span>`
    );
    if (calle && isCallesTree) {
      const shortCalle = calle.descripcion.replace(/\s*-\s*CORRIENTES$/i, '');
      if (step === 'intersecciones') {
        trailParts.push(
          `<button type="button" class="crumb-btn" data-back="calles">Calles</button>`,
          `<span class="crumb-current">${escapeHtml(shortCalle)}</span>`
        );
      } else if (step === 'paradas') {
        const shortInt = (interseccion?.descripcion || '').replace(/\s*-\s*CORRIENTES$/i, '');
        trailParts.push(
          `<button type="button" class="crumb-btn" data-back="intersecciones">${escapeHtml(shortCalle)}</button>`,
          `<span class="crumb-current">${escapeHtml(shortInt)}</span>`
        );
      }
    } else {
      const sectionLabel = isRec ? 'Horarios y recorrido' : isSrv ? 'Servicios y turnos' : isFlota ? 'Flota y choferes' : 'Calles y paradas';
      trailParts.push(`<span class="crumb-current">${sectionLabel}</span>`);
    }
  }

  const subnavHtml = linea
    ? `
      <div class="line-subnav-tabs" role="group" aria-label="Secciones de línea ${escapeHtml(linea.descripcion)}">
        <button type="button" class="crumb-btn ${isRec ? 'is-active' : ''}" data-back="recorrido" aria-pressed="${isRec}">Horarios</button>
        <button type="button" class="crumb-btn ${isSrv ? 'is-active' : ''}" data-back="servicios" aria-pressed="${isSrv}">Servicios</button>
        <button type="button" class="crumb-btn ${isFlota ? 'is-active' : ''}" data-back="flota" aria-pressed="${isFlota}">Flota</button>
        <button type="button" class="crumb-btn ${isCallesTree ? 'is-active' : ''}" data-back="calles" aria-pressed="${isCallesTree}">Calles</button>
      </div>
    `
    : '';

  el.lineasBreadcrumb.innerHTML = `
    <div class="breadcrumb-top-row">
      <div class="breadcrumb-trail">${trailParts.join('')}</div>
    </div>
    ${subnavHtml}
  `;

  el.lineasBreadcrumb.querySelectorAll('.crumb-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.back;
      el.lineasFilterInput.value = '';
      el.btnLineasFilterClear?.classList.add('hidden');
      if (target === 'lineas') {
        state.drill = { step: 'lineas', linea: null, calle: null, interseccion: null, items: state.lineas };
        renderDrilldown();
        loadFlotaResumen(false);
      } else if (target === 'recorrido' && state.drill.linea) {
        openLineRecorrido(state.drill.linea);
      } else if (target === 'servicios' && state.drill.linea) {
        openLineFlota(state.drill.linea, { initialTab: 'servicios' });
      } else if (target === 'calles' && state.drill.linea) {
        openLineCalles(state.drill.linea);
      } else if (target === 'flota' && state.drill.linea) {
        openLineFlota(state.drill.linea, { initialTab: 'coches' });
      } else if (target === 'intersecciones' && state.drill.linea && state.drill.calle) {
        openCalleIntersecciones(state.drill.calle);
      }
    });
  });
}

const SHORT_DOW_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];

function shiftDayKey(dayKey, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  if (!m) return dayKey || getArgentinaDayKey();
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function getTipoDiaForDayKey(dayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  if (!m) return getArgentinaTodayTipo();
  return getCalendarTipoDiaWithHolidays(dayKey).tipo;
}

function formatServiceDayNavLabel(dayKey, todayKey) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayKey || ''));
  const ddmm = m ? `${m[3]}/${m[2]}` : dayKey;
  const dowIdx = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))).getUTCDay() : 0;
  const dowShort = SHORT_DOW_ES[dowIdx] || '';
  const sysDay = resolveSystemDayTipo(dayKey);
  const tipo = sysDay.tipo;
  const tipoLabel = sysDay.tipoLabel;
  if (dayKey === todayKey) {
    return { main: `Hoy · ${dowShort} ${ddmm}`, shortBadge: 'Hoy', tipo, tipoLabel };
  }
  if (dayKey === shiftDayKey(todayKey, -1)) {
    return { main: `Ayer · ${dowShort} ${ddmm}`, shortBadge: 'Ayer', tipo, tipoLabel };
  }
  if (dayKey === shiftDayKey(todayKey, 1)) {
    return { main: `Mañana · ${dowShort} ${ddmm}`, shortBadge: 'Mañana', tipo, tipoLabel };
  }
  return { main: `${dowShort} ${ddmm}`, shortBadge: `${dowShort} ${ddmm}`, tipo, tipoLabel };
}

function buildFlotaDayAssignments({
  model,
  schedSummary,
  trips = [],
  dayObs = [],
  allCoches = [],
  allChoferes = [],
  dayKey = '',
  isToday = true,
  nowSec = getArgentinaSecOfDay(),
  liveMatchByCoche = new Map()
}) {
  const normDriverName = (name) =>
    String(name || '')
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/\.+$/, '')
      .toUpperCase();

  const isSameDriver = (legA, nameA, legB, nameB) => {
    const lA = String(legA || '').trim().toUpperCase();
    const lB = String(legB || '').trim().toUpperCase();
    if (lA && lB) return lA === lB;
    const nA = normDriverName(nameA);
    const nB = normDriverName(nameB);
    return Boolean(nA && nB && nA === nB);
  };

  const obsSecFromRecord = (gpsStr, tsMs) => {
    const parsed = parseGpsStampSecOfDay(gpsStr);
    if (parsed !== null) return parsed < 3 * 3600 ? parsed + 86400 : parsed;
    if (typeof tsMs === 'number' && tsMs > 0) {
      const art = new Date(tsMs - 3 * 3600 * 1000);
      const s = art.getUTCHours() * 3600 + art.getUTCMinutes() * 60 + art.getUTCSeconds();
      return s < 3 * 3600 ? s + 86400 : s;
    }
    return null;
  };

  const getDriverKey = (leg, name) => {
    const l = String(leg || '').trim().toUpperCase();
    if (l) return `leg:${l}`;
    const n = normDriverName(name);
    return n ? `name:${n}` : '';
  };

  // Merge day-scoped cars & drivers from fleet_daily_obs + day-matching roster records
  const carByNum = new Map();
  const dayCars = [];
  const seenCarNums = new Set();
  for (const c of allCoches) {
    if (isToday ? c.vistoHoy : c.lastDayKey === dayKey) {
      const entry = isToday ? c : { ...c, enLineaAhora: false, vistoHoy: false };
      carByNum.set(entry.coche, entry);
      dayCars.push(entry);
      seenCarNums.add(entry.coche);
    }
  }
  for (const o of dayObs) {
    if (!o.coche) continue;
    if (!seenCarNums.has(o.coche)) {
      const synthCar = {
        coche: o.coche,
        esAdaptado: Boolean(o.esAdaptado),
        vistoHoy: isToday,
        enLineaAhora: false,
        lastChoferNombre: o.choferNombre || '',
        lastChoferLegajo: o.choferLegajo || '',
        lastBandera: o.lastBandera || '',
        lastGps: o.lastGps || '',
        lastStopId: o.lastStopId || '',
        lastLat: o.lastLat,
        lastLng: o.lastLng,
        lastDesvioSec: o.lastDesvioSec || 0,
        lastDesvioRaw: o.lastDesvioRaw || '',
        lastTripKey: o.lastTripKey || '',
        lastServiceNum: Number(o.lastServiceNum) || 0,
        lastTurnoIdx: Number(o.lastTurnoIdx) || 0,
        lastSeenAt: o.lastSeenAt,
        lastDayKey: dayKey
      };
      carByNum.set(o.coche, synthCar);
      dayCars.push(synthCar);
      seenCarNums.add(o.coche);
    }
  }

  const dayDrivers = [];
  const seenDrvPairs = new Set();
  for (const o of dayObs) {
    if (!o.coche || (!o.choferNombre && !o.choferLegajo)) continue;
    const pk = `${o.coche}|${getDriverKey(o.choferLegajo, o.choferNombre)}`;
    if (seenDrvPairs.has(pk)) continue;
    seenDrvPairs.add(pk);
    const liveCar = isToday ? carByNum.get(o.coche) : null;
    const isLiveThisDriver = Boolean(
      isToday &&
        liveCar?.enLineaAhora &&
        isSameDriver(o.choferLegajo, o.choferNombre, liveCar.lastChoferLegajo, liveCar.lastChoferNombre)
    );
    dayDrivers.push({
      choferNombre: o.choferNombre || '',
      choferLegajo: o.choferLegajo || '',
      lastCoche: o.coche,
      lastEsAdaptado: Boolean(o.esAdaptado),
      vistoHoy: isToday,
      enLineaAhora: isLiveThisDriver,
      lastBandera: o.lastBandera || '',
      lastGps: o.lastGps || '',
      lastStopId: o.lastStopId || '',
      lastLat: o.lastLat,
      lastLng: o.lastLng,
      lastDesvioSec: o.lastDesvioSec || 0,
      lastDesvioRaw: o.lastDesvioRaw || '',
      lastTripKey: o.lastTripKey || '',
      lastServiceNum: Number(o.lastServiceNum) || 0,
      lastTurnoIdx: Number(o.lastTurnoIdx) || 0,
      firstSeenAt: o.firstSeenAt,
      lastSeenAt: o.lastSeenAt,
      lastDayKey: dayKey,
      seenCount: o.seenCount || 1
    });
  }
  for (const d of allChoferes) {
    if (!(isToday ? d.vistoHoy : d.lastDayKey === dayKey) || !d.lastCoche) continue;
    const pk = `${d.lastCoche}|${getDriverKey(d.choferLegajo, d.choferNombre)}`;
    if (seenDrvPairs.has(pk)) continue;
    seenDrvPairs.add(pk);
    dayDrivers.push(isToday ? d : { ...d, enLineaAhora: false, vistoHoy: false });
  }

  const evalNowSec = isToday ? nowSec : 26 * 3600;
  const nowSvcSec = evalNowSec < 3 * 3600 ? evalNowSec + 86400 : evalNowSec;

  const validDayTrips = model?.tripByKey
    ? trips.filter((t) => {
        const tr = model.tripByKey.get(t.tripKey);
        if (!tr?.blockId || !t.coche) return false;
        const tObsSec = obsSecFromRecord(t.ultimaGps, t.updatedAt);
        const bi = model.blockInfoById?.get(tr.blockId);
        if (tObsSec !== null) {
          const inTripWindow = tObsSec >= tr.startSec - 25 * 60 && tObsSec <= tr.endSec + 35 * 60;
          const inShiftBlockWindow = Boolean(
            bi &&
              tObsSec >= bi.startSec - 20 * 60 &&
              tObsSec <= bi.endSec + 35 * 60 &&
              tObsSec >= tr.startSec - 120 * 60 &&
              tObsSec <= tr.endSec + 35 * 60
          );
          if (!inTripWindow && !inShiftBlockWindow) return false;
        }
        return true;
      })
    : [];

  const blockAssignMap = new Map();
  if (!model) {
    return { blockAssignMap, validDayTrips, carByNum, normDriverName, isSameDriver };
  }

  const candidatesByBlock = new Map();

  const findPrevTurnoInfo = (bi) => {
    if (!bi || !bi.serviceNumber || (bi.turnoIndex || 1) <= 1) return null;
    for (const other of model.blockInfoById?.values() || []) {
      if (other.serviceNumber === bi.serviceNumber && other.turnoIndex === bi.turnoIndex - 1) {
        return other;
      }
    }
    return null;
  };

  const addCandidate = (blockId, coche, entry) => {
    if (!blockId || !coche) return;
    const bi = model.blockInfoById?.get(blockId);
    if (!bi) return;
    let byCar = candidatesByBlock.get(blockId);
    if (!byCar) {
      byCar = new Map();
      candidatesByBlock.set(blockId, byCar);
    }
    const prev = byCar.get(coche);
    const mergedCount = (prev?.tripCount || 0) + (entry.tripDelta || 0);
    const liveMeta = isToday ? liveMatchByCoche.get(coche) || null : null;
    const liveBlockId = liveMeta?.blockInfo?.blockId || '';
    const inTurnoWindow = nowSvcSec >= bi.startSec - 15 * 60 && nowSvcSec <= bi.endSec + 25 * 60;
    const isLiveOnBlock = Boolean(
      isToday && entry.carEnLinea && (liveBlockId ? liveBlockId === blockId : inTurnoWindow)
    );

    const driverVotes = prev?.driverVotes ? new Map(prev.driverVotes) : new Map();
    const dName = String(entry.choferNombre || '').trim();
    const dLeg = String(entry.choferLegajo || '').trim();
    if (dName) {
      const dKey = dLeg ? `leg:${dLeg.toUpperCase()}` : `name:${normDriverName(dName)}`;
      const prevVote = driverVotes.get(dKey) || { nombre: dName, legajo: dLeg, weight: 0, latestAt: 0 };
      prevVote.weight += entry.driverWeight || 1;
      prevVote.latestAt = Math.max(prevVote.latestAt, entry.updatedAt || 0);
      if (!prevVote.legajo && dLeg) prevVote.legajo = dLeg;
      driverVotes.set(dKey, prevVote);
    }
    let bestDriver = null;
    for (const v of driverVotes.values()) {
      if (!bestDriver || v.weight > bestDriver.weight || (v.weight === bestDriver.weight && v.latestAt > bestDriver.latestAt)) {
        bestDriver = v;
      }
    }

    byCar.set(coche, {
      blockId,
      startSec: bi.startSec,
      endSec: bi.endSec,
      coche,
      driverVotes,
      choferNombre: bestDriver?.nombre || prev?.choferNombre || '',
      choferLegajo: bestDriver?.legajo || prev?.choferLegajo || '',
      esAdaptado: Boolean(entry.esAdaptado || prev?.esAdaptado),
      enLineaAhora: isLiveOnBlock,
      lat: entry.lat ?? prev?.lat ?? null,
      lng: entry.lng ?? prev?.lng ?? null,
      lastGps: entry.lastGps || prev?.lastGps || '',
      lastStopId: entry.lastStopId || prev?.lastStopId || '',
      bandera: entry.bandera || prev?.bandera || '',
      lapNumber: isLiveOnBlock
        ? liveMeta?.lapNumber || entry.lapNumber || prev?.lapNumber || null
        : entry.lapNumber || prev?.lapNumber || null,
      shiftLaps: bi.shiftLaps || entry.shiftLaps || prev?.shiftLaps || null,
      desvioRaw: entry.desvioRaw || prev?.desvioRaw || '',
      desvioSec: entry.desvioRaw ? entry.desvioSec : prev?.desvioSec ?? entry.desvioSec ?? 0,
      tripCount: mergedCount,
      updatedAt: Math.max(prev?.updatedAt || 0, entry.updatedAt || 0)
    });
  };

  // 1) Ingest validated day trip_assignments
  const driverValidatedBlockMap = new Map();
  for (const t of validDayTrips) {
    const tr = model.tripByKey?.get(t.tripKey);
    if (!tr?.blockId || !t.coche) continue;
    const bi = model.blockInfoById?.get(tr.blockId);
    const carRec = carByNum.get(t.coche);
    const carObsSec = carRec ? obsSecFromRecord(carRec.lastGps, carRec.lastSeenAt) : null;
    const carInThisBlock = Boolean(
      bi && carObsSec !== null && carObsSec >= bi.startSec - 15 * 60 && carObsSec <= bi.endSec + 20 * 60
    );
    const dk = getDriverKey(t.choferLegajo, t.choferNombre);
    if (dk) {
      let byBlk = driverValidatedBlockMap.get(dk);
      if (!byBlk) {
        byBlk = new Map();
        driverValidatedBlockMap.set(dk, byBlk);
      }
      const prevB = byBlk.get(tr.blockId) || { count: 0, latestAt: 0 };
      prevB.count += 1;
      prevB.latestAt = Math.max(prevB.latestAt, t.updatedAt || 0);
      byBlk.set(tr.blockId, prevB);
    }
    addCandidate(tr.blockId, t.coche, {
      choferNombre: t.choferNombre || (carInThisBlock ? carRec?.lastChoferNombre || '' : ''),
      choferLegajo: t.choferLegajo || (carInThisBlock ? carRec?.lastChoferLegajo || '' : ''),
      driverWeight: t.choferNombre ? 2 : 1,
      esAdaptado: Boolean(t.esAdaptado || carRec?.esAdaptado),
      carEnLinea: Boolean(isToday && carRec?.enLineaAhora),
      lat: carInThisBlock ? (carRec?.lastLat ?? t.lat ?? null) : (t.lat ?? carRec?.lastLat ?? null),
      lng: carInThisBlock ? (carRec?.lastLng ?? t.lng ?? null) : (t.lng ?? carRec?.lastLng ?? null),
      lastGps: carInThisBlock ? (carRec?.lastGps || t.ultimaGps || '') : (t.ultimaGps || carRec?.lastGps || ''),
      lastStopId: carInThisBlock ? (carRec?.lastStopId || t.stopId || '') : (t.stopId || carRec?.lastStopId || ''),
      bandera: carInThisBlock ? (carRec?.lastBandera || tr.branch?.bandera || '') : (tr.branch?.bandera || carRec?.lastBandera || ''),
      lapNumber: tr.lapNumber,
      shiftLaps: tr.shiftLaps,
      desvioRaw: carInThisBlock ? (carRec?.lastDesvioRaw || t.desvioRaw || '') : (t.desvioRaw || ''),
      desvioSec: carInThisBlock ? (carRec?.lastDesvioSec ?? t.desvioSec ?? 0) : (t.desvioSec ?? 0),
      tripDelta: 1,
      updatedAt: t.updatedAt || 0
    });
  }

  // 2) Ingest day drivers (from fleet_daily_obs & fleet_drivers)
  for (const d of dayDrivers) {
    const dk = getDriverKey(d.choferLegajo, d.choferNombre);
    const valByBlk = !d.enLineaAhora && dk ? driverValidatedBlockMap.get(dk) : null;
    let bId = '';
    let dMeta = null;
    let fromValidatedTrips = false;
    if (valByBlk && valByBlk.size > 0) {
      let bestB = null;
      for (const [blkId, info] of valByBlk.entries()) {
        if (!bestB || info.count > bestB.count || (info.count === bestB.count && info.latestAt > bestB.latestAt)) {
          bestB = { blkId, ...info };
        }
      }
      if (bestB) {
        bId = bestB.blkId;
        fromValidatedTrips = true;
      }
    }
    if (!bId) {
      dMeta =
        (isToday && d.enLineaAhora && liveMatchByCoche.has(d.lastCoche) ? liveMatchByCoche.get(d.lastCoche) : null) ||
        resolveUnitScheduleMeta(model, d, evalNowSec, isToday ? state.lastRealGpsByUnit : null);
      bId = dMeta?.blockInfo?.blockId || '';
    }
    if (!bId) continue;
    let bi = model.blockInfoById?.get(bId);
    const dObsSec = obsSecFromRecord(d.lastGps, d.lastSeenAt);
    if (!fromValidatedTrips && bi && dObsSec !== null && (dObsSec < bi.startSec - 20 * 60 || dObsSec > bi.endSec + 35 * 60)) {
      continue;
    }
    let reassignedToPrev = false;
    if (!fromValidatedTrips && !d.enLineaAhora && bi && dObsSec !== null && dObsSec <= bi.startSec + 25 * 60 && nowSvcSec >= bi.startSec + 60 * 60) {
      const hasTripsInBlock = validDayTrips.some((t) => {
        const tr = model.tripByKey?.get(t.tripKey);
        return tr?.blockId === bId && isSameDriver(d.choferLegajo, d.choferNombre, t.choferLegajo, t.choferNombre);
      });
      if (!hasTripsInBlock) {
        const prevBi = findPrevTurnoInfo(bi);
        if (prevBi && dObsSec >= prevBi.endSec - 20 * 60 && dObsSec <= prevBi.endSec + 35 * 60) {
          bId = prevBi.blockId;
          bi = prevBi;
          reassignedToPrev = true;
        } else {
          continue;
        }
      }
    }
    const carRec = carByNum.get(d.lastCoche);
    addCandidate(bId, d.lastCoche, {
      choferNombre: d.choferNombre || '',
      choferLegajo: d.choferLegajo || '',
      driverWeight: d.enLineaAhora ? 3 : reassignedToPrev ? 1 : 2,
      esAdaptado: Boolean(d.lastEsAdaptado || carRec?.esAdaptado),
      carEnLinea: Boolean(isToday && d.enLineaAhora && carRec?.enLineaAhora),
      lat: d.lastLat ?? carRec?.lastLat ?? null,
      lng: d.lastLng ?? carRec?.lastLng ?? null,
      lastGps: d.lastGps || '',
      lastStopId: d.lastStopId || '',
      bandera: d.lastBandera || '',
      lapNumber: reassignedToPrev ? null : dMeta?.lapNumber || null,
      shiftLaps: bi?.shiftLaps || dMeta?.shiftLaps || null,
      desvioRaw: d.lastDesvioRaw || '',
      desvioSec: d.lastDesvioSec || 0,
      tripDelta: d.enLineaAhora ? 2 : Math.min(3, Math.max(1, Math.round((d.seenCount || 1) / 4))),
      updatedAt: d.lastSeenAt || 0
    });
  }

  // 3) Ingest day cars
  for (const c of dayCars) {
    const m =
      (isToday && c.enLineaAhora ? liveMatchByCoche.get(c.coche) : null) ||
      resolveUnitScheduleMeta(model, c, evalNowSec, isToday ? state.lastRealGpsByUnit : null);
    let bId = m?.blockInfo?.blockId;
    if (!bId) continue;
    let bi = model.blockInfoById?.get(bId);
    const cObsSec = obsSecFromRecord(c.lastGps, c.lastSeenAt);
    let reassignedToPrev = false;
    if (!c.enLineaAhora && bi && cObsSec !== null && cObsSec <= bi.startSec + 25 * 60 && nowSvcSec >= bi.startSec + 60 * 60) {
      const hasTripsInBlock = validDayTrips.some((t) => {
        const tr = model.tripByKey?.get(t.tripKey);
        return tr?.blockId === bId && t.coche === c.coche;
      });
      if (!hasTripsInBlock) {
        const prevBi = findPrevTurnoInfo(bi);
        if (prevBi && cObsSec >= prevBi.endSec - 20 * 60 && cObsSec <= prevBi.endSec + 35 * 60) {
          bId = prevBi.blockId;
          bi = prevBi;
          reassignedToPrev = true;
        } else {
          continue;
        }
      }
    }
    addCandidate(bId, c.coche, {
      choferNombre: c.lastChoferNombre || '',
      choferLegajo: c.lastChoferLegajo || '',
      driverWeight: c.enLineaAhora ? 3 : 1,
      esAdaptado: Boolean(c.esAdaptado),
      carEnLinea: Boolean(isToday && c.enLineaAhora),
      lat: c.lastLat,
      lng: c.lastLng,
      lastGps: c.lastGps,
      lastStopId: c.lastStopId,
      bandera: c.lastBandera,
      lapNumber: reassignedToPrev ? null : m.lapNumber,
      shiftLaps: bi?.shiftLaps || m.shiftLaps,
      desvioRaw: c.lastDesvioRaw || '',
      desvioSec: c.lastDesvioSec || 0,
      tripDelta: c.enLineaAhora ? 3 : 1,
      updatedAt: c.lastSeenAt || 0
    });
  }

  // Flatten and resolve globally: highest-confidence claims its block without simultaneous collisions
  const allCands = [];
  for (const byCar of candidatesByBlock.values()) {
    for (const cand of byCar.values()) allCands.push(cand);
  }
  allCands.sort((a, b) => {
    if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
    if (b.tripCount !== a.tripCount) return b.tripCount - a.tripCount;
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });

  const claimedWindowsByCoche = new Map();
  const claimedWindowsByDriver = [];
  for (const cand of allCands) {
    if (blockAssignMap.has(cand.blockId)) continue;
    const used = claimedWindowsByCoche.get(cand.coche) || [];
    const carOverlaps = used.some((w) => {
      const overlapSec = Math.min(cand.endSec, w.endSec) - Math.max(cand.startSec, w.startSec);
      const sameDrv = isSameDriver(cand.choferLegajo, cand.choferNombre, w.choferLegajo, w.choferNombre);
      const maxAllowedOverlapSec = sameDrv || (!cand.choferNombre && !w.choferNombre) ? 20 * 60 : 45 * 60;
      return overlapSec > maxAllowedOverlapSec;
    });
    if (carOverlaps) continue;
    const driverOverlaps =
      cand.choferLegajo || cand.choferNombre
        ? claimedWindowsByDriver.some((w) => {
            if (!isSameDriver(cand.choferLegajo, cand.choferNombre, w.choferLegajo, w.choferNombre)) return false;
            const overlapSec = Math.min(cand.endSec, w.endSec) - Math.max(cand.startSec, w.startSec);
            return overlapSec > 25 * 60;
          })
        : false;
    if (driverOverlaps) continue;
    blockAssignMap.set(cand.blockId, cand);
    used.push({
      startSec: cand.startSec,
      endSec: cand.endSec,
      choferLegajo: cand.choferLegajo,
      choferNombre: cand.choferNombre
    });
    claimedWindowsByCoche.set(cand.coche, used);
    if (cand.choferLegajo || cand.choferNombre) {
      claimedWindowsByDriver.push({
        startSec: cand.startSec,
        endSec: cand.endSec,
        choferLegajo: cand.choferLegajo,
        choferNombre: cand.choferNombre
      });
    }
  }

  // 4) Same-car driver-change relevo clue for T1
  for (const srv of schedSummary?.services || []) {
    const turnos = srv.turnos || [];
    for (let ti = 1; ti < turnos.length; ti++) {
      const curT = turnos[ti];
      const prevT = turnos[ti - 1];
      const curAssign = blockAssignMap.get(curT.blockId);
      if (!curAssign?.coche || blockAssignMap.has(prevT.blockId)) continue;
      const priorDriver = dayDrivers.find((d) => {
        if (d.lastCoche !== curAssign.coche) return false;
        if (!d.choferLegajo && !d.choferNombre) return false;
        if (isSameDriver(d.choferLegajo, d.choferNombre, curAssign.choferLegajo, curAssign.choferNombre)) return false;
        const alreadyClaimed = claimedWindowsByDriver.some((w) => {
          if (!isSameDriver(d.choferLegajo, d.choferNombre, w.choferLegajo, w.choferNombre)) return false;
          const overlapSec = Math.min(prevT.endSec, w.endSec) - Math.max(prevT.startSec, w.startSec);
          return overlapSec > 25 * 60;
        });
        if (alreadyClaimed) return false;
        const dObs = obsSecFromRecord(d.lastGps, d.lastSeenAt);
        return dObs !== null && dObs >= prevT.startSec - 15 * 60 && dObs <= prevT.endSec + 35 * 60;
      });
      if (priorDriver) {
        blockAssignMap.set(prevT.blockId, {
          blockId: prevT.blockId,
          startSec: prevT.startSec,
          endSec: prevT.endSec,
          coche: curAssign.coche,
          choferNombre: priorDriver.choferNombre || '',
          choferLegajo: priorDriver.choferLegajo || '',
          esAdaptado: Boolean(priorDriver.lastEsAdaptado || curAssign.esAdaptado),
          enLineaAhora: false,
          lat: priorDriver.lastLat ?? curAssign.lat ?? null,
          lng: priorDriver.lastLng ?? curAssign.lng ?? null,
          lastGps: priorDriver.lastGps || '',
          lastStopId: priorDriver.lastStopId || '',
          bandera: priorDriver.lastBandera || curAssign.bandera || '',
          lapNumber: null,
          shiftLaps: prevT.shiftLaps,
          desvioRaw: priorDriver.lastDesvioRaw || '',
          desvioSec: priorDriver.lastDesvioSec || 0,
          tripCount: 1,
          updatedAt: priorDriver.lastSeenAt || 0
        });
        claimedWindowsByDriver.push({
          startSec: prevT.startSec,
          endSec: prevT.endSec,
          choferLegajo: priorDriver.choferLegajo || '',
          choferNombre: priorDriver.choferNombre || ''
        });
      }
    }
  }

  return { blockAssignMap, validDayTrips, carByNum, normDriverName, isSameDriver };
}

function renderLineFlotaView() {
  const linea = state.drill.linea;
  if (!linea) return;
  if (state.drill.step === 'flota') renderLineasBreadcrumb();
  const fv = state.flotaView;
  const color = getLineColor(linea.descripcion);

  if (fv.loading) {
    el.lineasContent.innerHTML = `<div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div>`;
    return;
  }

  if (fv.error) {
    el.lineasContent.innerHTML = `
      <div class="empty-state">
        <h3>No se pudo consultar la flota</h3>
        <p>${escapeHtml(fv.error)}</p>
        <button type="button" id="btn-flota-retry" class="secondary-action-btn">Reintentar</button>
      </div>
    `;
    document.getElementById('btn-flota-retry')?.addEventListener('click', () => openLineFlota(linea, { force: true }));
    return;
  }

  const data = fv.data || { coches: [], choferes: [], todayTrips: [], dayObs: [], dayKey: getArgentinaDayKey(), retentionDays: 14, meta: {} };
  const todayKey = data.dayKey || getArgentinaDayKey();
  const retentionDays = data.retentionDays || 14;
  const meta = data.meta || {};
  const model = fv.model || null;
  const nowSec = getArgentinaSecOfDay();
  const rawAllCoches = Array.isArray(data.coches) ? [...data.coches] : [];
  const rawAllChoferes = Array.isArray(data.choferes) ? [...data.choferes] : [];
  const todayTrips = Array.isArray(data.todayTrips) ? data.todayTrips : [];
  const todayDayObs =
    Array.isArray(data.dayObs) && (!data.selectedDayKey || data.selectedDayKey === todayKey) ? [...data.dayObs] : [];

  // Overlay live city-fleet units for Hoy so Servicios/Flota stay 100% synced with Mapa & Eventos
  if (Array.isArray(state.allFleetBuses) && state.allFleetBuses.length > 0) {
    const codNum = Number(linea.codigo);
    const byNum = new Map(rawAllCoches.map((c) => [String(c.coche), c]));
    for (const b of state.allFleetBuses) {
      if (Number(b.codigoLinea) !== codNum) continue;
      const num = String(b.identificadorCoche || b.coche || '').trim();
      if (!num) continue;
      const prev = byNum.get(num);
      const prevDrv = String(prev?.lastChoferNombre || '').trim().toUpperCase();
      const liveDrv = String(b.choferNombre || '').trim().toUpperCase();
      if (prev?.vistoHoy && prevDrv && liveDrv && prevDrv !== liveDrv) {
        const hasObs = todayDayObs.some(
          (o) => String(o.coche) === num && String(o.choferNombre || '').trim().toUpperCase() === prevDrv
        );
        if (!hasObs) {
          todayDayObs.push({
            dayKey: todayKey,
            coche: num,
            driverKey: prev.lastChoferLegajo ? `leg:${String(prev.lastChoferLegajo).toUpperCase()}` : `name:${prevDrv}`,
            choferNombre: prev.lastChoferNombre || '',
            choferLegajo: prev.lastChoferLegajo || '',
            esAdaptado: Boolean(prev.esAdaptado),
            lastBandera: prev.lastBandera || '',
            lastGps: prev.lastGps || '',
            lastStopId: prev.lastStopId || '',
            lastLat: prev.lastLat ?? null,
            lastLng: prev.lastLng ?? null,
            lastDesvioSec: Number(prev.lastDesvioSec) || 0,
            lastDesvioRaw: prev.lastDesvioRaw || '',
            lastTripKey: prev.lastTripKey || '',
            lastServiceNum: Number(prev.lastServiceNum) || 0,
            lastTurnoIdx: Number(prev.lastTurnoIdx) || 0,
            firstSeenAt: Number(prev.firstSeenAt) || Number(prev.lastSeenAt) || 0,
            lastSeenAt: Number(prev.lastSeenAt) || 0,
            seenCount: Number(prev.seenCount) || 1
          });
        }
      }
      byNum.set(num, {
        ...(prev || {}),
        coche: num,
        esAdaptado: Boolean(b.esAdaptado || prev?.esAdaptado),
        vistoHoy: true,
        enLineaAhora: true,
        lastChoferNombre: b.choferNombre || prev?.lastChoferNombre || '',
        lastChoferLegajo: b.choferLegajo || prev?.lastChoferLegajo || '',
        lastBandera: b.realBandera || b.descripcionBandera || prev?.lastBandera || '',
        lastGps: b.ultimaFechaHoraGPS || prev?.lastGps || '',
        lastLat: typeof b.rawLat === 'number' ? b.rawLat : prev?.lastLat ?? null,
        lastLng: typeof b.rawLng === 'number' ? b.rawLng : prev?.lastLng ?? null,
        lastDesvioRaw: b.desvio?.raw || prev?.lastDesvioRaw || '',
        lastDesvioSec: b.desvio?.seconds || prev?.lastDesvioSec || 0,
        lastSeenAt: Math.max(Number(b.lastSeenAt) || 0, Number(prev?.lastSeenAt) || 0, Date.now()),
        lastDayKey: todayKey
      });
    }
    rawAllCoches.length = 0;
    rawAllCoches.push(...byNum.values());
  }

  // Reconcile stale Worker "enLineaAhora" flags against real schedule + GPS + terminal coherence
  // and globally match genuinely active cars to unique services so live cards never collide
  const sanitizedFleet = sanitizeLiveFleetAgainstSchedule(rawAllCoches, rawAllChoferes, model, nowSec);
  const allCoches = sanitizedFleet.coches;
  const allChoferes = sanitizedFleet.choferes;
  const liveMatchByCoche = sanitizedFleet.liveMatchByCoche;

  const {
    blockAssignMap,
    validDayTrips: validTodayTrips,
    normDriverName,
    isSameDriver
  } = buildFlotaDayAssignments({
    model,
    schedSummary: fv.schedSummary,
    trips: todayTrips,
    dayObs: todayDayObs,
    allCoches,
    allChoferes,
    dayKey: todayKey,
    isToday: true,
    nowSec,
    liveMatchByCoche
  });

  const packBlockAssignMeta = (assign) => {
    const bi = assign?.blockId ? model?.blockInfoById?.get(assign.blockId) : null;
    if (!bi) return null;
    return {
      trip: null,
      blockInfo: bi,
      tripKey: '',
      serviceNumber: bi.serviceNumber,
      turnoIndex: bi.turnoIndex,
      serviceTurnosCount: bi.serviceTurnosCount,
      lapNumber: assign.lapNumber || null,
      shiftLaps: bi.shiftLaps || assign.shiftLaps || null,
      isHalfLap: false,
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

  const resolveCarMeta = (c) => {
    if (c.enLineaAhora && liveMatchByCoche.has(c.coche)) {
      return liveMatchByCoche.get(c.coche);
    }
    if (c.vistoHoy && blockAssignMap.size > 0) {
      let bestAssign = null;
      for (const assign of blockAssignMap.values()) {
        if (assign.coche !== c.coche) continue;
        const matchesLastDrv = isSameDriver(
          c.lastChoferLegajo,
          c.lastChoferNombre,
          assign.choferLegajo,
          assign.choferNombre
        );
        const prevMatchesLastDrv = bestAssign
          ? isSameDriver(c.lastChoferLegajo, c.lastChoferNombre, bestAssign.choferLegajo, bestAssign.choferNombre)
          : false;
        if (
          !bestAssign ||
          (assign.enLineaAhora && !bestAssign.enLineaAhora) ||
          (assign.enLineaAhora === bestAssign.enLineaAhora && matchesLastDrv && !prevMatchesLastDrv) ||
          (assign.enLineaAhora === bestAssign.enLineaAhora &&
            matchesLastDrv === prevMatchesLastDrv &&
            (assign.endSec || 0) > (bestAssign.endSec || 0))
        ) {
          bestAssign = assign;
        }
      }
      if (bestAssign) {
        const packed = packBlockAssignMeta(bestAssign);
        if (packed) return packed;
      }
    }
    const direct = resolveUnitScheduleMeta(model, c, nowSec);
    if (direct) {
      const bId = direct.blockInfo?.blockId;
      if (c.vistoHoy && bId && blockAssignMap.has(bId)) {
        const claimed = blockAssignMap.get(bId);
        if (claimed.coche && claimed.coche !== c.coche) return null;
      }
      return direct;
    }
    return null;
  };

  const resolveDriverMeta = (d) => {
    if (d.enLineaAhora && d.lastCoche && liveMatchByCoche.has(d.lastCoche)) {
      return liveMatchByCoche.get(d.lastCoche);
    }
    // 1) For today's drivers, consult the unified blockAssignMap first so Choferes & Servicios always agree
    if (d.vistoHoy && blockAssignMap.size > 0) {
      let bestAssign = null;
      for (const assign of blockAssignMap.values()) {
        if (!isSameDriver(d.choferLegajo, d.choferNombre, assign.choferLegajo, assign.choferNombre)) continue;
        if (
          !bestAssign ||
          (assign.enLineaAhora && !bestAssign.enLineaAhora) ||
          (assign.enLineaAhora === bestAssign.enLineaAhora && (assign.updatedAt || 0) > (bestAssign.updatedAt || 0))
        ) {
          bestAssign = assign;
        }
      }
      if (bestAssign) {
        const packed = packBlockAssignMeta(bestAssign);
        if (packed) return packed;
      }
    }
    // 2) Majority block across validated today's recorded trips for this driver (beats a single noisy terminal ping)
    if (d.vistoHoy && model?.tripByKey && validTodayTrips.length > 0) {
      const blockCounts = new Map();
      for (const t of validTodayTrips) {
        if (!isSameDriver(d.choferLegajo, d.choferNombre, t.choferLegajo, t.choferNombre)) continue;
        const tr = model.tripByKey.get(t.tripKey);
        if (!tr?.blockId) continue;
        const cur = blockCounts.get(tr.blockId) || { count: 0, latestAt: 0, tripKey: t.tripKey };
        cur.count += 1;
        if ((t.updatedAt || 0) >= cur.latestAt) {
          cur.latestAt = t.updatedAt || 0;
          cur.tripKey = t.tripKey;
        }
        blockCounts.set(tr.blockId, cur);
      }
      let bestBlk = null;
      for (const [bId, info] of blockCounts.entries()) {
        const claimed = blockAssignMap.get(bId);
        if (
          claimed &&
          (claimed.choferLegajo || claimed.choferNombre) &&
          !isSameDriver(d.choferLegajo, d.choferNombre, claimed.choferLegajo, claimed.choferNombre) &&
          info.count < 2
        ) {
          continue;
        }
        if (!bestBlk || info.count > bestBlk.count || (info.count === bestBlk.count && info.latestAt > bestBlk.latestAt)) {
          bestBlk = { bId, ...info };
        }
      }
      if (bestBlk) {
        const meta = resolveUnitScheduleMeta(model, { tripKey: bestBlk.tripKey }, nowSec);
        if (meta) return meta;
      }
    }
    // 3) Single-ping spatial-temporal / persisted fallback (never claim a today turno already owned by a different driver)
    const direct = resolveUnitScheduleMeta(model, d, nowSec);
    if (direct) {
      const bId = direct.blockInfo?.blockId;
      if (d.vistoHoy && bId && blockAssignMap.has(bId)) {
        const claimed = blockAssignMap.get(bId);
        if (
          (claimed.choferLegajo || claimed.choferNombre) &&
          !isSameDriver(d.choferLegajo, d.choferNombre, claimed.choferLegajo, claimed.choferNombre)
        ) {
          return null;
        }
      }
      return direct;
    }
    return null;
  };

  const formatServiceLineHtml = (srvMeta, isLiveNow, isHistorical = false) => {
    if (!srvMeta?.serviceNumber) return '';
    const srvLabel = `Servicio ${srvMeta.serviceNumber}`;
    const turnoPart = srvMeta.serviceTurnosCount > 1 ? ` · T${srvMeta.turnoIndex}/${srvMeta.serviceTurnosCount}` : '';
    const lapPart =
      isLiveNow && srvMeta.lapNumber
        ? ` · Vta ${formatLapNumber(srvMeta.lapNumber)}${srvMeta.shiftLaps ? `/${formatLapNumber(srvMeta.shiftLaps)}` : ''}`
        : srvMeta.shiftLaps
          ? ` · ${formatShiftLaps(srvMeta.shiftLaps)}`
          : '';
    const spanPart = srvMeta.startHHMM && srvMeta.endHHMM ? ` · ${srvMeta.startHHMM}–${srvMeta.endHHMM}` : '';
    const prefix = isHistorical && !isLiveNow ? 'Hizo ' : '';
    const places = describeTurnoPlaces(srvMeta.blockInfo || srvMeta, srvMeta.serviceTurnosCount || 1);
    const placesHtml = places.textHtml ? `<span class="flota-srv-places">${places.textHtml}</span>` : '';
    return `<div class="flota-service-line"><span class="flota-srv-pill">${escapeHtml(prefix + srvLabel + turnoPart)}</span><span class="flota-srv-meta">${escapeHtml((lapPart + spanPart).replace(/^\s*·\s*/, ''))}</span>${placesHtml}</div>`;
  };

  const formatServiceSpoken = (srvMeta, isLiveNow) => {
    if (!srvMeta?.serviceNumber) return '';
    const parts = [`Servicio ${srvMeta.serviceNumber}`];
    if (srvMeta.serviceTurnosCount > 1) parts.push(`turno ${srvMeta.turnoIndex} de ${srvMeta.serviceTurnosCount}`);
    if (isLiveNow && srvMeta.lapNumber) {
      parts.push(`vuelta ${formatLapSpoken(srvMeta.lapNumber)}${srvMeta.shiftLaps ? ` de ${formatLapSpoken(srvMeta.shiftLaps)}` : ''}`);
    }
    if (srvMeta.startHHMM && srvMeta.endHHMM) parts.push(`de ${srvMeta.startHHMM} a ${srvMeta.endHHMM}`);
    const places = describeTurnoPlaces(srvMeta.blockInfo || srvMeta, srvMeta.serviceTurnosCount || 1);
    if (places.spoken) parts.push(places.spoken);
    return parts.join(', ');
  };

  const maxDayOffset = Math.max(0, retentionDays - 1);
  const minDayOffset = -EVENTS_MAX_FUTURE_DAYS; // negative offset = future scheduled days (+1..+7)
  const serviceDayOffset = Math.max(minDayOffset, Math.min(maxDayOffset, Number(fv.serviceDayOffset) || 0));
  const selectedServiceDayKey = shiftDayKey(todayKey, -serviceDayOffset);
  const isFutureSrvDay = serviceDayOffset < 0;
  const isHistoricalSrvDay = serviceDayOffset !== 0;
  const serviceDayEntry = isHistoricalSrvDay ? fv.serviceDayCache?.get(selectedServiceDayKey) || null : null;
  const srvDayLoading = Boolean(isHistoricalSrvDay && (!serviceDayEntry || serviceDayEntry.loading));
  const srvDayError = isHistoricalSrvDay ? serviceDayEntry?.error || null : null;

  const activeSrvSchedSummary = isHistoricalSrvDay ? serviceDayEntry?.schedSummary || null : fv.schedSummary;
  const activeSrvModel = isHistoricalSrvDay ? serviceDayEntry?.model || null : model;
  const activeDayObs = isFutureSrvDay
    ? []
    : isHistoricalSrvDay
      ? Array.isArray(serviceDayEntry?.dayObs)
        ? serviceDayEntry.dayObs
        : []
      : Array.isArray(data.dayObs)
        ? data.dayObs
        : [];
  const activeDayTrips = isFutureSrvDay
    ? []
    : isHistoricalSrvDay
      ? Array.isArray(serviceDayEntry?.dayTrips)
        ? serviceDayEntry.dayTrips
        : []
      : todayTrips;
  const activeSrvAssignMap = isFutureSrvDay
    ? new Map()
    : isHistoricalSrvDay
      ? serviceDayEntry && !serviceDayEntry.loading && activeSrvModel
        ? buildFlotaDayAssignments({
            model: activeSrvModel,
            schedSummary: activeSrvSchedSummary,
            trips: activeDayTrips,
            dayObs: activeDayObs,
            allCoches,
            allChoferes,
            dayKey: selectedServiceDayKey,
            isToday: false,
            nowSec: 26 * 3600,
            liveMatchByCoche: new Map()
          }).blockAssignMap
        : new Map()
      : blockAssignMap;

  // Build day-scoped Coches & Choferes for selectedServiceDayKey (never overwritten when working again on a newer day!)
  const buildDayRoster = () => {
    const carMap = new Map();
    const drvMap = new Map();
    const parseStampMs = (gpsStr, fallbackMs = 0) => parseGpsTimestampMs(gpsStr) || Number(fallbackMs) || 0;
    const drvKeyOf = (leg, name) => {
      const l = String(leg || '').trim().toUpperCase();
      if (l) return `leg:${l}`;
      const n = normDriverName(name);
      return n ? `name:${n}` : '';
    };
    const carMetaFallback = new Map();
    for (const c of allCoches) carMetaFallback.set(c.coche, c);
    const drvMetaFallback = new Map();
    for (const d of allChoferes) {
      const k = drvKeyOf(d.choferLegajo, d.choferNombre);
      if (k) drvMetaFallback.set(k, d);
    }

    const upsertCar = (rec) => {
      const num = String(rec.coche || '').trim();
      if (!num) return;
      const baseCar = carMetaFallback.get(num) || null;
      const seenAt = parseStampMs(rec.lastGps, rec.lastSeenAt);
      const prev = carMap.get(num);
      const driversList = prev ? [...prev.dayDrivers] : [];
      const dName = String(rec.lastChoferNombre || '').trim();
      const dLeg = String(rec.lastChoferLegajo || '').trim();
      if (dName && !driversList.some((x) => isSameDriver(x.legajo, x.nombre, dLeg, dName))) {
        driversList.push({ nombre: dName, legajo: dLeg, seenAt });
      }
      if (!prev) {
        carMap.set(num, {
          coche: num,
          esAdaptado: Boolean(rec.esAdaptado || baseCar?.esAdaptado),
          vistoHoy: !isHistoricalSrvDay,
          enLineaAhora: Boolean(!isHistoricalSrvDay && rec.enLineaAhora),
          serviceFinished: Boolean(!isHistoricalSrvDay && (rec.serviceFinished || baseCar?.serviceFinished)),
          finishedLabel: rec.finishedLabel || baseCar?.finishedLabel || '',
          finishedPlace: rec.finishedPlace || baseCar?.finishedPlace || '',
          finishedAtHHMM: rec.finishedAtHHMM || baseCar?.finishedAtHHMM || '',
          lastChoferNombre: dName,
          lastChoferLegajo: dLeg,
          dayDrivers: driversList,
          lastBandera: rec.lastBandera || '',
          lastGps: rec.lastGps || '',
          lastStopId: rec.lastStopId || '',
          lastLat: rec.lastLat ?? null,
          lastLng: rec.lastLng ?? null,
          lastDesvioSec: rec.lastDesvioSec || 0,
          lastDesvioRaw: rec.lastDesvioRaw || '',
          lastTripKey: rec.lastTripKey || '',
          lastServiceNum: Number(rec.lastServiceNum) || 0,
          lastTurnoIdx: Number(rec.lastTurnoIdx) || 0,
          lastSeenAt: seenAt,
          lastDayKey: selectedServiceDayKey
        });
      } else {
        prev.dayDrivers = driversList;
        prev.esAdaptado = Boolean(prev.esAdaptado || rec.esAdaptado);
        prev.enLineaAhora = Boolean(prev.enLineaAhora || (!isHistoricalSrvDay && rec.enLineaAhora));
        if (!isHistoricalSrvDay && rec.serviceFinished && !prev.enLineaAhora) {
          prev.serviceFinished = true;
          if (rec.finishedLabel) prev.finishedLabel = rec.finishedLabel;
          if (rec.finishedPlace) prev.finishedPlace = rec.finishedPlace;
          if (rec.finishedAtHHMM) prev.finishedAtHHMM = rec.finishedAtHHMM;
        }
        if (seenAt >= prev.lastSeenAt) {
          prev.lastSeenAt = seenAt;
          if (dName) {
            prev.lastChoferNombre = dName;
            if (dLeg) prev.lastChoferLegajo = dLeg;
          }
          if (rec.lastBandera) prev.lastBandera = rec.lastBandera;
          if (rec.lastGps) prev.lastGps = rec.lastGps;
          if (rec.lastStopId) prev.lastStopId = rec.lastStopId;
          if (rec.lastLat !== null && rec.lastLat !== undefined) prev.lastLat = rec.lastLat;
          if (rec.lastLng !== null && rec.lastLng !== undefined) prev.lastLng = rec.lastLng;
          if (rec.lastDesvioRaw) {
            prev.lastDesvioRaw = rec.lastDesvioRaw;
            prev.lastDesvioSec = rec.lastDesvioSec || 0;
          }
          if (rec.lastTripKey) prev.lastTripKey = rec.lastTripKey;
          if (rec.lastServiceNum) prev.lastServiceNum = Number(rec.lastServiceNum);
          if (rec.lastTurnoIdx) prev.lastTurnoIdx = Number(rec.lastTurnoIdx);
        } else {
          if (!prev.lastChoferNombre && dName) prev.lastChoferNombre = dName;
          if (!prev.lastChoferLegajo && dLeg) prev.lastChoferLegajo = dLeg;
          if (!prev.lastBandera && rec.lastBandera) prev.lastBandera = rec.lastBandera;
          if (!prev.lastGps && rec.lastGps) prev.lastGps = rec.lastGps;
          if (prev.lastLat === null && rec.lastLat !== null && rec.lastLat !== undefined) prev.lastLat = rec.lastLat;
          if (prev.lastLng === null && rec.lastLng !== null && rec.lastLng !== undefined) prev.lastLng = rec.lastLng;
          if (!prev.lastTripKey && rec.lastTripKey) prev.lastTripKey = rec.lastTripKey;
        }
      }
    };

    const upsertDriver = (rec) => {
      const dName = String(rec.choferNombre || '').trim();
      const dLeg = String(rec.choferLegajo || '').trim();
      const dk = drvKeyOf(dLeg, dName);
      if (!dk) return;
      const baseDrv = drvMetaFallback.get(dk) || null;
      const finalName = dName || baseDrv?.choferNombre || '';
      const finalLeg = dLeg || baseDrv?.choferLegajo || '';
      const coche = String(rec.lastCoche || '').trim();
      const seenAt = parseStampMs(rec.lastGps, rec.lastSeenAt);
      const prev = drvMap.get(dk);
      const carsList = prev ? [...prev.dayCars] : [];
      if (coche && !carsList.includes(coche)) carsList.push(coche);
      if (!prev) {
        drvMap.set(dk, {
          driverKey: dk,
          choferNombre: finalName,
          choferLegajo: finalLeg,
          lastCoche: coche,
          dayCars: carsList,
          lastEsAdaptado: Boolean(rec.lastEsAdaptado || (coche && carMetaFallback.get(coche)?.esAdaptado)),
          vistoHoy: !isHistoricalSrvDay,
          enLineaAhora: Boolean(!isHistoricalSrvDay && rec.enLineaAhora),
          serviceFinished: Boolean(!isHistoricalSrvDay && (rec.serviceFinished || baseDrv?.serviceFinished)),
          finishedLabel: rec.finishedLabel || baseDrv?.finishedLabel || '',
          finishedPlace: rec.finishedPlace || baseDrv?.finishedPlace || '',
          finishedAtHHMM: rec.finishedAtHHMM || baseDrv?.finishedAtHHMM || '',
          lastBandera: rec.lastBandera || '',
          lastGps: rec.lastGps || '',
          lastStopId: rec.lastStopId || '',
          lastLat: rec.lastLat ?? null,
          lastLng: rec.lastLng ?? null,
          lastDesvioSec: rec.lastDesvioSec || 0,
          lastDesvioRaw: rec.lastDesvioRaw || '',
          lastTripKey: rec.lastTripKey || '',
          lastServiceNum: Number(rec.lastServiceNum) || 0,
          lastTurnoIdx: Number(rec.lastTurnoIdx) || 0,
          lastSeenAt: seenAt,
          lastDayKey: selectedServiceDayKey
        });
      } else {
        prev.dayCars = carsList;
        if (!prev.choferLegajo && finalLeg) prev.choferLegajo = finalLeg;
        if (prev.choferNombre.startsWith('Legajo ') && finalName && !finalName.startsWith('Legajo ')) {
          prev.choferNombre = finalName;
        }
        prev.enLineaAhora = Boolean(prev.enLineaAhora || (!isHistoricalSrvDay && rec.enLineaAhora));
        if (!isHistoricalSrvDay && rec.serviceFinished && !prev.enLineaAhora) {
          prev.serviceFinished = true;
          if (rec.finishedLabel) prev.finishedLabel = rec.finishedLabel;
          if (rec.finishedPlace) prev.finishedPlace = rec.finishedPlace;
          if (rec.finishedAtHHMM) prev.finishedAtHHMM = rec.finishedAtHHMM;
        }
        if (seenAt >= prev.lastSeenAt) {
          prev.lastSeenAt = seenAt;
          if (coche) prev.lastCoche = coche;
          if (rec.lastEsAdaptado) prev.lastEsAdaptado = true;
          if (rec.lastBandera) prev.lastBandera = rec.lastBandera;
          if (rec.lastGps) prev.lastGps = rec.lastGps;
          if (rec.lastStopId) prev.lastStopId = rec.lastStopId;
          if (rec.lastLat !== null && rec.lastLat !== undefined) prev.lastLat = rec.lastLat;
          if (rec.lastLng !== null && rec.lastLng !== undefined) prev.lastLng = rec.lastLng;
          if (rec.lastDesvioRaw) {
            prev.lastDesvioRaw = rec.lastDesvioRaw;
            prev.lastDesvioSec = rec.lastDesvioSec || 0;
          }
          if (rec.lastTripKey) prev.lastTripKey = rec.lastTripKey;
          if (rec.lastServiceNum) prev.lastServiceNum = Number(rec.lastServiceNum);
          if (rec.lastTurnoIdx) prev.lastTurnoIdx = Number(rec.lastTurnoIdx);
        } else {
          if (!prev.lastCoche && coche) prev.lastCoche = coche;
          if (!prev.lastBandera && rec.lastBandera) prev.lastBandera = rec.lastBandera;
          if (!prev.lastGps && rec.lastGps) prev.lastGps = rec.lastGps;
          if (prev.lastLat === null && rec.lastLat !== null && rec.lastLat !== undefined) prev.lastLat = rec.lastLat;
          if (prev.lastLng === null && rec.lastLng !== null && rec.lastLng !== undefined) prev.lastLng = rec.lastLng;
          if (!prev.lastTripKey && rec.lastTripKey) prev.lastTripKey = rec.lastTripKey;
        }
      }
    };

    // 1) Seed from day-scoped fleet_daily_obs (permanent 7-day per-day archive!)
    for (const o of activeDayObs) {
      if (!o?.coche) continue;
      upsertCar({
        coche: o.coche,
        esAdaptado: o.esAdaptado,
        lastChoferNombre: o.choferNombre,
        lastChoferLegajo: o.choferLegajo,
        lastBandera: o.lastBandera,
        lastGps: o.lastGps,
        lastStopId: o.lastStopId,
        lastLat: o.lastLat,
        lastLng: o.lastLng,
        lastDesvioSec: o.lastDesvioSec,
        lastDesvioRaw: o.lastDesvioRaw,
        lastTripKey: o.lastTripKey,
        lastServiceNum: o.lastServiceNum,
        lastTurnoIdx: o.lastTurnoIdx,
        lastSeenAt: o.lastSeenAt
      });
      if (o.choferNombre || o.choferLegajo) {
        upsertDriver({
          choferNombre: o.choferNombre,
          choferLegajo: o.choferLegajo,
          lastCoche: o.coche,
          lastEsAdaptado: o.esAdaptado,
          lastBandera: o.lastBandera,
          lastGps: o.lastGps,
          lastStopId: o.lastStopId,
          lastLat: o.lastLat,
          lastLng: o.lastLng,
          lastDesvioSec: o.lastDesvioSec,
          lastDesvioRaw: o.lastDesvioRaw,
          lastTripKey: o.lastTripKey,
          lastServiceNum: o.lastServiceNum,
          lastTurnoIdx: o.lastTurnoIdx,
          lastSeenAt: o.lastSeenAt
        });
      }
    }

    // 2) Merge day-scoped trip_assignments (recovers Saturday/historical drivers even after they work again today!)
    for (const t of activeDayTrips) {
      if (!t?.coche) continue;
      const tr = activeSrvModel?.tripByKey?.get(t.tripKey) || null;
      const band = tr?.branch?.bandera || '';
      upsertCar({
        coche: t.coche,
        esAdaptado: t.esAdaptado,
        lastChoferNombre: t.choferNombre,
        lastChoferLegajo: t.choferLegajo,
        lastBandera: band,
        lastGps: t.ultimaGps,
        lastStopId: t.stopId,
        lastLat: t.lat,
        lastLng: t.lng,
        lastDesvioSec: t.desvioSec,
        lastDesvioRaw: t.desvioRaw,
        lastTripKey: t.tripKey,
        lastSeenAt: t.updatedAt
      });
      if (t.choferNombre || t.choferLegajo) {
        upsertDriver({
          choferNombre: t.choferNombre,
          choferLegajo: t.choferLegajo,
          lastCoche: t.coche,
          lastEsAdaptado: t.esAdaptado,
          lastBandera: band,
          lastGps: t.ultimaGps,
          lastStopId: t.stopId,
          lastLat: t.lat,
          lastLng: t.lng,
          lastDesvioSec: t.desvioSec,
          lastDesvioRaw: t.desvioRaw,
          lastTripKey: t.tripKey,
          lastSeenAt: t.updatedAt
        });
      }
    }

    // 3) Merge live/day-matching fleet_cars & fleet_drivers (live flags on Hoy + fallback for pre-dayObs days)
    for (const c of allCoches) {
      if (isHistoricalSrvDay ? c.lastDayKey !== selectedServiceDayKey : !c.vistoHoy) continue;
      upsertCar(c);
    }
    for (const d of allChoferes) {
      if (isHistoricalSrvDay ? d.lastDayKey !== selectedServiceDayKey : !d.vistoHoy) continue;
      upsertDriver(d);
    }

    // Sort day cars: En línea first (on Hoy), then most recent lastSeenAt, then numeric coche
    const cars = Array.from(carMap.values()).sort((a, b) => {
      if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
      if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
      return compareCocheNumericAsc(a.coche, b.coche);
    });
    // Sort day drivers: En línea first (on Hoy), then most recent lastSeenAt, then A-Z
    const drivers = Array.from(drvMap.values()).sort((a, b) => {
      if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
      if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
      return String(a.choferNombre || '').localeCompare(String(b.choferNombre || ''), 'es');
    });
    return { cars, drivers };
  };

  const dayRoster = srvDayLoading || isFutureSrvDay ? { cars: [], drivers: [] } : buildDayRoster();
  const scopeCoches = dayRoster.cars;
  const scopeChoferes = dayRoster.drivers;

  // Resolve service/turno metadata strictly against the SELECTED DAY's schedule & assignments
  const resolveDayCarMeta = (c) => {
    if (!isHistoricalSrvDay) return resolveCarMeta(c);
    if (!activeSrvModel) return null;
    for (const [bId, a] of activeSrvAssignMap.entries()) {
      if (a.coche !== c.coche) continue;
      const bi = activeSrvModel.blockInfoById?.get(bId);
      if (bi) {
        return {
          serviceNumber: bi.serviceNumber,
          turnoIndex: bi.turnoIndex,
          serviceTurnosCount: bi.serviceTurnosCount,
          shiftLaps: bi.shiftLaps,
          isCortado: Boolean(bi.isCortado),
          resumesFromCortado: Boolean(bi.resumesFromCortado),
          isRelevoEnLinea: Boolean(bi.isRelevoEnLinea),
          relevoFromPrev: Boolean(bi.relevoFromPrev),
          relevoToNext: Boolean(bi.relevoToNext),
          startPlace: bi.startPlace || '',
          endPlace: bi.endPlace || '',
          relevoPlace: bi.relevoPlace || '',
          prevRelevoPlace: bi.prevRelevoPlace || '',
          endSec: bi.endSec,
          startHHMM: formatSecHHMM(bi.startSec),
          endHHMM: formatSecHHMM(bi.endSec),
          blockInfo: bi
        };
      }
    }
    return c.lastTripKey ? resolveUnitScheduleMeta(activeSrvModel, { tripKey: c.lastTripKey }, 26 * 3600) : null;
  };

  const resolveDayDriverMeta = (d) => {
    if (!isHistoricalSrvDay) return resolveDriverMeta(d);
    if (!activeSrvModel) return null;
    for (const [bId, a] of activeSrvAssignMap.entries()) {
      if (!isSameDriver(d.choferLegajo, d.choferNombre, a.choferLegajo, a.choferNombre)) continue;
      const bi = activeSrvModel.blockInfoById?.get(bId);
      if (bi) {
        return {
          serviceNumber: bi.serviceNumber,
          turnoIndex: bi.turnoIndex,
          serviceTurnosCount: bi.serviceTurnosCount,
          shiftLaps: bi.shiftLaps,
          isCortado: Boolean(bi.isCortado),
          resumesFromCortado: Boolean(bi.resumesFromCortado),
          isRelevoEnLinea: Boolean(bi.isRelevoEnLinea),
          relevoFromPrev: Boolean(bi.relevoFromPrev),
          relevoToNext: Boolean(bi.relevoToNext),
          startPlace: bi.startPlace || '',
          endPlace: bi.endPlace || '',
          relevoPlace: bi.relevoPlace || '',
          prevRelevoPlace: bi.prevRelevoPlace || '',
          endSec: bi.endSec,
          startHHMM: formatSecHHMM(bi.startSec),
          endHHMM: formatSecHHMM(bi.endSec),
          blockInfo: bi
        };
      }
    }
    return d.lastTripKey ? resolveUnitScheduleMeta(activeSrvModel, { tripKey: d.lastTripKey }, 26 * 3600) : null;
  };

  const query = el.lineasFilterInput.value.trim().toLowerCase();
  const visibleCoches = query
    ? scopeCoches.filter((c) => {
        const m = resolveDayCarMeta(c);
        const srvTxt = m?.serviceNumber
          ? `servicio ${m.serviceNumber} ${m.startHHMM || ''} ${m.endHHMM || ''} ${m.startPlace || ''} ${m.endPlace || ''} ${m.relevoPlace || ''}`
          : '';
        const drvsTxt = (c.dayDrivers || []).map((x) => `${x.nombre} ${x.legajo}`).join(' ');
        return `${c.coche} ${c.lastChoferNombre || ''} ${c.lastChoferLegajo || ''} ${drvsTxt} ${c.lastBandera || ''} ${srvTxt}`
          .toLowerCase()
          .includes(query);
      })
    : scopeCoches;
  const visibleChoferes = query
    ? scopeChoferes.filter((d) => {
        const m = resolveDayDriverMeta(d);
        const srvTxt = m?.serviceNumber
          ? `servicio ${m.serviceNumber} ${m.startHHMM || ''} ${m.endHHMM || ''} ${m.startPlace || ''} ${m.endPlace || ''} ${m.relevoPlace || ''}`
          : '';
        const carsTxt = (d.dayCars || []).join(' ');
        return `${d.choferNombre || ''} ${d.choferLegajo || ''} ${d.lastCoche || ''} ${carsTxt} ${d.lastBandera || ''} ${srvTxt}`
          .toLowerCase()
          .includes(query);
      })
    : scopeChoferes;

  const allServices = Array.isArray(activeSrvSchedSummary?.services) ? activeSrvSchedSummary.services : [];
  const visibleServices = query
    ? allServices.filter((s) => {
        const turnosTxt = (s.turnos || [])
          .map((t) => {
            const a = activeSrvAssignMap.get(t.blockId);
            return `${formatSecHHMM(t.startSec)} ${formatSecHHMM(t.endSec)} ${t.startPlace || ''} ${t.endPlace || ''} ${t.relevoPlace || ''} ${a?.coche || ''} ${a?.choferNombre || ''}`;
          })
          .join(' ');
        return `servicio ${s.serviceNumber} ${turnosTxt}`.toLowerCase().includes(query);
      })
    : allServices;
  const rawDayNavInfo = formatServiceDayNavLabel(selectedServiceDayKey, todayKey);
  const effectiveLiveTipoLabel = (isHistoricalSrvDay ? activeSrvSchedSummary?.liveLabel : fv.schedSummary?.liveLabel) || '';
  const dayNavInfo = effectiveLiveTipoLabel
    ? { ...rawDayNavInfo, tipoLabel: effectiveLiveTipoLabel }
    : rawDayNavInfo;

  // Real historical summary metrics for past days across Coches, Choferes & Servicios
  let histTotalTurnos = 0;
  let histCoveredTurnos = 0;
  const histCarsSet = new Set(scopeCoches.map((c) => c.coche));
  const histDriversSet = new Set(scopeChoferes.map((d) => normDriverName(d.choferNombre)).filter(Boolean));
  if (isHistoricalSrvDay) {
    for (const s of allServices) {
      for (const t of s.turnos || []) {
        histTotalTurnos += 1;
        const a = activeSrvAssignMap.get(t.blockId);
        if (a && (a.coche || a.choferNombre)) {
          histCoveredTurnos += 1;
          if (a.coche) histCarsSet.add(String(a.coche).trim());
          if (a.choferNombre) histDriversSet.add(normDriverName(a.choferNombre));
        }
      }
    }
  }

  const freshLiveTs = Math.max(
    Number(meta.lastLiveAt) || 0,
    Number(meta.lastCronAt) || 0,
    Number(fv.lastSyncAt) || 0
  );
  const lastLiveClock = formatRosterClockArtWithSec(freshLiveTs);
  const servingOfflineCache = Boolean(
    state.isOffline ||
      (typeof navigator !== 'undefined' && navigator.onLine === false) ||
      fv.isOfflineCache ||
      (isHistoricalSrvDay && serviceDayEntry?.isOfflineCache)
  );
  const servingServerFallback = Boolean(
    !servingOfflineCache && (fv.isServerFallback || (isHistoricalSrvDay && serviceDayEntry?.isServerFallback))
  );
  let autoMetaText = '';
  if (isFutureSrvDay) {
    autoMetaText = srvDayLoading
      ? `Programado · ${dayNavInfo.main} · Cargando diagrama...`
      : `Programado · ${dayNavInfo.main} · ${allServices.length} ${allServices.length === 1 ? 'servicio' : 'servicios'} (${dayNavInfo.tipoLabel})`;
  } else if (isHistoricalSrvDay) {
    if (srvDayLoading) {
      autoMetaText = `Historial · ${dayNavInfo.main} · Cargando registros...`;
    } else if (histCoveredTurnos > 0 || histCarsSet.size > 0 || histDriversSet.size > 0) {
      const parts = [`Historial · ${dayNavInfo.main}`];
      if (histTotalTurnos > 0) parts.push(`${histCoveredTurnos}/${histTotalTurnos} turnos`);
      if (histCarsSet.size > 0) parts.push(`${histCarsSet.size} ${histCarsSet.size === 1 ? 'coche' : 'coches'}`);
      if (histDriversSet.size > 0) parts.push(`${histDriversSet.size} chof.`);
      if (servingOfflineCache) parts.push('Caché local');
      else if (servingServerFallback) parts.push('Respaldo local');
      autoMetaText = parts.join(' · ');
    } else {
      autoMetaText = `Historial · ${dayNavInfo.main} · ${allServices.length} ${allServices.length === 1 ? 'servicio' : 'servicios'} (${dayNavInfo.tipoLabel})${
        servingOfflineCache ? ' · Caché local' : servingServerFallback ? ' · Respaldo local' : ''
      }`;
    }
  } else if (servingOfflineCache) {
    autoMetaText = lastLiveClock
      ? `Sin conexión · Caché local (Act. ${lastLiveClock}) · Historial ${retentionDays}d`
      : `Sin conexión · Caché local · Historial ${retentionDays}d`;
  } else if (servingServerFallback) {
    autoMetaText = lastLiveClock
      ? `En vivo + respaldo local (Act. ${lastLiveClock}) · Historial ${retentionDays}d`
      : `En vivo + respaldo local · Historial ${retentionDays}d`;
  } else {
    autoMetaText = lastLiveClock
      ? `En vivo (cada ${REFRESH_INTERVAL_SEC}s) · Act. ${lastLiveClock} · Historial ${retentionDays}d`
      : `En vivo · Actualización automática cada ${REFRESH_INTERVAL_SEC}s · Historial ${retentionDays}d`;
  }

  const hoyCochesCount = allCoches.filter((c) => c.vistoHoy).length;
  const hoyChoferesCount = allChoferes.filter((d) => d.vistoHoy).length;
  const activeCount =
    fv.tab === 'coches' ? visibleCoches.length : fv.tab === 'choferes' ? visibleChoferes.length : visibleServices.length;

  const clickTargets = [];

  let listHtml = '';
  if (fv.tab === 'coches') {
    const resolveFlotaBandera = (latVal, lngVal, cocheId, srvMeta, fallbackBand) => {
      const la = parseFloat(latVal);
      const ln = parseFloat(lngVal);
      const lineBranches = activeSrvModel?.branches || model?.branches || state.routeBranchesCache.get(Number(linea.codigo)) || [];
      if (!Number.isNaN(la) && !Number.isNaN(ln) && (la !== 0 || ln !== 0) && lineBranches.length > 0) {
        const rec = !isHistoricalSrvDay && cocheId ? state.lastRealGpsByUnit.get(`${linea.codigo}-c${cocheId}`) : null;
        const picked = pickCityBusBranch(
          { rawLat: la, rawLng: ln, _matchedBranch: srvMeta?.trip?.branch || null },
          lineBranches,
          rec,
          null
        );
        if (picked?.branch?.bandera) return picked.branch.bandera;
      }
      return srvMeta?.trip?.branch?.bandera || fallbackBand || `Línea ${linea.descripcion}`;
    };
    if (srvDayLoading) {
      listHtml = `<div class="skeleton-card"></div><div class="skeleton-card"></div>`;
    } else if (srvDayError) {
      listHtml = `
        <div class="empty-state">
          <h3>No se pudo cargar ${escapeHtml(dayNavInfo.main)}</h3>
          <p>${escapeHtml(srvDayError)}</p>
          <button type="button" id="btn-srv-day-retry" class="secondary-action-btn">Reintentar</button>
        </div>
      `;
    } else if (visibleCoches.length === 0) {
      listHtml = `
        <div class="empty-state">
          <h3>${
            query
              ? 'Sin coches coincidentes'
              : isFutureSrvDay
                ? `Programado · ${escapeHtml(dayNavInfo.shortBadge)}`
                : `Sin coches registrados · ${escapeHtml(dayNavInfo.shortBadge)}`
          }</h3>
          <p>${
            query
              ? 'Probá con otro número de coche, servicio o apellido de chofer.'
              : isFutureSrvDay
                ? `Los coches de ${escapeHtml(dayNavInfo.main)} se registran automáticamente al iniciar el servicio. Mirá el diagrama completo en Servicios.`
                : isHistoricalSrvDay
                  ? `No quedaron registros de coches guardados para ${escapeHtml(dayNavInfo.main)}. Usá las flechas para recorrer los últimos ${retentionDays} días.`
                  : allCoches.length > 0
                    ? `Todavía no salieron unidades en el día de hoy. Tenés ${allCoches.length} coches en el historial de ${retentionDays} días.`
                    : `El sistema escanea automáticamente todas las líneas y guarda el registro diario por ${retentionDays} días.`
          }</p>
          ${!query && !isHistoricalSrvDay && !isFutureSrvDay && allCoches.length > 0 && maxDayOffset >= 1 ? `<button type="button" id="btn-flota-go-yesterday" class="secondary-action-btn">Ver actividad de ayer</button>` : ''}
        </div>
      `;
    } else {
      listHtml = `
        <ul class="flota-list" role="list" aria-label="Flota de coches de línea ${escapeHtml(linea.descripcion)}">
          ${visibleCoches
            .map((c) => {
              const seen = formatRosterSeenInfo(c.lastSeenAt, selectedServiceDayKey, todayKey);
              const isLiveNow = Boolean(!isHistoricalSrvDay && c.enLineaAhora);
              const isFinishedNow = Boolean(!isHistoricalSrvDay && !isLiveNow && c.serviceFinished);
              const badgeLabel = isLiveNow
                ? 'En línea'
                : isFinishedNow
                  ? c.finishedAtHHMM
                    ? `Fin ${c.finishedAtHHMM}`
                    : 'Finalizó'
                  : seen.badge;
              const srvMeta = resolveDayCarMeta(c);
              const realBanderaTxt = resolveFlotaBandera(c.lastLat, c.lastLng, c.coche, srvMeta, c.lastBandera);
              const dayDrvs = Array.isArray(c.dayDrivers) ? c.dayDrivers : [];
              const multiDriversHtml =
                dayDrvs.length > 1
                  ? `Choferes: ${dayDrvs
                      .map((x) => `<strong>${escapeHtml(x.nombre)}</strong>${x.legajo ? ` <span class="legajo-chip">${escapeHtml(x.legajo)}</span>` : ''}`)
                      .join(' · ')}`
                  : c.lastChoferNombre
                    ? `${isLiveNow ? 'Chofer' : 'Chofer'}: <strong>${escapeHtml(c.lastChoferNombre)}</strong>${c.lastChoferLegajo ? ` <span class="legajo-chip">${escapeHtml(c.lastChoferLegajo)}</span>` : ''}`
                    : 'Chofer s/d';
              const targetIdx = clickTargets.length;
              clickTargets.push({
                codLinea: linea.codigo,
                lineName: linea.descripcion,
                coche: c.coche,
                choferNombre: c.lastChoferNombre || '',
                choferLegajo: c.lastChoferLegajo || '',
                esAdaptado: Boolean(c.esAdaptado),
                lat: c.lastLat,
                lng: c.lastLng,
                bandera: realBanderaTxt,
                lastGps: c.lastGps || '',
                lastStopId: c.lastStopId || '',
                desvioRaw: c.lastDesvioRaw || '',
                desvioSec: c.lastDesvioSec || 0,
                enLineaAhora: isLiveNow,
                lastSeenLabel: seen.whenShort,
                serviceMeta: srvMeta,
                entityType: 'coche'
              });
              const srParts = [
                `Coche ${c.coche}${c.esAdaptado ? ', unidad adaptada' : ''}`,
                isLiveNow
                  ? `en línea ahora, visto ${seen.whenSpoken}`
                  : isFinishedNow
                    ? `servicio finalizado${c.finishedPlace ? ` en ${c.finishedPlace}` : ''}, visto ${seen.whenSpoken}`
                    : seen.isToday
                      ? `en servicio hoy, visto ${seen.whenSpoken}`
                      : `visto ${seen.whenSpoken}`,
                formatServiceSpoken(srvMeta, isLiveNow),
                dayDrvs.length > 0
                  ? `chofer: ${dayDrvs.map((x) => x.nombre).join(', ')}`
                  : 'chofer sin datos',
                'Tocá para ver en el mapa'
              ].filter(Boolean);
              const isCarFav = Boolean(uiExtras?.isEntityFavorite('coche', c.coche));
              return `
                <li class="flota-row flota-row-clickable ${isLiveNow ? 'is-live' : seen.isToday ? 'is-today' : 'is-recent'}" style="--line-color:${color}">
                  <button type="button" class="flota-row-btn" data-locate-idx="${targetIdx}" aria-label="${escapeHtml(srParts.join('. '))}">
                    <div class="flota-row-visual" aria-hidden="true">
                      <div class="flota-row-head">
                        <div class="flota-row-primary">
                          <span class="flota-coche-title">#${escapeHtml(c.coche)}</span>
                          ${c.esAdaptado ? `<span class="adapted-icon-badge" title="Unidad adaptada">♿</span>` : ''}
                        </div>
                        <span class="flota-status-pill ${isLiveNow ? 'is-live' : seen.isToday ? 'is-today' : 'is-recent'}">${escapeHtml(badgeLabel)}</span>
                      </div>
                      ${formatServiceLineHtml(srvMeta, isLiveNow, !isLiveNow)}
                      <div class="flota-row-sub">
                        <span>${multiDriversHtml}</span>
                      </div>
                      <div class="flota-row-foot">
                        <span class="flota-bandera-txt">${escapeHtml(formatBanderaName(realBanderaTxt))}</span>
                        <span class="flota-map-cue">${escapeHtml(seen.whenShort)} · Mapa ›</span>
                      </div>
                    </div>
                  </button>
                  <div class="fleet-roster-actions-inline" style="padding:0 12px 8px;justify-content:flex-end">
                    <button type="button" class="mini-pill-btn btn-flota-profile" data-ent-type="coche" data-ent-id="${escapeHtml(c.coche)}" data-ent-line="${escapeHtml(linea.descripcion)}" data-ent-cod="${linea.codigo}" title="Ver ficha histórica de 14 días en todas las líneas">Ficha 14d</button>
                    <button type="button" class="mini-pill-btn btn-flota-fav ${isCarFav ? 'is-active' : ''}" data-ent-type="coche" data-ent-id="${escapeHtml(c.coche)}" data-ent-label="Coche #${escapeHtml(c.coche)}" data-ent-line="${escapeHtml(linea.descripcion)}" data-ent-cod="${linea.codigo}" title="${isCarFav ? 'Quitar de favoritos' : 'Seguir en Favoritos'}">${isCarFav ? '★ Favorito' : '☆ Seguir'}</button>
                  </div>
                </li>
              `;
            })
            .join('')}
        </ul>
      `;
    }
  } else if (fv.tab === 'choferes') {
    const resolveFlotaBandera = (latVal, lngVal, cocheId, srvMeta, fallbackBand) => {
      const la = parseFloat(latVal);
      const ln = parseFloat(lngVal);
      const lineBranches = activeSrvModel?.branches || model?.branches || state.routeBranchesCache.get(Number(linea.codigo)) || [];
      if (!Number.isNaN(la) && !Number.isNaN(ln) && (la !== 0 || ln !== 0) && lineBranches.length > 0) {
        const rec = !isHistoricalSrvDay && cocheId ? state.lastRealGpsByUnit.get(`${linea.codigo}-c${cocheId}`) : null;
        const picked = pickCityBusBranch(
          { rawLat: la, rawLng: ln, _matchedBranch: srvMeta?.trip?.branch || null },
          lineBranches,
          rec,
          null
        );
        if (picked?.branch?.bandera) return picked.branch.bandera;
      }
      return srvMeta?.trip?.branch?.bandera || fallbackBand || `Línea ${linea.descripcion}`;
    };
    if (srvDayLoading) {
      listHtml = `<div class="skeleton-card"></div><div class="skeleton-card"></div>`;
    } else if (srvDayError) {
      listHtml = `
        <div class="empty-state">
          <h3>No se pudo cargar ${escapeHtml(dayNavInfo.main)}</h3>
          <p>${escapeHtml(srvDayError)}</p>
          <button type="button" id="btn-srv-day-retry" class="secondary-action-btn">Reintentar</button>
        </div>
      `;
    } else if (visibleChoferes.length === 0) {
      listHtml = `
        <div class="empty-state">
          <h3>${
            query
              ? 'Sin choferes coincidentes'
              : isFutureSrvDay
                ? `Programado · ${escapeHtml(dayNavInfo.shortBadge)}`
                : `Sin choferes registrados · ${escapeHtml(dayNavInfo.shortBadge)}`
          }</h3>
          <p>${
            query
              ? 'Probá con otro nombre, legajo, servicio o número de coche.'
              : isFutureSrvDay
                ? `Los choferes de ${escapeHtml(dayNavInfo.main)} se asignan automáticamente al iniciar cada turno. Mirá los horarios en Servicios.`
                : isHistoricalSrvDay
                  ? `No quedaron registros de choferes guardados para ${escapeHtml(dayNavInfo.main)}. Usá las flechas para recorrer los últimos ${retentionDays} días.`
                  : allChoferes.length > 0
                    ? `Todavía no salieron unidades en el día de hoy. Tenés ${allChoferes.length} choferes en el historial de ${retentionDays} días.`
                    : `El sistema guarda automáticamente la actividad diaria de cada chofer durante ${retentionDays} días.`
          }</p>
          ${!query && !isHistoricalSrvDay && !isFutureSrvDay && allChoferes.length > 0 && maxDayOffset >= 1 ? `<button type="button" id="btn-flota-go-yesterday" class="secondary-action-btn">Ver actividad de ayer</button>` : ''}
        </div>
      `;
    } else {
      listHtml = `
        <ul class="flota-list" role="list" aria-label="Choferes de línea ${escapeHtml(linea.descripcion)}">
          ${visibleChoferes
            .map((d) => {
              const seen = formatRosterSeenInfo(d.lastSeenAt, selectedServiceDayKey, todayKey);
              const isLiveNow = Boolean(!isHistoricalSrvDay && d.enLineaAhora);
              const isFinishedNow = Boolean(!isHistoricalSrvDay && !isLiveNow && d.serviceFinished);
              const badgeLabel = isLiveNow
                ? 'En línea'
                : isFinishedNow
                  ? d.finishedAtHHMM
                    ? `Fin ${d.finishedAtHHMM}`
                    : 'Finalizó'
                  : seen.badge;
              const srvMeta = resolveDayDriverMeta(d);
              const realBanderaTxt = resolveFlotaBandera(d.lastLat, d.lastLng, d.lastCoche, srvMeta, d.lastBandera);
              const dayCars = Array.isArray(d.dayCars) && d.dayCars.length > 0 ? d.dayCars : d.lastCoche ? [d.lastCoche] : [];
              const carsLabelHtml =
                dayCars.length > 1
                  ? `Coches: ${dayCars.map((num) => `<strong>#${escapeHtml(num)}</strong>`).join(' · ')}`
                  : `${isLiveNow ? 'Coche actual' : 'Coche'}: <strong>#${escapeHtml(d.lastCoche || '—')}</strong>${d.lastEsAdaptado ? ' <span class="adapted-icon-badge">♿</span>' : ''}`;
              const targetIdx = clickTargets.length;
              clickTargets.push({
                codLinea: linea.codigo,
                lineName: linea.descripcion,
                coche: d.lastCoche || '',
                choferNombre: d.choferNombre || '',
                choferLegajo: d.choferLegajo || '',
                esAdaptado: Boolean(d.lastEsAdaptado),
                lat: d.lastLat,
                lng: d.lastLng,
                bandera: realBanderaTxt,
                lastGps: d.lastGps || '',
                lastStopId: d.lastStopId || '',
                desvioRaw: d.lastDesvioRaw || '',
                desvioSec: d.lastDesvioSec || 0,
                enLineaAhora: isLiveNow,
                lastSeenLabel: seen.whenShort,
                serviceMeta: srvMeta,
                entityType: 'chofer'
              });
              const srParts = [
                `Chofer ${d.choferNombre}${d.choferLegajo ? `, legajo ${d.choferLegajo}` : ''}`,
                isLiveNow
                  ? 'en línea ahora'
                  : isFinishedNow
                    ? `${d.finishedLabel || 'servicio finalizado'}${d.finishedPlace ? ` en ${d.finishedPlace}` : ''}`
                    : seen.whenSpoken,
                formatServiceSpoken(srvMeta, isLiveNow),
                dayCars.length > 0
                  ? `${isLiveNow ? 'en el coche' : 'coche'} ${dayCars.join(', ')}${d.lastEsAdaptado ? ', unidad adaptada' : ''}`
                  : 'coche sin datos',
                'Tocá para ver en el mapa'
              ].filter(Boolean);
              const drvId = String(d.choferLegajo || d.choferNombre || '').trim();
              const isDrvFav = Boolean(drvId && uiExtras?.isEntityFavorite('chofer', drvId));
              return `
                <li class="flota-row flota-row-clickable ${isLiveNow ? 'is-live' : seen.isToday ? 'is-today' : 'is-recent'}" style="--line-color:${color}">
                  <button type="button" class="flota-row-btn" data-locate-idx="${targetIdx}" aria-label="${escapeHtml(srParts.join('. '))}">
                    <div class="flota-row-visual" aria-hidden="true">
                      <div class="flota-row-head">
                        <div class="flota-row-primary">
                          <span class="flota-driver-title">${escapeHtml(d.choferNombre)}</span>
                          ${d.choferLegajo ? `<span class="legajo-chip">${escapeHtml(d.choferLegajo)}</span>` : ''}
                        </div>
                        <span class="flota-status-pill ${isLiveNow ? 'is-live' : seen.isToday ? 'is-today' : 'is-recent'}">${escapeHtml(badgeLabel)}</span>
                      </div>
                      ${formatServiceLineHtml(srvMeta, isLiveNow, !isLiveNow)}
                      <div class="flota-row-sub">
                        <span class="flota-last-coche">${carsLabelHtml}</span>
                      </div>
                      <div class="flota-row-foot">
                        <span class="flota-bandera-txt">${escapeHtml(formatBanderaName(realBanderaTxt))}</span>
                        <span class="flota-map-cue">${escapeHtml(seen.whenShort)} · Mapa ›</span>
                      </div>
                    </div>
                  </button>
                  ${
                    drvId
                      ? `<div class="fleet-roster-actions-inline" style="padding:0 12px 8px;justify-content:flex-end">
                          <button type="button" class="mini-pill-btn btn-flota-profile" data-ent-type="chofer" data-ent-id="${escapeHtml(drvId)}" data-ent-line="${escapeHtml(linea.descripcion)}" data-ent-cod="${linea.codigo}" title="Ver ficha histórica de 14 días en todas las líneas">Ficha 14d</button>
                          <button type="button" class="mini-pill-btn btn-flota-fav ${isDrvFav ? 'is-active' : ''}" data-ent-type="chofer" data-ent-id="${escapeHtml(drvId)}" data-ent-label="${escapeHtml(d.choferNombre || drvId)}" data-ent-sub="${d.choferLegajo ? `Legajo ${escapeHtml(d.choferLegajo)}` : ''}" data-ent-line="${escapeHtml(linea.descripcion)}" data-ent-cod="${linea.codigo}" title="${isDrvFav ? 'Quitar de favoritos' : 'Seguir en Favoritos'}">${isDrvFav ? '★ Favorito' : '☆ Seguir'}</button>
                        </div>`
                      : ''
                  }
                </li>
              `;
            })
            .join('')}
        </ul>
      `;
    }
  } else {
    // TAB 3: SERVICIOS — Start/end schedule per service & turno + 7-day historical shift browser
    if (srvDayLoading) {
      listHtml = `<div class="skeleton-card"></div><div class="skeleton-card"></div>`;
    } else if (srvDayError) {
      listHtml = `
        <div class="empty-state">
          <h3>No se pudo cargar ${escapeHtml(dayNavInfo.main)}</h3>
          <p>${escapeHtml(srvDayError)}</p>
          <button type="button" id="btn-srv-day-retry" class="secondary-action-btn">Reintentar</button>
        </div>
      `;
    } else if (visibleServices.length === 0) {
      listHtml = `
        <div class="empty-state">
          <h3>${query ? 'Sin servicios coincidentes' : 'Sin horarios programados'}</h3>
          <p>${query ? 'Probá con otro número de servicio, horario, coche o chofer.' : `Esta línea no tiene grilla horaria fija publicada para ${dayNavInfo.tipoLabel}.`}</p>
        </div>
      `;
    } else {
      const assignedCount = activeSrvAssignMap.size;
      const histNoticeHtml = isFutureSrvDay
        ? `<div class="srv-hist-note">Diagrama programado para ${escapeHtml(dayNavInfo.main)} (${escapeHtml(dayNavInfo.tipoLabel)}) · Los coches y choferes se completan al iniciar el servicio.</div>`
        : isHistoricalSrvDay && assignedCount === 0
          ? `<div class="srv-hist-note">Sin registros guardados para ${escapeHtml(dayNavInfo.main)} · Mostrando diagrama programado (${escapeHtml(dayNavInfo.tipoLabel)}).</div>`
          : '';
      listHtml = `
        ${histNoticeHtml}
        <ul class="flota-list" role="list" aria-label="Servicios y horarios de línea ${escapeHtml(linea.descripcion)}, ${escapeHtml(dayNavInfo.main)}">
          ${visibleServices
            .map((s) => {
              const sTurnos = Array.isArray(s.turnos) ? s.turnos : [];
              const fullDaySpan =
                sTurnos.length > 0
                  ? `${formatScheduledSec(sTurnos[0].startSec)}–${formatScheduledSec(sTurnos[sTurnos.length - 1].endSec)}`
                  : '';
              const turnosHtml = sTurnos
                .map((t) => {
                  const startHH = formatScheduledSec(t.startSec);
                  const endHH = formatScheduledSec(t.endSec);
                  const assign = activeSrvAssignMap.get(t.blockId) || null;
                  const turnoBlockInfo = activeSrvModel?.blockInfoById?.get(t.blockId) || t;
                  const turnoComp =
                    !isHistoricalSrvDay && assign
                      ? evaluateServiceCompletionStatus(assign, activeSrvModel || model, nowSec, {
                          entityType: t.relevoToNext ? 'chofer' : 'coche',
                          blockInfo: turnoBlockInfo
                        })
                      : null;
                  const isLiveNow = !isHistoricalSrvDay && Boolean(assign?.enLineaAhora) && !turnoComp?.finished;
                  const isTurnoFinished = !isHistoricalSrvDay && !isLiveNow && Boolean(turnoComp?.finished);
                  const regimeTxt = t.isCortado ? 'Cortado' : t.isRelevoEnLinea ? 'Relevo' : 'Corrido';
                  const lapsTxt = t.shiftLaps ? formatShiftLaps(t.shiftLaps) : '';
                  const tPlaces = describeTurnoPlaces(t, sTurnos.length);
                  const placesRowHtml = tPlaces.textHtml
                    ? `<div class="srv-turno-places">${tPlaces.textHtml}</div>`
                    : '';
                  const lapLiveTxt =
                    isLiveNow && assign?.lapNumber
                      ? `Vta ${formatLapNumber(assign.lapNumber)}${t.shiftLaps ? `/${formatLapNumber(t.shiftLaps)}` : ''}`
                      : '';
                  let assignHtml = `<span class="srv-turno-unassigned">${
                    isFutureSrvDay ? 'Programado' : isHistoricalSrvDay ? 'Sin registro' : 'Sin registro hoy'
                  }</span>`;
                  let btnOpen = `<div class="srv-turno-row">`;
                  let btnClose = `</div>`;

                  if (assign) {
                    const drvLabel = assign.choferNombre
                      ? ` · ${escapeHtml(assign.choferNombre)}`
                      : '';
                    if (isHistoricalSrvDay) {
                      assignHtml = `
                        <span class="srv-turno-assigned">
                          <strong>#${escapeHtml(assign.coche)}</strong>${drvLabel}
                        </span>
                        <span class="flota-status-pill is-recent">${escapeHtml(dayNavInfo.shortBadge)}</span>
                      `;
                    } else {
                      const targetIdx = clickTargets.length;
                      const snappedLat =
                        turnoComp?.finished && turnoComp.snapToTerminal && Number.isFinite(turnoComp.terminalLat)
                          ? turnoComp.terminalLat
                          : assign.lat;
                      const snappedLng =
                        turnoComp?.finished && turnoComp.snapToTerminal && Number.isFinite(turnoComp.terminalLng)
                          ? turnoComp.terminalLng
                          : assign.lng;
                      clickTargets.push({
                        codLinea: linea.codigo,
                        lineName: linea.descripcion,
                        coche: assign.coche,
                        choferNombre: assign.choferNombre,
                        choferLegajo: assign.choferLegajo,
                        esAdaptado: assign.esAdaptado,
                        lat: snappedLat,
                        lng: snappedLng,
                        bandera: assign.bandera,
                        lastGps: assign.lastGps,
                        lastStopId: assign.lastStopId,
                        desvioRaw: assign.desvioRaw,
                        desvioSec: assign.desvioSec,
                        enLineaAhora: isLiveNow,
                        lastSeenLabel: isLiveNow ? 'En línea' : isTurnoFinished ? 'Finalizó' : 'Hoy',
                        entityType: t.relevoToNext && assign.choferNombre ? 'chofer' : 'coche',
                        serviceMeta: {
                          blockId: t.blockId,
                          blockInfo: turnoBlockInfo,
                          serviceNumber: s.serviceNumber,
                          turnoIndex: t.turnoIndex,
                          serviceTurnosCount: sTurnos.length,
                          lapNumber: assign.lapNumber,
                          shiftLaps: t.shiftLaps,
                          isCortado: t.isCortado,
                          resumesFromCortado: Boolean(t.resumesFromCortado),
                          isRelevoEnLinea: t.isRelevoEnLinea,
                          relevoFromPrev: Boolean(t.relevoFromPrev),
                          relevoToNext: Boolean(t.relevoToNext),
                          startPlace: t.startPlace || '',
                          endPlace: t.endPlace || '',
                          relevoPlace: t.relevoPlace || '',
                          prevRelevoPlace: t.prevRelevoPlace || '',
                          endSec: t.endSec,
                          startHHMM: startHH,
                          endHHMM: endHH
                        }
                      });
                      assignHtml = `
                        <span class="srv-turno-assigned">
                          <strong>#${escapeHtml(assign.coche)}</strong>${drvLabel}
                        </span>
                        <span class="flota-status-pill ${isLiveNow ? 'is-live' : 'is-today'}">${escapeHtml(
                          isLiveNow
                            ? lapLiveTxt
                              ? `En línea · ${lapLiveTxt}`
                              : 'En línea'
                            : isTurnoFinished
                              ? 'Finalizó · Mapa ›'
                              : 'Hoy · Mapa ›'
                        )}</span>
                      `;
                      const srLbl = `Servicio ${s.serviceNumber}, Turno ${t.turnoIndex} de ${startHH} a ${endHH}, ${lapsTxt}${
                        tPlaces.spoken ? `, ${tPlaces.spoken}` : ''
                      }. Coche ${assign.coche}${
                        assign.choferNombre ? `, chofer ${assign.choferNombre}` : ''
                      }${isLiveNow ? ', en línea ahora' : isTurnoFinished ? ', finalizado' : ''}. Tocá para ver en el mapa.`;
                      btnOpen = `<button type="button" class="srv-turno-row is-clickable ${isLiveNow ? 'is-live' : ''}" data-locate-idx="${targetIdx}" aria-label="${escapeHtml(srLbl)}">`;
                      btnClose = `</button>`;
                    }
                  }

                  const lapsBtnHtml = `
                    <div style="display:flex;justify-content:flex-end;margin-top:4px">
                      <button type="button" class="btn-turno-laps" data-turno-block-id="${escapeHtml(t.blockId || '')}" data-turno-srv="${s.serviceNumber}" data-turno-idx="${t.turnoIndex}" title="Ver salidas, llegadas de cada cabecera y duración de cada vuelta">⏱ Vueltas y cabeceras T${t.turnoIndex}</button>
                    </div>
                  `;

                  return `
                    <div class="srv-turno-entry">
                      ${btnOpen}
                        <div class="srv-turno-top">
                          <span class="srv-turno-time">T${t.turnoIndex} · <strong>${escapeHtml(startHH)} – ${escapeHtml(endHH)}</strong></span>
                          <span class="srv-turno-meta">${escapeHtml([lapsTxt, regimeTxt].filter(Boolean).join(' · '))}</span>
                        </div>
                        ${placesRowHtml}
                        <div class="srv-turno-bottom">
                          ${assignHtml}
                        </div>
                      ${btnClose}
                      ${lapsBtnHtml}
                    </div>
                  `;
                })
                .join('');

              return `
                <li class="flota-row flota-srv-card" style="--line-color:${color}">
                  <div class="flota-srv-card-head">
                    <span class="flota-coche-title">Servicio ${s.serviceNumber}</span>
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                      <span class="mono-meta">${sTurnos.length} ${sTurnos.length === 1 ? 'turno' : 'turnos'}${
                        fullDaySpan ? ` · ${escapeHtml(fullDaySpan)}` : ''
                      }</span>
                      ${!isHistoricalSrvDay ? `<button type="button" class="mini-pill-btn btn-board-srv" data-board-srv="${s.serviceNumber}" style="border-color:rgba(16,185,129,0.5);color:#34d399" title="Subir como pasajero o chofer en este servicio (funciona también offline / sin GPS)">🚌 Subir</button>` : ''}
                      <button type="button" class="mini-pill-btn btn-share-srv" data-share-srv="${s.serviceNumber}" title="Compartir resumen de este servicio por WhatsApp">Compartir</button>
                    </div>
                  </div>
                  <div class="srv-turnos-stack">
                    ${turnosHtml}
                  </div>
                </li>
              `;
            })
            .join('')}
        </ul>
      `;
    }
  }

  const sched = fv.schedSummary;
  const cap = data.capacity || null;
  const sanitizedActiveCars = allCoches.filter((c) => c.enLineaAhora).length;
  const activeNowCount =
    allCoches.length > 0
      ? sanitizedActiveCars
      : typeof cap?.activeNow === 'number'
        ? cap.activeNow
        : 0;
  const peakSimultaneousToday =
    typeof cap?.peakSimultaneousToday === 'number' && cap.peakSimultaneousToday > 0
      ? cap.peakSimultaneousToday
      : Math.max(activeNowCount, Math.min(hoyCochesCount, sched?.totalServices || hoyCochesCount));
  const replacementSwapsToday =
    typeof cap?.replacementSwapsToday === 'number'
      ? cap.replacementSwapsToday
      : Math.max(0, hoyCochesCount - peakSimultaneousToday);
  const learnedTypicalToday = Number(cap?.learnedTypicalToday) || 0;

  let crossCardHtml = '';
  if (isHistoricalSrvDay) {
    const histSched = activeSrvSchedSummary;
    const histTotal = histSched?.totalServices || allServices.length || 0;
    const histSchedVal =
      histTotal > 0 ? `${histTotal} ${histTotal === 1 ? 'servicio' : 'servicios'}` : 'Sin horario fijo';
    const histSchedSub =
      histTotal > 0
        ? histSched?.cortadosCount > 0
          ? `${histSched.corridosCount} corridos · ${histSched.cortadosCount} cortados`
          : `${histTotal === 1 ? 'Turno continuo' : 'Todos corridos'}${
              histSched?.relevoEnLineaCount > 0 ? ` · ${histSched.relevoEnLineaCount} c/ relevo` : ''
            }`
        : `Diagrama ${dayNavInfo.tipoLabel}`;
    const rightCellLabel = isFutureSrvDay
      ? `Estado · ${dayNavInfo.shortBadge}`
      : `Registrado · ${dayNavInfo.shortBadge}`;
    const histObsVal = srvDayLoading
      ? 'Cargando...'
      : isFutureSrvDay
        ? 'Programado'
        : histTotalTurnos > 0
          ? `${histCoveredTurnos}/${histTotalTurnos} turnos`
          : `${histCarsSet.size} ${histCarsSet.size === 1 ? 'coche' : 'coches'}`;
    const histObsSub = srvDayLoading
      ? isFutureSrvDay
        ? 'Cargando horarios programados'
        : 'Consultando registros del servidor'
      : isFutureSrvDay
        ? 'Coches y choferes al iniciar el servicio'
        : histCarsSet.size > 0 || histDriversSet.size > 0
          ? `${histCarsSet.size} ${histCarsSet.size === 1 ? 'coche' : 'coches'} · ${histDriversSet.size} ${histDriversSet.size === 1 ? 'chofer' : 'choferes'} registrados`
          : 'Sin observaciones guardadas ese día';
    crossCardHtml = `
      <div class="flota-cross-card" role="region" aria-label="${isFutureSrvDay ? 'Resumen programado del día seleccionado' : 'Resumen histórico del día seleccionado'}">
        <div class="flota-cross-cell">
          <span class="flota-cross-label">Programado · ${escapeHtml(activeSrvSchedSummary?.liveLabel || dayNavInfo.tipoLabel)}</span>
          <span class="flota-cross-val">${escapeHtml(histSchedVal)}</span>
          <span class="flota-cross-sub">${escapeHtml(histSchedSub)}</span>
        </div>
        <div class="flota-cross-cell">
          <span class="flota-cross-label">${escapeHtml(rightCellLabel)}</span>
          <span class="flota-cross-val">${escapeHtml(histObsVal)}</span>
          <span class="flota-cross-sub">${escapeHtml(histObsSub)}</span>
        </div>
      </div>
    `;
  } else if ((sched && sched.totalServices > 0) || hoyCochesCount > 0 || learnedTypicalToday > 0) {
    const tipoKey = sched?.tipoDia || cap?.tipoDia || getArgentinaTodayTipo();
    const tipoLabel =
      sched?.liveLabel ||
      (tipoKey === 'domingo' ? 'Domingo' : tipoKey === 'sabado' ? 'Sábado' : String(tipoKey).startsWith('live_') ? 'Horario especial' : tipoKey === 'vacaciones' ? 'Vacaciones' : 'Lun–Vie');
    const schedTotal = sched?.totalServices || 0;
    const schedVal =
      schedTotal > 0
        ? `${schedTotal} ${schedTotal === 1 ? 'servicio' : 'servicios'}`
        : learnedTypicalToday > 0
          ? `${learnedTypicalToday} ${learnedTypicalToday === 1 ? 'coche típico' : 'coches típicos'}`
          : 'Sin horario fijo';

    let schedSub = '';
    if (schedTotal > 0) {
      const baseRegime =
        sched.cortadosCount > 0
          ? `${sched.corridosCount} corridos · ${sched.cortadosCount} cortados${
              sched.middayValleyCount < schedTotal ? ` · valle ${sched.middayValleyCount}` : ''
            }`
          : `${schedTotal === 1 ? 'Turno continuo' : 'Todos corridos'}${
              sched.relevoEnLineaCount > 0 ? ` · ${sched.relevoEnLineaCount} c/ relevo` : ''
            }`;
      let deltaTag = '';
      const compareRef = peakSimultaneousToday > 0 ? peakSimultaneousToday : learnedTypicalToday;
      if (compareRef > 0) {
        const diff = compareRef - schedTotal;
        if (diff === 0 && peakSimultaneousToday > 0) {
          deltaTag = ' · Flota completa';
        } else if (diff > 0) {
          deltaTag = ` · +${diff} refuerzo detectado`;
        } else if (diff < 0 && learnedTypicalToday > 0 && learnedTypicalToday < schedTotal && (cap?.sampleDaysForTipo || 0) >= 2) {
          deltaTag = ` · Típico real: ${learnedTypicalToday}`;
        }
      }
      schedSub = `${baseRegime}${deltaTag}`;
    } else {
      schedSub = 'Aprendido por escaneo automático';
    }

    const obsVal =
      peakSimultaneousToday > 0
        ? `${peakSimultaneousToday} ${peakSimultaneousToday === 1 ? 'simultáneo' : 'simultáneos'} hoy`
        : `${hoyCochesCount} ${hoyCochesCount === 1 ? 'coche' : 'coches'} hoy`;

    const obsSubParts = [];
    if (activeNowCount > 0) {
      obsSubParts.push(`${activeNowCount} en línea ahora`);
    }
    if (replacementSwapsToday > 0) {
      obsSubParts.push(
        `${hoyCochesCount} internos (${replacementSwapsToday} ${replacementSwapsToday === 1 ? 'reemplazo' : 'reemplazos'})`
      );
    } else if (peakSimultaneousToday > 0 && hoyCochesCount !== peakSimultaneousToday) {
      obsSubParts.push(`${hoyCochesCount} vistos hoy`);
    }
    if (learnedTypicalToday > 0 && learnedTypicalToday !== peakSimultaneousToday) {
      obsSubParts.push(`típico ${learnedTypicalToday}`);
    }
    obsSubParts.push(`${allCoches.length} en ${retentionDays}d · ${allChoferes.length} chof.`);
    const obsSub = obsSubParts.join(' · ');

    const srCross = `Programación ${tipoLabel}: ${schedVal}, ${schedSub.replace(/·/g, ',')}. Detectado en tiempo real por el sistema: ${obsVal}, ${obsSub.replace(/·/g, ',')}.`;
    crossCardHtml = `
      <div class="flota-cross-card" role="region" aria-label="Cruce de servicios programados y flota simultánea real">
        <span class="sr-only">${escapeHtml(srCross)}</span>
        <div class="flota-cross-cell" aria-hidden="true">
          <span class="flota-cross-label">Programado · ${escapeHtml(tipoLabel)}</span>
          <span class="flota-cross-val">${escapeHtml(schedVal)}</span>
          <span class="flota-cross-sub">${escapeHtml(schedSub)}</span>
        </div>
        <div class="flota-cross-cell" aria-hidden="true">
          <span class="flota-cross-label">Flota real · Sistema</span>
          <span class="flota-cross-val">${escapeHtml(obsVal)}</span>
          <span class="flota-cross-sub">${escapeHtml(obsSub)}</span>
        </div>
      </div>
    `;
  }

  const canGoPrevDay = serviceDayOffset < maxDayOffset;
  const canGoNextDay = serviceDayOffset > minDayOffset;
  const dayUnitLabel =
    fv.tab === 'coches'
      ? `${activeCount} ${activeCount === 1 ? 'coche' : 'coches'}`
      : fv.tab === 'choferes'
        ? `${activeCount} ${activeCount === 1 ? 'chofer' : 'choferes'}`
        : `${activeCount} srv.`;
  const scopeBarHtml = `
    <div class="srv-day-nav" role="group" aria-label="Navegar entre historial de los últimos ${retentionDays} días, hoy y próximos días programados">
      <button type="button" id="btn-srv-prev-day" class="srv-day-arrow" ${canGoPrevDay ? '' : 'disabled'} title="Día anterior" aria-label="Día anterior">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><polyline points="15 18 9 12 15 6"/></svg>
      </button>
      <button type="button" id="btn-srv-today-reset" class="srv-day-label ${isHistoricalSrvDay ? 'is-historical' : ''}" title="${isHistoricalSrvDay ? 'Tocá para volver a hoy' : 'Registros de hoy'}" aria-live="polite">
        <span class="srv-day-main">${escapeHtml(dayNavInfo.main)}</span>
        <span class="srv-day-sub">${escapeHtml(dayNavInfo.tipoLabel)}${srvDayLoading ? ' · Cargando...' : ` · ${dayUnitLabel}`}${isFutureSrvDay ? ' · Prog.' : ''}${isHistoricalSrvDay ? ' · Volver a hoy' : ''}</span>
      </button>
      <button type="button" id="btn-srv-next-day" class="srv-day-arrow" ${canGoNextDay ? '' : 'disabled'} title="Día siguiente" aria-label="Día siguiente">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><polyline points="9 18 15 12 9 6"/></svg>
      </button>
    </div>
  `;

  const todaySrvCount = Array.isArray(fv.schedSummary?.services) ? fv.schedSummary.services.length : 0;
  const tabSrvCount = !srvDayLoading ? allServices.length : todaySrvCount;

  el.lineasContent.innerHTML = `
    <div class="flota-view">
      <div class="flota-system-bar">
        <div class="flota-system-info">
          <div class="flota-system-title">
            <span class="line-tile-swatch" style="background:${color}" aria-hidden="true"></span>
            <span>Línea ${escapeHtml(linea.descripcion)}</span>
          </div>
          <span class="flota-system-meta">${escapeHtml(autoMetaText)}</span>
        </div>
      </div>

      ${crossCardHtml}

      <div class="flota-tabs-bar flota-tabs-3" role="tablist" aria-label="Ver coches, choferes o servicios">
        <button type="button" class="flota-tab-btn ${fv.tab === 'coches' ? 'active' : ''}" data-flota-tab="coches" role="tab" aria-selected="${fv.tab === 'coches'}" tabindex="${fv.tab === 'coches' ? '0' : '-1'}">Coches (${scopeCoches.length})</button>
        <button type="button" class="flota-tab-btn ${fv.tab === 'choferes' ? 'active' : ''}" data-flota-tab="choferes" role="tab" aria-selected="${fv.tab === 'choferes'}" tabindex="${fv.tab === 'choferes' ? '0' : '-1'}">Choferes (${scopeChoferes.length})</button>
        <button type="button" class="flota-tab-btn ${fv.tab === 'servicios' ? 'active' : ''}" data-flota-tab="servicios" role="tab" aria-selected="${fv.tab === 'servicios'}" tabindex="${fv.tab === 'servicios' ? '0' : '-1'}">Servicios (${tabSrvCount})</button>
      </div>

      ${scopeBarHtml}

      ${listHtml}
    </div>
  `;

  document.getElementById('btn-srv-prev-day')?.addEventListener('click', () => {
    if (serviceDayOffset >= maxDayOffset) return;
    haptic('light');
    loadServiceHistoryDay(linea, serviceDayOffset + 1);
  });
  document.getElementById('btn-srv-next-day')?.addEventListener('click', () => {
    if (serviceDayOffset <= minDayOffset) return;
    haptic('light');
    loadServiceHistoryDay(linea, serviceDayOffset - 1);
  });
  document.getElementById('btn-srv-today-reset')?.addEventListener('click', () => {
    if (serviceDayOffset === 0) return;
    haptic('light');
    loadServiceHistoryDay(linea, 0);
  });
  document.getElementById('btn-srv-day-retry')?.addEventListener('click', () => {
    haptic('light');
    fv.serviceDayCache?.delete(selectedServiceDayKey);
    loadServiceHistoryDay(linea, serviceDayOffset, { force: true });
  });
  document.getElementById('btn-flota-go-yesterday')?.addEventListener('click', () => {
    if (maxDayOffset < 1) return;
    haptic('light');
    loadServiceHistoryDay(linea, 1);
  });

  const subTabs = Array.from(el.lineasContent.querySelectorAll('[data-flota-tab]'));
  subTabs.forEach((btn, idx) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.flotaTab;
      if (state.flotaView.tab === next) return;
      state.flotaView.tab = next;
      haptic('light');
      renderLineFlotaView();
      const count = next === 'coches' ? scopeCoches.length : next === 'choferes' ? scopeChoferes.length : tabSrvCount;
      announce(
        next === 'coches'
          ? `Lista de coches de línea ${linea.descripcion}: ${count} ${count === 1 ? 'coche' : 'coches'}.`
          : next === 'choferes'
            ? `Lista de choferes de línea ${linea.descripcion}: ${count} ${count === 1 ? 'chofer' : 'choferes'}.`
            : `Horarios de servicios de línea ${linea.descripcion}: ${count} ${count === 1 ? 'servicio' : 'servicios'}.`
      );
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const dir = e.key === 'ArrowRight' ? 1 : -1;
        const nextBtn = subTabs[(idx + dir + subTabs.length) % subTabs.length];
        nextBtn?.click();
        el.lineasContent.querySelector(`[data-flota-tab="${state.flotaView.tab}"]`)?.focus();
      }
    });
  });

  el.lineasContent.querySelectorAll('[data-flota-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.flotaScope;
      if (state.flotaView.scope === next) return;
      state.flotaView.scope = next;
      haptic('light');
      renderLineFlotaView();
      const label = next === 'hoy' ? 'de hoy' : `de los últimos ${retentionDays} días`;
      const cCount = next === 'hoy' ? hoyCochesCount : allCoches.length;
      const dCount = next === 'hoy' ? hoyChoferesCount : allChoferes.length;
      announce(`Mostrando registros ${label}: ${cCount} coches y ${dCount} choferes.`);
    });
  });

  el.lineasContent.querySelectorAll('[data-locate-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.locateIdx);
      const target = clickTargets[idx];
      if (target) locateFleetUnitOnMap(target);
    });
  });

  el.lineasContent.querySelectorAll('.btn-flota-profile').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      uiExtras?.openEntityProfileModal(btn.dataset.entType, btn.dataset.entId, {
        lineName: btn.dataset.entLine || linea.descripcion,
        codLinea: Number(btn.dataset.entCod) || linea.codigo
      });
    });
  });

  el.lineasContent.querySelectorAll('.btn-flota-fav').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      haptic('light');
      uiExtras?.toggleEntityFavorite({
        type: btn.dataset.entType,
        id: btn.dataset.entId,
        label: btn.dataset.entLabel || btn.dataset.entId,
        sub: btn.dataset.entSub || '',
        lineName: btn.dataset.entLine || linea.descripcion,
        codLinea: Number(btn.dataset.entCod) || linea.codigo
      });
      renderLineFlotaView();
    });
  });

  el.lineasContent.querySelectorAll('.btn-board-srv').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const srvNum = Number(btn.dataset.boardSrv);
      if (!srvNum || !linea?.codigo) return;
      haptic('medium');
      await ensureScheduleAssetsLoaded([linea.codigo]).catch(() => {});
      const branches = state.routeBranchesCache.get(Number(linea.codigo)) || [];
      const effModel = activeSrvModel || buildEffectiveLineScheduleModel(linea.codigo, branches, getArgentinaDayKey()).model || null;
      const nowS = getArgentinaSecOfDay();
      const effNow = nowS < 3 * 3600 ? nowS + 86400 : nowS;

      const srvBlocks = (effModel?.blocks || []).filter((b) => Number(b.serviceNumber) === srvNum);
      let matchedTrip = null;
      let matchedBlock = null;
      let bestErr = Infinity;
      for (const blk of srvBlocks) {
        for (const tr of blk.trips || []) {
          if (effNow >= tr.startSec - 120 && effNow <= tr.endSec + 300) {
            matchedTrip = tr;
            matchedBlock = blk;
            bestErr = 0;
            break;
          }
          const mid = (tr.startSec + tr.endSec) / 2;
          const err = Math.abs(mid - effNow);
          if (err < bestErr) {
            bestErr = err;
            matchedTrip = tr;
            matchedBlock = blk;
          }
        }
        if (bestErr === 0) break;
      }

      const normBand = matchedTrip ? normalizeBandera(matchedTrip.bandera || matchedTrip.branch?.bandera || '') : '';
      const activeBranch =
        (normBand ? branches.find((b) => normalizeBandera(b.bandera || '') === normBand) : null) ||
        matchedTrip?.branch ||
        branches[0] ||
        null;

      // Posición inicial sobre el trazado programado (100% offline desde caché local)
      let initLat = activeBranch?.pts?.[0]?.[0] ?? CORRIENTES_CENTER.lat;
      let initLng = activeBranch?.pts?.[0]?.[1] ?? CORRIENTES_CENTER.lng;
      let initHeading = 0;
      if (matchedTrip && activeBranch) {
        const stEval = evaluateTripState(matchedTrip, nowS);
        if (stEval && Number.isFinite(stEval.along)) {
          const samp = sampleBranchAtAlong(activeBranch, stEval.along);
          if (samp) {
            initLat = samp.lat;
            initLng = samp.lng;
            initHeading = samp.headingDeg || 0;
          }
        }
      }

      const assignInfo = matchedBlock?.blockId ? blockAssignMap.get(matchedBlock.blockId) : null;
      const carStr = String(assignInfo?.coche || '').trim();
      const driverStr = String(assignInfo?.chofer || '').trim();
      const schedBusKey = `sched:${linea.codigo}:s${srvNum}`;
      const schedBus = {
        key: schedBusKey,
        codigoLinea: Number(linea.codigo),
        descripcionLinea: linea.descripcion,
        identificadorCoche: carStr,
        choferNombre: driverStr,
        choferLegajo: '',
        realBandera: activeBranch?.bandera || matchedTrip?.bandera || '',
        descripcionBandera: activeBranch?.bandera || matchedTrip?.bandera || '',
        realBanderaColor: activeBranch?.color || getLineColor(linea.descripcion),
        lat: initLat,
        lng: initLng,
        rawLat: initLat,
        rawLng: initLng,
        headingDeg: initHeading,
        serviceNumber: srvNum,
        turnoIndex: matchedBlock?.turnoIndex || 1,
        serviceTurnosCount: srvBlocks.length || 1,
        blockId: matchedBlock?.blockId || '',
        lapNumber: matchedTrip?.lapNumber || 1,
        shiftLaps: matchedBlock?.shiftLaps || matchedTrip?.shiftLaps || null,
        serviceSpan: matchedBlock ? `${formatSecHHMM(matchedBlock.startSec)}–${formatSecHHMM(matchedBlock.endSec)}` : '',
        _matchedBranch: activeBranch,
        _matchedTrip: matchedTrip,
        scheduledTrip: matchedTrip,
        _scheduleModel: effModel,
        isPredicted: true,
        isFreeTracked: true,
        enLineaAhora: true,
        serviceFinished: false,
        desvio: buildExactDesvioObj(0),
        desvioHorario: '00:00',
        eta: { minutes: 0, display: 'Prog', unit: 'horario', urgency: 'ok', valid: true }
      };

      // Mostrar trazado + pin programado en el mapa e inspector para operar 100% offline
      if (state.trackedUnit?.timerId) clearInterval(state.trackedUnit.timerId);
      state.trackedUnit = {
        codLinea: Number(linea.codigo),
        lineName: linea.descripcion,
        coche: carStr,
        bus: schedBus,
        buses: [schedBus],
        timerId: null
      };
      state.selectedBusKey = schedBusKey;
      state.inspectorOpen = true;
      state.followSelectedBus = true;
      if (branches.length > 0) {
        transitMap.drawRouteCollection(
          branches.map((b) => ({
            abreviaturaBanderaSMP: b.bandera,
            descripcion: b.bandera,
            puntos: b.pts.map((p) => ({ latitud: String(p[0]), longitud: String(p[1]) })),
            paradas: (b.orderedStops || []).map((st) => ({
              identificador: st.id,
              descripcion: st.descripcion || st.nombre || '',
              latitudParada: String(st.lat),
              longitudParada: String(st.lng)
            }))
          })),
          linea.descripcion,
          { showStops: true, fit: false }
        );
      }
      transitMap.updateBuses([schedBus], { filterLine: 'ALL', selectedBusKey: schedBusKey, simulateMode: state.simulateMode });
      updateInspectorFields(schedBus);
      el.busInspector.classList.remove('hidden');
      syncInspectorLayoutHeight();
      transitMap.focusBus(schedBus, 15.5);
      uiExtras?.openBoardModeModal(schedBus);
    });
  });

  el.lineasContent.querySelectorAll('.btn-share-srv').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const srvNum = Number(btn.dataset.shareSrv);
      const srvObj = visibleServices.find((x) => Number(x.serviceNumber) === srvNum);
      if (!srvObj) return;
      const blocks =
        (activeSrvModel?.blocks || []).filter((b) => Number(b.serviceNumber) === srvNum) ||
        srvObj.turnos ||
        [];
      uiExtras?.shareServiceSummary(
        linea.descripcion,
        `${dayNavInfo.main} · ${dayNavInfo.tipoLabel}`,
        srvObj,
        blocks.length > 0 ? blocks : srvObj.turnos || []
      );
    });
  });

  el.lineasContent.querySelectorAll('.btn-turno-laps').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openTurnoCabeceraModal({
        codLinea: linea.codigo,
        lineName: linea.descripcion,
        tipoLabel: `${dayNavInfo.main} · ${dayNavInfo.tipoLabel}`,
        model: activeSrvModel || model,
        blockId: btn.dataset.turnoBlockId || '',
        serviceNumber: Number(btn.dataset.turnoSrv) || null,
        turnoIndex: Number(btn.dataset.turnoIdx) || null
      });
    });
  });
}

async function computeLineScheduledFleetSummary(codLinea, tipoDiaOverride = null, dayKeyOverride = '') {
  const num = Number(codLinea);
  if (!num) return null;
  try {
    let branches = state.routeBranchesCache.get(num);
    if (!branches) {
      const recRes = await api.recorridos(num).catch(() => null);
      if (Array.isArray(recRes?.data) && recRes.data.length > 0) {
        branches = parseRouteBranches(recRes.data);
        state.routeBranchesCache.set(num, branches);
      }
    }
    let horFile = state.horariosArchiveCache.get(num);
    if (horFile === undefined) {
      horFile = await api.horariosLineArchive(num).catch(() => null);
      state.horariosArchiveCache.set(num, horFile || null);
    }
    if (!branches?.length || !horFile) return null;
    const effectiveDayKey = dayKeyOverride || getArgentinaDayKey();
    const { model, resolved } = buildEffectiveLineScheduleModel(num, branches, effectiveDayKey);
    if (!model?.fleetSummary) {
      if (resolved?.mode === 'live-no-service') {
        return {
          totalServices: 0,
          corridosCount: 0,
          cortadosCount: 0,
          relevoEnLineaCount: 0,
          middayValleyCount: 0,
          services: [],
          tipoDia: resolved.tipoDia,
          liveLabel: resolved.labelOverride,
          isLiveOverride: true,
          _model: null
        };
      }
      return null;
    }
    return {
      ...model.fleetSummary,
      tipoDia: model.tipoDia,
      liveLabel: resolved.labelOverride || '',
      isLiveOverride: Boolean(resolved.isLiveOverride),
      _model: model
    };
  } catch {
    return null;
  }
}

async function loadServiceHistoryDay(linea, dayOffset, { force = false } = {}) {
  const fv = state.flotaView;
  if (!linea || state.drill.step !== 'flota' || state.drill.linea?.codigo !== linea.codigo) return;
  const retentionDays = fv.data?.retentionDays || 14;
  const maxOffset = Math.max(0, retentionDays - 1);
  const minOffset = -EVENTS_MAX_FUTURE_DAYS;
  const clamped = Math.max(minOffset, Math.min(maxOffset, Number(dayOffset) || 0));
  const isFutureDay = clamped < 0;
  fv.serviceDayOffset = clamped;
  if (!(fv.serviceDayCache instanceof Map)) fv.serviceDayCache = new Map();

  const todayKey = fv.data?.dayKey || getArgentinaDayKey();
  if (clamped === 0) {
    renderLineFlotaView();
    const nav = formatServiceDayNavLabel(todayKey, todayKey);
    announce(`Servicios de ${nav.main}.`);
    return;
  }

  const targetDayKey = shiftDayKey(todayKey, -clamped);
  const targetTipo = getTipoDiaForDayKey(targetDayKey);
  const cached = fv.serviceDayCache.get(targetDayKey);
  if (cached && !cached.loading && !cached.error && !force) {
    renderLineFlotaView();
    const nav = formatServiceDayNavLabel(targetDayKey, todayKey);
    announce(`${isFutureDay ? 'Servicios programados' : 'Historial de servicios'}: ${nav.main}, ${nav.tipoLabel}.`);
    return;
  }

  fv.serviceDayCache.set(targetDayKey, {
    dayTrips: [],
    dayObs: [],
    schedSummary: cached?.schedSummary || null,
    model: cached?.model || null,
    isOfflineCache: false,
    loading: true,
    error: null
  });
  renderLineFlotaView();

  try {
    if (isFutureDay) {
      const schedSummary = await computeLineScheduledFleetSummary(linea.codigo, targetTipo, targetDayKey);
      if (state.drill.step !== 'flota' || state.drill.linea?.codigo !== linea.codigo) return;
      fv.serviceDayCache.set(targetDayKey, {
        dayTrips: [],
        dayObs: [],
        schedSummary,
        model: schedSummary?._model || null,
        isOfflineCache: false,
        loading: false,
        error: null
      });
      renderLineFlotaView();
      if (fv.serviceDayOffset === clamped) {
        const nav = formatServiceDayNavLabel(targetDayKey, todayKey);
        announce(`Servicios programados: ${nav.main}, ${nav.tipoLabel}.`);
      }
      return;
    }

    const [res, schedSummary] = await Promise.all([
      api.flotaLinea(linea.codigo, targetDayKey),
      computeLineScheduledFleetSummary(linea.codigo, targetTipo, targetDayKey)
    ]);
    if (state.drill.step !== 'flota' || state.drill.linea?.codigo !== linea.codigo) return;
    const d = res?.data || {};
    fv.serviceDayCache.set(targetDayKey, {
      dayTrips: Array.isArray(d.dayTrips) ? d.dayTrips : [],
      dayObs: Array.isArray(d.dayObs) ? d.dayObs : [],
      schedSummary,
      model: schedSummary?._model || null,
      isOfflineCache: Boolean(res?.isOfflineCache),
      isServerFallback: Boolean(res?.isServerFallback && !res?.isOfflineCache),
      loading: false,
      error: null
    });
    renderLineFlotaView();
    if (fv.serviceDayOffset === clamped) {
      const nav = formatServiceDayNavLabel(targetDayKey, todayKey);
      announce(`Historial de servicios: ${nav.main}, ${nav.tipoLabel}.`);
    }
  } catch (err) {
    if (state.drill.step !== 'flota' || state.drill.linea?.codigo !== linea.codigo) return;
    fv.serviceDayCache.set(targetDayKey, {
      dayTrips: [],
      dayObs: [],
      schedSummary: null,
      model: null,
      isOfflineCache: false,
      isServerFallback: false,
      loading: false,
      error: err?.isOffline
        ? 'Sin conexión y sin copia guardada para este día aún. Abrí la app una vez con internet para sincronizar todo automáticamente.'
        : err?.message || 'No se pudo cargar el historial de este día.'
    });
    renderLineFlotaView();
  }
}

async function openLineFlota(linea, { force = true, announceLoad = true, initialTab = null } = {}) {
  el.lineasFilterInput.value = '';
  const sameLine = state.drill.step === 'flota' && state.drill.linea?.codigo === linea.codigo;
  state.drill = { step: 'flota', linea, calle: null, interseccion: null, items: [] };
  state.flotaCountdownSec = REFRESH_INTERVAL_SEC;
  if (!sameLine) {
    state.flotaView = {
      tab: initialTab || 'coches',
      scope: 'semana',
      data: null,
      schedSummary: null,
      model: null,
      serviceDayOffset: 0,
      serviceDayCache: new Map(),
      lastSyncAt: null,
      isOfflineCache: false,
      isServerFallback: false,
      loading: true,
      error: null
    };
  } else {
    if (initialTab) state.flotaView.tab = initialTab;
    if (force) {
      state.flotaView.loading = true;
      state.flotaView.error = null;
      state.flotaView.serviceDayOffset = 0;
      state.flotaView.serviceDayCache = new Map();
    }
  }
  renderLineasBreadcrumb();
  renderLineFlotaView();

  try {
    const [res, schedSummary] = await Promise.all([
      api.flotaLinea(linea.codigo, '', { live: true }).catch(() => null),
      computeLineScheduledFleetSummary(linea.codigo)
    ]);
    const data = res?.data;
    if (state.drill.step !== 'flota' || state.drill.linea?.codigo !== linea.codigo) return;
    state.flotaView.data = data || { coches: [], choferes: [], todayTrips: [], dayObs: [], retentionDays: 14, meta: {} };
    state.flotaView.schedSummary = schedSummary;
    state.flotaView.model = schedSummary?._model || null;
    state.flotaView.lastSyncAt = Number(res?.savedAt) || Date.now();
    state.flotaView.isOfflineCache = Boolean(!res || res?.isOfflineCache);
    state.flotaView.isServerFallback = Boolean(res?.isServerFallback && !res?.isOfflineCache);
    state.flotaView.loading = false;
    state.flotaView.error = null;
    if (!data && !initialTab && state.flotaView.tab === 'coches' && schedSummary?.services?.length > 0) {
      state.flotaView.tab = 'servicios';
    }
    state.flotaCountdownSec = REFRESH_INTERVAL_SEC;

    // Keep summary badge in sync with freshly fetched line roster + live capacity
    if (data) {
      const cHoy = (data.coches || []).filter((c) => c.vistoHoy).length;
      const cap = data.capacity || null;
      state.flotaSummaryByLine.set(Number(linea.codigo), {
        codigoLinea: Number(linea.codigo),
        descripcionLinea: data.descripcionLinea || linea.descripcion,
        cochesHoy: cHoy,
        cochesSemana: (data.coches || []).length,
        choferesHoy: (data.choferes || []).filter((d) => d.vistoHoy).length,
        choferesSemana: (data.choferes || []).length,
        activeNow: cap?.activeNow || 0,
        peakSimultaneousToday: cap?.peakSimultaneousToday || cHoy,
        replacementSwapsToday: cap?.replacementSwapsToday || 0,
        learnedTypicalToday: cap?.learnedTypicalToday || 0,
        lastSeenAt: Date.now()
      });
    }

    renderLineFlotaView();
    if (announceLoad) {
      const cTotal = (data?.coches || []).length;
      const cHoy = (data?.coches || []).filter((c) => c.vistoHoy).length;
      const dTotal = (data?.choferes || []).length;
      const peakSim = data?.capacity?.peakSimultaneousToday || cHoy;
      const swaps = data?.capacity?.replacementSwapsToday || 0;
      const schedHint = schedSummary?.totalServices
        ? ` Programados hoy: ${formatFleetSummaryShort(schedSummary)}.`
        : '';
      const simHint =
        peakSim > 0
          ? `${peakSim} ${peakSim === 1 ? 'coche simultáneo' : 'coches simultáneos'} hoy${
              swaps > 0 ? ` (${cHoy} internos vistos, ${swaps} de reemplazo)` : ''
            }`
          : `${cHoy} hoy`;
      announce(
        `Flota de línea ${linea.descripcion}:${schedHint} Detectado en el sistema: ${simHint}, ${cTotal} ${
          cTotal === 1 ? 'coche' : 'coches'
        } en la semana y ${dTotal} ${dTotal === 1 ? 'chofer' : 'choferes'}.`
      );
    }
  } catch (err) {
    if (state.drill.step !== 'flota' || state.drill.linea?.codigo !== linea.codigo) return;
    state.flotaView.loading = false;
    state.flotaView.error = err?.isOffline
      ? 'Sin conexión y sin copia guardada aún. Abrí la app una vez con internet para guardar todo automáticamente en caché local.'
      : err.message || 'No se pudo conectar con el servidor.';
    renderLineFlotaView();
    announce(state.flotaView.error);
  }
}

let flotaSilentRefreshInFlight = false;
async function refreshActiveLineFlotaSilent() {
  if (flotaSilentRefreshInFlight || state.isOffline || state.isAppPaused) return;
  if (getActiveTab() !== 'lineas' || state.drill.step !== 'flota' || !state.drill.linea) return;
  const fv = state.flotaView;
  if (fv.loading) return;
  // Don't overwrite historical or future scheduled day view; run live 10s polling on Hoy only
  if (Number(fv.serviceDayOffset) !== 0) return;

  const linea = state.drill.linea;
  flotaSilentRefreshInFlight = true;
  try {
    const res = await api.flotaLinea(linea.codigo, '', { live: true });
    const data = res?.data;
    if (!data) return;
    if (state.drill.step !== 'flota' || state.drill.linea?.codigo !== linea.codigo) return;
    state.flotaView.data = data;
    state.flotaView.lastSyncAt = Number(res?.savedAt) || Date.now();
    state.flotaView.isOfflineCache = Boolean(res?.isOfflineCache);
    state.flotaView.isServerFallback = Boolean(res?.isServerFallback && !res?.isOfflineCache);
    state.flotaView.error = null;

    const cHoy = (data.coches || []).filter((c) => c.vistoHoy).length;
    const cap = data.capacity || null;
    state.flotaSummaryByLine.set(Number(linea.codigo), {
      codigoLinea: Number(linea.codigo),
      descripcionLinea: data.descripcionLinea || linea.descripcion,
      cochesHoy: cHoy,
      cochesSemana: (data.coches || []).length,
      choferesHoy: (data.choferes || []).filter((d) => d.vistoHoy).length,
      choferesSemana: (data.choferes || []).length,
      activeNow: cap?.activeNow || 0,
      peakSimultaneousToday: cap?.peakSimultaneousToday || cHoy,
      replacementSwapsToday: cap?.replacementSwapsToday || 0,
      learnedTypicalToday: cap?.learnedTypicalToday || 0,
      lastSeenAt: Date.now()
    });

    if (Number(state.flotaView.serviceDayOffset) !== 0) return;
    const prevScroll = el.lineasContent.scrollTop;
    renderLineFlotaView();
    el.lineasContent.scrollTop = prevScroll;
  } catch {
    // Non-fatal: next 10s tick will retry silently
  } finally {
    flotaSilentRefreshInFlight = false;
  }
}

// ============================================================================
// Ordered Stops & Glanceable Full Timetable Matrix per Line (Líneas -> Horarios)
// ============================================================================
function syncGrillaLayoutState() {
  const isRecStep = getActiveTab() === 'lineas' && state.drill.step === 'recorrido';
  const rv = state.recorridoView;
  const isGrillaActive = Boolean(
    isRecStep &&
      !rv.loading &&
      !rv.error &&
      rv.viewMode === 'grilla' &&
      rv.hasGridRows
  );
  const isFull = Boolean(isGrillaActive && rv.fullscreen);
  el.lineasContent?.classList.toggle('is-grilla-mode', isGrillaActive);
  document.getElementById('panel-lineas')?.classList.toggle('is-recorrido-step', isRecStep);
  el.appShell?.classList.toggle('grilla-fullscreen', isFull);
}

async function openLineRecorrido(linea, { tipoDia = null, drawOnMap = true } = {}) {
  el.lineasFilterInput.value = '';
  const sameLine = state.drill.step === 'recorrido' && state.drill.linea?.codigo === linea.codigo;
  state.drill = { step: 'recorrido', linea, calle: null, interseccion: null, items: [] };
  const targetTipo = tipoDia || (sameLine ? state.recorridoView.tipoDia : getTipoDiaForDayKey(getArgentinaDayKey()));
  state.recorridoView = {
    tipoDia: targetTipo,
    branchIdx: sameLine ? state.recorridoView.branchIdx : 0,
    viewMode: sameLine ? state.recorridoView.viewMode : 'grilla',
    serviceFilter: sameLine ? state.recorridoView.serviceFilter : 'ALL',
    fullscreen: sameLine ? Boolean(state.recorridoView.fullscreen) : false,
    hasGridRows: false,
    liveNote: '',
    expandedStopId: null,
    model: null,
    branches: [],
    horFile: null,
    loading: true,
    error: null
  };
  if (isBottomSheetLayout() && state.sheetIndex < 2) {
    setSheetIndex(2, { silent: true });
  }
  renderLineasBreadcrumb();
  renderLineRecorridoView();

  try {
    const num = Number(linea.codigo);
    await ensureScheduleAssetsLoaded([num]);
    const recRes = await api.recorridos(num).catch(() => null);
    if (state.drill.step !== 'recorrido' || state.drill.linea?.codigo !== linea.codigo) return;

    const recorridos = Array.isArray(recRes?.data) ? recRes.data : [];
    let branches = state.routeBranchesCache.get(num) || [];
    if (!branches.length && recorridos.length > 0) {
      branches = parseRouteBranches(recorridos);
      state.routeBranchesCache.set(num, branches);
    }
    const horFile = state.horariosArchiveCache.get(num) || (await api.horariosLineArchive(num).catch(() => null));
    if (horFile) state.horariosArchiveCache.set(num, horFile);

    if (drawOnMap && recorridos.length > 0) {
      transitMap.clearRoutes();
      transitMap.drawRouteCollection(recorridos, linea.descripcion, { showStops: true, fit: !state.activeStop });
      state.routesVisible = true;
    }

    // Keep `horFile` strictly as the canonical archive so Lun–Vie / Vacaciones / Sábado / Domingo tabs ALWAYS show
    // their true diagram; only pre-select the matched tab on initial open if live SOAP detected a day-type override.
    let effTipo = targetTipo;
    let liveNote = '';
    if (!tipoDia && !sameLine && horFile) {
      const resolved = resolveEffectiveLineHorarios(num, getArgentinaDayKey());
      if (
        resolved.isLiveOverride &&
        (resolved.matchedTipo === 'sabado' ||
          resolved.matchedTipo === 'domingo' ||
          resolved.matchedTipo === 'vacaciones' ||
          resolved.matchedTipo === 'habil')
      ) {
        effTipo = resolved.matchedTipo;
        state.recorridoView.tipoDia = effTipo;
        if (resolved.labelOverride) {
          liveNote = `Hoy circula con frecuencia de ${resolved.labelOverride}`;
        }
      }
    }

    const model = branches.length && horFile ? buildLineScheduleModel(num, branches, horFile, effTipo) : null;
    state.recorridoView.branches = branches;
    state.recorridoView.horFile = horFile;
    state.recorridoView.model = model;
    state.recorridoView.liveNote = liveNote;
    if (state.recorridoView.branchIdx >= branches.length) state.recorridoView.branchIdx = 0;
    state.recorridoView.loading = false;
    state.recorridoView.error = null;
    renderLineRecorridoView();
    announce(
      `Línea ${linea.descripcion}: recorrido ordenado y horarios programados (${branches.length} ${
        branches.length === 1 ? 'sentido' : 'sentidos'
      }).`
    );
  } catch (err) {
    if (state.drill.step !== 'recorrido' || state.drill.linea?.codigo !== linea.codigo) return;
    state.recorridoView.loading = false;
    state.recorridoView.error = err?.message || 'No se pudo cargar el recorrido y los horarios.';
    renderLineRecorridoView();
  }
}

function renderLineRecorridoView() {
  const linea = state.drill.linea;
  if (!linea) return;
  const rv = state.recorridoView;
  const color = getLineColor(linea.descripcion);

  if (rv.loading) {
    rv.hasGridRows = false;
    syncGrillaLayoutState();
    el.lineasContent.innerHTML = `<div class="skeleton-card"></div><div class="skeleton-card"></div><div class="skeleton-card"></div>`;
    return;
  }
  if (rv.error) {
    rv.hasGridRows = false;
    syncGrillaLayoutState();
    el.lineasContent.innerHTML = `
      <div class="empty-state">
        <h3>Error al cargar horarios</h3>
        <p>${escapeHtml(rv.error)}</p>
        <button type="button" id="btn-rec-retry" class="secondary-action-btn">Reintentar</button>
      </div>
    `;
    document.getElementById('btn-rec-retry')?.addEventListener('click', () => openLineRecorrido(linea));
    return;
  }

  const branches = rv.branches || [];
  if (!branches.length) {
    rv.hasGridRows = false;
    syncGrillaLayoutState();
    el.lineasContent.innerHTML = `
      <div class="empty-state">
        <h3>Sin recorrido archivado</h3>
        <p>Esta línea no tiene paradas ni recorridos publicados en el catálogo.</p>
      </div>
    `;
    return;
  }

  const horFile = rv.horFile;
  const checkTipoAvailable = (tipo) => {
    if (!horFile?.paradas) return false;
    for (const entry of Object.values(horFile.paradas)) {
      if (Array.isArray(entry?.[tipo]) && entry[tipo].length > 0) return true;
    }
    return false;
  };
  const tipoOpts = [
    { key: 'habil', label: 'Lun–Vie', avail: checkTipoAvailable('habil') },
    { key: 'vacaciones', label: 'Vacaciones', avail: checkTipoAvailable('vacaciones') },
    { key: 'sabado', label: 'Sábado', avail: checkTipoAvailable('sabado') },
    { key: 'domingo', label: 'Domingo', avail: checkTipoAvailable('domingo') }
  ];

  const activeBranch = branches[rv.branchIdx] || branches[0];
  const branchColor = activeBranch.color || color;
  const model =
    rv.model && rv.model.tipoDia === rv.tipoDia
      ? rv.model
      : horFile
        ? buildLineScheduleModel(linea.codigo, branches, horFile, rv.tipoDia)
        : null;
  rv.model = model;

  const isExactTipo = Boolean(model && model.tipoDia === rv.tipoDia && model.exactTipo);
  const allBranchTrips = isExactTipo && model ? model.getTripsForBranch(activeBranch) || [] : [];

  // Available services on this branch for quick service isolation
  const serviceNums = Array.from(
    new Set(allBranchTrips.map((t) => t.serviceNumber).filter((n) => Number.isFinite(n) && n > 0))
  ).sort((a, b) => a - b);

  if (rv.serviceFilter !== 'ALL' && !serviceNums.includes(Number(rv.serviceFilter))) {
    rv.serviceFilter = 'ALL';
  }
  const filteredTrips =
    rv.serviceFilter === 'ALL'
      ? allBranchTrips
      : allBranchTrips.filter((t) => String(t.serviceNumber) === String(rv.serviceFilter));

  // Deduplicate ordered stops + append exact cabecera arrival stop (`tr.endSec`) at end of branch
  const orderedStops = buildBranchDisplayStops(activeBranch, branches);

  const query = el.lineasFilterInput.value.trim().toLowerCase();
  const visibleStops = query
    ? orderedStops.filter((st) => `${st.stopIdClickable || st.id} ${st.descripcion} ${formatStopName(st.descripcion)}`.toLowerCase().includes(query))
    : orderedStops;

  const nowSecRaw = getArgentinaSecOfDay();
  const nowSvcSec = nowSecRaw < 3 * 3600 ? nowSecRaw + 86400 : nowSecRaw;
  const effTodayRec = resolveEffectiveLineHorarios(linea.codigo, getArgentinaDayKey());
  const isTodayTipo = rv.tipoDia === (effTodayRec.tipoDia || getArgentinaTodayTipo());

  // Identify current/next trip index for instant highlighting and "Ir a ahora" scroll
  let currentTripIdx = -1;
  if (filteredTrips.length > 0) {
    currentTripIdx = filteredTrips.findIndex((tr) => tr.endSec >= nowSvcSec - 120);
    if (currentTripIdx < 0) currentTripIdx = filteredTrips.length - 1;
  }

  const dayTabsHtml = tipoOpts
    .map(
      (opt) => `
      <button type="button" class="seg-btn seg-btn-xs rec-tipo-btn ${rv.tipoDia === opt.key ? 'active' : ''}" data-rec-tipo="${opt.key}" aria-pressed="${rv.tipoDia === opt.key}" ${!opt.avail ? 'title="Sin servicio programado este día"' : ''}>
        ${opt.label}${!opt.avail ? ' · s/d' : ''}
      </button>
    `
    )
    .join('');

  const branchTabsHtml = branches
    .map((b, i) => {
      const shortName = formatBanderaName(b.bandera || `Ramal ${i + 1}`);
      return `
        <button type="button" class="rec-branch-pill ${i === rv.branchIdx ? 'active' : ''}" data-rec-branch="${i}" style="--branch-color:${b.color || color}" aria-pressed="${i === rv.branchIdx}" title="${escapeHtml(shortName)}">
          <span class="dir-dot" style="background:${b.color || color}" aria-hidden="true"></span>
          <span>${escapeHtml(shortName)}</span>
        </button>
      `;
    })
    .join('');

  // Only show detailed rotation milestone card when the user explicitly filters by a specific Service chip
  // (keeps maximum screen height dedicated to the timetable grid by default!)
  const activeSrvNum = rv.serviceFilter !== 'ALL' ? Number(rv.serviceFilter) : null;
  const activeSrvObj =
    activeSrvNum && model?.fleetSummary?.services
      ? model.fleetSummary.services.find((s) => Number(s.serviceNumber) === activeSrvNum) || null
      : null;
  const activeSrvLapsBtnsHtml = activeSrvObj?.turnos?.length
    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px">${activeSrvObj.turnos
        .map(
          (t) =>
            `<button type="button" class="btn-turno-laps" data-rec-turno-block-id="${escapeHtml(t.blockId || '')}" data-rec-turno-srv="${activeSrvObj.serviceNumber}" data-rec-turno-idx="${t.turnoIndex}">⏱ Vueltas T${t.turnoIndex}</button>`
        )
        .join('')}</div>`
    : '';
  const activeSrvSummaryHtml = activeSrvObj?.turnos?.length
    ? `
      <div class="rec-srv-summary" role="status">
        <div class="rec-srv-summary-line">${buildServiceTurnosLineHtml(activeSrvObj.serviceNumber, activeSrvObj.turnos, '')}</div>
        ${buildServiceMilestonesHtml(activeSrvObj.turnos, '')}
        ${activeSrvLapsBtnsHtml}
      </div>
    `
    : '';

  const srvFilterHtml =
    serviceNums.length > 1
      ? `
        <div class="rec-srv-strip" role="group" aria-label="Filtrar vueltas por servicio">
          <button type="button" class="rec-srv-chip ${rv.serviceFilter === 'ALL' ? 'active' : ''}" data-rec-srv="ALL">Todos (${allBranchTrips.length})</button>
          ${serviceNums
            .map(
              (s) =>
                `<button type="button" class="rec-srv-chip ${String(rv.serviceFilter) === String(s) ? 'active' : ''}" data-rec-srv="${s}">Srv ${s}</button>`
            )
            .join('')}
        </div>
        ${activeSrvSummaryHtml}
      `
      : '';

  const hasGridRows = Boolean(isExactTipo && allBranchTrips.length > 0 && rv.viewMode === 'grilla');
  rv.hasGridRows = hasGridRows;
  if (!hasGridRows && rv.fullscreen) {
    rv.fullscreen = false;
  }
  syncGrillaLayoutState();

  let bodyHtml = '';
  if (!isExactTipo || allBranchTrips.length === 0) {
    // Still render ordered stops list even if a line has no scheduled trips for that day type (e.g. 109B on Sunday)
    bodyHtml = `
      <div class="rec-notice-bar">
        <span>Sin horarios programados publicados para <strong>${
          rv.tipoDia === 'domingo' ? 'Domingo' : rv.tipoDia === 'sabado' ? 'Sábado' : rv.tipoDia === 'vacaciones' ? 'Vacaciones' : 'Lun–Vie'
        }</strong> en este sentido. Se muestran las ${visibleStops.length} paradas en orden de recorrido.</span>
      </div>
      <div class="rec-stops-timeline" style="--branch-color:${branchColor}">
        ${visibleStops
          .map((st) => {
            const origIdx = orderedStops.indexOf(st) + 1;
            const isFirst = origIdx === 1;
            const isArrivalCab = Boolean(st.isTerminalArrival);
            const isTerminal = isFirst || isArrivalCab || origIdx === orderedStops.length;
            const prettyStop = st.isSyntheticTerminal ? st.nombre : formatStopName(st.descripcion);
            const openId = st.stopIdClickable || (st.isSyntheticTerminal ? '' : st.id);
            const codeLabel = openId || 'CAB';
            const cabBadge = isArrivalCab
              ? `<span class="rec-cab-badge">Lleg.</span>`
              : isFirst
                ? `<span class="rec-cab-badge is-sal">Sal.</span>`
                : '';
            return `
              <div class="rec-stop-item">
                <div class="rec-stop-rail" aria-hidden="true">
                  <span class="rec-stop-dot ${isTerminal ? 'is-terminal' : ''}"></span>
                </div>
                <button type="button" class="rec-stop-card" data-open-stop="${escapeHtml(openId)}" data-stop-name="${escapeHtml(prettyStop)}" data-stop-lat="${st.lat}" data-stop-lng="${st.lng}">
                  <div class="rec-stop-head">
                    <span class="rec-stop-num">${isArrivalCab ? '🏁' : `#${origIdx}`}</span>
                    <span class="rec-stop-name">${escapeHtml(prettyStop)}${cabBadge}</span>
                    <span class="code-badge">${escapeHtml(codeLabel)}</span>
                  </div>
                </button>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  } else if (rv.viewMode === 'grilla') {
    // GLANCEABLE TIMETABLE MATRIX (Ordered Stops × All Scheduled Vueltas)
    const headerCells = filteredTrips
      .map((tr, cIdx) => {
        const isCurrent = isTodayTipo && cIdx === currentTripIdx;
        const depHH = formatScheduledSec(tr.startSec);
        const srvTag = tr.serviceNumber ? `S${tr.serviceNumber}` : `V${cIdx + 1}`;
        const lapTag = tr.lapNumber ? `·V${formatLapNumber(tr.lapNumber)}` : '';
        const bi = tr.blockInfo || null;
        const tPlaces = bi ? describeTurnoPlaces(bi, bi.serviceTurnosCount || 1) : null;
        const colTip = [
          `Salida ${depHH}${tr.originPlace && tr.destPlace ? ` (${formatPlaceName(tr.originPlace)} → ${formatPlaceName(tr.destPlace)})` : ''}`,
          `Servicio ${tr.serviceNumber || '—'}${bi && bi.serviceTurnosCount > 1 ? ` · T${bi.turnoIndex}/${bi.serviceTurnosCount}` : ''}${tr.lapNumber ? ` · Vuelta ${formatLapNumber(tr.lapNumber)}` : ''}`,
          tPlaces?.textPlain || null
        ]
          .filter(Boolean)
          .join(' · ');
        return `
          <th scope="col" class="rec-th-trip ${isCurrent ? 'is-now-col' : ''}" data-trip-col="${cIdx}" title="${escapeHtml(colTip)}">
            <span class="rec-th-time">${depHH}</span>
            <span class="rec-th-srv">${escapeHtml(srvTag + lapTag)}</span>
          </th>
        `;
      })
      .join('');

    const rowsHtml = visibleStops
      .map((st) => {
        const origIdx = orderedStops.indexOf(st) + 1;
        const isFirst = origIdx === 1;
        const isArrivalCab = Boolean(st.isTerminalArrival);
        const isTerminal = isFirst || isArrivalCab || origIdx === orderedStops.length;
        const prettyStop = st.isSyntheticTerminal ? st.nombre : formatStopName(st.descripcion);
        const openId = st.stopIdClickable || (st.isSyntheticTerminal ? '' : st.id);
        const codeLabel = openId || 'CAB';
        const cabBadge = isArrivalCab
          ? `<span class="rec-cab-badge">Lleg.</span>`
          : isFirst
            ? `<span class="rec-cab-badge is-sal">Sal.</span>`
            : '';
        const cells = filteredTrips
          .map((tr, cIdx) => {
            const sec = getTripDisplayStopSec(tr, st);
            const isCurrent = isTodayTipo && cIdx === currentTripIdx;
            const isPassed = isTodayTipo && sec !== null && sec < nowSvcSec - 60;
            return `<td class="rec-td-time ${isCurrent ? 'is-now-col' : ''} ${isPassed ? 'is-passed' : ''}">${
              sec !== null ? formatScheduledSec(sec) : '—'
            }</td>`;
          })
          .join('');
        return `
          <tr class="${isTerminal ? 'is-terminal-row' : ''} ${isArrivalCab ? 'is-arrival-terminal-row' : ''}">
            <th scope="row" class="rec-td-stop">
              <button type="button" class="rec-stop-inline-btn" data-open-stop="${escapeHtml(openId)}" data-stop-name="${escapeHtml(prettyStop)}" data-stop-lat="${st.lat}" data-stop-lng="${st.lng}" title="${escapeHtml(openId ? `Abrir radar en vivo de ${prettyStop} (${openId})` : `Punta de línea · ${prettyStop}`)}">
                <span class="rec-stop-seq ${isTerminal ? 'is-terminal' : ''}" style="--branch-color:${branchColor}">${isArrivalCab ? '🏁' : origIdx}</span>
                <span class="rec-stop-txt">
                  <span class="rec-stop-label">${escapeHtml(prettyStop)}${cabBadge}</span>
                  <span class="rec-stop-code">${escapeHtml(codeLabel)}</span>
                </span>
              </button>
            </th>
            ${cells}
          </tr>
        `;
      })
      .join('');

    const fullIconSvg = rv.fullscreen
      ? `<svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3v4H3M13 3v4h4M7 17v-4H3M13 17v-4h4"/></svg>`
      : `<svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 7V3h4M17 7V3h-4M3 13v4h4M17 13v4h-4"/></svg>`;

    bodyHtml = `
      <div class="rec-matrix-toolbar">
        <span class="mono-meta">${visibleStops.length} paradas · ${filteredTrips.length} vueltas${
          serviceNums.length >= 1 ? ` · ${serviceNums.length} ${serviceNums.length === 1 ? 'srv' : 'srvs'}` : ''
        }</span>
        <div class="rec-toolbar-actions">
          ${
            isTodayTipo && currentTripIdx >= 0
              ? `<button type="button" id="btn-rec-scroll-now" class="seg-btn seg-btn-xs active">Ir a ahora</button>`
              : ''
          }
          <button type="button" id="btn-rec-export-img" class="seg-btn seg-btn-xs" title="Exportar esta grilla de horarios como imagen PNG o JPG">
            <svg viewBox="0 0 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="3.5" width="15" height="13" rx="2"/><circle cx="7" cy="8" r="1.4"/><path d="M17.5 13l-4.2-4.2-5.3 5.3-2.2-2.2L2.5 15"/></svg>
            <span>Imagen</span>
          </button>
          <button type="button" id="btn-rec-fullscreen" class="seg-btn seg-btn-xs ${rv.fullscreen ? 'active' : ''}" aria-pressed="${Boolean(rv.fullscreen)}" aria-label="${rv.fullscreen ? 'Salir de pantalla completa' : 'Ver grilla en pantalla completa'}" title="${rv.fullscreen ? 'Volver al panel normal' : 'Expandir grilla a toda la pantalla'}">
            ${fullIconSvg}
            <span>${rv.fullscreen ? 'Reducir' : 'Pantalla completa'}</span>
          </button>
        </div>
      </div>
      <div id="rec-matrix-scroll" class="rec-matrix-wrap" role="region" aria-label="Grilla completa de horarios por parada en orden de recorrido">
        <table class="rec-matrix-table">
          <thead>
            <tr>
              <th scope="col" class="rec-th-stop" title="Paradas en orden de recorrido">Parada</th>
              ${headerCells}
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    `;
  } else {
    // ORDERED STOPS TIMELINE VIEW (full day schedule: past dimmed + next highlighted + future, each chip with S# V#)
    const legendHtml = isTodayTipo
      ? `<span class="rec-legend-inline"><span class="rec-legend-dot is-passed"></span>Pasados · <span class="rec-legend-dot is-next"></span>Próximo</span>`
      : `<span class="mono-meta">Tocá una parada para abrir su radar</span>`;
    bodyHtml = `
      <div class="rec-matrix-toolbar">
        <span class="mono-meta">${visibleStops.length} paradas en orden · ${filteredTrips.length} vueltas</span>
        ${legendHtml}
      </div>
      <div class="rec-stops-timeline" style="--branch-color:${branchColor}">
        ${visibleStops
          .map((st) => {
            const origIdx = orderedStops.indexOf(st) + 1;
            const isFirst = origIdx === 1;
            const isArrivalCab = Boolean(st.isTerminalArrival);
            const isTerminal = isFirst || isArrivalCab || origIdx === orderedStops.length;
            const prettyStop = st.isSyntheticTerminal ? st.nombre : formatStopName(st.descripcion);
            const openId = st.stopIdClickable || (st.isSyntheticTerminal ? '' : st.id);
            const codeLabel = openId || 'CAB';
            const cabBadge = isArrivalCab
              ? `<span class="rec-cab-badge">Lleg.</span>`
              : isFirst
                ? `<span class="rec-cab-badge is-sal">Sal.</span>`
                : '';
            const passTimes = filteredTrips
              .map((tr) => ({
                sec: getTripDisplayStopSec(tr, st),
                srv: tr.serviceNumber,
                lap: tr.lapNumber,
                bi: tr.blockInfo || null
              }))
              .filter((p) => p.sec !== null);
            const firstUpcoming = isTodayTipo ? passTimes.find((p) => p.sec >= nowSvcSec - 60) || null : null;
            const chipsHtml = passTimes
              .map((p) => {
                const passed = isTodayTipo && p.sec < nowSvcSec - 60;
                const isNext = isTodayTipo && firstUpcoming !== null && p === firstUpcoming;
                const metaParts = [];
                if (p.srv) metaParts.push(`S${p.srv}`);
                if (p.lap) metaParts.push(`V${formatLapNumber(p.lap)}`);
                const metaTag = metaParts.length ? `<small>${escapeHtml(metaParts.join(' '))}</small>` : '';
                const places = p.bi ? describeTurnoPlaces(p.bi, p.bi.serviceTurnosCount || 1) : null;
                const chipTip = p.srv
                  ? [
                      `${isArrivalCab ? 'Llegada cabecera · ' : ''}Servicio ${p.srv}${p.bi && p.bi.serviceTurnosCount > 1 ? ` · T${p.bi.turnoIndex}/${p.bi.serviceTurnosCount}` : ''}${p.lap ? ` · Vuelta ${formatLapNumber(p.lap)}` : ''}`,
                      places?.textPlain || null
                    ]
                      .filter(Boolean)
                      .join(' · ')
                  : '';
                return `<span class="rec-time-chip ${isNext ? 'is-next' : ''} ${passed ? 'is-passed' : ''}"${
                  isNext ? ' data-next-chip="1"' : ''
                } title="${escapeHtml(chipTip)}">${formatScheduledSec(p.sec)}${metaTag}</span>`;
              })
              .join('');

            return `
              <div class="rec-stop-item">
                <div class="rec-stop-rail" aria-hidden="true">
                  <span class="rec-stop-dot ${isTerminal ? 'is-terminal' : ''}"></span>
                </div>
                <button type="button" class="rec-stop-card" data-open-stop="${escapeHtml(openId)}" data-stop-name="${escapeHtml(prettyStop)}" data-stop-lat="${st.lat}" data-stop-lng="${st.lng}" aria-label="${escapeHtml(openId ? `Abrir radar en parada ${prettyStop} (${openId})` : `Punta de línea ${prettyStop}`)}">
                  <div class="rec-stop-head">
                    <div class="rec-stop-title-row">
                      <span class="rec-stop-num">${isArrivalCab ? '🏁' : `#${origIdx}`}</span>
                      <span class="rec-stop-name">${escapeHtml(prettyStop)}${cabBadge}</span>
                    </div>
                    <span class="code-badge">${escapeHtml(codeLabel)}</span>
                  </div>
                  <div class="rec-stop-preview-row">
                    <div class="rec-preview-chips">${chipsHtml || '<span class="mono-meta">Sin horarios</span>'}</div>
                  </div>
                </button>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  }

  const liveNoteHtml = rv.liveNote
    ? `<div class="rec-live-note">${escapeHtml(rv.liveNote)}</div>`
    : '';

  el.lineasContent.innerHTML = `
    <div class="rec-view">
      <div class="rec-controls-card">
        <div class="rec-controls-row">
          <div class="rec-day-group" role="group" aria-label="Tipo de día">
            ${dayTabsHtml}
          </div>
          <div class="rec-mode-group" role="group" aria-label="Modo de visualización">
            <button type="button" class="seg-btn seg-btn-xs ${rv.viewMode === 'grilla' ? 'active' : ''}" data-rec-mode="grilla" aria-pressed="${rv.viewMode === 'grilla'}">Grilla</button>
            <button type="button" class="seg-btn seg-btn-xs ${rv.viewMode === 'paradas' ? 'active' : ''}" data-rec-mode="paradas" aria-pressed="${rv.viewMode === 'paradas'}">Paradas</button>
          </div>
        </div>
        <div class="rec-branches-row" role="group" aria-label="Sentido o ramal">
          ${branchTabsHtml}
        </div>
        ${srvFilterHtml}
        ${liveNoteHtml}
      </div>
      ${bodyHtml}
    </div>
  `;

  // Bind controls
  el.lineasContent.querySelectorAll('[data-rec-tipo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextTipo = btn.dataset.recTipo;
      if (state.recorridoView.tipoDia === nextTipo) return;
      state.recorridoView.tipoDia = nextTipo;
      state.recorridoView.model = null;
      state.recorridoView.serviceFilter = 'ALL';
      haptic('light');
      renderLineRecorridoView();
    });
  });

  el.lineasContent.querySelectorAll('[data-rec-branch]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextIdx = Number(btn.dataset.recBranch);
      if (state.recorridoView.branchIdx === nextIdx) return;
      state.recorridoView.branchIdx = nextIdx;
      state.recorridoView.expandedStopId = null;
      haptic('light');
      renderLineRecorridoView();
    });
  });

  el.lineasContent.querySelectorAll('[data-rec-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.recMode;
      if (state.recorridoView.viewMode === nextMode) return;
      state.recorridoView.viewMode = nextMode;
      if (nextMode !== 'grilla') state.recorridoView.fullscreen = false;
      haptic('light');
      renderLineRecorridoView();
    });
  });

  el.lineasContent.querySelectorAll('[data-rec-srv]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextSrv = btn.dataset.recSrv;
      if (String(state.recorridoView.serviceFilter) === String(nextSrv)) return;
      state.recorridoView.serviceFilter = nextSrv;
      haptic('light');
      renderLineRecorridoView();
    });
  });

  el.lineasContent.querySelectorAll('[data-rec-turno-block-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tipoTxt =
        rv.tipoDia === 'domingo' ? 'Domingo' : rv.tipoDia === 'sabado' ? 'Sábado' : rv.tipoDia === 'vacaciones' ? 'Vacaciones' : 'Lun–Vie';
      openTurnoCabeceraModal({
        codLinea: linea.codigo,
        lineName: linea.descripcion,
        tipoLabel: tipoTxt,
        model,
        blockId: btn.dataset.recTurnoBlockId || '',
        serviceNumber: Number(btn.dataset.recTurnoSrv) || null,
        turnoIndex: Number(btn.dataset.recTurnoIdx) || null
      });
    });
  });

  el.lineasContent.querySelectorAll('[data-toggle-stop]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sid = btn.dataset.toggleStop;
      const prevScroll = el.lineasContent.scrollTop;
      state.recorridoView.expandedStopId = state.recorridoView.expandedStopId === sid ? null : sid;
      haptic('light');
      renderLineRecorridoView();
      el.lineasContent.scrollTop = prevScroll;
    });
  });

  el.lineasContent.querySelectorAll('[data-open-stop]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.recorridoView.fullscreen = false;
      syncGrillaLayoutState();
      const openId = String(btn.dataset.openStop || '').trim();
      const lat = parseFloat(btn.dataset.stopLat);
      const lng = parseFloat(btn.dataset.stopLng);
      const stopName = btn.dataset.stopName || openId || 'Cabecera';
      if (!openId) {
        if (Number.isFinite(lat) && Number.isFinite(lng) && transitMap?.map) {
          transitMap.map.flyTo([lat, lng], Math.max(15.5, transitMap.map.getZoom()), { duration: 0.6 });
        }
        showToast(`Punta de línea · ${stopName}`, 'info', 2600);
        return;
      }
      const stop = {
        id: openId,
        nombre: stopName,
        lat,
        lng
      };
      openStopRadar(stop, String(linea.codigo));
    });
  });

  const scrollNowCol = (smooth = false) => {
    const wrap = document.getElementById('rec-matrix-scroll');
    const nowTh = wrap?.querySelector('.rec-th-trip.is-now-col');
    if (wrap && nowTh) {
      const stopColW = wrap.querySelector('.rec-th-stop')?.offsetWidth || 135;
      const targetLeft = Math.max(0, nowTh.offsetLeft - stopColW - 8);
      wrap.scrollTo({ left: targetLeft, behavior: smooth ? 'smooth' : 'auto' });
    }
  };
  document.getElementById('btn-rec-scroll-now')?.addEventListener('click', () => {
    haptic('light');
    scrollNowCol(true);
  });
  document.getElementById('btn-rec-export-img')?.addEventListener('click', () => {
    if (!model || !branches.length) return;
    haptic('light');
    const tipoLabel = rv.tipoDia === 'domingo' ? 'Domingo / Feriado' : rv.tipoDia === 'sabado' ? 'Sábado' : rv.tipoDia === 'vacaciones' ? 'Vacaciones' : 'Lun–Vie';
    uiExtras?.openScheduleExportModal({
      linea,
      model,
      branches,
      activeBranchIdx: rv.branchIdx,
      tipoDia: rv.tipoDia,
      tipoLabel,
      serviceFilter: rv.serviceFilter
    });
  });
  document.getElementById('btn-rec-fullscreen')?.addEventListener('click', () => {
    const wrap = document.getElementById('rec-matrix-scroll');
    const prevTop = wrap?.scrollTop || 0;
    const prevLeft = wrap?.scrollLeft || 0;
    state.recorridoView.fullscreen = !state.recorridoView.fullscreen;
    haptic('light');
    renderLineRecorridoView();
    const nextWrap = document.getElementById('rec-matrix-scroll');
    if (nextWrap) {
      nextWrap.scrollTop = prevTop;
      nextWrap.scrollLeft = prevLeft;
    }
    requestAnimationFrame(() => transitMap.invalidateSize());
  });
  if (rv.viewMode === 'grilla' && isTodayTipo && currentTripIdx >= 0) {
    requestAnimationFrame(() => scrollNowCol(false));
  }
}

function renderDrilldown() {
  renderLineasBreadcrumb();
  const query = el.lineasFilterInput.value.trim().toLowerCase();
  const { step, items } = state.drill;

  if (step === 'recorrido') {
    renderLineRecorridoView();
    return;
  }

  if (step === 'flota') {
    renderLineFlotaView();
    return;
  }

  if (step === 'lineas') {
    const families = ['ALL', '102', '103', '104', '105', '106', '108', '109', '902-904'];
    const famLabels = {
      ALL: `Todas (${state.lineas.length})`,
      '102': '102',
      '103': '103',
      '104': '104',
      '105': '105',
      '106': '106',
      '108': '108',
      '109': '109',
      '902-904': '902 · 904'
    };
    const matchesFamily = (desc) => {
      if (query || state.lineFamilyFilter === 'ALL') return true;
      if (state.lineFamilyFilter === '902-904') {
        return desc.startsWith('902') || desc.startsWith('904');
      }
      return desc.startsWith(state.lineFamilyFilter);
    };

    const filtered = state.lineas.filter(
      (l) => l.descripcion.toLowerCase().includes(query) && matchesFamily(l.descripcion.toUpperCase())
    );

    const punctPool =
      state.allFleetBuses && state.allFleetBuses.length > 0
        ? state.allFleetBuses
        : getCachedOfflineBundle()?.activeUnits || [];
    const netPunct = computeNetworkPunctuality(punctPool);

    const familyStripHtml = !query
      ? `
      <div class="line-family-strip" role="group" aria-label="Filtrar por familia de línea">
        ${families
          .map(
            (fam) => `
          <button type="button" class="line-family-chip ${state.lineFamilyFilter === fam ? 'active' : ''}" data-line-family="${fam}" aria-pressed="${state.lineFamilyFilter === fam}">
            ${escapeHtml(famLabels[fam])}
          </button>
        `
          )
          .join('')}
      </div>
    `
      : '';

    el.lineasContent.innerHTML = `
      ${familyStripHtml}
      <div class="lines-grid">
        ${
          filtered.length === 0
            ? `<div class="empty-state"><h3>Sin líneas coincidentes</h3><p>Probá con otro filtro o número de línea.</p></div>`
            : filtered
                .map((l) => {
                  const color = getLineColor(l.descripcion);
                  const sum = state.flotaSummaryByLine.get(Number(l.codigo));
                  const peakOrHoy = sum ? sum.peakSimultaneousToday || sum.cochesHoy || 0 : 0;
                  const activeNow = sum?.activeNow || 0;
                  const swapsNote =
                    sum && sum.replacementSwapsToday > 0
                      ? ` (${sum.cochesHoy} internos · ${sum.replacementSwapsToday} reempl.)`
                      : '';
                  const activeNote = activeNow > 0 ? `${activeNow} en línea ahora · ` : '';
                  const livePillHtml =
                    activeNow > 0
                      ? `<span class="line-live-pill" aria-hidden="true">● ${activeNow} en línea</span>`
                      : '';
                  const linePunct = netPunct.perLine.get(Number(l.codigo));
                  const punctPillHtml =
                    linePunct && linePunct.total > 0
                      ? `<span class="line-punct-pill is-${linePunct.status}" title="Termómetro en vivo: ${linePunct.onTimePct}% a horario${linePunct.avgLateMin > 0 ? ` · atraso prom. -${linePunct.avgLateMin} min` : ''}">${
                          linePunct.avgLateMin >= 5 ? `-${linePunct.avgLateMin}m` : `${linePunct.onTimePct}% ok`
                        }</span>`
                      : '';
                  const countBadge =
                    sum && sum.cochesSemana > 0
                      ? `<span class="line-tile-count" aria-hidden="true" title="${activeNote}Pico simultáneo hoy: ${peakOrHoy}${swapsNote} · ${sum.cochesSemana} en 14 días · ${sum.choferesSemana} choferes">${peakOrHoy > 0 ? `${peakOrHoy} hoy` : `${sum.cochesSemana} (14d)`}</span>`
                      : '';
                  const flotaAria =
                    sum && sum.cochesSemana > 0
                      ? `Ver flota de coches y choferes de línea ${l.descripcion}. ${peakOrHoy} coches simultáneos hoy${
                          sum.replacementSwapsToday > 0 ? ` (${sum.cochesHoy} internos en total)` : ''
                        }, ${sum.cochesSemana} en la semana y ${sum.choferesSemana} choferes`
                      : `Ver flota de coches y choferes de línea ${l.descripcion}`;
                  return `
                    <div class="line-tile" style="--line-color:${color}">
                      <div class="line-tile-head">
                        <button type="button" class="line-tile-title-btn btn-line-recorrido" data-cod="${l.codigo}" data-desc="${escapeHtml(l.descripcion)}" aria-label="Ver paradas en orden de recorrido y horarios de línea ${escapeHtml(l.descripcion)}">
                          <span class="line-plate-mini" aria-hidden="true">${escapeHtml(l.descripcion)}</span>
                          <span class="line-tile-name">Línea ${escapeHtml(l.descripcion)}</span>
                        </button>
                        <div class="line-tile-badges">
                          ${livePillHtml}
                          ${punctPillHtml}
                          ${countBadge}
                        </div>
                      </div>
                      <div class="line-tile-actions line-tile-actions-4">
                        <button type="button" class="tile-mini-btn primary btn-line-recorrido" data-cod="${l.codigo}" data-desc="${escapeHtml(l.descripcion)}" aria-label="Ver paradas ordenadas y horarios de línea ${escapeHtml(l.descripcion)}">Horarios</button>
                        <button type="button" class="tile-mini-btn btn-line-servicios" data-cod="${l.codigo}" data-desc="${escapeHtml(l.descripcion)}" aria-label="Ver servicios y turnos de línea ${escapeHtml(l.descripcion)}">Servicios</button>
                        <button type="button" class="tile-mini-btn btn-line-flota" data-cod="${l.codigo}" data-desc="${escapeHtml(l.descripcion)}" aria-label="${escapeHtml(flotaAria)}">Flota</button>
                        <button type="button" class="tile-mini-btn btn-line-calles" data-cod="${l.codigo}" data-desc="${escapeHtml(l.descripcion)}" aria-label="Ver calles y paradas de línea ${escapeHtml(l.descripcion)}">Calles</button>
                      </div>
                    </div>
                  `;
                })
                .join('')
        }
      </div>
    `;

    el.lineasContent.querySelectorAll('[data-line-family]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const nextFam = chip.dataset.lineFamily || 'ALL';
        if (state.lineFamilyFilter === nextFam) return;
        state.lineFamilyFilter = nextFam;
        haptic('light');
        renderDrilldown();
      });
    });

    el.lineasContent.querySelectorAll('.btn-line-recorrido').forEach((btn) => {
      btn.addEventListener('click', () => openLineRecorrido({ codigo: Number(btn.dataset.cod), descripcion: btn.dataset.desc }));
    });
    el.lineasContent.querySelectorAll('.btn-line-servicios').forEach((btn) => {
      btn.addEventListener('click', () =>
        openLineFlota({ codigo: Number(btn.dataset.cod), descripcion: btn.dataset.desc }, { initialTab: 'servicios' })
      );
    });
    el.lineasContent.querySelectorAll('.btn-line-flota').forEach((btn) => {
      btn.addEventListener('click', () => openLineFlota({ codigo: Number(btn.dataset.cod), descripcion: btn.dataset.desc }));
    });
    el.lineasContent.querySelectorAll('.btn-line-calles').forEach((btn) => {
      btn.addEventListener('click', () => openLineCalles({ codigo: Number(btn.dataset.cod), descripcion: btn.dataset.desc }));
    });
    return;
  }

  const filtered = items.filter((it) => (it.descripcion || '').toLowerCase().includes(query));
  if (filtered.length === 0) {
    el.lineasContent.innerHTML = `<div class="empty-state"><h3>Sin resultados</h3><p>Probá con otro término.</p></div>`;
    return;
  }

  if (step === 'calles') {
    el.lineasContent.innerHTML = filtered
      .map((c) => {
        const prettyCalle = formatStreetName(c.descripcion);
        return `
        <button type="button" class="list-row-btn" data-cod="${c.codigo}" data-desc="${escapeHtml(prettyCalle)}">
          <div class="list-row-main">
            <span class="list-row-title">${escapeHtml(prettyCalle)}</span>
            <span class="list-row-sub">Seleccionar intersección</span>
          </div>
          <span class="row-chevron" aria-hidden="true">›</span>
        </button>
      `;
      })
      .join('');
    el.lineasContent.querySelectorAll('.list-row-btn').forEach((btn) => {
      btn.addEventListener('click', () => openCalleIntersecciones({ codigo: Number(btn.dataset.cod), descripcion: btn.dataset.desc }));
    });
    return;
  }

  if (step === 'intersecciones') {
    el.lineasContent.innerHTML = filtered
      .map((i) => {
        const prettyInter = formatStreetName(i.descripcion);
        return `
        <button type="button" class="list-row-btn" data-cod="${i.codigo}" data-desc="${escapeHtml(prettyInter)}">
          <div class="list-row-main">
            <span class="list-row-title">${escapeHtml(prettyInter)}</span>
            <span class="list-row-sub">Ver paradas en esta esquina</span>
          </div>
          <span class="row-chevron" aria-hidden="true">›</span>
        </button>
      `;
      })
      .join('');
    el.lineasContent.querySelectorAll('.list-row-btn').forEach((btn) => {
      btn.addEventListener('click', () => openInterseccionParadas({ codigo: Number(btn.dataset.cod), descripcion: btn.dataset.desc }));
    });
    return;
  }

  if (step === 'paradas') {
    el.lineasContent.innerHTML = filtered
      .map((p) => {
        const prettyStop = formatStopName(p.descripcion);
        return `
        <div class="stop-list-card">
          <div class="stop-card-top">
            <span class="code-badge">${escapeHtml(p.identificador)}</span>
          </div>
          <div class="stop-card-name">${escapeHtml(prettyStop)}</div>
          <div class="stop-card-foot">
            <button type="button" class="seg-btn seg-btn-xs active btn-open-all" data-id="${escapeHtml(p.identificador)}" data-name="${escapeHtml(prettyStop)}" aria-label="Abrir parada ${escapeHtml(p.identificador)}, ${escapeHtml(prettyStop)}, todas las líneas">Todas las líneas</button>
            <button type="button" class="seg-btn seg-btn-xs btn-open-only" data-id="${escapeHtml(p.identificador)}" data-name="${escapeHtml(prettyStop)}" aria-label="Abrir parada ${escapeHtml(p.identificador)}, ${escapeHtml(prettyStop)}, solo línea ${escapeHtml(state.drill.linea.descripcion)}">Solo ${escapeHtml(state.drill.linea.descripcion)}</button>
          </div>
        </div>
      `;
      })
      .join('');

    el.lineasContent.querySelectorAll('.btn-open-all').forEach((btn) => {
      btn.addEventListener('click', () => openStopRadar({ id: btn.dataset.id, nombre: btn.dataset.name }, '000'));
    });
    el.lineasContent.querySelectorAll('.btn-open-only').forEach((btn) => {
      btn.addEventListener('click', () =>
        openStopRadar({ id: btn.dataset.id, nombre: btn.dataset.name }, String(state.drill.linea.codigo))
      );
    });
  }
}

async function openLineCalles(linea) {
  el.lineasFilterInput.value = '';
  el.btnLineasFilterClear?.classList.add('hidden');
  state.drill = { step: 'calles', linea, calle: null, interseccion: null, items: [] };
  renderLineasBreadcrumb();
  el.lineasContent.innerHTML = `<div class="skeleton-card"></div><div class="skeleton-card"></div>`;
  try {
    const res = await api.calles(linea.codigo);
    state.drill.items = Array.isArray(res.data) ? res.data : [];
    renderDrilldown();
    announce(`Línea ${linea.descripcion}: ${state.drill.items.length} calles disponibles.`);
  } catch (err) {
    el.lineasContent.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

async function openCalleIntersecciones(calle) {
  el.lineasFilterInput.value = '';
  el.btnLineasFilterClear?.classList.add('hidden');
  state.drill = { ...state.drill, step: 'intersecciones', calle, interseccion: null, items: [] };
  renderLineasBreadcrumb();
  el.lineasContent.innerHTML = `<div class="skeleton-card"></div>`;
  try {
    const res = await api.intersecciones(state.drill.linea.codigo, calle.codigo);
    state.drill.items = Array.isArray(res.data) ? res.data : [];
    renderDrilldown();
    announce(`${state.drill.items.length} intersecciones disponibles.`);
  } catch (err) {
    el.lineasContent.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

async function openInterseccionParadas(interseccion) {
  el.lineasFilterInput.value = '';
  el.btnLineasFilterClear?.classList.add('hidden');
  state.drill = { ...state.drill, step: 'paradas', interseccion, items: [] };
  renderLineasBreadcrumb();
  el.lineasContent.innerHTML = `<div class="skeleton-card"></div>`;
  try {
    const res = await api.paradas(state.drill.linea.codigo, state.drill.calle.codigo, interseccion.codigo);
    state.drill.items = Array.isArray(res.data) ? res.data : [];
    renderDrilldown();
    announce(`${state.drill.items.length} ${state.drill.items.length === 1 ? 'parada encontrada' : 'paradas encontradas'}.`);
  } catch (err) {
    el.lineasContent.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

// ============================================================================
// TAB 3: Paradas Cercanas
// ============================================================================
function renderHubs() {
  el.hubsChips.innerHTML = state.hubs
    .map((h, idx) => `<button type="button" class="hub-chip" data-hub-idx="${idx}">${escapeHtml(h.name.replace(/\s*\(Piloto\)/i, ''))}</button>`)
    .join('');

  el.hubsChips.querySelectorAll('.hub-chip').forEach((chip) => {
    chip.addEventListener('click', () => {
      const hub = state.hubs[Number(chip.dataset.hubIdx)];
      if (hub) searchNearbyStops(hub.lat, hub.lng, hub.name);
    });
  });

  el.cercanasList.innerHTML = `
    <div class="empty-state">
      <div class="empty-state-icon" aria-hidden="true">◎</div>
      <h3>Buscá paradas a tu alrededor</h3>
      <p>Usá tu GPS, tocá el centro del mapa o elegí una zona de Corrientes.</p>
    </div>
  `;
}

async function searchNearbyStops(lat, lng, label = 'esta zona') {
  switchTab('cercanas');
  el.cercanasList.innerHTML = `<div class="skeleton-card"></div><div class="skeleton-card"></div>`;

  try {
    const res = await api.paradasCercanas(lat, lng);
    const stops = Array.isArray(res.data) ? res.data : [];
    state.nearbyStops = stops;

    if (stops.length === 0) {
      el.cercanasList.innerHTML = `<div class="empty-state"><h3>Sin paradas cercanas</h3><p>No encontramos paradas cerca de ${escapeHtml(label)}.</p></div>`;
      announce(`No se encontraron paradas cerca de ${label}.`);
      return;
    }

    transitMap.showNearbyStops(stops, { lat, lng });

    el.cercanasList.innerHTML = stops
      .map((s) => {
        const sLat = parseFloat(s.latitud);
        const sLng = parseFloat(s.longitud);
        const dist = distanceMeters(lat, lng, sLat, sLng);
        const prettyStop = formatStopName(s.descripcion);
        const prettyStreet = formatStreetName(s.callePrincipal || '');
        const openAria = `Abrir radar de parada ${s.identificador}, ${prettyStop}, a ${formatDistance(dist)}${
          s.lineas ? `, líneas ${s.lineas}` : ''
        }`;
        return `
          <div class="stop-list-card is-card-clickable" data-nearby-id="${escapeHtml(s.identificador)}" data-nearby-name="${escapeHtml(
            prettyStop
          )}" data-nearby-lat="${sLat}" data-nearby-lng="${sLng}">
            <div class="stop-card-top">
              <span class="code-badge">${escapeHtml(s.identificador)}</span>
              <span class="mono-meta">${formatDistance(dist)} · ${formatWalkMin(dist)}</span>
            </div>
            <div class="stop-card-name">${escapeHtml(prettyStop)}</div>
            <div class="stop-card-lines">${escapeHtml(s.lineas || '')}</div>
            <div class="stop-card-foot">
              <span class="mono-meta">${escapeHtml(prettyStreet)}</span>
              <button type="button" class="seg-btn seg-btn-xs active btn-nearby-open" data-id="${escapeHtml(s.identificador)}" data-name="${escapeHtml(
                prettyStop
              )}" data-lat="${sLat}" data-lng="${sLng}" aria-label="${escapeHtml(openAria)}">Abrir radar →</button>
            </div>
          </div>
        `;
      })
      .join('');

    el.cercanasList.querySelectorAll('.stop-list-card[data-nearby-id]').forEach((card) => {
      card.addEventListener('click', (e) => {
        if (e.target.closest('.btn-nearby-open')) return;
        openStopRadar(
          {
            id: card.dataset.nearbyId,
            nombre: card.dataset.nearbyName,
            lat: parseFloat(card.dataset.nearbyLat),
            lng: parseFloat(card.dataset.nearbyLng)
          },
          '000'
        );
      });
    });

    el.cercanasList.querySelectorAll('.btn-nearby-open').forEach((btn) => {
      btn.addEventListener('click', () => {
        openStopRadar(
          { id: btn.dataset.id, nombre: btn.dataset.name, lat: parseFloat(btn.dataset.lat), lng: parseFloat(btn.dataset.lng) },
          '000'
        );
      });
    });

    announce(`Se encontraron ${stops.length} paradas cerca de ${label}.`);
  } catch (err) {
    el.cercanasList.innerHTML = `<div class="empty-state"><h3>Error</h3><p>${escapeHtml(err.message)}</p></div>`;
  }
}

async function locateUserGps() {
  showToast('Obteniendo ubicación GPS...', 'info', 1800);
  try {
    const { latitude, longitude, accuracy } = await getCurrentPosition({ enableHighAccuracy: true, timeout: 9000 });
    haptic('light');
    transitMap.setUserLocation(latitude, longitude, accuracy);
    searchNearbyStops(latitude, longitude, 'tu ubicación');
  } catch (err) {
    const denied = err?.code === 1 || /denied|permiso/i.test(String(err?.message || ''));
    showToast(
      denied
        ? 'Sin permiso de ubicación. Mostrando paradas en el centro de Corrientes.'
        : 'No se pudo obtener tu ubicación. Mostrando el centro de Corrientes.',
      'warn'
    );
    searchNearbyStops(CORRIENTES_CENTER.lat, CORRIENTES_CENTER.lng, 'Centro de Corrientes');
  }
}

// ============================================================================
// Global Search (Accessible Combobox)
// ============================================================================
function closeSearchDropdown() {
  el.searchDropdown.classList.add('hidden');
  el.globalSearch.setAttribute('aria-expanded', 'false');
}

let fleetSearchTimer = null;
let fleetSearchSeq = 0;

function renderSearchDropdownItems(results, isSearchingServer = false) {
  if (results.length === 0) {
    el.searchDropdown.innerHTML = isSearchingServer
      ? `<div class="search-item" role="option" aria-disabled="true"><div class="search-item-main"><span class="search-item-title">Buscando coches y choferes...</span><span class="search-item-sub">Consultando la flota del sistema</span></div></div>`
      : `<div class="search-item" role="option" aria-disabled="true"><div class="search-item-main"><span class="search-item-title">Sin coincidencias</span><span class="search-item-sub">Ingresá una parada (CT31498), línea (106A), coche (4123) o chofer</span></div></div>`;
  } else {
    el.searchDropdown.innerHTML = results
      .slice(0, 10)
      .map(
        (r, i) => `
        <button type="button" class="search-item" role="option" data-res-idx="${i}">
          <div class="search-item-main">
            <span class="search-item-title">${escapeHtml(r.title)}</span>
            <span class="search-item-sub">${escapeHtml(r.sub)}</span>
          </div>
          <span class="code-badge" ${r.color ? `style="background:${r.color};color:#fff"` : ''}>${escapeHtml(r.badge)}</span>
        </button>
      `
      )
      .join('');

    el.searchDropdown.querySelectorAll('.search-item[data-res-idx]').forEach((item) => {
      item.addEventListener('click', () => {
        const res = results[Number(item.dataset.resIdx)];
        closeSearchDropdown();
        el.globalSearch.value = '';
        el.btnSearchClear?.classList.add('hidden');
        proModules?.toggleSearchCapsule?.(false);
        res?.action();
      });
    });
  }
  el.searchDropdown.classList.remove('hidden');
  el.globalSearch.setAttribute('aria-expanded', 'true');
}

function renderGlobalSearchResults(rawQuery) {
  const q = rawQuery.trim();
  if (fleetSearchTimer) {
    clearTimeout(fleetSearchTimer);
    fleetSearchTimer = null;
  }
  if (!q) {
    closeSearchDropdown();
    return;
  }

  const upper = q.toUpperCase();
  const baseResults = [];

  if (/^CT\d{3,6}V?$/.test(upper)) {
    const catHit = state.catalogo?.stopById?.get(upper);
    baseResults.push({
      title: catHit ? formatStopName(catHit.nombre) : `Ir a parada ${upper}`,
      sub: 'Consultar arribos de todas las líneas',
      badge: upper,
      action: () =>
        openStopRadar(
          catHit || { id: upper, nombre: `Parada ${upper}` },
          '000'
        )
    });
  }

  const knownStops = [...state.favorites, ...state.quickStops];
  const seenStop = new Set(baseResults.map((r) => r.badge));
  for (const s of knownStops) {
    if (seenStop.has(s.id)) continue;
    if (`${s.id} ${s.nombre} ${s.alias || ''}`.toUpperCase().includes(upper)) {
      seenStop.add(s.id);
      baseResults.push({
        title: formatStopName(s.nombre),
        sub: s.alias ? `${s.alias} · Todas las líneas` : 'Parada · Todas las líneas',
        badge: s.id,
        action: () => openStopRadar(s, '000')
      });
    }
  }

  for (const l of state.lineas) {
    if (l.descripcion.toUpperCase().includes(upper)) {
      baseResults.push({
        title: `Línea ${l.descripcion}`,
        sub: 'Paradas en orden, horarios, servicios y flota',
        badge: l.descripcion,
        color: getLineColor(l.descripcion),
        action: () => {
          switchTab('lineas');
          openLineRecorrido(l);
        }
      });
    }
  }

  // Search full offline Corrientes stops catalog (1,000+ stops by code or street name)
  if (q.length >= 2 && state.catalogo?.paradas?.length && baseResults.length < 6) {
    for (const s of state.catalogo.paradas) {
      if (baseResults.length >= 6) break;
      if (seenStop.has(s.id)) continue;
      if (`${s.id} ${s.nombre}`.toUpperCase().includes(upper)) {
        seenStop.add(s.id);
        const linesTxt = (s.lineas || [])
          .map((c) => state.catalogo.lineByCode.get(Number(c))?.descripcion)
          .filter(Boolean)
          .slice(0, 5)
          .join(', ');
        baseResults.push({
          title: formatStopName(s.nombre) || s.nombre,
          sub: linesTxt || 'Parada · Todas las líneas',
          badge: s.id,
          action: () => openStopRadar(s, '000')
        });
      }
    }
  }

  const shouldSearchFleet = q.length >= 2 && !/^CT\d{3,6}V?$/.test(upper);
  renderSearchDropdownItems(baseResults, shouldSearchFleet && baseResults.length === 0);

  if (shouldSearchFleet) {
    const mySeq = ++fleetSearchSeq;
    fleetSearchTimer = setTimeout(async () => {
      try {
        const res = await api.flotaBuscar(q);
        if (mySeq !== fleetSearchSeq) return;
        if (el.globalSearch.value.trim() !== q) return;
        const hits = Array.isArray(res?.data?.results) ? res.data.results : [];
        const todayKey = res?.data?.dayKey || getArgentinaDayKey();
        const nowSecSearch = getArgentinaSecOfDay();
        const parseHHMMSecQuick = (hhmm) => {
          const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
          if (!m) return null;
          let s = Number(m[1]) * 3600 + Number(m[2]) * 60;
          if (s < 3 * 3600) s += 86400;
          return s;
        };
        const fleetItems = hits.slice(0, 6).map((h) => {
          const seen = formatRosterSeenInfo(h.lastSeenAt, h.lastDayKey, todayKey);
          const hitEntityType = h.type === 'chofer' ? 'chofer' : 'coche';
          const cachedBranches = state.routeBranchesCache.get(Number(h.codigoLinea)) || [];
          const cachedHor = state.horariosArchiveCache.get(Number(h.codigoLinea)) || null;
          const cachedModel =
            cachedBranches.length && cachedHor
              ? buildEffectiveLineScheduleModel(Number(h.codigoLinea), cachedBranches, todayKey).model
              : null;
          const endSecQuick = parseHHMMSecQuick(h.lastTurnoEnd);
          const hitComp =
            h.lastDayKey === todayKey && (cachedModel || endSecQuick !== null)
              ? evaluateServiceCompletionStatus(
                  {
                    lat: h.lastLat,
                    lng: h.lastLng,
                    ultimaFechaHoraGPS: h.lastGps,
                    lastSeenAt: h.lastSeenAt,
                    desvioSec: h.lastDesvioSec,
                    desvioRaw: h.lastDesvioRaw,
                    serviceNumber: h.lastServiceNum,
                    turnoIndex: h.lastTurnoIdx || 1,
                    turnoEndSec: endSecQuick
                  },
                  cachedModel,
                  nowSecSearch,
                  {
                    entityType: hitEntityType,
                    srvMeta:
                      h.lastServiceNum > 0 || endSecQuick !== null
                        ? {
                            serviceNumber: h.lastServiceNum,
                            turnoIndex: h.lastTurnoIdx || 1,
                            endSec: endSecQuick
                          }
                        : null
                  }
                )
              : null;
          const effLive = Boolean(h.enLineaAhora && !hitComp?.finished);
          const statusTxt = effLive
            ? 'En línea'
            : hitComp?.finished
              ? hitComp.expectedEndHHMM
                ? `Fin ${hitComp.expectedEndHHMM}`
                : 'Finalizó'
              : seen.badge;
          const srvPart =
            h.lastServiceNum > 0
              ? `Srv ${h.lastServiceNum}${h.lastTurnoStart && h.lastTurnoEnd ? ` (${h.lastTurnoStart}–${h.lastTurnoEnd})` : ''}`
              : '';
          const title =
            h.type === 'chofer'
              ? `${h.choferNombre}${h.choferLegajo ? ` (${h.choferLegajo})` : ''}`
              : `Coche #${h.coche}`;
          const subParts = [
            statusTxt,
            h.type === 'chofer'
              ? h.coche
                ? `Coche #${h.coche}`
                : ''
              : h.choferNombre || '',
            srvPart,
            'Ver en mapa'
          ].filter(Boolean);
          return {
            title,
            sub: subParts.join(' · '),
            badge: h.descripcionLinea,
            color: getLineColor(h.descripcionLinea),
            action: () =>
              locateFleetUnitOnMap({
                codLinea: h.codigoLinea,
                lineName: h.descripcionLinea,
                coche: h.coche,
                choferNombre: h.choferNombre,
                choferLegajo: h.choferLegajo,
                esAdaptado: h.esAdaptado,
                lat:
                  hitComp?.finished && hitComp.snapToTerminal && Number.isFinite(hitComp.terminalLat)
                    ? hitComp.terminalLat
                    : h.lastLat,
                lng:
                  hitComp?.finished && hitComp.snapToTerminal && Number.isFinite(hitComp.terminalLng)
                    ? hitComp.terminalLng
                    : h.lastLng,
                bandera: h.lastBandera,
                lastGps: h.lastGps,
                lastStopId: h.lastStopId,
                desvioRaw: h.lastDesvioRaw,
                desvioSec: h.lastDesvioSec,
                enLineaAhora: effLive,
                lastSeenLabel: seen.whenShort,
                entityType: hitEntityType,
                serviceMeta:
                  h.lastServiceNum > 0
                    ? {
                        serviceNumber: h.lastServiceNum,
                        turnoIndex: h.lastTurnoIdx || 1,
                        serviceTurnosCount: 0,
                        lapNumber: h.lastLapNum || null,
                        shiftLaps: h.lastShiftLaps || null,
                        startHHMM: h.lastTurnoStart || '',
                        endHHMM: h.lastTurnoEnd || ''
                      }
                    : null
              })
          };
        });

        // Show fleet matches first when query looks like a driver name or 3-4 digit car number
        const combined =
          fleetItems.length > 0 && baseResults.length <= 3
            ? [...fleetItems, ...baseResults]
            : [...baseResults.slice(0, 4), ...fleetItems];
        renderSearchDropdownItems(combined, false);
      } catch {
        if (mySeq === fleetSearchSeq && baseResults.length === 0) {
          renderSearchDropdownItems([], false);
        }
      }
    }, 200);
  }
}

// ============================================================================
// Events & Clean Init
// ============================================================================
function bindEvents() {
  const tabArr = Array.from(el.tabs);
  tabArr.forEach((tab, idx) => {
    tab.addEventListener('click', () => {
      switchTab(tab.dataset.tab);
      announce(`Sección ${tab.textContent.trim()}.`);
    });
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const nextIdx = (idx + (e.key === 'ArrowRight' ? 1 : -1) + tabArr.length) % tabArr.length;
        const nextTab = tabArr[nextIdx];
        switchTab(nextTab.dataset.tab);
        nextTab.focus();
      }
    });
  });

  el.btnBrandHome.addEventListener('click', resetToWelcome);

  // Single delegated listeners for high-frequency panels (zero listener leaks/churn)
  el.lineFilterStrip.addEventListener('click', handleLineFilterClick);
  el.arribosList.addEventListener('click', handleArribosListClick);
  el.horariosPanel.addEventListener('click', handleHorariosPanelClick);

  el.btnThemeToggle.addEventListener('click', openThemeModal);
  el.btnThemeClose?.addEventListener('click', closeThemeModal);
  el.themeModal?.addEventListener('click', (e) => {
    if (e.target === el.themeModal) closeThemeModal();
  });
  el.themeSwatches?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-theme-hex]');
    if (!btn) return;
    haptic('light');
    applyTheme(btn.dataset.themeHex);
  });
  el.themeCustomColor?.addEventListener('input', (e) => {
    applyTheme(e.target.value);
  });

  el.btnSoundToggle.addEventListener('click', () => {
    state.soundEnabled = !state.soundEnabled;
    try {
      localStorage.setItem(STORAGE_SOUND_KEY, String(state.soundEnabled));
    } catch {
      // ignore
    }
    el.btnSoundToggle.setAttribute('aria-pressed', String(state.soundEnabled));
    el.btnSoundToggle.setAttribute(
      'aria-label',
      state.soundEnabled ? 'Alertas sonoras activadas' : 'Alertas sonoras desactivadas'
    );
    el.iconSoundOn.classList.toggle('hidden', !state.soundEnabled);
    el.iconSoundOff.classList.toggle('hidden', state.soundEnabled);
    uiExtras?.syncSoundPref(state.soundEnabled);
    proModules?.syncLiveBadge?.();
    if (state.soundEnabled) playSubtleTick();
    announce(state.soundEnabled ? 'Alertas sonoras activadas.' : 'Alertas sonoras desactivadas.');
  });

  el.btnLiveMode.addEventListener('click', async () => {
    state.simulateMode = !state.simulateMode;
    updateSignalPill();
    if (state.simulateMode) {
      showToast('EN VIVO: movimiento continuo y predicción por horarios', 'success');
      if (state.activeStop) {
        await fetchArribos(false);
        if (state.arribos.length > 0) startSimLoop();
      }
      if (state.trackedUnit?.buses?.length > 0) {
        reconcileCityFleetSim(state.trackedUnit.buses, { keepOtherKeys: true });
        transitMap.updateBuses(state.trackedUnit.buses, {
          filterLine: 'ALL',
          selectedBusKey: state.selectedBusKey,
          simulateMode: true
        });
        if (state.trackedUnit.buses.some((b) => !b.serviceFinished && b.enLineaAhora !== false)) {
          startSimLoop();
        }
      }
      if (state.allFleetMode && state.allFleetBuses.length > 0) {
        reconcileCityFleetSim(state.allFleetBuses);
        transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: state.selectedBusKey, simulateMode: state.simulateMode });
        startSimLoop();
      }
    } else {
      stopSimLoop();
      showToast('ULT. GPS: última actualización satelital real', 'info');
      if (state.activeStop) {
        if (state.isOffline) {
          // Drop schedule-only synthetic buses when viewing static ULT. GPS offline
          state.arribos = state.arribos.filter((b) => !b.isPredicted);
          await renderOfflineOrFallback(false);
        } else {
          await fetchArribos(false);
        }
      }
      if (state.trackedUnit?.buses?.length > 0) {
        for (const b of state.trackedUnit.buses) {
          if (!b.serviceFinished && typeof b.rawLat === 'number' && typeof b.rawLng === 'number') {
            b.lat = b.rawLat;
            b.lng = b.rawLng;
          }
        }
        transitMap.updateBuses(state.trackedUnit.buses, {
          filterLine: 'ALL',
          selectedBusKey: state.selectedBusKey,
          simulateMode: false
        });
      }
      if (state.allFleetMode && state.allFleetBuses.length > 0) {
        for (const b of state.allFleetBuses) {
          if (!b.serviceFinished && typeof b.rawLat === 'number' && typeof b.rawLng === 'number') {
            b.lat = b.rawLat;
            b.lng = b.rawLng;
          }
        }
        transitMap.updateAllFleetBuses(state.allFleetBuses, { selectedBusKey: state.selectedBusKey, simulateMode: state.simulateMode });
      }
    }
  });

  el.btnOppositeStop?.addEventListener('click', async () => {
    if (!state.activeStop) return;
    haptic('light');
    if (!state.catalogo) {
      state.catalogo = await api.catalogo().catch(() => null);
    }
    const catStop = state.catalogo?.stopById?.get(String(state.activeStop.id || '').toUpperCase());
    if (Array.isArray(catStop?.lineas) && catStop.lineas.length > 0) {
      await ensureBranchesLoaded(catStop.lineas.slice(0, 6));
    }
    const opp = findOppositeStop(state.activeStop, state.catalogo, state.routeBranchesCache);
    if (!opp) {
      showToast('No encontramos parada de mano contraria a menos de 500 m.', 'info', 2800);
      return;
    }
    showToast(`Cambiando a mano de enfrente: ${opp.nombre} (${opp.id})`, 'info', 2200);
    openStopRadar(opp, state.codLineaQuery || '000');
  });

  el.btnToggleFav.addEventListener('click', toggleActiveStopFavorite);
  el.btnShareStop.addEventListener('click', async () => {
    if (!state.activeStop) return;
    const result = await shareStop({
      id: state.activeStop.id,
      nombre: state.activeStop.nombre,
      codLinea: state.codLineaQuery
    });
    if (result === 'copied') showToast(`Enlace copiado para ${state.activeStop.id}`, 'success');
    else if (result === 'failed') showToast(`Parada actual: ${state.activeStop.id}`, 'info');
  });

  el.btnShowRoutes.addEventListener('click', toggleActiveStopRoutes);
  el.btnToggleHorarios.addEventListener('click', toggleHorariosView);
  el.btnFitFleet.addEventListener('click', () => {
    const visible =
      state.filterLine === 'ALL'
        ? state.arribos
        : state.arribos.filter((b) => b.descripcionLinea === state.filterLine);
    transitMap.fitFleet(visible);
  });

  el.btnCloseInspector.addEventListener('click', closeBusInspector);
  el.btnInspBoard?.addEventListener('click', async () => {
    const bus = getCurrentlySelectedBus();
    if (!bus) return;
    haptic('medium');
    const snap = uiExtras?.getLiveTripSnapshot();
    const carId = String(bus.identificadorCoche || '').trim();
    const isThisOnboard = Boolean(
      snap?.phase === 'onboard' &&
        ((carId && snap.coche === carId) || Number(snap.codLinea) === Number(bus.codigoLinea))
    );
    const isThisArmed = Boolean(
      snap?.phase === 'boarding_armed' &&
        ((carId && snap.coche === carId) || Number(snap.codLinea) === Number(bus.codigoLinea))
    );
    if (isThisOnboard) {
      uiExtras?.alightFromBus();
    } else if (isThisArmed) {
      await uiExtras?.requestBoardBus(bus, { rideRole: 'passenger', immediate: true });
    } else {
      uiExtras?.openBoardModeModal(bus);
    }
    syncKeepAwake();
    updateInspectorFields(bus);
  });
  el.btnInspLed?.addEventListener('click', () => {
    haptic('light');
    openDriverLedMode();
  });
  el.ledNextStopBox?.addEventListener('click', () => {
    haptic('light');
    openDriverLedStopsList();
  });
  el.btnLedStopsClose?.addEventListener('click', () => {
    haptic('light');
    closeDriverLedStopsList();
  });
  el.btnLedMap?.addEventListener('click', () => {
    haptic('light');
    closeDriverLedMode();
  });
  el.btnLedAlight?.addEventListener('click', () => {
    haptic('medium');
    uiExtras?.alightFromBus();
  });
  el.btnTurnoLapsClose?.addEventListener('click', () => {
    haptic('light');
    closeTurnoCabeceraModal();
  });
  el.turnoLapsModal?.addEventListener('click', (e) => {
    if (e.target === el.turnoLapsModal) closeTurnoCabeceraModal();
  });
  el.btnInspFavCar?.addEventListener('click', () => {
    const carId = el.btnInspFavCar.dataset.carId;
    if (!carId) return;
    haptic('light');
    const nowFav = uiExtras?.toggleEntityFavorite({
      type: 'coche',
      id: carId,
      label: `Coche #${carId}`,
      lineName: el.btnInspFavCar.dataset.lineName || '',
      codLinea: Number(el.btnInspFavCar.dataset.codLinea) || 0
    });
    el.btnInspFavCar.textContent = nowFav ? '★' : '☆';
    el.btnInspFavCar.classList.toggle('active', Boolean(nowFav));
  });
  el.btnInspProfile?.addEventListener('click', () => {
    const carId = el.btnInspProfile.dataset.carId;
    if (!carId) return;
    haptic('light');
    uiExtras?.openEntityProfileModal('coche', carId, {
      lineName: el.btnInspProfile.dataset.lineName || '',
      codLinea: Number(el.btnInspProfile.dataset.codLinea) || 0
    });
  });
  el.btnInspCarAlert?.addEventListener('click', () => {
    const carId = el.btnInspCarAlert.dataset.carId;
    const cod = Number(el.btnInspCarAlert.dataset.codLinea);
    if (!carId || !cod) return;
    haptic('medium');
    const armed = uiExtras?.toggleCarAlert(cod, carId, el.btnInspCarAlert.dataset.lineName || '');
    el.btnInspCarAlert.textContent = armed ? '🔔✓' : '🔔';
    el.btnInspCarAlert.classList.toggle('active', Boolean(armed));
    if (armed) ensureNotificationPermission().catch(() => {});
  });
  el.inspLineBadge?.addEventListener('click', () => {
    const cod = Number(el.inspLineBadge.dataset.codLinea);
    const name = el.inspLineBadge.dataset.lineName || el.inspLineBadge.textContent?.trim();
    if (!cod) return;
    haptic('light');
    const linea =
      state.lineas.find((l) => Number(l.codigo) === cod) ||
      state.catalogo?.lineByCode?.get(cod) || {
        codigo: cod,
        descripcion: name || `L${cod}`
      };
    switchTab('lineas');
    if (isBottomSheetLayout() && getSheetIndex() === 0) {
      setSheetIndex(1, { silent: true });
    }
    openLineFlota(linea);
    announce(`Abriendo coches, choferes y servicios de Línea ${linea.descripcion}.`);
  });
  el.btnInspTrack?.addEventListener('click', () => {
    const key = el.btnInspTrack.dataset.busKey || state.selectedBusKey;
    const bus = state.allFleetBuses.find((b) => b.key === key);
    if (!bus) return;
    locateFleetUnitOnMap({
      codLinea: bus.codigoLinea,
      lineName: bus.descripcionLinea,
      coche: bus.identificadorCoche,
      choferNombre: bus.choferNombre,
      choferLegajo: bus.choferLegajo,
      esAdaptado: bus.esAdaptado,
      lat: bus.rawLat ?? bus.lat,
      lng: bus.rawLng ?? bus.lng,
      bandera: bus.realBandera || bus.descripcionBandera,
      lastGps: bus.ultimaFechaHoraGPS,
      lastStopId: bus.lastStopId,
      desvioRaw: bus.desvio?.raw || '',
      desvioSec: bus.desvio?.seconds || 0,
      enLineaAhora: true,
      serviceMeta: bus.serviceNumber
        ? {
            serviceNumber: bus.serviceNumber,
            turnoIndex: bus.turnoIndex || 1,
            serviceTurnosCount: bus.serviceTurnosCount || 1,
            lapNumber: bus.lapNumber,
            shiftLaps: bus.shiftLaps,
            isCortado: bus.isCortadoBlock,
            resumesFromCortado: Boolean(bus.resumesFromCortado),
            isRelevoEnLinea: bus.isRelevoEnLinea,
            relevoFromPrev: Boolean(bus.relevoFromPrev),
            relevoToNext: Boolean(bus.relevoToNext),
            startPlace: bus.startPlace || '',
            endPlace: bus.endPlace || '',
            relevoPlace: bus.relevoPlace || '',
            prevRelevoPlace: bus.prevRelevoPlace || '',
            endSec: typeof bus.turnoEndSec === 'number' ? bus.turnoEndSec : null,
            startHHMM: bus.turnoStart,
            endHHMM: bus.turnoEnd
          }
        : null
    });
  });
  el.btnInspCenter?.addEventListener('click', () => {
    const bus = getCurrentlySelectedBus();
    if (bus) {
      haptic('light');
      state.followSelectedBus = !bus.serviceFinished;
      syncInspectorLayoutHeight();
      transitMap.focusBus(bus, Math.max(16, transitMap.map.getZoom()));
      updateInspectorFields(bus);
    }
  });
  el.btnInspRoute.addEventListener('click', () => {
    const cod = el.btnInspRoute.dataset.codLinea;
    const name = el.btnInspRoute.dataset.lineName;
    if (cod) loadRouteForLine(cod, name, { clearExisting: true, fit: true });
  });

  el.btnChangelog?.addEventListener('click', () => {
    haptic('light');
    openChangelogModal();
  });
  el.btnChangelogClose?.addEventListener('click', closeChangelogModal);
  el.changelogModal?.addEventListener('click', (e) => {
    if (e.target === el.changelogModal) closeChangelogModal();
  });
  onPwaInstallAvailable((available) => {
    if (el.changelogPwaBar) {
      el.changelogPwaBar.classList.toggle('hidden', !available || isPwaInstalled());
    }
  });
  el.btnPwaInstall?.addEventListener('click', async () => {
    const outcome = await promptPwaInstall();
    if (outcome === 'accepted') {
      showToast('Direct instalado como app (PWA)', 'success', 2600);
      el.changelogPwaBar?.classList.add('hidden');
    } else if (outcome === 'unavailable') {
      showToast('Usá el menú de tu navegador → "Instalar aplicación"', 'info', 3000);
    }
  });

  el.btnEventsTimeline?.addEventListener('click', () => openEventsModal());
  el.btnEventsRefresh?.addEventListener('click', () => {
    haptic('light');
    loadEventsTimelineData({ forceBundle: true, scrollToNow: false, silent: false });
  });
  el.btnCloseEventsModal?.addEventListener('click', () => closeEventsModal({ focusMap: true }));
  el.btnEventsPrevDay?.addEventListener('click', () => changeEventsDay(state.eventsDayOffset - 1));
  el.btnEventsNextDay?.addEventListener('click', () => changeEventsDay(state.eventsDayOffset + 1));
  el.btnEventsTodayReset?.addEventListener('click', () => {
    if (state.eventsDayOffset !== 0) {
      changeEventsDay(0);
    }
  });
  el.eventsFilterInput?.addEventListener('input', (e) => {
    state.eventsQuery = e.target.value || '';
    eventsLastRenderedHtml = '';
    renderEventsTimeline({ scrollToNow: false, preserveScroll: false });
  });
  el.eventsTypeFilters?.addEventListener('click', (e) => {
    const jumpBtn = e.target.closest('#btn-events-jump-now');
    if (jumpBtn) {
      haptic('light');
      scrollEventsToNow('smooth');
      return;
    }
    const pill = e.target.closest('[data-events-filter]');
    if (!pill) return;
    const nextFilter = pill.dataset.eventsFilter || 'all';
    if (state.eventsFilter === nextFilter) return;
    state.eventsFilter = nextFilter;
    eventsLastRenderedHtml = '';
    haptic('light');
    renderEventsTimeline({ scrollToNow: false, preserveScroll: false });
    if (el.eventsTimelineBody) el.eventsTimelineBody.scrollTop = 0;
  });
  el.eventsTimelineBody?.addEventListener('click', handleEventsTimelineClick);
  el.eventsTimelineBody?.addEventListener(
    'touchstart',
    () => {
      eventsUserTouching = true;
      if (eventsTouchReleaseTimer) {
        clearTimeout(eventsTouchReleaseTimer);
        eventsTouchReleaseTimer = null;
      }
    },
    { passive: true }
  );
  const onEventsTouchEnd = () => {
    if (eventsTouchReleaseTimer) clearTimeout(eventsTouchReleaseTimer);
    eventsTouchReleaseTimer = setTimeout(() => {
      eventsUserTouching = false;
      eventsTouchReleaseTimer = null;
      if (eventsDeferredSilentRender && state.eventsModalOpen) {
        eventsDeferredSilentRender = false;
        renderEventsTimeline({ scrollToNow: false, preserveScroll: true });
      }
    }, 350);
  };
  el.eventsTimelineBody?.addEventListener('touchend', onEventsTouchEnd, { passive: true });
  el.eventsTimelineBody?.addEventListener('touchcancel', onEventsTouchEnd, { passive: true });

  el.btnAllBuses?.addEventListener('click', () => toggleAllFleetMode());
  el.btnAllBusesList?.addEventListener('click', () => toggleAllFleetRosterModal());
  el.btnCloseAllFleetRoster?.addEventListener('click', closeAllFleetRosterModal);
  el.allFleetRoster?.addEventListener('click', (e) => {
    if (e.target === el.allFleetRoster) closeAllFleetRosterModal();
  });
  [el.btnRosterTabCoches, el.btnRosterTabChoferes].forEach((tabBtn) => {
    tabBtn?.addEventListener('click', () => {
      const nextTab = tabBtn.dataset.rosterTab === 'choferes' ? 'choferes' : 'coches';
      if (state.allFleetRosterTab === nextTab) return;
      state.allFleetRosterTab = nextTab;
      haptic('light');
      if (el.allFleetRosterBody) el.allFleetRosterBody.scrollTop = 0;
      renderAllFleetRoster();
    });
  });
  el.allFleetRosterFilter?.addEventListener('input', (e) => {
    state.allFleetRosterQuery = e.target.value || '';
    renderAllFleetRoster();
  });
  el.fleetRosterQuickFilters?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-roster-quick]');
    if (!btn) return;
    const next = btn.dataset.rosterQuick || 'all';
    if (state.allFleetRosterQuickFilter === next) return;
    state.allFleetRosterQuickFilter = next;
    haptic('light');
    if (el.allFleetRosterBody) el.allFleetRosterBody.scrollTop = 0;
    renderAllFleetRoster();
  });
  el.allFleetRosterBody?.addEventListener('click', (e) => {
    const profBtn = e.target.closest('.btn-roster-profile');
    if (profBtn) {
      e.stopPropagation();
      haptic('light');
      uiExtras?.openEntityProfileModal(profBtn.dataset.entType, profBtn.dataset.entId, {
        lineName: profBtn.dataset.entLine || '',
        codLinea: Number(profBtn.dataset.entCod) || 0
      });
      return;
    }
    const favBtn = e.target.closest('.btn-roster-fav');
    if (favBtn) {
      e.stopPropagation();
      haptic('light');
      uiExtras?.toggleEntityFavorite({
        type: favBtn.dataset.entType,
        id: favBtn.dataset.entId,
        label: favBtn.dataset.entLabel || favBtn.dataset.entId,
        sub: favBtn.dataset.entSub || '',
        lineName: favBtn.dataset.entLine || '',
        codLinea: Number(favBtn.dataset.entCod) || 0
      });
      renderAllFleetRoster();
      return;
    }
    const row = e.target.closest('[data-roster-bus-key]');
    if (!row) return;
    const busKey = row.dataset.rosterBusKey;
    if (!busKey) return;
    closeAllFleetRosterModal();
    openAllFleetBusInspector(busKey);
  });
  el.allFleetRosterBody?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button')) return;
    const row = e.target.closest('[data-roster-bus-key]');
    if (!row) return;
    e.preventDefault();
    const busKey = row.dataset.rosterBusKey;
    if (!busKey) return;
    closeAllFleetRosterModal();
    openAllFleetBusInspector(busKey);
  });
  el.btnMapLocate?.addEventListener('click', () => {
    haptic('light');
    locateUserGps();
  });
  el.btnZoomIn.addEventListener('click', () => transitMap.zoomIn());
  el.btnZoomOut.addEventListener('click', () => transitMap.zoomOut());
  el.btnMapCenterStop.addEventListener('click', () => transitMap.focusStop(16));
  el.btnMapScanArea.addEventListener('click', () => {
    const c = transitMap.getCenter();
    searchNearbyStops(c.lat, c.lng, 'el centro del mapa');
  });

  el.btnLocateMe.addEventListener('click', locateUserGps);
  el.btnSearchMapCenter.addEventListener('click', () => {
    const c = transitMap.getCenter();
    searchNearbyStops(c.lat, c.lng, 'el centro del mapa');
  });

  // Alias modal (replaces legacy window.prompt, includes Tab focus trap)
  el.aliasModalForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    const fav = state.favorites.find((x) => x.id === state.editingFavId);
    if (fav) {
      fav.alias = el.aliasModalInput.value.trim();
      saveFavorites();
      haptic('light');
      showToast(fav.alias ? `Etiqueta guardada: ${fav.alias}` : 'Etiqueta eliminada', 'success', 2000);
    }
    closeAliasModal();
  });
  el.btnAliasClose?.addEventListener('click', closeAliasModal);
  el.btnAliasCancel?.addEventListener('click', closeAliasModal);
  el.aliasModal?.addEventListener('click', (e) => {
    if (e.target === el.aliasModal) closeAliasModal();
  });

  const syncLineasClearBtn = () => {
    el.btnLineasFilterClear?.classList.toggle('hidden', !el.lineasFilterInput.value);
  };
  const syncGlobalClearBtn = () => {
    el.btnSearchClear?.classList.toggle('hidden', !el.globalSearch.value);
  };

  el.lineasFilterInput.addEventListener('input', () => {
    syncLineasClearBtn();
    renderDrilldown();
  });
  el.btnLineasFilterClear?.addEventListener('click', () => {
    el.lineasFilterInput.value = '';
    syncLineasClearBtn();
    renderDrilldown();
    el.lineasFilterInput.focus();
  });

  el.globalSearch.addEventListener('input', (e) => {
    syncGlobalClearBtn();
    renderGlobalSearchResults(e.target.value);
  });
  el.btnSearchClear?.addEventListener('click', () => {
    el.globalSearch.value = '';
    syncGlobalClearBtn();
    closeSearchDropdown();
    el.globalSearch.focus();
  });
  el.globalSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      const first = el.searchDropdown.querySelector('.search-item[data-res-idx="0"]');
      if (first) {
        first.click();
        syncGlobalClearBtn();
      }
    } else if (e.key === 'ArrowDown') {
      const first = el.searchDropdown.querySelector('.search-item[data-res-idx="0"]');
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === 'Escape') {
      closeSearchDropdown();
    }
  });
  el.searchDropdown.addEventListener('keydown', (e) => {
    const opts = Array.from(el.searchDropdown.querySelectorAll('.search-item[data-res-idx]'));
    const idx = opts.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' && opts.length > 0) {
      e.preventDefault();
      opts[(idx + 1) % opts.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (idx <= 0) el.globalSearch.focus();
      else opts[idx - 1].focus();
    } else if (e.key === 'Escape') {
      closeSearchDropdown();
      el.globalSearch.focus();
    }
  });

  document.addEventListener('keydown', (e) => {
    const activeTag = document.activeElement?.tagName;
    const inField = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || document.activeElement?.isContentEditable;
    if (e.key === '/' && !inField && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (state.desktopCollapsed) setDesktopCollapsed(false, { silent: true });
      proModules?.toggleSearchCapsule(true);
      el.globalSearch?.focus();
      return;
    }

    const permsModalEl = document.getElementById('permissions-modal');
    const updateModalEl = document.getElementById('update-modal');
    const schedExportModalEl = document.getElementById('schedule-export-modal');
    const profileModalEl = document.getElementById('profile-modal');

    if (permsModalEl && !permsModalEl.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        uiExtras?.closePermissionsModal({ dismiss: true });
        return;
      }
    } else if (updateModalEl && !updateModalEl.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        document.getElementById('btn-update-close')?.click();
        return;
      }
    } else if (profileModalEl && !profileModalEl.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        uiExtras?.closeProfileModal();
        return;
      }
    } else if (schedExportModalEl && !schedExportModalEl.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        uiExtras?.closeScheduleExportModal();
        return;
      }
    } else if (el.themeModal && !el.themeModal.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        closeThemeModal();
        return;
      }
    } else if (el.eventsModal && !el.eventsModal.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        closeEventsModal();
        return;
      }
    } else if (el.allFleetRoster && !el.allFleetRoster.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        closeAllFleetRosterModal();
        return;
      }
    } else if (el.changelogModal && !el.changelogModal.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        closeChangelogModal();
        return;
      }
    } else if (el.aliasModal && !el.aliasModal.classList.contains('hidden')) {
      if (e.key === 'Escape') {
        closeAliasModal();
        return;
      }
      if (e.key === 'Tab') {
        const focusables = Array.from(
          el.aliasModal.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"])')
        );
        if (focusables.length > 0) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    } else if (e.key === 'Escape' && state.inspectorOpen) {
      closeBusInspector();
    } else if (e.key === 'Escape' && state.recorridoView.fullscreen) {
      const wrap = document.getElementById('rec-matrix-scroll');
      const prevTop = wrap?.scrollTop || 0;
      const prevLeft = wrap?.scrollLeft || 0;
      state.recorridoView.fullscreen = false;
      renderLineRecorridoView();
      const nextWrap = document.getElementById('rec-matrix-scroll');
      if (nextWrap) {
        nextWrap.scrollTop = prevTop;
        nextWrap.scrollLeft = prevLeft;
      }
      requestAnimationFrame(() => transitMap.invalidateSize());
    }
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.quick-search-wrap')) closeSearchDropdown();
  });

  window.addEventListener('resize', () => {
    scheduleViewportRecovery({ forceRepaint: false });
  });

  window.addEventListener('orientationchange', () => {
    scheduleViewportRecovery({ forceRepaint: true });
  });

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
      if (!isSoftKeyboardLikelyOpen()) {
        syncViewportLayout({ forceRepaint: false });
      }
    });
  }

  window.addEventListener('offline', () => {
    state.isOffline = true;
    showToast(
      state.simulateMode
        ? 'Sin conexión · Usando caché local y predicción por horarios'
        : 'Sin conexión · Usando caché local (cambiá a EN VIVO para predicción)',
      'info',
      3000
    );
    if (state.activeStop) renderOfflineOrFallback(false);
    if (state.drill.step === 'flota') renderLineFlotaView();
    if (state.eventsModalOpen) renderEventsTimeline({ preserveScroll: true });
  });

  window.addEventListener('online', () => {
    if (state.isOffline) {
      state.isOffline = false;
      showToast('Conexión recuperada · Sincronizando GPS y caché local...', 'success', 2200);
      if (state.activeStop) fetchArribos(false);
      if (state.allFleetMode) refreshAllFleetBuses({ fit: false, silent: true });
      if (state.drill.step === 'flota') refreshActiveLineFlotaSilent();
      else if (state.drill.step === 'lineas') loadFlotaResumen(true);
      if (state.eventsModalOpen) loadEventsTimelineData({ forceBundle: true, silent: true });
      warmOfflineArchive({ forceBundle: true });
    }
  });

  // Pause kinematic simulation and animations when tab/app is hidden to save battery,
  // and force full viewport + GPU layer recovery when returning from Android/PWA background
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pauseRealtime();
    else resumeRealtime();
  });

  window.addEventListener('pagehide', () => {
    pauseRealtime();
  });

  window.addEventListener('pageshow', () => {
    if (!document.hidden) resumeRealtime();
  });

  window.addEventListener('blur', () => {
    cancelActiveSheetDrag();
  });

  window.addEventListener('focus', () => {
    if (document.hidden) return;
    if (state.isAppPaused || document.body.classList.contains('app-paused')) {
      resumeRealtime();
    } else {
      scheduleViewportRecovery({ forceRepaint: true });
    }
  });

  setupMobileSheet();
}

let lastBackgroundMs = 0;

function pauseRealtime() {
  cancelActiveSheetDrag();
  stopSimLoop();
  lastBackgroundMs = Date.now();
  // Nunca suspender la app ni su polling en segundo plano al minimizar:
  // solo detenemos el bucle gráfico rAF mientras la pantalla está oculta y aseguramos el servicio nativo vivo.
  state.isAppPaused = false;
  if (isNative && (persistedStopAlerts.size > 0 || state.armedAlerts.size > 0 || uiExtras?.hasActiveTrackingSession())) {
    ensureBackgroundAlive();
  }
}

let lastCachePruneMs = 0;

function pruneRuntimeCaches(nowMs = Date.now()) {
  if (nowMs - lastCachePruneMs < 55 * 1000) return;
  lastCachePruneMs = nowMs;

  // Purge stale downstream probe snapshots (> 5 min)
  for (const [k, entry] of state.downstreamProbeCache.entries()) {
    if (!entry || nowMs - (entry.ts || 0) > 5 * 60 * 1000) {
      state.downstreamProbeCache.delete(k);
    }
  }

  // Cap GPS trail history map so long-running PWA sessions stay lean in RAM
  if (state.lastRealGpsByUnit.size > 260) {
    for (const [k, hist] of state.lastRealGpsByUnit.entries()) {
      const ts = hist?.latest?.ts || 0;
      if (nowMs - ts > 90 * 60 * 1000) {
        state.lastRealGpsByUnit.delete(k);
      }
    }
  }
}

function ensureServiceDayRollover() {
  const curDayKey = getArgentinaDayKey();
  if (state.activeServiceDayKey === curDayKey) return false;

  state.activeServiceDayKey = curDayKey;
  state.sessionObservedTrips.clear();
  state.stickyLiveTripByCoche.clear();
  state.serviceEvidenceByCoche.clear();
  state.completedTripsByStop.clear();
  state.downstreamProbeCache.clear();
  state.horariosByLineCache.clear();
  eventsLineModelCache.clear();
  systemDayTipoCache.clear();
  if (state.flotaView?.serviceDayCache instanceof Map) {
    state.flotaView.serviceDayCache.clear();
  }
  if (!state.isOffline) {
    syncLiveHorariosSilent({ refreshActiveViews: true });
    refreshOfflineBundleSilent({ force: true });
  }
  return true;
}

function resumeRealtime() {
  const awayMs = lastBackgroundMs > 0 ? Date.now() - lastBackgroundMs : 0;
  const shouldRefresh = state.isAppPaused || awayMs >= 6000;
  state.isAppPaused = false;
  document.body.classList.remove('app-paused');
  scheduleViewportRecovery({ forceRepaint: true });
  ensureServiceDayRollover();
  pruneRuntimeCaches();
  uiExtras?.refreshPermissionsModalIfOpen();
  if (isNative) {
    restorePersistedArmedAlerts().then(() => {
      if (state.activeStop) renderArribosList();
    });
  }
  if (state.activeStop) {
    if (shouldRefresh) {
      state.countdownSec = REFRESH_INTERVAL_SEC;
      fetchArribos(false);
    }
    if (state.simulateMode && state.arribos.length > 0) {
      startSimLoop();
    }
  }
  if (
    state.trackedUnit?.buses?.length > 0 &&
    state.simulateMode &&
    state.trackedUnit.buses.some((b) => !b.serviceFinished && b.enLineaAhora !== false)
  ) {
    startSimLoop();
  }
  if (state.allFleetMode) {
    if (shouldRefresh) refreshAllFleetBuses({ fit: false, silent: true });
    if (state.simulateMode && state.allFleetBuses.length > 0) startSimLoop();
  }
  if (shouldRefresh && getActiveTab() === 'lineas') {
    state.flotaCountdownSec = REFRESH_INTERVAL_SEC;
    if (state.drill.step === 'flota') refreshActiveLineFlotaSilent();
    else if (state.drill.step === 'lineas') loadFlotaResumen(true);
  }
  if (shouldRefresh && getActiveTab() === 'favoritas') {
    refreshFavoritesLiveStatus({ force: true });
  }
  if (shouldRefresh && state.eventsModalOpen && state.eventsDayOffset === 0) {
    loadEventsTimelineData({ forceBundle: true, silent: true });
  }
}

// Layered back navigation (Escape / Android hardware Back / PWA history)
async function handleNativeBack() {
  const navDrawerEl = document.getElementById('nav-drawer');
  if (navDrawerEl && navDrawerEl.classList.contains('is-open')) {
    proModules?.closeDrawer();
    return true;
  }
  if (state.driverMode?.ledStopsOpen) {
    closeDriverLedStopsList();
    return true;
  }
  if (state.driverMode?.ledOpen) {
    closeDriverLedMode();
    return true;
  }
  if (el.turnoLapsModal && !el.turnoLapsModal.classList.contains('hidden')) {
    closeTurnoCabeceraModal();
    return true;
  }
  if (proModules?.isModuleOpen()) {
    proModules.closeModule({ focusMap: true });
    return true;
  }
  const boardModeModalEl = document.getElementById('board-mode-modal');
  if (boardModeModalEl && !boardModeModalEl.classList.contains('hidden')) {
    uiExtras?.closeBoardModeModal?.();
    return true;
  }
  const favLiveModalEl = document.getElementById('fav-live-notif-modal');
  if (favLiveModalEl && !favLiveModalEl.classList.contains('hidden')) {
    uiExtras?.closeFavLiveNotifPrompt?.();
    return true;
  }
  const permsModalEl = document.getElementById('permissions-modal');
  if (permsModalEl && !permsModalEl.classList.contains('hidden')) {
    uiExtras?.closePermissionsModal({ dismiss: true });
    return true;
  }
  const updateModalEl = document.getElementById('update-modal');
  if (updateModalEl && !updateModalEl.classList.contains('hidden')) {
    document.getElementById('btn-update-close')?.click();
    return true;
  }
  const profileModalEl = document.getElementById('profile-modal');
  if (profileModalEl && !profileModalEl.classList.contains('hidden')) {
    uiExtras?.closeProfileModal();
    return true;
  }
  const schedExportModalEl = document.getElementById('schedule-export-modal');
  if (schedExportModalEl && !schedExportModalEl.classList.contains('hidden')) {
    uiExtras?.closeScheduleExportModal();
    return true;
  }
  if (el.eventsModal && !el.eventsModal.classList.contains('hidden')) {
    closeEventsModal();
    return true;
  }
  if (el.themeModal && !el.themeModal.classList.contains('hidden')) {
    closeThemeModal();
    return true;
  }
  if (el.allFleetRoster && !el.allFleetRoster.classList.contains('hidden')) {
    closeAllFleetRosterModal();
    return true;
  }
  if (el.changelogModal && !el.changelogModal.classList.contains('hidden')) {
    closeChangelogModal();
    return true;
  }
  if (el.aliasModal && !el.aliasModal.classList.contains('hidden')) {
    closeAliasModal();
    return true;
  }
  if (!el.searchDropdown.classList.contains('hidden')) {
    closeSearchDropdown();
    el.globalSearch.blur();
    return true;
  }
  if (state.inspectorOpen) {
    closeBusInspector();
    return true;
  }
  if (state.horariosOpen) {
    await toggleHorariosView();
    return true;
  }
  if (state.recorridoView.fullscreen) {
    const wrap = document.getElementById('rec-matrix-scroll');
    const prevTop = wrap?.scrollTop || 0;
    const prevLeft = wrap?.scrollLeft || 0;
    state.recorridoView.fullscreen = false;
    renderLineRecorridoView();
    const nextWrap = document.getElementById('rec-matrix-scroll');
    if (nextWrap) {
      nextWrap.scrollTop = prevTop;
      nextWrap.scrollLeft = prevLeft;
    }
    requestAnimationFrame(() => transitMap.invalidateSize());
    return true;
  }
  if (isBottomSheetLayout() && getSheetIndex() === 2) {
    setSheetIndex(1);
    return true;
  }

  const activeTab = getActiveTab();
  if (activeTab === 'lineas' && state.drill.step !== 'lineas') {
    el.lineasFilterInput.value = '';
    el.btnLineasFilterClear?.classList.add('hidden');
    if (state.drill.step === 'paradas' && state.drill.calle) {
      await openCalleIntersecciones(state.drill.calle);
    } else if (state.drill.step === 'intersecciones' && state.drill.linea) {
      await openLineCalles(state.drill.linea);
    } else {
      state.drill = { step: 'lineas', linea: null, calle: null, interseccion: null, items: state.lineas };
      renderDrilldown();
    }
    return true;
  }
  if (activeTab !== 'radar') {
    switchTab('radar');
    return true;
  }
  if (state.activeStop) {
    resetToWelcome();
    return true;
  }
  return false;
}

async function openStopById(stopId, codLinea = '000') {
  const id = String(stopId || '').trim().toUpperCase();
  if (!id) return;
  const known =
    state.quickStops.find((s) => s.id === id) ||
    state.favorites.find((f) => f.id === id) ||
    state.catalogo?.stopById?.get(id) || {
      id,
      nombre: `Parada ${id}`
    };
  await openStopRadar(known, codLinea || '000');
}

async function handleDeepLink(link) {
  if (!link) return;
  if (link.action === 'locate_fav' && link.favId) {
    const type = link.favType === 'chofer' ? 'chofer' : 'coche';
    const id = String(link.favId || '').trim().toUpperCase();
    const favEnt =
      (uiExtras?.getFavEntities?.() || []).find((f) => f.type === type && String(f.id || '').toUpperCase() === id) || {
        type,
        id,
        label: id,
        codLinea: Number(link.codLinea) || 0
      };
    const enriched = await resolveFavEntityLiveEnrichment(favEnt);
    if (enriched && enriched.codLinea > 0 && (enriched.lat || enriched.lng)) {
      locateFleetUnitOnMap({
        codLinea: enriched.codLinea,
        lineName: enriched.lineName || `L${enriched.codLinea}`,
        coche: enriched.coche || '',
        choferNombre: enriched.choferNombre || '',
        choferLegajo: enriched.choferLegajo || '',
        lat: enriched.lat,
        lng: enriched.lng,
        bandera: enriched.bandera || '',
        lastGps: enriched.lastGps || '',
        lastStopId: enriched.lastStopId || '',
        desvioRaw: enriched.desvioRaw || '',
        desvioSec: enriched.desvioSec || 0,
        enLineaAhora: Boolean(enriched.enLineaAhora),
        entityType: type
      });
      return;
    }
    switchTab('favoritas');
    return;
  }
  if (link.stopId) {
    await openStopById(link.stopId, link.codLinea);
    return;
  }
  if (link.action === 'locate') {
    switchTab('cercanas');
    locateUserGps();
    return;
  }
  if (link.tab && ['radar', 'lineas', 'cercanas', 'favoritas'].includes(link.tab)) {
    switchTab(link.tab);
  }
}

async function init() {
  const savedTheme = localStorage.getItem(STORAGE_THEME_KEY) || '#ffffff';
  applyTheme(savedTheme);

  const launchLink = await initNative({
    onBack: handleNativeBack,
    onPause: pauseRealtime,
    onResume: resumeRealtime,
    onDeepLink: (link) => handleDeepLink(link),
    onKeyboard: (open) => {
      if (open && isBottomSheetLayout() && document.activeElement === el.globalSearch) {
        setSheetIndex(0, { silent: true });
      }
      setTimeout(() => transitMap.invalidateSize(), 180);
    }
  });

  try {
    const savedSound = localStorage.getItem(STORAGE_SOUND_KEY);
    if (savedSound === 'false') {
      state.soundEnabled = false;
      el.btnSoundToggle?.setAttribute('aria-pressed', 'false');
      el.btnSoundToggle?.setAttribute('aria-label', 'Alertas sonoras desactivadas');
      el.iconSoundOn?.classList.add('hidden');
      el.iconSoundOff?.classList.remove('hidden');
    }
  } catch {
    // ignore
  }
  uiExtras?.syncSoundPref(state.soundEnabled);

  const changelogSubEl = document.getElementById('changelog-modal-sub');
  if (changelogSubEl) {
    changelogSubEl.textContent = isNative
      ? 'Direct · App Nativa Android'
      : 'Direct · Corrientes en vivo';
  }

  loadFavorites();
  await restorePersistedArmedAlerts();
  createAppUpdater({ showToast });
  bindEvents();
  updateSignalPill();

  // Direct v4.0.0 Smart Move Pro Navigation Drawer, Map FAB & Operational Modules
  proModules = createProModulesController({
    api,
    appVersion: APP_VERSION,
    getLineas: () => state.lineas,
    getActiveLineCode: () => Number(state.drill?.linea?.codigo || (state.filterLine !== 'ALL' ? state.filterLine : 0)) || 0,
    getAllFleetBuses: () => state.allFleetBuses,
    getLiveFleetCount: () => state.allFleetBuses.length,
    getFavoritesCount: () => state.favorites.length,
    isOffline: () => state.isOffline,
    isPaused: () => state.isAppPaused,
    getLineColor,
    haptic,
    getArgentinaDayKey,
    getArgentinaSecOfDay,
    formatScheduledSec,
    shiftDayKey: (baseKey, offsetDays) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(baseKey || ''));
      const baseMs = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0) : Date.now();
      const d = new Date(baseMs + (Number(offsetDays) || 0) * 86400_000);
      const pad = (n) => String(n).padStart(2, '0');
      return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
    },
    getTipoDiaForDayKey,
    formatDayNavLabel: (dk, todayKey, offset) => formatEventsDayNavLabel(dk, todayKey, offset),
    computeLineScheduledFleetSummary,
    buildFlotaDayAssignments,
    sanitizeLiveFleetAgainstSchedule,
    ensureScheduleAssetsLoaded: (codes) => ensureScheduleAssetsLoaded(codes),
    buildPatternServiceResolver: (opts) => buildPatternServiceResolver(opts),
    getScheduleAssetsSig: () => getScheduleAssetsSig(),
    openLineSabana: (linea) => {
      if (!linea) return;
      switchTab('lineas');
      state.recorridoView.viewMode = 'grilla';
      openLineRecorrido(linea, { drawOnMap: true });
    },
    focusUnitOnMap: (target) => {
      if (!target) return;
      const liveCityBus = state.allFleetBuses.find(
        (b) =>
          Number(b.codigoLinea) === Number(target.codigoLinea) &&
          String(b.identificadorCoche || b.coche || '').trim() === String(target.coche || '').trim()
      );
      if (liveCityBus && state.allFleetMode) {
        openAllFleetBusInspector(liveCityBus.key);
        return;
      }
      locateFleetUnitOnMap({
        codLinea: target.codigoLinea,
        lineName: target.lineName || '',
        coche: target.coche || '',
        choferNombre: target.choferNombre || '',
        choferLegajo: target.choferLegajo || '',
        esAdaptado: Boolean(target.esAdaptado),
        lat: target.lat ?? null,
        lng: target.lng ?? null,
        bandera: target.bandera || '',
        desvioRaw: target.desvioRaw || '',
        desvioSec: target.desvioSec || 0,
        enLineaAhora: Boolean(target.enLineaAhora)
      });
    },
    openProfile: ({ type, coche, choferNombre, choferLegajo, codigoLinea }) => {
      const id = type === 'coche' ? coche : choferNombre || choferLegajo;
      if (!id) return;
      const lineObj = state.lineas.find((l) => Number(l.codigo) === Number(codigoLinea));
      uiExtras?.openEntityProfileModal(type, id, {
        codLinea: Number(codigoLinea) || 0,
        lineName: lineObj?.descripcion || ''
      });
    },
    isFavCar: (coche) => Boolean(uiExtras?.isEntityFavorite('coche', coche)),
    toggleFavCar: ({ coche, codigoLinea, lineName }) => {
      uiExtras?.toggleEntityFavorite({
        type: 'coche',
        id: String(coche),
        label: `Coche #${coche}`,
        lineName: lineName || '',
        codLinea: Number(codigoLinea) || 0
      });
    },
    isFavDriver: (nombre) => Boolean(uiExtras?.isEntityFavorite('chofer', nombre)),
    toggleFavDriver: ({ choferNombre, choferLegajo, codigoLinea, lineName }) => {
      uiExtras?.toggleEntityFavorite({
        type: 'chofer',
        id: String(choferNombre || choferLegajo),
        label: String(choferNombre || choferLegajo),
        sub: choferLegajo ? `Legajo ${choferLegajo}` : '',
        lineName: lineName || '',
        codLinea: Number(codigoLinea) || 0
      });
    },
    openEvents: (opts) => openEventsModal(opts),
    closeEvents: (opts) => closeEventsModal(opts),
    openTab: (tab) => {
      switchTab(tab);
      if (isBottomSheetLayout() && state.sheetIndex === 0) setSheetIndex(1, { silent: true });
    },
    openSettings: () => openThemeModal(),
    openAbout: () => openChangelogModal(),
    isAllFleetMode: () => Boolean(state.allFleetMode),
    toggleAllFleet: () => toggleAllFleetMode(),
    isSoundEnabled: () => Boolean(state.soundEnabled),
    isNightMapEnabled: () => document.getElementById('btn-map-night-toggle')?.getAttribute('aria-pressed') === 'true',
    toggleNightMap: () => document.getElementById('btn-map-night-toggle')?.click(),
    onShowMap: () => {
      if (isBottomSheetLayout()) setSheetIndex(0, { silent: true });
      requestAnimationFrame(() => transitMap.invalidateSize());
    },
    toggleMapFocus: () => {
      if (isBottomSheetLayout()) {
        setSheetIndex(state.sheetIndex === 0 ? 1 : 0);
      } else {
        setDesktopCollapsed(!state.desktopCollapsed);
      }
      requestAnimationFrame(() => transitMap.invalidateSize());
    }
  });
  syncMobileLayoutMode();

  // Pedir al abrir la app los permisos del teléfono que aún no fueron concedidos
  setTimeout(() => {
    uiExtras?.checkAndPromptMissingPermissions({ onStartup: true });
  }, 650);

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  try {
    const [boot, cat] = await Promise.all([
      api.bootstrap(),
      api.catalogo().catch(() => null),
      syncLiveHorariosSilent({ refreshActiveViews: false })
    ]);
    state.catalogo = cat;
    state.lineas = Array.isArray(boot.lineas) && boot.lineas.length > 0 ? boot.lineas : cat?.lineas || [];
    state.quickStops = Array.isArray(boot.quickStops) ? boot.quickStops : [];
    state.hubs = Array.isArray(boot.hubs) ? boot.hubs : [];
    state.drill.items = state.lineas;
    renderDrilldown();
    renderHubs();
  } catch {
    showToast('No se pudo cargar el catálogo de líneas', 'warn');
  }

  // Hydrate 7-day fleet bundle from IndexedDB immediately (0ms delay for Ficha 7d & Favoritos), then refresh in background
  hydrateOfflineBundleMemory().catch(() => {});
  refreshFavoritesLiveStatus({ force: false });
  setTimeout(() => warmOfflineArchive(), 1500);
  setInterval(() => {
    if (!state.isAppPaused && !state.isOffline) {
      syncLiveHorariosSilent({ refreshActiveViews: true });
      refreshOfflineBundleSilent();
    }
  }, 10 * 60 * 1000);

  const urlLink = launchLink || parseDeepLink(window.location.href);
  if (urlLink) {
    await handleDeepLink(urlLink);
    if (!state.activeStop) renderRadarWelcome();
  } else {
    renderRadarWelcome();
  }

  requestAnimationFrame(() => {
    transitMap.invalidateSize();
    hideSplash();
  });

  setInterval(() => {
    if (state.isAppPaused) return;
    ensureServiceDayRollover();
    pruneRuntimeCaches();

    if (state.activeStop) {
      state.countdownSec -= 1;
      if (state.countdownSec <= 0) {
        state.countdownSec = REFRESH_INTERVAL_SEC;
        fetchArribos(false);
      }
    }

    if (getActiveTab() === 'favoritas' && !state.isOffline && Date.now() - state.favoritesLiveUpdatedAt >= 20000) {
      refreshFavoritesLiveStatus({ force: false });
    }

    if (getActiveTab() === 'lineas' && (state.drill.step === 'flota' || state.drill.step === 'lineas')) {
      state.flotaCountdownSec -= 1;
      if (state.flotaCountdownSec <= 0) {
        state.flotaCountdownSec = REFRESH_INTERVAL_SEC;
        if (state.drill.step === 'flota') {
          refreshActiveLineFlotaSilent();
        } else if (state.drill.step === 'lineas') {
          loadFlotaResumen(false);
        }
      }
    }
  }, 1000);
}

init();
