/**
 * Formateador unificado de nombres de calles, paradas, banderas, duraciones
 * y precisión de horarios programados (HH:MM redondeado vs. HH:MM:SS exacto).
 *
 * REGLA ESTRICTA: los nombres de CHOFERES NO pasan por este formateador
 * (se conservan SIEMPRE en MAYÚSCULAS y sin comas).
 */

const STORAGE_SCHED_TIME_FMT_KEY = 'directgps_sched_time_fmt_v1'; // 'mm' | 'ss'
let cachedSchedTimeFmt = null;

export function getScheduleTimePrecision() {
  if (cachedSchedTimeFmt === 'mm' || cachedSchedTimeFmt === 'ss') return cachedSchedTimeFmt;
  try {
    if (typeof localStorage !== 'undefined') {
      const v = String(localStorage.getItem(STORAGE_SCHED_TIME_FMT_KEY) || '').trim();
      if (v === 'mm' || v === 'ss') {
        cachedSchedTimeFmt = v;
        return v;
      }
    }
  } catch {
    // ignore
  }
  cachedSchedTimeFmt = 'mm';
  return 'mm';
}

export function setScheduleTimePrecision(mode) {
  const clean = mode === 'ss' ? 'ss' : 'mm';
  cachedSchedTimeFmt = clean;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_SCHED_TIME_FMT_KEY, clean);
    }
  } catch {
    // ignore
  }
  return clean;
}

/**
 * Formatea segundos del día de servicio en `HH:MM` (redondeado al minuto) o `HH:MM:SS` exacto
 * según la preferencia elegida por el usuario en Ajustes.
 */
