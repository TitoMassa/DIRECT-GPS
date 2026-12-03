// DIRECT GPS · Corrientes — Cloudflare Worker SOAP Proxy (100% gratis, 0ms cold start)
// Desplegalo en Cloudflare Workers (Dashboard -> Workers & Pages -> Create Worker -> pegar este código)
// o conectando el repositorio GitHub TitoMassa/DIRECT-GPS (directorio raíz: cloudflare-worker).

const SOAP_ENDPOINT = 'http://clsw.smartmovepro.net/ModuloParadas/SWParadas.asmx';
const SOAP_NS = 'http://clsw.smartmovepro.net/';
const SOAP_USER = 'WEB.UPLATENSE';
const SOAP_PASS = 'PAR.SW.UPLATENSE';
const SOAP_APP_CODE = 24;
const SOAP_LOCALIDAD = 'CONTINENTAL';
const CORRIENTES_EMPRESAS = '358;666;266';

const PILOT_STOP = {
  id: 'CT31498',
  codigo: '20129',
  nombre: 'AV. PEDRO FERRÉ - BRASIL IDA',
  nombreCorto: 'Av. Ferré y Brasil (Ida)',
  callePrincipal: 'AVENIDA PEDRO FERRÉ',
  calleInterseccion: 'BRASIL',
  lat: -27.476965,
  lng: -58.825184,
  lineas: ['102A', '102B', '102C', '106A', '106B', '106C', '904A'],
  esPiloto: true
};

const QUICK_STOPS = [
  PILOT_STOP,
  {
    id: 'CT31942',
    codigo: '21770',
    nombre: 'AV. PEDRO FERRÉ - BRASIL VTA',
    callePrincipal: 'AVENIDA PEDRO FERRÉ',
    calleInterseccion: 'BRASIL',
    lat: -27.477427,
    lng: -58.824951,
    lineas: ['102B', '102C', '106A', '106B', '106C']
  },
  {
    id: 'CT31941',
    codigo: '21769',
    nombre: 'AV. PEDRO FERRÉ - PARAGUAY VTA',
    callePrincipal: 'AVENIDA PEDRO FERRÉ',
    calleInterseccion: 'PARAGUAY',
    lat: -27.477142,
    lng: -58.827352,
    lineas: ['102B', '102C', '106A', '106B', '106C']
  },
  {
    id: 'CT31581',
    codigo: '20145',
    nombre: '9 DE JULIO - CÓRDOBA',
    callePrincipal: '9 DE JULIO',
    calleInterseccion: 'CÓRDOBA',
    lat: -27.46858,
    lng: -58.83424,
    lineas: ['102B', '103A', '104A', '105A']
  }
];

const CORRIENTES_HUBS = [
  { name: 'Av. Ferré y Brasil (Piloto)', lat: -27.476965, lng: -58.825184, stopId: 'CT31498' },
  { name: 'Plaza 25 de Mayo / Centro', lat: -27.46485, lng: -58.83962 },
  { name: 'Puerto de Corrientes', lat: -27.46221, lng: -58.84274 },
  { name: 'Terminal de Ómnibus', lat: -27.48881, lng: -58.81722 },
  { name: 'Campus Deodoro Roca (UNNE)', lat: -27.46664, lng: -58.78241 },
  { name: 'Hospital Escuela', lat: -27.47582, lng: -58.83461 }
];

// Central Fleet & Driver Roster configuration (tiered 14-day car/driver/shift history + 3-day high-granularity trips/horarios)
const ROSTER_RETENTION_DAYS = 14;
const ROSTER_RETENTION_MS = ROSTER_RETENTION_DAYS * 86400 * 1000;
const TRIP_ASSIGNMENTS_RETENTION_DAYS = 3;
const TRIP_ASSIGNMENTS_RETENTION_MS = TRIP_ASSIGNMENTS_RETENTION_DAYS * 86400 * 1000;
const LIVE_TELEMETRY_RETENTION_DAYS = 3;
const LIVE_TELEMETRY_RETENTION_MS = LIVE_TELEMETRY_RETENTION_DAYS * 86400 * 1000;
const STOP_SNAP_RETENTION_DAYS = 2;
const STOP_SNAP_RETENTION_MS = STOP_SNAP_RETENTION_DAYS * 86400 * 1000;
const HORARIOS_RETENTION_DAYS = 3;
const CRON_SCAN_INTERVAL_MIN = 5;
const CRON_BATCH_SIZE = 18; // <= 18 SOAP + 2 DO = 20 subrequests/tick (Cloudflare Free limit: 50)
const CRON_CONCURRENCY = 3; // Gentle waves to stay well under SmartMovePro rate limits

const REMOVED_LINE_CODES = new Set([517, 607, 608, 744, 851, 853, 854]);
const REMOVED_LINE_SQL_LIST = '517, 607, 608, 744, 851, 853, 854';
const LINE_NAME_OVERRIDES = {
  433: '103D',
  705: '109C',
  852: '902'
};

const LINE_NAMES_BY_CODE = {
  94: '102A',
  96: '102C',
  97: '102B',
  113: '104A',
  114: '104C',
  115: '104B',
  118: '104D',
  132: '103A',
  133: '103B',
  134: '103C',
  342: '109A',
  346: '105A',
  347: '105B',
  348: '105C',
  350: '106A',
  351: '106B',
  352: '106C',
  353: '109B',
  356: '108A',
  357: '108C',
  433: '103D',
  705: '109C',
  852: '902',
  1037: '904A',
  1038: '904B',
  1039: '904C'
};

function resolvePublicLineName(cod, fallback = '') {
  const n = Number(cod);
  if (LINE_NAME_OVERRIDES[n]) return LINE_NAME_OVERRIDES[n];
  return String(fallback || LINE_NAMES_BY_CODE[n] || '').trim() || (n ? `L${n}` : '');
}

// Strategic downstream (~85% along each Ida & Vuelta branch) + 6 multi-line city hub probes (cod=0 -> '000').
const FLEET_SCAN_TARGETS = [
  [94, 'CT31939'], [94, 'CT31409'],
  [97, 'CT31507'], [97, 'CT31254'],
  [96, 'CT31210'], [96, 'CT32204'],
  [132, 'CT31507'], [132, 'CT31572V'],
  [133, 'CT31766'], [133, 'CT32257'],
  [134, 'CT31764'], [134, 'CT32257'],
  [433, 'CT31373'], [433, 'RCH010'],
  [113, 'CT31518'], [113, 'CT31463'], [113, 'CT31196'],
  [115, 'CT31635'], [115, 'CT31466'],
  [114, 'CT31976'], [114, 'CT31568V'],
  [118, 'CT31775'], [118, 'CT32093'], [118, 'CT31861'],
  [346, 'CT31544'], [346, 'CT32222'],
  [347, 'CT31543'], [347, 'CT31991I'],
  [348, 'CT31361'], [348, 'CT31256B'], [348, 'CT31552'], [348, 'CT312792'],
  [350, 'CT31397'], [350, 'CT32070'],
  [351, 'CT31396'], [351, 'CT31974'],
  [352, 'CT31221'], [352, 'CT47849'],
  [356, 'CT31189'], [356, 'CT31267'],
  [357, 'CT31874'], [357, 'CT31143'],
  [342, 'CT31244B'], [342, 'CT31922'],
  [353, 'CT31244B'], [353, 'CT31340'],
  [852, 'CH490'], [852, 'CH455'], [852, 'CH430'],
  [1037, 'CT31648'], [1037, 'CH326'],
  [1038, 'L9041075'], [1038, 'L9041098'],
  [1039, 'L9041057'], [1039, 'CT31212'],
  [705, 'CT31392B'], [705, 'CT31363'],
  [0, 'CT31180'], [0, 'CT31181'], [0, 'CT31498'], [0, 'CT31942'], [0, 'CT31581'], [0, 'CT31350']
];
const CRON_FULL_CYCLE_MIN = Math.ceil(FLEET_SCAN_TARGETS.length / CRON_BATCH_SIZE) * CRON_SCAN_INTERVAL_MIN;

// Continuous automatic SOAP timetable scanner (every 10 min across all 25 scheduled lines,
// plus full-day lookahead across all 53 unique branch anchor stops; past times are NEVER deleted).
// Tuple: [codigoLinea, stopId, isPrimary]
const HORARIOS_ANCHOR_STOPS = [
  [94, 'CT31217', 1], [94, 'CT31181', 0],
  [96, 'CT315075', 1], [96, 'CT302', 0],
  [97, 'CT31154', 1], [97, 'CT31181', 0],
  [113, 'CT31448', 1], [113, 'CT31529', 0], [113, 'CT1398', 0],
  [114, 'CT31211', 1], [114, 'CT31172', 0],
  [115, 'CT31573', 1], [115, 'CT31193', 0],
  [118, 'CT31210', 1], [118, 'CT1398', 0],
  [132, 'CT31282', 1], [132, 'CT1398', 0],
  [133, 'CT32255', 1], [133, 'CT1398V', 0],
  [134, 'CT32246', 1], [134, 'CT32031', 0], [134, 'CT31944', 0],
  [342, 'CT31211', 1], [342, 'CT13988V', 0],
  [346, 'CT31436', 1], [346, 'CT31181', 0],
  [347, 'CT31982', 1], [347, 'CT1398', 0],
  [348, 'CT31172', 1], [348, 'CT1398', 0],
  [350, 'CT31885', 1], [350, 'CT31181', 0],
  [351, 'CT314422', 1], [351, 'CT31181', 0],
  [352, 'CT32217', 1], [352, 'CT302', 0],
  [353, 'CT31350', 1], [353, 'CT13988V', 0], [353, 'CT31171A', 0],
  [356, 'CT31134', 1], [356, 'CT31187', 0],
  [357, 'CT31134', 1], [357, 'CT311642', 0],
  [433, 'RCH001', 1], [433, 'CT31181', 0],
  [705, 'CT31292 VTA', 1], [705, 'CT13988V', 0],
  [1037, 'CH485', 1], [1037, 'L9041001', 0],
  [1038, 'CT131640', 1], [1038, 'CT224', 0],
  [1039, 'CT131640', 1], [1039, 'CH115', 0]
];
const HORARIOS_PRIMARY_STOPS = HORARIOS_ANCHOR_STOPS.filter((a) => a[2] === 1);
const HORARIOS_LIVE_INTERVAL_MIN = 10;
const HORARIOS_DAY_SOAP_BUDGET = 22; // +20 fleet +2 DO = 44 <= 50 CF Free limit
const HORARIOS_NIGHT_SOAP_BUDGET = 40; // fleet scan sleeps 01:30-04:30 ART -> 42 <= 50
const HORARIOS_SCAN_CONCURRENCY = 4;
const HORARIOS_WINDOW_ORDER = [8, 10, 12, 6, 14, 16, 18, 20, 4, 22, 0, 2];
const HORARIOS_EMPTY_MSG_RE = /no se encuentran horarios/i;