export function formatScheduledSec(sec, forcePrecision = null) {
  const num = Number(sec);
  if (!Number.isFinite(num)) return '';
  const prec = forcePrecision || getScheduleTimePrecision();
  if (prec === 'ss') {
    const norm = ((Math.round(num) % 86400) + 86400) % 86400;
    const hh = Math.floor(norm / 3600);
    const mm = Math.floor((norm % 3600) / 60);
    const ss = norm % 60;
    return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }
  // Redondeado clásico al minuto (consistente con formatSecHHMM)
  const norm = ((Math.round(num) % 86400) + 86400) % 86400;
  const hh = Math.floor(norm / 3600);
  const mm = Math.floor((norm % 3600) / 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Formatea una cadena horaria (`HH:MM:SS` o `HH:MM`) respetando la preferencia de precisión.
 */
export function formatScheduledRaw(rawTime, forcePrecision = null) {
  const s = String(rawTime || '').trim();
  if (!s) return '';
  const m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (!m) return s;
  const hh = String(Number(m[1]) % 24).padStart(2, '0');
  const mm = m[2];
  const ss = m[3] !== undefined ? m[3] : '00';
  const prec = forcePrecision || getScheduleTimePrecision();
  if (prec === 'ss') {
    return `${hh}:${mm}:${ss}`;
  }
  return `${hh}:${mm}`;
}

/**
 * Formatea una duración en segundos al español natural pedido:
 *  - Ej: 6000 s -> "1 hora 40 minutos"
 *  - Ej: 7500 s -> "2 horas 05 minutos"
 *  - Ej: 3600 s -> "1 hora"
 *  - Ej: 2100 s -> "35 minutos"
 *  - Ej: 60 s   -> "1 minuto"
 */
export function formatDurationSpanish(totalSec) {
  const num = Number(totalSec);
  if (!Number.isFinite(num) || num < 0) return '—';
  const totalMin = Math.round(num / 60);
  if (totalMin <= 0) return 'menos de 1 minuto';
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h === 0) {
    return `${m} ${m === 1 ? 'minuto' : 'minutos'}`;
  }
  const hWord = h === 1 ? 'hora' : 'horas';
  if (m === 0) {
    return `${h} ${hWord}`;
  }
  const mStr = m < 10 ? String(m).padStart(2, '0') : String(m);
  const mWord = m === 1 ? 'minuto' : 'minutos';
  return `${h} ${hWord} ${mStr} ${mWord}`;
}

// ── Normalización de calles, paradas y banderas de Corrientes Capital & Resistencia ──

const STOP_CODE_RE = /^(?:CT|CH|L\d+)[0-9A-Z]{2,}$/i;

const LOWER_WORDS = new Set([
  'de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'a', 'al', 'en', 'por', 'hacia', 'con', 'sin', 'para'
]);

const ACRONYMS = new Set([
  'UNNE', 'ERSA', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X',
  'RN', 'RP', 'UOCRA', 'INSSSEP', 'IOSCOR', 'PAMI', 'ANSeS', 'ANSES', 'CEM', 'CAPS', 'SAPS'
]);

// Diccionario de tildes y grafías oficiales de calles, avenidas y barrios de Corrientes/Resistencia
const WORD_ACCENTS = {
  TUCUMAN: 'Tucumán',
  CORDOBA: 'Córdoba',
  MARTIN: 'Martín',
  JUNIN: 'Junín',
  BOLIVAR: 'Bolívar',
  MAIPU: 'Maipú',
  FERRE: 'Ferré',
  PERON: 'Perón',
  PAYSANDU: 'Paysandú',
  IBERA: 'Iberá',
  GUEMES: 'Güemes',
  AGUSTIN: 'Agustín',
  BENJAMIN: 'Benjamín',
  ELIAS: 'Elías',
  JOSE: 'José',
  RAUL: 'Raúl',
  ALFONSIN: 'Alfonsín',
  TURIN: 'Turín',
  SANCHEZ: 'Sánchez',
  ROLON: 'Rolón',
  VELEZ: 'Vélez',
  COLON: 'Colón',
  PERICHON: 'Perichón',
  PIRAYUI: 'Pirayuí',
  YECOHA: 'Yecohá',
  RIO: 'Río',
  PARANA: 'Paraná',
  PAMPIN: 'Pampín',
  IBANEZ: 'Ibáñez',
  IBAÑEZ: 'Ibáñez',
  GALVAN: 'Galván',
  GOMEZ: 'Gómez',
  LOPEZ: 'López',
  MARTINEZ: 'Martínez',
  GONZALEZ: 'González',
  FERNANDEZ: 'Fernández',
  RAMIREZ: 'Ramírez',
  DIAZ: 'Díaz',
  PEREZ: 'Pérez',
  RODRIGUEZ: 'Rodríguez',
  SUAREZ: 'Suárez',
  ALVAREZ: 'Álvarez',
  BENITEZ: 'Benítez',
  DOMINGUEZ: 'Domínguez',
  VAZQUEZ: 'Vázquez',
  MENDEZ: 'Méndez',
  NUNEZ: 'Núñez',
  NUÑEZ: 'Núñez',
  HERNANDEZ: 'Hernández',
  ESTACION: 'Estación',
  AUTODROMO: 'Autódromo',
  JARDIN: 'Jardín',
  BOTANICO: 'Botánico',
  MARIA: 'María',
  ANDRES: 'Andrés',
  NICOLAS: 'Nicolás',
  TOMAS: 'Tomás',
  ANGEL: 'Ángel',
  JESUS: 'Jesús',
  PUBLICA: 'Pública',
  REPUBLICA: 'República',
  AMERICA: 'América',
  EJERCITO: 'Ejército',
  TECNOLOGICA: 'Tecnológica',
  CLINICAS: 'Clínicas',
  POLICIA: 'Policía',
  SOBERANIA: 'Soberanía',
  NACION: 'Nación',
  CONSTITUCION: 'Constitución',
  EDUCACION: 'Educación',
  PROVINCIAS: 'Provincias',
  UNION: 'Unión',
  CONCEPCION: 'Concepción',
  ASUNCION: 'Asunción',
  ITATI: 'Itatí',
  YACYRETA: 'Yacyretá',
  YAPEYU: 'Yapeyú',
  CAA: 'Caá',
  CATI: 'Catí',
  CURUZU: 'Curuzú',
  CUATIA: 'Cuatiá',
  MBURUCUYA: 'Mburucuyá',
  TARAGUI: 'Taragüí',
  PAYES: 'Payés',
  COSQUIN: 'Cosquín',
  ZACARIAS: 'Zacarías',
  GUAYQUIRARO: 'Guayquiraró',
  SARFIELD: 'Sarsfield',
  GARCILAZO: 'Garcilaso',
  IGARZABAL: 'Igarzábal',
  GUTNISKY: 'Gutnisky',
  AV: 'Av.',
  'AV.': 'Av.',
  GDOR: 'Gdor.',
  'GDOR.': 'Gdor.',
  DR: 'Dr.',
  'DR.': 'Dr.',
  PROF: 'Prof.',
  'PROF.': 'Prof.',
  GRAL: 'Gral.',
  'GRAL.': 'Gral.',
  TTE: 'Tte.',
  'TTE.': 'Tte.',
  PTE: 'Pte.',
  'PTE.': 'Pte.',
  INT: 'Int.',
  'INT.': 'Int.',
  CNEL: 'Cnel.',
  'CNEL.': 'Cnel.',
  SGTO: 'Sgto.',
  'SGTO.': 'Sgto.',
  SARG: 'Sgto.',
  'SARG.': 'Sgto.',
  STA: 'Santa',
  'STA.': 'Santa',
  STO: 'Santo',
  'STO.': 'Santo',
  VIV: 'Viviendas',
  'VIV.': 'Viviendas',
  BQUERAS: 'Barranqueras',
  BARRAN: 'Barranqueras',
  RCI: 'Resistencia',
  RCIA: 'Resistencia',
  CTES: 'Corrientes',
  FAC: 'Facultad',
  FACU: 'Facultad',
  TERM: 'Terminal',
  'J.R.': 'J. R.',
  'T.': 'T.'
};

// Nombres de calles de Corrientes Capital que suelen venir abreviados por apellido solo
const STANDALONE_STREET_EXPANSIONS = {
  PELLEGRINI: 'Carlos Pellegrini',
  YRIGOYEN: 'Hipólito Yrigoyen',
  IRIGOYEN: 'Hipólito Yrigoyen',
  'H. YRIGOYEN': 'Hipólito Yrigoyen',
  'H. IRIGOYEN': 'Hipólito Yrigoyen',
  'HIPOLITO IRIGOYEN': 'Hipólito Yrigoyen',
  'HIPOLITO YRIGOYEN': 'Hipólito Yrigoyen',
  'C. PELLEGRINI': 'Carlos Pellegrini',
  'CARLOS PELLEGRINI': 'Carlos Pellegrini',
  'P. FERRE': 'Av. Pedro Ferré',
  'PEDRO FERRE': 'Av. Pedro Ferré',
  'AV. FERRE': 'Av. Pedro Ferré',
  'AV FERRE': 'Av. Pedro Ferré',
  '3 DE ABRIL': 'Av. 3 de Abril',
  'AV. CAZADORES': 'Av. Cazadores Correntinos',
  'AV CAZADORES': 'Av. Cazadores Correntinos',
  'CAZADORES CORRENTINOS': 'Av. Cazadores Correntinos',
  'PONCHO VERDE': 'Av. Poncho Verde',
  'J. R. VIDAL': 'Juan Ramón Vidal',
  'J.R. VIDAL': 'Juan Ramón Vidal',
  'AGUSTIN P. JUSTO': 'Agustín P. Justo',
  'VELEZ SARSFIELD': 'Vélez Sarsfield',
  'VELEZ SARFIELD': 'Vélez Sarsfield',
  'ELIAS ABAD': 'Elías Abad',
  'SANTA FE': 'Santa Fe',
  'SAN MARTIN': 'San Martín',
  'SAN JUAN': 'San Juan',
  'SAN LUIS': 'San Luis',
  'SAN LORENZO': 'San Lorenzo',
  'BUENOS AIRES': 'Buenos Aires',
  'ENTRE RIOS': 'Entre Ríos',
  '9 DE JULIO': '9 de Julio',
  '25 DE MAYO': '25 de Mayo',
  'PLAZA CABRAL': 'Plaza Cabral',
  'PLAZA VERA': 'Plaza Vera',
  'PLAZA 25 DE MAYO': 'Plaza 25 de Mayo'
};

function stripAccentsUpper(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .trim();
}

function formatSingleWord(rawWord, isFirst) {
  if (!rawWord) return '';
  // Normalizar prefijos de barrio pegados: B°NUEVO -> B° Nuevo, Bº17 -> B° 17
  const barrioJoined = /^B[°º](.+)$/i.exec(rawWord);
  if (barrioJoined) {
    return `B° ${formatPhraseWords(barrioJoined[1], true)}`;
  }
  if (/^B[°º]$/i.test(rawWord)) {
    return 'B°';
  }
  // RUTA12 -> Ruta 12, RN16 -> RN 16, RP5 -> RP 5, 500VIV -> 500 Viviendas
  const rutaNum = /^(RUTA|CALLE)(\d+)$/i.exec(rawWord);
  if (rutaNum) {
    const label = rutaNum[1].toUpperCase() === 'RUTA' ? 'Ruta' : 'Calle';
    return `${label} ${rutaNum[2]}`;
  }
  const rnNum = /^(RN|RP)(\d+)$/i.exec(rawWord);
  if (rnNum) {
    return `${rnNum[1].toUpperCase()} ${rnNum[2]}`;
  }
  const vivNum = /^(\d+)V(?:IV)?\.?$/i.exec(rawWord);
  if (vivNum) {
    return `${vivNum[1]} Viviendas`;
  }

  // Preservar signos al inicio/fin (ej. paréntesis o punto)
  const lead = rawWord.match(/^[(]+/)?.[0] || '';
  const trail = rawWord.match(/[),.:;]+$/)?.[0] || '';
  const core = rawWord.slice(lead.length, rawWord.length - trail.length);
  if (!core) return rawWord;

  const upper = core.toUpperCase();
  const plainUpper = stripAccentsUpper(core);

  // Acrónimos conocidos
  if (ACRONYMS.has(upper)) {
    return `${lead}${upper}${trail}`;
  }

  // Diccionario directo (con y sin punto final — no arrastrar punto cuando una abreviatura se expande a palabra completa, ej. STA. -> Santa)
  const withDotKey = upper + (trail === '.' ? '.' : '');
  const plainWithDotKey = plainUpper + (trail === '.' ? '.' : '');
  const dropTrailingDot = (mapped) => (trail === '.' ? (mapped.endsWith('.') ? '' : '') : trail);
  if (WORD_ACCENTS[withDotKey]) {
    const mapped = WORD_ACCENTS[withDotKey];
    const finalTrail = trail === '.' ? '' : trail;
    return `${lead}${mapped}${finalTrail}`;
  }
  if (WORD_ACCENTS[plainWithDotKey]) {
    const mapped = WORD_ACCENTS[plainWithDotKey];
    const finalTrail = trail === '.' ? '' : trail;
    return `${lead}${mapped}${finalTrail}`;
  }
  if (WORD_ACCENTS[plainUpper]) {
    const mapped = WORD_ACCENTS[plainUpper];
    const finalTrail = trail === '.' && mapped.endsWith('.') ? '' : trail;
    return `${lead}${mapped}${finalTrail}`;
  }

  const lower = core.toLowerCase();
  if (!isFirst && LOWER_WORDS.has(lower)) {
    return `${lead}${lower}${trail}`;
  }

  // Title Case estándar respetando caracteres latinos (Ñ, Á, É, Í, Ó, Ú, Ü)
  const titled = lower.charAt(0).toUpperCase() + lower.slice(1);
  return `${lead}${titled}${trail}`;
}

function formatPhraseWords(text, capitalizeFirst = true) {
  const clean = String(text || '')
    .replace(/\u00BA/g, '°') // º -> °
    .replace(/\bB°\s*/gi, 'B° ')
    .replace(/\bBARRIO\s+NUEVO\b/gi, 'B° Nuevo')
    .replace(/\bP\.?\s*DEL\s+RECUERDO\b/gi, 'Parque del Recuerdo')
    .replace(/\bT\.?\s*ERSA\b/gi, 'Terminal ERSA')
    .replace(/\bB\s+(\d+\s+VIV\.?)/gi, 'B° $1')
    .replace(/\bL\.?\s*BRAVA\b/gi, 'Laguna Brava')
    .replace(/\bSANRQ\b/gi, 'San Roque')
    .replace(/\bSTACRU\b/gi, 'Santa Cruz')
    .replace(/\bHERNA\b/gi, 'Hernandarias')
    .replace(/\bAV\s+(?=[A-ZÁÉÍÓÚÑ0-9])/gi, 'Av. ')
    .replace(/\bGDOR\s+(?=[A-ZÁÉÍÓÚÑ])/gi, 'Gdor. ')
    .replace(/\bGRAL\s+(?=[A-ZÁÉÍÓÚÑ])/gi, 'Gral. ')
    .replace(/\bDR\s+(?=[A-ZÁÉÍÓÚÑ])/gi, 'Dr. ')
    .replace(/\bTTE\s+(?=[A-ZÁÉÍÓÚÑ])/gi, 'Tte. ')
    .replace(/\bPTE\s+(?=[A-ZÁÉÍÓÚÑ])/gi, 'Pte. ')
    .replace(/\bPROF\s+(?=[A-ZÁÉÍÓÚÑ])/gi, 'Prof. ')
    .replace(/\bX\b/gi, 'por')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';

  const tokens = clean.split(' ');
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const w = tokens[i];
    if (!w) continue;
    // Capitalizar artículos de nombre propio después de B°, Av., Calle, Pje., Ruta (ej. "Av. Las Heras", "B° La Olla"),
    // pero mantener preposiciones en minúscula (ej. "Parque del Recuerdo", "Plaza de Mayo")
    const prevWasPrefix = i > 0 && /^(?:B°|AV\.?|CALLE|PJE\.?|RUTA|PLAZA|ROTONDA|PARQUE)$/i.test(tokens[i - 1]);
    const isProperArticle = /^(?:LA|LAS|EL|LOS)$/i.test(w);
    out.push(formatSingleWord(w, (i === 0 && capitalizeFirst) || (prevWasPrefix && isProperArticle)));
  }
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

/**
 * Formatea el nombre de una calle o punto individual (p. ej. "PELLEGRINI" -> "Carlos Pellegrini",
 * "TUCUMAN" -> "Tucumán", "AV. PEDRO FERRE" -> "Av. Pedro Ferré").
 */
export function formatStreetName(raw) {
  const s = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  const plain = stripAccentsUpper(s);
  if (STANDALONE_STREET_EXPANSIONS[plain]) {
    return STANDALONE_STREET_EXPANSIONS[plain];
  }
  // También normalizar "AVENIDA ..." -> "Av. ..."
  const cleaned = s.replace(/^AVENIDA\s+/i, 'Av. ');
  const plain2 = stripAccentsUpper(cleaned);
  if (STANDALONE_STREET_EXPANSIONS[plain2]) {
    return STANDALONE_STREET_EXPANSIONS[plain2];
  }
  return formatPhraseWords(cleaned, true);
}

/**
 * Formatea el nombre de una parada de colectivo:
 *  - Elimina códigos internos (`CT12345 - `) y sufijos `IDA` / `VTA` / `VUELTA`
 *  - Convierte intersecciones `CALLE A - CALLE B` en `Calle A y Calle B`
 *    (ej: "TUCUMAN - PELLEGRINI" -> "Tucumán y Carlos Pellegrini")
 */
export function formatStopName(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (STOP_CODE_RE.test(s)) return '';

  // Quitar prefijo de código de parada si viene pegado ("CT12345 - TUCUMAN - PELLEGRINI")
  s = s.replace(/^(?:CT|CH|L\d+)[0-9A-Z]{2,}\s*[-–:]\s*/i, '').trim();
  if (!s || STOP_CODE_RE.test(s)) return '';

  // Quitar sufijos operativos de sentido al final (IDA / VTA / VUELTA), incluso pegados a números ("461VTA")
  s = s
    .replace(/(?<=\d)(?:IDA|VTA|VUELTA)\b/gi, '')
    .replace(/\s*\(?\b(?:IDA|VTA|VUELTA)\b\)?\s*$/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!s) return '';

  // Si ya trae " Y " como separador de intersección sin guiones de intersección
  const dashSplit = s.split(/\s*[-–]\s*/).map((p) => p.trim()).filter(Boolean);
  if (dashSplit.length === 2) {
    const left = formatStreetName(dashSplit[0]);
    const right = formatStreetName(dashSplit[1]);
    if (left && right && left.toLowerCase() !== right.toLowerCase()) {
      // Usar "e" antes de sonido "I"/"Hi" (ej. "Av. 3 de Abril e Hipólito Yrigoyen", "Santa Fe e Independencia")
      const conj = /^(?:I|Í|HI)/i.test(right) && !/^HIE/i.test(right) ? 'e' : 'y';
      return `${left} ${conj} ${right}`;
    }
    return left || right;
  }
  if (dashSplit.length > 2) {
    const parts = dashSplit.map((p) => formatStreetName(p)).filter(Boolean);
    return parts.join(' - ');
  }

  // Separador " Y " entre dos calles (ej. "AV. 3 DE ABRIL Y GDOR. CASTILLO")
  const yMatch = /^(.+?)\s+Y\s+(.+)$/i.exec(s);
  if (yMatch) {
    const left = formatStreetName(yMatch[1]);
    const right = formatStreetName(yMatch[2]);
    if (left && right) {
      const conj = /^(?:I|Í|HI)/i.test(right) && !/^HIE/i.test(right) ? 'e' : 'y';
      return `${left} ${conj} ${right}`;
    }
  }

  return formatStreetName(s);
}

/**
 * Formatea el nombre de una bandera / sentido de recorrido:
 *  - Ej: "BARRIO NUEVO-PUERTO" -> "B° Nuevo - Puerto"
 *  - Ej: "B°NUEVO-PUERTO" -> "B° Nuevo - Puerto"
 *  - Ej: "PUERTO HACIA EL Bº DOCENTE" -> "Puerto - B° Docente"
 *  - Ej: "Bº 17 DE AGOSTO - PUERTO" -> "B° 17 de Agosto - Puerto"
 *  - Ej: "1164;BARRIO NUEVO-PUERTO;BARRIO NUEVO-PUERTO" -> "B° Nuevo - Puerto"
 */
export function formatBanderaName(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';

  // Quitar prefijo numérico interno tipo "1164;SHORT;FULL" -> tomar la parte más descriptiva
  if (s.includes(';')) {
    const parts = s.split(';').map((x) => x.trim()).filter(Boolean);
    s = parts.length >= 3 ? parts[2] : parts[parts.length - 1];
  }

  // Normalizar separadores "HACIA EL / HACIA / AL / A " en banderas tipo "PERICHON HACIA EL PUERTO"
  s = s
    .replace(/\u00BA/g, '°')
    .replace(/\s+HACIA\s+(?:EL\s+|LA\s+)?/gi, ' - ')
    .replace(/\s+AL\s+PUERTO\b/gi, ' - Puerto')
    .replace(/\bPUERTO\s+A\s+/gi, 'Puerto - ')
    .replace(/\bTERMINAL\s+A\s+/gi, 'Terminal - ')
    .replace(/\s+A\s+TERMINAL\b/gi, ' - Terminal')
    .replace(/\bUNNE\s+PUERTO\b/gi, 'UNNE - Puerto')
    .replace(/\bPUERTO\s+UNNE\b/gi, 'Puerto - UNNE')
    .replace(/,/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim();

  const segments = s
    .split(/\s*[-–]\s*/)
    .map((seg) => seg.trim())
    .filter(Boolean);

  if (segments.length >= 2) {
    return segments
      .map((seg) => {
        // Preservar "Y" en tramos compuestos como "COLON Y HERNANDARIAS"
        const yM = /^(.+?)\s+Y\s+(.+)$/i.exec(seg);
        if (yM) {
          const l = formatStreetName(yM[1]);
          const r = formatStreetName(yM[2]);
          const conj = /^(?:I|Í|HI)/i.test(r) && !/^HIE/i.test(r) ? 'e' : 'y';
          return `${l} ${conj} ${r}`;
        }
        return formatPhraseWords(seg, true);
      })
      .join(' - ');
  }

  return formatPhraseWords(s, true);
}

/**
 * Formatea nombres cortos de cabecera / punta de línea (para encabezados de Vueltas y Cabeceras).
 */
export function formatPlaceName(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return formatPhraseWords(s, true);
}