function shiftCalendarDayIso(dayIso, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayIso || ''));
  if (!m) return dayIso;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + Number(deltaDays || 0)));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function getArgentinaCalendarDayIso(nowMs = Date.now()) {
  const art = new Date(nowMs - 3 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${art.getUTCFullYear()}-${pad(art.getUTCMonth() + 1)}-${pad(art.getUTCDate())}`;
}

function formatArtIsoDateTime(artMs) {
  const d = new Date(artMs);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * Parses SmartMovePro HoraPaso ("DD/MM/YYYY HH:MM:SS" or "YYYY-MM-DD HH:MM:SS") into
 * { dayKey (03:00 ART service day), horaPaso ('HH:MM:SS') }.
 */
function parseSoapHoraPasoToServiceEntry(raw = '', fallbackDateIso = '') {
  const clean = String(raw || '').trim();
  if (!clean) return null;
  let calDate = fallbackDateIso;
  let hh = 0;
  let mm = 0;
  let ss = 0;
  const dmY = clean.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (dmY) {
    calDate = `${dmY[3]}-${String(dmY[2]).padStart(2, '0')}-${String(dmY[1]).padStart(2, '0')}`;
    hh = parseInt(dmY[4], 10);
    mm = parseInt(dmY[5], 10);
    ss = parseInt(dmY[6] || '0', 10);
  } else {
    const iso = clean.match(/^(\d{4})-(\d{2})-(\d{2})[T\s]+(\d{2}):(\d{2})(?::(\d{2}))?/);
    if (iso) {
      calDate = `${iso[1]}-${iso[2]}-${iso[3]}`;
      hh = parseInt(iso[4], 10);
      mm = parseInt(iso[5], 10);
      ss = parseInt(iso[6] || '0', 10);
    } else {
      const hm = clean.match(/(\d{2}):(\d{2})(?::(\d{2}))?/);
      if (!hm || !calDate) return null;
      hh = parseInt(hm[1], 10);
      mm = parseInt(hm[2], 10);
      ss = parseInt(hm[3] || '0', 10);
    }
  }
  if (!calDate || hh > 23 || mm > 59 || ss > 59) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const dayKey = hh < 3 ? shiftCalendarDayIso(calDate, -1) : calDate;
  return {
    dayKey,
    horaPaso: `${pad(hh)}:${pad(mm)}:${pad(ss)}`
  };
}

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept'
};

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...CORS_HEADERS
    }
  });
}

function escapeXml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function unescapeXml(str) {
  return String(str ?? '')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

const DRIVER_NAME_OVERRIDES = {
  '10002': 'AGUILAR BERNARDINO',
  '10007': 'CARDOZO OSVALDO LUIS',
  '10043': 'SOSA CHRISTIAN HUGO',
  '10128': 'ESTIGARRIBIA RAMON TOMAS',
  '10131': 'LOPEZ JUAN DOMINGO',
  '10132': 'MEDINA RAMON ALBERTO',
  '10139': 'RIOS LEONARDO RAMON',
  '10150': 'SANCHEZ FLORENCIO NICOLAS',
  '10162': 'LENCINA RAUL EDUARDO',
  '10164': 'MACIEL JUAN MANUEL',
  '10177': 'BAZANTI RICARDO DANIEL',
  '10181': 'ARAUJO CARLOS DANIEL',
  '10231': 'CANTERO TERENCIO DE JESUS',
  '10232': 'CARDOZO DIEGO',
  '10235': 'COLOMA MARCELO ALEJANDRO',
  '10241': 'GAUNA OSCAR ENRIQUE',
  '10242': 'GIMENEZ MARIO JOSE',
  '10246': 'MAIDANA JORGE OSVALDO',
  '10248': 'PALOMO RAMON DE JESUS',
  '10304': 'DABRIO JUAN',
  '10340': 'MARINILLI JULIO CESAR',
  '10353': 'ARGAÑARAZ NESTOR FABIAN',
  '10354': 'GONZALEZ CLAUDIO MARIA',
  '10400': 'FIGUEROA ALFREDO AGUSTIN',
  '10405': 'CARDOZO MARIO ROBERTO',
  '10413': 'PARRAS EDGARDO JUAN',
  '10463': 'DUARTE ANTONIO REGINO',
  '10465': 'TOLEDO LUIS ALBERTO',
  '10469': 'FLORES ENZO RENE',
  '10475': 'DUETE ROBERTO LA CRUZ',
  '10477': 'ENRIQUEZ CLAUDIO SEBASTIAN',
  '10495': 'ROMERO ABEL',
  '10803': 'LENCINAS DIEGO WALTER',
  '10830': 'ARCE ROBERTO CARLOS',
  '10838': 'AQUINO MIGUEL ANGEL',
  '10853': 'GOMEZ ROBERTO WALDEMAR',
  '10880': 'ESCALANTE ADOLFO GUSTAVO',
  '10903': 'ACEVEDO NESTOR DAMIAN',
  '10907': 'ESCOBAR JESUS EMANUEL',
  '10911': 'VELOZO DIEGO ARIEL',
  '12040': 'NOVACK ADELAIDA AGNES',
  '12109': 'BARRIOS CLAUDIO ANDRES',
  '12114': 'BARRIOS JOSE ANTONIO',
  '12117': 'CABRAL RAFAEL FRANCISCO',
  '12119': 'BILLORDO EDUARDO MIGUEL',
  '12126': 'GONZALEZ JUAN JOSE',
  '12127': 'OLIVERA VICTOR RAFAEL',
  '12156': 'ESTIGARRIBIA MARTIN CIRIACO',
  '12163': 'GOMEZ RAMON ANIBAL',
  '12196': 'LEZCANO PABLO LISANDRO',
  '12218': 'TORREZ NESTOR JAVIER',
  '12222': 'VILLALBA DAMIAN EMANUEL',
  '12223': 'GOMEZ JULIO',
  '12270': 'ALARCON DIEGO ESTEBAN',
  '12293': 'ORTIZ JULIAN ABEL',
  '12297': 'ESTIGARRIBIA WILLIAM MARTIN',
  '12311': 'SAUCEDO MATIAS SEBASTIAN',
  '12313': 'ENCINAS VICTOR SERGIO',
  '12314': 'LENCINA JOSE ROLANDO',
  '12318': 'VALDEZ GASTON NERY',
  '12333': 'CABRAL JONATHAN OMAR',
  '12338': 'GUTIERREZ RAMON ALFREDO',
  '12351': 'SOTO GERONIMO DE JESUS',
  '12353': 'AGUIRRE PEDRO OMAR',
  '12359': 'PORTO LISANDRO LUCAS',
  '12360': 'PUCHETA NELSON HERNAN',
  '13012': 'FRETE JOSE RICARDO',
  '13037': 'SOTO JOSE GUSTAVO',
  '13053': 'ACEVEDO HECTOR GERARDO',
  '13058': 'GAMBOA HECTOR LUIS',
  '13075': 'ROBLEDO WALTER AMILCAR',
  '13078': 'GAUNA CARLOS ADRIAN',
  '13082': 'SOTO HECTOR JOSE',
  '13100': 'ESQUIVEL DIEGO ARMANDO',
  '13110': 'QUIROGA ANTONIO OCTAVIO',
  '13111': 'MORALES VICENTE JAVIER',
  '13121': 'TONIANES MANUEL ALEJANDRO',
  '13145': 'GONZALEZ JUAN ANTONIO',
  '13155': 'RODRIGUEZ MAURO GABRIEL',
  '13167': 'MAIDANA JOSE GREGORIO',
  '13177': 'ACEVEDO GUSTAVO ADOLFO',
  '13181': 'SANCHEZ PABLO MARTIN',
  '13182': 'SOTO DIEGO RAMON',
  '13336': 'GOMEZ JUAN ALBERTO',
  '13337': 'VILLAR MATIAS DANIEL',
  '13344': 'ROMERO SAUL JOSE',
  '13347': 'GALVEZ ALAN GASTON',
  '13487': 'MAIDANA OSCAR ALFREDO',
  '14009': 'BRAUVANO OSVALDO LUIS',
  '14013': 'CANO JOSE RAUL',
  '14034': 'PINTOS DANIEL ALEJANDRO',
  '14103': 'LENCINA LEON JESUS',
  '14104': 'BAZET RODRIGO SEBASTIAN',
  '14128': 'LANNUZZI HECTOR MIGUEL',
  '14141': 'CARDOZO GERARDO DAVID',
  '14164': 'BAEZ JOSE ANTONIO',
  '14172': 'BARRIOS CARLOS SEBASTIAN',
  '14183': 'BERNAL PEDRO ARMANDO',
  '14184': 'TORRES DANIEL EDGARDO',
  '19020': 'CANTEROS JUAN RAMON',
  '19034': 'ESPINOSA JORGE EULICES',
  '19036': 'ROMAN HUGO ANIBAL',
  '19059': 'AGUILAR JOSE CARLOS',
  '19060': 'TRIPIER JUAN LUIS',
  '19083': 'GOMES RAMON SERGIO',
  '19084': 'ESCOBAR ESTEBAN SIXTO',
  '19088': 'VELOZO DANIEL EDUARDO',
  '19093': 'ROCH LUCAS MATIAS',
  '19105': 'MOLINA RODRIGO BELEN',
  '19125': 'LENCINAS CLAUDIO DANIEL',
  '19144': 'ERMOSI GONZALO ADRIAN',
  '19145': 'TORRES FRANCISCO GABRIEL',
  '19146': 'LEZCANO LUIS ALBERTO',
  '19185': 'AYALA JUAN CARLOS',
  '98508': 'GONZALEZ RUBEN OSCAR',
  '98510': 'BUIATTI PABLO ANTONIO',
  '98512': 'ORTIZ ANIBAL OSCAR',
  '98513': 'BENITEZ JOSE LUIS',
  '98514': 'GIMENEZ ARNALDO JAVIER',
  '98518': 'SANCHEZ RODRIGO ANTONIO',
  '98534': 'MIRANDA MARCOS CESAR',
  '98535': 'GIMENEZ MARCOS ANTONIO',
  '98540': 'IBARRA MAXIMILIANO ARIEL'
};

function resolveDriverDisplayInfo(choferLegajo = '', choferNombre = '', choferRaw = '') {
  let leg = String(choferLegajo || '').trim();
  const nom = String(choferNombre || '').trim();
  const raw = String(choferRaw || '').trim();

  if (!leg && raw) {
    const rm = raw.match(/\(\s*([^)]+)\s*\)\s*$/);
    if (rm) leg = rm[1].trim();
  }

  const lookupOverride = (candidate) => {
    const clean = String(candidate || '').trim();
    if (!clean) return null;
    if (DRIVER_NAME_OVERRIDES[clean]) return { leg: clean, nombre: DRIVER_NAME_OVERRIDES[clean] };
    const noZero = clean.replace(/^0+/, '');
    if (noZero && DRIVER_NAME_OVERRIDES[noZero]) return { leg: noZero, nombre: DRIVER_NAME_OVERRIDES[noZero] };
    return null;
  };

  const byLeg = lookupOverride(leg);
  if (byLeg) return { nombre: byLeg.nombre, legajo: leg || byLeg.leg };

  if (nom) {
    const m = nom.match(/^(?:Legajo\s+)?0*(\d+)$/i) || nom.match(/\(\s*0*(\d+)\s*\)\s*$/);
    if (m) {
      const byNameId = lookupOverride(m[1]);
      if (byNameId) return { nombre: byNameId.nombre, legajo: leg || byNameId.leg };
    }
  }

  if (raw && !nom) {
    const m = raw.match(/^(?:Legajo\s+)?0*(\d+)$/i) || raw.match(/\(\s*0*(\d+)\s*\)\s*$/);
    if (m) {
      const byRawId = lookupOverride(m[1]);
      if (byRawId) return { nombre: byRawId.nombre, legajo: leg || byRawId.leg };
    }
  }

  return { nombre: nom, legajo: leg };
}

function resolveDriverDisplayName(choferLegajo = '', choferNombre = '', choferRaw = '') {
  return resolveDriverDisplayInfo(choferLegajo, choferNombre, choferRaw).nombre;
}

function parseChofer(raw = '') {
  const clean = String(raw || '').trim();
  if (!clean) return { choferNombre: '', choferLegajo: '', choferRaw: '' };
  const m = clean.match(/^(.+?)\s*\(([^)]+)\)\s*$/);
  if (m) {
    const resolved = resolveDriverDisplayInfo(m[2].trim(), m[1].trim(), clean);
    return { choferNombre: resolved.nombre, choferLegajo: resolved.legajo, choferRaw: clean };
  }
  const resolved = resolveDriverDisplayInfo('', clean, clean);
  return { choferNombre: resolved.nombre, choferLegajo: resolved.legajo, choferRaw: clean };
}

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
  'UNDEFINED'
]);

function normalizeDriverNameKey(nombre = '') {
  return String(nombre || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

function normalizeDriverRecord(choferNombre = '', choferLegajo = '', choferRaw = '') {
  let nombre = String(choferNombre || '').trim();
  let legajo = String(choferLegajo || '').trim();
  const raw = String(choferRaw || '').trim();
  if (!nombre && !legajo && raw) {
    const parsed = parseChofer(raw);
    nombre = parsed.choferNombre;
    legajo = parsed.choferLegajo;
  }
  const resolved = resolveDriverDisplayInfo(legajo, nombre, raw);
  nombre = resolved.nombre;
  legajo = resolved.legajo;
  const cleanLeg = legajo.replace(/^0+$/, '').trim();
  const normName = normalizeDriverNameKey(nombre);
  const validName = normName && !INVALID_DRIVER_TOKENS.has(normName) && normName.length >= 2;
  const validLeg = cleanLeg && !INVALID_DRIVER_TOKENS.has(cleanLeg.toUpperCase());
  if (!validName && !validLeg) return null;

  const displayName = validName ? nombre : `Legajo ${cleanLeg}`;
  const driverKey = validLeg ? `leg:${cleanLeg.toUpperCase()}` : `name:${normName}`;
  const legacyNameKey = validLeg && validName ? `name:${normName}` : '';
  return {
    driverKey,
    legacyNameKey,
    nombre: displayName,
    legajo: validLeg ? cleanLeg : '',
    raw: raw || (validLeg ? `${displayName} (${cleanLeg})` : displayName)
  };
}

function resolveObservationTime(ultimaGps, nowMs) {
  const gpsMs = parseGpsStampMs(ultimaGps);
  // If SmartMovePro returns a frozen GPS fix older than 18 hours, credit it to its actual GPS timestamp
  if (gpsMs > 0 && nowMs - gpsMs > 18 * 3600 * 1000 && gpsMs <= nowMs + 600000) {
    return { obsMs: gpsMs, obsDayKey: getArgentinaDayKey(gpsMs) };
  }
  return { obsMs: nowMs, obsDayKey: getArgentinaDayKey(nowMs) };
}

function compareCocheIds(a, b) {
  const na = Number(String(a || '').replace(/\D+/g, ''));
  const nb = Number(String(b || '').replace(/\D+/g, ''));
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return String(a || '').localeCompare(String(b || ''));
}

// Isolate-level caches to make parallel corridor radar probes ultra-fast & SmartMovePro rate-limit safe
const LINE_STOPS_CACHE = new Map(); // lineNum -> { ts, branches }
const PROBE_ARRIBOS_CACHE = new Map(); // `${stopId}:${lineCode}` -> { ts, arribos }
const LINE_STOPS_TTL_MS = 6 * 3600 * 1000;
const PROBE_ARRIBOS_TTL_MS = 18 * 1000;

function parseGpsStampMs(raw = '') {
  const m = String(raw || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})$/);
  if (!m) return 0;
  return Date.UTC(
    parseInt(m[3], 10),
    parseInt(m[2], 10) - 1,
    parseInt(m[1], 10),
    parseInt(m[4], 10) + 3,
    parseInt(m[5], 10),
    parseInt(m[6], 10)
  );
}

/**
 * Picks up to 8 strategically spaced probe stops across 3 corridor zones (without hitting
 * Cloudflare's 50-subrequest limit or SmartMovePro's 429 rate limit):
 *  - downstream (up to 3 stops AFTER stopId up to terminal): instantly spots early-passed buses!
 *  - upstream (up to 3 stops BEFORE stopId): discovers full approaching fleet & cabecera pull-outs!
 *  - opposite (up to 2 stops on return branch): tracks buses approaching turnaround for next trip!
 */
function selectStrategicCorridorProbes(branches = [], stopId = '', { maxDown = 3, maxUp = 3, maxOpp = 2 } = {}) {
  const stopBranches = branches.filter((arr) =>
    arr.some((p) => String(p.Identificador || '').toUpperCase() === stopId)
  );
  const primaryBranch = stopBranches[0] || branches[0] || [];
  const oppBranch = branches.find((arr) => !stopBranches.includes(arr) && arr.length >= 5) || [];
  const idx = primaryBranch.findIndex((p) => String(p.Identificador || '').toUpperCase() === stopId);

  const probes = [];
  const seen = new Set([stopId]);
  const pushStop = (st, zone) => {
    const id = String(st?.Identificador || '').trim().toUpperCase();
    if (!id || seen.has(id)) return;
    seen.add(id);
    probes.push({ stopId: id, zone });
  };

  if (idx >= 0) {
    // 1) Downstream (paradas siguientes en el mismo sentido, incluyendo la última parada del ramal)
    const after = primaryBranch.slice(idx + 1);
    if (after.length > 0 && maxDown > 0) {
      if (after.length <= maxDown) {
        for (const st of after) pushStop(st, 'downstream');
      } else if (maxDown === 1) {
        pushStop(after[Math.min(after.length - 1, Math.max(4, Math.floor(after.length * 0.45)))], 'downstream');
      } else {
        const fracs = maxDown === 2 ? [0.4, 1.0] : [0.3, 0.7, 1.0];
        for (const f of fracs) {
          const i = Math.min(after.length - 1, Math.max(0, Math.round(f * (after.length - 1))));
          pushStop(after[i], 'downstream');
        }
      }
    }

    // Also include final stop of any secondary branch sharing `stopId` (e.g. 104A, 105C diverging legs)
    if (stopBranches.length > 1 && maxDown >= 2) {
      for (let b = 1; b < stopBranches.length && probes.filter((p) => p.zone === 'downstream').length < maxDown + 1; b++) {
        const sec = stopBranches[b];
        const sIdx = sec.findIndex((p) => String(p.Identificador || '').toUpperCase() === stopId);
        if (sIdx >= 0 && sec.length - 1 > sIdx) {
          pushStop(sec[sec.length - 1], 'downstream');
        }
      }
    }

    // 2) Upstream (paradas anteriores en el mismo sentido)
    const before = primaryBranch.slice(0, idx);
    if (before.length > 0 && maxUp > 0) {
      if (before.length <= maxUp) {
        for (const st of before) pushStop(st, 'upstream');
      } else if (maxUp === 1) {
        pushStop(before[Math.max(0, before.length - Math.min(before.length, 6))], 'upstream');
      } else {
        const fracs = maxUp === 2 ? [0.3, 0.75] : [0.2, 0.55, 0.85];
        for (const f of fracs) {
          const i = Math.min(before.length - 1, Math.max(0, Math.round(f * (before.length - 1))));
          pushStop(before[i], 'upstream');
        }
      }
    }
  }

  // 3) Opposite return branch (colectivos acercándose a la cabecera de giro)
  if (oppBranch.length >= 5 && maxOpp > 0) {
    const fracs = maxOpp === 1 ? [0.85] : [0.5, 0.92];
    for (const f of fracs) {
      const i = Math.min(oppBranch.length - 1, Math.max(0, Math.round(f * (oppBranch.length - 1))));
      pushStop(oppBranch[i], 'opposite');
    }
  }

  return probes;
}

/**
 * Merges every unique live bus seen across base + upstream/downstream/opposite corridor probes,
 * retaining the freshest GPS fix per `(codigoLinea, identificadorCoche)`.
 */
function buildCorridorFleet(baseArribos = [], probeResults = []) {
  const byUnit = new Map();
  const ingest = (list, zone) => {
    for (const a of list || []) {
      const cod = Number(a.codigoLinea) || 0;
      const coche = String(a.identificadorCoche || '').trim();
      const lat = parseFloat(a.latitud);
      const lng = parseFloat(a.longitud);
      if (!cod || !coche || Number.isNaN(lat) || Number.isNaN(lng) || (lat === 0 && lng === 0)) continue;
      const uKey = `${cod}:${coche}`;
      const stampMs = parseGpsStampMs(a.ultimaFechaHoraGPS);
      const prev = byUnit.get(uKey);
      if (!prev || stampMs > prev._stampMs || (stampMs === prev._stampMs && prev.probeZone === 'opposite' && zone !== 'opposite')) {
        byUnit.set(uKey, {
          codigoLinea: cod,
          descripcionLinea: a.descripcionLinea || '',
          identificadorCoche: coche,
          identificadorChofer: a.identificadorChofer || '',
          choferNombre: a.choferNombre || '',
          choferLegajo: a.choferLegajo || '',
          esAdaptado: Boolean(a.esAdaptado),
          descripcionBandera: a.descripcionBandera || '',
          latitud: String(lat),
          longitud: String(lng),
          desvioHorario: a.desvioHorario || '',
          ultimaFechaHoraGPS: a.ultimaFechaHoraGPS || '',
          probeZone: zone,
          _stampMs: stampMs
        });
      }
    }
  };
  ingest(baseArribos, 'base');
  for (const pr of probeResults) {
    ingest(pr.arribos, pr.zone || 'corridor');
  }
  return Array.from(byUnit.values()).map(({ _stampMs, ...clean }) => clean);
}

async function soapRequest(method, bodyInnerXml) {
  const envelope = `<?xml version="1.0" encoding="utf-8"?>
<v:Envelope xmlns:i="http://www.w3.org/2001/XMLSchema-instance" xmlns:d="http://www.w3.org/2001/XMLSchema" xmlns:c="http://schemas.xmlsoap.org/soap/encoding/" xmlns:v="http://schemas.xmlsoap.org/soap/envelope/">
  <v:Header />
  <v:Body>
    <${method} xmlns="${SOAP_NS}" id="o0" c:root="1">
      ${bodyInnerXml}
    </${method}>
  </v:Body>
</v:Envelope>`;

  const res = await fetch(SOAP_ENDPOINT, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      SOAPAction: `"${SOAP_NS}${method}"`
    },
    body: envelope,
    signal: AbortSignal.timeout(12000)
  });

  const xml = await res.text();
  if (!res.ok) throw new Error(`SOAP_HTTP_${res.status}`);

  const match = xml.match(new RegExp(`<${method}Result>([\\s\\S]*?)</${method}Result>`));
  if (!match) throw new Error('SOAP_EMPTY_RESULT');
  return JSON.parse(unescapeXml(match[1]));
}

async function fetchHorariosWindowSoap(stopId, codLinea, desdeIso, hastaIso) {
  const cleanStop = String(stopId || '').trim().toUpperCase();
  const lineNum = Number(codLinea);
  if (!cleanStop || !lineNum || REMOVED_LINE_CODES.has(lineNum)) {
    return { ok: false, empty: true, items: [] };
  }
  const fallbackDate = String(desdeIso || '').slice(0, 10);
  const res = await soapRequest(
    'RecuperarHorariosProgramadosPorLineaParada',
    `<usuario i:type="d:string">${SOAP_USER}</usuario>
     <clave i:type="d:string">${SOAP_PASS}</clave>
     <identificadorParada i:type="d:string">${escapeXml(cleanStop)}</identificadorParada>
     <codigoLineaParada i:type="d:int">${lineNum}</codigoLineaParada>
     <fechaHoraDesde i:type="d:dateTime">${escapeXml(desdeIso)}</fechaHoraDesde>
     <fechaHoraHasta i:type="d:dateTime">${escapeXml(hastaIso)}</fechaHoraHasta>`
  );
  const list = Array.isArray(res?.HorariossProgramados)
    ? res.HorariossProgramados
    : Array.isArray(res?.HorariosProgramados)
      ? res.HorariosProgramados
      : null;
  if (!list) {
    if (Number(res?.CodigoEstado) === -1 && HORARIOS_EMPTY_MSG_RE.test(String(res?.MensajeEstado || ''))) {
      return { ok: true, empty: true, items: [] };
    }
    return { ok: false, empty: false, items: [] };
  }
  const seen = new Set();
  const items = [];
  for (const it of list) {
    const parsed = parseSoapHoraPasoToServiceEntry(it?.HoraPaso, fallbackDate);
    if (!parsed) continue;
    const bandera = String(it?.DescripcionBandera || '').trim();
    const k = `${parsed.dayKey}|${parsed.horaPaso}|${bandera}`;
    if (seen.has(k)) continue;
    seen.add(k);
    items.push({
      dayKey: parsed.dayKey,
      codigoLinea: lineNum,
      stopId: cleanStop,
      horaPaso: parsed.horaPaso,
      bandera
    });
  }
  return { ok: true, empty: items.length === 0, items };
}

async function getLineas() {
  const res = await soapRequest(
    'RecuperarLineaPorLocalidad',
    `<usuario i:type="d:string">${SOAP_USER}</usuario>
     <clave i:type="d:string">${SOAP_PASS}</clave>
     <localidad i:type="d:string">CORRIENTES</localidad>
     <provincia i:type="d:string">CORRIENTES</provincia>
     <pais i:type="d:string">ARGENTINA</pais>
     <isSublinea i:type="d:boolean">false</isSublinea>`
  );
  const seen = new Set();
  const normalized = [];
  for (const item of res?.lineas || []) {
    const cod = Number(item.CodigoLineaParada);
    if (!cod || REMOVED_LINE_CODES.has(cod) || seen.has(cod)) continue;
    seen.add(cod);
    normalized.push({
      codigo: cod,
      descripcion: resolvePublicLineName(cod, item.Descripcion),
      codigoEntidad: item.CodigoEntidad,
      codigoEmpresa: item.CodigoEmpresa
    });
  }
  return normalized.sort((a, b) => a.descripcion.localeCompare(b.descripcion, 'es', { numeric: true }));
}

async function fetchOneStop(sid, lcode) {
  if (lcode && lcode !== '000' && REMOVED_LINE_CODES.has(Number(lcode))) {
    const known = QUICK_STOPS.find((s) => s.id === sid);
    return {
      arribos: [],
      idParada: sid,
      codLinea: lcode,
      stopCoords: known ? { lat: known.lat, lng: known.lng } : null,
      knownStop: known || null,
      codigoEstado: 0,
      mensajeEstado: ''
    };
  }
  const raw = await soapRequest(
    'RecuperarProximosArribos',
    `<identificadorParada i:type="d:string">${escapeXml(sid)}</identificadorParada>
     <codigoLineaParada i:type="d:int">${escapeXml(lcode)}</codigoLineaParada>
     <codigoAplicacion i:type="d:int">${SOAP_APP_CODE}</codigoAplicacion>
     <localidad i:type="d:string">${escapeXml(SOAP_LOCALIDAD)}</localidad>
     <usuario i:type="d:string">${SOAP_USER}</usuario>
     <clave i:type="d:string">${SOAP_PASS}</clave>`
  );
  const rawArribos = Array.isArray(raw?.arribos) ? raw.arribos : [];
  let sLat = null;
  let sLng = null;
  for (const a of rawArribos) {
    if (a.LatitudParada && a.LongitudParada) {
      sLat = parseFloat(a.LatitudParada);
      sLng = parseFloat(a.LongitudParada);
      break;
    }
  }
  const known = QUICK_STOPS.find((s) => s.id === sid);
  if ((sLat === null || Number.isNaN(sLat)) && known) {
    sLat = known.lat;
    sLng = known.lng;
  }
  const arribos = [];
  for (const a of rawArribos) {
    const cod = Number(a.CodigoLineaParada) || 0;
    if (REMOVED_LINE_CODES.has(cod)) continue;
    const chofer = parseChofer(a.IdentificadorChofer);
    arribos.push({
      codigoLinea: cod,
      tiempoRestanteArribo: String(a.Arribo || '').trim(),
      descripcionLinea: resolvePublicLineName(cod, a.DescripcionLinea),
      descripcionBandera: String(a.DescripcionBandera || '').trim(),
      descripcionCortaBandera: String(a.DescripcionCortaBandera || '').trim(),
      descripcionCartelBandera: String(a.DescripcionCartelBandera || '').trim(),
      esAdaptado: String(a.EsAdaptado || '').toLowerCase() === 'true',
      latitud: String(a.Latitud || ''),
      longitud: String(a.Longitud || ''),
      latitudParada: String(a.LatitudParada || (sLat ?? '')),
      longitudParada: String(a.LongitudParada || (sLng ?? '')),
      esLleno: false,
      identificadorCoche: String(a.IdentificadorCoche || '').trim(),
      identificadorChofer: chofer.choferRaw,
      choferNombre: chofer.choferNombre,
      choferLegajo: chofer.choferLegajo,
      desvioHorario: String(a.DesvioHorario || '').trim(),
      ultimaFechaHoraGPS: String(a.UltimaFechaHoraGPS || '').trim(),
      mensajeError: String(a.MensajeError || '').trim()
    });
  }
  return {
    arribos,
    idParada: sid,
    codLinea: lcode,
    stopCoords: sLat !== null && sLng !== null ? { lat: sLat, lng: sLng } : null,
    knownStop: known || null,
    codigoEstado: raw?.CodigoEstado ?? 0,
    mensaje: raw?.MensajeEstado || null
  };
}

function getArgentinaDayKey(nowMs = Date.now()) {
  // Service day rolls over at 03:00 AM ART (UTC-6 shift) so 05:00 AM starts fresh with zero previous-day cars
  const d = new Date(nowMs - 6 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// Vacaciones: Lun–Vie desde 2026-12-01 rige el diagrama "vacaciones" (hasta nuevo aviso).
const VACATION_FROM_DAYKEY = '2026-12-01';
const VACATION_TO_DAYKEY = null;
function tipoForDayKeyAndDow(dayKey, dow) {
  if (dow === 0) return 'domingo';
  if (dow === 6) return 'sabado';
  return dayKey >= VACATION_FROM_DAYKEY && (!VACATION_TO_DAYKEY || dayKey <= VACATION_TO_DAYKEY) ? 'vacaciones' : 'habil';
}

function getArgentinaServiceTipo(nowMs = Date.now()) {
  const d = new Date(nowMs - 6 * 3600 * 1000);
  return tipoForDayKeyAndDow(d.toISOString().slice(0, 10), d.getUTCDay());
}

const SIMULTANEOUS_ACTIVE_WINDOW_MS = 38 * 60 * 1000; // 38 min covers full 20-min Cron cycle + cabecera layover
const CAPACITY_HISTORY_RETENTION_MS = 14 * 86400 * 1000; // 2 weeks of day-type capacity learning

function parseDesvioSeconds(raw = '') {
  const clean = String(raw || '').replace(/\s+/g, '');
  const m = clean.match(/^([+-])(\d{1,4}):(\d{2})$/);
  if (!m) return 0;
  return (m[1] === '+' ? 1 : -1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10));
}

// Persistent SQLite-backed Durable Object (Workers Free tier): stores last-seen online
// vehicle/driver/turn assignments AND the automated 14-day fleet + driver history per line.
// v4.1.0 Tiered-14d + Immutable-Historical-RAM architecture: keeps daily SQLite rows_written
// under ~35k/day (35% of Free 100k cap) and rows_read under ~500k/day (10% of Free 5M cap)
// even with full 14-day car/driver shift history while preserving 100% live GPS freshness.
const UNIT_SQL_PASSIVE_MS = 45 * 60 * 1000; // 45 min passive SQLite checkpoint (live positions served from _liveRam!)
const ROSTER_CAR_PASSIVE_MS = 35 * 60 * 1000; // 35 min passive fleet_cars checkpoint (< 38m active window)
const ROSTER_DRIVER_OBS_PASSIVE_MS = 90 * 60 * 1000; // 90 min passive fleet_drivers/fleet_daily_obs checkpoint (immediate on new day, relevo, car/service/turno change)
const STOP_SNAP_SQL_PASSIVE_MS = 45 * 60 * 1000; // 45 min passive SQLite checkpoint (instant in DO RAM)

export class FleetMemory {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this._ready = false;
    // In-memory write-dedup caches (with sticky non-empty fields to eliminate ping-pong writes!)
    this._rosterWriteCache = new Map();
    this._unitWriteCache = new Map();
    this._tripWriteCache = new Map();
    this._capacityWriteCache = new Map();
    this._stopSnapWriteCache = new Map();
    this._horariosWindowCache = new Map();
    this._metaCache = new Map();
    // RAM-first live telemetry, rolling GPS trails, stop snapshots & tiered read caches
    this._liveRam = new Map(); // "${cod}:${coche}" -> freshest live GPS/bandera/desvio/driver/service
    this._trailsRam = new Map(); // "${cod}:${coche}" -> [[lat, lng, ms], ...]
    this._stopSnapsRam = new Map(); // stopId -> { payload, updatedAt }
    this._legacyChecked = new Set(); // "${cod}:${legacyNameKey}" already checked in fleet_drivers
    this._readCache = new Map(); // endpointKey -> { ts, data }
    this._histBundleRam = null; // Immutable past-day archive (< todayKey) loaded ONCE per service day!
    this._horariosAllRam = null; // Full live_horarios_daily payload cached in RAM until horarios-ingest writes!
    this._daysWithDataRam = new Map(); // "${todayKey}:${cod}" -> Set<dayKey>
    this._lastLiveMetaTs = 0;
    this._lastLiveCapTs = 0;
    this._lastHorariosMetaTs = 0;
    this._stats = { utcDay: '', doRequests: 0, sqlWrites: 0, sqlReads: 0, sqlCalls: 0 };
  }

  _bumpStatsDay(nowMs = Date.now()) {
    const utcDay = new Date(nowMs).toISOString().slice(0, 10);
    if (this._stats.utcDay !== utcDay) {
      this._stats = { utcDay, doRequests: 0, sqlWrites: 0, sqlReads: 0, sqlCalls: 0 };
    }
  }

  _exec(query, ...params) {
    const cur = this.sql.exec(query, ...params);
    this._stats.sqlCalls += 1;
    if (cur) {
      if (typeof cur.rowsWritten === 'number') this._stats.sqlWrites += cur.rowsWritten;
      if (typeof cur.rowsRead === 'number') this._stats.sqlReads += cur.rowsRead;
    }
    return cur;
  }

  _getCachedRead(key, ttlMs, nowMs) {
    const hit = this._readCache.get(key);
    if (hit && nowMs - hit.ts < ttlMs) return hit.data;
    return null;
  }

  _setCachedRead(key, data, nowMs, maxEntries = 180) {
    if (this._readCache.size >= maxEntries && !this._readCache.has(key)) {
      const oldestKey = this._readCache.keys().next().value;
      if (oldestKey) this._readCache.delete(oldestKey);
    }
    this._readCache.set(key, { ts: nowMs, data });
    return data;
  }

  // Selective cache invalidation: NEVER wipes immutable historical day caches, horarios RAM,
  // or 5-min offline-bundle snapshots on routine single-car roster ticks!
  _invalidateReadCaches({ roster = false, trips = false, horarios = false, full = false, codLinea = 0, dayKey = '' } = {}) {
    if (full) {
      this._readCache.clear();
      this._histBundleRam = null;
      this._horariosAllRam = null;
      this._daysWithDataRam.clear();
      return;
    }
    if (horarios) {
      this._horariosAllRam = null;
      for (const k of this._readCache.keys()) {
        if (k.startsWith('horarios:') || k.startsWith('offline-bundle:')) {
          this._readCache.delete(k);
        }
      }
    }
    if (trips) {
      for (const k of this._readCache.keys()) {
        if (k.startsWith('query:')) {
          this._readCache.delete(k);
        } else if (codLinea && dayKey && k === `flota:${codLinea}:${dayKey}:${dayKey}`) {
          this._readCache.delete(k);
        } else if (!codLinea && k.startsWith('flota:')) {
          // Only drop today's flota cache entries (selectedDayKey === todayKey)
          const parts = k.split(':');
          if (parts.length >= 4 && parts[2] === parts[3]) this._readCache.delete(k);
        }
      }
    }
    if (roster) {
      if (codLinea && dayKey) {
        this._readCache.delete(`flota:${codLinea}:${dayKey}:${dayKey}`);
      } else {
        for (const k of this._readCache.keys()) {
          if (k.startsWith('flota:')) {
            const parts = k.split(':');
            if (parts.length >= 4 && parts[2] === parts[3]) this._readCache.delete(k);
          }
        }
      }
    }
  }

  _touchLiveRam(cod, coche, u, dayKey, nowMs) {
    const k = `${cod}:${coche}`;
    const prev = this._liveRam.get(k) || null;
    const rawLat = Number(u.lat ?? u.latitud);
    const rawLng = Number(u.lng ?? u.longitud);
    const lat = Number.isFinite(rawLat) && rawLat !== 0 ? rawLat : prev?.lat ?? null;
    const lng = Number.isFinite(rawLng) && rawLng !== 0 ? rawLng : prev?.lng ?? null;
    const ultimaGps = String(u.ultimaGps || u.ultimaFechaHoraGPS || '').trim();
    const obsMs = parseGpsStampMs(ultimaGps) || nowMs;
    const prevObsMs = prev?.obsMs || 0;
    const fresher = !prev || obsMs >= prevObsMs;
    const effDayKey = dayKey || prev?.dayKey || getArgentinaDayKey(nowMs);
    const sameDay = Boolean(prev && prev.dayKey === effDayKey);
    const inLeg = String(u.choferLegajo || '').trim().toUpperCase();
    const prevLeg = String(prev?.choferLegajo || '').trim().toUpperCase();
    const inNom = String(u.choferNombre || '').trim().toUpperCase();
    const prevNom = String(prev?.choferNombre || '').trim().toUpperCase();
    const driverChanged = Boolean(
      prev &&
        ((inLeg && prevLeg && inLeg !== prevLeg) ||
          (!inLeg && !prevLeg && inNom && prevNom && inNom !== prevNom))
    );
    const canCarryService = sameDay && !driverChanged;
    const entry = {
      codigoLinea: cod,
      coche,
      dayKey: effDayKey,
      tripKey: String(u.tripKey || '').trim() || (canCarryService ? prev?.tripKey || '' : ''),
      choferNombre: String(u.choferNombre || '').trim() || (sameDay ? prev?.choferNombre || '' : ''),
      choferLegajo: String(u.choferLegajo || '').trim() || (sameDay ? prev?.choferLegajo || '' : ''),
      choferRaw: String(u.choferRaw || u.identificadorChofer || '').trim() || (sameDay ? prev?.choferRaw || '' : ''),
      esAdaptado: Boolean(u.esAdaptado || prev?.esAdaptado),
      desvioSec:
        fresher && String(u.desvioRaw || u.desvioHorario || '').trim()
          ? (Number.isFinite(Number(u.desvioSec)) ? Math.round(Number(u.desvioSec)) : prev?.desvioSec || 0)
          : prev?.desvioSec || 0,
      desvioRaw:
        fresher && String(u.desvioRaw || u.desvioHorario || '').trim()
          ? String(u.desvioRaw || u.desvioHorario || '').trim()
          : prev?.desvioRaw || '',
      bandera:
        fresher && String(u.bandera || u.descripcionBandera || '').trim()
          ? String(u.bandera || u.descripcionBandera || '').trim()
          : prev?.bandera || '',
      dirBandera: String(u.dirBandera || '').trim() || prev?.dirBandera || '',
      ultimaGps: fresher && ultimaGps ? ultimaGps : prev?.ultimaGps || '',
      lat: fresher && lat !== null ? lat : prev?.lat ?? lat,
      lng: fresher && lng !== null ? lng : prev?.lng ?? lng,
      stopId: String(u.stopId || '').trim().toUpperCase() || prev?.stopId || '',
      serviceNum: Number(u.serviceNumber) > 0 ? Math.round(Number(u.serviceNumber)) : (canCarryService ? prev?.serviceNum || 0 : 0),
      turnoIdx: Number(u.turnoIndex) > 0 ? Math.round(Number(u.turnoIndex)) : (canCarryService ? prev?.turnoIdx || 0 : 0),
      obsMs: Math.max(obsMs, prevObsMs),
      updatedAt: nowMs
    };
    if (this._liveRam.size >= 1500 && !this._liveRam.has(k)) {
      const cutoff = nowMs - 2 * 3600 * 1000;
      for (const [ek, ev] of this._liveRam.entries()) {
        if ((ev.updatedAt || 0) < cutoff) this._liveRam.delete(ek);
      }
    }
    this._liveRam.set(k, entry);
    return entry;
  }

  _shouldWrite(cacheMap, key, sig, nowMs, minIntervalMs, maxEntries = 2500) {
    const prev = cacheMap.get(key);
    if (prev && prev.sig === sig && nowMs - prev.ts < minIntervalMs) {
      return false;
    }
    if (cacheMap.size >= maxEntries && !cacheMap.has(key)) {
      cacheMap.clear();
    }
    cacheMap.set(key, { sig, ts: nowMs });
    return true;
  }

  // Sticky write guard for unit_last_seen: NEVER lets empty fields (tripKey='', dirBandera='')
  // from passive sweeps invalidate richer fields written by /record-trips, and NEVER writes on
  // noisy bandera flip-flops across bidirectional stops!
  _shouldWriteUnit(cod, coche, u, dayKey, nowMs, minSameSigMs = UNIT_SQL_PASSIVE_MS, minPassiveMoveMs = UNIT_SQL_PASSIVE_MS) {
    const key = `${cod}:${coche}`;
    const prev = this._unitWriteCache.get(key);
    const inTrip = String(u.tripKey || '').trim();
    const inNom = String(u.choferNombre || '').trim();
    const inLeg = String(u.choferLegajo || '').trim();
    const inDir = String(u.dirBandera || '').trim();

    if (prev) {
      const sameDay = prev.dayKey === dayKey;
      const tripChanged = Boolean(inTrip && inTrip !== prev.tripKey);
      const nomChanged = Boolean(inNom && inNom !== prev.choferNombre);
      const legChanged = Boolean(inLeg && inLeg !== prev.choferLegajo);
      const dirChanged = Boolean(inDir && inDir !== prev.dirBandera);
      const structuralChange = !sameDay || tripChanged || nomChanged || legChanged || dirChanged;
      const effMin = Math.max(minSameSigMs, minPassiveMoveMs);
      if (!structuralChange && nowMs - prev.ts < effMin) {
        return false;
      }
    }

    if (this._unitWriteCache.size >= 2500 && !this._unitWriteCache.has(key)) {
      this._unitWriteCache.clear();
    }
    const sameDay = prev && prev.dayKey === dayKey;
    this._unitWriteCache.set(key, {
      dayKey,
      tripKey: inTrip || (sameDay ? prev?.tripKey || '' : ''),
      choferNombre: inNom || (sameDay ? prev?.choferNombre || '' : ''),
      choferLegajo: inLeg || (sameDay ? prev?.choferLegajo || '' : ''),
      dirBandera: inDir || (sameDay ? prev?.dirBandera || '' : ''),
      ts: nowMs
    });
    return true;
  }

  _ensureSchema() {
    if (this._ready) return;
    // Note: ALL primary keys below already lead with the exact columns queried (day_key/codigo_linea),
    // so redundant secondary indexes (especially those on last_seen_at/updated_at DESC that tripled
    // Cloudflare Durable Objects rows_written on every update) are intentionally omitted.
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS trip_assignments (
        day_key TEXT NOT NULL,
        codigo_linea INTEGER NOT NULL,
        trip_key TEXT NOT NULL,
        turno_hora TEXT DEFAULT '',
        coche TEXT NOT NULL,
        chofer_nombre TEXT DEFAULT '',
        chofer_legajo TEXT DEFAULT '',
        chofer_raw TEXT DEFAULT '',
        es_adaptado INTEGER DEFAULT 0,
        desvio_sec INTEGER DEFAULT 0,
        desvio_raw TEXT DEFAULT '',
        ultima_gps TEXT DEFAULT '',
        lat REAL,
        lng REAL,
        stop_id TEXT DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (day_key, codigo_linea, trip_key)
      );

      CREATE TABLE IF NOT EXISTS unit_last_seen (
        codigo_linea INTEGER NOT NULL,
        coche TEXT NOT NULL,
        day_key TEXT NOT NULL,
        trip_key TEXT DEFAULT '',
        chofer_nombre TEXT DEFAULT '',
        chofer_legajo TEXT DEFAULT '',
        chofer_raw TEXT DEFAULT '',
        es_adaptado INTEGER DEFAULT 0,
        desvio_sec INTEGER DEFAULT 0,
        desvio_raw TEXT DEFAULT '',
        bandera TEXT DEFAULT '',
        ultima_gps TEXT DEFAULT '',
        lat REAL,
        lng REAL,
        stop_id TEXT DEFAULT '',
        gps_trail TEXT DEFAULT '',
        dir_bandera TEXT DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (codigo_linea, coche)
      );

      CREATE TABLE IF NOT EXISTS stop_last_arribos (
        stop_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_cars (
        codigo_linea INTEGER NOT NULL,
        coche TEXT NOT NULL,
        descripcion_linea TEXT DEFAULT '',
        es_adaptado INTEGER DEFAULT 0,
        last_chofer_nombre TEXT DEFAULT '',
        last_chofer_legajo TEXT DEFAULT '',
        last_chofer_raw TEXT DEFAULT '',
        last_bandera TEXT DEFAULT '',
        last_gps TEXT DEFAULT '',
        last_stop_id TEXT DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        last_day_key TEXT NOT NULL,
        seen_count INTEGER DEFAULT 1,
        PRIMARY KEY (codigo_linea, coche)
      );

      CREATE TABLE IF NOT EXISTS fleet_drivers (
        codigo_linea INTEGER NOT NULL,
        driver_key TEXT NOT NULL,
        descripcion_linea TEXT DEFAULT '',
        chofer_nombre TEXT NOT NULL,
        chofer_legajo TEXT DEFAULT '',
        chofer_raw TEXT DEFAULT '',
        last_coche TEXT NOT NULL,
        last_es_adaptado INTEGER DEFAULT 0,
        last_bandera TEXT DEFAULT '',
        last_gps TEXT DEFAULT '',
        last_stop_id TEXT DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        last_day_key TEXT NOT NULL,
        seen_count INTEGER DEFAULT 1,
        PRIMARY KEY (codigo_linea, driver_key)
      );

      CREATE TABLE IF NOT EXISTS fleet_capacity_daily (
        day_key TEXT NOT NULL,
        codigo_linea INTEGER NOT NULL,
        tipo_dia TEXT NOT NULL,
        peak_simultaneous INTEGER DEFAULT 0,
        peak_at INTEGER DEFAULT 0,
        active_now INTEGER DEFAULT 0,
        total_unique_cars INTEGER DEFAULT 0,
        samples_count INTEGER DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (day_key, codigo_linea)
      );

      CREATE TABLE IF NOT EXISTS learned_shift_transitions (
        codigo_linea INTEGER NOT NULL,
        tipo_dia TEXT NOT NULL,
        from_trip_key TEXT NOT NULL,
        to_trip_key TEXT NOT NULL,
        same_shift_count INTEGER DEFAULT 0,
        relevo_count INTEGER DEFAULT 0,
        last_coche TEXT DEFAULT '',
        last_chofer TEXT DEFAULT '',
        last_day_key TEXT DEFAULT '',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (codigo_linea, tipo_dia, from_trip_key, to_trip_key)
      );

      CREATE TABLE IF NOT EXISTS fleet_daily_obs (
        day_key TEXT NOT NULL,
        codigo_linea INTEGER NOT NULL,
        coche TEXT NOT NULL,
        driver_key TEXT NOT NULL,
        chofer_nombre TEXT DEFAULT '',
        chofer_legajo TEXT DEFAULT '',
        es_adaptado INTEGER DEFAULT 0,
        last_bandera TEXT DEFAULT '',
        last_gps TEXT DEFAULT '',
        last_stop_id TEXT DEFAULT '',
        last_lat REAL,
        last_lng REAL,
        last_desvio_sec INTEGER DEFAULT 0,
        last_desvio_raw TEXT DEFAULT '',
        last_trip_key TEXT DEFAULT '',
        last_service_num INTEGER DEFAULT 0,
        last_turno_idx INTEGER DEFAULT 0,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        seen_count INTEGER DEFAULT 1,
        PRIMARY KEY (day_key, codigo_linea, coche, driver_key)
      );

      CREATE TABLE IF NOT EXISTS roster_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS live_horarios_daily (
        day_key TEXT NOT NULL,
        codigo_linea INTEGER NOT NULL,
        stop_id TEXT NOT NULL,
        hora_paso TEXT NOT NULL,
        bandera TEXT NOT NULL DEFAULT '',
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (day_key, codigo_linea, stop_id, hora_paso, bandera)
      );

      CREATE TABLE IF NOT EXISTS live_horarios_windows (
        day_key TEXT NOT NULL,
        codigo_linea INTEGER NOT NULL,
        stop_id TEXT NOT NULL,
        window_hour INTEGER NOT NULL,
        items_count INTEGER DEFAULT 0,
        scanned_at INTEGER NOT NULL,
        PRIMARY KEY (day_key, codigo_linea, stop_id, window_hour)
      );
    `);

    // Idempotent schema migrations for existing Durable Object instances (run once per cold boot only if needed)
    const schemaVer = Number(this._getMeta('schema_cols_v', 0)) || 0;
    if (schemaVer < 2) {
      const migrations = [
        "ALTER TABLE unit_last_seen ADD COLUMN gps_trail TEXT DEFAULT ''",
        "ALTER TABLE unit_last_seen ADD COLUMN dir_bandera TEXT DEFAULT ''",
        'ALTER TABLE fleet_cars ADD COLUMN last_lat REAL',
        'ALTER TABLE fleet_cars ADD COLUMN last_lng REAL',
        'ALTER TABLE fleet_cars ADD COLUMN last_desvio_sec INTEGER DEFAULT 0',
        "ALTER TABLE fleet_cars ADD COLUMN last_desvio_raw TEXT DEFAULT ''",
        "ALTER TABLE fleet_cars ADD COLUMN last_trip_key TEXT DEFAULT ''",
        'ALTER TABLE fleet_cars ADD COLUMN last_service_num INTEGER DEFAULT 0',
        'ALTER TABLE fleet_cars ADD COLUMN last_turno_idx INTEGER DEFAULT 0',
        "ALTER TABLE fleet_cars ADD COLUMN last_turno_start TEXT DEFAULT ''",
        "ALTER TABLE fleet_cars ADD COLUMN last_turno_end TEXT DEFAULT ''",
        'ALTER TABLE fleet_cars ADD COLUMN last_lap_num REAL DEFAULT 0',
        'ALTER TABLE fleet_cars ADD COLUMN last_shift_laps REAL DEFAULT 0',
        'ALTER TABLE fleet_drivers ADD COLUMN last_lat REAL',
        'ALTER TABLE fleet_drivers ADD COLUMN last_lng REAL',
        'ALTER TABLE fleet_drivers ADD COLUMN last_desvio_sec INTEGER DEFAULT 0',
        "ALTER TABLE fleet_drivers ADD COLUMN last_desvio_raw TEXT DEFAULT ''",
        "ALTER TABLE fleet_drivers ADD COLUMN last_trip_key TEXT DEFAULT ''",
        'ALTER TABLE fleet_drivers ADD COLUMN last_service_num INTEGER DEFAULT 0',
        'ALTER TABLE fleet_drivers ADD COLUMN last_turno_idx INTEGER DEFAULT 0',
        "ALTER TABLE fleet_drivers ADD COLUMN last_turno_start TEXT DEFAULT ''",
        "ALTER TABLE fleet_drivers ADD COLUMN last_turno_end TEXT DEFAULT ''",
        'ALTER TABLE fleet_drivers ADD COLUMN last_lap_num REAL DEFAULT 0',
        'ALTER TABLE fleet_drivers ADD COLUMN last_shift_laps REAL DEFAULT 0'
      ];
      for (const stmt of migrations) {
        try {
          this.sql.exec(stmt);
        } catch {
          // Column already exists
        }
      }
      this._setMeta('schema_cols_v', 2);
    }

    // One-time drop of redundant/write-amplifying secondary indexes (cuts rows_written 50-67% across every table!)
    try {
      const idxCleanVer = Number(this._getMeta('index_cleanup_v', 0)) || 0;
      if (idxCleanVer < 1) {
        const dropStmts = [
          'DROP INDEX IF EXISTS idx_trip_day_line',
          'DROP INDEX IF EXISTS idx_unit_line',
          'DROP INDEX IF EXISTS idx_fleet_cars_line',
          'DROP INDEX IF EXISTS idx_fleet_drivers_line',
          'DROP INDEX IF EXISTS idx_cap_line_tipo',
          'DROP INDEX IF EXISTS idx_learned_shift_line',
          'DROP INDEX IF EXISTS idx_daily_obs_day_line',
          'DROP INDEX IF EXISTS idx_live_hor_day_line',
          'DROP INDEX IF EXISTS idx_live_hor_win_day',
          'DELETE FROM learned_shift_transitions'
        ];
        for (const stmt of dropStmts) {
          try {
            this.sql.exec(stmt);
          } catch {
            // Non-fatal
          }
        }
        this._setMeta('index_cleanup_v', 1);
      }
    } catch {
      // Non-fatal
    }

    // One-time backfill from existing unit_last_seen rows (last 3 days) so fresh rosters start populated
    try {
      const hasCars = this.sql.exec('SELECT 1 AS ok FROM fleet_cars LIMIT 1').toArray().length > 0;
      if (!hasCars) {
        const nowMs = Date.now();
        const minTs = nowMs - ROSTER_RETENTION_MS;
        const legacy = this.sql
          .exec(
            `SELECT codigo_linea, coche, day_key, chofer_nombre, chofer_legajo, chofer_raw,
                    es_adaptado, bandera, ultima_gps, stop_id, updated_at
             FROM unit_last_seen WHERE updated_at >= ?`,
            minTs
          )
          .toArray();
        for (const row of legacy) {
          this._upsertRosterUnit(
            {
              codigoLinea: row.codigo_linea,
              coche: row.coche,
              descripcionLinea: LINE_NAMES_BY_CODE[row.codigo_linea] || '',
              choferNombre: row.chofer_nombre,
              choferLegajo: row.chofer_legajo,
              choferRaw: row.chofer_raw,
              esAdaptado: Boolean(row.es_adaptado),
              bandera: row.bandera,
              ultimaGps: row.ultima_gps,
              stopId: row.stop_id
            },
            row.updated_at || nowMs,
            row.day_key || getArgentinaDayKey(row.updated_at || nowMs)
          );
        }
      }
    } catch {
      // Non-fatal backfill guard
    }

    // Purge any legacy rows belonging to removed non-working lines and apply permanent renames (852 -> 902, 433 -> 103D, 705 -> 109C)
    try {
      const purgeVer = Number(this._getMeta('removed_lines_purge_v', 0)) || 0;
      if (purgeVer < 2) {
        const tables = [
          'fleet_cars',
          'fleet_drivers',
          'unit_last_seen',
          'trip_assignments',
          'fleet_daily_obs',
          'fleet_capacity_daily',
          'learned_shift_transitions'
        ];
        for (const tbl of tables) {
          this.sql.exec(`DELETE FROM ${tbl} WHERE codigo_linea IN (${REMOVED_LINE_SQL_LIST})`);
        }
        this.sql.exec(`UPDATE fleet_cars SET descripcion_linea = '902' WHERE codigo_linea = 852`);
        this.sql.exec(`UPDATE fleet_cars SET descripcion_linea = '103D' WHERE codigo_linea = 433`);
        this.sql.exec(`UPDATE fleet_cars SET descripcion_linea = '109C' WHERE codigo_linea = 705`);
        this.sql.exec(`UPDATE fleet_drivers SET descripcion_linea = '902' WHERE codigo_linea = 852`);
        this.sql.exec(`UPDATE fleet_drivers SET descripcion_linea = '103D' WHERE codigo_linea = 433`);
        this.sql.exec(`UPDATE fleet_drivers SET descripcion_linea = '109C' WHERE codigo_linea = 705`);
        this._setMeta('removed_lines_purge_v', 2);
      }
    } catch {
      // Non-fatal purge guard
    }

    this._ready = true;
  }

  _parseGpsTrail(rawJson) {
    if (!rawJson) return [];
    try {
      const parsed = JSON.parse(rawJson);
      if (!Array.isArray(parsed)) return [];
      const out = [];
      for (const pt of parsed) {
        const lat = Number(Array.isArray(pt) ? pt[0] : pt?.lat);
        const lng = Number(Array.isArray(pt) ? pt[1] : pt?.lng);
        const gpsMs = Number(Array.isArray(pt) ? pt[2] : pt?.gpsMs) || 0;
        if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
          out.push([lat, lng, gpsMs]);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  // RAM-first rolling GPS trail: hydrates from SQLite at most ONCE per car after DO wake-up,
  // eliminating a SELECT rows_read on every single unit update!
  _mergeUnitTrail(cod, coche, incomingTrail, lat, lng, ultimaGps, nowMs) {
    const k = `${cod}:${coche}`;
    let rawList;
    if (this._trailsRam.has(k)) {
      rawList = [...this._trailsRam.get(k)];
    } else {
      const existingRows = this._exec(
        'SELECT gps_trail FROM unit_last_seen WHERE codigo_linea = ? AND coche = ?',
        cod,
        coche
      ).toArray();
      rawList = existingRows.length > 0 ? this._parseGpsTrail(existingRows[0].gps_trail) : [];
    }

    if (Array.isArray(incomingTrail)) {
      for (const pt of incomingTrail) {
        const pLat = Number(Array.isArray(pt) ? pt[0] : pt?.lat);
        const pLng = Number(Array.isArray(pt) ? pt[1] : pt?.lng);
        const pMs = Number(Array.isArray(pt) ? pt[2] : pt?.gpsMs) || 0;
        if (Number.isFinite(pLat) && Number.isFinite(pLng) && (pLat !== 0 || pLng !== 0)) {
          rawList.push([Number(pLat.toFixed(6)), Number(pLng.toFixed(6)), pMs || nowMs]);
        }
      }
    }

    if (Number.isFinite(lat) && Number.isFinite(lng) && (lat !== 0 || lng !== 0)) {
      const obsMs = parseGpsStampMs(ultimaGps) || nowMs;
      rawList.push([Number(lat.toFixed(6)), Number(lng.toFixed(6)), obsMs]);
    }

    if (rawList.length === 0) {
      this._trailsRam.set(k, []);
      return '';
    }

    rawList.sort((a, b) => (a[2] || 0) - (b[2] || 0));
    const latestMs = rawList[rawList.length - 1][2] || nowMs;
    const minMs = latestMs - 15 * 60 * 1000;

    // Compact stationary points (< ~10 m) in place so traffic-light waits never flush moving history
    const compacted = [];
    for (const pt of rawList) {
      if (pt[2] && pt[2] < minMs) continue;
      const prev = compacted[compacted.length - 1];
      if (!prev) {
        compacted.push(pt);
        continue;
      }
      const dLat = (pt[0] - prev[0]) * 110850;
      const dLng = (pt[1] - prev[1]) * 111320 * Math.cos((pt[0] * Math.PI) / 180);
      const dist = Math.hypot(dLat, dLng);
      if (dist < 10) {
        if ((pt[2] || 0) >= (prev[2] || 0)) {
          compacted[compacted.length - 1] = [prev[0], prev[1], pt[2] || prev[2]];
        }
      } else {
        compacted.push(pt);
      }
    }

    const trimmed = compacted.slice(-6);
    if (this._trailsRam.size >= 1500 && !this._trailsRam.has(k)) {
      this._trailsRam.clear();
    }
    this._trailsRam.set(k, trimmed);
    return trimmed.length > 0 ? JSON.stringify(trimmed) : '';
  }

  _getMeta(key, fallback = null) {
    if (this._metaCache.has(key)) {
      const cached = this._metaCache.get(key);
      return cached === undefined ? fallback : cached;
    }
    const rows = this._exec('SELECT value FROM roster_meta WHERE key = ?', key).toArray();
    if (!rows.length) {
      this._metaCache.set(key, undefined);
      return fallback;
    }
    let parsed;
    try {
      parsed = JSON.parse(rows[0].value);
    } catch {
      parsed = rows[0].value;
    }
    this._metaCache.set(key, parsed);
    return parsed;
  }

  _setMeta(key, value) {
    const serialized = JSON.stringify(value);
    if (this._metaCache.has(key) && JSON.stringify(this._metaCache.get(key)) === serialized) {
      return;
    }
    this._metaCache.set(key, value);
    this._exec(
      `INSERT INTO roster_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE roster_meta.value != excluded.value`,
      key,
      serialized
    );
  }

  _getCronMeta() {
    const bundled = this._getMeta('cron_meta', null);
    if (bundled && typeof bundled === 'object') return bundled;
    return {
      scanCursor: Number(this._getMeta('scan_cursor', 0)) || 0,
      lastCronAt: Number(this._getMeta('last_cron_at', 0)) || 0,
      lastLiveAt: Number(this._getMeta('last_live_at', 0)) || 0,
      lastCycleAt: Number(this._getMeta('last_cycle_at', 0)) || 0,
      totalSweeps: Number(this._getMeta('total_sweeps', 0)) || 0,
      lastBatchUnits: Number(this._getMeta('last_batch_units', 0)) || 0,
      lastPruneDay: String(this._getMeta('last_prune_day', '') || '')
    };
  }

  _saveCronMeta(patch, { persist = true } = {}) {
    const cur = this._getCronMeta();
    const next = { ...cur, ...patch };
    if (persist) {
      this._setMeta('cron_meta', next);
    } else {
      // Update in-RAM cache immediately without burning SQLite writes on intermediate 5-min ticks
      this._metaCache.set('cron_meta', next);
    }
    return next;
  }

  _getRosterMetaSummary() {
    const cm = this._getCronMeta();
    const lastCronAt = Number(cm.lastCronAt) || null;
    const lastLiveAt = Math.max(Number(cm.lastLiveAt) || 0, Number(this._lastLiveMetaTs) || 0, lastCronAt || 0) || null;
    return {
      lastCronAt,
      lastLiveAt,
      lastCycleAt: Number(cm.lastCycleAt) || null,
      totalSweeps: Number(cm.totalSweeps) || 0,
      lastBatchUnits: Number(cm.lastBatchUnits) || 0,
      scanIntervalMin: CRON_SCAN_INTERVAL_MIN,
      fullCycleMin: CRON_FULL_CYCLE_MIN,
      retentionDays: ROSTER_RETENTION_DAYS
    };
  }

  _upsertRosterUnit(u, nowMs, explicitDayKey = '') {
    const cod = Number(u.codigoLinea);
    const coche = String(u.coche || u.identificadorCoche || '').trim();
    if (!cod || !coche || REMOVED_LINE_CODES.has(cod)) return;

    const ultimaGps = String(u.ultimaGps || u.ultimaFechaHoraGPS || '').trim();
    const { obsMs, obsDayKey } = resolveObservationTime(ultimaGps, nowMs);
    const effectiveDayKey = explicitDayKey && obsMs === nowMs ? explicitDayKey : obsDayKey;
    if (obsMs < nowMs - ROSTER_RETENTION_MS) return;

    const descLinea = resolvePublicLineName(cod, u.descripcionLinea);
    const bandera = String(u.bandera || u.descripcionBandera || '').trim();
    const stopId = String(u.stopId || '').trim().toUpperCase();
    const esAdaptado = u.esAdaptado ? 1 : 0;
    const rawLat = Number(u.lat ?? u.latitud);
    const rawLng = Number(u.lng ?? u.longitud);
    const lat = Number.isFinite(rawLat) && rawLat !== 0 ? rawLat : null;
    const lng = Number.isFinite(rawLng) && rawLng !== 0 ? rawLng : null;
    const desvioSec = Number.isFinite(Number(u.desvioSec)) ? Math.round(Number(u.desvioSec)) : 0;
    const desvioRaw = String(u.desvioRaw || u.desvioHorario || '').trim();
    const tripKey = String(u.tripKey || '').trim();
    const serviceNum = Number(u.serviceNumber) > 0 ? Math.round(Number(u.serviceNumber)) : 0;
    const turnoIdx = Number(u.turnoIndex) > 0 ? Math.round(Number(u.turnoIndex)) : 0;
    const turnoStart = String(u.turnoStart || '').trim();
    const turnoEnd = String(u.turnoEnd || '').trim();
    const lapNum = Number(u.lapNumber) > 0 ? Number(u.lapNumber) : 0;
    const shiftLaps = Number(u.shiftLaps) > 0 ? Number(u.shiftLaps) : 0;

    const driver = normalizeDriverRecord(
      u.choferNombre || '',
      u.choferLegajo || '',
      u.choferRaw || u.identificadorChofer || ''
    );
    const dNombre = driver ? driver.nombre : '';
    const dLegajo = driver ? driver.legajo : '';
    const dRaw = driver ? driver.raw : '';
    const dKey = driver ? driver.driverKey : '';

    // Always keep live RAM fresh (0 SQLite writes) so enLineaAhora / lat / lng / bandera stay 100% live
    this._touchLiveRam(cod, coche, { ...u, choferNombre: dNombre, choferLegajo: dLegajo, choferRaw: dRaw }, effectiveDayKey, nowMs);

    // Sticky dedup guard: NEVER ping-pong when passive sweeps pass serviceNum=0/tripKey='' or flip bandera!
    // Write IMMEDIATELY on: new day/car, driver change (relevo), service/turno change, first tripKey,
    // or passive SQLite checkpoints (35m for fleet_cars < 38m active window; 60m for fleet_drivers/daily_obs).
    const rosterKey = `${effectiveDayKey}:${cod}:${coche}`;
    const prevR = this._rosterWriteCache.get(rosterKey);
    let writeCar = true;
    let writeDriverObs = true;
    if (prevR) {
      const driverChanged = Boolean(dKey && dKey !== prevR.dKey);
      const nomImproved = Boolean(dNombre && dNombre !== prevR.dNombre && !dNombre.startsWith('Legajo '));
      const legImproved = Boolean(dLegajo && dLegajo !== prevR.dLegajo);
      const srvChanged = Boolean(serviceNum > 0 && (serviceNum !== prevR.serviceNum || turnoIdx !== prevR.turnoIdx));
      const tripFirstAssigned = Boolean(tripKey && !prevR.tripKey);
      const adaptChanged = esAdaptado > prevR.esAdaptado;
      const structural = driverChanged || nomImproved || legImproved || srvChanged || tripFirstAssigned || adaptChanged;
      writeCar = structural || nowMs - prevR.carTs >= ROSTER_CAR_PASSIVE_MS;
      writeDriverObs = structural || nowMs - prevR.drvTs >= ROSTER_DRIVER_OBS_PASSIVE_MS;
      if (!writeCar && !writeDriverObs) {
        return;
      }
    }
    if (this._rosterWriteCache.size >= 2500 && !this._rosterWriteCache.has(rosterKey)) {
      this._rosterWriteCache.clear();
    }
    this._rosterWriteCache.set(rosterKey, {
      dKey: dKey || prevR?.dKey || '',
      dNombre: dNombre || prevR?.dNombre || '',
      dLegajo: dLegajo || prevR?.dLegajo || '',
      tripKey: tripKey || prevR?.tripKey || '',
      serviceNum: serviceNum > 0 ? serviceNum : prevR?.serviceNum || 0,
      turnoIdx: serviceNum > 0 ? turnoIdx : prevR?.turnoIdx || 0,
      esAdaptado: Math.max(esAdaptado, prevR?.esAdaptado || 0),
      carTs: writeCar ? nowMs : prevR?.carTs || nowMs,
      drvTs: writeDriverObs ? nowMs : prevR?.drvTs || nowMs
    });

    if (writeCar) {
      this._exec(
        `INSERT INTO fleet_cars (
          codigo_linea, coche, descripcion_linea, es_adaptado,
          last_chofer_nombre, last_chofer_legajo, last_chofer_raw,
          last_bandera, last_gps, last_stop_id,
          last_lat, last_lng, last_desvio_sec, last_desvio_raw,
          last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end, last_lap_num, last_shift_laps,
          first_seen_at, last_seen_at, last_day_key, seen_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
        ON CONFLICT(codigo_linea, coche) DO UPDATE SET
          descripcion_linea = CASE WHEN excluded.descripcion_linea != '' THEN excluded.descripcion_linea ELSE fleet_cars.descripcion_linea END,
          es_adaptado = MAX(fleet_cars.es_adaptado, excluded.es_adaptado),
          last_chofer_nombre = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_chofer_nombre != '' THEN excluded.last_chofer_nombre ELSE fleet_cars.last_chofer_nombre END,
          last_chofer_legajo = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_chofer_legajo != '' THEN excluded.last_chofer_legajo ELSE fleet_cars.last_chofer_legajo END,
          last_chofer_raw = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_chofer_raw != '' THEN excluded.last_chofer_raw ELSE fleet_cars.last_chofer_raw END,
          last_bandera = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_bandera != '' THEN excluded.last_bandera ELSE fleet_cars.last_bandera END,
          last_gps = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_gps != '' THEN excluded.last_gps ELSE fleet_cars.last_gps END,
          last_stop_id = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_stop_id != '' THEN excluded.last_stop_id ELSE fleet_cars.last_stop_id END,
          last_lat = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_lat IS NOT NULL THEN excluded.last_lat ELSE COALESCE(fleet_cars.last_lat, excluded.last_lat) END,
          last_lng = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_lng IS NOT NULL THEN excluded.last_lng ELSE COALESCE(fleet_cars.last_lng, excluded.last_lng) END,
          last_desvio_sec = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_desvio_raw != '' THEN excluded.last_desvio_sec ELSE fleet_cars.last_desvio_sec END,
          last_desvio_raw = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND excluded.last_desvio_raw != '' THEN excluded.last_desvio_raw ELSE fleet_cars.last_desvio_raw END,
          last_trip_key = CASE
            WHEN excluded.last_trip_key != '' THEN excluded.last_trip_key
            WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND (
              excluded.last_day_key != fleet_cars.last_day_key OR
              (excluded.last_chofer_nombre != '' AND fleet_cars.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
            ) THEN ''
            ELSE fleet_cars.last_trip_key
          END,
          last_service_num = CASE
            WHEN excluded.last_service_num > 0 THEN excluded.last_service_num
            WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND (
              excluded.last_day_key != fleet_cars.last_day_key OR
              (excluded.last_chofer_nombre != '' AND fleet_cars.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
            ) THEN 0
            ELSE fleet_cars.last_service_num
          END,
          last_turno_idx = CASE
            WHEN excluded.last_service_num > 0 THEN excluded.last_turno_idx
            WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND (
              excluded.last_day_key != fleet_cars.last_day_key OR
              (excluded.last_chofer_nombre != '' AND fleet_cars.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
            ) THEN 0
            ELSE fleet_cars.last_turno_idx
          END,
          last_turno_start = CASE
            WHEN excluded.last_turno_start != '' THEN excluded.last_turno_start
            WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND (
              excluded.last_day_key != fleet_cars.last_day_key OR
              (excluded.last_chofer_nombre != '' AND fleet_cars.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
            ) THEN ''
            ELSE fleet_cars.last_turno_start
          END,
          last_turno_end = CASE
            WHEN excluded.last_turno_end != '' THEN excluded.last_turno_end
            WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND (
              excluded.last_day_key != fleet_cars.last_day_key OR
              (excluded.last_chofer_nombre != '' AND fleet_cars.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
            ) THEN ''
            ELSE fleet_cars.last_turno_end
          END,
          last_lap_num = CASE
            WHEN excluded.last_lap_num > 0 THEN excluded.last_lap_num
            WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND (
              excluded.last_day_key != fleet_cars.last_day_key OR
              (excluded.last_chofer_nombre != '' AND fleet_cars.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
            ) THEN 0
            ELSE fleet_cars.last_lap_num
          END,
          last_shift_laps = CASE
            WHEN excluded.last_shift_laps > 0 THEN excluded.last_shift_laps
            WHEN excluded.last_seen_at >= fleet_cars.last_seen_at AND (
              excluded.last_day_key != fleet_cars.last_day_key OR
              (excluded.last_chofer_nombre != '' AND fleet_cars.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
            ) THEN 0
            ELSE fleet_cars.last_shift_laps
          END,
          first_seen_at = MIN(fleet_cars.first_seen_at, excluded.first_seen_at),
          last_day_key = CASE WHEN excluded.last_seen_at >= fleet_cars.last_seen_at THEN excluded.last_day_key ELSE fleet_cars.last_day_key END,
          last_seen_at = MAX(fleet_cars.last_seen_at, excluded.last_seen_at),
          seen_count = fleet_cars.seen_count + 1
        WHERE excluded.last_day_key != fleet_cars.last_day_key
           OR excluded.last_seen_at - fleet_cars.last_seen_at >= 2100000
           OR (excluded.last_chofer_nombre != '' AND excluded.last_chofer_nombre != fleet_cars.last_chofer_nombre)
           OR (excluded.last_chofer_legajo != '' AND excluded.last_chofer_legajo != fleet_cars.last_chofer_legajo)
           OR (excluded.last_trip_key != '' AND fleet_cars.last_trip_key = '')
           OR (excluded.last_service_num > 0 AND (excluded.last_service_num != fleet_cars.last_service_num OR excluded.last_turno_idx != fleet_cars.last_turno_idx))`,
        cod,
        coche,
        descLinea,
        esAdaptado,
        dNombre,
        dLegajo,
        dRaw,
        bandera,
        ultimaGps,
        stopId,
        lat,
        lng,
        desvioSec,
        desvioRaw,
        tripKey,
        serviceNum,
        turnoIdx,
        turnoStart,
        turnoEnd,
        lapNum,
        shiftLaps,
        obsMs,
        obsMs,
        effectiveDayKey
      );
    }

    if (writeDriverObs) {
      if (driver) {
        let mergedFirst = obsMs;
        let mergedCount = 1;
        // Check legacy name-only key at most ONCE per driver per DO lifecycle (avoids repeating SELECT on every write)
        if (driver.legacyNameKey) {
          const legCheckKey = `${cod}:${driver.legacyNameKey}`;
          if (!this._legacyChecked.has(legCheckKey)) {
            if (this._legacyChecked.size >= 3000) this._legacyChecked.clear();
            this._legacyChecked.add(legCheckKey);
            const legacyRows = this._exec(
              'SELECT first_seen_at, seen_count FROM fleet_drivers WHERE codigo_linea = ? AND driver_key = ?',
              cod,
              driver.legacyNameKey
            ).toArray();
            if (legacyRows.length > 0) {
              mergedFirst = Math.min(obsMs, Number(legacyRows[0].first_seen_at) || obsMs);
              mergedCount = (Number(legacyRows[0].seen_count) || 0) + 1;
              this._exec(
                'DELETE FROM fleet_drivers WHERE codigo_linea = ? AND driver_key = ?',
                cod,
                driver.legacyNameKey
              );
            }
          }
        }

        this._exec(
          `INSERT INTO fleet_drivers (
            codigo_linea, driver_key, descripcion_linea, chofer_nombre, chofer_legajo, chofer_raw,
            last_coche, last_es_adaptado, last_bandera, last_gps, last_stop_id,
            last_lat, last_lng, last_desvio_sec, last_desvio_raw,
            last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end, last_lap_num, last_shift_laps,
            first_seen_at, last_seen_at, last_day_key, seen_count
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(codigo_linea, driver_key) DO UPDATE SET
            descripcion_linea = CASE WHEN excluded.descripcion_linea != '' THEN excluded.descripcion_linea ELSE fleet_drivers.descripcion_linea END,
            chofer_nombre = CASE WHEN excluded.chofer_nombre != '' AND excluded.chofer_nombre NOT LIKE 'Legajo %' THEN excluded.chofer_nombre ELSE fleet_drivers.chofer_nombre END,
            chofer_legajo = CASE WHEN excluded.chofer_legajo != '' THEN excluded.chofer_legajo ELSE fleet_drivers.chofer_legajo END,
            chofer_raw = CASE WHEN excluded.chofer_raw != '' THEN excluded.chofer_raw ELSE fleet_drivers.chofer_raw END,
            last_coche = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at THEN excluded.last_coche ELSE fleet_drivers.last_coche END,
            last_es_adaptado = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at THEN excluded.last_es_adaptado ELSE fleet_drivers.last_es_adaptado END,
            last_bandera = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND excluded.last_bandera != '' THEN excluded.last_bandera ELSE fleet_drivers.last_bandera END,
            last_gps = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND excluded.last_gps != '' THEN excluded.last_gps ELSE fleet_drivers.last_gps END,
            last_stop_id = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND excluded.last_stop_id != '' THEN excluded.last_stop_id ELSE fleet_drivers.last_stop_id END,
            last_lat = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND excluded.last_lat IS NOT NULL THEN excluded.last_lat ELSE COALESCE(fleet_drivers.last_lat, excluded.last_lat) END,
            last_lng = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND excluded.last_lng IS NOT NULL THEN excluded.last_lng ELSE COALESCE(fleet_drivers.last_lng, excluded.last_lng) END,
            last_desvio_sec = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND excluded.last_desvio_raw != '' THEN excluded.last_desvio_sec ELSE fleet_drivers.last_desvio_sec END,
            last_desvio_raw = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND excluded.last_desvio_raw != '' THEN excluded.last_desvio_raw ELSE fleet_drivers.last_desvio_raw END,
            last_trip_key = CASE
              WHEN excluded.last_trip_key != '' THEN excluded.last_trip_key
              WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND (
                excluded.last_day_key != fleet_drivers.last_day_key OR
                (excluded.last_coche != '' AND fleet_drivers.last_coche != '' AND excluded.last_coche != fleet_drivers.last_coche)
              ) THEN ''
              ELSE fleet_drivers.last_trip_key
            END,
            last_service_num = CASE
              WHEN excluded.last_service_num > 0 THEN excluded.last_service_num
              WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND (
                excluded.last_day_key != fleet_drivers.last_day_key OR
                (excluded.last_coche != '' AND fleet_drivers.last_coche != '' AND excluded.last_coche != fleet_drivers.last_coche)
              ) THEN 0
              ELSE fleet_drivers.last_service_num
            END,
            last_turno_idx = CASE
              WHEN excluded.last_service_num > 0 THEN excluded.last_turno_idx
              WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND (
                excluded.last_day_key != fleet_drivers.last_day_key OR
                (excluded.last_coche != '' AND fleet_drivers.last_coche != '' AND excluded.last_coche != fleet_drivers.last_coche)
              ) THEN 0
              ELSE fleet_drivers.last_turno_idx
            END,
            last_turno_start = CASE
              WHEN excluded.last_turno_start != '' THEN excluded.last_turno_start
              WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND (
                excluded.last_day_key != fleet_drivers.last_day_key OR
                (excluded.last_coche != '' AND fleet_drivers.last_coche != '' AND excluded.last_coche != fleet_drivers.last_coche)
              ) THEN ''
              ELSE fleet_drivers.last_turno_start
            END,
            last_turno_end = CASE
              WHEN excluded.last_turno_end != '' THEN excluded.last_turno_end
              WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND (
                excluded.last_day_key != fleet_drivers.last_day_key OR
                (excluded.last_coche != '' AND fleet_drivers.last_coche != '' AND excluded.last_coche != fleet_drivers.last_coche)
              ) THEN ''
              ELSE fleet_drivers.last_turno_end
            END,
            last_lap_num = CASE
              WHEN excluded.last_lap_num > 0 THEN excluded.last_lap_num
              WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND (
                excluded.last_day_key != fleet_drivers.last_day_key OR
                (excluded.last_coche != '' AND fleet_drivers.last_coche != '' AND excluded.last_coche != fleet_drivers.last_coche)
              ) THEN 0
              ELSE fleet_drivers.last_lap_num
            END,
            last_shift_laps = CASE
              WHEN excluded.last_shift_laps > 0 THEN excluded.last_shift_laps
              WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at AND (
                excluded.last_day_key != fleet_drivers.last_day_key OR
                (excluded.last_coche != '' AND fleet_drivers.last_coche != '' AND excluded.last_coche != fleet_drivers.last_coche)
              ) THEN 0
              ELSE fleet_drivers.last_shift_laps
            END,
            first_seen_at = MIN(fleet_drivers.first_seen_at, excluded.first_seen_at),
            last_day_key = CASE WHEN excluded.last_seen_at >= fleet_drivers.last_seen_at THEN excluded.last_day_key ELSE fleet_drivers.last_day_key END,
            last_seen_at = MAX(fleet_drivers.last_seen_at, excluded.last_seen_at),
            seen_count = fleet_drivers.seen_count + 1
          WHERE excluded.last_day_key != fleet_drivers.last_day_key
             OR excluded.last_seen_at - fleet_drivers.last_seen_at >= 5400000
             OR excluded.last_coche != fleet_drivers.last_coche
             OR (excluded.last_trip_key != '' AND fleet_drivers.last_trip_key = '')
             OR (excluded.last_service_num > 0 AND (excluded.last_service_num != fleet_drivers.last_service_num OR excluded.last_turno_idx != fleet_drivers.last_turno_idx))`,
          cod,
          driver.driverKey,
          descLinea,
          driver.nombre,
          driver.legajo,
          driver.raw,
          coche,
          esAdaptado,
          bandera,
          ultimaGps,
          stopId,
          lat,
          lng,
          desvioSec,
          desvioRaw,
          tripKey,
          serviceNum,
          turnoIdx,
          turnoStart,
          turnoEnd,
          lapNum,
          shiftLaps,
          mergedFirst,
          obsMs,
          effectiveDayKey,
          mergedCount
        );
      }

      // Preserve daily per-(coche, driver) shift history for the 14-day timeline & pattern engine.
      // Skip writing a redundant '_car' dummy row when a real driver was already recorded on this car today!
      const skipDummyCarObs = !driver && Boolean(prevR?.dKey);
      if (!skipDummyCarObs) {
        const obsDriverKey = String(driver?.driverKey || '_car');
        try {
          this._exec(
            `INSERT INTO fleet_daily_obs (
              day_key, codigo_linea, coche, driver_key,
              chofer_nombre, chofer_legajo, es_adaptado,
              last_bandera, last_gps, last_stop_id,
              last_lat, last_lng, last_desvio_sec, last_desvio_raw,
              last_trip_key, last_service_num, last_turno_idx,
              first_seen_at, last_seen_at, seen_count
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
            ON CONFLICT(day_key, codigo_linea, coche, driver_key) DO UPDATE SET
              chofer_nombre = CASE WHEN excluded.chofer_nombre != '' THEN excluded.chofer_nombre ELSE fleet_daily_obs.chofer_nombre END,
              chofer_legajo = CASE WHEN excluded.chofer_legajo != '' THEN excluded.chofer_legajo ELSE fleet_daily_obs.chofer_legajo END,
              es_adaptado = MAX(fleet_daily_obs.es_adaptado, excluded.es_adaptado),
              last_bandera = CASE WHEN excluded.last_seen_at >= fleet_daily_obs.last_seen_at AND excluded.last_bandera != '' THEN excluded.last_bandera ELSE fleet_daily_obs.last_bandera END,
              last_gps = CASE WHEN excluded.last_seen_at >= fleet_daily_obs.last_seen_at AND excluded.last_gps != '' THEN excluded.last_gps ELSE fleet_daily_obs.last_gps END,
              last_stop_id = CASE WHEN excluded.last_seen_at >= fleet_daily_obs.last_seen_at AND excluded.last_stop_id != '' THEN excluded.last_stop_id ELSE fleet_daily_obs.last_stop_id END,
              last_lat = CASE WHEN excluded.last_seen_at >= fleet_daily_obs.last_seen_at AND excluded.last_lat IS NOT NULL THEN excluded.last_lat ELSE COALESCE(fleet_daily_obs.last_lat, excluded.last_lat) END,
              last_lng = CASE WHEN excluded.last_seen_at >= fleet_daily_obs.last_seen_at AND excluded.last_lng IS NOT NULL THEN excluded.last_lng ELSE COALESCE(fleet_daily_obs.last_lng, excluded.last_lng) END,
              last_desvio_sec = CASE WHEN excluded.last_seen_at >= fleet_daily_obs.last_seen_at AND excluded.last_desvio_raw != '' THEN excluded.last_desvio_sec ELSE fleet_daily_obs.last_desvio_sec END,
              last_desvio_raw = CASE WHEN excluded.last_seen_at >= fleet_daily_obs.last_seen_at AND excluded.last_desvio_raw != '' THEN excluded.last_desvio_raw ELSE fleet_daily_obs.last_desvio_raw END,
              last_trip_key = CASE WHEN excluded.last_trip_key != '' THEN excluded.last_trip_key ELSE fleet_daily_obs.last_trip_key END,
              last_service_num = CASE WHEN excluded.last_service_num > 0 THEN excluded.last_service_num ELSE fleet_daily_obs.last_service_num END,
              last_turno_idx = CASE WHEN excluded.last_service_num > 0 THEN excluded.last_turno_idx ELSE fleet_daily_obs.last_turno_idx END,
              first_seen_at = MIN(fleet_daily_obs.first_seen_at, excluded.first_seen_at),
              last_seen_at = MAX(fleet_daily_obs.last_seen_at, excluded.last_seen_at),
              seen_count = fleet_daily_obs.seen_count + 1
            WHERE excluded.last_seen_at - fleet_daily_obs.last_seen_at >= 5400000
               OR (excluded.last_trip_key != '' AND fleet_daily_obs.last_trip_key = '')
               OR (excluded.last_service_num > 0 AND (excluded.last_service_num != fleet_daily_obs.last_service_num OR excluded.last_turno_idx != fleet_daily_obs.last_turno_idx))`,
            effectiveDayKey,
            cod,
            coche,
            obsDriverKey,
            dNombre,
            dLegajo,
            esAdaptado,
            bandera,
            ultimaGps,
            stopId,
            lat,
            lng,
            desvioSec,
            desvioRaw,
            tripKey,
            serviceNum,
            turnoIdx,
            obsMs,
            obsMs
          );
        } catch {
          // Non-fatal: never abort batch roster/cron updates if daily history write fails
        }
      }
    }
    const todayKeyNow = getArgentinaDayKey(nowMs);
    if (effectiveDayKey && effectiveDayKey < todayKeyNow) {
      this._histBundleRam = null;
    }
    const daysRamKey = `${todayKeyNow}:${cod}`;
    if (this._daysWithDataRam.has(daysRamKey) && effectiveDayKey) {
      this._daysWithDataRam.get(daysRamKey).add(effectiveDayKey);
    }
    this._invalidateReadCaches({ roster: true, codLinea: cod, dayKey: effectiveDayKey });
  }

  /**
   * Recomputes and records real-time simultaneous fleet capacity for `touchedLineCodes` (or all lines).
   * Distinguishes:
   *  - `activeNow`: cars with a fresh GPS observation within the last 38 min on the current service day
   *  - `peakSimultaneous`: highest concurrent active car count observed today (real active services!)
   *  - `totalUniqueCars`: total distinct car numbers seen today (if `totalUniqueCars > peakSimultaneous`,
   *    the difference is the exact number of broken-down / relief vehicle swaps today!)
   */
  _updateLiveCapacity(nowMs, todayKey, touchedLineCodes = null) {
    const tipoDia = getArgentinaServiceTipo(nowMs);
    const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
    const codes =
      Array.isArray(touchedLineCodes) && touchedLineCodes.length > 0
        ? Array.from(new Set(touchedLineCodes.map(Number).filter(Boolean)))
        : [];

    let rows;
    if (codes.length > 0) {
      const ph = codes.map(() => '?').join(',');
      rows = this._exec(
        `SELECT codigo_linea,
                COUNT(*) AS total_today,
                SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS active_now
         FROM fleet_cars
         WHERE last_day_key = ? AND codigo_linea IN (${ph})
         GROUP BY codigo_linea`,
        activeCutoff,
        todayKey,
        ...codes
      ).toArray();
    } else {
      rows = this._exec(
        `SELECT codigo_linea,
                COUNT(*) AS total_today,
                SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS active_now
         FROM fleet_cars
         WHERE last_day_key = ?
         GROUP BY codigo_linea`,
        activeCutoff,
        todayKey
      ).toArray();
    }

    // Fold fresh RAM-active counts so activeNow stays accurate even between 35-min SQLite checkpoints
    const ramActiveByLine = new Map();
    for (const v of this._liveRam.values()) {
      if (v.dayKey !== todayKey || (v.obsMs || v.updatedAt || 0) < activeCutoff) continue;
      ramActiveByLine.set(v.codigoLinea, (ramActiveByLine.get(v.codigoLinea) || 0) + 1);
    }

    for (const r of rows) {
      const cod = Number(r.codigo_linea);
      const totalUnique = Number(r.total_today) || 0;
      const activeNow = Math.max(Number(r.active_now) || 0, ramActiveByLine.get(cod) || 0);
      if (!cod || totalUnique <= 0) continue;

      // Monotonic guard: ONLY write to SQLite when peak_simultaneous or total_unique_cars ACTUALLY increases!
      const capKey = `${todayKey}:${cod}`;
      const prevCap = this._capacityWriteCache.get(capKey);
      if (prevCap && activeNow <= prevCap.peak && totalUnique <= prevCap.total && prevCap.tipoDia === tipoDia) {
        continue;
      }
      if (this._capacityWriteCache.size >= 500 && !this._capacityWriteCache.has(capKey)) {
        this._capacityWriteCache.clear();
      }
      this._capacityWriteCache.set(capKey, {
        peak: Math.max(activeNow, prevCap?.peak || 0),
        total: Math.max(totalUnique, prevCap?.total || 0),
        tipoDia
      });

      this._exec(
        `INSERT INTO fleet_capacity_daily (
          day_key, codigo_linea, tipo_dia, peak_simultaneous, peak_at,
          active_now, total_unique_cars, samples_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(day_key, codigo_linea) DO UPDATE SET
          tipo_dia = excluded.tipo_dia,
          peak_at = CASE WHEN excluded.peak_simultaneous > fleet_capacity_daily.peak_simultaneous THEN excluded.peak_at ELSE fleet_capacity_daily.peak_at END,
          peak_simultaneous = MAX(fleet_capacity_daily.peak_simultaneous, excluded.peak_simultaneous),
          active_now = excluded.active_now,
          total_unique_cars = MAX(fleet_capacity_daily.total_unique_cars, excluded.total_unique_cars),
          samples_count = fleet_capacity_daily.samples_count + 1,
          updated_at = excluded.updated_at
        WHERE excluded.peak_simultaneous > fleet_capacity_daily.peak_simultaneous
           OR excluded.total_unique_cars > fleet_capacity_daily.total_unique_cars`,
        todayKey,
        cod,
        tipoDia,
        activeNow,
        nowMs,
        activeNow,
        totalUnique,
        nowMs
      );
    }
  }

  /**
   * Computes live & learned operational fleet capacity for one line (`codLineaParam`) or all lines.
   * Learns typical active services per day-type (`habil` / `sabado` / `domingo`) via the 75th-percentile
   * of recent daily simultaneous peaks (robust against partial early-morning days AND single-day replacement outliers).
   */
  _getCapacityByLine(nowMs, todayKey, codLineaParam = null) {
    const todayTipo = getArgentinaServiceTipo(nowMs);
    const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
    const minHistTs = nowMs - CAPACITY_HISTORY_RETENTION_MS;

    const liveRows = codLineaParam
      ? this._exec(
          `SELECT codigo_linea,
                  COUNT(*) AS total_today,
                  SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS active_now
           FROM fleet_cars
           WHERE last_day_key = ? AND codigo_linea = ?
           GROUP BY codigo_linea`,
          activeCutoff,
          todayKey,
          Number(codLineaParam)
        ).toArray()
      : this._exec(
          `SELECT codigo_linea,
                  COUNT(*) AS total_today,
                  SUM(CASE WHEN last_seen_at >= ? THEN 1 ELSE 0 END) AS active_now
           FROM fleet_cars
           WHERE last_day_key = ?
           GROUP BY codigo_linea`,
          activeCutoff,
          todayKey
        ).toArray();

    const capRows = codLineaParam
      ? this._exec(
          `SELECT day_key, codigo_linea, tipo_dia, peak_simultaneous, peak_at,
                  active_now, total_unique_cars, samples_count, updated_at
           FROM fleet_capacity_daily
           WHERE codigo_linea = ? AND updated_at >= ?
           ORDER BY day_key DESC`,
          Number(codLineaParam),
          minHistTs
        ).toArray()
      : this._exec(
          `SELECT day_key, codigo_linea, tipo_dia, peak_simultaneous, peak_at,
                  active_now, total_unique_cars, samples_count, updated_at
           FROM fleet_capacity_daily
           WHERE updated_at >= ?
           ORDER BY day_key DESC`,
          minHistTs
        ).toArray();

    const ramActiveByLine = new Map();
    for (const v of this._liveRam.values()) {
      if (v.dayKey !== todayKey || (v.obsMs || v.updatedAt || 0) < activeCutoff) continue;
      if (codLineaParam && v.codigoLinea !== Number(codLineaParam)) continue;
      ramActiveByLine.set(v.codigoLinea, (ramActiveByLine.get(v.codigoLinea) || 0) + 1);
    }

    const liveByLine = new Map();
    for (const r of liveRows) {
      const cod = Number(r.codigo_linea);
      liveByLine.set(cod, {
        activeNow: Math.max(Number(r.active_now) || 0, ramActiveByLine.get(cod) || 0),
        totalToday: Number(r.total_today) || 0
      });
    }
    for (const [cod, cnt] of ramActiveByLine.entries()) {
      if (!liveByLine.has(cod)) liveByLine.set(cod, { activeNow: cnt, totalToday: cnt });
    }

    const histByLine = new Map();
    for (const r of capRows) {
      const cod = Number(r.codigo_linea);
      if (!histByLine.has(cod)) histByLine.set(cod, []);
      histByLine.get(cod).push(r);
    }

    const allCodes = new Set([...liveByLine.keys(), ...histByLine.keys()]);
    if (codLineaParam) allCodes.add(Number(codLineaParam));

    const computeQuantile75 = (vals) => {
      const clean = vals.filter((v) => v > 0).sort((a, b) => a - b);
      if (clean.length === 0) return 0;
      const idx = Math.min(clean.length - 1, Math.floor((clean.length - 1) * 0.75));
      return clean[idx];
    };

    const result = new Map();
    for (const cod of allCodes) {
      const live = liveByLine.get(cod) || { activeNow: 0, totalToday: 0 };
      const rows = histByLine.get(cod) || [];
      const todayRow = rows.find((r) => r.day_key === todayKey) || null;

      const activeNow = live.activeNow;
      const totalUniqueToday = Math.max(live.totalToday, Number(todayRow?.total_unique_cars) || 0);
      const peakSimultaneousToday = Math.max(activeNow, Number(todayRow?.peak_simultaneous) || 0);
      const peakAtToday =
        activeNow > (Number(todayRow?.peak_simultaneous) || 0)
          ? nowMs
          : Number(todayRow?.peak_at) || null;
      const replacementSwapsToday = Math.max(0, totalUniqueToday - peakSimultaneousToday);

      const byTipo = { habil: [], vacaciones: [], sabado: [], domingo: [] };
      for (const r of rows) {
        const t = r.tipo_dia;
        const p =
          r.day_key === todayKey
            ? Math.max(peakSimultaneousToday, Number(r.peak_simultaneous) || 0)
            : Number(r.peak_simultaneous) || 0;
        if (byTipo[t] && p > 0) {
          byTipo[t].push(p);
        }
      }
      if (!todayRow && peakSimultaneousToday > 0 && byTipo[todayTipo]) {
        byTipo[todayTipo].push(peakSimultaneousToday);
      }

      const learnedByTipo = {
        habil: computeQuantile75(byTipo.habil),
        vacaciones: computeQuantile75(byTipo.vacaciones),
        sabado: computeQuantile75(byTipo.sabado),
        domingo: computeQuantile75(byTipo.domingo)
      };
      const learnedTypicalToday = learnedByTipo[todayTipo] || peakSimultaneousToday || 0;
      const sampleDaysForTipo = byTipo[todayTipo]?.length || 0;

      result.set(cod, {
        tipoDia: todayTipo,
        activeNow,
        peakSimultaneousToday,
        peakAtToday,
        totalUniqueToday,
        replacementSwapsToday,
        learnedTypicalToday,
        sampleDaysForTipo,
        learnedByTipo
      });
    }

    return result;
  }

  _parseTripKeyStartSec(tripKey) {
    const idx = String(tripKey || '').lastIndexOf('@');
    if (idx < 0) return null;
    const m = String(tripKey)
      .slice(idx + 1)
      .trim()
      .match(/^(\d{1,2}):(\d{2})/);
    if (!m) return null;
    return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60;
  }

  _recordShiftTransition(cod, dayKey, fromTripKey, toTripKey, prevChofer, curChofer, coche, nowMs) {
    if (!cod || !fromTripKey || !toTripKey || fromTripKey === toTripKey) return;
    const fromSec = this._parseTripKeyStartSec(fromTripKey);
    let toSec = this._parseTripKeyStartSec(toTripKey);
    if (fromSec === null || toSec === null) return;
    if (fromSec >= 20 * 3600 && toSec < 4 * 3600) toSec += 86400;
    const dt = toSec - fromSec;
    if (dt < 20 * 60 || dt > 140 * 60) return;

    const tipoDia = getArgentinaServiceTipo(nowMs);
    const existing = this._exec(
      `SELECT last_day_key, last_coche FROM learned_shift_transitions
       WHERE codigo_linea = ? AND tipo_dia = ? AND from_trip_key = ? AND to_trip_key = ?`,
      cod,
      tipoDia,
      fromTripKey,
      toTripKey
    ).toArray();
    if (existing.length > 0 && existing[0].last_day_key === dayKey && existing[0].last_coche === coche) {
      return;
    }

    const isRelevo = Boolean(prevChofer && curChofer && prevChofer !== curChofer);
    const sameDelta = isRelevo ? 0 : 1;
    const relevoDelta = isRelevo ? 1 : 0;

    this._exec(
      `INSERT INTO learned_shift_transitions (
        codigo_linea, tipo_dia, from_trip_key, to_trip_key,
        same_shift_count, relevo_count, last_coche, last_chofer, last_day_key, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(codigo_linea, tipo_dia, from_trip_key, to_trip_key) DO UPDATE SET
        same_shift_count = learned_shift_transitions.same_shift_count + excluded.same_shift_count,
        relevo_count = learned_shift_transitions.relevo_count + excluded.relevo_count,
        last_coche = excluded.last_coche,
        last_chofer = CASE WHEN excluded.last_chofer != '' THEN excluded.last_chofer ELSE learned_shift_transitions.last_chofer END,
        last_day_key = excluded.last_day_key,
        updated_at = excluded.updated_at`,
      cod,
      tipoDia,
      fromTripKey,
      toTripKey,
      sameDelta,
      relevoDelta,
      coche,
      curChofer || prevChofer || '',
      dayKey,
      nowMs
    );
  }

  _getLearnedTransitions(lineCodes = []) {
    const codes = Array.isArray(lineCodes) ? lineCodes.map(Number).filter(Boolean) : [];
    const rows =
      codes.length > 0
        ? this._exec(
            `SELECT codigo_linea, tipo_dia, from_trip_key, to_trip_key,
                    same_shift_count, relevo_count, last_coche, last_chofer, updated_at
             FROM learned_shift_transitions
             WHERE codigo_linea IN (${codes.map(() => '?').join(',')})
             ORDER BY updated_at DESC LIMIT 400`,
            ...codes
          ).toArray()
        : this._exec(
            `SELECT codigo_linea, tipo_dia, from_trip_key, to_trip_key,
                    same_shift_count, relevo_count, last_coche, last_chofer, updated_at
             FROM learned_shift_transitions
             ORDER BY updated_at DESC LIMIT 400`
          ).toArray();
    return rows.map((r) => ({
      codigoLinea: r.codigo_linea,
      dayType: r.tipo_dia,
      fromTripKey: r.from_trip_key,
      toTripKey: r.to_trip_key,
      sameShiftCount: r.same_shift_count,
      relevoCount: r.relevo_count,
      lastCoche: r.last_coche,
      lastChofer: r.last_chofer,
      updatedAt: r.updated_at
    }));
  }

  _buildLiveHorariosPayload(dayKeys = [], codLineaFilter = 0, stopIdFilter = '') {
    const cleanDays = Array.from(new Set((dayKeys || []).map((d) => String(d || '').trim()).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))));
    const cleanLine = Number(codLineaFilter) || 0;
    const cleanStop = String(stopIdFilter || '').trim().toUpperCase();

    const availRows = this._exec(
      `SELECT DISTINCT day_key FROM (
         SELECT day_key FROM live_horarios_daily
         UNION
         SELECT day_key FROM live_horarios_windows
       ) ORDER BY day_key DESC LIMIT 14`
    ).toArray();
    const availableDays = availRows.map((r) => r.day_key);

    const targetDays = cleanDays.length > 0 ? cleanDays : availableDays;
    const days = {};
    if (targetDays.length > 0) {
      const ph = targetDays.map(() => '?').join(',');
      const itemParams = [...targetDays];
      let itemSql = `SELECT day_key, codigo_linea, stop_id, hora_paso, bandera, last_seen_at
                     FROM live_horarios_daily
                     WHERE day_key IN (${ph})`;
      if (cleanLine) {
        itemSql += ' AND codigo_linea = ?';
        itemParams.push(cleanLine);
      }
      if (cleanStop) {
        itemSql += ' AND stop_id = ?';
        itemParams.push(cleanStop);
      }
      itemSql += ' ORDER BY day_key, codigo_linea, stop_id, hora_paso';

      const winParams = [...targetDays];
      let winSql = `SELECT day_key, codigo_linea, stop_id, window_hour, items_count, scanned_at
                    FROM live_horarios_windows
                    WHERE day_key IN (${ph})`;
      if (cleanLine) {
        winSql += ' AND codigo_linea = ?';
        winParams.push(cleanLine);
      }
      if (cleanStop) {
        winSql += ' AND stop_id = ?';
        winParams.push(cleanStop);
      }

      const ensureLine = (dayKey, cod) => {
        if (!days[dayKey]) days[dayKey] = { updatedAt: 0, lineas: {} };
        const key = String(cod);
        if (!days[dayKey].lineas[key]) {
          days[dayKey].lineas[key] = { stops: {}, windowsScanned: 0, windowHours: [], lastScanAt: 0 };
        }
        return days[dayKey].lineas[key];
      };

      const itemRows = this._exec(itemSql, ...itemParams).toArray();
      for (const r of itemRows) {
        const cod = Number(r.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod)) continue;
        const lineObj = ensureLine(r.day_key, cod);
        if (!lineObj.stops[r.stop_id]) lineObj.stops[r.stop_id] = [];
        const val = r.bandera ? `${r.hora_paso}|${r.bandera}` : r.hora_paso;
        lineObj.stops[r.stop_id].push(val);
        const ts = Number(r.last_seen_at) || 0;
        if (ts > lineObj.lastScanAt) lineObj.lastScanAt = ts;
        if (ts > days[r.day_key].updatedAt) days[r.day_key].updatedAt = ts;
      }

      const winHourSets = new Map();
      const winRows = this._exec(winSql, ...winParams).toArray();
      for (const r of winRows) {
        const cod = Number(r.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod)) continue;
        const lineObj = ensureLine(r.day_key, cod);
        lineObj.windowsScanned += 1;
        const sKey = `${r.day_key}:${cod}`;
        if (!winHourSets.has(sKey)) winHourSets.set(sKey, new Set());
        winHourSets.get(sKey).add(Number(r.window_hour));
        const ts = Number(r.scanned_at) || 0;
        if (ts > lineObj.lastScanAt) lineObj.lastScanAt = ts;
        if (ts > days[r.day_key].updatedAt) days[r.day_key].updatedAt = ts;
      }
      for (const [sKey, hSet] of winHourSets.entries()) {
        const [dk, cod] = sKey.split(':');
        if (days[dk]?.lineas?.[cod]) {
          days[dk].lineas[cod].windowHours = Array.from(hSet).sort((a, b) => a - b);
        }
      }
    }

    return {
      availableDays,
      days,
      meta: {
        lastHorariosScanAt: Number(this._getMeta('last_horarios_scan_at', 0)) || 0,
        totalHorariosScans: Number(this._getMeta('total_horarios_scans', 0)) || 0,
        intervalMin: HORARIOS_LIVE_INTERVAL_MIN,
        anchorStops: HORARIOS_ANCHOR_STOPS.length
      }
    };
  }

  /**
   * Loads immutable past-day records (day_key < todayKey) from SQLite AT MOST ONCE per service day
   * into DO RAM: cuts 14-day /offline-bundle rows_read by >80% so full 14-day history stays well
   * under Cloudflare Workers Free tier daily SQLite read limits!
   */
  _getHistoricalArchive(todayKey, nowMs) {
    if (this._histBundleRam && this._histBundleRam.todayKey === todayKey) {
      return this._histBundleRam;
    }
    const minRosterTs = nowMs - ROSTER_RETENTION_MS;
    const minTripTs = nowMs - TRIP_ASSIGNMENTS_RETENTION_MS;
    const obsRows = this._exec(
      `SELECT day_key, codigo_linea, coche, driver_key, chofer_nombre, chofer_legajo, es_adaptado,
              last_bandera, last_gps, last_stop_id, last_lat, last_lng,
              last_desvio_sec, last_desvio_raw, last_trip_key, last_service_num, last_turno_idx,
              first_seen_at, last_seen_at, seen_count
       FROM fleet_daily_obs
       WHERE day_key < ? AND last_seen_at >= ?
       ORDER BY last_seen_at DESC`,
      todayKey,
      minRosterTs
    ).toArray();
    const tripRows = this._exec(
      `SELECT day_key, codigo_linea, trip_key, turno_hora, coche, chofer_nombre, chofer_legajo,
              es_adaptado, desvio_sec, desvio_raw, ultima_gps, lat, lng, stop_id, updated_at
       FROM trip_assignments
       WHERE day_key < ? AND updated_at >= ?
       ORDER BY updated_at DESC`,
      todayKey,
      minTripTs
    ).toArray();
    this._histBundleRam = { todayKey, obsRows, tripRows, loadedAt: nowMs };
    return this._histBundleRam;
  }

  /**
   * Caches full live_horarios_daily payload in DO RAM until /horarios-ingest actually inserts new
   * entries or daily prune runs (cuts live_horarios_daily SQLite reads by >95% outside scan windows).
   */
  _getCachedLiveHorariosAll(todayKey) {
    if (this._horariosAllRam && this._horariosAllRam.todayKey === todayKey) {
      return this._horariosAllRam.payload;
    }
    const payload = this._buildLiveHorariosPayload([], 0, '');
    this._horariosAllRam = { todayKey, payload };
    return payload;
  }

  _pruneOld(nowMs) {
    const todayKey = getArgentinaDayKey(nowMs);
    const rosterCutoff = nowMs - ROSTER_RETENTION_MS; // 14 days (fleet_cars, fleet_drivers, fleet_daily_obs)
    const tripCutoff = nowMs - TRIP_ASSIGNMENTS_RETENTION_MS; // 3 days (high-granularity trip_assignments)
    const liveTelCutoff = nowMs - LIVE_TELEMETRY_RETENTION_MS; // 3 days (unit_last_seen)
    const stopSnapCutoff = nowMs - STOP_SNAP_RETENTION_MS; // 2 days (stop_last_arribos)
    const horariosCutoffDayKey = shiftCalendarDayIso(todayKey, -HORARIOS_RETENTION_DAYS); // 3 days (live_horarios_daily)
    this._exec('DELETE FROM trip_assignments WHERE updated_at < ?', tripCutoff);
    this._exec('DELETE FROM fleet_daily_obs WHERE last_seen_at < ?', rosterCutoff);
    this._exec('DELETE FROM unit_last_seen WHERE updated_at < ?', liveTelCutoff);
    this._exec('DELETE FROM stop_last_arribos WHERE updated_at < ?', stopSnapCutoff);
    this._exec('DELETE FROM fleet_cars WHERE last_seen_at < ?', rosterCutoff);
    this._exec('DELETE FROM fleet_drivers WHERE last_seen_at < ?', rosterCutoff);
    this._exec('DELETE FROM fleet_capacity_daily WHERE updated_at < ?', nowMs - CAPACITY_HISTORY_RETENTION_MS);
    // Keep 3 days of history + today + future (+1/+2) live SOAP schedules; never delete today's passed times!
    this._exec('DELETE FROM live_horarios_daily WHERE day_key < ?', horariosCutoffDayKey);
    this._exec('DELETE FROM live_horarios_windows WHERE day_key < ?', horariosCutoffDayKey);
    this._invalidateReadCaches({ full: true });
  }

  async fetch(request) {
    this._ensureSchema();
    const url = new URL(request.url);
    const nowMs = Date.now();
    this._bumpStatsDay(nowMs);
    this._stats.doRequests += 1;
    const todayKey = getArgentinaDayKey(nowMs);

    if (request.method === 'GET' && url.pathname === '/do-stats') {
      return Response.json({
        ok: true,
        dayKey: todayKey,
        stats: { ...this._stats },
        caches: {
          liveRam: this._liveRam.size,
          trailsRam: this._trailsRam.size,
          stopSnapsRam: this._stopSnapsRam.size,
          readCache: this._readCache.size,
          histBundleObs: this._histBundleRam?.obsRows?.length || 0,
          horariosCached: Boolean(this._horariosAllRam),
          daysWithDataRam: this._daysWithDataRam.size
        }
      });
    }

    if (request.method === 'GET' && url.pathname === '/cron-state') {
      const cm = this._getCronMeta();
      return Response.json({
        scanCursor: Number(cm.scanCursor) || 0,
        lastCronAt: Number(cm.lastCronAt) || 0,
        lastCycleAt: Number(cm.lastCycleAt) || 0,
        lastPruneDay: String(cm.lastPruneDay || ''),
        totalSweeps: Number(cm.totalSweeps) || 0,
        stats: { ...this._stats }
      });
    }

    if (request.method === 'GET' && url.pathname === '/horarios-scan-state') {
      const calToday = getArgentinaCalendarDayIso(nowMs);
      const calTomorrow = shiftCalendarDayIso(calToday, 1);
      const rows = this._exec(
        `SELECT day_key, codigo_linea, stop_id, window_hour, scanned_at
         FROM live_horarios_windows
         WHERE day_key IN (?, ?, ?)`,
        todayKey,
        calToday,
        calTomorrow
      ).toArray();
      return Response.json({
        liveCursor: Number(this._getMeta('horarios_live_cursor', 0)) || 0,
        lastHorariosScanAt: Number(this._getMeta('last_horarios_scan_at', 0)) || 0,
        scannedWindows: rows.map((r) => [r.day_key, r.codigo_linea, r.stop_id, r.window_hour, r.scanned_at])
      });
    }

    if (request.method === 'POST' && url.pathname === '/horarios-ingest') {
      const body = await request.json().catch(() => ({}));
      const entries = Array.isArray(body.entries) ? body.entries : [];
      const windows = Array.isArray(body.windows) ? body.windows : [];
      const ts = Number(body.scannedAt) || nowMs;
      let inserted = 0;
      let windowsUpdated = 0;

      // Strictly additive non-destructive INSERT OR IGNORE: passed SOAP times are NEVER removed,
      // and already-recorded rows incur 0 rows_written on Cloudflare Durable Objects SQLite!
      for (const e of entries) {
        const dk = String(e.dayKey || '').trim();
        const cod = Number(e.codigoLinea);
        const stopId = String(e.stopId || '').trim().toUpperCase();
        const horaPaso = String(e.horaPaso || '').trim();
        const bandera = String(e.bandera || '').trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !cod || REMOVED_LINE_CODES.has(cod) || !stopId || !/^\d{2}:\d{2}:\d{2}$/.test(horaPaso)) {
          continue;
        }
        const cur = this._exec(
          `INSERT OR IGNORE INTO live_horarios_daily (
            day_key, codigo_linea, stop_id, hora_paso, bandera, first_seen_at, last_seen_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          dk,
          cod,
          stopId,
          horaPaso,
          bandera,
          ts,
          ts
        );
        if ((cur?.rowsWritten || 0) > 0) inserted++;
      }

      for (const w of windows) {
        const dk = String(w.dayKey || '').trim();
        const cod = Number(w.codigoLinea);
        const stopId = String(w.stopId || '').trim().toUpperCase();
        const wh = Number(w.windowHour);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dk) || !cod || REMOVED_LINE_CODES.has(cod) || !stopId || !Number.isInteger(wh) || wh < 0 || wh > 23) {
          continue;
        }
        const itemsCnt = Math.max(0, Number(w.itemsCount) || 0);
        const winKey = `${dk}:${cod}:${stopId}:${wh}`;
        const prevWin = this._horariosWindowCache.get(winKey);
        if (prevWin && prevWin.itemsCnt >= itemsCnt && nowMs - prevWin.ts < 4 * 3600 * 1000) {
          continue;
        }
        if (this._horariosWindowCache.size >= 4000 && !this._horariosWindowCache.has(winKey)) {
          this._horariosWindowCache.clear();
        }
        this._horariosWindowCache.set(winKey, { itemsCnt, ts: nowMs });

        const cur = this._exec(
          `INSERT INTO live_horarios_windows (
            day_key, codigo_linea, stop_id, window_hour, items_count, scanned_at
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(day_key, codigo_linea, stop_id, window_hour) DO UPDATE SET
            items_count = MAX(live_horarios_windows.items_count, excluded.items_count),
            scanned_at = excluded.scanned_at
          WHERE excluded.items_count > live_horarios_windows.items_count
             OR excluded.scanned_at - live_horarios_windows.scanned_at >= 14400000`,
          dk,
          cod,
          stopId,
          wh,
          itemsCnt,
          ts
        );
        if ((cur?.rowsWritten || 0) > 0) windowsUpdated++;
      }

      if (Number.isInteger(body.nextLiveCursor)) {
        this._setMeta('horarios_live_cursor', body.nextLiveCursor);
      }
      if (!body.passiveOnly && (inserted > 0 || windowsUpdated > 0 || nowMs - this._lastHorariosMetaTs >= 30 * 60 * 1000)) {
        this._lastHorariosMetaTs = nowMs;
        this._setMeta('last_horarios_scan_at', ts);
        const prevScans = Number(this._getMeta('total_horarios_scans', 0)) || 0;
        this._setMeta('total_horarios_scans', prevScans + 1);
      }
      if (inserted > 0 || windowsUpdated > 0) {
        this._invalidateReadCaches({ horarios: true });
      }

      return Response.json({ ok: true, inserted, windowsUpdated, scannedAt: ts });
    }

    if (request.method === 'GET' && url.pathname === '/horarios-live') {
      const rawDay = String(url.searchParams.get('dayKey') || '').trim();
      const rawDays = String(url.searchParams.get('days') || '').trim();
      const codLinea = Number(url.searchParams.get('codLinea')) || 0;
      const stopId = String(url.searchParams.get('idParada') || '').trim().toUpperCase();
      let dayKeys = [];
      if (rawDay && /^\d{4}-\d{2}-\d{2}$/.test(rawDay)) {
        dayKeys = [rawDay];
      } else if (rawDays === 'all') {
        dayKeys = [];
      } else {
        const calToday = getArgentinaCalendarDayIso(nowMs);
        const calTomorrow = shiftCalendarDayIso(calToday, 1);
        dayKeys = [todayKey, calToday, calTomorrow];
      }
      if (dayKeys.length === 0 && !codLinea && !stopId) {
        const payload = this._getCachedLiveHorariosAll(todayKey);
        return Response.json({
          dayKey: todayKey,
          calendarToday: getArgentinaCalendarDayIso(nowMs),
          ...payload
        });
      }
      const cacheKey = `horarios:${dayKeys.join(',')}:${codLinea}:${stopId}`;
      const cached = this._getCachedRead(cacheKey, 600000, nowMs);
      if (cached) return Response.json(cached);
      const payload = this._buildLiveHorariosPayload(dayKeys, codLinea, stopId);
      const resp = {
        dayKey: todayKey,
        calendarToday: getArgentinaCalendarDayIso(nowMs),
        ...payload
      };
      this._setCachedRead(cacheKey, resp, nowMs);
      return Response.json(resp);
    }

    if (request.method === 'POST' && url.pathname === '/cron-ingest') {
      const body = await request.json().catch(() => ({}));
      const units = Array.isArray(body.units) ? body.units : [];
      let count = 0;
      const touchedLines = new Set();

      if (!body.pruneOnly) {
        for (const u of units) {
          const cod = Number(u.codigoLinea);
          const coche = String(u.coche || u.identificadorCoche || '').trim();
          if (!cod || !coche || REMOVED_LINE_CODES.has(cod)) continue;
          const lat = Number.isFinite(Number(u.lat)) ? Number(u.lat) : null;
          const lng = Number.isFinite(Number(u.lng)) ? Number(u.lng) : null;
          const ultimaGps = String(u.ultimaGps || '').trim();
          this._touchLiveRam(cod, coche, u, todayKey, nowMs);
          if (this._shouldWriteUnit(cod, coche, u, todayKey, nowMs, UNIT_SQL_PASSIVE_MS, UNIT_SQL_PASSIVE_MS)) {
            const mergedTrail = this._mergeUnitTrail(cod, coche, u.gpsTrail, lat, lng, ultimaGps, nowMs);
            this._exec(
              `INSERT INTO unit_last_seen (
                codigo_linea, coche, day_key, trip_key, chofer_nombre, chofer_legajo, chofer_raw,
                es_adaptado, desvio_sec, desvio_raw, bandera, ultima_gps, lat, lng, stop_id, gps_trail, updated_at
              ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(codigo_linea, coche) DO UPDATE SET
                day_key = excluded.day_key,
                chofer_nombre = CASE WHEN excluded.chofer_nombre != '' THEN excluded.chofer_nombre ELSE unit_last_seen.chofer_nombre END,
                chofer_legajo = CASE WHEN excluded.chofer_legajo != '' THEN excluded.chofer_legajo ELSE unit_last_seen.chofer_legajo END,
                chofer_raw = CASE WHEN excluded.chofer_raw != '' THEN excluded.chofer_raw ELSE unit_last_seen.chofer_raw END,
                es_adaptado = MAX(unit_last_seen.es_adaptado, excluded.es_adaptado),
                desvio_sec = excluded.desvio_sec,
                desvio_raw = CASE WHEN excluded.desvio_raw != '' THEN excluded.desvio_raw ELSE unit_last_seen.desvio_raw END,
                bandera = CASE WHEN excluded.bandera != '' THEN excluded.bandera ELSE unit_last_seen.bandera END,
                ultima_gps = CASE WHEN excluded.ultima_gps != '' THEN excluded.ultima_gps ELSE unit_last_seen.ultima_gps END,
                lat = COALESCE(excluded.lat, unit_last_seen.lat),
                lng = COALESCE(excluded.lng, unit_last_seen.lng),
                stop_id = CASE WHEN excluded.stop_id != '' THEN excluded.stop_id ELSE unit_last_seen.stop_id END,
                gps_trail = CASE WHEN excluded.gps_trail != '' THEN excluded.gps_trail ELSE unit_last_seen.gps_trail END,
                updated_at = excluded.updated_at
              WHERE excluded.day_key != unit_last_seen.day_key
                 OR excluded.updated_at - unit_last_seen.updated_at >= 2700000
                 OR (excluded.chofer_nombre != '' AND excluded.chofer_nombre != unit_last_seen.chofer_nombre)
                 OR (excluded.chofer_legajo != '' AND excluded.chofer_legajo != unit_last_seen.chofer_legajo)`,
              cod,
              coche,
              todayKey,
              String(u.choferNombre || '').trim(),
              String(u.choferLegajo || '').trim(),
              String(u.choferRaw || '').trim(),
              u.esAdaptado ? 1 : 0,
              Number.isFinite(u.desvioSec) ? Math.round(u.desvioSec) : 0,
              String(u.desvioRaw || '').trim(),
              String(u.bandera || '').trim(),
              ultimaGps,
              lat,
              lng,
              String(u.stopId || '').trim().toUpperCase(),
              mergedTrail,
              nowMs
            );
          }
          this._upsertRosterUnit(u, nowMs, todayKey);
          touchedLines.add(cod);
          count++;
        }

        // Measure and update live simultaneous capacity across all lines on cycle completion
        if (body.cycleCompleted) {
          this._updateLiveCapacity(nowMs, todayKey, null);
        }

        const cm = this._getCronMeta();
        const patch = {
          lastCronAt: nowMs,
          lastLiveAt: nowMs,
          lastBatchUnits: count
        };
        if (Number.isInteger(body.nextCursor)) patch.scanCursor = body.nextCursor;
        if (body.cycleCompleted) {
          patch.lastCycleAt = nowMs;
          patch.totalSweeps = (Number(cm.totalSweeps) || 0) + 1;
        }
        // Only persist cron_meta to SQLite once per full 20-min cycle (intermediate 5-min ticks stay in RAM)
        this._saveCronMeta(patch, { persist: Boolean(body.cycleCompleted) });
      }

      // Guard strictly by lastPruneDay !== todayKey so 03:00/03:05/03:10 ticks prune ONCE per day!
      const cmAfter = this._getCronMeta();
      if (String(cmAfter.lastPruneDay || '') !== todayKey) {
        this._pruneOld(nowMs);
        this._saveCronMeta({ lastPruneDay: todayKey }, { persist: true });
      }

      return Response.json({
        ok: true,
        count,
        dayKey: todayKey,
        meta: this._getRosterMetaSummary()
      });
    }

    if (request.method === 'GET' && url.pathname === '/flota-resumen') {
      const cacheKey = `flota-resumen:${todayKey}`;
      const cached = this._getCachedRead(cacheKey, 120000, nowMs);
      if (cached) return Response.json(cached);

      const minTs = nowMs - ROSTER_RETENTION_MS;
      const carRows = this._exec(
        `SELECT codigo_linea,
                MAX(descripcion_linea) AS descripcion_linea,
                COUNT(*) AS coches_semana,
                SUM(CASE WHEN last_day_key = ? THEN 1 ELSE 0 END) AS coches_hoy,
                MAX(last_seen_at) AS last_seen_at
         FROM fleet_cars
         WHERE last_seen_at >= ?
         GROUP BY codigo_linea`,
        todayKey,
        minTs
      ).toArray();
      const drvRows = this._exec(
        `SELECT codigo_linea,
                MAX(descripcion_linea) AS descripcion_linea,
                COUNT(*) AS choferes_semana,
                SUM(CASE WHEN last_day_key = ? THEN 1 ELSE 0 END) AS choferes_hoy,
                MAX(last_seen_at) AS last_seen_at
         FROM fleet_drivers
         WHERE last_seen_at >= ?
         GROUP BY codigo_linea`,
        todayKey,
        minTs
      ).toArray();

      const capByLine = this._getCapacityByLine(nowMs, todayKey);
      const byLine = new Map();
      const ensureLine = (cod, desc) => {
        if (!byLine.has(cod)) {
          const cap = capByLine.get(cod) || null;
          byLine.set(cod, {
            codigoLinea: cod,
            descripcionLinea: resolvePublicLineName(cod, desc) || LINE_NAMES_BY_CODE[cod] || `L${cod}`,
            cochesHoy: 0,
            cochesSemana: 0,
            choferesHoy: 0,
            choferesSemana: 0,
            activeNow: cap?.activeNow || 0,
            peakSimultaneousToday: cap?.peakSimultaneousToday || 0,
            replacementSwapsToday: cap?.replacementSwapsToday || 0,
            learnedTypicalToday: cap?.learnedTypicalToday || 0,
            lastSeenAt: 0
          });
        }
        return byLine.get(cod);
      };

      for (const r of carRows) {
        const entry = ensureLine(Number(r.codigo_linea), r.descripcion_linea);
        entry.cochesHoy = Number(r.coches_hoy) || 0;
        entry.cochesSemana = Number(r.coches_semana) || 0;
        entry.lastSeenAt = Math.max(entry.lastSeenAt, Number(r.last_seen_at) || 0);
      }
      for (const r of drvRows) {
        const entry = ensureLine(Number(r.codigo_linea), r.descripcion_linea);
        entry.choferesHoy = Number(r.choferes_hoy) || 0;
        entry.choferesSemana = Number(r.choferes_semana) || 0;
        entry.lastSeenAt = Math.max(entry.lastSeenAt, Number(r.last_seen_at) || 0);
      }

      const lineas = Array.from(byLine.values()).sort((a, b) =>
        a.descripcionLinea.localeCompare(b.descripcionLinea, 'es', { numeric: true })
      );

      const resp = {
        dayKey: todayKey,
        retentionDays: ROSTER_RETENTION_DAYS,
        meta: this._getRosterMetaSummary(),
        lineas
      };
      this._setCachedRead(cacheKey, resp, nowMs);
      return Response.json(resp);
    }

    if (request.method === 'GET' && url.pathname === '/flota') {
      const codLinea = Number(url.searchParams.get('codLinea'));
      if (!codLinea) return Response.json({ error: 'Falta codLinea' }, { status: 400 });
      const rawDayParam = String(url.searchParams.get('dayKey') || '').trim();
      const selectedDayKey = /^\d{4}-\d{2}-\d{2}$/.test(rawDayParam) ? rawDayParam : todayKey;
      const cacheKey = `flota:${codLinea}:${selectedDayKey}:${todayKey}`;
      // Immutable historical days (< todayKey) cache for 1 hour in DO RAM with 0 SQLite reads!
      const cachedResp = this._getCachedRead(cacheKey, selectedDayKey === todayKey ? 25000 : 3600000, nowMs);
      if (cachedResp) {
        // Overlay fresh RAM telemetry onto today's cached roster with 0 SQLite reads
        const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
        const coches = cachedResp.coches.map((c) => {
          const ram = this._liveRam.get(`${codLinea}:${c.coche}`);
          if (!ram || ram.dayKey !== todayKey || (ram.obsMs || 0) < (c.lastSeenAt || 0)) return c;
          return {
            ...c,
            vistoHoy: true,
            enLineaAhora: (ram.obsMs || ram.updatedAt || 0) >= activeCutoff,
            lastBandera: ram.bandera || c.lastBandera,
            lastGps: ram.ultimaGps || c.lastGps,
            lastStopId: ram.stopId || c.lastStopId,
            lastLat: ram.lat ?? c.lastLat,
            lastLng: ram.lng ?? c.lastLng,
            lastDesvioSec: ram.desvioRaw ? ram.desvioSec : c.lastDesvioSec,
            lastDesvioRaw: ram.desvioRaw || c.lastDesvioRaw,
            lastTripKey: ram.tripKey || c.lastTripKey,
            lastServiceNum: ram.serviceNum > 0 ? ram.serviceNum : c.lastServiceNum,
            lastTurnoIdx: ram.serviceNum > 0 ? ram.turnoIdx : c.lastTurnoIdx,
            dirBandera: ram.dirBandera || c.dirBandera,
            lastSeenAt: Math.max(c.lastSeenAt || 0, ram.obsMs || 0)
          };
        });
        return Response.json({ ...cachedResp, meta: this._getRosterMetaSummary(), coches });
      }

      const minTs = nowMs - ROSTER_RETENTION_MS;
      const unitMinTs = nowMs - LIVE_TELEMETRY_RETENTION_MS;
      const tripMinDayKey = shiftCalendarDayIso(todayKey, -TRIP_ASSIGNMENTS_RETENTION_DAYS);

      const carRows = this._exec(
        `SELECT codigo_linea, coche, descripcion_linea, es_adaptado,
                last_chofer_nombre, last_chofer_legajo, last_chofer_raw,
                last_bandera, last_gps, last_stop_id,
                last_lat, last_lng, last_desvio_sec, last_desvio_raw,
                last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end,
                last_lap_num, last_shift_laps,
                first_seen_at, last_seen_at, last_day_key, seen_count
         FROM fleet_cars
         WHERE codigo_linea = ? AND last_seen_at >= ?
         ORDER BY last_seen_at DESC`,
        codLinea,
        minTs
      ).toArray();

      const drvRows = this._exec(
        `SELECT codigo_linea, driver_key, descripcion_linea, chofer_nombre, chofer_legajo, chofer_raw,
                last_coche, last_es_adaptado, last_bandera, last_gps, last_stop_id,
                last_lat, last_lng, last_desvio_sec, last_desvio_raw,
                last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end,
                last_lap_num, last_shift_laps,
                first_seen_at, last_seen_at, last_day_key, seen_count
         FROM fleet_drivers
         WHERE codigo_linea = ? AND last_seen_at >= ?
         ORDER BY last_seen_at DESC`,
        codLinea,
        minTs
      ).toArray();

      // Join fresh unit_last_seen coordinates/tripKey/desvio so legacy rows without last_lat still map cleanly
      const unitRows = this._exec(
        `SELECT coche, day_key, trip_key, chofer_nombre, chofer_legajo, desvio_sec, desvio_raw, lat, lng, gps_trail, dir_bandera, updated_at
         FROM unit_last_seen
         WHERE codigo_linea = ? AND updated_at >= ?`,
        codLinea,
        unitMinTs
      ).toArray();
      const unitByCoche = new Map();
      for (const u of unitRows) unitByCoche.set(u.coche, u);

      const todayTripRows =
        selectedDayKey === todayKey
          ? this._exec(
              `SELECT trip_key, turno_hora, coche, chofer_nombre, chofer_legajo, es_adaptado,
                      desvio_sec, desvio_raw, ultima_gps, lat, lng, stop_id, updated_at
               FROM trip_assignments
               WHERE day_key = ? AND codigo_linea = ?
               ORDER BY updated_at DESC`,
              todayKey,
              codLinea
            ).toArray()
          : [];

      const dayTripRows =
        selectedDayKey === todayKey
          ? todayTripRows
          : selectedDayKey >= tripMinDayKey
            ? this._exec(
                `SELECT trip_key, turno_hora, coche, chofer_nombre, chofer_legajo, es_adaptado,
                        desvio_sec, desvio_raw, ultima_gps, lat, lng, stop_id, updated_at
                 FROM trip_assignments
                 WHERE day_key = ? AND codigo_linea = ?
                 ORDER BY updated_at DESC`,
                selectedDayKey,
                codLinea
              ).toArray()
            : [];

      const dayObsRows = this._exec(
        `SELECT day_key, coche, driver_key, chofer_nombre, chofer_legajo, es_adaptado,
                last_bandera, last_gps, last_stop_id, last_lat, last_lng,
                last_desvio_sec, last_desvio_raw, last_trip_key, last_service_num, last_turno_idx,
                first_seen_at, last_seen_at, seen_count
         FROM fleet_daily_obs
         WHERE day_key = ? AND codigo_linea = ?
         ORDER BY last_seen_at DESC`,
        selectedDayKey,
        codLinea
      ).toArray();

      // Cached PK-indexed 14-day presence lookup (runs at most ONCE per day per line in DO RAM!)
      const daysRamKey = `${todayKey}:${codLinea}`;
      let daysSet = this._daysWithDataRam.get(daysRamKey);
      if (!daysSet) {
        daysSet = new Set([todayKey]);
        for (const r of carRows) {
          if (r.last_day_key) daysSet.add(r.last_day_key);
        }
        for (const r of drvRows) {
          if (r.last_day_key) daysSet.add(r.last_day_key);
        }
        for (let dOff = 1; dOff <= ROSTER_RETENTION_DAYS; dOff++) {
          const candDay = shiftCalendarDayIso(todayKey, -dOff);
          if (daysSet.has(candDay)) continue;
          if (dOff <= TRIP_ASSIGNMENTS_RETENTION_DAYS) {
            const hasTrip = this._exec(
              'SELECT 1 AS ok FROM trip_assignments WHERE day_key = ? AND codigo_linea = ? LIMIT 1',
              candDay,
              codLinea
            ).toArray();
            if (hasTrip.length > 0) {
              daysSet.add(candDay);
              continue;
            }
          }
          const hasObs = this._exec(
            'SELECT 1 AS ok FROM fleet_daily_obs WHERE day_key = ? AND codigo_linea = ? LIMIT 1',
            candDay,
            codLinea
          ).toArray();
          if (hasObs.length > 0) daysSet.add(candDay);
        }
        if (this._daysWithDataRam.size >= 120) this._daysWithDataRam.clear();
        this._daysWithDataRam.set(daysRamKey, daysSet);
      } else {
        for (const r of carRows) if (r.last_day_key) daysSet.add(r.last_day_key);
        for (const r of drvRows) if (r.last_day_key) daysSet.add(r.last_day_key);
      }
      const daysWithData = Array.from(daysSet).sort().reverse();

      const sameDriverLoose = (legA, nameA, legB, nameB) => {
        const lA = String(legA || '').trim().toUpperCase();
        const lB = String(legB || '').trim().toUpperCase();
        if (lA && lB) return lA === lB;
        const nA = String(nameA || '').trim().replace(/\.+$/, '').toUpperCase();
        const nB = String(nameB || '').trim().replace(/\.+$/, '').toUpperCase();
        return !nA || !nB || nA === nB;
      };

      const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
      const coches = carRows
        .map((r) => {
          const u = unitByCoche.get(r.coche) || null;
          const ram = this._liveRam.get(`${codLinea}:${r.coche}`) || null;
          const ramFresh = Boolean(ram && ram.dayKey === todayKey && (ram.obsMs || 0) >= (r.last_seen_at || 0));
          const uFreshForCar = Boolean(
            u &&
              u.day_key === r.last_day_key &&
              Math.abs((u.updated_at || 0) - (r.last_seen_at || 0)) <= 40 * 60 * 1000 &&
              sameDriverLoose(u.chofer_legajo, u.chofer_nombre, r.last_chofer_legajo, r.last_chofer_nombre)
          );
          const lat = (ramFresh ? ram.lat : null) ?? r.last_lat ?? (uFreshForCar ? u?.lat : null) ?? null;
          const lng = (ramFresh ? ram.lng : null) ?? r.last_lng ?? (uFreshForCar ? u?.lng : null) ?? null;
          const tripKey = (ramFresh && ram.tripKey) || r.last_trip_key || (uFreshForCar ? u.trip_key : '') || '';
          const desvioRaw = (ramFresh && ram.desvioRaw) || r.last_desvio_raw || (uFreshForCar ? u?.desvio_raw : '') || '';
          const desvioSec =
            ramFresh && ram.desvioRaw
              ? ram.desvioSec
              : r.last_desvio_raw
                ? r.last_desvio_sec
                : uFreshForCar
                  ? u?.desvio_sec || 0
                  : 0;
          const effLastSeen = Math.max(Number(r.last_seen_at) || 0, ramFresh ? Number(ram.obsMs) || 0 : 0);
          const effDayKey = ramFresh ? todayKey : r.last_day_key;
          return {
            coche: r.coche,
            esAdaptado: Boolean(r.es_adaptado || ram?.esAdaptado),
            vistoHoy: effDayKey === todayKey,
            enLineaAhora: effDayKey === todayKey && effLastSeen >= activeCutoff,
            lastChoferNombre: resolveDriverDisplayName(
              (ramFresh && ram.choferLegajo) || r.last_chofer_legajo,
              (ramFresh && ram.choferNombre) || r.last_chofer_nombre
            ),
            lastChoferLegajo: (ramFresh && ram.choferLegajo) || r.last_chofer_legajo || '',
            lastBandera: (ramFresh && ram.bandera) || r.last_bandera || '',
            lastGps: (ramFresh && ram.ultimaGps) || r.last_gps || '',
            lastStopId: (ramFresh && ram.stopId) || r.last_stop_id || '',
            lastLat: Number.isFinite(Number(lat)) ? Number(lat) : null,
            lastLng: Number.isFinite(Number(lng)) ? Number(lng) : null,
            lastDesvioSec: Number(desvioSec) || 0,
            lastDesvioRaw: desvioRaw,
            lastTripKey: tripKey,
            lastServiceNum: (ramFresh && ram.serviceNum > 0 ? ram.serviceNum : Number(r.last_service_num)) || 0,
            lastTurnoIdx: (ramFresh && ram.serviceNum > 0 ? ram.turnoIdx : Number(r.last_turno_idx)) || 0,
            lastTurnoStart: r.last_turno_start || '',
            lastTurnoEnd: r.last_turno_end || '',
            lastLapNum: Number(r.last_lap_num) || 0,
            lastShiftLaps: Number(r.last_shift_laps) || 0,
            dirBandera: (ramFresh && ram.dirBandera) || u?.dir_bandera || '',
            firstSeenAt: r.first_seen_at,
            lastSeenAt: effLastSeen,
            lastDayKey: effDayKey,
            seenCount: r.seen_count || 1
          };
        })
        .sort((a, b) => {
          if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
          if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
          if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
          return compareCocheIds(a.coche, b.coche);
        });

      const choferes = drvRows
        .map((r) => {
          const u = r.last_coche ? unitByCoche.get(r.last_coche) : null;
          const ram = r.last_coche ? this._liveRam.get(`${codLinea}:${r.last_coche}`) : null;
          const ramSameDrv = Boolean(
            ram &&
              ram.dayKey === todayKey &&
              (ram.obsMs || 0) >= (r.last_seen_at || 0) &&
              sameDriverLoose(ram.choferLegajo, ram.choferNombre, r.chofer_legajo, r.chofer_nombre)
          );
          const isSameCarFresh = Boolean(
            u &&
              u.day_key === r.last_day_key &&
              Math.abs((u.updated_at || 0) - (r.last_seen_at || 0)) <= 40 * 60 * 1000 &&
              sameDriverLoose(u.chofer_legajo, u.chofer_nombre, r.chofer_legajo, r.chofer_nombre)
          );
          const lat = (ramSameDrv ? ram.lat : null) ?? r.last_lat ?? (isSameCarFresh ? u?.lat : null) ?? null;
          const lng = (ramSameDrv ? ram.lng : null) ?? r.last_lng ?? (isSameCarFresh ? u?.lng : null) ?? null;
          const tripKey = (ramSameDrv && ram.tripKey) || r.last_trip_key || (isSameCarFresh ? u?.trip_key : '') || '';
          const desvioRaw = (ramSameDrv && ram.desvioRaw) || r.last_desvio_raw || (isSameCarFresh ? u?.desvio_raw : '') || '';
          const desvioSec =
            ramSameDrv && ram.desvioRaw
              ? ram.desvioSec
              : r.last_desvio_raw
                ? r.last_desvio_sec
                : isSameCarFresh
                  ? u?.desvio_sec || 0
                  : 0;
          const effLastSeen = Math.max(Number(r.last_seen_at) || 0, ramSameDrv ? Number(ram.obsMs) || 0 : 0);
          const effDayKey = ramSameDrv ? todayKey : r.last_day_key;
          return {
            driverKey: r.driver_key,
            choferNombre: resolveDriverDisplayName(r.chofer_legajo, r.chofer_nombre),
            choferLegajo: r.chofer_legajo || '',
            lastCoche: r.last_coche || '',
            lastEsAdaptado: Boolean(r.last_es_adaptado),
            vistoHoy: effDayKey === todayKey,
            enLineaAhora: effDayKey === todayKey && effLastSeen >= activeCutoff,
            lastBandera: (ramSameDrv && ram.bandera) || r.last_bandera || '',
            lastGps: (ramSameDrv && ram.ultimaGps) || r.last_gps || '',
            lastStopId: (ramSameDrv && ram.stopId) || r.last_stop_id || '',
            lastLat: Number.isFinite(Number(lat)) ? Number(lat) : null,
            lastLng: Number.isFinite(Number(lng)) ? Number(lng) : null,
            lastDesvioSec: Number(desvioSec) || 0,
            lastDesvioRaw: desvioRaw,
            lastTripKey: tripKey,
            lastServiceNum: (ramSameDrv && ram.serviceNum > 0 ? ram.serviceNum : Number(r.last_service_num)) || 0,
            lastTurnoIdx: (ramSameDrv && ram.serviceNum > 0 ? ram.turnoIdx : Number(r.last_turno_idx)) || 0,
            lastTurnoStart: r.last_turno_start || '',
            lastTurnoEnd: r.last_turno_end || '',
            lastLapNum: Number(r.last_lap_num) || 0,
            lastShiftLaps: Number(r.last_shift_laps) || 0,
            firstSeenAt: r.first_seen_at,
            lastSeenAt: effLastSeen,
            lastDayKey: effDayKey,
            seenCount: r.seen_count || 1
          };
        })
        .sort((a, b) => {
          if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
          if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
          if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
          return a.choferNombre.localeCompare(b.choferNombre, 'es');
        });

      const mapTripRow = (t) => ({
        tripKey: t.trip_key,
        turnoHora: t.turno_hora,
        coche: t.coche,
        choferNombre: resolveDriverDisplayName(t.chofer_legajo, t.chofer_nombre),
        choferLegajo: t.chofer_legajo || '',
        esAdaptado: Boolean(t.es_adaptado),
        desvioSec: t.desvio_sec || 0,
        desvioRaw: t.desvio_raw || '',
        ultimaGps: t.ultima_gps || '',
        lat: t.lat,
        lng: t.lng,
        stopId: t.stop_id || '',
        updatedAt: t.updated_at
      });
      const todayTrips = todayTripRows.map(mapTripRow);
      const dayTrips = selectedDayKey === todayKey ? todayTrips : dayTripRows.map(mapTripRow);
      const dayObs = dayObsRows.map((o) => ({
        dayKey: o.day_key,
        coche: o.coche,
        driverKey: o.driver_key,
        choferNombre: resolveDriverDisplayName(o.chofer_legajo, o.chofer_nombre),
        choferLegajo: o.chofer_legajo || '',
        esAdaptado: Boolean(o.es_adaptado),
        lastBandera: o.last_bandera || '',
        lastGps: o.last_gps || '',
        lastStopId: o.last_stop_id || '',
        lastLat: Number.isFinite(Number(o.last_lat)) ? Number(o.last_lat) : null,
        lastLng: Number.isFinite(Number(o.last_lng)) ? Number(o.last_lng) : null,
        lastDesvioSec: Number(o.last_desvio_sec) || 0,
        lastDesvioRaw: o.last_desvio_raw || '',
        lastTripKey: o.last_trip_key || '',
        lastServiceNum: Number(o.last_service_num) || 0,
        lastTurnoIdx: Number(o.last_turno_idx) || 0,
        firstSeenAt: o.first_seen_at,
        lastSeenAt: o.last_seen_at,
        seenCount: o.seen_count || 1
      }));

      const descripcionLinea = resolvePublicLineName(
        codLinea,
        carRows[0]?.descripcion_linea || drvRows[0]?.descripcion_linea
      );
      const capacity = this._getCapacityByLine(nowMs, todayKey, codLinea).get(codLinea) || null;

      const resp = {
        codigoLinea: codLinea,
        descripcionLinea,
        dayKey: todayKey,
        selectedDayKey,
        isHistoricalDay: selectedDayKey !== todayKey,
        retentionDays: ROSTER_RETENTION_DAYS,
        daysWithData,
        meta: this._getRosterMetaSummary(),
        capacity,
        learnedTransitions: [],
        todayTrips,
        dayTrips,
        dayObs,
        coches,
        choferes
      };
      this._setCachedRead(cacheKey, resp, nowMs);
      return Response.json(resp);
    }

    if (request.method === 'GET' && url.pathname === '/flota-activa') {
      const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
      const baseKey = `flota-activa-base:${todayKey}`;
      let baseUnitsArr = this._getCachedRead(baseKey, 60000, nowMs);
      if (!baseUnitsArr) {
        const carRows = this._exec(
          `SELECT codigo_linea, coche, descripcion_linea, es_adaptado,
                  last_chofer_nombre, last_chofer_legajo,
                  last_bandera, last_gps, last_stop_id,
                  last_lat, last_lng, last_desvio_sec, last_desvio_raw,
                  last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end,
                  last_lap_num, last_shift_laps,
                  last_seen_at, last_day_key
           FROM fleet_cars
           WHERE last_day_key = ? AND last_seen_at >= ?
           ORDER BY codigo_linea ASC, last_seen_at DESC`,
          todayKey,
          activeCutoff
        ).toArray();

        const unitRows = this._exec(
          `SELECT codigo_linea, coche, day_key, trip_key, lat, lng, desvio_sec, desvio_raw, bandera, dir_bandera, ultima_gps, gps_trail, updated_at
           FROM unit_last_seen
           WHERE updated_at >= ?`,
          activeCutoff
        ).toArray();
        const unitMap = new Map();
        for (const u of unitRows) unitMap.set(`${u.codigo_linea}:${u.coche}`, u);

        baseUnitsArr = [];
        for (const r of carRows) {
          if (REMOVED_LINE_CODES.has(Number(r.codigo_linea))) continue;
          const key = `${r.codigo_linea}:${r.coche}`;
          const u = unitMap.get(key) || null;
          const rGpsMs = parseGpsStampMs(r.last_gps) || 0;
          const uGpsMs = parseGpsStampMs(u?.ultima_gps) || 0;
          const useUnitGps = Boolean(u && uGpsMs > rGpsMs && Number.isFinite(Number(u.lat)) && Number.isFinite(Number(u.lng)) && (Number(u.lat) !== 0 || Number(u.lng) !== 0));
          const lat = Number(useUnitGps ? u.lat : (r.last_lat ?? u?.lat));
          const lng = Number(useUnitGps ? u.lng : (r.last_lng ?? u?.lng));
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
          baseUnitsArr.push({
            codigoLinea: Number(r.codigo_linea),
            descripcionLinea: resolvePublicLineName(r.codigo_linea, r.descripcion_linea),
            coche: r.coche,
            choferNombre: resolveDriverDisplayName(r.last_chofer_legajo, r.last_chofer_nombre),
            choferLegajo: r.last_chofer_legajo || '',
            esAdaptado: Boolean(r.es_adaptado),
            bandera: (useUnitGps ? u?.bandera : r.last_bandera) || r.last_bandera || u?.bandera || '',
            dirBandera: u?.dir_bandera || '',
            lat,
            lng,
            desvioSec: Number(useUnitGps ? u?.desvio_sec : (r.last_desvio_raw ? r.last_desvio_sec : u?.desvio_sec)) || 0,
            desvioRaw: (useUnitGps ? u?.desvio_raw : r.last_desvio_raw) || r.last_desvio_raw || u?.desvio_raw || '',
            ultimaGps: (useUnitGps ? u?.ultima_gps : r.last_gps) || r.last_gps || u?.ultima_gps || '',
            gpsTrail: u?.gps_trail ? this._parseGpsTrail(u.gps_trail) : [],
            lastStopId: r.last_stop_id || '',
            lastTripKey: r.last_trip_key || (u?.day_key === todayKey ? u.trip_key : '') || '',
            lastServiceNum: Number(r.last_service_num) || 0,
            lastTurnoIdx: Number(r.last_turno_idx) || 0,
            lastTurnoStart: r.last_turno_start || '',
            lastTurnoEnd: r.last_turno_end || '',
            lastLapNum: Number(r.last_lap_num) || 0,
            lastShiftLaps: Number(r.last_shift_laps) || 0,
            lastSeenAt: Math.max(Number(r.last_seen_at) || 0, Number(u?.updated_at) || 0),
            enLineaAhora: true
          });
        }
        this._setCachedRead(baseKey, baseUnitsArr, nowMs);
      }

      // Always overlay fresh DO RAM telemetry & rolling trails (0 SQL reads!)
      const byKey = new Map();
      for (const item of baseUnitsArr) {
        byKey.set(`${item.codigoLinea}:${item.coche}`, item);
      }
      for (const [k, ram] of this._liveRam.entries()) {
        if (REMOVED_LINE_CODES.has(ram.codigoLinea)) continue;
        if (ram.dayKey !== todayKey || (ram.obsMs || ram.updatedAt || 0) < activeCutoff) continue;
        const prev = byKey.get(k);
        const lat = Number(ram.lat ?? prev?.lat);
        const lng = Number(ram.lng ?? prev?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
        const ramTrail = this._trailsRam.get(k);
        const useRamPos = !prev || (ram.obsMs || 0) >= (prev.lastSeenAt || 0);
        byKey.set(k, {
          codigoLinea: ram.codigoLinea,
          descripcionLinea: prev?.descripcionLinea || resolvePublicLineName(ram.codigoLinea, ''),
          coche: ram.coche,
          choferNombre: resolveDriverDisplayName(
            ram.choferLegajo || prev?.choferLegajo || '',
            ram.choferNombre || prev?.choferNombre || ''
          ),
          choferLegajo: ram.choferLegajo || prev?.choferLegajo || '',
          esAdaptado: Boolean(ram.esAdaptado || prev?.esAdaptado),
          bandera: (useRamPos && ram.bandera) || prev?.bandera || ram.bandera || '',
          dirBandera: ram.dirBandera || prev?.dirBandera || '',
          lat: useRamPos ? lat : prev.lat,
          lng: useRamPos ? lng : prev.lng,
          desvioSec: useRamPos && ram.desvioRaw ? ram.desvioSec : prev?.desvioSec || ram.desvioSec || 0,
          desvioRaw: (useRamPos && ram.desvioRaw) || prev?.desvioRaw || ram.desvioRaw || '',
          ultimaGps: (useRamPos && ram.ultimaGps) || prev?.ultimaGps || ram.ultimaGps || '',
          gpsTrail: ramTrail && ramTrail.length > 0 ? ramTrail : prev?.gpsTrail || [],
          lastStopId: (useRamPos && ram.stopId) || prev?.lastStopId || ram.stopId || '',
          lastTripKey: ram.tripKey || prev?.lastTripKey || '',
          lastServiceNum: ram.serviceNum > 0 ? ram.serviceNum : prev?.lastServiceNum || 0,
          lastTurnoIdx: ram.serviceNum > 0 ? ram.turnoIdx : prev?.lastTurnoIdx || 0,
          lastTurnoStart: prev?.lastTurnoStart || '',
          lastTurnoEnd: prev?.lastTurnoEnd || '',
          lastLapNum: prev?.lastLapNum || 0,
          lastShiftLaps: prev?.lastShiftLaps || 0,
          lastSeenAt: Math.max(Number(prev?.lastSeenAt) || 0, Number(ram.obsMs) || 0),
          enLineaAhora: true
        });
      }

      return Response.json({
        dayKey: todayKey,
        activeWindowMin: Math.round(SIMULTANEOUS_ACTIVE_WINDOW_MS / 60000),
        meta: this._getRosterMetaSummary(),
        units: Array.from(byKey.values())
      });
    }

    if (request.method === 'GET' && url.pathname === '/offline-bundle') {
      const cacheKey = `offline-bundle:${todayKey}`;
      const cached = this._getCachedRead(cacheKey, 300000, nowMs);
      if (cached) return Response.json(cached);

      const minTs = nowMs - ROSTER_RETENTION_MS;
      const unitMinTs = nowMs - LIVE_TELEMETRY_RETENTION_MS;
      const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
      const metaSummary = this._getRosterMetaSummary();

      const carRows = this._exec(
        `SELECT codigo_linea, coche, descripcion_linea, es_adaptado,
                last_chofer_nombre, last_chofer_legajo, last_chofer_raw,
                last_bandera, last_gps, last_stop_id,
                last_lat, last_lng, last_desvio_sec, last_desvio_raw,
                last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end,
                last_lap_num, last_shift_laps,
                first_seen_at, last_seen_at, last_day_key, seen_count
         FROM fleet_cars
         WHERE last_seen_at >= ?
         ORDER BY last_seen_at DESC`,
        minTs
      ).toArray();

      const drvRows = this._exec(
        `SELECT codigo_linea, driver_key, descripcion_linea, chofer_nombre, chofer_legajo, chofer_raw,
                last_coche, last_es_adaptado, last_bandera, last_gps, last_stop_id,
                last_lat, last_lng, last_desvio_sec, last_desvio_raw,
                last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end,
                last_lap_num, last_shift_laps,
                first_seen_at, last_seen_at, last_day_key, seen_count
         FROM fleet_drivers
         WHERE last_seen_at >= ?
         ORDER BY last_seen_at DESC`,
        minTs
      ).toArray();

      const unitRows = this._exec(
        `SELECT codigo_linea, coche, day_key, trip_key, chofer_nombre, chofer_legajo, desvio_sec, desvio_raw,
                bandera, dir_bandera, ultima_gps, lat, lng, gps_trail, updated_at
         FROM unit_last_seen
         WHERE updated_at >= ?`,
        unitMinTs
      ).toArray();

      // PK-indexed TODAY-ONLY queries + immutable past-day RAM archive (loaded ONCE per service day!)
      const histArchive = this._getHistoricalArchive(todayKey, nowMs);

      const todayTripRows = this._exec(
        `SELECT day_key, codigo_linea, trip_key, turno_hora, coche, chofer_nombre, chofer_legajo,
                es_adaptado, desvio_sec, desvio_raw, ultima_gps, lat, lng, stop_id, updated_at
         FROM trip_assignments
         WHERE day_key = ?
         ORDER BY updated_at DESC`,
        todayKey
      ).toArray();
      const tripRows = [...todayTripRows, ...(histArchive.tripRows || [])];

      const todayObsRows = this._exec(
        `SELECT day_key, codigo_linea, coche, driver_key, chofer_nombre, chofer_legajo, es_adaptado,
                last_bandera, last_gps, last_stop_id, last_lat, last_lng,
                last_desvio_sec, last_desvio_raw, last_trip_key, last_service_num, last_turno_idx,
                first_seen_at, last_seen_at, seen_count
         FROM fleet_daily_obs
         WHERE day_key = ?
         ORDER BY last_seen_at DESC`,
        todayKey
      ).toArray();
      const obsRows = [...todayObsRows, ...(histArchive.obsRows || [])];

      const capByLine = this._getCapacityByLine(nowMs, todayKey);
      const unitMap = new Map();
      for (const u of unitRows) {
        if (REMOVED_LINE_CODES.has(Number(u.codigo_linea))) continue;
        unitMap.set(`${u.codigo_linea}:${u.coche}`, u);
      }

      const sameDriverLoose = (legA, nameA, legB, nameB) => {
        const lA = String(legA || '').trim().toUpperCase();
        const lB = String(legB || '').trim().toUpperCase();
        if (lA && lB) return lA === lB;
        const nA = String(nameA || '').trim().replace(/\.+$/, '').toUpperCase();
        const nB = String(nameB || '').trim().replace(/\.+$/, '').toUpperCase();
        return !nA || !nB || nA === nB;
      };

      const linesMap = new Map();
      const ensureLineBucket = (cod, desc) => {
        if (!linesMap.has(cod)) {
          linesMap.set(cod, {
            codigoLinea: cod,
            descripcionLinea: resolvePublicLineName(cod, desc),
            capacity: capByLine.get(cod) || null,
            daysSet: new Set([todayKey]),
            coches: [],
            choferes: [],
            dayTripsByDay: {},
            dayObsByDay: {},
            lastSeenAt: 0
          });
        }
        return linesMap.get(cod);
      };

      const activeUnits = [];
      for (const r of carRows) {
        const cod = Number(r.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod)) continue;
        const bucket = ensureLineBucket(cod, r.descripcion_linea);
        if (r.last_day_key) bucket.daysSet.add(r.last_day_key);
        bucket.lastSeenAt = Math.max(bucket.lastSeenAt, Number(r.last_seen_at) || 0);

        const u = unitMap.get(`${cod}:${r.coche}`) || null;
        const uFreshForCar = Boolean(
          u &&
            u.day_key === r.last_day_key &&
            Math.abs((u.updated_at || 0) - (r.last_seen_at || 0)) <= 40 * 60 * 1000 &&
            sameDriverLoose(u.chofer_legajo, u.chofer_nombre, r.last_chofer_legajo, r.last_chofer_nombre)
        );
        const lat = r.last_lat ?? (uFreshForCar ? u?.lat : null) ?? null;
        const lng = r.last_lng ?? (uFreshForCar ? u?.lng : null) ?? null;
        const tripKey = r.last_trip_key || (uFreshForCar ? u.trip_key : '') || '';
        const desvioSec = r.last_desvio_raw ? r.last_desvio_sec : uFreshForCar ? u?.desvio_sec || 0 : 0;
        const desvioRaw = r.last_desvio_raw || (uFreshForCar ? u?.desvio_raw : '') || '';
        const enLineaAhora = r.last_day_key === todayKey && Number(r.last_seen_at) >= activeCutoff;

        bucket.coches.push({
          coche: r.coche,
          esAdaptado: Boolean(r.es_adaptado),
          vistoHoy: r.last_day_key === todayKey,
          enLineaAhora,
          lastChoferNombre: resolveDriverDisplayName(r.last_chofer_legajo, r.last_chofer_nombre),
          lastChoferLegajo: r.last_chofer_legajo || '',
          lastBandera: r.last_bandera || '',
          lastGps: r.last_gps || '',
          lastStopId: r.last_stop_id || '',
          lastLat: Number.isFinite(Number(lat)) ? Number(lat) : null,
          lastLng: Number.isFinite(Number(lng)) ? Number(lng) : null,
          lastDesvioSec: Number(desvioSec) || 0,
          lastDesvioRaw: desvioRaw,
          lastTripKey: tripKey,
          lastServiceNum: Number(r.last_service_num) || 0,
          lastTurnoIdx: Number(r.last_turno_idx) || 0,
          lastTurnoStart: r.last_turno_start || '',
          lastTurnoEnd: r.last_turno_end || '',
          lastLapNum: Number(r.last_lap_num) || 0,
          lastShiftLaps: Number(r.last_shift_laps) || 0,
          dirBandera: u?.dir_bandera || '',
          firstSeenAt: r.first_seen_at,
          lastSeenAt: r.last_seen_at,
          lastDayKey: r.last_day_key,
          seenCount: r.seen_count || 1
        });

        if (enLineaAhora) {
          const rGpsMs = parseGpsStampMs(r.last_gps) || 0;
          const uGpsMs = parseGpsStampMs(u?.ultima_gps) || 0;
          const useUnitGps = Boolean(
            u &&
              uGpsMs > rGpsMs &&
              Number.isFinite(Number(u.lat)) &&
              Number.isFinite(Number(u.lng)) &&
              (Number(u.lat) !== 0 || Number(u.lng) !== 0)
          );
          const aLat = Number(useUnitGps ? u.lat : (r.last_lat ?? u?.lat));
          const aLng = Number(useUnitGps ? u.lng : (r.last_lng ?? u?.lng));
          if (Number.isFinite(aLat) && Number.isFinite(aLng) && (aLat !== 0 || aLng !== 0)) {
            activeUnits.push({
              codigoLinea: cod,
              descripcionLinea: bucket.descripcionLinea,
              coche: r.coche,
              choferNombre: resolveDriverDisplayName(r.last_chofer_legajo, r.last_chofer_nombre),
              choferLegajo: r.last_chofer_legajo || '',
              esAdaptado: Boolean(r.es_adaptado),
              bandera: (useUnitGps ? u?.bandera : r.last_bandera) || r.last_bandera || u?.bandera || '',
              dirBandera: u?.dir_bandera || '',
              lat: aLat,
              lng: aLng,
              desvioSec: Number(useUnitGps ? u?.desvio_sec : (r.last_desvio_raw ? r.last_desvio_sec : u?.desvio_sec)) || 0,
              desvioRaw: (useUnitGps ? u?.desvio_raw : r.last_desvio_raw) || r.last_desvio_raw || u?.desvio_raw || '',
              ultimaGps: (useUnitGps ? u?.ultima_gps : r.last_gps) || r.last_gps || u?.ultima_gps || '',
              gpsTrail: u?.gps_trail ? this._parseGpsTrail(u.gps_trail) : [],
              lastStopId: r.last_stop_id || '',
              lastTripKey: r.last_trip_key || (u?.day_key === todayKey ? u.trip_key : '') || '',
              lastServiceNum: Number(r.last_service_num) || 0,
              lastTurnoIdx: Number(r.last_turno_idx) || 0,
              lastTurnoStart: r.last_turno_start || '',
              lastTurnoEnd: r.last_turno_end || '',
              lastLapNum: Number(r.last_lap_num) || 0,
              lastShiftLaps: Number(r.last_shift_laps) || 0,
              lastSeenAt: Math.max(Number(r.last_seen_at) || 0, Number(u?.updated_at) || 0),
              enLineaAhora: true
            });
          }
        }
      }

      for (const r of drvRows) {
        const cod = Number(r.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod)) continue;
        const bucket = ensureLineBucket(cod, r.descripcion_linea);
        if (r.last_day_key) bucket.daysSet.add(r.last_day_key);
        bucket.lastSeenAt = Math.max(bucket.lastSeenAt, Number(r.last_seen_at) || 0);

        const u = r.last_coche ? unitMap.get(`${cod}:${r.last_coche}`) : null;
        const isSameCarFresh = Boolean(
          u &&
            u.day_key === r.last_day_key &&
            Math.abs((u.updated_at || 0) - (r.last_seen_at || 0)) <= 40 * 60 * 1000 &&
            sameDriverLoose(u.chofer_legajo, u.chofer_nombre, r.chofer_legajo, r.chofer_nombre)
        );
        const lat = r.last_lat ?? (isSameCarFresh ? u?.lat : null) ?? null;
        const lng = r.last_lng ?? (isSameCarFresh ? u?.lng : null) ?? null;
        const tripKey = r.last_trip_key || (isSameCarFresh ? u?.trip_key : '') || '';
        const desvioSec = r.last_desvio_raw ? r.last_desvio_sec : isSameCarFresh ? u?.desvio_sec || 0 : 0;
        const desvioRaw = r.last_desvio_raw || (isSameCarFresh ? u?.desvio_raw : '') || '';

        bucket.choferes.push({
          driverKey: r.driver_key,
          choferNombre: resolveDriverDisplayName(r.chofer_legajo, r.chofer_nombre),
          choferLegajo: r.chofer_legajo || '',
          lastCoche: r.last_coche || '',
          lastEsAdaptado: Boolean(r.last_es_adaptado),
          vistoHoy: r.last_day_key === todayKey,
          enLineaAhora: r.last_day_key === todayKey && Number(r.last_seen_at) >= activeCutoff,
          lastBandera: r.last_bandera || '',
          lastGps: r.last_gps || '',
          lastStopId: r.last_stop_id || '',
          lastLat: Number.isFinite(Number(lat)) ? Number(lat) : null,
          lastLng: Number.isFinite(Number(lng)) ? Number(lng) : null,
          lastDesvioSec: Number(desvioSec) || 0,
          lastDesvioRaw: desvioRaw,
          lastTripKey: tripKey,
          lastServiceNum: Number(r.last_service_num) || 0,
          lastTurnoIdx: Number(r.last_turno_idx) || 0,
          lastTurnoStart: r.last_turno_start || '',
          lastTurnoEnd: r.last_turno_end || '',
          lastLapNum: Number(r.last_lap_num) || 0,
          lastShiftLaps: Number(r.last_shift_laps) || 0,
          firstSeenAt: r.first_seen_at,
          lastSeenAt: r.last_seen_at,
          lastDayKey: r.last_day_key,
          seenCount: r.seen_count || 1
        });
      }

      for (const t of tripRows) {
        const cod = Number(t.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod) || !t.day_key) continue;
        const bucket = ensureLineBucket(cod, '');
        bucket.daysSet.add(t.day_key);
        if (!bucket.dayTripsByDay[t.day_key]) bucket.dayTripsByDay[t.day_key] = [];
        bucket.dayTripsByDay[t.day_key].push({
          tripKey: t.trip_key,
          turnoHora: t.turno_hora,
          coche: t.coche,
          choferNombre: resolveDriverDisplayName(t.chofer_legajo, t.chofer_nombre),
          choferLegajo: t.chofer_legajo || '',
          esAdaptado: Boolean(t.es_adaptado),
          desvioSec: t.desvio_sec || 0,
          desvioRaw: t.desvio_raw || '',
          ultimaGps: t.ultima_gps || '',
          lat: t.lat,
          lng: t.lng,
          stopId: t.stop_id || '',
          updatedAt: t.updated_at
        });
      }

      for (const o of obsRows) {
        const cod = Number(o.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod) || !o.day_key) continue;
        const bucket = ensureLineBucket(cod, '');
        bucket.daysSet.add(o.day_key);
        if (!bucket.dayObsByDay[o.day_key]) bucket.dayObsByDay[o.day_key] = [];
        bucket.dayObsByDay[o.day_key].push({
          dayKey: o.day_key,
          coche: o.coche,
          driverKey: o.driver_key,
          choferNombre: resolveDriverDisplayName(o.chofer_legajo, o.chofer_nombre),
          choferLegajo: o.chofer_legajo || '',
          esAdaptado: Boolean(o.es_adaptado),
          lastBandera: o.last_bandera || '',
          lastGps: o.last_gps || '',
          lastStopId: o.last_stop_id || '',
          lastLat: Number.isFinite(Number(o.last_lat)) ? Number(o.last_lat) : null,
          lastLng: Number.isFinite(Number(o.last_lng)) ? Number(o.last_lng) : null,
          lastDesvioSec: Number(o.last_desvio_sec) || 0,
          lastDesvioRaw: o.last_desvio_raw || '',
          lastTripKey: o.last_trip_key || '',
          lastServiceNum: Number(o.last_service_num) || 0,
          lastTurnoIdx: Number(o.last_turno_idx) || 0,
          firstSeenAt: o.first_seen_at,
          lastSeenAt: o.last_seen_at,
          seenCount: o.seen_count || 1
        });
      }

      const resumenLineas = [];
      const lines = {};
      for (const bucket of linesMap.values()) {
        bucket.coches.sort((a, b) => {
          if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
          if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
          if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
          return compareCocheIds(a.coche, b.coche);
        });
        bucket.choferes.sort((a, b) => {
          if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
          if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
          if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
          return a.choferNombre.localeCompare(b.choferNombre, 'es');
        });
        const cap = bucket.capacity;
        resumenLineas.push({
          codigoLinea: bucket.codigoLinea,
          descripcionLinea: bucket.descripcionLinea,
          cochesHoy: bucket.coches.filter((c) => c.vistoHoy).length,
          cochesSemana: bucket.coches.length,
          choferesHoy: bucket.choferes.filter((d) => d.vistoHoy).length,
          choferesSemana: bucket.choferes.length,
          activeNow: cap?.activeNow || 0,
          peakSimultaneousToday: cap?.peakSimultaneousToday || 0,
          replacementSwapsToday: cap?.replacementSwapsToday || 0,
          learnedTypicalToday: cap?.learnedTypicalToday || 0,
          lastSeenAt: bucket.lastSeenAt
        });
        lines[String(bucket.codigoLinea)] = {
          codigoLinea: bucket.codigoLinea,
          descripcionLinea: bucket.descripcionLinea,
          capacity: cap,
          daysWithData: Array.from(bucket.daysSet).sort().reverse(),
          coches: bucket.coches,
          choferes: bucket.choferes,
          dayTripsByDay: bucket.dayTripsByDay,
          dayObsByDay: bucket.dayObsByDay
        };
      }

      resumenLineas.sort((a, b) =>
        a.descripcionLinea.localeCompare(b.descripcionLinea, 'es', { numeric: true })
      );

      const liveHorarios = this._getCachedLiveHorariosAll(todayKey);

      const resp = {
        dayKey: todayKey,
        retentionDays: ROSTER_RETENTION_DAYS,
        tripRetentionDays: TRIP_ASSIGNMENTS_RETENTION_DAYS,
        activeWindowMin: Math.round(SIMULTANEOUS_ACTIVE_WINDOW_MS / 60000),
        meta: metaSummary,
        resumen: {
          dayKey: todayKey,
          retentionDays: ROSTER_RETENTION_DAYS,
          meta: metaSummary,
          lineas: resumenLineas
        },
        activeUnits,
        lines,
        liveHorarios
      };
      this._setCachedRead(cacheKey, resp, nowMs);
      return Response.json(resp);
    }

    if (request.method === 'POST' && url.pathname === '/live-city-ingest') {
      const body = await request.json().catch(() => ({}));
      const units = Array.isArray(body.units) ? body.units : [];
      let count = 0;
      let unitsWritten = 0;
      for (const u of units) {
        const cod = Number(u.codigoLinea);
        const coche = String(u.coche || u.identificadorCoche || '').trim();
        if (!cod || !coche || REMOVED_LINE_CODES.has(cod)) continue;
        const lat = Number.isFinite(Number(u.lat)) ? Number(u.lat) : null;
        const lng = Number.isFinite(Number(u.lng)) ? Number(u.lng) : null;
        const ultimaGps = String(u.ultimaGps || '').trim();
        this._touchLiveRam(cod, coche, u, todayKey, nowMs);
        if (this._shouldWriteUnit(cod, coche, u, todayKey, nowMs, UNIT_SQL_PASSIVE_MS, UNIT_SQL_PASSIVE_MS)) {
          const mergedTrail = this._mergeUnitTrail(cod, coche, u.gpsTrail, lat, lng, ultimaGps, nowMs);
          this._exec(
            `INSERT INTO unit_last_seen (
              codigo_linea, coche, day_key, trip_key, chofer_nombre, chofer_legajo, chofer_raw,
              es_adaptado, desvio_sec, desvio_raw, bandera, ultima_gps, lat, lng, stop_id, gps_trail, updated_at
            ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(codigo_linea, coche) DO UPDATE SET
              day_key = excluded.day_key,
              chofer_nombre = CASE WHEN excluded.chofer_nombre != '' THEN excluded.chofer_nombre ELSE unit_last_seen.chofer_nombre END,
              chofer_legajo = CASE WHEN excluded.chofer_legajo != '' THEN excluded.chofer_legajo ELSE unit_last_seen.chofer_legajo END,
              chofer_raw = CASE WHEN excluded.chofer_raw != '' THEN excluded.chofer_raw ELSE unit_last_seen.chofer_raw END,
              es_adaptado = MAX(unit_last_seen.es_adaptado, excluded.es_adaptado),
              desvio_sec = excluded.desvio_sec,
              desvio_raw = CASE WHEN excluded.desvio_raw != '' THEN excluded.desvio_raw ELSE unit_last_seen.desvio_raw END,
              bandera = CASE WHEN excluded.bandera != '' THEN excluded.bandera ELSE unit_last_seen.bandera END,
              ultima_gps = CASE WHEN excluded.ultima_gps != '' THEN excluded.ultima_gps ELSE unit_last_seen.ultima_gps END,
              lat = COALESCE(excluded.lat, unit_last_seen.lat),
              lng = COALESCE(excluded.lng, unit_last_seen.lng),
              stop_id = CASE WHEN excluded.stop_id != '' THEN excluded.stop_id ELSE unit_last_seen.stop_id END,
              gps_trail = CASE WHEN excluded.gps_trail != '' THEN excluded.gps_trail ELSE unit_last_seen.gps_trail END,
              updated_at = excluded.updated_at
            WHERE unit_last_seen.day_key != excluded.day_key
               OR (excluded.chofer_nombre != '' AND unit_last_seen.chofer_nombre != excluded.chofer_nombre)
               OR (excluded.chofer_legajo != '' AND unit_last_seen.chofer_legajo != excluded.chofer_legajo)
               OR (excluded.updated_at - unit_last_seen.updated_at) >= 2700000`,
            cod,
            coche,
            todayKey,
            String(u.choferNombre || '').trim(),
            String(u.choferLegajo || '').trim(),
            String(u.choferRaw || '').trim(),
            u.esAdaptado ? 1 : 0,
            Number.isFinite(u.desvioSec) ? Math.round(u.desvioSec) : 0,
            String(u.desvioRaw || '').trim(),
            String(u.bandera || '').trim(),
            ultimaGps,
            lat,
            lng,
            String(u.stopId || '').trim().toUpperCase(),
            mergedTrail,
            nowMs
          );
          unitsWritten++;
        } else if (this._trailsRam.has(`${cod}:${coche}`)) {
          // Keep in-RAM rolling trail fresh without touching SQLite
          this._mergeUnitTrail(cod, coche, u.gpsTrail, lat, lng, ultimaGps, nowMs);
        }
        this._upsertRosterUnit(u, nowMs);
        count++;
      }
      // Track lastLiveAt in RAM only (0 SQLite writes — capacity & cron_meta persist on scheduled 20-min cycles)
      this._lastLiveMetaTs = nowMs;
      this._saveCronMeta({ lastLiveAt: nowMs }, { persist: false });
      return Response.json({ ok: true, count, unitsWritten, lastLiveAt: nowMs });
    }

    if (request.method === 'GET' && url.pathname === '/flota-buscar') {
      const rawQ = String(url.searchParams.get('q') || '').trim();
      const normQ = normalizeDriverNameKey(rawQ);
      if (normQ.length < 2) {
        return Response.json({ dayKey: todayKey, results: [] });
      }
      const cacheKey = `buscar:${todayKey}:${normQ}`;
      const cached = this._getCachedRead(cacheKey, 60000, nowMs);
      if (cached) return Response.json(cached);

      const minTs = nowMs - ROSTER_RETENTION_MS;
      const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;

      const carRows = this._exec(
        `SELECT codigo_linea, coche, descripcion_linea, es_adaptado,
                last_chofer_nombre, last_chofer_legajo,
                last_bandera, last_gps, last_stop_id,
                last_lat, last_lng, last_desvio_sec, last_desvio_raw,
                last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end,
                last_lap_num, last_shift_laps,
                last_seen_at, last_day_key
         FROM fleet_cars
         WHERE last_seen_at >= ?
         ORDER BY last_seen_at DESC`,
        minTs
      ).toArray();

      const drvRows = this._exec(
        `SELECT codigo_linea, driver_key, descripcion_linea, chofer_nombre, chofer_legajo,
                last_coche, last_es_adaptado, last_bandera, last_gps, last_stop_id,
                last_lat, last_lng, last_desvio_sec, last_desvio_raw,
                last_trip_key, last_service_num, last_turno_idx, last_turno_start, last_turno_end,
                last_lap_num, last_shift_laps,
                last_seen_at, last_day_key
         FROM fleet_drivers
         WHERE last_seen_at >= ?
         ORDER BY last_seen_at DESC`,
        minTs
      ).toArray();

      const unitRows = this._exec(
        'SELECT codigo_linea, coche, day_key, trip_key, lat, lng, desvio_sec, desvio_raw FROM unit_last_seen WHERE updated_at >= ?',
        minTs
      ).toArray();
      const unitMap = new Map();
      for (const u of unitRows) unitMap.set(`${u.codigo_linea}:${u.coche}`, u);

      const matches = [];
      for (const r of carRows) {
        const cod = Number(r.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod)) continue;
        const pubName = resolvePublicLineName(cod, r.descripcion_linea) || LINE_NAMES_BY_CODE[cod] || `L${cod}`;
        const hay = normalizeDriverNameKey(`${r.coche} ${pubName}`);
        if (!hay.includes(normQ) && !String(r.coche || '').toUpperCase().includes(rawQ.toUpperCase())) continue;
        const u = unitMap.get(`${r.codigo_linea}:${r.coche}`) || null;
        const ram = this._liveRam.get(`${cod}:${r.coche}`) || null;
        const ramFresh = Boolean(ram && ram.dayKey === todayKey && (ram.obsMs || 0) >= (r.last_seen_at || 0));
        const lat = (ramFresh ? ram.lat : null) ?? r.last_lat ?? u?.lat ?? null;
        const lng = (ramFresh ? ram.lng : null) ?? r.last_lng ?? u?.lng ?? null;
        const effLastSeen = Math.max(Number(r.last_seen_at) || 0, ramFresh ? Number(ram.obsMs) || 0 : 0);
        const effDayKey = ramFresh ? todayKey : r.last_day_key;
        const enLineaAhora = effDayKey === todayKey && effLastSeen >= activeCutoff;
        matches.push({
          type: 'coche',
          codigoLinea: cod,
          descripcionLinea: pubName,
          coche: r.coche,
          choferNombre: resolveDriverDisplayName(
            (ramFresh && ram.choferLegajo) || r.last_chofer_legajo,
            (ramFresh && ram.choferNombre) || r.last_chofer_nombre
          ),
          choferLegajo: (ramFresh && ram.choferLegajo) || r.last_chofer_legajo || '',
          esAdaptado: Boolean(r.es_adaptado || ram?.esAdaptado),
          vistoHoy: effDayKey === todayKey,
          enLineaAhora,
          lastBandera: (ramFresh && ram.bandera) || r.last_bandera || '',
          lastGps: (ramFresh && ram.ultimaGps) || r.last_gps || '',
          lastStopId: (ramFresh && ram.stopId) || r.last_stop_id || '',
          lastLat: Number.isFinite(Number(lat)) ? Number(lat) : null,
          lastLng: Number.isFinite(Number(lng)) ? Number(lng) : null,
          lastDesvioSec: Number((ramFresh && ram.desvioRaw ? ram.desvioSec : r.last_desvio_raw ? r.last_desvio_sec : u?.desvio_sec)) || 0,
          lastDesvioRaw: (ramFresh && ram.desvioRaw) || r.last_desvio_raw || u?.desvio_raw || '',
          lastTripKey: (ramFresh && ram.tripKey) || r.last_trip_key || (u?.day_key === r.last_day_key ? u.trip_key : '') || '',
          lastServiceNum: (ramFresh && ram.serviceNum > 0 ? ram.serviceNum : Number(r.last_service_num)) || 0,
          lastTurnoIdx: (ramFresh && ram.serviceNum > 0 ? ram.turnoIdx : Number(r.last_turno_idx)) || 0,
          lastTurnoStart: r.last_turno_start || '',
          lastTurnoEnd: r.last_turno_end || '',
          lastLapNum: Number(r.last_lap_num) || 0,
          lastShiftLaps: Number(r.last_shift_laps) || 0,
          lastSeenAt: effLastSeen,
          lastDayKey: effDayKey
        });
      }

      for (const r of drvRows) {
        const cod = Number(r.codigo_linea);
        if (!cod || REMOVED_LINE_CODES.has(cod)) continue;
        const pubName = resolvePublicLineName(cod, r.descripcion_linea) || LINE_NAMES_BY_CODE[cod] || `L${cod}`;
        const displayChoferNombre = resolveDriverDisplayName(r.chofer_legajo, r.chofer_nombre);
        const hay = normalizeDriverNameKey(`${displayChoferNombre} ${r.chofer_legajo || ''}`);
        if (!hay.includes(normQ)) continue;
        const u = r.last_coche ? unitMap.get(`${r.codigo_linea}:${r.last_coche}`) : null;
        const ram = r.last_coche ? this._liveRam.get(`${cod}:${r.last_coche}`) : null;
        const ramSame = Boolean(
          ram &&
            ram.dayKey === todayKey &&
            (ram.obsMs || 0) >= (r.last_seen_at || 0) &&
            ((r.chofer_legajo && ram.choferLegajo && String(ram.choferLegajo).toUpperCase() === String(r.chofer_legajo).toUpperCase()) ||
              (!r.chofer_legajo && normalizeDriverNameKey(ram.choferNombre) === normalizeDriverNameKey(r.chofer_nombre)))
        );
        const lat = (ramSame ? ram.lat : null) ?? r.last_lat ?? u?.lat ?? null;
        const lng = (ramSame ? ram.lng : null) ?? r.last_lng ?? u?.lng ?? null;
        const effLastSeen = Math.max(Number(r.last_seen_at) || 0, ramSame ? Number(ram.obsMs) || 0 : 0);
        const effDayKey = ramSame ? todayKey : r.last_day_key;
        const enLineaAhora = effDayKey === todayKey && effLastSeen >= activeCutoff;
        matches.push({
          type: 'chofer',
          driverKey: r.driver_key,
          codigoLinea: cod,
          descripcionLinea: pubName,
          coche: r.last_coche || '',
          choferNombre: displayChoferNombre,
          choferLegajo: r.chofer_legajo || '',
          esAdaptado: Boolean(r.last_es_adaptado),
          vistoHoy: effDayKey === todayKey,
          enLineaAhora,
          lastBandera: (ramSame && ram.bandera) || r.last_bandera || '',
          lastGps: (ramSame && ram.ultimaGps) || r.last_gps || '',
          lastStopId: (ramSame && ram.stopId) || r.last_stop_id || '',
          lastLat: Number.isFinite(Number(lat)) ? Number(lat) : null,
          lastLng: Number.isFinite(Number(lng)) ? Number(lng) : null,
          lastDesvioSec: Number((ramSame && ram.desvioRaw ? ram.desvioSec : r.last_desvio_raw ? r.last_desvio_sec : u?.desvio_sec)) || 0,
          lastDesvioRaw: (ramSame && ram.desvioRaw) || r.last_desvio_raw || u?.desvio_raw || '',
          lastTripKey: (ramSame && ram.tripKey) || r.last_trip_key || (u?.day_key === r.last_day_key ? u.trip_key : '') || '',
          lastServiceNum: (ramSame && ram.serviceNum > 0 ? ram.serviceNum : Number(r.last_service_num)) || 0,
          lastTurnoIdx: (ramSame && ram.serviceNum > 0 ? ram.turnoIdx : Number(r.last_turno_idx)) || 0,
          lastTurnoStart: r.last_turno_start || '',
          lastTurnoEnd: r.last_turno_end || '',
          lastLapNum: Number(r.last_lap_num) || 0,
          lastShiftLaps: Number(r.last_shift_laps) || 0,
          lastSeenAt: effLastSeen,
          lastDayKey: effDayKey
        });
      }

      matches.sort((a, b) => {
        if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
        if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
        return (b.lastSeenAt || 0) - (a.lastSeenAt || 0);
      });

      const resp = {
        dayKey: todayKey,
        results: matches.slice(0, 12)
      };
      this._setCachedRead(cacheKey, resp, nowMs);
      return Response.json(resp);
    }

    if (request.method === 'POST' && url.pathname === '/record-units') {
      const body = await request.json().catch(() => ({}));
      const units = Array.isArray(body.units) ? body.units : [];
      let count = 0;
      for (const u of units) {
        const cod = Number(u.codigoLinea);
        const coche = String(u.coche || '').trim();
        if (!cod || !coche || REMOVED_LINE_CODES.has(cod)) continue;
        const lat = Number.isFinite(u.lat) ? u.lat : null;
        const lng = Number.isFinite(u.lng) ? u.lng : null;
        const ultimaGps = String(u.ultimaGps || '').trim();
        this._touchLiveRam(cod, coche, u, todayKey, nowMs);
        if (this._shouldWriteUnit(cod, coche, u, todayKey, nowMs, UNIT_SQL_PASSIVE_MS, UNIT_SQL_PASSIVE_MS)) {
          const mergedTrail = this._mergeUnitTrail(cod, coche, u.gpsTrail, lat, lng, ultimaGps, nowMs);
          this._exec(
            `INSERT INTO unit_last_seen (
              codigo_linea, coche, day_key, trip_key, chofer_nombre, chofer_legajo, chofer_raw,
              es_adaptado, desvio_sec, desvio_raw, bandera, ultima_gps, lat, lng, stop_id, gps_trail, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(codigo_linea, coche) DO UPDATE SET
              day_key = excluded.day_key,
              trip_key = CASE WHEN excluded.trip_key != '' THEN excluded.trip_key ELSE unit_last_seen.trip_key END,
              chofer_nombre = CASE WHEN excluded.chofer_nombre != '' THEN excluded.chofer_nombre ELSE unit_last_seen.chofer_nombre END,
              chofer_legajo = CASE WHEN excluded.chofer_legajo != '' THEN excluded.chofer_legajo ELSE unit_last_seen.chofer_legajo END,
              chofer_raw = CASE WHEN excluded.chofer_raw != '' THEN excluded.chofer_raw ELSE unit_last_seen.chofer_raw END,
              es_adaptado = excluded.es_adaptado,
              desvio_sec = excluded.desvio_sec,
              desvio_raw = CASE WHEN excluded.desvio_raw != '' THEN excluded.desvio_raw ELSE unit_last_seen.desvio_raw END,
              bandera = CASE WHEN excluded.bandera != '' THEN excluded.bandera ELSE unit_last_seen.bandera END,
              ultima_gps = CASE WHEN excluded.ultima_gps != '' THEN excluded.ultima_gps ELSE unit_last_seen.ultima_gps END,
              lat = COALESCE(excluded.lat, unit_last_seen.lat),
              lng = COALESCE(excluded.lng, unit_last_seen.lng),
              stop_id = CASE WHEN excluded.stop_id != '' THEN excluded.stop_id ELSE unit_last_seen.stop_id END,
              gps_trail = CASE WHEN excluded.gps_trail != '' THEN excluded.gps_trail ELSE unit_last_seen.gps_trail END,
              updated_at = excluded.updated_at
            WHERE unit_last_seen.day_key != excluded.day_key
               OR (excluded.trip_key != '' AND unit_last_seen.trip_key != excluded.trip_key)
               OR (excluded.chofer_nombre != '' AND unit_last_seen.chofer_nombre != excluded.chofer_nombre)
               OR (excluded.chofer_legajo != '' AND unit_last_seen.chofer_legajo != excluded.chofer_legajo)
               OR (excluded.updated_at - unit_last_seen.updated_at) >= 2700000`,
            cod,
            coche,
            todayKey,
            String(u.tripKey || '').trim(),
            String(u.choferNombre || '').trim(),
            String(u.choferLegajo || '').trim(),
            String(u.choferRaw || '').trim(),
            u.esAdaptado ? 1 : 0,
            Number.isFinite(u.desvioSec) ? Math.round(u.desvioSec) : 0,
            String(u.desvioRaw || '').trim(),
            String(u.bandera || '').trim(),
            ultimaGps,
            lat,
            lng,
            String(u.stopId || '').trim().toUpperCase(),
            mergedTrail,
            nowMs
          );
        } else if (this._trailsRam.has(`${cod}:${coche}`)) {
          this._mergeUnitTrail(cod, coche, u.gpsTrail, lat, lng, ultimaGps, nowMs);
        }
        this._upsertRosterUnit(u, nowMs, todayKey);
        count++;
      }
      if (body.stopSnapshot && body.stopSnapshot.idParada) {
        const sid = String(body.stopSnapshot.idParada).trim().toUpperCase();
        // Always update DO RAM snapshot immediately (0 SQLite writes); checkpoint SQLite every 45 min
        if (this._stopSnapsRam.size >= 500 && !this._stopSnapsRam.has(sid)) {
          this._stopSnapsRam.clear();
        }
        this._stopSnapsRam.set(sid, { payload: body.stopSnapshot, updatedAt: nowMs });
        const prevSnapTs = this._stopSnapWriteCache.get(sid) || 0;
        if (nowMs - prevSnapTs >= STOP_SNAP_SQL_PASSIVE_MS) {
          if (this._stopSnapWriteCache.size >= 1000 && !this._stopSnapWriteCache.has(sid)) {
            this._stopSnapWriteCache.clear();
          }
          this._stopSnapWriteCache.set(sid, nowMs);
          this._exec(
            `INSERT INTO stop_last_arribos (stop_id, payload_json, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(stop_id) DO UPDATE SET
               payload_json = excluded.payload_json,
               updated_at = excluded.updated_at
             WHERE (excluded.updated_at - stop_last_arribos.updated_at) >= 2700000`,
            sid,
            JSON.stringify(body.stopSnapshot),
            nowMs
          );
        }
      }
      return Response.json({ ok: true, count });
    }

    if (request.method === 'POST' && url.pathname === '/record-trips') {
      const body = await request.json().catch(() => ({}));
      const entries = Array.isArray(body.entries) ? body.entries : [];
      const dayKey = String(body.dayKey || todayKey).slice(0, 10);
      let count = 0;
      let tripsChanged = false;

      for (const e of entries) {
        const cod = Number(e.codigoLinea ?? body.codigoLinea);
        const tripKey = String(e.tripKey || '').trim();
        const coche = String(e.coche || '').trim();
        if (!cod || !tripKey || !coche || REMOVED_LINE_CODES.has(cod)) continue;

        const lat = Number.isFinite(Number(e.lat)) ? Number(e.lat) : null;
        const lng = Number.isFinite(Number(e.lng)) ? Number(e.lng) : null;
        const desvioSec = Number.isFinite(Number(e.desvioSec)) ? Math.round(Number(e.desvioSec)) : 0;
        const ultimaGps = String(e.ultimaGps || '').trim();
        const dirBandera = String(e.dirBandera || '').trim();
        const supersededTripKey = String(e.supersededTripKey || '').trim();
        const inNom = String(e.choferNombre || '').trim();
        const inLeg = String(e.choferLegajo || '').trim();
        const inTurno = String(e.turnoHora || '').trim();

        // Self-correction cleanup: if global matching moved this car off an earlier misassigned service,
        // remove the stale trip_assignments row if it still points to this same car!
        if (supersededTripKey && supersededTripKey !== tripKey) {
          this._tripWriteCache.delete(`${dayKey}:${cod}:${supersededTripKey}`);
          this._exec(
            'DELETE FROM trip_assignments WHERE day_key = ? AND codigo_linea = ? AND trip_key = ? AND coche = ?',
            dayKey,
            cod,
            supersededTripKey,
            coche
          );
          tripsChanged = true;
        }

        // Exact-once trip persistence with sticky non-empty fields (12h RAM dedup, 0 periodic SQLite rewrites):
        // IMMEDIATELY writes every new trip or any car/driver/legajo/turno correction, never rewrites unchanged trips!
        const tripCacheKey = `${dayKey}:${cod}:${tripKey}`;
        const prevTrip = this._tripWriteCache.get(tripCacheKey);
        let writeTrip = true;
        if (prevTrip) {
          const cocheChanged = coche !== prevTrip.coche;
          const nomChanged = Boolean(inNom && inNom !== prevTrip.nom);
          const legChanged = Boolean(inLeg && inLeg !== prevTrip.leg);
          const turnoChanged = Boolean(inTurno && inTurno !== prevTrip.turno);
          if (!cocheChanged && !nomChanged && !legChanged && !turnoChanged && nowMs - prevTrip.ts < 12 * 3600 * 1000) {
            writeTrip = false;
          }
        }
        if (writeTrip) {
          if (this._tripWriteCache.size >= 2500 && !this._tripWriteCache.has(tripCacheKey)) {
            this._tripWriteCache.clear();
          }
          this._tripWriteCache.set(tripCacheKey, {
            coche,
            nom: inNom || prevTrip?.nom || '',
            leg: inLeg || prevTrip?.leg || '',
            turno: inTurno || prevTrip?.turno || '',
            ts: nowMs
          });
          this._exec(
            `INSERT INTO trip_assignments (
              day_key, codigo_linea, trip_key, turno_hora, coche, chofer_nombre, chofer_legajo,
              chofer_raw, es_adaptado, desvio_sec, desvio_raw, ultima_gps, lat, lng, stop_id, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(day_key, codigo_linea, trip_key) DO UPDATE SET
              turno_hora = CASE WHEN excluded.turno_hora != '' THEN excluded.turno_hora ELSE trip_assignments.turno_hora END,
              coche = excluded.coche,
              chofer_nombre = CASE WHEN excluded.chofer_nombre != '' THEN excluded.chofer_nombre ELSE trip_assignments.chofer_nombre END,
              chofer_legajo = CASE WHEN excluded.chofer_legajo != '' THEN excluded.chofer_legajo ELSE trip_assignments.chofer_legajo END,
              chofer_raw = CASE WHEN excluded.chofer_raw != '' THEN excluded.chofer_raw ELSE trip_assignments.chofer_raw END,
              es_adaptado = excluded.es_adaptado,
              desvio_sec = excluded.desvio_sec,
              desvio_raw = CASE WHEN excluded.desvio_raw != '' THEN excluded.desvio_raw ELSE trip_assignments.desvio_raw END,
              ultima_gps = CASE WHEN excluded.ultima_gps != '' THEN excluded.ultima_gps ELSE trip_assignments.ultima_gps END,
              lat = COALESCE(excluded.lat, trip_assignments.lat),
              lng = COALESCE(excluded.lng, trip_assignments.lng),
              stop_id = CASE WHEN excluded.stop_id != '' THEN excluded.stop_id ELSE trip_assignments.stop_id END,
              updated_at = excluded.updated_at
            WHERE trip_assignments.coche != excluded.coche
               OR (excluded.chofer_nombre != '' AND trip_assignments.chofer_nombre != excluded.chofer_nombre)
               OR (excluded.chofer_legajo != '' AND trip_assignments.chofer_legajo != excluded.chofer_legajo)
               OR (excluded.turno_hora != '' AND trip_assignments.turno_hora != excluded.turno_hora)`,
            dayKey,
            cod,
            tripKey,
            inTurno,
            coche,
            inNom,
            inLeg,
            String(e.choferRaw || '').trim(),
            e.esAdaptado ? 1 : 0,
            desvioSec,
            String(e.desvioRaw || '').trim(),
            ultimaGps,
            lat,
            lng,
            String(e.stopId || '').trim().toUpperCase(),
            nowMs
          );
          tripsChanged = true;
        }

        this._touchLiveRam(cod, coche, { ...e, tripKey, dirBandera }, dayKey, nowMs);
        if (this._shouldWriteUnit(cod, coche, { ...e, tripKey, dirBandera }, dayKey, nowMs, UNIT_SQL_PASSIVE_MS, UNIT_SQL_PASSIVE_MS)) {
          const mergedTrail = this._mergeUnitTrail(cod, coche, e.gpsTrail, lat, lng, ultimaGps, nowMs);
          this._exec(
            `INSERT INTO unit_last_seen (
              codigo_linea, coche, day_key, trip_key, chofer_nombre, chofer_legajo, chofer_raw,
              es_adaptado, desvio_sec, desvio_raw, bandera, ultima_gps, lat, lng, stop_id, gps_trail, dir_bandera, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(codigo_linea, coche) DO UPDATE SET
              day_key = excluded.day_key,
              trip_key = excluded.trip_key,
              chofer_nombre = CASE WHEN excluded.chofer_nombre != '' THEN excluded.chofer_nombre ELSE unit_last_seen.chofer_nombre END,
              chofer_legajo = CASE WHEN excluded.chofer_legajo != '' THEN excluded.chofer_legajo ELSE unit_last_seen.chofer_legajo END,
              chofer_raw = CASE WHEN excluded.chofer_raw != '' THEN excluded.chofer_raw ELSE unit_last_seen.chofer_raw END,
              es_adaptado = excluded.es_adaptado,
              desvio_sec = excluded.desvio_sec,
              desvio_raw = CASE WHEN excluded.desvio_raw != '' THEN excluded.desvio_raw ELSE unit_last_seen.desvio_raw END,
              bandera = CASE WHEN excluded.bandera != '' THEN excluded.bandera ELSE unit_last_seen.bandera END,
              ultima_gps = CASE WHEN excluded.ultima_gps != '' THEN excluded.ultima_gps ELSE unit_last_seen.ultima_gps END,
              lat = COALESCE(excluded.lat, unit_last_seen.lat),
              lng = COALESCE(excluded.lng, unit_last_seen.lng),
              stop_id = CASE WHEN excluded.stop_id != '' THEN excluded.stop_id ELSE unit_last_seen.stop_id END,
              gps_trail = CASE WHEN excluded.gps_trail != '' THEN excluded.gps_trail ELSE unit_last_seen.gps_trail END,
              dir_bandera = CASE WHEN excluded.dir_bandera != '' THEN excluded.dir_bandera ELSE unit_last_seen.dir_bandera END,
              updated_at = excluded.updated_at
            WHERE unit_last_seen.day_key != excluded.day_key
               OR unit_last_seen.trip_key != excluded.trip_key
               OR (excluded.chofer_nombre != '' AND unit_last_seen.chofer_nombre != excluded.chofer_nombre)
               OR (excluded.chofer_legajo != '' AND unit_last_seen.chofer_legajo != excluded.chofer_legajo)
               OR (excluded.dir_bandera != '' AND unit_last_seen.dir_bandera != excluded.dir_bandera)
               OR (excluded.updated_at - unit_last_seen.updated_at) >= 2700000`,
            cod,
            coche,
            dayKey,
            tripKey,
            inNom,
            inLeg,
            String(e.choferRaw || '').trim(),
            e.esAdaptado ? 1 : 0,
            desvioSec,
            String(e.desvioRaw || '').trim(),
            String(e.bandera || '').trim(),
            ultimaGps,
            lat,
            lng,
            String(e.stopId || '').trim().toUpperCase(),
            mergedTrail,
            dirBandera,
            nowMs
          );
        } else if (this._trailsRam.has(`${cod}:${coche}`)) {
          this._mergeUnitTrail(cod, coche, e.gpsTrail, lat, lng, ultimaGps, nowMs);
        }
        this._upsertRosterUnit({ ...e, codigoLinea: cod, coche }, nowMs, dayKey);
        count++;
      }

      if (tripsChanged) {
        this._invalidateReadCaches({ trips: true, dayKey });
      }
      return Response.json({ ok: true, count, dayKey });
    }

    if (request.method === 'GET' && url.pathname === '/query') {
      const rawLineas = url.searchParams.get('lineas') || url.searchParams.get('codLinea') || '';
      const lineCodes = rawLineas
        .split(',')
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isInteger(n) && n > 0);
      const dayKey = String(url.searchParams.get('dayKey') || todayKey).slice(0, 10);
      const stopIdParam = String(url.searchParams.get('idParada') || '').trim().toUpperCase();

      const baseCacheKey = `query:${dayKey}:${lineCodes.join(',')}`;
      let baseData = this._getCachedRead(baseCacheKey, 20000, nowMs);
      if (!baseData) {
        const prevDayKey = shiftCalendarDayIso(dayKey, -1);
        let tripRows;
        let unitRows;
        if (lineCodes.length > 0) {
          const ph = lineCodes.map(() => '?').join(',');
          tripRows = this._exec(
            `SELECT codigo_linea, trip_key, turno_hora, coche, chofer_nombre, chofer_legajo, chofer_raw,
                    es_adaptado, desvio_sec, desvio_raw, ultima_gps, lat, lng, stop_id, updated_at
             FROM trip_assignments
             WHERE day_key IN (?, ?) AND codigo_linea IN (${ph}) AND (day_key = ? OR updated_at > ?)
             ORDER BY updated_at DESC`,
            dayKey,
            prevDayKey,
            ...lineCodes,
            dayKey,
            nowMs - 4 * 3600 * 1000
          ).toArray();
          unitRows = this._exec(
            `SELECT codigo_linea, coche, day_key, trip_key, chofer_nombre, chofer_legajo, chofer_raw,
                    es_adaptado, desvio_sec, desvio_raw, bandera, ultima_gps, lat, lng, stop_id, gps_trail, dir_bandera, updated_at
             FROM unit_last_seen
             WHERE codigo_linea IN (${ph}) AND updated_at > ?
             ORDER BY updated_at DESC`,
            ...lineCodes,
            nowMs - 24 * 3600 * 1000
          ).toArray();
        } else {
          tripRows = this._exec(
            `SELECT codigo_linea, trip_key, turno_hora, coche, chofer_nombre, chofer_legajo, chofer_raw,
                    es_adaptado, desvio_sec, desvio_raw, ultima_gps, lat, lng, stop_id, updated_at
             FROM trip_assignments
             WHERE day_key IN (?, ?) AND (day_key = ? OR updated_at > ?)
             ORDER BY updated_at DESC LIMIT 600`,
            dayKey,
            prevDayKey,
            dayKey,
            nowMs - 4 * 3600 * 1000
          ).toArray();
          unitRows = this._exec(
            `SELECT codigo_linea, coche, day_key, trip_key, chofer_nombre, chofer_legajo, chofer_raw,
                    es_adaptado, desvio_sec, desvio_raw, bandera, ultima_gps, lat, lng, stop_id, gps_trail, dir_bandera, updated_at
             FROM unit_last_seen
             WHERE updated_at > ?
             ORDER BY updated_at DESC LIMIT 600`,
            nowMs - 24 * 3600 * 1000
          ).toArray();
        }
        baseData = {
          trips: tripRows.map((r) => ({
            codigoLinea: r.codigo_linea,
            tripKey: r.trip_key,
            turnoHora: r.turno_hora,
            coche: r.coche,
            choferNombre: resolveDriverDisplayName(r.chofer_legajo, r.chofer_nombre, r.chofer_raw),
            choferLegajo: r.chofer_legajo,
            choferRaw: r.chofer_raw,
            esAdaptado: Boolean(r.es_adaptado),
            desvioSec: r.desvio_sec,
            desvioRaw: r.desvio_raw,
            ultimaGps: r.ultima_gps,
            lat: r.lat,
            lng: r.lng,
            stopId: r.stop_id,
            updatedAt: r.updated_at
          })),
          units: unitRows.map((r) => ({
            codigoLinea: r.codigo_linea,
            coche: r.coche,
            dayKey: r.day_key,
            tripKey: r.trip_key,
            choferNombre: resolveDriverDisplayName(r.chofer_legajo, r.chofer_nombre, r.chofer_raw),
            choferLegajo: r.chofer_legajo,
            choferRaw: r.chofer_raw,
            esAdaptado: Boolean(r.es_adaptado),
            desvioSec: r.desvio_sec,
            desvioRaw: r.desvio_raw,
            bandera: r.bandera,
            dirBandera: r.dir_bandera || '',
            gpsTrail: this._parseGpsTrail(r.gps_trail).map(([la, ln, ms]) => ({ lat: la, lng: ln, gpsMs: ms })),
            ultimaGps: r.ultima_gps,
            lat: r.lat,
            lng: r.lng,
            stopId: r.stop_id,
            updatedAt: r.updated_at
          }))
        };
        this._setCachedRead(baseCacheKey, baseData, nowMs);
      }

      // Overlay fresh DO RAM unit telemetry & trails (0 SQL reads!)
      const lineSet = lineCodes.length > 0 ? new Set(lineCodes) : null;
      const unitsMap = new Map();
      for (const u of baseData.units) unitsMap.set(`${u.codigoLinea}:${u.coche}`, u);
      for (const [k, ram] of this._liveRam.entries()) {
        if (lineSet && !lineSet.has(ram.codigoLinea)) continue;
        if ((ram.updatedAt || 0) < nowMs - 24 * 3600 * 1000) continue;
        const prev = unitsMap.get(k);
        const useRamPos = !prev || (ram.obsMs || 0) >= (prev.updatedAt || 0);
        const ramTrail = this._trailsRam.get(k);
        unitsMap.set(k, {
          codigoLinea: ram.codigoLinea,
          coche: ram.coche,
          dayKey: ram.dayKey || prev?.dayKey || dayKey,
          tripKey: ram.tripKey || prev?.tripKey || '',
          choferNombre: resolveDriverDisplayName(
            ram.choferLegajo || prev?.choferLegajo || '',
            ram.choferNombre || prev?.choferNombre || '',
            ram.choferRaw || prev?.choferRaw || ''
          ),
          choferLegajo: ram.choferLegajo || prev?.choferLegajo || '',
          choferRaw: ram.choferRaw || prev?.choferRaw || '',
          esAdaptado: Boolean(ram.esAdaptado || prev?.esAdaptado),
          desvioSec: useRamPos && ram.desvioRaw ? ram.desvioSec : prev?.desvioSec || 0,
          desvioRaw: (useRamPos && ram.desvioRaw) || prev?.desvioRaw || '',
          bandera: (useRamPos && ram.bandera) || prev?.bandera || '',
          dirBandera: ram.dirBandera || prev?.dirBandera || '',
          gpsTrail:
            ramTrail && ramTrail.length > 0
              ? ramTrail.map(([la, ln, ms]) => ({ lat: la, lng: ln, gpsMs: ms }))
              : prev?.gpsTrail || [],
          ultimaGps: (useRamPos && ram.ultimaGps) || prev?.ultimaGps || '',
          lat: useRamPos && ram.lat !== null ? ram.lat : prev?.lat ?? ram.lat,
          lng: useRamPos && ram.lng !== null ? ram.lng : prev?.lng ?? ram.lng,
          stopId: (useRamPos && ram.stopId) || prev?.stopId || '',
          updatedAt: Math.max(Number(prev?.updatedAt) || 0, Number(ram.obsMs) || Number(ram.updatedAt) || 0)
        });
      }

      let stopSnapshot = null;
      if (stopIdParam) {
        const ramSnap = this._stopSnapsRam.get(stopIdParam);
        if (ramSnap && ramSnap.payload) {
          stopSnapshot = { ...ramSnap.payload, savedAt: ramSnap.updatedAt };
        } else {
          const sRows = this._exec(
            'SELECT payload_json, updated_at FROM stop_last_arribos WHERE stop_id = ?',
            stopIdParam
          ).toArray();
          if (sRows.length > 0) {
            try {
              const parsed = JSON.parse(sRows[0].payload_json);
              this._stopSnapsRam.set(stopIdParam, { payload: parsed, updatedAt: sRows[0].updated_at });
              stopSnapshot = { ...parsed, savedAt: sRows[0].updated_at };
            } catch {
              stopSnapshot = null;
            }
          }
        }
      }

      return Response.json({
        dayKey,
        stopSnapshot,
        learnedTransitions: [],
        trips: baseData.trips,
        units: Array.from(unitsMap.values())
      });
    }

    return Response.json({ error: 'Not found' }, { status: 404 });
  }
}

// Isolate-level throttle & fallback store when Durable Object isn't bound
const isolateWriteThrottle = new Map(); // `${cod}:${coche}` -> { ts, sig }
const stopSnapThrottle = new Map(); // stopId -> ts
const fallbackTrips = new Map();
const fallbackUnits = new Map();
const fallbackStops = new Map();
const fallbackRosterCars = new Map(); // `${cod}:${coche}` -> car row
const fallbackRosterDrivers = new Map(); // `${cod}:${driverKey}` -> driver row
const fallbackRosterMeta = {
  scanCursor: 0,
  lastCronAt: null,
  lastCycleAt: null,
  totalSweeps: 0,
  lastBatchUnits: 0
};

function upsertFallbackRosterUnit(u, nowMs = Date.now(), explicitDayKey = '') {
  const cod = Number(u.codigoLinea);
  const coche = String(u.coche || u.identificadorCoche || '').trim();
  if (!cod || !coche) return;
  const ultimaGps = String(u.ultimaGps || u.ultimaFechaHoraGPS || '').trim();
  const { obsMs, obsDayKey } = resolveObservationTime(ultimaGps, nowMs);
  const effectiveDayKey = explicitDayKey && obsMs === nowMs ? explicitDayKey : obsDayKey;
  if (obsMs < nowMs - ROSTER_RETENTION_MS) return;

  const descLinea = resolvePublicLineName(cod, u.descripcionLinea);
  const bandera = String(u.bandera || u.descripcionBandera || '').trim();
  const stopId = String(u.stopId || '').trim().toUpperCase();
  const esAdaptado = Boolean(u.esAdaptado);
  const rawLat = Number(u.lat ?? u.latitud);
  const rawLng = Number(u.lng ?? u.longitud);
  const lat = Number.isFinite(rawLat) && rawLat !== 0 ? rawLat : null;
  const lng = Number.isFinite(rawLng) && rawLng !== 0 ? rawLng : null;
  const desvioSec = Number.isFinite(Number(u.desvioSec)) ? Math.round(Number(u.desvioSec)) : 0;
  const desvioRaw = String(u.desvioRaw || u.desvioHorario || '').trim();
  const tripKey = String(u.tripKey || '').trim();
  const serviceNum = Number(u.serviceNumber) > 0 ? Math.round(Number(u.serviceNumber)) : 0;
  const turnoIdx = Number(u.turnoIndex) > 0 ? Math.round(Number(u.turnoIndex)) : 0;
  const driver = normalizeDriverRecord(
    u.choferNombre || '',
    u.choferLegajo || '',
    u.choferRaw || u.identificadorChofer || ''
  );

  const carKey = `${cod}:${coche}`;
  const prevCar = fallbackRosterCars.get(carKey);
  const isNewerCar = !prevCar || obsMs >= prevCar.lastSeenAt;
  const carSameDay = Boolean(prevCar && prevCar.lastDayKey === effectiveDayKey);
  const carCanCarrySrv = Boolean(
    carSameDay &&
      (!driver?.nombre || !prevCar.lastChoferNombre || driver.nombre === prevCar.lastChoferNombre)
  );
  fallbackRosterCars.set(carKey, {
    codigoLinea: cod,
    descripcionLinea: descLinea || prevCar?.descripcionLinea || LINE_NAMES_BY_CODE[cod] || `L${cod}`,
    coche,
    esAdaptado: esAdaptado || Boolean(prevCar?.esAdaptado),
    lastChoferNombre: (isNewerCar && driver?.nombre) || (carSameDay ? prevCar?.lastChoferNombre : '') || '',
    lastChoferLegajo: (isNewerCar && driver?.legajo) || (carSameDay ? prevCar?.lastChoferLegajo : '') || '',
    lastBandera: (isNewerCar && bandera) || prevCar?.lastBandera || '',
    lastGps: (isNewerCar && ultimaGps) || prevCar?.lastGps || '',
    lastStopId: (isNewerCar && stopId) || prevCar?.lastStopId || '',
    lastLat: (isNewerCar && lat !== null) ? lat : prevCar?.lastLat ?? lat,
    lastLng: (isNewerCar && lng !== null) ? lng : prevCar?.lastLng ?? lng,
    lastDesvioSec: (isNewerCar && desvioRaw) ? desvioSec : prevCar?.lastDesvioSec || 0,
    lastDesvioRaw: (isNewerCar && desvioRaw) || prevCar?.lastDesvioRaw || '',
    lastTripKey: tripKey || (carCanCarrySrv ? prevCar?.lastTripKey : '') || '',
    lastServiceNum: serviceNum > 0 ? serviceNum : carCanCarrySrv ? prevCar?.lastServiceNum || 0 : 0,
    lastTurnoIdx: serviceNum > 0 ? turnoIdx : carCanCarrySrv ? prevCar?.lastTurnoIdx || 0 : 0,
    firstSeenAt: prevCar ? Math.min(prevCar.firstSeenAt, obsMs) : obsMs,
    lastSeenAt: prevCar ? Math.max(prevCar.lastSeenAt, obsMs) : obsMs,
    lastDayKey: isNewerCar ? effectiveDayKey : prevCar.lastDayKey,
    seenCount: (prevCar?.seenCount || 0) + 1
  });

  if (driver) {
    let prevDrv = fallbackRosterDrivers.get(`${cod}:${driver.driverKey}`);
    if (driver.legacyNameKey && fallbackRosterDrivers.has(`${cod}:${driver.legacyNameKey}`)) {
      const legacy = fallbackRosterDrivers.get(`${cod}:${driver.legacyNameKey}`);
      fallbackRosterDrivers.delete(`${cod}:${driver.legacyNameKey}`);
      if (!prevDrv) prevDrv = legacy;
    }
    const isNewerDrv = !prevDrv || obsMs >= prevDrv.lastSeenAt;
    const drvCanCarrySrv = Boolean(
      prevDrv &&
        prevDrv.lastDayKey === effectiveDayKey &&
        (!coche || !prevDrv.lastCoche || coche === prevDrv.lastCoche)
    );
    fallbackRosterDrivers.set(`${cod}:${driver.driverKey}`, {
      codigoLinea: cod,
      descripcionLinea: descLinea || prevDrv?.descripcionLinea || LINE_NAMES_BY_CODE[cod] || `L${cod}`,
      driverKey: driver.driverKey,
      choferNombre: driver.nombre.startsWith('Legajo ') && prevDrv?.choferNombre ? prevDrv.choferNombre : driver.nombre,
      choferLegajo: driver.legajo || prevDrv?.choferLegajo || '',
      lastCoche: isNewerDrv ? coche : prevDrv.lastCoche,
      lastEsAdaptado: isNewerDrv ? esAdaptado : Boolean(prevDrv?.lastEsAdaptado),
      lastBandera: (isNewerDrv && bandera) || prevDrv?.lastBandera || '',
      lastGps: (isNewerDrv && ultimaGps) || prevDrv?.lastGps || '',
      lastStopId: (isNewerDrv && stopId) || prevDrv?.lastStopId || '',
      lastLat: (isNewerDrv && lat !== null) ? lat : prevDrv?.lastLat ?? lat,
      lastLng: (isNewerDrv && lng !== null) ? lng : prevDrv?.lastLng ?? lng,
      lastDesvioSec: (isNewerDrv && desvioRaw) ? desvioSec : prevDrv?.lastDesvioSec || 0,
      lastDesvioRaw: (isNewerDrv && desvioRaw) || prevDrv?.lastDesvioRaw || '',
      lastTripKey: tripKey || (drvCanCarrySrv ? prevDrv?.lastTripKey : '') || '',
      lastServiceNum: serviceNum > 0 ? serviceNum : drvCanCarrySrv ? prevDrv?.lastServiceNum || 0 : 0,
      lastTurnoIdx: serviceNum > 0 ? turnoIdx : drvCanCarrySrv ? prevDrv?.lastTurnoIdx || 0 : 0,
      firstSeenAt: prevDrv ? Math.min(prevDrv.firstSeenAt, obsMs) : obsMs,
      lastSeenAt: prevDrv ? Math.max(prevDrv.lastSeenAt, obsMs) : obsMs,
      lastDayKey: isNewerDrv ? effectiveDayKey : prevDrv.lastDayKey,
      seenCount: (prevDrv?.seenCount || 0) + 1
    });
  }
}

function getFleetStub(env) {
  if (!env?.FLEET_MEMORY) return null;
  return env.FLEET_MEMORY.get(env.FLEET_MEMORY.idFromName('corrientes-v1'));
}

async function recordObservedUnits(env, arribos = [], stopId = '', stopCoords = null) {
  if (!Array.isArray(arribos) || arribos.length === 0) return;
  const nowMs = Date.now();
  const batch = [];
  for (const a of arribos) {
    const cod = Number(a.codigoLinea);
    const coche = String(a.identificadorCoche || '').trim();
    if (!cod || !coche) continue;
    // Key by driver identity ONLY (not desvio/GPS timestamp that changes every 10s!) with 180s passive throttle
    const sig = `${a.choferNombre || ''}|${a.choferLegajo || ''}`;
    const k = `${cod}:${coche}`;
    const prev = isolateWriteThrottle.get(k);
    if (prev && prev.sig === sig && nowMs - prev.ts < 180000) continue;
    if (isolateWriteThrottle.size >= 1500 && !isolateWriteThrottle.has(k)) {
      isolateWriteThrottle.clear();
    }
    isolateWriteThrottle.set(k, { ts: nowMs, sig });
    const lat = parseFloat(a.latitud);
    const lng = parseFloat(a.longitud);
    const item = {
      codigoLinea: cod,
      descripcionLinea: String(a.descripcionLinea || LINE_NAMES_BY_CODE[cod] || '').trim(),
      coche,
      choferNombre: a.choferNombre || '',
      choferLegajo: a.choferLegajo || '',
      choferRaw: a.identificadorChofer || '',
      esAdaptado: Boolean(a.esAdaptado),
      desvioSec: parseDesvioSeconds(a.desvioHorario),
      desvioRaw: a.desvioHorario || '',
      bandera: a.descripcionBandera || '',
      ultimaGps: a.ultimaFechaHoraGPS || '',
      lat: !Number.isNaN(lat) && lat !== 0 ? lat : null,
      lng: !Number.isNaN(lng) && lng !== 0 ? lng : null,
      stopId,
      updatedAt: nowMs
    };
    batch.push(item);
    fallbackUnits.set(k, { ...item, dayKey: getArgentinaDayKey(nowMs), tripKey: '' });
    upsertFallbackRosterUnit(item, nowMs);
  }

  let stopSnapshot = null;
  const cleanStop = String(stopId || '').trim().toUpperCase();
  if (cleanStop) {
    const lastSnapTs = stopSnapThrottle.get(cleanStop) || 0;
    if (nowMs - lastSnapTs >= 900000) {
      if (stopSnapThrottle.size >= 1000 && !stopSnapThrottle.has(cleanStop)) {
        stopSnapThrottle.clear();
      }
      stopSnapThrottle.set(cleanStop, nowMs);
      stopSnapshot = {
        idParada: cleanStop,
        stopCoords: stopCoords || null,
        arribos: arribos.slice(0, 30),
        savedAt: nowMs
      };
      fallbackStops.set(cleanStop, stopSnapshot);
    }
  }

  if (batch.length === 0 && !stopSnapshot) return;
  const stub = getFleetStub(env);
  if (!stub) return;
  try {
    await stub.fetch('https://fleet-memory/record-units', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ units: batch, stopSnapshot })
    });
  } catch {
    // Non-fatal: never block live arrivals
  }
}

/**
 * Automated background fleet & driver scanner (executed by Cloudflare Cron Trigger every 5 min).
 * Rotates through FLEET_SCAN_TARGETS in gentle batches of 18 probes (<= 20 subrequests/run,
 * safely under Cloudflare Workers Free 50-subrequest limit), sweeping ALL 33 Corrientes lines
 * every 20 minutes even when zero users are using the app.
 */
export async function runScheduledFleetScan(env, nowMs = Date.now(), fetchStopFn = fetchOneStop) {
  // Argentina local time (UTC-3, no DST)
  const art = new Date(nowMs - 3 * 3600 * 1000);
  const artMinOfDay = art.getUTCHours() * 60 + art.getUTCMinutes();
  const stub = getFleetStub(env);

  // Dead-night quiet window: 01:30–04:30 ART -> skip heavy SOAP scanning, run daily retention prune at 03:00 ART
  if (artMinOfDay >= 90 && artMinOfDay < 270) {
    if (artMinOfDay >= 180 && artMinOfDay < 195 && stub) {
      try {
        await stub.fetch('https://fleet-memory/cron-ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pruneOnly: true })
        });
      } catch {
        // Non-fatal
      }
    }
    return { skipped: true, reason: 'night-quiet-window', artMinOfDay, probesRun: 0, unitsFound: 0 };
  }

  let scanCursor = fallbackRosterMeta.scanCursor || 0;
  if (stub) {
    try {
      const stateRes = await stub.fetch('https://fleet-memory/cron-state');
      const stateJson = await stateRes.json();
      if (Number.isInteger(stateJson?.scanCursor)) {
        scanCursor = stateJson.scanCursor;
      }
    } catch {
      // Fall back to 0 if DO state read fails
    }
  }

  const total = FLEET_SCAN_TARGETS.length;
  const start = ((scanCursor % total) + total) % total;
  const end = Math.min(total, start + CRON_BATCH_SIZE);
  const batchTargets = FLEET_SCAN_TARGETS.slice(start, end);
  const cycleCompleted = end >= total;
  const nextCursor = cycleCompleted ? 0 : end;

  // Deduplicate units discovered in this batch, keeping freshest GPS per (codigoLinea, coche)
  const byUnit = new Map();
  let probesSucceeded = 0;

  for (let i = 0; i < batchTargets.length; i += CRON_CONCURRENCY) {
    const wave = batchTargets.slice(i, i + CRON_CONCURRENCY);
    const waveRes = await Promise.all(
      wave.map(([cod, stopId]) =>
        fetchStopFn(stopId, cod === 0 ? '000' : String(cod))
          .then((r) => ({ ok: true, stopId, arribos: r?.arribos || [] }))
          .catch(() => ({ ok: false, stopId, arribos: [] }))
      )
    );

    for (const r of waveRes) {
      if (r.ok) probesSucceeded++;
      for (const a of r.arribos) {
        const cod = Number(a.codigoLinea);
        const coche = String(a.identificadorCoche || '').trim();
        if (!cod || !coche) continue;
        const key = `${cod}:${coche}`;
        const gpsMs = parseGpsStampMs(a.ultimaFechaHoraGPS);
        const prev = byUnit.get(key);
        const hasChofer = Boolean(String(a.choferNombre || a.choferLegajo || a.identificadorChofer || '').trim());
        const prevHasChofer = Boolean(prev && (prev.choferNombre || prev.choferLegajo || prev.choferRaw));
        if (!prev || gpsMs > prev._gpsMs || (gpsMs === prev._gpsMs && hasChofer && !prevHasChofer)) {
          const lat = parseFloat(a.latitud);
          const lng = parseFloat(a.longitud);
          byUnit.set(key, {
            codigoLinea: cod,
            descripcionLinea: String(a.descripcionLinea || LINE_NAMES_BY_CODE[cod] || '').trim(),
            coche,
            choferNombre: a.choferNombre || prev?.choferNombre || '',
            choferLegajo: a.choferLegajo || prev?.choferLegajo || '',
            choferRaw: a.identificadorChofer || prev?.choferRaw || '',
            esAdaptado: Boolean(a.esAdaptado || prev?.esAdaptado),
            desvioSec: parseDesvioSeconds(a.desvioHorario),
            desvioRaw: a.desvioHorario || prev?.desvioRaw || '',
            bandera: a.descripcionBandera || prev?.bandera || '',
            ultimaGps: a.ultimaFechaHoraGPS || prev?.ultimaGps || '',
            lat: !Number.isNaN(lat) && lat !== 0 ? lat : prev?.lat ?? null,
            lng: !Number.isNaN(lng) && lng !== 0 ? lng : prev?.lng ?? null,
            stopId: r.stopId,
            _gpsMs: gpsMs
          });
        }
      }
    }
  }

  const units = Array.from(byUnit.values()).map(({ _gpsMs, ...clean }) => clean);

  // Update isolate fallback too
  fallbackRosterMeta.scanCursor = nextCursor;
  fallbackRosterMeta.lastCronAt = nowMs;
  fallbackRosterMeta.lastBatchUnits = units.length;
  if (cycleCompleted) {
    fallbackRosterMeta.lastCycleAt = nowMs;
    fallbackRosterMeta.totalSweeps += 1;
  }
  for (const u of units) upsertFallbackRosterUnit(u, nowMs);

  if (stub) {
    try {
      await stub.fetch('https://fleet-memory/cron-ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          units,
          nextCursor,
          cycleCompleted
        })
      });
    } catch {
      // Non-fatal
    }
  }

  return {
    skipped: false,
    start,
    end,
    nextCursor,
    cycleCompleted,
    probesRun: batchTargets.length,
    probesSucceeded,
    unitsFound: units.length
  };
}

const LIVE_HORARIOS_TTL_MS = 600000;
const liveHorariosCache = new Map(); // cacheKey -> { ts, data }

/**
 * Scheduled 2-window automatic SOAP timetable scanner (runs on 5-min Cloudflare Cron ticks ONLY inside 2 windows):
 * - Window 1 (03:00–04:30 ART): full-day sweep of today's new service day (04:00–02:59) across all 53 anchor stops
 *   (18 ticks × 40 SOAP calls = 720 >= 636 blocks, while fleet scan sleeps 01:30–04:30).
 * - Window 2 (15:00–16:00 ART): additive afternoon/evening refresh (12 ticks × 22 = 264 SOAP calls) for remaining
 *   blocks of today (15:00–02:59), catching intraday changes while NEVER deleting times captured at 03:00 AM.
 * - Outside those 2 windows (21.5h/day): exits immediately BEFORE touching the Durable Object (0 reads, 0 writes).
 */
export async function runScheduledHorariosScan(env, nowMs = Date.now(), fetchWindowFn = fetchHorariosWindowSoap) {
  const stub = getFleetStub(env);
  if (!stub) {
    return { skipped: true, reason: 'no-durable-object', soapCalls: 0, entriesFound: 0 };
  }

  const artMs = nowMs - 3 * 3600 * 1000;
  const art = new Date(artMs);
  const artMinOfDay = art.getUTCHours() * 60 + art.getUTCMinutes();
  const isMorningWindow = artMinOfDay >= 180 && artMinOfDay < 270; // 03:00–04:29 ART
  const isAfternoonWindow = artMinOfDay >= 900 && artMinOfDay < 960; // 15:00–15:59 ART
  if (!isMorningWindow && !isAfternoonWindow) {
    return {
      skipped: true,
      reason: 'outside-scan-windows',
      window: null,
      soapCalls: 0,
      entriesFound: 0
    };
  }
  const scanWindow = isMorningWindow ? 'morning-03' : 'afternoon-15';
  const soapBudget = isMorningWindow ? HORARIOS_NIGHT_SOAP_BUDGET : HORARIOS_DAY_SOAP_BUDGET;

  const scannedMap = new Map();
  try {
    const stRes = await stub.fetch('https://fleet-memory/horarios-scan-state');
    if (stRes.ok) {
      const st = await stRes.json();
      for (const row of st?.scannedWindows || []) {
        if (!Array.isArray(row) || row.length < 5) continue;
        scannedMap.set(`${row[0]}|${row[1]}|${row[2]}|${row[3]}`, Number(row[4]) || 0);
      }
    }
  } catch {
    // Non-fatal: proceed with empty map
  }

  const safeStartArtMs = artMs + 2 * 60 * 1000;
  const safeHorizonArtMs = artMs + 47.5 * 3600 * 1000;
  const serviceToday = getArgentinaDayKey(nowMs);
  const calToday = getArgentinaCalendarDayIso(nowMs);
  const calTomorrow = shiftCalendarDayIso(calToday, 1);

  const buckets = {
    unscannedPrimary: [],
    unscannedSecondary: [],
    stalePrimary: [],
    staleSecondary: []
  };

  const orderedAnchors = [
    ...HORARIOS_ANCHOR_STOPS.filter((a) => a[2] === 1),
    ...HORARIOS_ANCHOR_STOPS.filter((a) => a[2] !== 1)
  ];

  // Scan ONLY blocks belonging to today's service day (04:00–23:59 of calToday + 00:00–02:59 of calTomorrow)
  for (const calDate of [calToday, calTomorrow]) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(calDate);
    if (!m) continue;
    const baseDayMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0);

    for (const h of HORARIOS_WINDOW_ORDER) {
      const windowDayKey = h < 3 ? shiftCalendarDayIso(calDate, -1) : calDate;
      if (windowDayKey !== serviceToday) continue;

      const winStartMs = baseDayMs + h * 3600 * 1000;
      const winEndMs = baseDayMs + (h + 1) * 3600 * 1000 + 59 * 60 * 1000 + 59 * 1000;
      if (winEndMs <= safeStartArtMs + 120 * 1000) continue; // Already passed
      if (winStartMs >= safeHorizonArtMs - 120 * 1000) continue; // Beyond SmartMovePro 48h horizon

      const desdeMs = Math.max(winStartMs, safeStartArtMs);
      const hastaMs = Math.min(winEndMs, safeHorizonArtMs, desdeMs + 119 * 60 * 1000);
      if (hastaMs - desdeMs < 120 * 1000) continue;

      // Mark the 2-hour block covered when it reaches the end of the block (additive SQLite INSERT OR IGNORE preserves earlier times)
      const fullEndCovered = hastaMs >= winEndMs - 120 * 1000;
      const desdeIso = formatArtIsoDateTime(desdeMs);
      const hastaIso = formatArtIsoDateTime(hastaMs);

      for (const [cod, stopId, isPrimary] of orderedAnchors) {
        const wKey = `${windowDayKey}|${cod}|${stopId}|${h}`;
        const scannedAt = scannedMap.get(wKey) || 0;
        const item = {
          cod,
          stopId,
          desdeIso,
          hastaIso,
          scannedAt,
          recordWindow: fullEndCovered ? { dayKey: windowDayKey, codigoLinea: cod, stopId, windowHour: h } : null
        };

        if (!scannedAt) {
          if (isPrimary) buckets.unscannedPrimary.push(item);
          else buckets.unscannedSecondary.push(item);
        } else if (isAfternoonWindow && nowMs - scannedAt >= 6 * 3600 * 1000) {
          // Afternoon extra pass: re-scan blocks captured in the 03:00 AM sweep (6h+ old) once, additively
          if (isPrimary) buckets.stalePrimary.push(item);
          else buckets.staleSecondary.push(item);
        }
      }
    }
  }

  buckets.stalePrimary.sort((a, b) => a.scannedAt - b.scannedAt);
  buckets.staleSecondary.sort((a, b) => a.scannedAt - b.scannedAt);

  const queue = [
    ...buckets.unscannedPrimary,
    ...buckets.unscannedSecondary,
    ...buckets.stalePrimary,
    ...buckets.staleSecondary
  ];

  const jobs = [];
  const jobKeys = new Set();
  for (const q of queue) {
    if (jobs.length >= soapBudget) break;
    const jk = `${q.cod}|${q.stopId}|${q.desdeIso}|${q.hastaIso}`;
    if (jobKeys.has(jk)) continue;
    jobKeys.add(jk);
    jobs.push(q);
  }

  if (jobs.length === 0) {
    return {
      skipped: false,
      window: scanWindow,
      soapCalls: 0,
      succeeded: 0,
      entriesFound: 0,
      windowsRecorded: 0
    };
  }

  const entryMap = new Map();
  const recordedWindows = [];
  let succeeded = 0;

  for (let i = 0; i < jobs.length; i += HORARIOS_SCAN_CONCURRENCY) {
    const wave = jobs.slice(i, i + HORARIOS_SCAN_CONCURRENCY);
    const results = await Promise.all(
      wave.map((job) =>
        fetchWindowFn(job.stopId, job.cod, job.desdeIso, job.hastaIso)
          .then((r) => ({ job, r }))
          .catch(() => ({ job, r: { ok: false, empty: false, items: [] } }))
      )
    );
    for (const { job, r } of results) {
      if (!r?.ok) continue;
      succeeded++;
      for (const it of r.items || []) {
        const ek = `${it.dayKey}|${it.codigoLinea}|${it.stopId}|${it.horaPaso}|${it.bandera}`;
        if (!entryMap.has(ek)) entryMap.set(ek, it);
      }
      if (job.recordWindow) {
        recordedWindows.push({
          ...job.recordWindow,
          itemsCount: (r.items || []).length
        });
      }
    }
  }

  const entries = Array.from(entryMap.values());
  if (entries.length > 0 || recordedWindows.length > 0) {
    try {
      const ingRes = await stub.fetch('https://fleet-memory/horarios-ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          entries,
          windows: recordedWindows,
          scannedAt: nowMs
        })
      });
      const ing = ingRes.ok ? await ingRes.json().catch(() => null) : null;
      if ((ing?.inserted || 0) > 0 || (ing?.windowsUpdated || 0) > 0) {
        liveHorariosCache.clear();
        offlineBundleCache = { ts: 0, data: null };
      }
    } catch {
      // Non-fatal
    }
  }

  return {
    skipped: false,
    window: scanWindow,
    soapCalls: jobs.length,
    succeeded,
    entriesFound: entries.length,
    windowsRecorded: recordedWindows.length
  };
}

// 22 directed multi-line hub stops (codLinea='000') covering ALL 26 active Corrientes + Chaco-Corrientes
// lines in BOTH Ida & Vuelta directions (< 25 subrequests, safely under Cloudflare Workers Free cap).
const LIVE_CITY_HUB_STOPS = [
  'CT31218', 'CT31213', 'CT31604', 'CT31338',
  'CT1398', 'CT31631', 'CT313032', 'CT31337',
  'CT31475', 'CT31368', 'CT31610', 'CT31831',
  'CT32070', 'CT31363', 'CT31648', 'L9041027',
  'L9041046', 'CH469', 'CH426', 'CH444',
  'CH1018', 'CH115'
];
const LIVE_CITY_SWEEP_TTL_MS = 8500;
const LIVE_CITY_DO_INGEST_TTL_MS = 180000; // 3 min passive DO ingest (instant pass-through on new car or driver change!)
let liveCitySweepCache = { ts: 0, units: [] };
let liveCitySweepInFlight = null;
let lastLiveCityDoIngestMs = 0;
const lastLiveCityUnitSigs = new Map(); // "${cod}:${coche}" -> "${choferNombre}|${choferLegajo}"

const OFFLINE_BUNDLE_TTL_MS = 300000;
let offlineBundleCache = { ts: 0, data: null };
let offlineBundleInFlight = null;

const FLOTA_RESUMEN_TTL_MS = 90000;
let flotaResumenCache = { ts: 0, data: null };

const FLOTA_ACTIVA_DO_TTL_MS = 120000;
let flotaActivaDoCache = { ts: 0, data: null };

const FLOTA_BUSCAR_TTL_MS = 90000;
const flotaBuscarCache = new Map(); // normQ -> { ts, data }

const FLEET_MEMORY_TTL_MS = 25000;
const fleetMemoryCache = new Map(); // searchKey -> { ts, data }

export async function runLiveCityHubSweep(env, ctx, nowMs = Date.now(), fetchStopFn = fetchOneStop) {
  if (nowMs - liveCitySweepCache.ts < LIVE_CITY_SWEEP_TTL_MS && liveCitySweepCache.units.length > 0) {
    return liveCitySweepCache.units;
  }
  if (liveCitySweepInFlight) return liveCitySweepInFlight;

  liveCitySweepInFlight = (async () => {
    const byUnit = new Map();
    const waveSize = 8;
    for (let i = 0; i < LIVE_CITY_HUB_STOPS.length; i += waveSize) {
      const wave = LIVE_CITY_HUB_STOPS.slice(i, i + waveSize);
      const waveRes = await Promise.all(
        wave.map((stopId) =>
          fetchStopFn(stopId, '000')
            .then((r) => ({ ok: true, stopId, arribos: r?.arribos || [] }))
            .catch(() => ({ ok: false, stopId, arribos: [] }))
        )
      );
      for (const r of waveRes) {
        for (const a of r.arribos) {
          const cod = Number(a.codigoLinea);
          const coche = String(a.identificadorCoche || '').trim();
          const lat = parseFloat(a.latitud);
          const lng = parseFloat(a.longitud);
          if (!cod || !coche || REMOVED_LINE_CODES.has(cod) || Number.isNaN(lat) || Number.isNaN(lng) || (lat === 0 && lng === 0)) continue;
          const key = `${cod}:${coche}`;
          const gpsMs = parseGpsStampMs(a.ultimaFechaHoraGPS);
          const prev = byUnit.get(key);
          const hasChofer = Boolean(String(a.choferNombre || a.choferLegajo || a.identificadorChofer || '').trim());
          const prevHasChofer = Boolean(prev && (prev.choferNombre || prev.choferLegajo || prev.choferRaw));
          if (!prev || gpsMs > prev._gpsMs || (gpsMs === prev._gpsMs && hasChofer && !prevHasChofer)) {
            byUnit.set(key, {
              codigoLinea: cod,
              descripcionLinea: resolvePublicLineName(cod, a.descripcionLinea),
              coche,
              choferNombre: a.choferNombre || prev?.choferNombre || '',
              choferLegajo: a.choferLegajo || prev?.choferLegajo || '',
              choferRaw: a.identificadorChofer || prev?.choferRaw || '',
              esAdaptado: Boolean(a.esAdaptado || prev?.esAdaptado),
              desvioSec: parseDesvioSeconds(a.desvioHorario),
              desvioRaw: a.desvioHorario || prev?.desvioRaw || '',
              bandera: a.descripcionBandera || prev?.bandera || '',
              ultimaGps: a.ultimaFechaHoraGPS || prev?.ultimaGps || '',
              lat,
              lng,
              stopId: r.stopId,
              lastStopId: r.stopId,
              lastSeenAt: gpsMs || Date.now(),
              enLineaAhora: true,
              _gpsMs: gpsMs || 0
            });
          }
        }
      }
    }

    const doneMs = Math.max(nowMs, Date.now());
    const units = Array.from(byUnit.values()).map(({ _gpsMs, ...clean }) => clean);
    if (units.length > 0) {
      liveCitySweepCache = { ts: doneMs, units };
      for (const u of units) upsertFallbackRosterUnit(u, doneMs);
      const stub = getFleetStub(env);
      if (stub) {
        // Keep 8.5s live SOAP fresh in Worker RAM, but throttle DO /live-city-ingest to once per 3 min
        // UNLESS a brand-new car or driver change (relevo) is spotted (sent immediately!).
        const periodicDue = doneMs - lastLiveCityDoIngestMs >= LIVE_CITY_DO_INGEST_TTL_MS;
        let unitsForDo = null;
        if (periodicDue) {
          lastLiveCityDoIngestMs = doneMs;
          if (lastLiveCityUnitSigs.size > 1500) lastLiveCityUnitSigs.clear();
          for (const u of units) {
            const k = `${u.codigoLinea}:${u.coche}`;
            const sig = `${u.choferNombre || ''}|${u.choferLegajo || ''}`;
            const prevSig = lastLiveCityUnitSigs.get(k);
            // Sticky: don't overwrite a known driver sig with an empty one
            if (!prevSig || (sig !== '|' && sig !== prevSig)) {
              lastLiveCityUnitSigs.set(k, sig);
            }
          }
          unitsForDo = units;
        } else {
          const changed = [];
          for (const u of units) {
            const k = `${u.codigoLinea}:${u.coche}`;
            const sig = `${u.choferNombre || ''}|${u.choferLegajo || ''}`;
            const prevSig = lastLiveCityUnitSigs.get(k);
            if (!prevSig || (sig !== '|' && sig !== prevSig)) {
              lastLiveCityUnitSigs.set(k, sig);
              changed.push(u);
            }
          }
          if (changed.length > 0) unitsForDo = changed;
        }
        if (unitsForDo && unitsForDo.length > 0) {
          const ingestPromise = stub
            .fetch('https://fleet-memory/live-city-ingest', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ units: unitsForDo })
            })
            .catch(() => {});
          if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(ingestPromise);
        }
      }
    }
    return units;
  })();

  try {
    return await liveCitySweepInFlight;
  } finally {
    liveCitySweepInFlight = null;
  }
}

const LINE_LIVE_SWEEP_TTL_MS = 8500;
const LINE_LIVE_DO_INGEST_TTL_MS = 120000; // 2 min per-line DO ingest throttle (instant pass-through on new car/driver)
const lineLiveSweepCache = new Map();
const lineLiveSweepInFlight = new Map();
const lastLineDoIngestMs = new Map(); // codLinea -> ts

/**
 * Fast live SOAP probe for a single line's strategic targets (2–4 stops in parallel).
 * Throttled per line to ~8.5s for live UI freshness, while DO persistence is throttled to 2 min
 * (with instant pass-through whenever a new car or driver change is spotted).
 */
export async function runLiveLineSweep(env, codLinea, nowMs = Date.now(), fetchStopFn = fetchOneStop) {
  const cod = Number(codLinea);
  if (!cod || REMOVED_LINE_CODES.has(cod)) return [];
  const cached = lineLiveSweepCache.get(cod);
  if (cached && nowMs - cached.ts < LINE_LIVE_SWEEP_TTL_MS) {
    return cached.units;
  }
  if (lineLiveSweepInFlight.has(cod)) {
    return lineLiveSweepInFlight.get(cod);
  }

  const targets = FLEET_SCAN_TARGETS.filter(([c]) => c === cod).map(([, stopId]) => stopId);
  if (targets.length === 0) return [];

  const job = (async () => {
    const byUnit = new Map();
    const resList = await Promise.all(
      targets.map((stopId) =>
        fetchStopFn(stopId, String(cod))
          .then((r) => ({ ok: true, stopId, arribos: r?.arribos || [] }))
          .catch(() => ({ ok: false, stopId, arribos: [] }))
      )
    );

    for (const r of resList) {
      for (const a of r.arribos) {
        const aCod = Number(a.codigoLinea);
        const coche = String(a.identificadorCoche || '').trim();
        if (!aCod || !coche || REMOVED_LINE_CODES.has(aCod)) continue;
        const key = `${aCod}:${coche}`;
        const gpsMs = parseGpsStampMs(a.ultimaFechaHoraGPS);
        const prev = byUnit.get(key);
        const hasChofer = Boolean(String(a.choferNombre || a.choferLegajo || a.identificadorChofer || '').trim());
        const prevHasChofer = Boolean(prev && (prev.choferNombre || prev.choferLegajo || prev.choferRaw));
        if (!prev || gpsMs > prev._gpsMs || (gpsMs === prev._gpsMs && hasChofer && !prevHasChofer)) {
          const lat = parseFloat(a.latitud);
          const lng = parseFloat(a.longitud);
          byUnit.set(key, {
            codigoLinea: aCod,
            descripcionLinea: resolvePublicLineName(aCod, a.descripcionLinea),
            coche,
            choferNombre: a.choferNombre || prev?.choferNombre || '',
            choferLegajo: a.choferLegajo || prev?.choferLegajo || '',
            choferRaw: a.identificadorChofer || prev?.choferRaw || '',
            esAdaptado: Boolean(a.esAdaptado || prev?.esAdaptado),
            desvioSec: parseDesvioSeconds(a.desvioHorario),
            desvioRaw: a.desvioHorario || prev?.desvioRaw || '',
            bandera: a.descripcionBandera || prev?.bandera || '',
            ultimaGps: a.ultimaFechaHoraGPS || prev?.ultimaGps || '',
            lat: !Number.isNaN(lat) && lat !== 0 ? lat : prev?.lat ?? null,
            lng: !Number.isNaN(lng) && lng !== 0 ? lng : prev?.lng ?? null,
            stopId: r.stopId,
            _gpsMs: gpsMs || 0
          });
        }
      }
    }

    const doneMs = Math.max(nowMs, Date.now());
    const units = Array.from(byUnit.values()).map(({ _gpsMs, ...clean }) => clean);
    lineLiveSweepCache.set(cod, { ts: doneMs, units });
    for (const u of units) upsertFallbackRosterUnit(u, doneMs);
    fallbackRosterMeta.lastLiveAt = doneMs;

    const stub = getFleetStub(env);
    if (stub && units.length > 0) {
      const prevLineTs = lastLineDoIngestMs.get(cod) || 0;
      const periodicDue = doneMs - prevLineTs >= LINE_LIVE_DO_INGEST_TTL_MS;
      let unitsForDo = null;
      if (periodicDue) {
        lastLineDoIngestMs.set(cod, doneMs);
        for (const u of units) {
          const k = `${u.codigoLinea}:${u.coche}`;
          const sig = `${u.choferNombre || ''}|${u.choferLegajo || ''}`;
          const prevSig = lastLiveCityUnitSigs.get(k);
          if (!prevSig || (sig !== '|' && sig !== prevSig)) {
            lastLiveCityUnitSigs.set(k, sig);
          }
        }
        unitsForDo = units;
      } else {
        const changed = [];
        for (const u of units) {
          const k = `${u.codigoLinea}:${u.coche}`;
          const sig = `${u.choferNombre || ''}|${u.choferLegajo || ''}`;
          const prevSig = lastLiveCityUnitSigs.get(k);
          if (!prevSig || (sig !== '|' && sig !== prevSig)) {
            lastLiveCityUnitSigs.set(k, sig);
            changed.push(u);
          }
        }
        if (changed.length > 0) unitsForDo = changed;
      }
      if (unitsForDo && unitsForDo.length > 0) {
        try {
          await stub.fetch('https://fleet-memory/live-city-ingest', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ units: unitsForDo })
          });
        } catch {
          // Non-fatal
        }
      }
    }
    return units;
  })();

  lineLiveSweepInFlight.set(cod, job);
  try {
    return await job;
  } finally {
    lineLiveSweepInFlight.delete(cod);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const { pathname, searchParams } = url;

    try {
      if (pathname === '/' || pathname === '/api/health') {
        let doStats = undefined;
        if (searchParams.get('stats') === '1') {
          const stub = getFleetStub(env);
          if (stub) {
            try {
              const sRes = await stub.fetch('https://fleet-memory/do-stats');
              if (sRes.ok) doStats = await sRes.json();
            } catch {
              doStats = { ok: false };
            }
          }
        }
        return jsonResponse({
          ok: true,
          version: '4.1.1',
          service: 'DIRECT GPS · Cloudflare SOAP Proxy',
          fleetMemory: env?.FLEET_MEMORY ? 'durable-object-sqlite' : 'memory',
          autoFleetScan: {
            intervalMin: CRON_SCAN_INTERVAL_MIN,
            fullCycleMin: CRON_FULL_CYCLE_MIN,
            retentionDays: ROSTER_RETENTION_DAYS,
            tripRetentionDays: TRIP_ASSIGNMENTS_RETENTION_DAYS,
            horariosRetentionDays: HORARIOS_RETENTION_DAYS,
            targets: FLEET_SCAN_TARGETS.length
          },
          autoHorariosScan: {
            scheduleWindows: ['03:00-04:30 ART', '15:00-16:00 ART'],
            primaryLines: HORARIOS_PRIMARY_STOPS.length,
            anchorStops: HORARIOS_ANCHOR_STOPS.length,
            nonDestructive: true
          },
          ...(doStats ? { doStats } : {}),
          timestamp: Date.now()
        });
      }

      if (pathname === '/api/horarios-live' && request.method === 'GET') {
        const nowMs = Date.now();
        const cacheKey = url.search || '?default';
        const hit = liveHorariosCache.get(cacheKey);
        if (hit && nowMs - hit.ts < LIVE_HORARIOS_TTL_MS) {
          return jsonResponse({
            data: hit.data,
            source: 'live-horarios-edge',
            savedAt: hit.ts
          });
        }
        const stub = getFleetStub(env);
        if (stub) {
          try {
            const doRes = await stub.fetch(`https://fleet-memory/horarios-live${url.search}`);
            if (doRes.ok) {
              const data = await doRes.json();
              liveHorariosCache.set(cacheKey, { ts: nowMs, data });
              if (liveHorariosCache.size > 24) {
                const firstKey = liveHorariosCache.keys().next().value;
                if (firstKey) liveHorariosCache.delete(firstKey);
              }
              return jsonResponse({
                data,
                source: 'live-horarios-do',
                savedAt: nowMs
              });
            }
          } catch {
            // Fall through to stale/empty payload
          }
        }
        if (hit?.data) {
          return jsonResponse({
            data: hit.data,
            source: 'live-horarios-stale',
            degraded: true,
            savedAt: hit.ts
          });
        }
        return jsonResponse({
          data: {
            dayKey: getArgentinaDayKey(nowMs),
            calendarToday: getArgentinaCalendarDayIso(nowMs),
            availableDays: [],
            days: {},
            meta: {
              lastHorariosScanAt: 0,
              totalHorariosScans: 0,
              intervalMin: HORARIOS_LIVE_INTERVAL_MIN,
              anchorStops: HORARIOS_ANCHOR_STOPS.length
            }
          },
          source: 'live-horarios-empty',
          degraded: true,
          savedAt: nowMs
        });
      }

      if (pathname === '/api/flota-resumen' && request.method === 'GET') {
        const nowMs = Date.now();
        const wantLive = searchParams.get('live') === '1';
        if (!wantLive && flotaResumenCache.data && nowMs - flotaResumenCache.ts < FLOTA_RESUMEN_TTL_MS) {
          return jsonResponse({ data: flotaResumenCache.data, source: 'fleet-memory-edge', savedAt: flotaResumenCache.ts });
        }
        if (wantLive) {
          await Promise.race([
            runLiveCityHubSweep(env, ctx, nowMs).catch(() => []),
            new Promise((r) => setTimeout(r, 1800))
          ]);
        }
        if (flotaResumenCache.data && Date.now() - flotaResumenCache.ts < FLOTA_RESUMEN_TTL_MS) {
          return jsonResponse({ data: flotaResumenCache.data, source: 'fleet-memory-edge', savedAt: flotaResumenCache.ts });
        }
        const stub = getFleetStub(env);
        if (stub) {
          try {
            const doRes = await stub.fetch('https://fleet-memory/flota-resumen');
            if (!doRes.ok) throw new Error(`DO HTTP ${doRes.status}`);
            const data = await doRes.json();
            if (!Array.isArray(data?.lineas)) throw new Error('Invalid DO resumen payload');
            flotaResumenCache = { ts: Date.now(), data };
            return jsonResponse({ data, source: 'fleet-memory-do', savedAt: flotaResumenCache.ts });
          } catch {
            // Fall through to stale edge cache or in-memory fallback
          }
        }
        if (flotaResumenCache.data) {
          return jsonResponse({
            data: flotaResumenCache.data,
            source: 'fleet-memory-stale',
            degraded: true,
            savedAt: flotaResumenCache.ts
          });
        }
        const todayKey = getArgentinaDayKey(nowMs);
        const minTs = nowMs - ROSTER_RETENTION_MS;
        const byLine = new Map();
        const ensureLine = (cod, desc) => {
          if (!byLine.has(cod)) {
            byLine.set(cod, {
              codigoLinea: cod,
              descripcionLinea: desc || LINE_NAMES_BY_CODE[cod] || `L${cod}`,
              cochesHoy: 0,
              cochesSemana: 0,
              choferesHoy: 0,
              choferesSemana: 0,
              lastSeenAt: 0
            });
          }
          return byLine.get(cod);
        };
        for (const c of fallbackRosterCars.values()) {
          if (c.lastSeenAt < minTs) continue;
          const entry = ensureLine(c.codigoLinea, c.descripcionLinea);
          entry.cochesSemana += 1;
          if (c.lastDayKey === todayKey) entry.cochesHoy += 1;
          entry.lastSeenAt = Math.max(entry.lastSeenAt, c.lastSeenAt);
        }
        for (const d of fallbackRosterDrivers.values()) {
          if (d.lastSeenAt < minTs) continue;
          const entry = ensureLine(d.codigoLinea, d.descripcionLinea);
          entry.choferesSemana += 1;
          if (d.lastDayKey === todayKey) entry.choferesHoy += 1;
          entry.lastSeenAt = Math.max(entry.lastSeenAt, d.lastSeenAt);
        }
        const lineas = Array.from(byLine.values()).sort((a, b) =>
          a.descripcionLinea.localeCompare(b.descripcionLinea, 'es', { numeric: true })
        );
        return jsonResponse({
          data: {
            dayKey: todayKey,
            retentionDays: ROSTER_RETENTION_DAYS,
            meta: {
              ...fallbackRosterMeta,
              scanIntervalMin: CRON_SCAN_INTERVAL_MIN,
              fullCycleMin: CRON_FULL_CYCLE_MIN,
              retentionDays: ROSTER_RETENTION_DAYS
            },
            lineas
          },
          source: 'fleet-memory-mem',
          degraded: true,
          savedAt: nowMs
        });
      }

      if (pathname === '/api/flota' && request.method === 'GET') {
        const codLinea = Number(searchParams.get('codLinea'));
        if (!codLinea) return jsonResponse({ error: 'Falta codLinea' }, 400);
        const nowMs = Date.now();
        const todayKey = getArgentinaDayKey(nowMs);
        const dayKeyParam = String(searchParams.get('dayKey') || '').trim();
        const selectedDayKey = /^\d{4}-\d{2}-\d{2}$/.test(dayKeyParam) ? dayKeyParam : todayKey;
        const isTodayQuery = selectedDayKey === todayKey;
        const wantLive = searchParams.get('live') !== '0' && isTodayQuery;

        let liveLineUnits = [];
        if (wantLive) {
          const swept = await Promise.race([
            runLiveLineSweep(env, codLinea, nowMs).catch(() => []),
            new Promise((r) => setTimeout(() => r([]), 2800))
          ]);
          if (Array.isArray(swept)) liveLineUnits = swept.filter((u) => Number(u.codigoLinea) === codLinea);
        }

        const stub = getFleetStub(env);
        if (stub) {
          try {
            const qs = `codLinea=${encodeURIComponent(codLinea)}${
              /^\d{4}-\d{2}-\d{2}$/.test(dayKeyParam) ? `&dayKey=${encodeURIComponent(dayKeyParam)}` : ''
            }`;
            const doRes = await stub.fetch(`https://fleet-memory/flota?${qs}`);
            if (!doRes.ok) throw new Error(`DO HTTP ${doRes.status}`);
            const data = await doRes.json();
            if (!Array.isArray(data?.coches)) throw new Error('Invalid DO flota payload');
            // Overlay fresh 8.5s live SOAP positions in RAM so throttled SQLite writes never lag live UI
            if (isTodayQuery && liveLineUnits.length > 0 && Array.isArray(data?.coches)) {
              const liveByCoche = new Map();
              for (const lu of liveLineUnits) liveByCoche.set(String(lu.coche), lu);
              for (const c of data.coches) {
                const lu = liveByCoche.get(String(c.coche));
                if (!lu) continue;
                const luObsMs = parseGpsStampMs(lu.ultimaGps) || nowMs;
                if (luObsMs >= (c.lastSeenAt || 0)) {
                  if (Number.isFinite(lu.lat) && Number.isFinite(lu.lng)) {
                    c.lastLat = lu.lat;
                    c.lastLng = lu.lng;
                  }
                  if (lu.ultimaGps) c.lastGps = lu.ultimaGps;
                  if (lu.bandera) c.lastBandera = lu.bandera;
                  if (lu.stopId) c.lastStopId = lu.stopId;
                  if (lu.desvioRaw) {
                    c.lastDesvioRaw = lu.desvioRaw;
                    c.lastDesvioSec = Number(lu.desvioSec) || 0;
                  }
                  c.lastSeenAt = luObsMs;
                  c.vistoHoy = true;
                  c.enLineaAhora = true;
                }
              }
            }
            return jsonResponse({ data, source: 'fleet-memory-do', savedAt: Date.now() });
          } catch {
            // Fall through to in-memory fallback (marked degraded so client merges with IndexedDB!)
          }
        }
        const minTs = nowMs - ROSTER_RETENTION_MS;
        const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
        const coches = Array.from(fallbackRosterCars.values())
          .filter((c) => c.codigoLinea === codLinea && c.lastSeenAt >= minTs)
          .map((c) => ({
            ...c,
            vistoHoy: c.lastDayKey === todayKey,
            enLineaAhora: c.lastDayKey === todayKey && Number(c.lastSeenAt) >= activeCutoff
          }))
          .sort((a, b) => {
            if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
            if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
            if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
            return compareCocheIds(a.coche, b.coche);
          });
        const choferes = Array.from(fallbackRosterDrivers.values())
          .filter((d) => d.codigoLinea === codLinea && d.lastSeenAt >= minTs)
          .map((d) => ({
            ...d,
            vistoHoy: d.lastDayKey === todayKey,
            enLineaAhora: d.lastDayKey === todayKey && Number(d.lastSeenAt) >= activeCutoff
          }))
          .sort((a, b) => {
            if (a.enLineaAhora !== b.enLineaAhora) return a.enLineaAhora ? -1 : 1;
            if (a.vistoHoy !== b.vistoHoy) return a.vistoHoy ? -1 : 1;
            if (b.lastSeenAt !== a.lastSeenAt) return b.lastSeenAt - a.lastSeenAt;
            return a.choferNombre.localeCompare(b.choferNombre, 'es');
          });
        const todayTrips = Array.from(fallbackTrips.values())
          .filter((t) => Number(t.codigoLinea) === codLinea && t.dayKey === todayKey)
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        const dayTrips = isTodayQuery
          ? todayTrips
          : Array.from(fallbackTrips.values())
              .filter((t) => Number(t.codigoLinea) === codLinea && t.dayKey === selectedDayKey)
              .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
        return jsonResponse({
          data: {
            codigoLinea: codLinea,
            descripcionLinea: LINE_NAMES_BY_CODE[codLinea] || `L${codLinea}`,
            dayKey: todayKey,
            selectedDayKey,
            isHistoricalDay: !isTodayQuery,
            retentionDays: ROSTER_RETENTION_DAYS,
            daysWithData: [todayKey],
            meta: {
              ...fallbackRosterMeta,
              scanIntervalMin: CRON_SCAN_INTERVAL_MIN,
              fullCycleMin: CRON_FULL_CYCLE_MIN,
              retentionDays: ROSTER_RETENTION_DAYS
            },
            todayTrips,
            dayTrips,
            dayObs: [],
            coches,
            choferes
          },
          source: 'fleet-memory-mem',
          degraded: true,
          savedAt: nowMs
        });
      }

      if (pathname === '/api/flota-buscar' && request.method === 'GET') {
        const q = String(searchParams.get('q') || '').trim();
        if (q.length < 2) {
          return jsonResponse({ data: { dayKey: getArgentinaDayKey(), results: [] }, source: 'fleet-memory-do', savedAt: Date.now() });
        }
        const nowMs = Date.now();
        const normQ = normalizeDriverNameKey(q);
        const hit = flotaBuscarCache.get(normQ);
        if (hit && nowMs - hit.ts < FLOTA_BUSCAR_TTL_MS) {
          return jsonResponse({ data: hit.data, source: 'fleet-memory-edge', savedAt: hit.ts });
        }
        const stub = getFleetStub(env);
        if (stub) {
          try {
            const doRes = await stub.fetch(`https://fleet-memory/flota-buscar?q=${encodeURIComponent(q)}`);
            if (!doRes.ok) throw new Error(`DO HTTP ${doRes.status}`);
            const data = await doRes.json();
            if (!Array.isArray(data?.results)) throw new Error('Invalid DO buscar payload');
            if (flotaBuscarCache.size >= 80 && !flotaBuscarCache.has(normQ)) {
              const firstKey = flotaBuscarCache.keys().next().value;
              if (firstKey) flotaBuscarCache.delete(firstKey);
            }
            flotaBuscarCache.set(normQ, { ts: nowMs, data });
            return jsonResponse({ data, source: 'fleet-memory-do', savedAt: nowMs });
          } catch {
            // Fall through to stale cache or in-memory fallback
          }
        }
        if (hit?.data) {
          return jsonResponse({ data: hit.data, source: 'fleet-memory-stale', degraded: true, savedAt: hit.ts });
        }
        const todayKey = getArgentinaDayKey(nowMs);
        const results = [];
        for (const c of fallbackRosterCars.values()) {
          if (normalizeDriverNameKey(`${c.coche} ${c.descripcionLinea}`).includes(normQ)) {
            results.push({ type: 'coche', ...c, choferNombre: c.lastChoferNombre, choferLegajo: c.lastChoferLegajo, vistoHoy: c.lastDayKey === todayKey, enLineaAhora: c.lastDayKey === todayKey && nowMs - c.lastSeenAt < SIMULTANEOUS_ACTIVE_WINDOW_MS });
          }
        }
        for (const d of fallbackRosterDrivers.values()) {
          if (normalizeDriverNameKey(`${d.choferNombre} ${d.choferLegajo}`).includes(normQ)) {
            results.push({ type: 'chofer', ...d, coche: d.lastCoche, vistoHoy: d.lastDayKey === todayKey, enLineaAhora: d.lastDayKey === todayKey && nowMs - d.lastSeenAt < SIMULTANEOUS_ACTIVE_WINDOW_MS });
          }
        }
        return jsonResponse({ data: { dayKey: todayKey, results: results.slice(0, 12) }, source: 'fleet-memory-mem', degraded: true, savedAt: nowMs });
      }

      if (pathname === '/api/flota-activa' && request.method === 'GET') {
        const nowMs = Date.now();
        const todayKey = getArgentinaDayKey(nowMs);
        const wantLive = searchParams.get('live') !== '0';
        const stub = getFleetStub(env);
        const hasFreshDoCache = Boolean(flotaActivaDoCache.data && nowMs - flotaActivaDoCache.ts < FLOTA_ACTIVA_DO_TTL_MS);

        const [liveUnits, doData] = await Promise.all([
          wantLive ? runLiveCityHubSweep(env, ctx, nowMs).catch(() => []) : Promise.resolve([]),
          hasFreshDoCache
            ? Promise.resolve(flotaActivaDoCache.data)
            : stub
              ? stub
                  .fetch('https://fleet-memory/flota-activa')
                  .then((r) => (r.ok ? r.json() : null))
                  .then((d) => {
                    if (d && Array.isArray(d.units)) {
                      flotaActivaDoCache = { ts: Date.now(), data: d };
                      return d;
                    }
                    return flotaActivaDoCache.data || null;
                  })
                  .catch(() => flotaActivaDoCache.data || null)
              : Promise.resolve(flotaActivaDoCache.data || null)
        ]);

        const mergedByKey = new Map();
        const baseUnits = Array.isArray(doData?.units) ? doData.units : [];
        for (const u of baseUnits) {
          if (!u?.codigoLinea || !u?.coche) continue;
          mergedByKey.set(`${u.codigoLinea}:${u.coche}`, u);
        }

        // In-memory fallback if DO was unavailable
        if (baseUnits.length === 0 && !doData) {
          const activeCutoff = nowMs - SIMULTANEOUS_ACTIVE_WINDOW_MS;
          for (const u of fallbackUnits.values()) {
            if ((u.updatedAt || 0) < activeCutoff) continue;
            const lat = Number(u.lat);
            const lng = Number(u.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;
            mergedByKey.set(`${u.codigoLinea}:${u.coche}`, {
              codigoLinea: Number(u.codigoLinea),
              descripcionLinea: u.descripcionLinea || LINE_NAMES_BY_CODE[u.codigoLinea] || `L${u.codigoLinea}`,
              coche: u.coche,
              choferNombre: u.choferNombre || '',
              choferLegajo: u.choferLegajo || '',
              esAdaptado: Boolean(u.esAdaptado),
              bandera: u.bandera || '',
              lat,
              lng,
              desvioSec: Number(u.desvioSec) || 0,
              desvioRaw: u.desvioRaw || '',
              ultimaGps: u.ultimaGps || '',
              lastStopId: u.stopId || '',
              lastSeenAt: u.updatedAt || nowMs,
              enLineaAhora: true
            });
          }
        }

        // Overlay brand-new live hub SOAP positions (keeping fresher GPS timestamp & full gpsTrail per unit!)
        for (const lu of liveUnits) {
          const k = `${lu.codigoLinea}:${lu.coche}`;
          const prev = mergedByKey.get(k);
          const luGpsMs = parseGpsStampMs(lu.ultimaGps) || lu.lastSeenAt || 0;
          const prevGpsMs = prev ? parseGpsStampMs(prev.ultimaGps) || prev.lastSeenAt || 0 : 0;
          if (!prev || luGpsMs >= prevGpsMs) {
            const baseTrail = Array.isArray(prev?.gpsTrail) ? [...prev.gpsTrail] : [];
            if (Number.isFinite(lu.lat) && Number.isFinite(lu.lng) && luGpsMs > 0) {
              const lastPt = baseTrail[baseTrail.length - 1];
              if (!lastPt || luGpsMs > (Number(lastPt[2]) || 0)) {
                baseTrail.push([Number(lu.lat.toFixed(6)), Number(lu.lng.toFixed(6)), luGpsMs]);
              }
            }
            mergedByKey.set(k, {
              ...(prev || {}),
              ...lu,
              choferNombre: lu.choferNombre || prev?.choferNombre || '',
              choferLegajo: lu.choferLegajo || prev?.choferLegajo || '',
              esAdaptado: Boolean(lu.esAdaptado || prev?.esAdaptado),
              bandera: lu.bandera || prev?.bandera || '',
              desvioRaw: lu.desvioRaw || prev?.desvioRaw || '',
              desvioSec: lu.desvioRaw ? lu.desvioSec : prev?.desvioSec || 0,
              gpsTrail: baseTrail.slice(-6),
              liveFresh: true
            });
          }
        }

        // When live bidirectional 22-hub sweep succeeded, prune stale DO ghost buses whose real GPS > 15 min old
        const staleGhostCutoffMs = nowMs - 15 * 60 * 1000;
        const units = Array.from(mergedByKey.values())
          .filter((u) => {
            if (u.liveFresh || liveUnits.length === 0) return true;
            const gpsMs = parseGpsStampMs(u.ultimaGps) || 0;
            const refMs = gpsMs || Number(u.lastSeenAt) || 0;
            return refMs >= staleGhostCutoffMs;
          })
          .sort((a, b) => a.codigoLinea - b.codigoLinea || (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
        return jsonResponse({
          data: {
            dayKey: doData?.dayKey || todayKey,
            activeWindowMin: doData?.activeWindowMin || Math.round(SIMULTANEOUS_ACTIVE_WINDOW_MS / 60000),
            meta: doData?.meta || null,
            liveFreshCount: liveUnits.length,
            units
          },
          source: liveUnits.length > 0 ? (doData ? 'live-hubs+do' : 'live-hubs') : doData ? 'fleet-memory-do' : 'fleet-memory-mem',
          savedAt: Date.now()
        });
      }

      if (pathname === '/api/offline-bundle' && request.method === 'GET') {
        const nowMs = Date.now();
        if (offlineBundleCache.data && nowMs - offlineBundleCache.ts < OFFLINE_BUNDLE_TTL_MS) {
          return jsonResponse({
            data: offlineBundleCache.data,
            source: 'offline-bundle-edge',
            savedAt: offlineBundleCache.ts
          });
        }
        const stub = getFleetStub(env);
        if (stub) {
          try {
            if (!offlineBundleInFlight) {
              offlineBundleInFlight = stub
                .fetch('https://fleet-memory/offline-bundle')
                .then((r) => (r.ok ? r.json() : null))
                .finally(() => {
                  offlineBundleInFlight = null;
                });
            }
            const bundle = await offlineBundleInFlight;
            if (bundle && bundle.lines && Object.keys(bundle.lines).length > 0) {
              offlineBundleCache = { ts: Date.now(), data: bundle };
              return jsonResponse({
                data: bundle,
                source: 'offline-bundle-do',
                savedAt: offlineBundleCache.ts
              });
            }
          } catch {
            // Fall through to stale edge cache or empty fallback
          }
        }
        if (offlineBundleCache.data) {
          return jsonResponse({
            data: offlineBundleCache.data,
            source: 'offline-bundle-stale',
            degraded: true,
            savedAt: offlineBundleCache.ts
          });
        }
        const todayKey = getArgentinaDayKey(nowMs);
        return jsonResponse({
          data: {
            dayKey: todayKey,
            retentionDays: ROSTER_RETENTION_DAYS,
            activeWindowMin: Math.round(SIMULTANEOUS_ACTIVE_WINDOW_MS / 60000),
            meta: null,
            resumen: { dayKey: todayKey, retentionDays: ROSTER_RETENTION_DAYS, meta: null, lineas: [] },
            activeUnits: [],
            lines: {}
          },
          source: 'offline-bundle-empty',
          degraded: true,
          savedAt: nowMs
        });
      }

      if (pathname === '/api/fleet-memory' && request.method === 'GET') {
        const nowMs = Date.now();
        const memKey = url.search || '?default';
        const hit = fleetMemoryCache.get(memKey);
        if (hit && nowMs - hit.ts < FLEET_MEMORY_TTL_MS) {
          return jsonResponse({ data: hit.data, source: 'fleet-memory-edge', savedAt: hit.ts });
        }
        const stub = getFleetStub(env);
        if (stub) {
          try {
            const doRes = await stub.fetch(`https://fleet-memory/query${url.search}`);
            if (!doRes.ok) throw new Error(`DO HTTP ${doRes.status}`);
            const data = await doRes.json();
            if (!Array.isArray(data?.trips) || !Array.isArray(data?.units)) throw new Error('Invalid DO query payload');
            if (fleetMemoryCache.size >= 60 && !fleetMemoryCache.has(memKey)) {
              const firstKey = fleetMemoryCache.keys().next().value;
              if (firstKey) fleetMemoryCache.delete(firstKey);
            }
            fleetMemoryCache.set(memKey, { ts: nowMs, data });
            return jsonResponse({ data, source: 'fleet-memory-do', savedAt: nowMs });
          } catch {
            // Fall through to stale cache or in-memory fallback
          }
        }
        if (hit?.data) {
          return jsonResponse({ data: hit.data, source: 'fleet-memory-stale', degraded: true, savedAt: hit.ts });
        }
        const dayKey = getArgentinaDayKey();
        const rawLineas = searchParams.get('lineas') || searchParams.get('codLinea') || '';
        const filterSet = new Set(
          rawLineas
            .split(',')
            .map((n) => Number(n.trim()))
            .filter((n) => Number.isInteger(n) && n > 0)
        );
        const trips = Array.from(fallbackTrips.values()).filter(
          (t) => t.dayKey === dayKey && (filterSet.size === 0 || filterSet.has(t.codigoLinea))
        );
        const units = Array.from(fallbackUnits.values()).filter(
          (u) => filterSet.size === 0 || filterSet.has(u.codigoLinea)
        );
        const stopIdParam = String(searchParams.get('idParada') || '').trim().toUpperCase();
        const stopSnapshot = stopIdParam ? fallbackStops.get(stopIdParam) || null : null;
        return jsonResponse({
          data: { dayKey, stopSnapshot, trips, units },
          source: 'fleet-memory-mem',
          degraded: true,
          savedAt: Date.now()
        });
      }

      if (pathname === '/api/fleet-seen' && request.method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const entries = Array.isArray(body.entries) ? body.entries.slice(0, 60) : [];
        const dayKey = String(body.dayKey || getArgentinaDayKey()).slice(0, 10);
        const nowMs = Date.now();

        for (const e of entries) {
          const cod = Number(e.codigoLinea ?? body.codigoLinea);
          const tripKey = String(e.tripKey || '').trim();
          const coche = String(e.coche || '').trim();
          if (!cod || !tripKey || !coche) continue;
          const rec = {
            dayKey,
            codigoLinea: cod,
            tripKey,
            turnoHora: String(e.turnoHora || '').trim(),
            coche,
            choferNombre: String(e.choferNombre || '').trim(),
            choferLegajo: String(e.choferLegajo || '').trim(),
            choferRaw: String(e.choferRaw || '').trim(),
            esAdaptado: Boolean(e.esAdaptado),
            desvioSec: Number.isFinite(Number(e.desvioSec)) ? Math.round(Number(e.desvioSec)) : 0,
            desvioRaw: String(e.desvioRaw || '').trim(),
            ultimaGps: String(e.ultimaGps || '').trim(),
            lat: Number.isFinite(Number(e.lat)) ? Number(e.lat) : null,
            lng: Number.isFinite(Number(e.lng)) ? Number(e.lng) : null,
            stopId: String(e.stopId || '').trim().toUpperCase(),
            updatedAt: nowMs
          };
          fallbackTrips.set(`${dayKey}:${cod}:${tripKey}`, rec);
          fallbackUnits.set(`${cod}:${coche}`, { ...rec, bandera: String(e.bandera || '').trim() });
          upsertFallbackRosterUnit({ ...rec, bandera: String(e.bandera || '').trim() }, nowMs, dayKey);
        }

        const stub = getFleetStub(env);
        if (stub && entries.length > 0) {
          try {
            const doRes = await stub.fetch('https://fleet-memory/record-trips', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ dayKey, codigoLinea: body.codigoLinea, entries })
            });
            const saved = await doRes.json();
            fleetMemoryCache.clear();
            return jsonResponse({ ok: true, ...saved, storage: 'durable-object-sqlite' });
          } catch (err) {
            return jsonResponse({ ok: true, count: entries.length, storage: 'memory', warn: err.message });
          }
        }
        return jsonResponse({ ok: true, count: entries.length, storage: 'memory' });
      }

      if (pathname === '/api/bootstrap') {
        const lineas = await getLineas();
        return jsonResponse({
          pilotStop: PILOT_STOP,
          quickStops: QUICK_STOPS,
          hubs: CORRIENTES_HUBS,
          lineas,
          source: 'smartmovepro-soap'
        });
      }

      if (pathname === '/api/lineas') {
        const data = await getLineas();
        return jsonResponse({ data, source: 'smartmovepro-soap', savedAt: Date.now() });
      }

      if (pathname === '/api/calles') {
        const codLinea = Number(searchParams.get('codLinea'));
        if (!codLinea) return jsonResponse({ error: 'Falta codLinea' }, 400);
        const res = await soapRequest(
          'RecuperarCallesPrincipalPorLinea',
          `<usuario i:type="d:string">${SOAP_USER}</usuario>
           <clave i:type="d:string">${SOAP_PASS}</clave>
           <codigoLineaParada i:type="d:int">${codLinea}</codigoLineaParada>
           <isSubLinea i:type="d:boolean">false</isSubLinea>`
        );
        const data = (res?.calles || []).map((c) => ({
          codigo: Number(c.Codigo),
          descripcion: String(c.Descripcion || '').trim()
        }));
        return jsonResponse({ data, source: 'smartmovepro-soap', savedAt: Date.now() });
      }

      if (pathname === '/api/intersecciones') {
        const codLinea = Number(searchParams.get('codLinea'));
        const codCalle = Number(searchParams.get('codCalle'));
        if (!codLinea || !codCalle) return jsonResponse({ error: 'Faltan parámetros' }, 400);
        const res = await soapRequest(
          'RecuperarInterseccionPorLineaYCalle',
          `<usuario i:type="d:string">${SOAP_USER}</usuario>
           <clave i:type="d:string">${SOAP_PASS}</clave>
           <codigoLineaParada i:type="d:int">${codLinea}</codigoLineaParada>
           <codigoCalle i:type="d:int">${codCalle}</codigoCalle>
           <isSubLinea i:type="d:boolean">false</isSubLinea>`
        );
        const data = (res?.calles || []).map((i) => ({
          codigo: Number(i.Codigo),
          descripcion: String(i.Descripcion || '').trim()
        }));
        return jsonResponse({ data, source: 'smartmovepro-soap', savedAt: Date.now() });
      }

      if (pathname === '/api/paradas') {
        const codLinea = Number(searchParams.get('codLinea'));
        const codCalle = Number(searchParams.get('codCalle'));
        const codInterseccion = Number(searchParams.get('codInterseccion'));
        if (!codLinea || !codCalle || !codInterseccion) return jsonResponse({ error: 'Faltan parámetros' }, 400);
        const res = await soapRequest(
          'RecuperarParadasPorLineaCalleEInterseccion',
          `<usuario i:type="d:string">${SOAP_USER}</usuario>
           <clave i:type="d:string">${SOAP_PASS}</clave>
           <codigoLinea i:type="d:int">${codLinea}</codigoLinea>
           <codigoCalle i:type="d:int">${codCalle}</codigoCalle>
           <codigoInterseccion i:type="d:int">${codInterseccion}</codigoInterseccion>
           <isSublinea i:type="d:boolean">false</isSublinea>
           <isInteligente i:type="d:boolean">false</isInteligente>`
        );
        const data = (res?.paradas || []).map((p) => ({
          codigo: String(p.Codigo || ''),
          identificador: String(p.Identificador || '').trim(),
          descripcion: String(p.Descripcion || '').trim(),
          callePrincipal: p.CallePrincipal || '',
          calleInterseccion: p.CalleInterseccion || '',
          latitud: p.Latitud || null,
          longitud: p.Longitud || null,
          lineas: p.Lineas || ''
        }));
        return jsonResponse({ data, source: 'smartmovepro-soap', savedAt: Date.now() });
      }

      if (pathname === '/api/paradas-cercanas') {
        const lat = Number(searchParams.get('lat'));
        const lng = Number(searchParams.get('lng'));
        if (Number.isNaN(lat) || Number.isNaN(lng)) return jsonResponse({ error: 'Faltan lat/lng' }, 400);
        const res = await soapRequest(
          'RecuperarParadasMasCercanasPorLocalidadProvinciaPais',
          `<usuario i:type="d:string">${SOAP_USER}</usuario>
           <clave i:type="d:string">${SOAP_PASS}</clave>
           <latitud i:type="d:double">${lat}</latitud>
           <longitud i:type="d:double">${lng}</longitud>
           <listaCodigosEmpresa i:type="d:string">${CORRIENTES_EMPRESAS}</listaCodigosEmpresa>
           <descripcionProvincia i:type="d:string">CORRIENTES</descripcionProvincia>
           <descripcionPais i:type="d:string">ARGENTINA</descripcionPais>
           <isInteligente i:type="d:boolean">false</isInteligente>`
        );
        const data = (res?.paradas || []).map((p) => ({
          codigo: String(p.Codigo || ''),
          identificador: String(p.Identificador || '').trim(),
          descripcion: String(p.Descripcion || '').trim(),
          callePrincipal: p.CallePrincipal || '',
          calleInterseccion: p.CalleInterseccion || '',
          latitud: p.Latitud ? String(p.Latitud) : null,
          longitud: p.Longitud ? String(p.Longitud) : null,
          lineas: p.Lineas || ''
        }));
        return jsonResponse({ data, source: 'smartmovepro-soap', savedAt: Date.now() });
      }

      if (pathname === '/api/recorridos') {
        const codLinea = Number(searchParams.get('codLinea'));
        if (!codLinea) return jsonResponse({ error: 'Falta codLinea' }, 400);
        const [recRes, stopsRes] = await Promise.all([
          soapRequest(
            'RecuperarRecorridoParaMapaAbrevYAmpliPorEntidadYLinea',
            `<usuario i:type="d:string">${SOAP_USER}</usuario>
             <clave i:type="d:string">${SOAP_PASS}</clave>
             <codigoLineaParada i:type="d:int">${codLinea}</codigoLineaParada>
             <isSublinea i:type="d:boolean">false</isSublinea>`
          ),
          soapRequest(
            'RecuperarParadasCompletoPorLinea',
            `<usuario i:type="d:string">${SOAP_USER}</usuario>
             <clave i:type="d:string">${SOAP_PASS}</clave>
             <codigoLineaParada i:type="d:int">${codLinea}</codigoLineaParada>
             <isSublinea i:type="d:boolean">false</isSublinea>
             <isInteligente i:type="d:boolean">false</isInteligente>`
          ).catch(() => ({ paradas: {} }))
        ]);

        const grouped = new Map();
        for (const pt of recRes?.puntos || []) {
          const key = pt.AbreviaturaBanderaSMP || pt.Descripcion || 'RUTA';
          if (!grouped.has(key)) {
            const parts = String(pt.Descripcion || '').split(';');
            grouped.set(key, {
              abreviaturaBanderaSMP: parts[2] || parts[1] || key,
              abreviaturaGit: key,
              descripcion: pt.Descripcion || key,
              puntos: [],
              paradas: []
            });
          }
          grouped.get(key).puntos.push({
            latitud: pt.Latitud,
            longitud: pt.Longitud,
            isPuntoDePaso: Boolean(pt.IsPuntoPaso)
          });
        }
        const paradasByGit = stopsRes?.paradas || {};
        for (const [gitKey, routeObj] of grouped.entries()) {
          routeObj.paradas = (paradasByGit[gitKey] || []).map((s) => ({
            codigo: s.Codigo,
            identificador: s.Identificador,
            descripcion: s.Descripcion,
            abreviaturaBandera: s.AbreviaturaBandera,
            latitudParada: s.LatitudParada,
            longitudParada: s.LongitudParada
          }));
        }
        return jsonResponse({ data: Array.from(grouped.values()), source: 'smartmovepro-soap', savedAt: Date.now() });
      }

      if (pathname === '/api/banderas') {
        const idParada = String(searchParams.get('idParada') || PILOT_STOP.id).trim().toUpperCase();
        const res = await soapRequest(
          'RecuperarBanderasAsociadasAParada',
          `<usuario i:type="d:string">${SOAP_USER}</usuario>
           <clave i:type="d:string">${SOAP_PASS}</clave>
           <identificadorParada i:type="d:string">${escapeXml(idParada)}</identificadorParada>
           <codigoAplicacion i:type="d:int">${SOAP_APP_CODE}</codigoAplicacion>`
        );
        return jsonResponse({ data: res?.banderas || [], source: 'smartmovepro-soap', savedAt: Date.now() });
      }

      if (pathname === '/api/horarios') {
        const stopId = String(searchParams.get('idParada') || '').trim().toUpperCase();
        const lineNum = Number(searchParams.get('codLinea'));
        const tipoDia = String(searchParams.get('tipoDia') || 'auto').trim().toLowerCase();
        if (!stopId || !lineNum) {
          return jsonResponse({ error: 'Faltan parámetros idParada o codLinea' }, 400);
        }

        const nowArt = new Date(Date.now() - 3 * 3600 * 1000);
        const pad = (n) => String(n).padStart(2, '0');
        const getTipo = (dow, iso = '') => tipoForDayKeyAndDow(iso, dow);
        const isoOf = (dt) => `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
        const dayStartUtcMs = Date.UTC(nowArt.getUTCFullYear(), nowArt.getUTCMonth(), nowArt.getUTCDate(), 0, 0, 0);
        const todayTipo = getTipo(nowArt.getUTCDay(), isoOf(nowArt));
        const requestedTipo = tipoDia === 'auto' ? todayTipo : tipoDia;

        let targetOffset = null;
        if (requestedTipo === 'hoy') {
          targetOffset = 0;
        } else {
          for (const offset of [1, 2]) {
            const d = new Date(dayStartUtcMs + offset * 86400 * 1000);
            if (getTipo(d.getUTCDay(), isoOf(d)) === requestedTipo) {
              targetOffset = offset;
              break;
            }
          }
          if (targetOffset === null && requestedTipo === todayTipo) {
            targetOffset = 0;
          }
        }

        if (targetOffset === null) {
          const labelMap = { habil: 'Lun–Vie', vacaciones: 'Vacaciones', sabado: 'Sábado', domingo: 'Domingo' };
          return jsonResponse({
            data: {
              idParada: stopId,
              codigoLinea: lineNum,
              tipoDia: requestedTipo,
              available: false,
              partial: false,
              horarios: [],
              frecuenciaMin: null,
              mensaje: `SmartMovePro habilita la programación de ${labelMap[requestedTipo] || requestedTipo} con hasta 48h de anticipación.`
            },
            source: 'smartmovepro-soap',
            savedAt: Date.now()
          });
        }

        const targetDate = new Date(dayStartUtcMs + targetOffset * 86400 * 1000);
        const dateIsoPrefix = `${targetDate.getUTCFullYear()}-${pad(targetDate.getUTCMonth() + 1)}-${pad(targetDate.getUTCDate())}`;

        const windows = [];
        if (targetOffset === 0) {
          let curMs = nowArt.getTime() + 2 * 60 * 1000;
          const endOfTodayMs = dayStartUtcMs + 23 * 3600 * 1000 + 59 * 60 * 1000 + 59 * 1000;
          while (curMs < endOfTodayMs) {
            const nextMs = Math.min(endOfTodayMs, curMs + 119 * 60 * 1000);
            const s = new Date(curMs);
            const e = new Date(nextMs);
            windows.push([
              `${dateIsoPrefix}T${pad(s.getUTCHours())}:${pad(s.getUTCMinutes())}:${pad(s.getUTCSeconds())}`,
              `${dateIsoPrefix}T${pad(e.getUTCHours())}:${pad(e.getUTCMinutes())}:${pad(e.getUTCSeconds())}`
            ]);
            curMs = nextMs + 1000;
          }
        } else {
          for (let h = 0; h < 24; h += 2) {
            windows.push([`${dateIsoPrefix}T${pad(h)}:00:00`, `${dateIsoPrefix}T${pad(h + 1)}:59:59`]);
          }
        }

        const results = await Promise.all(
          windows.map(([desde, hasta]) =>
            soapRequest(
              'RecuperarHorariosProgramadosPorLineaParada',
              `<usuario i:type="d:string">${SOAP_USER}</usuario>
               <clave i:type="d:string">${SOAP_PASS}</clave>
               <identificadorParada i:type="d:string">${escapeXml(stopId)}</identificadorParada>
               <codigoLineaParada i:type="d:int">${lineNum}</codigoLineaParada>
               <fechaHoraDesde i:type="d:dateTime">${desde}</fechaHoraDesde>
               <fechaHoraHasta i:type="d:dateTime">${hasta}</fechaHoraHasta>`
            ).catch(() => null)
          )
        );

        const seen = new Set();
        const horarios = [];
        const ingestEntries = [];
        for (const r of results) {
          const list = Array.isArray(r?.HorariossProgramados)
            ? r.HorariossProgramados
            : Array.isArray(r?.HorariosProgramados)
              ? r.HorariosProgramados
              : [];
          for (const item of list) {
            const rawPaso = String(item.HoraPaso || '').trim();
            const parsed = parseSoapHoraPasoToServiceEntry(rawPaso, dateIsoPrefix);
            if (!parsed) continue;
            const bandera = String(item.DescripcionBandera || '').trim();
            const dedupKey = `${parsed.horaPaso}|${bandera}`;
            if (seen.has(dedupKey)) continue;
            seen.add(dedupKey);
            const hhmm = parsed.horaPaso.slice(0, 5);
            const [hh = '0', mm = '0'] = hhmm.split(':');
            horarios.push({
              codigoLinea: Number(item.CodigoLinea) || lineNum,
              identificadorParada: item.IdentificadorParada || stopId,
              bandera,
              horaPaso: rawPaso || `${dateIsoPrefix} ${parsed.horaPaso}`,
              hora: hhmm,
              minuteOfDay: parseInt(hh, 10) * 60 + parseInt(mm, 10)
            });
            ingestEntries.push({
              dayKey: parsed.dayKey,
              codigoLinea: lineNum,
              stopId,
              horaPaso: parsed.horaPaso,
              bandera
            });
          }
        }

        // Preserve earlier schedules from the same day that SOAP no longer returns once elapsed
        const stub = getFleetStub(env);
        if (stub) {
          if (targetOffset === 0) {
            try {
              const serviceDayKey = getArgentinaDayKey();
              const histRes = await stub.fetch(
                `https://fleet-memory/horarios-live?dayKey=${encodeURIComponent(serviceDayKey)}&codLinea=${lineNum}&idParada=${encodeURIComponent(stopId)}`
              );
              if (histRes.ok) {
                const histJson = await histRes.json();
                const storedList = histJson?.days?.[serviceDayKey]?.lineas?.[String(lineNum)]?.stops?.[stopId] || [];
                for (const raw of storedList) {
                  const [horaPaso, ...bandParts] = String(raw).split('|');
                  const bandera = bandParts.join('|');
                  const dedupKey = `${horaPaso}|${bandera}`;
                  if (!horaPaso || seen.has(dedupKey)) continue;
                  seen.add(dedupKey);
                  const hhmm = horaPaso.slice(0, 5);
                  const [hh = '0', mm = '0'] = hhmm.split(':');
                  horarios.push({
                    codigoLinea: lineNum,
                    identificadorParada: stopId,
                    bandera,
                    horaPaso: `${serviceDayKey} ${horaPaso}`,
                    hora: hhmm,
                    minuteOfDay: parseInt(hh, 10) * 60 + parseInt(mm, 10)
                  });
                }
              }
            } catch {
              // Non-fatal
            }
          }
          if (ingestEntries.length > 0) {
            const persistTask = stub
              .fetch('https://fleet-memory/horarios-ingest', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  entries: ingestEntries,
                  windows: [],
                  passiveOnly: true,
                  scannedAt: Date.now()
                })
              })
              .catch(() => null);
            if (ctx?.waitUntil) ctx.waitUntil(persistTask);
            else await persistTask;
          }
        }

        horarios.sort((a, b) => a.minuteOfDay - b.minuteOfDay);

        const diffs = [];
        for (let i = 1; i < horarios.length; i++) {
          const d = horarios[i].minuteOfDay - horarios[i - 1].minuteOfDay;
          if (d >= 2 && d <= 90) diffs.push(d);
        }
        diffs.sort((a, b) => a - b);
        const frecuenciaMin = diffs.length > 0 ? diffs[Math.floor(diffs.length / 2)] : null;

        return jsonResponse({
          data: {
            idParada: stopId,
            codigoLinea: lineNum,
            tipoDia: requestedTipo === 'hoy' ? todayTipo : requestedTipo,
            fechaConsultada: dateIsoPrefix,
            available: true,
            partial: targetOffset === 0 && horarios.length === 0,
            horarios,
            frecuenciaMin
          },
          source: 'smartmovepro-soap',
          savedAt: Date.now()
        });
      }

      if (pathname === '/api/arribos' || pathname === '/api/arribos-linea') {
        const stopId = String(searchParams.get('idParada') || PILOT_STOP.id).trim().toUpperCase();
        const rawCode = String(searchParams.get('codLinea') || '000').trim();
        const lineCode = !rawCode || rawCode === '0' ? '000' : rawCode;

        const skipCorridor = searchParams.get('skipCorridor') === '1';
        const hintLinea = Number(searchParams.get('hintLinea')) || 0;

        const getCachedLineBranches = async (lineNum) => {
          if (!lineNum) return [];
          const now = Date.now();
          const hit = LINE_STOPS_CACHE.get(lineNum);
          if (hit && now - hit.ts < LINE_STOPS_TTL_MS) return hit.branches;
          const stopsRes = await soapRequest(
            'RecuperarParadasCompletoPorLinea',
            `<usuario i:type="d:string">${SOAP_USER}</usuario>
             <clave i:type="d:string">${SOAP_PASS}</clave>
             <codigoLineaParada i:type="d:int">${lineNum}</codigoLineaParada>
             <isSublinea i:type="d:boolean">false</isSublinea>
             <isInteligente i:type="d:boolean">false</isInteligente>`
          ).catch(() => ({ paradas: {} }));
          const branches = Object.values(stopsRes?.paradas || {}).filter((arr) => Array.isArray(arr) && arr.length > 0);
          if (branches.length > 0) {
            if (LINE_STOPS_CACHE.size > 60) LINE_STOPS_CACHE.delete(LINE_STOPS_CACHE.keys().next().value);
            LINE_STOPS_CACHE.set(lineNum, { ts: now, branches });
          }
          return branches;
        };

        const fetchProbeStopCached = async (sid, lcode, zone) => {
          const pKey = `${sid}:${lcode}`;
          const now = Date.now();
          const hit = PROBE_ARRIBOS_CACHE.get(pKey);
          if (hit && now - hit.ts < PROBE_ARRIBOS_TTL_MS) {
            return { stopId: sid, zone, arribos: hit.arribos, cached: true };
          }
          try {
            const r = await fetchOneStop(sid, lcode);
            const arr = r.arribos || [];
            if (PROBE_ARRIBOS_CACHE.size > 250) PROBE_ARRIBOS_CACHE.delete(PROBE_ARRIBOS_CACHE.keys().next().value);
            PROBE_ARRIBOS_CACHE.set(pKey, { ts: Date.now(), arribos: arr });
            return { stopId: sid, zone, arribos: arr, cached: false };
          } catch {
            return { stopId: sid, zone, arribos: [], cached: false };
          }
        };

        // ── Mode 1: Single-line full Corridor Radar (/api/arribos-linea) ──
        // ALWAYS probes strategic stops BEFORE (upstream), AFTER (downstream up to cabecera),
        // and OPPOSITE leg in parallel (<= 8 probes, 18s edge-cached) regardless of base arribo count!
        if (pathname === '/api/arribos-linea' && lineCode !== '000' && !skipCorridor) {
          const lineNum = Number(lineCode);
          const [basePayload, branches] = await Promise.all([
            fetchOneStop(stopId, lineCode),
            getCachedLineBranches(lineNum)
          ]);

          const probes = selectStrategicCorridorProbes(branches, stopId, { maxDown: 3, maxUp: 3, maxOpp: 2 });
          const probeResults = await Promise.all(
            probes.map((p) => fetchProbeStopCached(p.stopId, lineCode, p.zone))
          );

          const parseMin = (txt) => {
            const l = String(txt || '').toLowerCase();
            if (l.includes('arriband') || l.includes('llegand')) return 0.5;
            const m = l.match(/(\d+)/);
            return m ? parseInt(m[1], 10) : null;
          };

          // Keep the EARLIEST arrival per coche in `fleet` for accurate probe delta propagation,
          // and preserve genuine later-lap entries from SmartMovePro (`esSiguienteVuelta: true`)
          // so a 2nd lap NEVER overwrites or erases the imminent 1st arrival of the same bus!
          const fleet = new Map();
          const extraNextLaps = [];
          const sortedBase = [...basePayload.arribos].sort(
            (a, b) => (parseMin(a.tiempoRestanteArribo) ?? 999) - (parseMin(b.tiempoRestanteArribo) ?? 999)
          );
          for (const a of sortedBase) {
            const cid = a.identificadorCoche || `${a.latitud},${a.longitud}`;
            const etaMin = parseMin(a.tiempoRestanteArribo);
            if (!fleet.has(cid)) {
              fleet.set(cid, {
                arribo: { ...a, esExtendido: false, viaParada: null, esSiguienteVuelta: false },
                etaMin
              });
            } else {
              const prevEta = fleet.get(cid).etaMin;
              if (etaMin !== null && prevEta !== null && etaMin - prevEta >= 20) {
                extraNextLaps.push({
                  arribo: { ...a, esExtendido: false, viaParada: null, esSiguienteVuelta: true },
                  etaMin
                });
              }
            }
          }

          // Build earliest downstream ETA per coche to reject already-passed buses heading AWAY past stopId
          const downstreamMinByCid = new Map();
          for (const pr of probeResults) {
            if (pr.zone !== 'downstream') continue;
            for (const a of pr.arribos) {
              const cid = a.identificadorCoche || `${a.latitud},${a.longitud}`;
              const dMin = parseMin(a.tiempoRestanteArribo);
              if (dMin === null) continue;
              const prev = downstreamMinByCid.get(cid);
              if (prev === undefined || dMin < prev) downstreamMinByCid.set(cid, dMin);
            }
          }

          // Use ONLY upstream + opposite probes for `esExtendido` approaching-fleet discovery
          // (downstream probes are strictly for early-passed ghost suppression & corridorFleet X-ray!)
          const approachingProbes = probeResults
            .filter((pr) => pr.zone === 'upstream' || pr.zone === 'opposite')
            .map((pr) => {
              const byCid = new Map();
              for (const a of pr.arribos) {
                const cid = a.identificadorCoche || `${a.latitud},${a.longitud}`;
                const pMin = parseMin(a.tiempoRestanteArribo);
                const cur = byCid.get(cid);
                if (!cur || (pMin !== null && (cur.pMin === null || pMin < cur.pMin))) {
                  byCid.set(cid, { arribo: a, pMin });
                }
              }
              return { stopId: pr.stopId, zone: pr.zone, items: Array.from(byCid.entries()) };
            });

          for (let pass = 0; pass < 4; pass++) {
            let added = false;
            for (const pr of approachingProbes) {
              const deltas = [];
              for (const [cid, { pMin }] of pr.items) {
                if (fleet.has(cid) && pMin !== null && fleet.get(cid).etaMin !== null) {
                  const d = fleet.get(cid).etaMin - pMin;
                  if (d >= 0 && d <= 100) deltas.push(d);
                }
              }
              if (deltas.length === 0) continue;
              deltas.sort((a, b) => a - b);
              const travelDelta = deltas[Math.floor(deltas.length / 2)];

              for (const [cid, { arribo: a, pMin }] of pr.items) {
                if (!fleet.has(cid) && pMin !== null) {
                  const estMin = Math.max(1, Math.round(pMin + travelDelta));
                  // Never inject a bus that reaches a downstream stop (strictly AFTER stopId) earlier
                  // than stopId or this probe — that proves it already passed stopId and is going away!
                  const downMin = downstreamMinByCid.get(cid);
                  if (downMin !== undefined && (downMin <= pMin + 2 || downMin < estMin - 2)) continue;
                  fleet.set(cid, {
                    arribo: {
                      ...a,
                      tiempoRestanteArribo: `${estMin} min. est.`,
                      descripcionBandera:
                        pr.zone === 'opposite'
                          ? a.descripcionBandera || sortedBase[0]?.descripcionBandera
                          : sortedBase[0]?.descripcionBandera || a.descripcionBandera,
                      latitudParada: String(basePayload.stopCoords?.lat ?? ''),
                      longitudParada: String(basePayload.stopCoords?.lng ?? ''),
                      esExtendido: true,
                      viaParada: pr.stopId,
                      esSiguienteVuelta: false
                    },
                    etaMin: estMin
                  });
                  added = true;
                }
              }
            }
            if (!added) break;
          }

          const merged = [...fleet.values(), ...extraNextLaps]
            .sort((a, b) => (a.etaMin ?? 999) - (b.etaMin ?? 999))
            .map((x) => x.arribo);

          // Full corridor X-ray: every unique live unit seen upstream, at stopId, downstream, or opposite leg
          const corridorFleet = buildCorridorFleet(merged, probeResults);

          if (ctx?.waitUntil) {
            ctx.waitUntil(recordObservedUnits(env, corridorFleet.length > 0 ? corridorFleet : merged, stopId, basePayload.stopCoords));
          }
          return jsonResponse({
            data: {
              ...basePayload,
              arribos: merged,
              corridorFleet,
              corridorProbeCount: probes.length,
              extendedCount: merged.filter((x) => x.esExtendido).length,
              fullFleet: true
            },
            source: 'smartmovepro-soap',
            savedAt: Date.now()
          });
        }

        // ── Mode 2: Multi-line ("Todas") Corridor Radar (/api/arribos?codLinea=000) ──
        // Fires 2 lightweight parallel probes (1 anterior + 1 siguiente along the avenue with codLinea=000,
        // 18s cached) giving instant upstream/downstream X-ray for ALL lines sharing this stop at once!
        const basePayload = await fetchOneStop(stopId, lineCode);
        let corridorFleet = [];
        let corridorProbeCount = 0;

        if (!skipCorridor && lineCode === '000') {
          const anchorLine = hintLinea || Number(basePayload.arribos[0]?.codigoLinea) || 0;
          if (anchorLine > 0) {
            const branches = await getCachedLineBranches(anchorLine);
            const probes = selectStrategicCorridorProbes(branches, stopId, { maxDown: 1, maxUp: 1, maxOpp: 0 });
            if (probes.length > 0) {
              const probeResults = await Promise.all(
                probes.map((p) => fetchProbeStopCached(p.stopId, '000', p.zone))
              );
              corridorFleet = buildCorridorFleet(basePayload.arribos, probeResults);
              corridorProbeCount = probes.length;
            }
          }
        }

        if (ctx?.waitUntil) {
          const toRecord = corridorFleet.length > 0 ? corridorFleet : basePayload.arribos;
          ctx.waitUntil(recordObservedUnits(env, toRecord, stopId, basePayload.stopCoords));
        }
        return jsonResponse({
          data: {
            ...basePayload,
            corridorFleet,
            corridorProbeCount
          },
          source: 'smartmovepro-soap',
          savedAt: Date.now()
        });
      }

      return jsonResponse({ error: 'Endpoint no encontrado' }, 404);
    } catch (err) {
      return jsonResponse({ error: 'Error conectando con SWParadas.asmx', detail: err.message }, 502);
    }
  },

  async scheduled(event, env, ctx) {
    const ts = event?.scheduledTime || Date.now();
    const task = (async () => {
      try {
        await runScheduledFleetScan(env, ts);
      } catch {
        // Non-fatal: always continue to live SOAP timetable scanner
      }
      try {
        await runScheduledHorariosScan(env, ts);
      } catch {
        // Non-fatal
      }
    })();
    if (ctx?.waitUntil) {
      ctx.waitUntil(task);
    } else {
      await task;
    }
  }
};
