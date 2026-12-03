import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFileSync, execSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'docs', 'data');

const importLocal = (rel) => import(pathToFileURL(path.join(ROOT, rel)).href);

globalThis.window = {
  location: { search: '', hostname: 'titomassa.github.io', origin: 'https://titomassa.github.io' },
  addEventListener: () => {}
};
globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

const {
  connectRouteEndpoints,
  parseRouteBranches,
  projectOnPolyline,
  buildTrajectoryFromBranchAlong,
  resolveBusTrajectory
} = await importLocal('docs/js/trajectory.js');
const {
  normalizeBandera,
  formatSecHHMM,
  buildLineScheduleModel,
  buildStopTimetableBlocks,
  evaluateTripState,
  evaluateFreeBusSchedulePos,
  detectEndingServiceBusForStop,
  getArgentinaSecOfDay,
  computeDriverRealTimeDesvio,
  serializeDriverTripLegs,
  buildExactDesvioObj,
  formatExactDesvioFromSec
} = await importLocal('docs/js/predictor.js');
const { BusSimulator } = await importLocal('docs/js/simulator.js');
const { parseDesvioHorario, distanceMeters } = await importLocal('docs/js/api.js');
const { MAP_TILES } = await importLocal('docs/js/config.js');
const { getHolidayInfo, getCalendarTipoDiaWithHolidays } = await importLocal('docs/js/holidays.js');
const {
  dedupeOrderedStops,
  pickKeyStopsForBranch,
  buildScheduleExportSections
} = await importLocal('docs/js/schedule-image.js');
const {
  computeBridgeStatus,
  detectBunchingAndGaps,
  computeNetworkPunctuality,
  classifyBusEndingBadge,
  evaluateServiceCompletionStatus,
  computeBusPhysicalTelemetry,
  findOppositeStop,
  buildEntitySevenDayProfile,
  formatServiceShareText
} = await importLocal('docs/js/telemetry.js');
const {
  formatCocheForTts,
  formatLineaForTts,
  formatStopNameForTts
} = await importLocal('docs/js/tts.js');
const {
  RideModeController,
  LiveTripTracker,
  buildUberProgressLine,
  buildUberNotificationPayload,
  buildArrivalSpeechMessage
} = await importLocal('docs/js/ride-mode.js');

const catalogo = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'catalogo.json'), 'utf8'));
const stopMap = new Map(catalogo.paradas.map((p) => [p.id, p]));
const lineByCode = new Map(catalogo.lineas.map((l) => [Number(l.codigo), l]));

console.log('1. Testing 3-digit desvioHorario parsing & sanitizeLiveDesvio...');
{
  const d1 = parseDesvioHorario('+106:05');
  assert.equal(d1.status, 'ahead');
  assert.equal(d1.seconds, 106 * 60 + 5);

  const d2 = parseDesvioHorario('-105:12');
  assert.equal(d2.status, 'late');
  assert.equal(d2.seconds, -(105 * 60 + 12));

  const d3 = parseDesvioHorario('00:00');
  assert.equal(d3.status, 'ok');
  assert.equal(d3.seconds, 0);

  const dBad = parseDesvioHorario('SIN_DATOS');
  assert.equal(dBad.status, 'none');
  console.log('  ✓ 3-digit desvios parsed accurately');
}

console.log('2. Testing Bandera normalization + TripKeyMap legacy compatibility across all 26 lines...');
{
  assert.equal(normalizeBandera('Bº DR. MONTAÑA - PUERTO'), 'BO DR MONTANA PUERTO');
  assert.equal(normalizeBandera('B° DR. MONTANA - PUERTO'), 'BO DR MONTANA PUERTO');
  assert.equal(normalizeBandera('AV. FERRÉ Y ESPAÑA - L BRAVA'), 'AV FERRE Y ESPANA L BRAVA');

  for (const cod of [133, 134]) {
    const rec = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', `${cod}.json`), 'utf8'));
    const hor = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', `${cod}.json`), 'utf8'));
    const brs = parseRouteBranches(rec);
    const m = buildLineScheduleModel(cod, brs, hor, 'habil');
    const trips = [...m.tripByKey.values()];
    assert.equal(m.tripByKey.size, trips.length);
    const montanaTrip = trips.find((t) => t.tripKey.includes('MONTANA'));
    assert.ok(montanaTrip, `Expected MONTANA trip in line ${cod}`);
    const legacyKey = montanaTrip.tripKey.replace(/MONTANA/g, 'MONTA A');
    assert.equal(m.tripByKey.get(legacyKey), montanaTrip, `Legacy key ${legacyKey} should resolve to exact trip`);
  }
  console.log('  ✓ Bandera normalization & TripKeyMap 7-day backwards compatibility verified');
}

console.log('3. Testing Multi-leg Trajectory vs evaluateTripState 0.00m precision + BusSimulator on 109A...');
{
  let testedPrevLegs = 0;
  let testedFullCycles = 0;
  for (const l of catalogo.lineas) {
    const rec = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', `${l.codigo}.json`), 'utf8'));
    const hor = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', `${l.codigo}.json`), 'utf8'));
    const brs = parseRouteBranches(rec);
    const m = buildLineScheduleModel(l.codigo, brs, hor, 'habil');
    if (!m) continue;
    for (const tr of m.tripByKey.values()) {
      if (!tr.prevTrip || (tr.branch?.orderedStops?.length || 0) < 5) continue;
      const ms = tr.branch.orderedStops[Math.floor(tr.branch.orderedStops.length / 2)];
      const sp = projectOnPolyline(tr.branch.pts, tr.branch.cum, ms.lat, ms.lng);
      const nowPrev = Math.round((tr.prevTrip.startSec + tr.prevTrip.endSec) / 2);
      const ev = evaluateTripState(tr, ms.id, sp, nowPrev, 0, null);
      if (ev && ev.inOppositeLeg) {
        const traj = buildTrajectoryFromBranchAlong(ev.activeBranch, ev.activeAlong, tr.branch, sp, {
          etaSec: ev.etaSec,
          viaBranch: ev.viaBranch
        });
        assert.ok(Math.abs(traj.totalMeters - ev.remainingMeters) < 0.5, `${l.descripcion} prev_leg mismatch`);
        testedPrevLegs++;
      }
      if (tr.prevTrip.prevTrip) {
        const pp = tr.prevTrip.prevTrip;
        const nowPP = Math.round((pp.startSec + pp.endSec) / 2);
        const ev3 = evaluateTripState(tr, ms.id, sp, nowPP, 0, {});
        if (ev3 && ev3.inNextCycle) {
          const traj3 = buildTrajectoryFromBranchAlong(ev3.activeBranch, ev3.activeAlong, tr.branch, sp, {
            etaSec: ev3.etaSec,
            viaBranch: ev3.viaBranch
          });
          assert.ok(Math.abs(traj3.totalMeters - ev3.remainingMeters) < 0.5, `${l.descripcion} full_cycle mismatch`);
          testedFullCycles++;
        }
      }
    }
  }
  assert.ok(testedPrevLegs > 200, 'Should test >200 previous_leg trips');
  assert.ok(testedFullCycles > 150, 'Should test >150 full_cycle trips');

  const rec109 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '342.json'), 'utf8'));
  const hor109 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '342.json'), 'utf8'));
  const brs109 = parseRouteBranches(rec109);
  const m109 = buildLineScheduleModel(342, brs109, hor109, 'habil');
  const tr109 = [...m109.tripByKey.values()].find((t) => t.prevTrip && t.prevTrip.branch.git === 'I-PARE');
  const stop109 = tr109.branch.orderedStops[10];
  const sp109 = projectOnPolyline(tr109.branch.pts, tr109.branch.cum, stop109.lat, stop109.lng);
  const origDateNow = Date.now;
  let fakeNowMs = Date.UTC(2026, 10, 25, 3, 0, 0) + Math.round((tr109.prevTrip.startSec + tr109.prevTrip.endSec) / 2) * 1000;
  Date.now = () => fakeNowMs;
  try {
    const sim = new BusSimulator();
    let prevLat = null;
    let prevLng = null;
    for (let poll = 0; poll < 4; poll++) {
      const simClock = getArgentinaSecOfDay(new Date(fakeNowMs));
      const ev = evaluateTripState(tr109, stop109.id, sp109, simClock, 0, {});
      const traj = buildTrajectoryFromBranchAlong(ev.activeBranch, ev.activeAlong, tr109.branch, sp109, {
        etaSec: ev.etaSec,
        viaBranch: ev.viaBranch
      });
      const busObj = {
        key: 'pred:109A:test',
        codigoLinea: 342,
        descripcionLinea: '109A',
        identificadorCoche: '3301',
        isPredicted: true,
        lat: ev.lat,
        lng: ev.lng,
        routeMeters: ev.remainingMeters,
        etaSecondsRemaining: ev.etaSec,
        eta: { valid: true, minutes: ev.etaSec / 60 },
        trajectory: traj,
        scheduledTrip: tr109,
        stopId: stop109.id,
        stopProj: sp109,
        predDesvioSec: 0,
        predAnchor: null
      };
      sim.reconcile([busObj], { stopId: stop109.id, applyPositions: true });
      if (prevLat !== null) {
        const pollJump = distanceMeters(prevLat, prevLng, busObj.lat, busObj.lng);
        assert.ok(pollJump < 1.0, `Unexpected poll jump of ${pollJump}m on 109A reconcile!`);
      }
      for (let f = 0; f < 300; f++) {
        fakeNowMs += 33.333;
        sim.step(0.033333, [busObj], { updateEta: false });
        if (prevLat !== null) {
          const stepJump = distanceMeters(prevLat, prevLng, busObj.lat, busObj.lng);
          assert.ok(stepJump < 2.0, `Unexpected step jump of ${stepJump}m on 109A simulation step!`);
        }
        prevLat = busObj.lat;
        prevLng = busObj.lng;
      }
    }
  } finally {
    Date.now = origDateNow;
  }
  console.log(`  ✓ Verified 0.00m mismatch across ${testedPrevLegs} previous_leg & ${testedFullCycles} full_cycle trips + smooth 109A simulation`);
}

console.log('4. Testing Cortado break termination & Relevo continuation + Spatial GPS Anchor in evaluateFreeBusSchedulePos...');
{
  let cortadoChecked = 0;
  let relevoChecked = 0;
  for (const l of catalogo.lineas) {
    const rec = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', `${l.codigo}.json`), 'utf8'));
    const hor = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', `${l.codigo}.json`), 'utf8'));
    const brs = parseRouteBranches(rec);
    for (const tipo of ['habil', 'sabado', 'domingo']) {
      const m = buildLineScheduleModel(l.codigo, brs, hor, tipo);
      if (!m?.blocks?.length) continue;
      const bySrv = new Map();
      for (const blk of m.blocks) {
        if (!bySrv.has(blk.serviceNumber)) bySrv.set(blk.serviceNumber, []);
        bySrv.get(blk.serviceNumber).push(blk);
      }
      for (const sBlocks of bySrv.values()) {
        sBlocks.sort((a, b) => a.startSec - b.startSec);
        for (let i = 0; i < sBlocks.length - 1; i++) {
          const b1 = sBlocks[i];
          const b2 = sBlocks[i + 1];
          const gap = b2.startSec - b1.endSec;
          const seedTrip = b1.trips[b1.trips.length - 1];
          if (!b1.relevoToNext && gap > 50 * 60) {
            const midSec = Math.round((b1.endSec + b2.startSec) / 2);
            const pos = evaluateFreeBusSchedulePos(seedTrip, m, midSec, { allowShiftContinuation: true });
            assert.equal(pos.finished, true, `Cortado break leaked on ${l.descripcion} ${tipo} S${b1.serviceNumber}`);
            cortadoChecked++;
          } else if (b1.relevoToNext && gap <= 35 * 60 && b2.trips.length > 0) {
            const tInB2 = Math.round((b2.trips[0].startSec + b2.trips[0].endSec) / 2);
            const pos = evaluateFreeBusSchedulePos(seedTrip, m, tInB2, { allowShiftContinuation: true });
            assert.equal(pos.finished, false, `Relevo continuation prematurely stopped on ${l.descripcion}`);
            relevoChecked++;
          }
        }
      }
    }
  }
  assert.ok(cortadoChecked >= 130, `Expected >=130 cortado checks, got ${cortadoChecked}`);
  assert.ok(relevoChecked >= 50, `Expected >=50 relevo checks, got ${relevoChecked}`);

  const rec102 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '94.json'), 'utf8'));
  const hor102 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '94.json'), 'utf8'));
  const brs102 = parseRouteBranches(rec102);
  const m102 = buildLineScheduleModel(94, brs102, hor102, 'habil');
  const sampleTr = [...m102.tripByKey.values()].find((t) => t.points.length >= 10);
  const midPt = sampleTr.branch.pts[Math.floor(sampleTr.branch.pts.length / 2)];
  const midProj = projectOnPolyline(sampleTr.branch.pts, sampleTr.branch.cum, midPt[0], midPt[1]);
  const fakeGpsSec = Math.round((sampleTr.startSec + sampleTr.endSec) / 2) + 240;
  const posAtGps = evaluateFreeBusSchedulePos(sampleTr, m102, fakeGpsSec, {
    desvioSec: 0,
    lastGpsSec: fakeGpsSec,
    anchorLat: midPt[0],
    anchorLng: midPt[1]
  });
  assert.ok(Math.abs(posAtGps.along - midProj.along) < 1.0, `Expected <1m anchor accuracy`);

  // Verify 3–5 min (210 s) uses last-seen desvio (-06:00), while >= 5 min (310 s) switches strictly to 00:00 punctual!
  const midNowSec = Math.round((sampleTr.startSec + sampleTr.endSec) / 2) + 300;
  const pos3to5 = evaluateFreeBusSchedulePos(sampleTr, m102, midNowSec, {
    desvioSec: -360,
    hasExplicitDesvio: true,
    gpsAgeSec: 210,
    lastGpsSec: midNowSec - 210,
    anchorLat: midPt[0],
    anchorLng: midPt[1]
  });
  const posOver5 = evaluateFreeBusSchedulePos(sampleTr, m102, midNowSec, {
    desvioSec: -360,
    hasExplicitDesvio: true,
    gpsAgeSec: 310,
    lastGpsSec: midNowSec - 310,
    anchorLat: midPt[0],
    anchorLng: midPt[1]
  });
  const posExactPunctual = evaluateFreeBusSchedulePos(sampleTr, m102, midNowSec, {
    desvioSec: 0,
    strictPunctual: true
  });
  assert.equal(pos3to5.isPunctualSchedule, false, '3–5 min without GPS must use last-seen desvio, not punctual override');
  assert.equal(pos3to5.effectiveOffsetSec, -360, '3–5 min without GPS must preserve exact last-seen desvio (-360 s)');
  assert.equal(posOver5.isPunctualSchedule, true, '>= 5 min without GPS must switch to strict punctual 00:00 mode');
  assert.equal(posOver5.effectiveOffsetSec, 0, '>= 5 min without GPS must force effectiveOffsetSec === 0');
  assert.ok(
    Math.abs(posOver5.along - posExactPunctual.along) < 0.01,
    `>= 5 min punctual position must match 00:00 timetable exactly (diff=${Math.abs(posOver5.along - posExactPunctual.along).toFixed(2)}m)`
  );
  assert.ok(
    posOver5.along > pos3to5.along + 50,
    'Late (-06:00) 3–5 min simulation must sit behind the >= 5 min punctual 00:00 position'
  );
  console.log(`  ✓ Verified ${cortadoChecked} cortado terminations, ${relevoChecked} relevo continuations, <1m GPS anchor, and 3-min desvio -> 5-min 00:00 punctual switch`);
}

console.log('5. Testing 103C CT32247 rawStopTimeMap & shared multi-direction stop disambiguation...');
{
  const rec103C = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '134.json'), 'utf8'));
  const hor103C = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '134.json'), 'utf8'));
  const brs103C = parseRouteBranches(rec103C);
  const m103C = buildLineScheduleModel(134, brs103C, hor103C, 'habil');
  const st32247 = stopMap.get('CT32247');
  const tt103C = buildStopTimetableBlocks(m103C, 'CT32247', { lat: st32247.lat, lng: st32247.lng });
  assert.ok(tt103C.slotMetaByHora.has('06:15'), '103C CT32247 06:15:55 must match 06:15');
  assert.ok(tt103C.slotMetaByHora.has('07:05'), '103C CT32247 07:05:55 must match 07:05');

  const rec108A = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '356.json'), 'utf8'));
  const hor108A = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '356.json'), 'utf8'));
  const brs108A = parseRouteBranches(rec108A);
  const m108A = buildLineScheduleModel(356, brs108A, hor108A, 'sabado');
  const st31509 = stopMap.get('CT31509');
  const tt108A = buildStopTimetableBlocks(m108A, 'CT31509', { lat: st31509.lat, lng: st31509.lng });
  const metaIda = tt108A.slotMetaByHora.get(`09:07|${normalizeBandera('Bº QUINTANA - CUENCA')}`);
  const metaVta = tt108A.slotMetaByHora.get(`09:07|${normalizeBandera('CUENCA - Bº QUINTANA')}`);
  assert.ok(metaIda && metaVta, 'Both directions at 09:07 on CT31509 must be indexed');
  assert.notEqual(metaIda.trip.tripKey, metaVta.trip.tripKey, 'IDA and VUELTA at 09:07 must resolve to distinct trips');
  console.log('  ✓ Verified 103C CT32247 exact HH:MM matching and 108A CT31509 same-minute bidirectional disambiguation');
}

console.log('6. Testing local server.js HTTP endpoints, SW v98, and v2.7.0 assets...');
{
  const port = 3987;
  const proc = spawn('node', ['server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DISABLE_BG_FLEET_SCAN: '1' },
    stdio: 'pipe'
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 5000);
    proc.stdout.on('data', (d) => {
      if (String(d).includes('activo en')) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.on('exit', (c) => {
      clearTimeout(timer);
      reject(new Error(`server exited early: ${c}`));
    });
  });

  try {
    const checkUrl = async (p) => {
      const r = await fetch(`http://127.0.0.1:${port}${p}`);
      assert.equal(r.status, 200, `Expected 200 for ${p}, got ${r.status}`);
      return r;
    };
    const html = await (await checkUrl('/')).text();
    assert.ok(html.includes('Direct'), 'index.html should contain Direct brand');
    const sw = await (await checkUrl('/sw.js')).text();
    assert.ok(
      sw.includes('direct-gps-v135') &&
        sw.includes('direct-gps-data-v8') &&
        sw.includes('./js/text-format.js') &&
        sw.includes('./js/pattern-engine.js') &&
        sw.includes('./js/pro-modules.js'),
      'sw.js should have direct-gps-v135, direct-gps-data-v8, text-format.js, pattern-engine.js & pro-modules.js'
    );
    assert.ok(sw.includes('notificationclick') && sw.includes("addEventListener('push'"), 'sw.js must handle push & notificationclick actions');
    for (const asset of [
      '/icons/icon-192.png',
      '/icons/icon-512.png',
      '/icons/icon-maskable-512.png',
      '/icons/apple-touch-icon.png',
      '/js/holidays.js',
      '/js/pattern-engine.js',
      '/js/tts.js',
      '/js/schedule-image.js',
      '/js/telemetry.js',
      '/js/ride-mode.js',
      '/js/ui-extras.js'
    ]) {
      await checkUrl(asset);
    }
    const health = await (await checkUrl('/api/health')).json();
    assert.equal(health.ok, true);
    const simArr = await (await checkUrl('/api/arribos?idParada=CT31498&codLinea=000&simulate=1')).json();
    assert.ok(simArr.data.arribos.length > 0);
    const buscar = await (await checkUrl('/api/flota-buscar?q=2967')).json();
    assert.ok(buscar.data.results.some((r) => r.coche === '2967'), '/api/flota-buscar should find simulated coche 2967');
    const bundle = await (await checkUrl('/api/offline-bundle')).json();
    assert.ok(bundle.data.cars.length > 0 && bundle.data.drivers.length > 0, '/api/offline-bundle should include rosterCars and rosterDrivers');
    console.log('  ✓ Local server.js static, v2.7.0 assets, SW v98 & API endpoints verified');
  } finally {
    proc.kill('SIGTERM');
  }
}

console.log('7. Testing 904A & 904B Lun–Vie schedule restoration, UNNE asueto scanner guard, and Grilla UI layout...');
{
  const { decodeLineFile, detectReducedScheduleAnomaly } = await importLocal('scripts/scan-horarios.mjs');

  const rec904A = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '1037.json'), 'utf8'));
  const hor904A = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '1037.json'), 'utf8'));
  const brs904A = parseRouteBranches(rec904A);
  const m904A = buildLineScheduleModel(1037, brs904A, hor904A, 'habil');
  assert.equal(m904A.getTripsForBranch(brs904A[0]).length, 10, '904A branch 0 should have 10 Lun–Vie trips');
  assert.equal(m904A.getTripsForBranch(brs904A[1]).length, 10, '904A branch 1 should have 10 Lun–Vie trips');
  assert.equal(m904A.fleetSummary.services.length, 2, '904A Lun–Vie should have 2 services');

  const rec904B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '1038.json'), 'utf8'));
  const hor904B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '1038.json'), 'utf8'));
  const brs904B = parseRouteBranches(rec904B);
  const m904B = buildLineScheduleModel(1038, brs904B, hor904B, 'habil');
  assert.equal(m904B.tripByKey.size, 96, '904B Lun–Vie should have 96 one-way trips (48 per branch)');

  for (const cod of ['1037', '1038']) {
    const goodRaw = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', `${cod}.json`), 'utf8'));
    const storedMap = decodeLineFile(goodRaw);
    let stagedBad = new Map();
    try {
      const badRaw = JSON.parse(
        execSync(`git show 3fa05b2:docs/data/horarios/${cod}.json`, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      );
      const badDecoded = decodeLineFile(badRaw);
      for (const [stopId, obj] of badDecoded.entries()) {
        if (obj.habil) stagedBad.set(stopId, obj.habil);
      }
    } catch {
      // Shallow CI checkout fallback: synthesize a 55% reduced schedule matching a local asueto
      for (const [stopId, obj] of storedMap.entries()) {
        if (obj.habil) stagedBad.set(stopId, obj.habil.filter((_, idx) => idx % 2 === 0));
      }
    }
    const checkBad = detectReducedScheduleAnomaly('habil', storedMap, stagedBad, stagedBad);
    assert.equal(checkBad.anomalous, true, `Expected anomaly guard to reject reduced schedule on ${cod}`);

    const stagedGood = new Map();
    for (const [stopId, obj] of storedMap.entries()) {
      if (obj.habil) stagedGood.set(stopId, obj.habil);
    }
    const checkGood = detectReducedScheduleAnomaly('habil', storedMap, stagedGood, stagedGood);
    assert.equal(checkGood.anomalous, false, `Normal Lun–Vie schedule on ${cod} must NOT trigger anomaly`);
  }

  const horIdx = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', 'index.json'), 'utf8'));
  assert.ok(horIdx.updatedAt > '2026-11-25T17:30:25.000Z', 'horarios/index.json updatedAt must invalidate stale OTA cache');
  const cssText = await fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8');
  const appText = await fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8');
  assert.ok(cssText.includes('.app-shell.grilla-fullscreen') && cssText.includes('#lineas-content.is-grilla-mode'));
  assert.ok(appText.includes('btn-rec-fullscreen') && appText.includes('syncGrillaLayoutState'));
  console.log('  ✓ Verified 904A (10 trips) & 904B (48 trips) Lun–Vie restoration, UNNE asueto guard, OTA cache bust, and Grilla fullscreen CSS/JS');
}

console.log('8. Testing 904 & weekend/holiday zero-cortado rules + strict cyclic 1..N service ordering across all 26 lines...');
{
  const rec106B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '351.json'), 'utf8'));
  const hor106B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '351.json'), 'utf8'));
  const brs106B = parseRouteBranches(rec106B);
  const m106B = buildLineScheduleModel(351, brs106B, hor106B, 'habil');
  const p106B = m106B.getTripsForBranch(m106B.primaryBranch);
  const expected106B = [
    ['05:00', 1, 1],
    ['05:30', 3, 1],
    ['05:45', 4, 1],
    ['06:00', 5, 1],
    ['06:16', 1, 2],
    ['06:33', 2, 1],
    ['06:50', 3, 2],
    ['07:08', 4, 2],
    ['07:27', 5, 2]
  ];
  for (let i = 0; i < expected106B.length; i++) {
    const [hh, srv, lap] = expected106B[i];
    assert.equal(formatSecHHMM(p106B[i].startSec), hh, `106B dep #${i} time mismatch`);
    assert.equal(p106B[i].serviceNumber, srv, `106B ${hh} must be Servicio ${srv}`);
    assert.equal(p106B[i].lapNumber, lap, `106B ${hh} must be Vuelta ${lap}`);
  }

  const rec108A = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '356.json'), 'utf8'));
  const hor108A = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '356.json'), 'utf8'));
  const brs108A = parseRouteBranches(rec108A);
  const m108A = buildLineScheduleModel(356, brs108A, hor108A, 'habil');
  for (const br of brs108A) {
    const trs = m108A.getTripsForBranch(br);
    const N = m108A.fleetSummary.totalServices;
    for (let i = 1; i < trs.length - 1; i++) {
      const sA = trs[i - 1].serviceNumber;
      const sB = trs[i].serviceNumber;
      const sC = trs[i + 1].serviceNumber;
      if (sA === sB || sB === sC || sA === sC) continue;
      if (trs[i + 1].startSec - trs[i - 1].startSec > 2.5 * 3600) continue;
      const dAC = ((sC - sA) % N + N) % N;
      const dAB = ((sB - sA) % N + N) % N;
      assert.ok(dAB > 0 && dAB < dAC, `108A cyclic violation: S${sA}->S${sB}->S${sC}`);
    }
  }

  const rec105C = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '348.json'), 'utf8'));
  const hor105C = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '348.json'), 'utf8'));
  const brs105C = parseRouteBranches(rec105C);
  const m105C = buildLineScheduleModel(348, brs105C, hor105C, 'habil');
  const out105C = [...m105C.getTripsForBranch(brs105C[0]), ...m105C.getTripsForBranch(brs105C[1])].sort(
    (a, b) => a.startSec - b.startSec
  );
  assert.deepEqual(
    out105C.slice(0, 9).map((t) => t.serviceNumber),
    [1, 2, 3, 1, 2, 3, 1, 2, 3],
    '105C morning corridor departures must strictly follow 1,2,3,1,2,3,1,2,3'
  );

  for (const l of catalogo.lineas) {
    const rec = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', `${l.codigo}.json`), 'utf8'));
    const hor = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', `${l.codigo}.json`), 'utf8'));
    const brs = parseRouteBranches(rec);
    for (const tipo of ['habil', 'sabado', 'domingo']) {
      const m = buildLineScheduleModel(l.codigo, brs, hor, tipo);
      if (!m || !m.exactTipo) continue;
      if (m.isInterprovincial || tipo !== 'habil') {
        assert.equal(m.fleetSummary.cortadosCount, 0, `${l.descripcion} [${tipo}] must have 0 cortados`);
        for (const b of m.blocks) {
          assert.equal(b.isCortado, false, `${l.descripcion} [${tipo}] ${b.blockId} must NOT be isCortado`);
          assert.equal(b.resumesFromCortado, false, `${l.descripcion} [${tipo}] ${b.blockId} must NOT have resumesFromCortado`);
        }
      }
      for (const b of m.blocks) {
        assert.ok(!(b.isCortado && (b.relevoFromPrev || b.relevoToNext)), `${l.descripcion} [${tipo}] ${b.blockId} cannot be both cortado and relevo`);
      }
    }
  }
  console.log('  ✓ Verified 904 & weekend/holiday zero-cortado rules, 106B exact sequence, 108A 0 violations, 105C 1→2→3 corridor, and 103C relevo');
}

console.log('9. Testing 7-day retention, Cloudflare DO SQLite write optimizations, En línea ahora CSS overflow fix, and 904B ending-service guards...');
{
  const workerSrc = await fs.readFile(path.join(ROOT, 'cloudflare-worker', 'worker.js'), 'utf8');
  const serverSrc = await fs.readFile(path.join(ROOT, 'server.js'), 'utf8');
  const appSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8');
  const apiSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'api.js'), 'utf8');
  const htmlSrc = await fs.readFile(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  const cssSrc = await fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8');

  assert.ok(workerSrc.includes('const ROSTER_RETENTION_DAYS = 14;'), 'worker.js must use 14-day roster retention');
  assert.ok(workerSrc.includes('const TRIP_ASSIGNMENTS_RETENTION_DAYS = 3;'), 'worker.js must use tiered 3-day trip retention');
  assert.ok(serverSrc.includes('const ROSTER_RETENTION_DAYS = 14;'), 'server.js must use 14-day roster retention');
  assert.ok(appSrc.includes('const EVENTS_MAX_PAST_DAYS = 14;'), 'app.js must allow 14 days past events');
  assert.ok(appSrc.includes("version: 'v2.6.0'"), 'app.js CHANGELOG_ENTRIES must include v2.6.0');
  assert.ok(apiSrc.includes('retentionDays: b.retentionDays || 14'), 'api.js fallback retentionDays must be 14');
  assert.ok(htmlSrc.includes('hasta 14 días atrás'), 'index.html tooltip must reflect 14 days');

  assert.ok(cssSrc.includes('grid-template-columns: minmax(0, 1fr);'), '.modal-backdrop must constrain CSS grid column track');
  assert.ok(cssSrc.includes('.fleet-roster-right:empty'), '.fleet-roster-right:empty must collapse when unused');
  assert.ok(cssSrc.includes('overflow-wrap: anywhere;'), '.fleet-roster-* text must wrap cleanly without horizontal overflow');

  assert.ok(workerSrc.includes("version: '4.1.1'"), 'worker /api/health version must be 4.1.1');
  assert.ok(workerSrc.includes('_saveCronMeta('), 'worker must bundle cron metadata into single row');
  assert.ok(workerSrc.includes('outside-scan-windows'), 'worker must skip horarios outside 03:00-04:30 & 15:00-16:00 ART');
  assert.ok(workerSrc.includes('FLOTA_RESUMEN_TTL_MS = 90000'), 'worker must cache /api/flota-resumen DO reads for 90s');
  assert.ok(workerSrc.includes('FLOTA_ACTIVA_DO_TTL_MS = 120000'), 'worker must cache /api/flota-activa DO reads for 120s');

  const workerMod = await importLocal('cloudflare-worker/worker.js');
  let doFetchCount = 0;
  const scannedWinRows = [];
  const fakeEnv = {
    FLEET_MEMORY: {
      idFromName: () => 'id',
      get: () => ({
        fetch: async (reqUrl, init) => {
          doFetchCount++;
          if (String(reqUrl).includes('/horarios-scan-state')) {
            return new Response(JSON.stringify({ liveCursor: 0, scannedWindows: scannedWinRows }), { status: 200 });
          }
          if (String(reqUrl).includes('/horarios-ingest')) {
            const body = JSON.parse(init?.body || '{}');
            for (const w of body.windows || []) {
              const idx = scannedWinRows.findIndex(
                (r) => r[0] === w.dayKey && r[1] === w.codigoLinea && r[2] === w.stopId && r[3] === w.windowHour
              );
              const row = [w.dayKey, w.codigoLinea, w.stopId, w.windowHour, body.scannedAt || Date.now()];
              if (idx >= 0) scannedWinRows[idx] = row;
              else scannedWinRows.push(row);
            }
            return new Response(JSON.stringify({ ok: true, inserted: 0, windowsUpdated: (body.windows || []).length }), { status: 200 });
          }
          return new Response('{}', { status: 200 });
        }
      })
    }
  };

  for (const utcMs of [
    Date.UTC(2026, 10, 25, 5, 5, 0),
    Date.UTC(2026, 10, 25, 13, 0, 0),
    Date.UTC(2026, 10, 26, 0, 0, 0)
  ]) {
    const res = await workerMod.runScheduledHorariosScan(fakeEnv, utcMs, async () => ({ ok: true, items: [] }));
    assert.equal(res.skipped, true, 'Must skip outside 03:00-04:30 & 15:00-16:00 ART');
    assert.equal(res.reason, 'outside-scan-windows');
  }
  assert.equal(doFetchCount, 0, 'Skipped ticks outside scan windows must make ZERO DO calls');

  const mRes = await workerMod.runScheduledHorariosScan(fakeEnv, Date.UTC(2026, 10, 25, 6, 0, 0), async () => ({
    ok: true,
    items: []
  }));
  assert.equal(mRes.skipped, false);
  assert.equal(mRes.window, 'morning-03');
  assert.equal(mRes.soapCalls, 40);

  const aRes = await workerMod.runScheduledHorariosScan(fakeEnv, Date.UTC(2026, 10, 25, 18, 0, 0), async () => ({
    ok: true,
    items: []
  }));
  assert.equal(aRes.skipped, false);
  assert.equal(aRes.window, 'afternoon-15');
  assert.equal(aRes.soapCalls, 22);

  const healthRes = await workerMod.default.fetch(new Request('https://worker.test/api/health'), {}, {});
  const healthJson = await healthRes.json();
  assert.equal(healthJson.version, '4.1.1');
  assert.equal(healthJson.autoFleetScan.retentionDays, 14);
  assert.equal(healthJson.autoFleetScan.tripRetentionDays, 3);
  assert.deepEqual(healthJson.autoHorariosScan.scheduleWindows, ['03:00-04:30 ART', '15:00-16:00 ART']);

  const rec904B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '1038.json'), 'utf8'));
  const brs904B = parseRouteBranches(rec904B);
  const stPuerto = stopMap.get('CT31181');
  const bus4127 = {
    lat: -27.474451,
    lng: -58.845655,
    gpsMs: Date.now(),
    descripcionBandera: 'PUERTO UNNE X SARMIENTO',
    eta: { valid: true, minutes: 16 }
  };
  const traj4127 = resolveBusTrajectory(bus4127, 'CT31181', { lat: stPuerto.lat, lng: stPuerto.lng }, brs904B, {
    trail: [
      { lat: -27.471719, lng: -58.842003, ts: Date.now() - 120000, gpsMs: Date.now() - 120000 },
      { lat: -27.474451, lng: -58.845655, ts: Date.now(), gpsMs: Date.now() }
    ]
  });
  assert.equal(traj4127?.leg, 'full_cycle');
  assert.ok(traj4127.totalMeters > 35000);

  const hor904B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '1038.json'), 'utf8'));
  const m904B = buildLineScheduleModel(1038, brs904B, hor904B, 'habil');
  const vBranch904B = brs904B.find((b) => b.git === 'V-SAPU');
  assert.ok(vBranch904B, 'Expected V-SAPU branch on 904B');
  const s4Pt = [-27.474209, -58.855297]; // General Belgrano bridge eastbound (Corrientes approach)
  const busGalvezS4 = {
    lat: s4Pt[0],
    lng: s4Pt[1],
    desvio: { status: 'late', seconds: -(20 * 60 + 46) },
    descripcionBandera: 'UNNE PUERTO X SARMIENTO',
    isOppositeLeg: false,
    trajectory: { leg: 'full_cycle', directionSource: 'eta', isOppositeLeg: false, totalMeters: 39830 },
    routeMeters: 39830
  };
  const endCaseGalvezS4 = detectEndingServiceBusForStop(
    m904B,
    'CT31181',
    { lat: stPuerto.lat, lng: stPuerto.lng },
    busGalvezS4,
    21 * 3600 + 27 * 60 + 15
  );
  assert.equal(endCaseGalvezS4?.isEndingService, true);
  assert.equal(endCaseGalvezS4?.endingTrip?.serviceNumber, 4);
  console.log('  ✓ Verified 7-day retention, 2-window horarios scanner, DO optimizations, CSS overflow fix, and 904B ending-service guards');
}

console.log('10. Testing v2.6.1 features (Night Map zero-API, Holidays, Schedule PNG/JPG Exporter, Finished-Service Coherence, Telemetry, Ride Mode, Centering/Filter fixes, strict exclusions)...');
{
  // 10a) Holidays (Argentina national + movable Easter/Carnival + Corrientes local)
  assert.equal(getHolidayInfo('2026-05-01')?.name, 'Día del Trabajador');
  assert.equal(getCalendarTipoDiaWithHolidays('2026-05-01').tipo, 'domingo');
  assert.equal(getHolidayInfo('2026-02-16')?.name, 'Carnaval (Lunes)');
  assert.equal(getHolidayInfo('2026-04-03')?.name, 'Viernes Santo');
  assert.equal(getHolidayInfo('2026-05-03')?.scope, 'corrientes');
  assert.equal(getHolidayInfo('2026-09-24')?.scope, 'corrientes');
  assert.equal(getCalendarTipoDiaWithHolidays('2026-06-10').tipo, 'habil');
  assert.equal(getCalendarTipoDiaWithHolidays('2026-06-10').holiday, null);

  // Load route branches cache for telemetry & schedule export checks
  const routeBranchesCache = new Map();
  for (const l of catalogo.lineas) {
    const rec = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', `${l.codigo}.json`), 'utf8'));
    routeBranchesCache.set(Number(l.codigo), parseRouteBranches(rec));
  }

  // 10b) Customizable PNG/JPG Schedule Image Exporter (Ida/Vuelta, Service filter, Custom stop selection)
  const br106 = routeBranchesCache.get(351);
  const hor106B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '351.json'), 'utf8'));
  const m106B = buildLineScheduleModel(351, br106, hor106B, 'habil');

  const keyStops0 = pickKeyStopsForBranch(br106[0], 7);
  const ordered0 = dedupeOrderedStops(br106[0]);
  assert.ok(keyStops0.has(ordered0[0].id), 'Key stops must always include first cabecera');
  assert.ok(keyStops0.has(ordered0[ordered0.length - 1].id), 'Key stops must always include final cabecera');
  assert.ok(keyStops0.size <= 7 && keyStops0.size >= 2);

  const customSet0 = new Set([ordered0[0].id, ordered0[3].id, ordered0[10].id, ordered0[ordered0.length - 1].id]);
  const ordered1 = dedupeOrderedStops(br106[1]);
  const customSet1 = new Set([ordered1[0].id, ordered1[5].id, ordered1[ordered1.length - 1].id]);
  const exportBothS5 = buildScheduleExportSections(m106B, br106, {
    mode: 'both',
    activeBranchIdx: 0,
    serviceFilter: '5',
    selectedStopIdsByBranch: new Map([
      [0, customSet0],
      [1, customSet1]
    ])
  });
  assert.equal(exportBothS5.sections.length, 2, 'Mode "both" must produce both Ida and Vuelta sections');
  assert.equal(exportBothS5.sections[0].dirLabel, 'IDA');
  assert.equal(exportBothS5.sections[1].dirLabel, 'VUELTA');
  assert.equal(exportBothS5.sections[0].stops.length, customSet0.size, 'Ida section must include ONLY user-selected stops');
  assert.equal(exportBothS5.sections[1].stops.length, customSet1.size, 'Vuelta section must include ONLY user-selected stops');
  assert.ok(exportBothS5.sections[0].columns.every((c) => c.srv === 5), 'Service filter "5" must only include Srv 5 trips');
  assert.ok(exportBothS5.sections[1].columns.every((c) => c.srv === 5), 'Service filter "5" must only include Srv 5 trips on Vuelta');

  // 10c) Coherent Service/Turno Completion Engine (Dabrio 106B Srv 5, Galvez 904B Srv 4 delayed, Relevo chofer vs coche)
  const s5Block106B = m106B.blocks.find((b) => b.serviceNumber === 5 && b.turnoIndex === 1);
  assert.ok(s5Block106B, '106B Lun–Vie must have Servicio 5 Turno 1');
  const s5LastTrip = s5Block106B.trips[s5Block106B.trips.length - 1];
  const s5EndStops = s5LastTrip.branch.orderedStops;
  const s5TerminalTip = s5LastTrip.branch.pts[s5LastTrip.branch.pts.length - 1];
  const s5ApproachStop = s5EndStops[Math.max(0, s5EndStops.length - 5)]; // ~1 km before Cabecera Barrio Nuevo

  const dabrioUnit = {
    identificadorCoche: '2976',
    choferNombre: 'DABRIO JUAN',
    lat: s5ApproachStop.lat,
    lng: s5ApproachStop.lng,
    rawLat: s5ApproachStop.lat,
    rawLng: s5ApproachStop.lng,
    ultimaFechaHoraGPS: '27/11/2026 13:46:51',
    desvio: { status: 'late', seconds: -90, raw: '-01:30' },
    serviceNumber: 5,
    turnoIndex: 1,
    _matchedTrip: s5LastTrip
  };
  // At 15:24 (real mobile screenshot case): MUST be finished & snapped to Cabecera Barrio Nuevo!
  const dabrio1524 = evaluateServiceCompletionStatus(dabrioUnit, m106B, 15 * 3600 + 24 * 60, {
    entityType: 'chofer',
    blockInfo: s5Block106B
  });
  assert.equal(dabrio1524.finished, true, 'Dabrio 106B Srv 5 at 15:24 must be marked finished');
  assert.equal(dabrio1524.snapToTerminal, true, 'Dabrio 106B Srv 5 must snap to finishing terminal');
  assert.ok(
    distanceMeters(dabrio1524.terminalLat, dabrio1524.terminalLng, s5TerminalTip[0], s5TerminalTip[1]) < 1,
    'Dabrio terminal snap coordinates must match exact end of Srv 5 branch polyline (punta de línea)'
  );
  // At 13:53 (just 4 min after 13:49 scheduled end, 2.5 min after delay-adjusted 13:50:30): MUST already be finished (no 15-min lingering "En línea")!
  const dabrio1353 = evaluateServiceCompletionStatus(dabrioUnit, m106B, 13 * 3600 + 53 * 60, {
    entityType: 'coche',
    blockInfo: s5Block106B
  });
  assert.equal(dabrio1353.finished, true, 'Dabrio 106B Srv 5 at 13:53 must already be marked finished');
  // At 13:47:10 (still before scheduled end, fresh 19 s GPS, >850 m away): MUST stay active!
  const s5MidStop = s5EndStops[Math.floor(s5EndStops.length * 0.55)];
  const dabrio1347Active = evaluateServiceCompletionStatus(
    { ...dabrioUnit, lat: s5MidStop.lat, lng: s5MidStop.lng, rawLat: s5MidStop.lat, rawLng: s5MidStop.lng },
    m106B,
    13 * 3600 + 47 * 60 + 10,
    { entityType: 'coche', blockInfo: s5Block106B }
  );
  assert.equal(dabrio1347Active.finished, false, 'Dabrio while still mid-route with fresh GPS before end must stay active');

  // Galvez 904B Srv 4 (scheduled end 21:21, delayed -20:46 -> expected finish ~21:41:46):
  const brs904B = routeBranchesCache.get(1038);
  const hor904B = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '1038.json'), 'utf8'));
  const m904B = buildLineScheduleModel(1038, brs904B, hor904B, 'habil');
  const s4Block904B = m904B.blocks.find((b) => b.serviceNumber === 4 && b.turnoIndex === 2) ||
    m904B.blocks.filter((b) => b.serviceNumber === 4).slice(-1)[0];
  const s4LastTrip = s4Block904B.trips[s4Block904B.trips.length - 1];
  const s4MidPt = s4LastTrip.branch.pts[Math.floor(s4LastTrip.branch.pts.length * 0.65)]; // ~5+ km from Puerto
  const galvezDelayedUnit = {
    identificadorCoche: '4127',
    choferNombre: 'GALVEZ',
    lat: s4MidPt[0],
    lng: s4MidPt[1],
    rawLat: s4MidPt[0],
    rawLng: s4MidPt[1],
    ultimaFechaHoraGPS: '27/11/2026 21:26:50',
    desvio: { status: 'late', seconds: -(20 * 60 + 46), raw: '-20:46' },
    serviceNumber: 4,
    turnoIndex: s4Block904B.turnoIndex,
    _matchedTrip: s4LastTrip
  };
  const galvezAt2127 = evaluateServiceCompletionStatus(galvezDelayedUnit, m904B, 21 * 3600 + 27 * 60 + 15, {
    entityType: 'coche',
    blockInfo: s4Block904B
  });
  assert.equal(galvezAt2127.finished, false, 'Heavily delayed Galvez 5+ km from Puerto at 21:27 MUST stay En línea');
  const s4PuertoStop = s4LastTrip.branch.orderedStops[s4LastTrip.branch.orderedStops.length - 1];
  const galvezAt2144 = evaluateServiceCompletionStatus(
    {
      ...galvezDelayedUnit,
      lat: s4PuertoStop.lat,
      lng: s4PuertoStop.lng,
      rawLat: s4PuertoStop.lat,
      rawLng: s4PuertoStop.lng,
      ultimaFechaHoraGPS: '27/11/2026 21:41:50'
    },
    m904B,
    21 * 3600 + 44 * 60,
    { entityType: 'coche', blockInfo: s4Block904B }
  );
  assert.equal(galvezAt2144.finished, true, 'Galvez at 21:44 after arriving at Puerto must be marked finished');
  assert.equal(galvezAt2144.snapToTerminal, true);

  // Relevo-en-línea block: driver finishes turno, car stays active with relieving driver!
  const relevoBlock = m904B.blocks.find((b) => b.relevoToNext) || m106B.blocks.find((b) => b.relevoToNext);
  assert.ok(relevoBlock, 'Expected at least one relevoToNext block on 904B or 106B');
  const relModel = m904B.blocks.includes(relevoBlock) ? m904B : m106B;
  const relEndSec = relevoBlock.endSec;
  const relHH = String(Math.floor((relEndSec - 120) / 3600) % 24).padStart(2, '0');
  const relMM = String(Math.floor(((relEndSec - 120) % 3600) / 60)).padStart(2, '0');
  const relLastTr = relevoBlock.trips[relevoBlock.trips.length - 1];
  const relEndPt = relLastTr.branch.pts[relLastTr.branch.pts.length - 1];
  const relUnit = {
    lat: relEndPt[0],
    lng: relEndPt[1],
    ultimaFechaHoraGPS: `27/11/2026 ${relHH}:${relMM}:00`,
    desvio: { status: 'ok', seconds: 0 }
  };
  assert.equal(
    evaluateServiceCompletionStatus(relUnit, relModel, relEndSec + 180, { entityType: 'coche', blockInfo: relevoBlock }).finished,
    false,
    'Car on relevoToNext block continues with relieving driver'
  );
  const relDrvComp = evaluateServiceCompletionStatus(relUnit, relModel, relEndSec + 180, {
    entityType: 'chofer',
    blockInfo: relevoBlock
  });
  assert.equal(relDrvComp.finished, true, 'Driver on relevoToNext block MUST be marked finished after relevo');
  assert.equal(relDrvComp.reason, 'turno_ended');

  // v3.1.5 / v3.1.6: Once scheduled end of service/turno (NOT relevo) arrives + >= 3 min without GPS,
  // ALWAYS snap to the exact ending polyline endpoint (punta de línea of that bandera), NOT the last tagged stop,
  // regardless of where last GPS was seen (even 15+ km away!)
  {
    const unneStartPt = s4LastTrip.branch.pts[0]; // ~15+ km away from Puerto (UNNE Resistencia)
    const s4PuertoTip = s4LastTrip.branch.pts[s4LastTrip.branch.pts.length - 1];
    assert.ok(distanceMeters(unneStartPt[0], unneStartPt[1], s4PuertoTip[0], s4PuertoTip[1]) > 12000);
    const fmtHM = (sec) => {
      const s = ((Math.round(sec) % 86400) + 86400) % 86400;
      return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}`;
    };
    const gpsBeforeEnd = fmtHM(s4Block904B.endSec - 240);
    const far904Unit = {
      identificadorCoche: '4131',
      choferNombre: 'PUCHETA',
      lat: unneStartPt[0],
      lng: unneStartPt[1],
      rawLat: unneStartPt[0],
      rawLng: unneStartPt[1],
      ultimaFechaHoraGPS: `27/11/2026 ${gpsBeforeEnd}:00`,
      desvio: { status: 'late', seconds: -900, raw: '-15:00' },
      serviceNumber: s4Block904B.serviceNumber,
      turnoIndex: s4Block904B.turnoIndex,
      _matchedTrip: s4LastTrip
    };
    // Exactly at scheduled end time + 4 min no GPS (>= 3 min) -> MUST finish and snap straight to Puerto polyline tip!
    const far904Done = evaluateServiceCompletionStatus(far904Unit, m904B, s4Block904B.endSec + 5, {
      entityType: 'coche',
      blockInfo: s4Block904B
    });
    assert.equal(far904Done.finished, true, '904B past scheduled end with >= 3 min no GPS must finish even if last GPS was in Resistencia');
    assert.equal(far904Done.snapToTerminal, true, '904B finished non-relevo service MUST snap to Puerto even from 15+ km away');
    assert.ok(
      distanceMeters(far904Done.terminalLat, far904Done.terminalLng, s4PuertoTip[0], s4PuertoTip[1]) < 1,
      '904B terminal snap must land at the exact Puerto polyline tip'
    );

    // Half-lap ("x vueltas y media") shift: 106B S1T1 (2.5 vueltas, starts at Barrio Nuevo, ends at Puerto!)
    const halfLapBlk = m106B.blocks.find((b) => !b.relevoToNext && b.shiftLaps && b.shiftLaps % 1 !== 0);
    assert.ok(halfLapBlk, 'Expected a non-relevo half-lap block on 106B');
    const hlLastTrip = halfLapBlk.trips[halfLapBlk.trips.length - 1];
    const hlStartPt = hlLastTrip.branch.pts[0]; // opposite end of the line
    const hlExpectedTip = hlLastTrip.branch.pts[hlLastTrip.branch.pts.length - 1];
    const hlGpsHM = fmtHM(halfLapBlk.endSec - 300);
    const hlRes = evaluateServiceCompletionStatus(
      {
        identificadorCoche: '2950',
        lat: hlStartPt[0],
        lng: hlStartPt[1],
        rawLat: hlStartPt[0],
        rawLng: hlStartPt[1],
        ultimaFechaHoraGPS: `27/11/2026 ${hlGpsHM}:00`,
        desvio: { status: 'ok', seconds: 0 }
      },
      m106B,
      halfLapBlk.endSec + 10,
      { entityType: 'coche', blockInfo: halfLapBlk }
    );
    assert.equal(hlRes.finished, true, 'Half-lap shift at endSec + >= 3 min no GPS must finish');
    assert.equal(hlRes.snapToTerminal, true, 'Half-lap shift must snap to its exact opposite ending terminal');
    assert.ok(
      distanceMeters(hlRes.terminalLat, hlRes.terminalLng, hlExpectedTip[0], hlExpectedTip[1]) < 1,
      'Half-lap shift must snap to the exact polyline endpoint of that shift (not last tagged stop or starting terminal)'
    );

    // v3.1.6 regression (user screenshot 106A #3093 FIN):
    // Punta de línea MUST be the exact tip of the ending branch polyline (yellow PUERTO - PIRAYUI tip at -27.504192, -58.787558),
    // NEVER the last tagged stop (RUTA 12 - TUPAC AMATU VUELTA, which sits >1.2 km earlier!).
    const brs106A = routeBranchesCache.get(350);
    const hor106A = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '350.json'), 'utf8'));
    const m106A = buildLineScheduleModel(350, brs106A, hor106A, 'habil');
    const pirayuiBlk = m106A.blocks.find(
      (b) => !b.relevoToNext && /PUERTO\s*-\s*PIRAYUI/i.test(b.trips.at(-1)?.branch?.bandera || '')
    );
    assert.ok(pirayuiBlk, '106A must have a non-relevo block ending on PUERTO - PIRAYUI (yellow trace)');
    const pLastTrip = pirayuiBlk.trips[pirayuiBlk.trips.length - 1];
    const pYellowTip = pLastTrip.branch.pts[pLastTrip.branch.pts.length - 1];
    const pLastTaggedStop = pLastTrip.branch.orderedStops[pLastTrip.branch.orderedStops.length - 1];
    const pGpsHM = fmtHM(pirayuiBlk.endSec - 300);
    const pRes = evaluateServiceCompletionStatus(
      {
        identificadorCoche: '3093',
        lat: pLastTaggedStop.lat,
        lng: pLastTaggedStop.lng,
        rawLat: pLastTaggedStop.lat,
        rawLng: pLastTaggedStop.lng,
        ultimaFechaHoraGPS: `27/11/2026 ${pGpsHM}:00`,
        desvio: { status: 'ok', seconds: 0 }
      },
      m106A,
      pirayuiBlk.endSec + 10,
      { entityType: 'coche', blockInfo: pirayuiBlk }
    );
    assert.equal(pRes.finished, true, '106A #3093 after endSec + >= 3 min no GPS must finish');
    assert.equal(pRes.snapToTerminal, true, '106A #3093 must snap to Pirayuí yellow trace endpoint');
    assert.ok(
      distanceMeters(pRes.terminalLat, pRes.terminalLng, pYellowTip[0], pYellowTip[1]) < 1,
      '106A #3093 must snap to exact tip of PUERTO - PIRAYUI yellow polyline (-27.504192, -58.787558)'
    );
    assert.ok(
      distanceMeters(pRes.terminalLat, pRes.terminalLng, pLastTaggedStop.lat, pLastTaggedStop.lng) > 1000,
      '106A #3093 terminal snap must be >1 km beyond last tagged stop (RUTA 12 - TUPAC AMATU VUELTA)'
    );

    const puerto106ABlk = m106A.blocks.find(
      (b) => !b.relevoToNext && /PIRAYUI\s*-\s*PUERTO/i.test(b.trips.at(-1)?.branch?.bandera || '')
    );
    assert.ok(puerto106ABlk, '106A must also have a non-relevo block ending on PIRAYUI - PUERTO (blue trace)');
    const bLastTrip = puerto106ABlk.trips[puerto106ABlk.trips.length - 1];
    const bBlueTip = bLastTrip.branch.pts[bLastTrip.branch.pts.length - 1];
    const bRes = evaluateServiceCompletionStatus(
      {
        identificadorCoche: '3094',
        lat: bLastTrip.branch.pts[0][0],
        lng: bLastTrip.branch.pts[0][1],
        rawLat: bLastTrip.branch.pts[0][0],
        rawLng: bLastTrip.branch.pts[0][1],
        ultimaFechaHoraGPS: `27/11/2026 ${fmtHM(puerto106ABlk.endSec - 300)}:00`,
        desvio: { status: 'ok', seconds: 0 }
      },
      m106A,
      puerto106ABlk.endSec + 10,
      { entityType: 'coche', blockInfo: puerto106ABlk }
    );
    assert.equal(bRes.finished, true);
    assert.equal(bRes.snapToTerminal, true);
    assert.ok(
      distanceMeters(bRes.terminalLat, bRes.terminalLng, bBlueTip[0], bBlueTip[1]) < 1,
      '106A blue-trace ending block must snap to exact tip of PIRAYUI - PUERTO polyline'
    );

    // Chained relevo car: while still in T2 -> NOT finished; once T2 ends + >= 3 min no GPS -> finished & snapped to T2 ending terminal!
    const chainedT2 = relModel.blocks.find(
      (b) => b.serviceNumber === relevoBlock.serviceNumber && b.startSec >= relevoBlock.endSec && !b.relevoToNext
    );
    if (chainedT2) {
      const carAfterT2 = evaluateServiceCompletionStatus(relUnit, relModel, chainedT2.endSec + 180, {
        entityType: 'coche',
        blockInfo: relevoBlock
      });
      assert.equal(carAfterT2.finished, true, 'Car on chained relevo service must finish once final chained turno ends + 3 min no GPS');
      assert.equal(carAfterT2.snapToTerminal, true, 'Car finishing chained relevo service must snap to final ending terminal');
    }
  }

  // 10d) Telemetry module (Bridge monitor, Bunching, Punctuality, Ending badge, Physical telemetry without trail, Upcoming stops, Opposite stop, 7-day profile, Share)
  const bridgeHeavy = computeBridgeStatus([
    { codigoLinea: 1038, lat: -27.465, lng: -58.862, desvio: { status: 'late', seconds: -18 * 60 } },
    { codigoLinea: 1039, lat: -27.468, lng: -58.865, desvio: { status: 'late', seconds: -16 * 60 } }
  ]);
  assert.equal(bridgeHeavy.available, true);
  assert.equal(bridgeHeavy.status, 'heavy');
  assert.equal(bridgeHeavy.onBridgeCount, 2);

  const bunchAlerts = detectBunchingAndGaps([
    { codigoLinea: 351, descripcionLinea: '106B', eta: { valid: true, minutes: 3 } },
    { codigoLinea: 351, descripcionLinea: '106B', eta: { valid: true, minutes: 4 } },
    { codigoLinea: 351, descripcionLinea: '106B', eta: { valid: true, minutes: 26 } }
  ]);
  assert.equal(bunchAlerts.length, 1);
  assert.equal(bunchAlerts[0].kind, 'bunching');
  assert.equal(bunchAlerts[0].gapMin, 22);

  const punct = computeNetworkPunctuality([
    { codigoLinea: 351, desvio: { status: 'ok', seconds: -60 } },
    { codigoLinea: 351, desvio: { status: 'late', seconds: -10 * 60 } },
    { codigoLinea: 1038, desvio: { status: 'ahead', seconds: 5 * 60 } }
  ]);
  assert.equal(punct.totalWithDesvio, 3);
  assert.equal(punct.late, 1);
  assert.equal(punct.ahead, 1);
  assert.equal(punct.onTime, 1);
  assert.ok(punct.perLine.has(351));

  const endBadge = classifyBusEndingBadge({ _matchedTrip: { nextTrip: null, blockInfo: { endPlace: 'Puerto', relevoToNext: false } } });
  assert.equal(endBadge?.kind, 'ending');
  assert.equal(classifyBusEndingBadge({ _matchedTrip: { nextTrip: null, blockInfo: { relevoToNext: true } } }), null);

  const phys = computeBusPhysicalTelemetry(
    { lat: -27.47, lng: -58.83 },
    {
      trail: [
        { lat: -27.472, lng: -58.83, gpsMs: 100000 },
        { lat: -27.47, lng: -58.83, gpsMs: 130000 }
      ]
    },
    null
  );
  assert.ok(phys.speedKmh > 15 && phys.speedKmh < 40, `Expected realistic speed, got ${phys.speedKmh}`);
  assert.equal('trail' in phys, false, 'GPS trail ("estela") must be removed from telemetry output');

  const physFin = computeBusPhysicalTelemetry({ serviceFinished: true, finishedPlace: 'Barrio Nuevo' }, null, null);
  assert.equal(physFin.stateKind, 'finished');
  assert.ok(physFin.stateLabel.includes('Servicio finalizado') && physFin.stateLabel.includes('B° Nuevo'));

  const sampleStart = br106[0].orderedStops[2];
  const opp = findOppositeStop(
    { id: sampleStart.id, lat: sampleStart.lat, lng: sampleStart.lng },
    { stopById: stopMap, paradas: catalogo.paradas },
    routeBranchesCache
  );
  assert.ok(opp && opp.id !== sampleStart.id, 'Should find opposite-direction stop nearby');

  const prof = buildEntitySevenDayProfile(
    'coche',
    '4127',
    {
      lines: {
        '1038': {
          descripcionLinea: '904B',
          coches: [{ coche: '4127', esAdaptado: true, lastSeenAt: 1000 }],
          dayObsByDay: {
            '2026-11-26': [{ coche: '4127', choferNombre: 'GALVEZ', choferLegajo: 'L1', lastServiceNum: 4, lastTurnoIdx: 2, lastSeenAt: 1000 }]
          }
        }
      }
    },
    [],
    lineByCode
  );
  assert.equal(prof.id, '4127');
  assert.deepEqual(prof.lines, ['904B']);
  assert.equal(prof.days.length, 1);

  const shareTxt = formatServiceShareText('904B', 'Lun–Vie', { serviceNumber: 4 }, [
    { turnoIndex: 1, startSec: 5 * 3600, endSec: 13 * 3600, lapsCount: 4, startPlace: 'Puerto', endPlace: 'Puerto', trips: [] }
  ]);
  assert.ok(shareTxt.includes('Direct') && shareTxt.includes('Servicio 4'));

  // 10e) v2.7.0 Natural Spanish TTS formatting (exact user examples + stop cleanup)
  assert.equal(formatCocheForTts('2976'), 'veintinueve setenta y seis');
  assert.equal(formatCocheForTts('3035'), 'treinta treinta y cinco');
  assert.equal(formatCocheForTts('4100'), 'cuarenta y uno cero cero');
  assert.equal(formatCocheForTts('4122'), 'cuarenta y uno veintidós');
  assert.equal(formatCocheForTts('2905'), 'veintinueve cero cinco');
  assert.equal(formatCocheForTts('3000'), 'treinta cero cero');
  assert.equal(formatLineaForTts('106B'), 'ciento seis B');
  assert.equal(formatLineaForTts('904B'), 'novecientos cuatro B');
  assert.equal(formatStopNameForTts('AV. PEDRO FERRÉ - BRASIL IDA'), 'Avenida Pedro Ferré y Brasil');
  assert.equal(formatStopNameForTts('Bº QUINTANA / GRAL. PAZ VTA'), 'Barrio Quintana y General Paz');
  const speech2976 = buildArrivalSpeechMessage({ lineName: '106B', coche: '2976', etaMin: 3 });
  assert.ok(
    speech2976.includes('ciento seis B') && speech2976.includes('veintinueve setenta y seis') && speech2976.includes('3 minutos'),
    `Unexpected arrival speech: ${speech2976}`
  );

  // 10f) v2.7.0 Uber-style Live Notification Payload + LiveTripTracker (Waiting -> Minute-by-Minute -> Subir -> A Bordo stop-by-stop -> Bajar)
  const bar0 = buildUberProgressLine(0, { segments: 10 });
  const bar50 = buildUberProgressLine(0.5, { segments: 10 });
  const bar100 = buildUberProgressLine(1, { segments: 10 });
  assert.ok(bar0.startsWith('🚌') && bar0.endsWith('◉'));
  assert.ok(bar50.indexOf('🚌') > bar0.indexOf('🚌') && bar100.indexOf('🚌') > bar50.indexOf('🚌'));

  const notifWaiting = buildUberNotificationPayload({
    phase: 'waiting',
    lineName: '106B',
    coche: '2976',
    choferNombre: 'DABRIO JUAN',
    scheduledHHMM: '13:45',
    etaMin: 4,
    distM: 1200,
    progress01: 0.5,
    minuteByMinute: true,
    originStop: { id: 'CT31498', nombre: 'AV. PEDRO FERRÉ - BRASIL IDA' }
  });
  assert.ok(notifWaiting.title.includes('106B') && notifWaiting.title.includes('4 min') && notifWaiting.title.includes('#2976'));
  assert.ok(notifWaiting.body.includes('🚌') && notifWaiting.body.includes('◉'), 'Notification must contain left->right bus progress bar');
  assert.ok(notifWaiting.body.includes('DABRIO JUAN') && notifWaiting.body.includes('Prog. real: 13:45'));
  assert.ok(notifWaiting.actions.some((a) => a.action === 'board'), 'Waiting notification must expose Subir action');

  let watchCb = null;
  let clearedId = null;
  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      geolocation: {
        watchPosition: (cb) => {
          watchCb = cb;
          return 77;
        },
        clearWatch: (id) => {
          clearedId = id;
        }
      }
    }
  });
  try {
    const announcedLog = [];
    const arrivedStops = [];
    const tracker = new LiveTripTracker({
      onAnnounce: (msg) => announcedLog.push(msg),
      onStopArrival: (ev) => arrivedStops.push(ev)
    });

    const boardStop = br106[0].orderedStops[2];
    const nextStopA = br106[0].orderedStops[3];
    const nextStopB = br106[0].orderedStops[4];

    tracker.startWaiting({
      stop: boardStop,
      lineName: '106B',
      codLinea: 351,
      bus: {
        codigoLinea: 351,
        descripcionLinea: '106B',
        identificadorCoche: '2976',
        choferNombre: 'DABRIO JUAN',
        turnoProgramado: '13:45',
        eta: { minutes: 4, valid: true },
        routeMeters: 1600,
        _matchedBranch: br106[0]
      },
      minuteByMinute: true,
      ttsEnabled: false,
      soundEnabled: false
    });
    assert.equal(tracker.phase, 'waiting');
    assert.equal(tracker.scheduledHHMM, '13:45');

    // Minute-by-minute countdown tick: 4 -> 3 -> 2
    tracker.updateFromArrivals([
      {
        codigoLinea: 351,
        descripcionLinea: '106B',
        identificadorCoche: '2976',
        choferNombre: 'DABRIO JUAN',
        turnoProgramado: '13:45',
        eta: { minutes: 3, valid: true },
        routeMeters: 1200,
        _matchedBranch: br106[0]
      }
    ], boardStop);
    assert.ok(announcedLog.some((m) => m.includes('veintinueve setenta y seis') && m.includes('3 minutos')));

    // User presses "Subir" while bus is 3 min away -> arms boarding_armed!
    tracker.requestBoard({ routeBranchesCache });
    assert.equal(tracker.phase, 'boarding_armed');

    // Bus arrives at stop (eta: 0) -> auto-transitions into A Bordo (onboard)!
    tracker.updateFromArrivals([
      {
        codigoLinea: 351,
        descripcionLinea: '106B',
        identificadorCoche: '2976',
        choferNombre: 'DABRIO JUAN',
        turnoProgramado: '13:45',
        eta: { minutes: 0, valid: true },
        routeMeters: 40,
        _matchedBranch: br106[0]
      }
    ], boardStop, routeBranchesCache);
    assert.equal(tracker.phase, 'onboard', 'Boarding-armed tracker must auto-enter onboard mode when bus arrives');

    // Simulate passenger GPS approaching stop #3 -> must trigger "Arribando, <cleanName>."!
    watchCb({ coords: { latitude: nextStopA.lat, longitude: nextStopA.lng } });
    assert.equal(arrivedStops.length, 1, 'Should announce arrival at first upcoming stop');
    assert.ok(
      arrivedStops[0].speech.startsWith('Arribando, '),
      `Expected "Arribando, ..." phrasing, got "${arrivedStops[0].speech}"`
    );
    // Repeated GPS at same stop must NOT duplicate announcement
    watchCb({ coords: { latitude: nextStopA.lat, longitude: nextStopA.lng } });
    assert.equal(arrivedStops.length, 1, 'Must not re-announce the same stop twice');

    // Move along to stop #4 -> must advance & announce second stop!
    watchCb({ coords: { latitude: nextStopB.lat, longitude: nextStopB.lng } });
    assert.equal(arrivedStops.length, 2, 'Should advance and announce next stop along route');
    assert.ok(arrivedStops[1].speech.startsWith('Arribando, '));

    // User presses "Bajar" -> exits cleanly and clears watchPosition!
    tracker.alight({ silent: true });
    assert.equal(tracker.phase, 'idle');
    assert.equal(clearedId, 77);

    // Backwards-compatible RideModeController check
    let triggeredPayload = null;
    const rc = new RideModeController({
      radiusMeters: 300,
      onTrigger: (p) => {
        triggeredPayload = p;
      }
    });
    assert.equal(rc.start({ id: 'CT31498', nombre: 'Junín y Mendoza', lat: -27.468, lng: -58.836 }, { sound: false, tts: false }), true);
    watchCb({ coords: { latitude: -27.48, longitude: -58.836 } });
    assert.equal(triggeredPayload, null);
    watchCb({ coords: { latitude: -27.4685, longitude: -58.836 } });
    assert.ok(triggeredPayload && triggeredPayload.distM < 300);
    rc.stop();
  } finally {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }

  // 10g) Night Map zero-API + Foto 1/2 centering + Foto 3 filter pills + Strict Exclusions (NO satellite, NO battery saver, NO Trip Planner, NO PDF, NO GPS trail, NO inspector upcoming stops)
  assert.ok(MAP_TILES.dark && MAP_TILES.dark.darkFilter === true, 'MAP_TILES.dark must use darkFilter: true');
  assert.ok(MAP_TILES.dark.url.includes('tile.openstreetmap.org'), 'Night map must reuse cached OSM tiles with zero external API');
  const cssSrc = await fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8');
  assert.ok(cssSrc.includes('.leaflet-tile-pane.osm-dark-filter'), 'styles.css must define .osm-dark-filter for night map');
  assert.ok(
    cssSrc.includes('#fleet-roster-quick-filters') && cssSrc.includes('flex-shrink: 0') && cssSrc.includes('flex-wrap: wrap'),
    'styles.css must prevent vertical squashing of #fleet-roster-quick-filters'
  );
  const mapSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'map.js'), 'utf8');
  assert.ok(mapSrc.includes("getElementById('bus-inspector')") && mapSrc.includes('getBoundingClientRect'), 'map.js _getPadding must account for live #bus-inspector height');
  assert.ok(mapSrc.includes('_resolveBusChipEta'), 'map.js must render FIN/ÚLT badge instead of bogus YA on finished/offline tracked buses');
  const tripPlannerExists = await fs
    .access(path.join(ROOT, 'docs', 'js', 'trip-planner.js'))
    .then(() => true)
    .catch(() => false);
  assert.equal(tripPlannerExists, false, 'docs/js/trip-planner.js must be deleted');

  for (const rel of ['docs/index.html', 'docs/css/styles.css', 'docs/js/config.js', 'docs/js/map.js', 'docs/js/telemetry.js', 'docs/js/ui-extras.js']) {
    const content = await fs.readFile(path.join(ROOT, rel), 'utf8');
    assert.equal(/arcgisonline|world_imagery|map-style="sat|mapa satelital/i.test(content), false, `${rel} must NOT contain satellite map`);
    assert.equal(/batterySaver|dataSaver|ahorro de bater[íi]a/i.test(content), false, `${rel} must NOT contain battery/data saver mode`);
    assert.equal(/trip-planner|cómo llego|como llego|drawBusTrail|buildPrintableScheduleHtml|btn-rec-print|insp-upcoming|buildBusUpcomingStops|btn-led-board|led-board-overlay|openLedBoard|renderLedBoard|mini-action-led/i.test(content), false, `${rel} must NOT contain removed features`);
  }

  // 10h) Real PNG PWA icons exist & have valid PNG signature
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const fn of ['icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'apple-touch-icon.png']) {
    const buf = await fs.readFile(path.join(ROOT, 'docs', 'icons', fn));
    assert.ok(buf.length > 500 && buf.subarray(0, 8).equals(pngSig), `${fn} must be a valid PNG file`);
  }

  // 10i) Unified driver-overrides.json sync check across all 3 runtime files
  execFileSync('node', ['scripts/sync-drivers.mjs', '--check'], { cwd: ROOT, stdio: 'pipe' });

  // 10j) Capacitor 7 + Native Android Foreground Service + v2.9.0 Immortal Background, Modo Simple, Startup Permissions & Updater
  const notifOnboard = buildUberNotificationPayload({
    phase: 'onboard',
    lineName: '106B',
    coche: '2976',
    choferNombre: 'DABRIO JUAN',
    scheduledHHMM: '13:45',
    nextStop: { cleanName: 'Junín y Mendoza' },
    distToNextM: 180,
    remainingStops: 5,
    finalStopName: 'Puerto',
    progress01: 0.4
  });
  assert.ok(notifOnboard.body.includes('Junín y Mendoza'), 'Onboard notification must list next stop');
  assert.equal(/[━◉]/.test(notifOnboard.body), false, 'Onboard notification must NOT include straight arrival progress bar');

  const { compareSemver, isRemoteVersionNewer, APP_VERSION, APP_VERSION_CODE } = await importLocal('docs/js/updater.js');
  assert.equal(compareSemver('2.9.0', '2.8.0'), 1);
  assert.equal(compareSemver('2.9.0', '2.9.0'), 0);
  assert.equal(compareSemver('2.8.9', '2.9.0'), -1);
  assert.equal(isRemoteVersionNewer({ versionName: '2.8.0', versionCode: 280 }, { version: '2.9.0', versionCode: 290 }), true);
  assert.equal(isRemoteVersionNewer({ versionName: '2.9.0', versionCode: 290 }, { version: '2.9.0', versionCode: 290 }), false);

  const pkgJson = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const verJson = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'version.json'), 'utf8'));
  const gradleSrc = await fs.readFile(path.join(ROOT, 'android', 'app', 'build.gradle'), 'utf8');
  assert.equal(verJson.version, pkgJson.version, 'docs/version.json version must match package.json');
  assert.equal(verJson.version, APP_VERSION, 'updater.js APP_VERSION must match docs/version.json');
  assert.equal(verJson.versionCode, APP_VERSION_CODE, 'updater.js APP_VERSION_CODE must match docs/version.json');
  assert.ok(gradleSrc.includes(`versionCode ${verJson.versionCode}`), 'build.gradle versionCode must match version.json');
  assert.ok(gradleSrc.includes(`versionName "${verJson.version}"`), 'build.gradle versionName must match version.json');

  const capCfg = JSON.parse(await fs.readFile(path.join(ROOT, 'capacitor.config.json'), 'utf8'));
  assert.equal(capCfg.appId, 'ar.corrientes.directgps');
  assert.equal(capCfg.webDir, 'docs');
  const androidJavaBase = path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps');
  for (const jf of [
    'MainActivity.java',
    'DirectGpsNativePlugin.java',
    'DirectGpsTripService.java',
    'DirectGpsWidgetProvider.java',
    'SpanishTtsFormatter.java',
    'RouteDistanceCalculator.java',
    'NativeScheduleLookup.java',
    'UberProgressBitmapRenderer.java'
  ]) {
    const src = await fs.readFile(path.join(androidJavaBase, jf), 'utf8');
    assert.ok(src.includes('package ar.corrientes.directgps;'), `${jf} must belong to package ar.corrientes.directgps`);
  }
  const tripSvcSrc = await fs.readFile(path.join(androidJavaBase, 'DirectGpsTripService.java'), 'utf8');
  assert.ok(tripSvcSrc.includes('ACTION_UPSERT_WATCH') && tripSvcSrc.includes('CHANNEL_LIVE_SILENT'), 'DirectGpsTripService must support persistent in-place watch alerts');
  assert.ok(tripSvcSrc.includes('PARTIAL_WAKE_LOCK') && tripSvcSrc.includes('scheduleWatchdogRestart') && tripSvcSrc.includes('KEY_PRIMARY_JSON'), 'DirectGpsTripService must hold WakeLock, persist primary trip, and survive task removal');
  assert.ok(tripSvcSrc.includes('ttsWakeLock') && tripSvcSrc.includes('reinitTtsEngine') && tripSvcSrc.includes('ACTION_HEARTBEAT_POLL'), 'DirectGpsTripService must keep background TTS alive with dedicated WakeLock, self-healing binder watchdog, and Doze heartbeat');
  assert.ok(tripSvcSrc.includes('getCustomRingtoneUri') && tripSvcSrc.includes('USAGE_ASSISTANCE_NAVIGATION_GUIDANCE'), 'DirectGpsTripService must support custom phone ringtone and navigation audio attributes');
  assert.ok(tripSvcSrc.includes('pollAllTargetsSafe') && tripSvcSrc.includes('catch (Throwable'), 'Background polling loop must never die on uncaught throwable');
  assert.ok(tripSvcSrc.includes('RouteDistanceCalculator.computeRouteDistance'), 'DirectGpsTripService must compute route-traced distance (not straight-line haversine)');
  assert.ok(tripSvcSrc.includes('DecoratedCustomViewStyle') && tripSvcSrc.includes('UberProgressBitmapRenderer.renderTrack'), 'DirectGpsTripService must render single-track Uber-style custom live notification');
  assert.equal(tripSvcSrc.includes('.setProgress('), false, 'DirectGpsTripService must NOT call .setProgress() (zero redundant progress bars)');
  assert.ok(tripSvcSrc.includes('playDeviceNotificationChime'), 'DirectGpsTripService must play chime before TTS');
  const onboardMethodMatch = tripSvcSrc.match(/private Notification buildOnboardNotification\([\s\S]*?\n    \}/);
  assert.ok(onboardMethodMatch, 'DirectGpsTripService must define buildOnboardNotification');
  assert.equal(onboardMethodMatch[0].includes('notif_uber_'), false, 'Native buildOnboardNotification must NOT use Uber arrival progress track');

  for (const xmlRel of [
    'layout/notif_uber_compact.xml',
    'layout/notif_uber_expanded.xml',
    'layout/notif_onboard_expanded.xml',
    'drawable/notif_uber_card_bg.xml',
    'xml/shortcuts.xml',
    'xml/direct_gps_widget_info.xml',
    'layout/widget_direct_gps.xml',
    'drawable/widget_bg.xml'
  ]) {
    const xmlSrc = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'res', xmlRel), 'utf8');
    assert.ok(xmlSrc.length > 50, `${xmlRel} must exist`);
  }

  // Verify JS LiveTripTracker rejects implausible 320m straight-line distance for a 30-min bus
  const coherenceTracker = new LiveTripTracker();
  coherenceTracker.startWaiting({
    stop: { id: 'CT31942', nombre: 'AV. PEDRO FERRÉ - BRASIL VTA', lat: -27.477427, lng: -58.824951 },
    lineName: '102C',
    codLinea: 96,
    bus: {
      codigoLinea: 96,
      descripcionLinea: '102C',
      identificadorCoche: '4102',
      choferNombre: 'GALARZA A.',
      turnoProgramado: '22:03',
      eta: { minutes: 30, valid: true },
      routeMeters: 320
    },
    ttsEnabled: false,
    soundEnabled: false
  });
  assert.equal(coherenceTracker.distM, null, '320m straight-line distance for 30-min ETA must be rejected as incoherent');
  assert.ok(coherenceTracker.progress01 <= 0.42, `30-min bus must not show near-full progress bar (got ${coherenceTracker.progress01})`);
  coherenceTracker.stop({ silent: true });

  const mainActSrc = await fs.readFile(path.join(androidJavaBase, 'MainActivity.java'), 'utf8');
  assert.ok(mainActSrc.includes('resumeTimers') && mainActSrc.includes('applySystemBars') && mainActSrc.includes('moveTaskToBack'), 'MainActivity must keep timers alive, apply dynamic system bars, and handle back cleanly');
  const pluginSrc = await fs.readFile(path.join(androidJavaBase, 'DirectGpsNativePlugin.java'), 'utf8');
  assert.ok(pluginSrc.includes('requestBackgroundLocationPermission') && pluginSrc.includes('setSystemBarsColor') && pluginSrc.includes('ensureBackgroundAlive'), 'DirectGpsNativePlugin must expose startup permissions, dynamic bars, and keep-alive');
  assert.ok(
    pluginSrc.includes('pickNotificationRingtone') &&
      pluginSrc.includes('ACTION_RINGTONE_PICKER') &&
      pluginSrc.includes('shareImageBase64') &&
      pluginSrc.includes('hapticFeedback') &&
      pluginSrc.includes('getNativeStatus'),
    'DirectGpsNativePlugin must expose v3.0.0 ringtone picker, native image share, haptics, and native status'
  );
  const uberRendSrc = await fs.readFile(path.join(androidJavaBase, 'UberProgressBitmapRenderer.java'), 'utf8');
  assert.ok(uberRendSrc.includes('LinearGradient'), 'UberProgressBitmapRenderer must draw line-colored gradient progress track');
  const routeCalcSrc = await fs.readFile(path.join(androidJavaBase, 'RouteDistanceCalculator.java'), 'utf8');
  assert.ok(routeCalcSrc.includes('loadOrderedStopsForStop'), 'RouteDistanceCalculator must support offline stop loading for Subir action');

  const manifestXml = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml'), 'utf8');
  assert.ok(manifestXml.includes('FOREGROUND_SERVICE_LOCATION'), 'AndroidManifest must declare FOREGROUND_SERVICE_LOCATION');
  assert.ok(manifestXml.includes('POST_NOTIFICATIONS'), 'AndroidManifest must declare POST_NOTIFICATIONS');
  assert.ok(manifestXml.includes('REQUEST_INSTALL_PACKAGES'), 'AndroidManifest must declare REQUEST_INSTALL_PACKAGES for in-app APK updates');
  assert.ok(manifestXml.includes('android:stopWithTask="false"'), 'DirectGpsTripService must declare android:stopWithTask="false"');
  assert.ok(manifestXml.includes('DirectGpsWidgetProvider') && manifestXml.includes('@xml/shortcuts'), 'AndroidManifest must register home widget provider and launcher shortcuts');
  const apkWorkflow = await fs.readFile(path.join(ROOT, '.github', 'workflows', 'android-apk.yml'), 'utf8');
  assert.ok(apkWorkflow.includes('assembleDebug') && apkWorkflow.includes('upload-artifact') && apkWorkflow.includes('gh release'), 'android-apk.yml must compile, upload artifact, and publish GitHub Release');

  const indexHtml = await fs.readFile(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('id="update-modal"') && indexHtml.includes('id="btn-check-updates"'), 'index.html must include in-app update dialog and settings button');
  assert.equal(indexHtml.includes('id="btn-simple-mode"'), false, 'index.html must NOT include top header Aa button (Modo Simple only in Ajustes -> Apariencia)');
  assert.equal(indexHtml.includes('id="ride-mode-banner"'), false, 'index.html must NOT include floating #ride-mode-banner card');
  assert.ok(indexHtml.includes('id="chk-simple-mode"') && indexHtml.includes('id="simple-mode-bar"'), 'index.html must include Modo Simple toggle in Ajustes -> Apariencia');
  assert.ok(indexHtml.includes('id="permissions-modal"') && indexHtml.includes('id="btn-review-permissions"'), 'index.html must include startup permissions modal and settings trigger');
  assert.ok(indexHtml.includes('id="btn-pick-ringtone"') && indexHtml.includes('id="chk-tts-dnd"') && indexHtml.includes('data-tts-rate'), 'index.html must include v3.0.0 ringtone picker, TTS rate, and DND controls');
  assert.ok(cssSrc.includes('body.simple-mode'), 'styles.css must include Modo Simple rules');
  assert.equal(cssSrc.includes('.ride-mode-banner'), false, 'styles.css must NOT include removed .ride-mode-banner rules');
  assert.ok(cssSrc.includes('.native-only-section') && cssSrc.includes('.ringtone-picker-card'), 'styles.css must include v3.0.0 native Android styles');
  assert.ok(/\.settings-pane\s*\{[\s\S]{0,260}overflow-y:\s*auto/.test(cssSrc), 'styles.css .settings-pane must be vertically scrollable');
  assert.ok(tripSvcSrc.includes('runLiveSimTickOnMain') && tripSvcSrc.includes('computeSmoothLiveProgress01') && tripSvcSrc.includes('parseGpsTimestampMs'), 'DirectGpsTripService must run continuous EN VIVO simulation');
  assert.ok(
    tripSvcSrc.includes('ACTION_TOGGLE_MIN_BY_MIN') &&
      tripSvcSrc.includes('ACTION_BOARD_FROM_WATCH') &&
      tripSvcSrc.includes('resolveLiveDisplayEtaMin') &&
      tripSvcSrc.includes('setSortKey') &&
      tripSvcSrc.includes('recomputeStableArrivalRanks') &&
      tripSvcSrc.includes('ORDER_HYSTERESIS_METERS') &&
      tripSvcSrc.includes('setWhen(fixedWhenMs)') &&
      tripSvcSrc.includes('GROUP_LIVE_ARRIVALS') &&
      tripSvcSrc.includes('notif_onboard_expanded'),
    'DirectGpsTripService must expose v3.1.1 stable distance-ranked ordering, fixed setWhen, group summary anchor, interactive actions, and custom onboard card'
  );
  assert.ok(
    /resolveLiveDisplayEtaMin\([^)]*\)\s*\{\s*return fallbackEtaMin;\s*\}/.test(tripSvcSrc),
    'DirectGpsTripService.resolveLiveDisplayEtaMin must return official SOAP ETA verbatim without inventing Arribando'
  );
  assert.equal(tripSvcSrc.includes('expandedView.setTextViewText(R.id.notif_car_primary, "Coche "'), false, 'Expanded notification must show #coche directly without redundant Coche label');
  assert.equal(tripSvcSrc.includes('expandedView.setTextViewText(R.id.notif_driver_line, "Chofer: "'), false, 'Expanded notification must show driver name directly without redundant Chofer label');

  // Verify BusSimulator NEVER overwrites official SOAP ETA ("2 min." stays 2 min, never flickers to "Arribando")
  {
    const simSoap = new BusSimulator();
    const stopPt = { lat: -27.477427, lng: -58.824951 };
    const traj = {
      pathPts: [
        [-27.4820, -58.824951],
        [-27.4790, -58.824951],
        [stopPt.lat, stopPt.lng]
      ],
      pathCum: [0, 333, 508],
      totalMeters: 508,
      leg: 'direct',
      isAtTerminal: false,
      speedMps: 6.0
    };
    const soapBus = {
      key: '96-c4035',
      codigoLinea: 96,
      identificadorCoche: '4035',
      lat: -27.4820,
      lng: -58.824951,
      gpsMs: Date.now() - 10_000,
      eta: { minutes: 2, valid: true, display: '2', unit: 'min', urgency: 'now' },
      tiempoRaw: '2 min.',
      hasOfficialSoapEta: true,
      isPredicted: false,
      etaSecondsRemaining: 120,
      routeMeters: 508,
      trajectory: traj
    };
    simSoap.reconcile([soapBus], { stopId: 'CT31942', applyPositions: true });
    for (let s = 0; s < 110; s++) {
      simSoap.step(1.0, [soapBus], { updateEta: true });
    }
    assert.equal(soapBus.eta.minutes, 2, 'Live GPS bus with official SOAP ETA must NEVER flicker to 1 min or Arribando');
    assert.equal(soapBus.tiempoRaw, '2 min.', 'Live GPS bus tiempoRaw must remain verbatim from SOAP');
    assert.ok(soapBus.routeMeters < 508, 'BusSimulator must still advance simulated map/bar position smoothly');
  }

  assert.ok(
    tripSvcSrc.includes('NativeScheduleLookup.resolveRealScheduledHHMM') &&
      tripSvcSrc.includes('NativeScheduleLookup.isScheduledHHMMPlausible') &&
      tripSvcSrc.includes('lapRolledOver') &&
      tripSvcSrc.includes('driverChanged'),
    'DirectGpsTripService must clear stale previous-bus scheduledHHMM and resolve real official timetable offline via NativeScheduleLookup'
  );
  const rideModeSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'ride-mode.js'), 'utf8');
  assert.ok(rideModeSrc.includes('driverChanged') && rideModeSrc.includes("this.scheduledHHMM = ''"), 'ride-mode.js must clear scheduledHHMM when bus/driver changes');
  {
    const switchTracker = new LiveTripTracker();
    switchTracker.startWaiting({
      stop: { id: 'CT31571', nombre: 'AV. 3 DE ABRIL - ALBERDI', lat: -27.474, lng: -58.831 },
      lineName: '904B',
      codLinea: 1038,
      bus: {
        codigoLinea: 1038,
        descripcionLinea: '904B',
        identificadorCoche: '4120',
        choferNombre: 'ACEVEDO',
        turnoProgramado: '00:43',
        eta: { minutes: 1, valid: true },
        routeMeters: 250
      },
      ttsEnabled: false,
      soundEnabled: false
    });
    assert.equal(switchTracker.scheduledHHMM, '00:43');
    // Next poll: Acevedo arrived and Pucheta #4131 is now next bus (initially without turnoProgramado)
    switchTracker._applyWaitingBusData({
      codigoLinea: 1038,
      descripcionLinea: '904B',
      identificadorCoche: '4131',
      choferNombre: 'PUCHETA NELSON HERNAN',
      turnoProgramado: null,
      eta: { minutes: 33, valid: true },
      routeMeters: 19900
    });
    assert.equal(switchTracker.scheduledHHMM, '', 'Changing from Acevedo to Pucheta must NEVER inherit 00:43');
    switchTracker._applyWaitingBusData({
      codigoLinea: 1038,
      descripcionLinea: '904B',
      identificadorCoche: '4131',
      choferNombre: 'PUCHETA NELSON HERNAN',
      turnoProgramado: '01:17',
      eta: { minutes: 33, valid: true },
      routeMeters: 19900
    });
    assert.equal(switchTracker.scheduledHHMM, '01:17', 'Pucheta must receive its own real official schedule 01:17');
    switchTracker.stop({ silent: true });
  }

  // Verify BusSimulator 3-min desvio -> 5-min strict 00:00 punctual -> fast, smooth & precise GPS recovery glide
  {
    const fmtArtStamp = (ms) => {
      const d = new Date(ms - 3 * 3600 * 1000);
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)}/${d.getUTCFullYear()} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
    };
    const nowMsTest = Date.now();
    const dArt = new Date(nowMsTest - 3 * 3600 * 1000);
    const nowSecArt = dArt.getUTCHours() * 3600 + dArt.getUTCMinutes() * 60 + dArt.getUTCSeconds();
    const effNowArt = nowSecArt < 3 * 3600 ? nowSecArt + 86400 : nowSecArt;

    const branchPts = [
      [-27.5000, -58.8300],
      [-27.4900, -58.8300],
      [-27.4800, -58.8300],
      [-27.4700, -58.8300]
    ];
    const branchCum = [0, 1112, 2224, 3336];
    const synthBranch = {
      bandera: 'TEST IDA',
      color: '#2563eb',
      pts: branchPts,
      cum: branchCum,
      totalLen: 3336
    };
    const synthTrip = {
      tripKey: 'test:1',
      branch: synthBranch,
      startSec: effNowArt - 600,
      endSec: effNowArt + 600,
      points: [
        { along: 0, sec: effNowArt - 600 },
        { along: 1112, sec: effNowArt - 200 },
        { along: 2224, sec: effNowArt + 200 },
        { along: 3336, sec: effNowArt + 600 }
      ],
      stopTimeMap: new Map([['TEST_STOP', effNowArt + 600]])
    };
    const stopProj = projectOnPolyline(synthBranch.pts, synthBranch.cum, -27.4700, -58.8300);
    const makeTrajFromAlong = (fromAlong) => {
      const rem = 3336 - fromAlong;
      const frac = fromAlong / 3336;
      const lat0 = -27.5000 + 0.03 * frac;
      return {
        pathPts: [
          [lat0, -58.8300],
          [-27.4700, -58.8300]
        ],
        pathCum: [0, rem],
        totalMeters: rem,
        leg: 'direct',
        isAtTerminal: false,
        speedMps: 5.5
      };
    };

    const simStale = new BusSimulator();
    // 1) 4 minutes without GPS (240 s) + last seen desvio -05:00 (-300 s) -> schedule mode with last-seen desvio!
    const busTest = {
      key: '96-c4199',
      codigoLinea: 96,
      identificadorCoche: '4199',
      lat: -27.4920,
      lng: -58.8300,
      ultimaFechaHoraGPS: fmtArtStamp(nowMsTest - 240_000),
      desvio: { raw: '-05:00', status: 'late', label: '-05:00', shortLabel: '-05:00', sign: '-', minutes: -5, seconds: -300 },
      eta: { minutes: 15, valid: true, display: '15', unit: 'min', urgency: 'later' },
      hasOfficialSoapEta: true,
      isPredicted: false,
      scheduledTrip: synthTrip,
      stopProj,
      trajectory: makeTrajFromAlong(890)
    };
    simStale.reconcile([busTest], { applyPositions: true, stopId: 'TEST_STOP' });
    let st = simStale.units.get(busTest.key);
    assert.equal(st.mode, 'schedule', '4 min without GPS must enter schedule mode');
    assert.equal(st.schedulePunctual, false, '4 min without GPS must NOT yet force 00:00 punctual mode');
    assert.equal(st.predDesvioSec, -300, '4 min without GPS must use last-seen desvio (-300 s)');
    assert.equal(busTest.gpsLost, true);
    assert.equal(busTest.gpsPunctualFallback, false);
    const latAt4Min = busTest.lat;

    // 2) 6 minutes without GPS (360 s) -> switches strictly to 00:00 punctual schedule!
    busTest.ultimaFechaHoraGPS = fmtArtStamp(nowMsTest - 360_000);
    busTest.trajectory = makeTrajFromAlong(890);
    simStale.reconcile([busTest], { applyPositions: true, stopId: 'TEST_STOP' });
    st = simStale.units.get(busTest.key);
    assert.equal(st.mode, 'schedule');
    assert.equal(st.schedulePunctual, true, '>= 5 min without GPS must switch to strict 00:00 punctual mode');
    assert.equal(st.predDesvioSec, 0, '>= 5 min punctual mode must zero predDesvioSec');
    assert.equal(st.scheduleAnchor, null, '>= 5 min punctual mode must clear old spatial anchor');
    assert.equal(busTest.gpsPunctualFallback, true);
    // Let glide finish (~1.6 s) and verify bus moved ahead to punctual 00:00 position (~1668 m along = -27.4850)
    for (let k = 0; k < 40; k++) simStale.step(0.05, [busTest], { updateEta: false });
    assert.ok(busTest.lat > latAt4Min + 0.004, 'Strict 00:00 punctual mode must advance ahead of late (-05:00) position');

    // 3) GPS RETURNS fresh (3 s ago) at real position 500 m behind punctual (-27.4895, along=1168) -> smooth, brisk & precise glide!
    const realRecoveryLat = -27.4895;
    busTest.lat = realRecoveryLat;
    busTest.lng = -58.8300;
    busTest.ultimaFechaHoraGPS = fmtArtStamp(Date.now() - 3_000);
    busTest.trajectory = makeTrajFromAlong(1168);
    const latBeforeRecovery = busTest.lat;
    simStale.reconcile([busTest], { applyPositions: true, stopId: 'TEST_STOP' });
    st = simStale.units.get(busTest.key);
    assert.equal(st.mode, 'gps', 'Returning fresh GPS must switch immediately back to gps mode');
    assert.equal(busTest.gpsLost, false);
    assert.equal(busTest.gpsPunctualFallback, false);
    assert.ok(st.correctionGlide, 'GPS return must initiate a smooth correctionGlide instead of 0ms teleport or 90s freeze');
    // Step 1 frame (50ms): must have started gliding smoothly, NOT teleported instantaneously
    simStale.step(0.05, [busTest], { updateEta: false });
    assert.ok(st.correctionGlide, 'Correction glide must animate smoothly across frames');
    // Step 1.6s total: glide must complete and land accurately right near realRecoveryLat!
    for (let k = 0; k < 35; k++) simStale.step(0.05, [busTest], { updateEta: false });
    assert.equal(st.correctionGlide, null, 'Correction glide must finish briskly (~0.7–1.45 s)');
    const errAfterRecoveryM = Math.abs(busTest.lat - realRecoveryLat) * 111200;
    assert.ok(
      errAfterRecoveryM < 45,
      `After brisk recovery glide, bus must sit precisely on real GPS position (err=${errAfterRecoveryM.toFixed(1)}m)`
    );
  }

  const nativeSchedSrc = await fs.readFile(path.join(androidJavaBase, 'NativeScheduleLookup.java'), 'utf8');
  assert.ok(
    nativeSchedSrc.includes('computeScheduleRemainingSec') &&
      tripSvcSrc.includes('gpsRecoveredFromGap') &&
      tripSvcSrc.includes('strictPunctual = effGpsAgeMs >= 300_000L'),
    'Native Android service must implement 3-min desvio, 5-min strict 00:00 punctual fallback, and brisk GPS recovery'
  );

  // v3.1.7: All 26 lines / 65 branches MUST have seamlessly connected endpoints (0 m gap at every cabecera/punta de línea)
  {
    const catAll = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'catalogo.json'), 'utf8'));
    let checkedBranches = 0;
    for (const linea of catAll.lineas) {
      const rawRec = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', `${linea.codigo}.json`), 'utf8'));
      // 1) Idempotency: running connectRouteEndpoints on already-connected JSON must NOT add extra points
      const reConnected = connectRouteEndpoints(rawRec);
      for (let i = 0; i < rawRec.length; i++) {
        assert.equal(
          reConnected[i].puntos.length,
          rawRec[i].puntos.length,
          `connectRouteEndpoints must be idempotent on ${linea.descripcion} branch ${i}`
        );
      }

      // 2) Every branch endpoint (start & end) MUST touch another branch at <= 1 m (either exact endpoint or trunk polyline)
      const brs = parseRouteBranches(rawRec);
      assert.ok(brs.length >= 2, `${linea.descripcion} should have >= 2 parsed branches`);
      for (let i = 0; i < brs.length; i++) {
        checkedBranches++;
        const st = brs[i].pts[0];
        const en = brs[i].pts[brs[i].pts.length - 1];
        let minStartTouch = Infinity;
        let minEndTouch = Infinity;
        for (let j = 0; j < brs.length; j++) {
          if (j === i) continue;
          const pSt = projectOnPolyline(brs[j].pts, brs[j].cum, st[0], st[1]);
          const pEn = projectOnPolyline(brs[j].pts, brs[j].cum, en[0], en[1]);
          minStartTouch = Math.min(minStartTouch, pSt.perp);
          minEndTouch = Math.min(minEndTouch, pEn.perp);
        }
        assert.ok(
          minStartTouch <= 1.0,
          `${linea.descripcion} [${i}] ${brs[i].bandera} start must touch opposite branch (gap=${minStartTouch.toFixed(1)}m)`
        );
        assert.ok(
          minEndTouch <= 1.0,
          `${linea.descripcion} [${i}] ${brs[i].bandera} end must touch opposite branch (gap=${minEndTouch.toFixed(1)}m)`
        );
      }
    }
    assert.equal(checkedBranches, 65, 'Expected to validate endpoint connectivity on all 65 branches across 26 lines');

    // 3) Synthetic separated input MUST preserve each branch's original END and fill the gap from the NEXT branch's START!
    const sepMock = [
      {
        abreviaturaBanderaSMP: 'IDA',
        puntos: [
          { latitud: '-27.47000', longitud: '-58.83000' },
          { latitud: '-27.46300', longitud: '-58.83761' }
        ],
        paradas: []
      },
      {
        abreviaturaBanderaSMP: 'VUELTA',
        puntos: [
          { latitud: '-27.46186', longitud: '-58.83748' },
          { latitud: '-27.47050', longitud: '-58.83050' }
        ],
        paradas: []
      }
    ];
    const mockBrs = parseRouteBranches(sepMock);
    assert.deepEqual(mockBrs[0].pts.at(-1), [-27.463, -58.83761], 'IDA original end must remain untouched');
    assert.deepEqual(mockBrs[1].pts.at(-1), [-27.4705, -58.8305], 'VUELTA original end must remain untouched');
    assert.deepEqual(mockBrs[1].pts[0], [-27.463, -58.83761], 'VUELTA start must prepend IDA end to fill the gap');
    assert.deepEqual(mockBrs[0].pts[0], [-27.4705, -58.8305], 'IDA start must prepend VUELTA end to fill the gap');
    assert.ok(mockBrs[1].connectorHeadLen > 100 && mockBrs[0].connectorHeadLen > 50, 'connectorHeadLen must reflect leading gap');

    // 3b) v3.1.8 user screenshot regression (106B Plaza Barrio Pirayuí):
    // YELLOW (PUERTO-BARRIO NUEVO) MUST keep its original end at Plaza Barrio Pirayuí (-27.504192, -58.787558),
    // and BLUE (BARRIO NUEVO-PUERTO) MUST start there and fill the 105 m gap down Milán to Cuba (-27.50514, -58.787585)!
    const brs106B = routeBranchesCache.get(351);
    assert.ok(
      distanceMeters(brs106B[1].pts.at(-1)[0], brs106B[1].pts.at(-1)[1], -27.504192, -58.787558) < 0.5,
      '106B YELLOW must still end at exact original Plaza Barrio Pirayuí punta de línea'
    );
    assert.ok(
      distanceMeters(brs106B[0].pts[0][0], brs106B[0].pts[0][1], -27.504192, -58.787558) < 0.5,
      '106B BLUE must start at YELLOW end (Plaza Barrio Pirayuí) to cover the gap'
    );
    assert.ok(
      distanceMeters(brs106B[0].pts[1][0], brs106B[0].pts[1][1], -27.50514, -58.787585) < 0.5,
      '106B BLUE second vertex must continue seamlessly to Milán y Cuba'
    );
    assert.ok(
      distanceMeters(brs106B[0].pts.at(-1)[0], brs106B[0].pts.at(-1)[1], -27.461776, -58.83702) < 0.5 &&
        distanceMeters(brs106B[1].pts[0][0], brs106B[1].pts[0][1], -27.461776, -58.83702) < 0.5,
      '106B at Puerto: BLUE end untouched and YELLOW start fills the 46 m gap'
    );

    // 4) Stitched multi-leg trajectory (106A previous_leg & full_cycle) must have 0 m seam gap and zero duplicate vertices
    const brs106A = routeBranchesCache.get(350);
    const stop106Proj = projectOnPolyline(brs106A[1].pts, brs106A[1].cum, brs106A[1].orderedStops[5].lat, brs106A[1].orderedStops[5].lng);
    const prevLeg106 = buildTrajectoryFromBranchAlong(brs106A[0], brs106A[0].totalLen * 0.5, brs106A[1], stop106Proj, { etaSec: 900 });
    assert.equal(prevLeg106.leg, 'previous_leg');
    assert.ok(
      distanceMeters(
        prevLeg106.segments[0].pts.at(-1)[0],
        prevLeg106.segments[0].pts.at(-1)[1],
        prevLeg106.segments[1].pts[0][0],
        prevLeg106.segments[1].pts[0][1]
      ) < 0.5,
      '106A previous_leg segments must touch at exact 0 m turnaround seam'
    );
    for (let k = 1; k < prevLeg106.pathPts.length; k++) {
      const segD = distanceMeters(
        prevLeg106.pathPts[k - 1][0],
        prevLeg106.pathPts[k - 1][1],
        prevLeg106.pathPts[k][0],
        prevLeg106.pathPts[k][1]
      );
      assert.ok(segD > 0.05 || k === 1 || k === prevLeg106.pathPts.length - 1, 'Stitched pathPts should not contain duplicate seam vertex');
    }

    const mapJsSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'map.js'), 'utf8');
    assert.ok(mapJsSrc.includes('connectRouteEndpoints'), 'map.js must connect route endpoints in drawRouteCollection');
    const routeDistSrc = await fs.readFile(path.join(androidJavaBase, 'RouteDistanceCalculator.java'), 'utf8');
    assert.ok(routeDistSrc.includes('bestPrev != null && bestDist > 0.5 && bestDist <= 430.0'), 'Android RouteDistanceCalculator must defensively prepend prev branch end onto next branch start');
  }

  // v3.1.9: 7-day history hydration & complete profile (choferes, coches, turnos, servicios, salidas & lastPosition)
  {
    const bundleMock = {
      dayKey: '2026-11-28',
      retentionDays: 7,
      lines: {
        '351': {
          codigoLinea: 351,
          descripcionLinea: '106B',
          coches: [
            {
              coche: '2976',
              esAdaptado: false,
              lastChoferNombre: 'DABRIO JUAN',
              lastChoferLegajo: '10304',
              lastBandera: 'PUERTO-BARRIO NUEVO',
              lastGps: '27/11/2026 13:46:51',
              lastLat: -27.498463,
              lastLng: -58.790611,
              lastServiceNum: 5,
              lastTurnoIdx: 1,
              lastTurnoStart: '06:00',
              lastTurnoEnd: '13:49',
              lastSeenAt: 1795798029914,
              lastDayKey: '2026-11-27'
            }
          ],
          choferes: [
            {
              driverKey: 'leg:10304',
              choferNombre: 'DABRIO JUAN',
              choferLegajo: '10304',
              lastCoche: '2976',
              lastBandera: 'PUERTO-BARRIO NUEVO',
              lastGps: '27/11/2026 13:46:51',
              lastLat: -27.498463,
              lastLng: -58.790611,
              lastServiceNum: 5,
              lastTurnoIdx: 1,
              lastTurnoStart: '06:00',
              lastTurnoEnd: '13:49',
              lastSeenAt: 1795798029914,
              lastDayKey: '2026-11-27'
            }
          ],
          dayObsByDay: {
            '2026-11-27': [
              {
                dayKey: '2026-11-27',
                coche: '2976',
                driverKey: 'leg:10304',
                choferNombre: 'DABRIO JUAN',
                choferLegajo: '10304',
                lastBandera: 'PUERTO-BARRIO NUEVO',
                lastGps: '27/11/2026 13:46:51',
                lastLat: -27.498463,
                lastLng: -58.790611,
                lastServiceNum: 5,
                lastTurnoIdx: 1,
                lastSeenAt: 1795798029914
              }
            ],
            '2026-11-24': [
              {
                dayKey: '2026-11-24',
                coche: '2595',
                driverKey: 'leg:10304',
                choferNombre: 'DABRIO JUAN',
                choferLegajo: '10304',
                lastBandera: 'BARRIO NUEVO-PUERTO',
                lastGps: '24/11/2026 11:34:53',
                lastLat: -27.46151,
                lastLng: -58.8369,
                lastServiceNum: 0,
                lastTurnoIdx: 0,
                lastSeenAt: 1795530893000
              }
            ]
          },
          dayTripsByDay: {
            '2026-11-27': [
              {
                tripKey: 'BARRIO NUEVO PUERTO@06:00',
                turnoHora: '06:00',
                coche: '2976',
                choferNombre: 'DABRIO JUAN',
                choferLegajo: '10304',
                ultimaGps: '27/11/2026 06:05:00',
                lat: -27.5041,
                lng: -58.7875,
                updatedAt: 1795770300000
              },
              {
                tripKey: 'BARRIO NUEVO PUERTO@09:04',
                turnoHora: '09:04',
                coche: '2976',
                choferNombre: 'DABRIO JUAN',
                choferLegajo: '10304',
                ultimaGps: '27/11/2026 09:10:00',
                lat: -27.48,
                lng: -58.81,
                updatedAt: 1795781400000
              }
            ],
            '2026-11-26': [
              {
                tripKey: 'PUERTO BARRIO NUEVO@12:03',
                turnoHora: '12:03',
                coche: '2976',
                choferNombre: 'DABRIO JUAN',
                choferLegajo: '10304',
                ultimaGps: '26/11/2026 12:15:00',
                lat: -27.479532,
                lng: -58.812345,
                updatedAt: 1795706100000
              }
            ]
          }
        }
      }
    };

    const drvProf = buildEntitySevenDayProfile('chofer', '10304', bundleMock, []);
    assert.equal(drvProf.title, 'DABRIO JUAN');
    assert.equal(drvProf.subtitle, 'Legajo 10304');
    assert.equal(drvProf.days.length, 3, '7-day profile must fuse dayObsByDay + dayTripsByDay across all days');
    assert.equal(drvProf.days[0].dayKey, '2026-11-27');
    assert.equal(drvProf.days[0].entries[0].serviceNumber, 5);
    assert.equal(drvProf.days[0].entries[0].turnoIndex, 1);
    assert.equal(drvProf.days[0].entries[0].turnoStart, '06:00');
    assert.equal(drvProf.days[0].entries[0].turnoEnd, '13:49');
    assert.deepEqual(drvProf.days[0].entries[0].tripTimes, ['06:00', '09:04']);
    assert.equal(drvProf.days[1].dayKey, '2026-11-26', 'dayTripsByDay-only day must be recovered in 7-day profile');
    assert.equal(drvProf.lastPosition?.coche, '2976');
    assert.equal(drvProf.lastPosition?.serviceNumber, 5);
    assert.equal(drvProf.lastPosition?.turnoStart, '06:00');
    assert.equal(drvProf.lastPosition?.lastGps, '27/11/2026 13:46:51');
    assert.ok(Math.abs(drvProf.lastPosition?.lat - -27.498463) < 0.0001);

    const carProf = buildEntitySevenDayProfile('coche', '2976', bundleMock, []);
    assert.equal(carProf.days.length, 2);
    assert.equal(carProf.lastPosition?.choferNombre, 'DABRIO JUAN');
    assert.equal(carProf.lastPosition?.turnoEnd, '13:49');

    const apiJsSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'api.js'), 'utf8');
    assert.ok(
      apiJsSrc.includes('export async function hydrateOfflineBundleMemory') &&
        apiJsSrc.includes('function hasOfflineBundleContent'),
      'api.js must hydrate lastBundleMemSnap from IndexedDB and guard against empty bundle clobbering'
    );
    const uiExtrasSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'ui-extras.js'), 'utf8');
    assert.ok(
      uiExtrasSrc.includes('async function openEntityProfileModal') &&
        uiExtrasSrc.includes('btn-profile-locate-last') &&
        uiExtrasSrc.includes('data-day-loc-idx'),
      'ui-extras.js must async-load 7-day bundle on demand and expose last-position + per-day map locate buttons'
    );
  }

  // 10l) v3.2.0 Invincible Real-Time Android Notifications for Favorite Cars & Drivers + 3x3 Settings
  {
    const indexHtmlSrc = await fs.readFile(path.join(ROOT, 'docs', 'index.html'), 'utf8');
    for (const reqAttr of [
      'data-fav-pos-mode="last_stop"',
      'data-fav-pos-mode="street"',
      'data-fav-pos-mode="street_intersection"',
      'data-fav-progress-mode="half_lap"',
      'data-fav-progress-mode="full_lap"',
      'data-fav-progress-mode="full_shift"',
      'id="fav-live-notif-modal"',
      'id="btn-fav-live-enable"',
      'id="btn-profile-live-notif"'
    ]) {
      assert.ok(indexHtmlSrc.includes(reqAttr), `docs/index.html must include ${reqAttr}`);
    }

    const nativeJsSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'native.js'), 'utf8');
    for (const fnName of [
      'export async function upsertNativeFavWatch',
      'export async function removeNativeFavWatch',
      'export async function getNativeFavWatches',
      'export function onNativeFavWatchesChanged'
    ]) {
      assert.ok(nativeJsSrc.includes(fnName), `docs/js/native.js must export ${fnName}`);
    }

    const uiExtrasSrc320 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'ui-extras.js'), 'utf8');
    for (const token of [
      'VALID_FAV_POS_MODES',
      'VALID_FAV_PROGRESS_MODES',
      'setEntityFavoriteLiveNotif',
      'openFavLiveNotifPrompt',
      'favPosMode',
      'favProgressMode',
      'onNativeFavWatchesChanged'
    ]) {
      assert.ok(uiExtrasSrc320.includes(token), `docs/js/ui-extras.js must include ${token}`);
    }

    const favLayoutXml = await fs.readFile(
      path.join(ROOT, 'android', 'app', 'src', 'main', 'res', 'layout', 'notif_fav_expanded.xml'),
      'utf8'
    );
    for (const viewId of [
      'notif_title',
      'notif_desvio_pill',
      'notif_subtitle',
      'notif_progress_track',
      'notif_line_badge',
      'notif_fav_car',
      'notif_fav_turno',
      'notif_fav_driver',
      'notif_fav_pos'
    ]) {
      assert.ok(favLayoutXml.includes(`@+id/${viewId}`), `notif_fav_expanded.xml must define @+id/${viewId}`);
    }

    const posFmtJava = await fs.readFile(
      path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'NativePositionFormatter.java'),
      'utf8'
    );
    for (const token of ['MODE_LAST_STOP', 'MODE_STREET', 'MODE_STREET_INTERSECTION', 'Geocoder', 'cleanPureLabel']) {
      assert.ok(posFmtJava.includes(token), `NativePositionFormatter.java must include ${token}`);
    }

    const tripSvcJava = await fs.readFile(
      path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'DirectGpsTripService.java'),
      'utf8'
    );
    for (const token of [
      'KEY_FAV_WATCHES_JSON',
      'ACTION_UPSERT_FAV_WATCH',
      'ACTION_REMOVE_FAV_WATCH',
      'FAV_PROG_HALF_LAP',
      'FAV_PROG_FULL_LAP',
      'FAV_PROG_FULL_SHIFT',
      'computeFavProgress01',
      'pollFavEntitiesOnce',
      'buildFavEntityNotification',
      'R.layout.notif_fav_expanded',
      'broadcastFavWatches'
    ]) {
      assert.ok(tripSvcJava.includes(token), `DirectGpsTripService.java must include ${token}`);
    }
    // Zero redundant prefixes rule: never prepend "Últ. parada:" or "Calle:" in favorite notification strings
    const favBuilderIdx = tripSvcJava.indexOf('private Notification buildFavEntityNotification(');
    assert.ok(favBuilderIdx > 0, 'buildFavEntityNotification method must exist');
    const favBuilderBody = tripSvcJava
      .slice(favBuilderIdx, favBuilderIdx + 6000)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '');
    assert.equal(
      /["'][^"']*(?:Últ\.\s*parada:|Ult\.\s*parada:|Calle:|Chofer:|Bandera:)[^"']*["']/i.test(favBuilderBody),
      false,
      'buildFavEntityNotification must NEVER emit redundant prefixes like "Últ. parada:", "Calle:", "Chofer:", or "Bandera:"'
    );

    const pluginJava = await fs.readFile(
      path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'DirectGpsNativePlugin.java'),
      'utf8'
    );
    for (const method of ['upsertFavWatch', 'removeFavWatch', 'clearFavWatches', 'getFavWatches', 'favWatchesChanged']) {
      assert.ok(pluginJava.includes(method), `DirectGpsNativePlugin.java must expose ${method}`);
    }

    const routeCalcJava = await fs.readFile(
      path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'RouteDistanceCalculator.java'),
      'utf8'
    );
    assert.ok(routeCalcJava.includes('projectUnitOnRoute'), 'RouteDistanceCalculator.java must define projectUnitOnRoute');
  }

  const appJsSrc = await fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8');
  assert.ok(
    appJsSrc.includes("version: 'v3.2.1'") &&
      appJsSrc.includes("version: 'v3.2.0'") &&
      appJsSrc.includes('resolveFavEntityLiveEnrichment') &&
      appJsSrc.includes('btn-fav-ent-live') &&
      appJsSrc.includes("link.action === 'locate_fav'") &&
      appJsSrc.includes('hydrateOfflineBundleMemory()') &&
      appJsSrc.includes('applyTerminalCoords') &&
      appJsSrc.includes('buildCitySimCorrectionGlide') &&
      appJsSrc.includes('hasOfficialSoapEta') &&
      appJsSrc.includes('STORAGE_ARMED_ALERTS_KEY') &&
      appJsSrc.includes('checkAndPromptMissingPermissions'),
    'app.js must include v3.2.1 + v3.2.0 guarantees plus all prior v3.1.x guarantees'
  );
  assert.equal(/function pauseRealtime\(\)[\s\S]{0,400}state\.isAppPaused\s*=\s*true/.test(appJsSrc), false, 'pauseRealtime must NOT suspend the app on minimize');

  // 10m) v3.2.1 Unlimited "Subir como pasajero" + "Subir como chofer" (Phone GPS & Real-Time Desvío Horario)
  {
    // 1. Exact 1-second desvío formatting & status thresholds
    assert.equal(formatExactDesvioFromSec(0), '00:00');
    assert.equal(formatExactDesvioFromSec(125), '+02:05');
    assert.equal(formatExactDesvioFromSec(-95), '-01:35');
    const objAhead = buildExactDesvioObj(200);
    assert.equal(objAhead.raw, '+03:20');
    assert.equal(objAhead.status, 'ahead');
    assert.equal(objAhead.source, 'driver_phone_gps');
    const objOk = buildExactDesvioObj(45);
    assert.equal(objOk.raw, '+00:45');
    assert.equal(objOk.status, 'ok');
    const objLate = buildExactDesvioObj(-240);
    assert.equal(objLate.raw, '-04:00');
    assert.equal(objLate.status, 'late');

    // 2. Build a 2-branch connected circular loop (~1000 m per bandera, 0 m gap at both endpoints)
    const pStart = [-27.4700, -58.8400];
    const pMidA = [-27.4700, -58.8350];
    const pEndA = [-27.4700, -58.8300]; // ~987 m east
    const pMidB = [-27.4745, -58.8350]; // south return corridor so IDA and VUELTA are clearly separated
    const lenA1 = distanceMeters(pStart[0], pStart[1], pMidA[0], pMidA[1]);
    const lenA2 = distanceMeters(pMidA[0], pMidA[1], pEndA[0], pEndA[1]);
    const lenA = lenA1 + lenA2;
    const lenB1 = distanceMeters(pEndA[0], pEndA[1], pMidB[0], pMidB[1]);
    const lenB2 = distanceMeters(pMidB[0], pMidB[1], pStart[0], pStart[1]);
    const lenB = lenB1 + lenB2;

    const branchIda = {
      bandera: 'IDA CENTRO',
      color: '#eab308',
      pts: [pStart, pMidA, pEndA],
      cum: [0, lenA1, lenA],
      totalLen: lenA,
      orderedStops: [
        { id: 'A1', nombre: 'Parada A1', lat: pStart[0], lng: pStart[1], along: 0 },
        { id: 'A2', nombre: 'Parada A2', lat: pMidA[0], lng: pMidA[1], along: lenA1 },
        { id: 'A3', nombre: 'Parada A3 Final', lat: pEndA[0], lng: pEndA[1], along: lenA }
      ]
    };
    const branchVuelta = {
      bandera: 'VUELTA BARRIO',
      color: '#3b82f6',
      pts: [pEndA, pMidB, pStart],
      cum: [0, lenB1, lenB],
      totalLen: lenB,
      orderedStops: [
        { id: 'B1', nombre: 'Parada B1', lat: pEndA[0], lng: pEndA[1], along: 0 },
        { id: 'B2', nombre: 'Parada B2', lat: pMidB[0], lng: pMidB[1], along: lenB1 },
        { id: 'B3', nombre: 'Parada B3 Final', lat: pStart[0], lng: pStart[1], along: lenB }
      ]
    };
    const branchesCache = new Map([[901, [branchIda, branchVuelta]]]);

    // 3. Verify LiveTripTracker "Subir como pasajero" is UNLIMITED across banderas and vueltas
    const announcements = [];
    const rollovers = [];
    const tracker = new LiveTripTracker({
      onStopArrival: (ev) => announcements.push(ev),
      onBranchRollover: (ev) => rollovers.push(ev)
    });
    const okBoard = tracker.requestBoard({
      immediate: true,
      rideRole: 'passenger',
      bus: { codigoLinea: 901, descripcionLinea: '101A', identificadorCoche: '55', realBandera: 'IDA CENTRO', lat: pStart[0], lng: pStart[1] },
      branch: branchIda,
      routeBranchesCache: branchesCache
    });
    assert.equal(okBoard, true, 'Passenger requestBoard must succeed');
    assert.equal(tracker.phase, 'onboard');
    assert.equal(tracker.rideRole, 'passenger');
    assert.equal(tracker.branchIdx, 0);

    // Move along IDA to A2 and final stop A3
    tracker.evaluateOnboardPosition(pMidA[0], pMidA[1], 'phone');
    const atEndA = tracker.evaluateOnboardPosition(pEndA[0], pEndA[1], 'phone');
    assert.equal(atEndA.announcedStop?.id, 'A3', 'Must announce last stop of IDA bandera');
    assert.ok(announcements[announcements.length - 1].speech.includes('Fin de bandera'), 'Last stop speech must say Fin de bandera (not Fin del recorrido)');
    assert.equal(tracker.phase, 'onboard', 'Must stay onboard after finishing bandera 0');

    // Cross into VUELTA BARRIO -> MUST automatically roll over to branch 1!
    const onVueltaMid = tracker.evaluateOnboardPosition(pMidB[0], pMidB[1], 'phone');
    assert.equal(onVueltaMid.rolledOver, true, 'Must automatically rollover from IDA to VUELTA');
    assert.equal(tracker.branchIdx, 1, 'Active branchIdx must now be 1 (VUELTA)');
    assert.equal(tracker.rolloverCount, 1);
    assert.equal(rollovers.length, 1);
    assert.equal(onVueltaMid.announcedStop?.id, 'B2', 'Must immediately announce stops on VUELTA after rollover');

    // Finish VUELTA at B3 and cross back onto IDA -> MUST roll over again (unlimited vueltas!)
    tracker.evaluateOnboardPosition(pStart[0], pStart[1], 'phone');
    const backOnIda = tracker.evaluateOnboardPosition(pMidA[0], pMidA[1], 'phone');
    assert.equal(backOnIda.rolledOver, true, 'Must rollover a second time back to IDA (unlimited laps)');
    assert.equal(tracker.branchIdx, 0);
    assert.equal(tracker.rolloverCount, 2);
    assert.equal(tracker.phase, 'onboard', 'Passenger mode must remain onboard indefinitely until alight()');

    let alightedFlag = false;
    tracker.onAlight = () => {
      alightedFlag = true;
    };
    tracker.alight({ silent: true });
    assert.equal(tracker.phase, 'idle');
    assert.equal(alightedFlag, true, 'alight() must fire onAlight callback');

    // 4. Verify computeDriverRealTimeDesvio + serializeDriverTripLegs (exact real-time desvío & multi-bandera rollover)
    const trip1 = {
      tripKey: 'T1',
      blockId: 'BLK1',
      serviceNumber: 3,
      turnoIndex: 1,
      lapNumber: 1,
      shiftLaps: 4,
      bandera: 'IDA CENTRO',
      normBandera: normalizeBandera('IDA CENTRO'),
      startSec: 36000, // 10:00:00
      endSec: 36600,   // 10:10:00 (600 s total -> midpoint is 10:05:00 = 36300)
      totalLen: lenA,
      points: [
        { along: 0, sec: 36000 },
        { along: lenA1, sec: 36300 },
        { along: lenA, sec: 36600 }
      ]
    };
    const trip2 = {
      tripKey: 'T2',
      blockId: 'BLK1',
      serviceNumber: 3,
      turnoIndex: 1,
      lapNumber: 1.5,
      shiftLaps: 4,
      bandera: 'VUELTA BARRIO',
      normBandera: normalizeBandera('VUELTA BARRIO'),
      startSec: 36600, // 10:10:00
      endSec: 37200,   // 10:20:00 (midpoint is 10:15:00 = 36900)
      totalLen: lenB,
      points: [
        { along: 0, sec: 36600 },
        { along: lenB1, sec: 36900 },
        { along: lenB, sec: 37200 }
      ]
    };
    const fakeModel = {
      trips: [trip1, trip2],
      blocks: [{ blockId: 'BLK1', serviceNumber: 3, turnoIndex: 1, shiftLaps: 4, trips: [trip1, trip2] }]
    };

    // At midpoint of IDA (scheduled 10:05:00 = 36300), actual time 10:03:00 (36180) -> +02:00 ahead
    const evalAhead = computeDriverRealTimeDesvio(fakeModel, {
      branches: [branchIda, branchVuelta],
      currentBranchIdx: 0,
      currentTrip: trip1,
      serviceNumber: 3,
      blockId: 'BLK1',
      lat: pMidA[0],
      lng: pMidA[1],
      nowSec: 36180,
      previousAlong: 0
    });
    assert.ok(evalAhead, 'computeDriverRealTimeDesvio must return evaluation');
    assert.equal(evalAhead.desvioSec, 120, 'Midpoint at 10:03 vs 10:05 sched must be +120s');
    assert.equal(evalAhead.desvio.raw, '+02:00');
    assert.equal(evalAhead.branchIdx, 0);

    // Same position 3 minutes later (10:06:30 = 36390) -> -01:30 late!
    const evalLate = computeDriverRealTimeDesvio(fakeModel, {
      branches: [branchIda, branchVuelta],
      currentBranchIdx: 0,
      currentTrip: trip1,
      serviceNumber: 3,
      blockId: 'BLK1',
      lat: pMidA[0],
      lng: pMidA[1],
      nowSec: 36390,
      previousAlong: evalAhead.along
    });
    assert.equal(evalLate.desvioSec, -90, 'Midpoint at 10:06:30 vs 10:05 sched must be -90s');
    assert.equal(evalLate.desvio.raw, '-01:30');

    // Move to end of IDA then into VUELTA midpoint (scheduled 10:15:00 = 36900) at exact 10:15:00 -> rollover + 00:00!
    const evalRoll = computeDriverRealTimeDesvio(fakeModel, {
      branches: [branchIda, branchVuelta],
      currentBranchIdx: 0,
      currentTrip: trip1,
      serviceNumber: 3,
      blockId: 'BLK1',
      lat: pMidB[0],
      lng: pMidB[1],
      nowSec: 36900,
      previousAlong: lenA - 30
    });
    assert.equal(evalRoll.rolledOver, true, 'Driver Mode must roll over automatically to next bandera');
    assert.equal(evalRoll.branchIdx, 1, 'Driver Mode must switch to branchIdx 1 (VUELTA)');
    assert.equal(evalRoll.trip?.tripKey, 'T2', 'Driver Mode must advance active trip to T2');
    assert.equal(evalRoll.desvioSec, 0, 'Midpoint of VUELTA at 10:15:00 must be exactly 0s');
    assert.equal(evalRoll.desvio.raw, '00:00');

    // Verify native trip legs serialization for background Android Driver Mode
    const legs = serializeDriverTripLegs(fakeModel, trip1, 3, 12);
    assert.equal(legs.length, 2, 'serializeDriverTripLegs must serialize both T1 and T2');
    assert.equal(legs[0].bandera, 'IDA CENTRO');
    assert.equal(legs[1].bandera, 'VUELTA BARRIO');
    assert.ok(legs[0].points.length >= 2 && legs[1].points.length >= 2);

    // 5. Verify HTML modal, JS internal bus GPS preservation, and Android native Driver Mode + unlimited rollover
    const idxHtml322 = await fs.readFile(path.join(ROOT, 'docs', 'index.html'), 'utf8');
    for (const tok of [
      'id="board-mode-modal"',
      'id="btn-board-passenger"',
      'id="btn-board-driver"',
      'Subir como pasajero',
      'Subir como chofer',
      'class="modal-actions-stack"',
      'board-mode-option-btn',
      'id="btn-insp-led"',
      'id="driver-led-overlay"',
      'id="btn-led-map"',
      'id="btn-led-alight"',
      'id="turno-laps-modal"',
      'data-sched-time-fmt="ss"',
      'v4.1.1'
    ]) {
      assert.ok(idxHtml322.includes(tok), `docs/index.html must include ${tok}`);
    }
    const stylesCss322 = await fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8');
    for (const tok of [
      '.modal-actions-stack',
      '.board-mode-option-btn',
      '.fav-online-pill',
      '.driver-led-overlay',
      '.led-desvio-value',
      '.turno-lap-card'
    ]) {
      assert.ok(stylesCss322.includes(tok), `docs/css/styles.css must include ${tok}`);
    }
    const uiExtras321 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'ui-extras.js'), 'utf8');
    for (const tok of ['openBoardModeModal', 'closeBoardModeModal', 'btn-board-passenger', 'btn-board-driver', "rideRole: 'driver'", 'onDriverPhoneGps', 'onLiveTripAlight']) {
      assert.ok(uiExtras321.includes(tok), `docs/js/ui-extras.js must include ${tok}`);
    }
    for (const tok of [
      "version: 'v4.1.1'",
      'state.driverMode',
      'snapshotInternalBusGps',
      '_internalBusGps',
      'restoreInternalBusGps',
      'applyDriverPhoneGpsOverrideToBus',
      'computeDriverRealTimeDesvio',
      'openBoardModeModal',
      'Bajar (Chofer)',
      'refreshFavoritesLiveStatus',
      'findLiveUnitForFavoriteEntity',
      'buildFavoritesLivePool',
      'openDriverLedMode',
      'closeDriverLedMode',
      'openTurnoCabeceraModal',
      'renderDriverLedOverlay',
      'isStationaryJitter'
    ]) {
      assert.ok(appJsSrc.includes(tok), `docs/js/app.js must include ${tok}`);
    }
    const simJs322 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'simulator.js'), 'utf8');
    const simDriverSkips = simJs322.match(/if \(bus\.driverModeActive\)/g) || [];
    assert.ok(simDriverSkips.length >= 2, 'docs/js/simulator.js must skip bus.driverModeActive in BOTH reconcile() and step()');

    const mapJs322 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'map.js'), 'utf8');
    for (const tok of ['_lastFollowPanMs', 'deadzonePx', 'minIntervalMs', 'bus.driverModeActive']) {
      assert.ok(mapJs322.includes(tok), `docs/js/map.js followBus must include ${tok} to prevent jelly wobble`);
    }

    const tripSvcJava321 = await fs.readFile(
      path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'DirectGpsTripService.java'),
      'utf8'
    );
    for (const tok of ['rideRole', 'tryRolloverToNextBandera', 'recomputeDriverDesvioFromAlong', 'driverTripLegsJson', 'resolveInitialOnboardBranchIndex', 'Fin de bandera.']) {
      assert.ok(tripSvcJava321.includes(tok), `DirectGpsTripService.java must include ${tok}`);
    }
    const routeCalcJava321 = await fs.readFile(
      path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'RouteDistanceCalculator.java'),
      'utf8'
    );
    for (const tok of ['BranchStopsBundle', 'loadAllBranchesForLine', 'findNextBranchIndex', 'projectOnSpecificBranch']) {
      assert.ok(routeCalcJava321.includes(tok), `RouteDistanceCalculator.java must include ${tok}`);
    }
  }

  console.log('  ✓ Verified v3.2.8 Favorites Live Online Detection, Driver LED Console (Vert/Horiz), Zero-Jelly Map, Fixed Selector Modal & All Prior Rules');
}

console.log('\nALL 10 END-TO-END VERIFICATION SUITES PASSED!');

{
  const fs3 = await import('node:fs');
  const app = fs3.readFileSync('docs/js/app.js','utf8');
  const ux = fs3.readFileSync('docs/js/ui-extras.js','utf8');
  const html = fs3.readFileSync('docs/index.html','utf8');
  const pred = fs3.readFileSync('docs/js/predictor.js','utf8');
  const java = fs3.readFileSync('android/app/src/main/java/ar/corrientes/directgps/RouteDistanceCalculator.java','utf8');
  if (!app.includes('btn-board-srv') || !ux.includes('isOfflineOrScheduled') || !html.includes('led-stops-panel') || !pred.includes('cleanDriverStopName') || !pred.includes('upcomingStops') || !java.includes('projectOnBranchWindowed')) throw new Error('v3.2.8 hooks missing');
  console.log('  ✓ Verified v3.2.8 offline boarding, windowed polyline desvío, LED stops list');
}

{
  const h = await import('../docs/js/holidays.js');
  assert.equal(h.getCalendarTipoDiaWithHolidays('2026-11-30').tipo, 'habil');
  assert.equal(h.getCalendarTipoDiaWithHolidays('2026-12-01').tipo, 'vacaciones');
  assert.equal(h.getCalendarTipoDiaWithHolidays('2026-12-05').tipo, 'sabado');
  assert.equal(h.getCalendarTipoDiaWithHolidays('2026-12-06').tipo, 'domingo');
  console.log('  ✓ Verified Vacaciones day type from 2026-12-01 (Mon 30/11 stays habil)');
}

{
  // v3.2.8: Full 25-line verification of Vacaciones + Hábil live resolution, zero cortados in Vacaciones,
  // scanner anomaly protection for Vacaciones, 4-tab CSS layout & system day label
  const idx = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'horarios', 'index.json'), 'utf8'));
  const scanMod = await import('../scripts/scan-horarios.mjs');
  const { resolveLiveHorariosForDay } = await import('../docs/js/predictor.js');
  let checkedLines = 0;
  for (const [codStr, meta] of Object.entries(idx.lineas)) {
    const cod = Number(codStr);
    if (!meta.paradas) continue;
    const hor = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'horarios', `${cod}.json`), 'utf8'));
    const rec = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'recorridos', `${cod}.json`), 'utf8'));
    const branches = parseRouteBranches(rec);
    const mV = buildLineScheduleModel(cod, branches, hor, 'vacaciones');
    assert.ok(mV && mV.tipoDia === 'vacaciones' && mV.exactTipo, `${meta.descripcion} must have exact vacaciones archive`);
    assert.equal(mV.fleetSummary?.cortadosCount || 0, 0, `${meta.descripcion} must have 0 cortados in vacaciones`);

    const firstStop = Object.keys(hor.paradas)[0];
    const makeLive = (tipo) => ({
      stops: {
        [firstStop]: (hor.paradas[firstStop]?.[tipo] || [])
          .filter((s) => {
            const hh = Number(s.slice(0, 2));
            return hh >= 4 && hh < 10;
          })
          .map((s) => {
            const [t, bi = '0'] = s.split('|');
            return `${t}|${hor.banderas[Number(bi)] || ''}`;
          })
      },
      windowHours: [4, 6, 8],
      windowsScanned: 3,
      lastScanAt: Date.now()
    });
    const rV = resolveLiveHorariosForDay(hor, makeLive('vacaciones'), 'vacaciones', '2026-12-01');
    assert.equal(rV.tipoDia, 'vacaciones', `${meta.descripcion} live 2026-12-01 must resolve to vacaciones (got ${rV.tipoDia})`);
    assert.equal(rV.isLiveOverride, false, `${meta.descripcion} live 2026-12-01 must not trigger override`);
    const rH = resolveLiveHorariosForDay(hor, makeLive('habil'), 'habil', '2026-11-30');
    assert.equal(rH.tipoDia, 'habil', `${meta.descripcion} live 2026-11-30 must resolve to habil (got ${rH.tipoDia})`);
    assert.equal(rH.isLiveOverride, false, `${meta.descripcion} live 2026-11-30 must not trigger override`);
    checkedLines++;
  }
  assert.equal(checkedLines, 25, 'Must verify all 25 active lines');

  // Verify holiday during Vacaciones (e.g. 102A running domingo on a weekday) still triggers Domingo override
  const hor94 = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'horarios', '94.json'), 'utf8'));
  const stop94 = Object.keys(hor94.paradas)[0];
  const domLive94 = {
    stops: {
      [stop94]: (hor94.paradas[stop94].domingo || []).map((s) => {
        const [t, bi = '0'] = s.split('|');
        return `${t}|${hor94.banderas[Number(bi)] || ''}`;
      })
    },
    windowHours: [6, 8, 10, 12, 14, 16, 18, 20],
    windowsScanned: 8,
    lastScanAt: Date.now()
  };
  const rHol = resolveLiveHorariosForDay(hor94, domLive94, 'vacaciones', '2026-12-08');
  assert.equal(rHol.tipoDia, 'domingo', 'Holiday during vacaciones must resolve to domingo');
  assert.equal(rHol.isLiveOverride, true, 'Holiday during vacaciones must mark live override');

  // Verify scan-horarios.mjs protects 'vacaciones' against reduced/weekend schedule overwrite
  const stored94 = scanMod.decodeLineFile(hor94);
  const domAsVac = new Map();
  for (const [sid, tipos] of stored94.entries()) domAsVac.set(sid, tipos.domingo || []);
  const anomVac = scanMod.detectReducedScheduleAnomaly('vacaciones', stored94, domAsVac, domAsVac);
  assert.equal(anomVac.anomalous, true, 'detectReducedScheduleAnomaly must protect vacaciones from domingo/asueto overwrite');

  const css326 = await fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8');
  assert.ok(css326.includes('grid-template-columns: repeat(4, minmax(0, 1fr))'), '.day-type-tabs must use 4 columns');
  const app326 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8');
  assert.ok(app326.includes("bestBucket === 'vacaciones'"), 'resolveSystemDayTipo must handle vacaciones override label');
  console.log('  ✓ Verified v3.2.8 25/25 Vacaciones+Hábil live resolution, 0 cortados, holiday override, scanner guard & 4-tab layout');
}

{
  // v3.2.8: Behavioral tests for bulletproof onboard direction detection (Driver + Passenger)
  // and earlier speed-adaptive passenger stop voice alerts
  const { computeDriverRealTimeDesvio } = await import('../docs/js/predictor.js');
  const { LiveTripTracker, computePassengerStopAlertDistanceM } = await import('../docs/js/ride-mode.js');
  const { sampleBranchAtAlong } = await import('../docs/js/trajectory.js');

  // Build synthetic 2-bandera corridor: Branch 0 goes East 2000m (lat -27.4700), Branch 1 returns West 2000m (lat -27.4718, ~200m south, connected at tip)
  const makeBranch = (bandera, pts) => {
    const cum = [0];
    for (let i = 1; i < pts.length; i++) {
      const dLat = (pts[i][0] - pts[i - 1][0]) * 111320;
      const dLng = (pts[i][1] - pts[i - 1][1]) * 111320 * Math.cos((-27.47 * Math.PI) / 180);
      cum.push(cum[i - 1] + Math.hypot(dLat, dLng));
    }
    const totalLen = cum[cum.length - 1];
    const orderedStops = [0, 400, 800, 1200, 1600, totalLen].map((al, i) => {
      const frac = Math.min(1, al / totalLen);
      const lat = pts[0][0] + (pts[pts.length - 1][0] - pts[0][0]) * frac;
      const lng = pts[0][1] + (pts[pts.length - 1][1] - pts[0][1]) * frac;
      return { id: `${bandera}_S${i}`, descripcion: `Parada ${i}`, nombre: `Parada ${i}`, lat, lng, along: al };
    });
    return { bandera, color: '#f59e0b', pts, cum, totalLen, orderedStops };
  };
  const lngStep = 2000 / (111320 * Math.cos((-27.47 * Math.PI) / 180));
  const b0 = makeBranch('HACIA CENTRO', [[-27.4700, -58.8300], [-27.4700, -58.8300 + lngStep]]);
  const b1 = makeBranch('HACIA BARRIO', [[-27.4700, -58.8300 + lngStep], [-27.4718, -58.8300 + lngStep], [-27.4718, -58.8300]]);
  const testBranches = [b0, b1];

  // 1) Driver Mode: single mid-route GPS spike onto opposite street (~200m south) MUST NOT flip bandera!
  const midPtB0 = sampleBranchAtAlong(b0, 900);
  let r1 = computeDriverRealTimeDesvio(null, {
    branches: testBranches, currentBranchIdx: 0, lat: midPtB0.lat, lng: midPtB0.lng,
    previousAlong: 850, moveBearingDeg: 90, speedMps: 8, accuracyM: 15, movedM: 50
  });
  assert.equal(r1.branchIdx, 0, 'Driver moving East on branch 0 must stay on branch 0');

  // Spike directly onto branch 1 while still heading East -> MUST NOT flip!
  const spikeOnB1 = sampleBranchAtAlong(b1, 1100);
  let rSpike = computeDriverRealTimeDesvio(null, {
    branches: testBranches, currentBranchIdx: 0, lat: spikeOnB1.lat, lng: spikeOnB1.lng,
    previousAlong: r1.along, moveBearingDeg: 90, speedMps: 8, accuracyM: 25, movedM: 200, wrongDirState: r1.wrongDirState
  });
  assert.equal(rSpike.branchIdx, 0, 'Single mid-route GPS spike onto opposite street must NEVER flip bandera');

  // Even a noisy fix with bad accuracy (80m) moving West must NOT flip!
  let rNoisy = computeDriverRealTimeDesvio(null, {
    branches: testBranches, currentBranchIdx: 0, lat: spikeOnB1.lat, lng: spikeOnB1.lng,
    previousAlong: r1.along, moveBearingDeg: 270, speedMps: 8, accuracyM: 80, movedM: 50, wrongDirState: rSpike.wrongDirState
  });
  assert.equal(rNoisy.branchIdx, 0, 'Low-accuracy GPS fix (>65m) must NEVER flip bandera');

  // 2) Driver Mode: genuine wrong-direction driving (3 consecutive accurate moving fixes going West on b1) MUST auto-recover!
  let wdState = { candIdx: -1, streak: 0, startAlong: 0, lastAlong: 0, movedM: 0 };
  let lastRes = null;
  for (const al of [600, 640, 680]) {
    const pt = sampleBranchAtAlong(b1, al);
    lastRes = computeDriverRealTimeDesvio(null, {
      branches: testBranches, currentBranchIdx: 0, lat: pt.lat, lng: pt.lng,
      previousAlong: 1300, moveBearingDeg: 270, speedMps: 8, accuracyM: 12, movedM: 40, wrongDirState: wdState
    });
    wdState = lastRes.wrongDirState;
  }
  assert.equal(lastRes.branchIdx, 1, '3 consecutive accurate moving fixes going opposite direction must auto-recover to branch 1');
  assert.equal(lastRes.directionCorrected, true, 'Auto-recovery must set directionCorrected=true');

  // 3) Passenger Mode: earlier speed-adaptive voice alerts (240-340m, short-block guarded)
  assert.ok(computePassengerStopAlertDistanceM(5, 450) >= 240, 'Slow city speed must alert >=240m ahead');
  assert.ok(computePassengerStopAlertDistanceM(8.3, 450) >= 270, '30 km/h speed must alert >=270m ahead');
  assert.ok(computePassengerStopAlertDistanceM(11.1, 600) >= 330, '40 km/h speed must alert >=330m ahead');
  assert.ok(computePassengerStopAlertDistanceM(11.1, 200) <= 175, 'Short 200m block must cap alert distance to avoid announcing before previous stop');

  // Test LiveTripTracker triggers voice alert at 220m before next stop (400m spacing, 30 km/h)
  let announcedAt220 = null;
  const tracker = new LiveTripTracker({ onStopArrival: (ev) => { announcedAt220 = ev; } });
  tracker.branches = testBranches;
  tracker.branch = b0;
  tracker.branchIdx = 0;
  tracker.orderedStops = b0.orderedStops.map((s) => ({ ...s, cleanName: s.nombre }));
  tracker.phase = 'onboard';
  tracker.rideRole = 'passenger';
  tracker.currentAlong = 50;
  tracker.prevStopAlong = 0;
  tracker.nextStopIdx = 1; // Stop at along=400m
  const ptAt180 = sampleBranchAtAlong(b0, 180); // 220m before stop at 400m
  tracker.evaluateOnboardPosition(ptAt180.lat, ptAt180.lng, 'phone', { accuracyM: 10, speedMps: 8.3 });
  assert.ok(announcedAt220 && announcedAt220.stop.id === 'HACIA CENTRO_S1', 'Passenger voice alert must fire at 220m before stop (earlier than old 155m)');

  // 4) Android Java native hooks
  const routeCalcJava327 = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'RouteDistanceCalculator.java'), 'utf8');
  const tripSvcJava327 = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'DirectGpsTripService.java'), 'utf8');
  for (const tok of ['headingDeg', 'computeBearingDeg', 'angleDiffDeg']) {
    assert.ok(routeCalcJava327.includes(tok), `RouteDistanceCalculator.java must include ${tok}`);
  }
  for (const tok of ['tryRecoverWrongDirection', 'computePassengerStopAlertDistanceM', 'onboardHasExplicitBranchIdx', 'phoneAccuracyM']) {
    assert.ok(tripSvcJava327.includes(tok), `DirectGpsTripService.java must include ${tok}`);
  }
  assert.ok(!tripSvcJava327.includes('clearlySwitched'), 'DirectGpsTripService.java must not keep fragile 1-fix clearlySwitched');
  console.log('  ✓ Verified v3.2.8 bulletproof onboard direction guard, 3-fix wrong-direction recovery & earlier 240-340m passenger voice alerts');
}

{
  // v3.2.8: Verify Favorites + Android FavWatch true bandera deduction (geometry + GPS trail + schedule)
  const app328 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8');
  const idx328 = await fs.readFile(path.join(ROOT, 'docs', 'index.html'), 'utf8');
  const rc328 = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'RouteDistanceCalculator.java'), 'utf8');
  const svc328 = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'DirectGpsTripService.java'), 'utf8');
  const sched328 = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'NativeScheduleLookup.java'), 'utf8');

  assert.ok(app328.includes('_favScheduleEnriched'), 'refreshFavoritesLiveStatus must enrich favorites with enrichCityFleetWithSchedules');
  assert.ok(app328.indexOf('state.trackedUnit?.buses') < app328.indexOf('state.favoritesLiveUnits'), 'buildFavoritesLivePool must prioritize enriched map/inspector units over raw favoritesLiveUnits');
  assert.ok(idx328.includes('id="btn-insp-profile"') && idx328.includes('>14d</button>'), 'Inspector profile button must say 14d');
  assert.ok(rc328.includes('projectUnitOnRouteWithContext') && rc328.includes('hasTrailMotion'), 'RouteDistanceCalculator must deduce true bandera from trail + schedule + geometry');
  assert.ok(svc328.includes('resolveScheduledLegBanderaForTime') && svc328.includes('projectUnitOnRouteWithContext'), 'DirectGpsTripService FavWatch must use trail + schedule + geometry bandera deduction');
  assert.ok(sched328.includes('"vacaciones"'), 'NativeScheduleLookup must support vacaciones day type');
  console.log('  ✓ Verified v3.2.8 Favorites + Android FavWatch true bandera deduction & native Vacaciones lookup');
}

{
  // v3.3.0 Mega Actualización: Typography, LED cleanup, Full-lap upcoming stops, Cabecera arrivals,
  // Turno Cabeceras & Lap Durations, Corrientes text normalization, HH:MM vs HH:MM:SS & Android +60:00 fix
  const [idx330, css330, imgJs330, app330, javaSvc330, javaPos330] = await Promise.all([
    fs.readFile(path.join(ROOT, 'docs', 'index.html'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'js', 'schedule-image.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'DirectGpsTripService.java'), 'utf8'),
    fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'NativePositionFormatter.java'), 'utf8')
  ]);

  // 1) Typography: Inter everywhere, zero JetBrains Mono / monospace
  assert.ok(idx330.includes('family=Inter'), 'index.html must load Inter font');
  assert.ok(!idx330.includes('JetBrains'), 'index.html must not load JetBrains Mono');
  assert.ok(!css330.includes('JetBrains') && !css330.includes('monospace'), 'styles.css must not use JetBrains Mono or monospace');
  assert.ok(!imgJs330.includes('JetBrains') && !imgJs330.includes('monospace'), 'schedule-image.js must not use JetBrains Mono or monospace');

  // 2) LED cleanup: no redundant status legend, no Paradas/Horizontal buttons
  assert.ok(!idx330.includes('id="led-desvio-state"'), 'LED overlay must not contain redundant #led-desvio-state');
  assert.ok(!idx330.includes('id="btn-led-stops"'), 'LED overlay must not contain redundant #btn-led-stops');
  assert.ok(!idx330.includes('id="btn-led-rotate"'), 'LED overlay must not contain redundant #btn-led-rotate');

  // 3) Text normalization & duration & schedule precision behavioral checks
  const tf = await import('../docs/js/text-format.js');
  assert.strictEqual(tf.formatStopName('TUCUMAN - PELLEGRINI'), 'Tucumán y Carlos Pellegrini', 'Stop formatting must expand Tucumán y Carlos Pellegrini');
  assert.strictEqual(tf.formatStopName('AV. 3 DE ABRIL - IRIGOYEN IDA'), 'Av. 3 de Abril e Hipólito Yrigoyen', 'Stop formatting must use e connector before Hi-');
  assert.strictEqual(tf.formatBanderaName('B°NUEVO-PUERTO'), 'B° Nuevo - Puerto', 'Bandera formatting must normalize B° Nuevo - Puerto');
  assert.strictEqual(tf.formatBanderaName('PUERTO-BARRIO NUEVO'), 'Puerto - B° Nuevo', 'Bandera formatting must normalize Puerto - B° Nuevo');
  assert.strictEqual(tf.formatDurationSpanish(6000), '1 hora 40 minutos', '6000s must format as 1 hora 40 minutos');
  assert.strictEqual(tf.formatDurationSpanish(7500), '2 horas 05 minutos', '7500s must format as 2 horas 05 minutos');
  assert.strictEqual(tf.formatDurationSpanish(3600), '1 hora', '3600s must format as 1 hora');
  assert.strictEqual(tf.formatDurationSpanish(2100), '35 minutos', '2100s must format as 35 minutos');
  tf.setScheduleTimePrecision('ss');
  assert.strictEqual(tf.formatScheduledSec(6 * 3600 + 12 * 60 + 35), '06:12:35', 'ss precision must show HH:MM:SS');
  assert.strictEqual(tf.formatScheduledRaw('06:12:35'), '06:12:35', 'formatScheduledRaw ss must preserve seconds');
  tf.setScheduleTimePrecision('mm');
  assert.strictEqual(tf.formatScheduledSec(6 * 3600 + 12 * 60 + 35), '06:12', 'mm precision must show HH:MM');
  assert.strictEqual(tf.formatScheduledRaw('06:12:35'), '06:12', 'formatScheduledRaw mm must round/trim to HH:MM');

  // 4) buildTurnoCabeceraSchedule & Full-lap LED upcomingStops on real line 106B (vacaciones)
  const predMod = await import('../docs/js/predictor.js');
  const trajMod = await import('../docs/js/trajectory.js');
  const rec106B = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'recorridos', '351.json'), 'utf8'));
  const hor106B = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'horarios', '351.json'), 'utf8'));
  const branches106B = trajMod.parseRouteBranches(rec106B.data || rec106B);
  const model106B = predMod.buildLineScheduleModel(351, branches106B, hor106B, 'vacaciones');
  assert.ok(model106B?.blocks?.length > 0, '106B vacaciones must build schedule blocks');

  const firstTurno = model106B.blocks[0];
  const lapSched = predMod.buildTurnoCabeceraSchedule(firstTurno, branches106B);
  assert.ok(lapSched.laps.length >= 2, '106B turno 1 must have multiple laps');
  const lap1 = lapSched.laps[0];
  assert.strictEqual(lap1.legs.length, 2, '106B lap 1 must have 2 half-laps (Ida + Vuelta)');
  assert.ok(lap1.legs[0].endSec > lap1.legs[0].startSec, 'Half-lap 1 must have exact cabecera arrival > departure');
  assert.ok(lap1.fullLapSec >= lap1.activeSpanSec, 'Full lap duration must include cabecera waits');
  assert.ok(/hora|minuto/.test(lap1.fullLapText), `Full lap text must be natural Spanish duration (got "${lap1.fullLapText}")`);

  // Verify full-lap upcomingStops includes ALL stops of the next connected bandera (no 12-stop cap)
  const br0 = branches106B[0];
  const br1 = branches106B[1];
  const midPt = trajMod.sampleBranchAtAlong(br0, br0.totalLen * 0.4);
  const firstTrip0 = firstTurno.trips[0];
  const drvEval = predMod.computeDriverRealTimeDesvio(model106B, {
    branches: branches106B,
    currentBranchIdx: 0,
    currentTrip: firstTrip0,
    serviceNumber: firstTurno.serviceNumber,
    blockId: firstTurno.blockId,
    lat: midPt.lat,
    lng: midPt.lng,
    nowSec: firstTrip0.startSec + 900,
    previousAlong: br0.totalLen * 0.35
  });
  const nextBandStops = (drvEval?.upcomingStops || []).filter((s) => s.isNextBandera);
  const uniqueBr1Stops = new Set((br1?.orderedStops || []).map((s) => String(s.id || '').toUpperCase()).filter(Boolean)).size;
  assert.ok(nextBandStops.length >= uniqueBr1Stops && nextBandStops.length > 12, `LED upcomingStops must include ALL stops of next bandera (got ${nextBandStops.length}, expected >= ${uniqueBr1Stops})`);

  // 5) Cabecera arrivals in Horarios por parada + Android +60:00 fix + Native pretty formatters
  assert.ok(app330.includes('isCabeceraArrival') && app330.includes('hora-cab-tag'), 'Horarios por parada must display cabecera arrival times (Lleg.)');
  assert.ok(javaSvc330.includes('interpolateLegSchedSec') && javaSvc330.includes('continuityBonus'), 'DirectGpsTripService must evaluate all matching-bandera legs to prevent +60:00 stuck bug');
  assert.ok(javaSvc330.includes('NativePositionFormatter.formatPrettyBandera') && javaSvc330.includes('NativePositionFormatter.formatPrettyStopName'), 'DirectGpsTripService must format banderas and stops cleanly in notifications');
  assert.ok(javaPos330.includes('CANONICAL_STREETS') && javaPos330.includes('formatPrettyBandera'), 'NativePositionFormatter must include Corrientes canonical streets and pretty bandera formatter');

  console.log('  ✓ Verified v3.3.0 Mega Actualización (Inter typography, LED cleanup, full-lap stops, cabecera arrivals, Vueltas y cabeceras, Corrientes names, HH:MM:SS & Android +60:00 fix)');
}

{
  // v3.3.1 Follow-up fixes:
  // 1) Vueltas y cabeceras full 2-half-lap compact non-squishing layout (no bottom overflow)
  // 2) Cabecera arrival times in Recorridos Grilla, Paradas & PNG/JPG exporter (buildBranchDisplayStops + getTripDisplayStopSec)
  // 3) Radar live DOM sync + map/ui-extras/telemetry bandera & place formatting (no ALL-CAPS regressions)
  // 4) Corrientes abbreviation & proper-article polish (JS + Java)
  const [css331, app331, map331, ui331, tel331, javaPos331] = await Promise.all([
    fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'js', 'map.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'js', 'ui-extras.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'js', 'telemetry.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'NativePositionFormatter.java'), 'utf8')
  ]);

  // 1) Vueltas y cabeceras CSS & markup: no flex squishing, no bottom overflow, no redundant Media vuelta prefix
  assert.ok(css331.includes('.modal-card.turno-laps-modal-card'), 'styles.css must target .modal-card.turno-laps-modal-card');
  assert.ok(css331.includes('.turno-laps-body') && css331.includes('.turno-leg-inline'), 'styles.css must define compact .turno-leg-inline inside scrollable .turno-laps-body');
  assert.ok(!css331.includes('.led-stop-divider {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  margin: 12px 2px 4px;\n  font-size: 0.72rem;\n  font-weight: 800;\n  letter-spacing: 0.05em;\n  text-transform: uppercase;'), '.led-stop-divider must not force uppercase');
  assert.ok(!app331.includes('Media vuelta ${li + 1}'), 'Vueltas y cabeceras must not prepend redundant Media vuelta prefix that truncates bandera names');
  assert.ok(app331.includes('turno-leg-inline') && app331.includes('Sal.') && app331.includes('Lleg.'), 'Vueltas y cabeceras must show Sal. and Lleg. times for each half-lap');

  // 2) Radar live sync must format banderas (never overwrite with raw ALL-CAPS bus.realBandera)
  assert.ok(
    !app331.includes('r.banderaTxt.textContent = bus.realBandera;'),
    'syncSimCardsDom must not overwrite r.banderaTxt with raw ALL-CAPS bus.realBandera'
  );
  assert.ok(
    app331.includes('const prettyBandera = formatBanderaName(bus.realBandera || bus.descripcionBandera || \'\');'),
    'syncSimCardsDom must format bandera with formatBanderaName'
  );
  assert.ok(map331.includes('formatBanderaName(rec.abreviaturaBanderaSMP'), 'map.js route tooltip must format bandera');
  assert.ok(ui331.includes('formatBanderaName(rawBand)'), 'openBoardModeModal must format bandera');
  assert.ok(ui331.includes('formatPlaceName(blk.startPlace'), 'schedule exporter must format turno places');
  assert.ok(tel331.includes('formatPlaceName(bi.endPlace)') && tel331.includes('formatPlaceName(b.startPlace)'), 'telemetry.js must format cabecera places');

  // 3) Cabecera arrivals in Recorridos Grilla, Paradas & PNG/JPG exporter
  const pred331 = await import('../docs/js/predictor.js');
  const traj331 = await import('../docs/js/trajectory.js');
  const img331 = await import('../docs/js/schedule-image.js');

  for (const [code, label] of [[351, '106B'], [350, '106A']]) {
    const rec = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'recorridos', `${code}.json`), 'utf8'));
    const hor = JSON.parse(await fs.readFile(path.join(ROOT, 'docs', 'data', 'horarios', `${code}.json`), 'utf8'));
    const branches = traj331.parseRouteBranches(rec.data || rec);
    const model = pred331.buildLineScheduleModel(code, branches, hor, 'vacaciones');
    assert.ok(branches.length >= 2 && model, `${label} must have >=2 branches and schedule model`);

    for (const br of branches) {
      const displayStops = pred331.buildBranchDisplayStops(br, branches);
      assert.ok(displayStops.length >= 2, `${label} ${br.bandera} must build display stops`);
      const lastSt = displayStops[displayStops.length - 1];
      assert.strictEqual(lastSt.isTerminalArrival, true, `${label} ${br.bandera} last display stop must be marked isTerminalArrival`);
      const trips = model.getTripsForBranch(br);
      assert.ok(trips.length > 0, `${label} ${br.bandera} must have trips`);
      const tr0 = trips[0];
      assert.strictEqual(
        pred331.getTripDisplayStopSec(tr0, lastSt),
        tr0.endSec,
        `${label} ${br.bandera} last display stop must return exact cabecera arrival endSec`
      );
    }

    const expBuilt = img331.buildScheduleExportSections(model, branches, { mode: 'both', activeBranchIdx: 0, serviceFilter: 'ALL' });
    assert.strictEqual(expBuilt.sections.length, branches.length, `${label} export both directions must include all branches`);
    for (const sec of expBuilt.sections) {
      const lastRow = sec.rows[sec.rows.length - 1];
      assert.strictEqual(lastRow.stop.isTerminalArrival, true, `${label} export section last row must be cabecera arrival`);
      assert.ok(lastRow.times.every((t) => t && t !== '—'), `${label} export cabecera arrival row must have times for every trip`);
    }
  }
  assert.ok(
    app331.includes('buildBranchDisplayStops(activeBranch, branches)') && app331.includes('getTripDisplayStopSec(tr, st)'),
    'renderLineRecorridoView must use buildBranchDisplayStops & getTripDisplayStopSec for Grilla & Paradas'
  );

  // 4) Corrientes text-format & NativePositionFormatter polish
  const tf331 = await import('../docs/js/text-format.js');
  assert.strictEqual(tf331.formatStopName('AV. LAS HERAS - AV. MAIPU'), 'Av. Las Heras y Av. Maipú');
  assert.strictEqual(tf331.formatStopName('AV. MAIPÚ - ROTONDA STA. CATALINA IDA'), 'Av. Maipú y Rotonda Santa Catalina');
  assert.strictEqual(tf331.formatBanderaName('P. DEL RECUERDO-B° RIO PARANA'), 'Parque del Recuerdo - B° Río Paraná');
  assert.strictEqual(tf331.formatBanderaName('T. ERSA - CENTRO'), 'Terminal ERSA - Centro');
  assert.strictEqual(tf331.formatBanderaName('B 1000 VIV. - MORGUE'), 'B° 1000 Viviendas - Morgue');
  assert.ok(
    javaPos331.includes('Parque del Recuerdo') && javaPos331.includes('Terminal ERSA') && javaPos331.includes('Viviendas') && javaPos331.includes('prevWasPrefix'),
    'NativePositionFormatter.java must mirror Corrientes expansions and proper-article capitalization'
  );

  console.log('  ✓ Verified v3.3.1 (Vueltas y cabeceras full 2-half-lap compact modal, cabecera arrivals in Grilla/Paradas/export, Radar & global pretty banderas)');
}

{
  // v3.3.2 Strict <=2 turnos per service (~8h shifts) across ALL 26 lines x 4 day types + zero cortados in Vacaciones
  const pred332 = await import('../docs/js/predictor.js');
  const traj332 = await import('../docs/js/trajectory.js');
  const tel332 = await import('../docs/js/telemetry.js');

  let checkedModels = 0;
  let checkedServices = 0;
  for (const l of catalogo.lineas) {
    const rp = path.join(DATA_DIR, 'recorridos', `${l.codigo}.json`);
    const hp = path.join(DATA_DIR, 'horarios', `${l.codigo}.json`);
    const rec = JSON.parse(await fs.readFile(rp, 'utf8'));
    const hor = JSON.parse(await fs.readFile(hp, 'utf8'));
    const brs = traj332.parseRouteBranches(rec.data || rec);
    for (const tipo of ['vacaciones', 'habil', 'sabado', 'domingo']) {
      const m = pred332.buildLineScheduleModel(l.codigo, brs, hor, tipo);
      if (!m || !m.exactTipo || !m.blocks?.length) continue;
      checkedModels++;
      const bySrv = new Map();
      for (const b of m.blocks) {
        if (!bySrv.has(b.serviceNumber)) bySrv.set(b.serviceNumber, []);
        bySrv.get(b.serviceNumber).push(b);
      }
      for (const [srv, blks] of bySrv.entries()) {
        checkedServices++;
        assert.ok(
          blks.length <= 2,
          `${l.descripcion}(${l.codigo}) [${tipo}] S${srv} must have <= 2 turnos (got ${blks.length})`
        );
        for (const b of blks) {
          assert.ok(b.turnoIndex <= 2 && b.serviceTurnosCount <= 2, `${b.blockId} turnoIndex/count must be <= 2`);
          if (tipo === 'vacaciones' || tipo === 'sabado' || tipo === 'domingo' || m.isInterprovincial) {
            assert.strictEqual(b.isCortado, false, `${b.blockId} [${tipo}] must NOT be isCortado`);
            assert.strictEqual(b.resumesFromCortado, false, `${b.blockId} [${tipo}] must NOT have resumesFromCortado`);
          }
        }
      }
      if (tipo === 'vacaciones') {
        assert.strictEqual(m.fleetSummary.cortadosCount, 0, `${l.descripcion} [vacaciones] cortadosCount must be 0`);
      }
    }
  }
  assert.ok(checkedModels >= 80 && checkedServices >= 350, `Expected full network check (models=${checkedModels}, srvs=${checkedServices})`);

  // Verify specific previously-broken 3-turno lines are now cleanly 2 turnos (~7-8h)
  const loadModel = async (code, tipo) => {
    const rec = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', `${code}.json`), 'utf8'));
    const hor = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', `${code}.json`), 'utf8'));
    const brs = traj332.parseRouteBranches(rec.data || rec);
    return { brs, m: pred332.buildLineScheduleModel(code, brs, hor, tipo) };
  };

  const { m: m904Bv } = await loadModel(1038, 'vacaciones');
  assert.strictEqual(m904Bv.fleetSummary.services.length, 4, '904B vacaciones must have 4 services');
  for (const s of m904Bv.fleetSummary.services) {
    assert.strictEqual(s.turnos.length, 2, `904B vacaciones S${s.serviceNumber} must have exactly 2 turnos`);
    for (const t of s.turnos) {
      const h = (t.endSec - t.startSec) / 3600;
      assert.ok(h >= 7.0 && h <= 8.4, `904B vacaciones S${s.serviceNumber} T${t.turnoIndex} must be ~7-8h (got ${h.toFixed(2)}h)`);
    }
  }

  const { brs: br109C, m: m109Cv } = await loadModel(705, 'vacaciones');
  for (const s of m109Cv.fleetSummary.services) {
    assert.strictEqual(s.turnos.length, 2, `109C vacaciones S${s.serviceNumber} must have exactly 2 turnos`);
  }
  const s2t2_109C = m109Cv.blocks.find((b) => b.serviceNumber === 2 && b.turnoIndex === 2);
  const lapSched109C = pred332.buildTurnoCabeceraSchedule(s2t2_109C, br109C);
  assert.ok(lapSched109C.laps[0].fullLapSec <= 165 * 60, '109C S2 T2 Vuelta 1 must not include multi-hour break in fullLapSec');

  const { brs: br104B, m: m104Bv } = await loadModel(115, 'vacaciones');
  const s1t1_104B = m104Bv.blocks.find((b) => b.serviceNumber === 1 && b.turnoIndex === 1);
  const lapSched104B = pred332.buildTurnoCabeceraSchedule(s1t1_104B, br104B);
  assert.ok(lapSched104B.laps.every((lp) => lp.fullLapSec <= 85 * 60), '104B S1 T1 laps must not include 3h20m garage break');

  const { m: m103Cv } = await loadModel(134, 'vacaciones');
  assert.strictEqual(m103Cv.fleetSummary.services.length, 3, '103C vacaciones must have 3 services (no phantom 0.99h stub)');
  for (const s of m103Cv.fleetSummary.services) {
    assert.strictEqual(s.turnos.length, 2, `103C vacaciones S${s.serviceNumber} must have exactly 2 turnos`);
  }

  // Telemetry guard: non-cortado Vacaciones T1 with a midday garage gap (106B S4) MUST NOT be labeled cortado / En corte!
  const { m: m106Bv } = await loadModel(351, 'vacaciones');
  const s4t1_106Bv = m106Bv.blocks.find((b) => b.serviceNumber === 4 && b.turnoIndex === 1);
  assert.ok(s4t1_106Bv && !s4t1_106Bv.isCortado, '106B vacaciones S4 T1 must not be isCortado');
  const s4LastTripV = s4t1_106Bv.trips[s4t1_106Bv.trips.length - 1];
  const badgeVac = tel332.classifyBusEndingBadge({ _matchedTrip: s4LastTripV }, m106Bv);
  assert.strictEqual(badgeVac?.kind, 'ending', '106B vacaciones S4 T1 ending badge must be ending, NEVER cortado');
  const compVac = tel332.evaluateServiceCompletionStatus(
    {
      identificadorCoche: '2999',
      lat: s4LastTripV.branch.pts[s4LastTripV.branch.pts.length - 1][0],
      lng: s4LastTripV.branch.pts[s4LastTripV.branch.pts.length - 1][1],
      ultimaFechaHoraGPS: '01/12/2026 13:45:00',
      serviceNumber: 4,
      turnoIndex: 1,
      _matchedTrip: s4LastTripV
    },
    m106Bv,
    s4t1_106Bv.endSec + 600,
    { entityType: 'coche', blockInfo: s4t1_106Bv }
  );
  assert.strictEqual(compVac.finished, true, '106B vacaciones S4 T1 past end must finish');
  assert.strictEqual(compVac.reason, 'service_ended', '106B vacaciones S4 T1 must be service_ended, NEVER cortado_ended');
  assert.notStrictEqual(compVac.label, 'En corte', '106B vacaciones S4 T1 must NEVER say En corte');

  console.log(`  ✓ Verified v3.3.2 (<=2 turnos across ALL ${checkedModels} line-day models / ${checkedServices} services, 904B/109C/103C/104B ~8h shifts & zero Vacaciones cortado labels)`);

  // v3.3.3 Cloudflare Durable Objects Write-Budget, Zero-Index-Amplification & Ping-Pong Prevention Suite
  const workerSrc333 = await fs.readFile(path.join(ROOT, 'cloudflare-worker', 'worker.js'), 'utf8');
  const apiSrc333 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'api.js'), 'utf8');
  const javaSvc333 = await fs.readFile(
    path.join(ROOT, 'android', 'app', 'src', 'main', 'java', 'ar', 'corrientes', 'directgps', 'DirectGpsTripService.java'),
    'utf8'
  );

  assert.ok(!/CREATE INDEX IF NOT EXISTS/i.test(workerSrc333), 'worker.js schema must have ZERO redundant CREATE INDEX statements');
  for (const dropIdx of [
    'DROP INDEX IF EXISTS idx_trip_day_line',
    'DROP INDEX IF EXISTS idx_unit_line',
    'DROP INDEX IF EXISTS idx_fleet_cars_line',
    'DROP INDEX IF EXISTS idx_fleet_drivers_line',
    'DROP INDEX IF EXISTS idx_cap_line_tipo',
    'DROP INDEX IF EXISTS idx_learned_shift_line',
    'DROP INDEX IF EXISTS idx_daily_obs_day_line',
    'DROP INDEX IF EXISTS idx_live_hor_day_line',
    'DROP INDEX IF EXISTS idx_live_hor_win_day'
  ]) {
    assert.ok(workerSrc333.includes(dropIdx), `worker.js must drop redundant index: ${dropIdx}`);
  }
  assert.ok(!apiSrc333.includes('desvioBucket'), 'api.js reportFleetSeen must NOT key on noisy desvioBucket');
  assert.ok(apiSrc333.includes('nowMs - prev.ts < 600000'), 'api.js reportFleetSeen passive dedup must be 600000ms (10m)');
  assert.ok(
    javaSvc333.includes('fw.lastFallbackSearchMs == 0L || nowMs - fw.lastFallbackSearchMs >= 180_000L'),
    'DirectGpsTripService.java must throttle offline flota-buscar to 180_000L without lat==0 bypass'
  );
  assert.ok(
    javaSvc333.includes('isDeadNight') && javaSvc333.includes('favNowMs - lastFavPollMs >= 60_000L'),
    'DirectGpsTripService.java must throttle dead-night FavWatch polling to 60s'
  );

  // Live FleetMemory Durable Object write-amplification & ping-pong simulation
  const workerMod333 = await importLocal('cloudflare-worker/worker.js');
  const metaStore = new Map();
  const sqlWriteLog = [];
  const dropIndexSeen = [];
  const mockSql = {
    exec(query, ...params) {
      const q = String(query || '').trim();
      if (/^DROP INDEX IF EXISTS\s+/i.test(q)) {
        dropIndexSeen.push(q);
        return { toArray: () => [], rowsWritten: 0, rowsRead: 0 };
      }
      if (/^SELECT value FROM roster_meta WHERE key = \?/i.test(q)) {
        const val = metaStore.get(params[0]);
        return { toArray: () => (val !== undefined ? [{ value: val }] : []), rowsWritten: 0, rowsRead: 1 };
      }
      if (/^INSERT INTO roster_meta/i.test(q)) {
        metaStore.set(params[0], params[1]);
        sqlWriteLog.push('roster_meta');
        return { toArray: () => [], rowsWritten: 1, rowsRead: 0 };
      }
      if (/^SELECT 1 AS ok FROM fleet_cars LIMIT 1/i.test(q)) {
        return { toArray: () => [{ ok: 1 }], rowsWritten: 0, rowsRead: 1 };
      }
      const mIns = q.match(/^INSERT(?:\s+OR\s+IGNORE)?\s+INTO\s+(\w+)/i);
      if (mIns) {
        sqlWriteLog.push(mIns[1]);
        return { toArray: () => [], rowsWritten: 1, rowsRead: 0 };
      }
      const mDel = q.match(/^DELETE\s+FROM\s+(\w+)/i);
      if (mDel) {
        sqlWriteLog.push(`DEL:${mDel[1]}`);
        return { toArray: () => [], rowsWritten: 1, rowsRead: 0 };
      }
      return { toArray: () => [], rowsWritten: 0, rowsRead: 1 };
    }
  };
  const doInst = new workerMod333.FleetMemory({ storage: { sql: mockSql } }, {});
  const postDo = (pathname, payload) =>
    doInst.fetch(
      new Request(`https://fleet-memory${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
    );

  const todayKey333 = new Date(Date.now() - 6 * 3600_000).toISOString().slice(0, 10);

  // 1) Initial trip assignment for car 2410 (PEREZ JUAN, S3 T1)
  await postDo('/record-trips', {
    dayKey: todayKey333,
    entries: [
      {
        codigoLinea: 351,
        tripKey: '351:I-PUERTO@06:10',
        turnoHora: '06:10',
        coche: '2410',
        choferNombre: 'PEREZ JUAN',
        choferLegajo: '1234',
        bandera: 'B NUEVO - PUERTO',
        dirBandera: 'B NUEVO - PUERTO',
        serviceNumber: 3,
        turnoIndex: 1,
        desvioSec: -30,
        desvioRaw: '-00:30',
        lat: -27.47,
        lng: -58.83,
        ultimaGps: '01/12/2026 06:20:00'
      }
    ]
  });
  assert.strictEqual(dropIndexSeen.length, 9, 'FleetMemory cold boot must drop all 9 redundant indexes once');
  const initialWrites = sqlWriteLog.slice();
  assert.ok(initialWrites.includes('trip_assignments'), 'Initial /record-trips must write trip_assignments immediately');
  assert.ok(initialWrites.includes('fleet_cars'), 'Initial /record-trips must write fleet_cars immediately');
  assert.ok(initialWrites.includes('fleet_drivers'), 'Initial /record-trips must write fleet_drivers immediately');
  assert.ok(initialWrites.includes('fleet_daily_obs'), 'Initial /record-trips must write fleet_daily_obs immediately');

  // 2) Simulate 20 alternating passive /live-city-ingest (tripKey='', flipping bandera) and /record-trips (changing desvio)
  sqlWriteLog.length = 0;
  for (let i = 0; i < 10; i++) {
    await postDo('/live-city-ingest', {
      units: [
        {
          codigoLinea: 351,
          coche: '2410',
          choferNombre: 'PEREZ JUAN',
          choferLegajo: '1234',
          bandera: i % 2 === 0 ? 'PUERTO - B NUEVO' : 'B NUEVO - PUERTO',
          desvioSec: -30 - i * 15,
          desvioRaw: `-0${i}:00`,
          lat: -27.47 - i * 0.001,
          lng: -58.83 - i * 0.001,
          ultimaGps: `01/12/2026 06:${21 + i}:00`
        }
      ]
    });
    await postDo('/record-trips', {
      dayKey: todayKey333,
      entries: [
        {
          codigoLinea: 351,
          tripKey: '351:I-PUERTO@06:10',
          turnoHora: '06:10',
          coche: '2410',
          choferNombre: 'PEREZ JUAN',
          choferLegajo: '1234',
          bandera: 'B NUEVO - PUERTO',
          dirBandera: 'B NUEVO - PUERTO',
          serviceNumber: 3,
          turnoIndex: 1,
          desvioSec: -45 - i * 20,
          desvioRaw: `-0${i}:15`,
          lat: -27.47 - i * 0.001,
          lng: -58.83 - i * 0.001,
          ultimaGps: `01/12/2026 06:${21 + i}:30`
        }
      ]
    });
  }
  assert.strictEqual(
    sqlWriteLog.length,
    0,
    `Alternating passive sweeps + unchanged /record-trips must cause ZERO SQLite writes (got: ${sqlWriteLog.join(', ')})`
  );
  // Meanwhile live RAM MUST hold the freshest moving coordinates!
  const liveEntry = doInst._liveRam.get('351:2410');
  assert.ok(liveEntry && Math.abs(liveEntry.lat - (-27.479)) < 0.002, 'DO _liveRam must stay live to the second with 0 SQLite writes');

  // 3) Simulate a REAL driver relevo (GOMEZ CARLOS, legajo 5678, turnoIndex 2) -> MUST persist immediately!
  await postDo('/record-trips', {
    dayKey: todayKey333,
    entries: [
      {
        codigoLinea: 351,
        tripKey: '351:I-PUERTO@14:10',
        turnoHora: '14:10',
        coche: '2410',
        choferNombre: 'GOMEZ CARLOS',
        choferLegajo: '5678',
        bandera: 'B NUEVO - PUERTO',
        dirBandera: 'B NUEVO - PUERTO',
        serviceNumber: 3,
        turnoIndex: 2,
        lat: -27.47,
        lng: -58.83,
        ultimaGps: '01/12/2026 14:12:00'
      }
    ]
  });
  for (const tbl of ['trip_assignments', 'unit_last_seen', 'fleet_cars', 'fleet_drivers', 'fleet_daily_obs']) {
    assert.ok(sqlWriteLog.includes(tbl), `Real driver relevo must IMMEDIATELY write to ${tbl}`);
  }

  // 4) /api/health?stats=1 telemetry check
  const statsEnv = {
    FLEET_MEMORY: {
      idFromName: () => 'id',
      get: () => ({ fetch: (u, init) => doInst.fetch(new Request(u, init)) })
    }
  };
  const healthStatsRes = await workerMod333.default.fetch(new Request('https://worker.test/api/health?stats=1'), statsEnv, {});
  const healthStatsJson = await healthStatsRes.json();
  assert.strictEqual(healthStatsJson.version, '4.1.1');
  assert.ok(healthStatsJson.doStats?.ok && healthStatsJson.doStats?.stats?.doRequests >= 20, '/api/health?stats=1 must expose live DO stats');

  // 5) runLiveCityHubSweep DO ingest throttle: 1st sweep sends to DO, 2nd sweep (10s later, same driver) skips DO, 3rd sweep (relevo) sends immediately!
  let liveIngestPosts = 0;
  let lastIngestCount = 0;
  const mockLiveEnv = {
    FLEET_MEMORY: {
      idFromName: () => 'id',
      get: () => ({
        fetch: async (reqUrl, init) => {
          if (String(reqUrl).includes('/live-city-ingest')) {
            liveIngestPosts++;
            const b = JSON.parse(init?.body || '{}');
            lastIngestCount = (b.units || []).length;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
      })
    }
  };
  let mockDriverName = 'PEREZ JUAN';
  let mockDriverLeg = '1234';
  const mockStopFetch = async (stopId) => ({
    arribos:
      stopId === 'CT31218'
        ? [
            {
              codigoLinea: 351,
              descripcionLinea: '106B',
              identificadorCoche: '2499',
              choferNombre: mockDriverName,
              choferLegajo: mockDriverLeg,
              identificadorChofer: `${mockDriverLeg} ${mockDriverName}`,
              descripcionBandera: 'B NUEVO - PUERTO',
              latitud: '-27.4701',
              longitud: '-58.8301',
              desvioHorario: '-01:00',
              ultimaFechaHoraGPS: '01/12/2026 10:00:00'
            }
          ]
        : []
  });
  const baseT = Date.now() + 600_000;
  const pendingWait = [];
  const fakeCtx = { waitUntil: (p) => pendingWait.push(p) };
  await workerMod333.runLiveCityHubSweep(mockLiveEnv, fakeCtx, baseT, mockStopFetch);
  await Promise.all(pendingWait);
  assert.strictEqual(liveIngestPosts, 1, '1st live city sweep must persist to DO');

  // 10s later (beyond 8.5s SOAP TTL, well inside 180s DO ingest TTL) with SAME driver -> 0 DO POSTs!
  pendingWait.length = 0;
  await workerMod333.runLiveCityHubSweep(mockLiveEnv, fakeCtx, baseT + 10_000, mockStopFetch);
  await Promise.all(pendingWait);
  assert.strictEqual(liveIngestPosts, 1, '2nd live city sweep 10s later with same driver must NOT hit DO');

  // 20s later with driver RELEVO -> MUST hit DO immediately for the changed bus!
  mockDriverName = 'RODRIGUEZ LUIS';
  mockDriverLeg = '9999';
  pendingWait.length = 0;
  await workerMod333.runLiveCityHubSweep(mockLiveEnv, fakeCtx, baseT + 20_000, mockStopFetch);
  await Promise.all(pendingWait);
  assert.strictEqual(liveIngestPosts, 2, 'Live city sweep with driver relevo must immediately forward to DO');
  assert.strictEqual(lastIngestCount, 1, 'Driver relevo pass-through must send ONLY the changed bus');

  console.log('  ✓ Verified v3.3.3 (zero redundant DO indexes, 0 ping-pong SQLite writes across 20 polls, instant relevo persistence, edge DO ingest throttle & /api/health?stats=1)');

  // ── v3.3.4 Unified Eventos/Servicios Cache Merge, Poisoned-Cache Self-Healing & Degraded Fallback Suite ──
  const apiMod334 = await importLocal('docs/js/api.js');
  assert.strictEqual(typeof apiMod334.mergeFlotaLineData, 'function', 'api.js must export mergeFlotaLineData');
  assert.strictEqual(typeof apiMod334.mergeOfflineBundleData, 'function', 'api.js must export mergeOfflineBundleData');

  const today334 = '2026-12-01';
  const yest334 = '2026-11-30';
  const morningTs = Date.UTC(2026, 11, 1, 13, 2, 51); // 10:02:51 ART
  const afternoonTs = Date.UTC(2026, 11, 1, 16, 13, 0); // 13:13:00 ART

  // Scenario A: Exact reproduction of 106B Dabrio missing in Servicios during afternoon DO fallback
  const morningBundleLine106B = {
    codigoLinea: 351,
    descripcionLinea: '106B',
    dayKey: today334,
    selectedDayKey: today334,
    daysWithData: [today334, yest334],
    coches: [
      {
        coche: '2976',
        vistoHoy: true,
        enLineaAhora: true,
        lastChoferNombre: 'DABRIO JUAN',
        lastChoferLegajo: '4001',
        lastTripKey: '106b:s1:t1:0500',
        lastServiceNum: 1,
        lastTurnoIdx: 1,
        firstSeenAt: morningTs - 4 * 3600_000,
        lastSeenAt: morningTs,
        lastDayKey: today334
      }
    ],
    choferes: [
      {
        driverKey: 'leg:4001',
        choferNombre: 'DABRIO JUAN',
        choferLegajo: '4001',
        lastCoche: '2976',
        vistoHoy: true,
        enLineaAhora: true,
        lastTripKey: '106b:s1:t1:0500',
        lastServiceNum: 1,
        lastTurnoIdx: 1,
        firstSeenAt: morningTs - 4 * 3600_000,
        lastSeenAt: morningTs,
        lastDayKey: today334
      }
    ],
    todayTrips: [
      {
        tripKey: '106b:s1:t1:0500',
        turnoHora: '05:00',
        coche: '2976',
        choferNombre: 'DABRIO JUAN',
        choferLegajo: '4001',
        updatedAt: morningTs
      }
    ],
    dayTrips: [
      {
        tripKey: '106b:s1:t1:0500',
        turnoHora: '05:00',
        coche: '2976',
        choferNombre: 'DABRIO JUAN',
        choferLegajo: '4001',
        updatedAt: morningTs
      }
    ],
    dayObs: [
      {
        dayKey: today334,
        coche: '2976',
        driverKey: 'leg:4001',
        choferNombre: 'DABRIO JUAN',
        choferLegajo: '4001',
        lastTripKey: '106b:s1:t1:0500',
        lastServiceNum: 1,
        lastTurnoIdx: 1,
        firstSeenAt: morningTs - 4 * 3600_000,
        lastSeenAt: morningTs
      }
    ]
  };

  const afternoonDegradedLine106B = {
    codigoLinea: 351,
    descripcionLinea: '106B',
    dayKey: today334,
    selectedDayKey: today334,
    daysWithData: [today334],
    coches: [
      {
        coche: '2976',
        vistoHoy: true,
        enLineaAhora: true,
        lastChoferNombre: 'PEREZ CARLOS',
        lastChoferLegajo: '4002',
        lastTripKey: '106b:s1:t2:1241',
        lastServiceNum: 1,
        lastTurnoIdx: 2,
        firstSeenAt: afternoonTs - 1800_000,
        lastSeenAt: afternoonTs,
        lastDayKey: today334
      }
    ],
    choferes: [
      {
        driverKey: 'leg:4002',
        choferNombre: 'PEREZ CARLOS',
        choferLegajo: '4002',
        lastCoche: '2976',
        vistoHoy: true,
        enLineaAhora: true,
        lastTripKey: '106b:s1:t2:1241',
        lastServiceNum: 1,
        lastTurnoIdx: 2,
        firstSeenAt: afternoonTs - 1800_000,
        lastSeenAt: afternoonTs,
        lastDayKey: today334
      }
    ],
    todayTrips: [],
    dayTrips: [],
    dayObs: []
  };

  const mergedA = apiMod334.mergeFlotaLineData(afternoonDegradedLine106B, morningBundleLine106B, today334, {
    allowTripsFromSecondary: true,
    primaryIsDegraded: true,
    nowMs: afternoonTs
  });
  const dabrioDrv = mergedA.choferes.find((d) => d.choferNombre === 'DABRIO JUAN');
  const perezDrv = mergedA.choferes.find((d) => d.choferNombre === 'PEREZ CARLOS');
  assert.ok(dabrioDrv && dabrioDrv.vistoHoy === true && dabrioDrv.enLineaAhora === false, 'DABRIO JUAN must be preserved as vistoHoy (and not falsely enLineaAhora 3h later)');
  assert.ok(perezDrv && perezDrv.vistoHoy === true && perezDrv.enLineaAhora === true, 'Live afternoon T2 driver PEREZ CARLOS must be preserved as enLineaAhora');
  assert.ok(mergedA.todayTrips.some((t) => t.tripKey === '106b:s1:t1:0500' && t.choferNombre === 'DABRIO JUAN'), 'Dabrio morning trip must be preserved in todayTrips');
  assert.ok(mergedA.dayObs.some((o) => o.coche === '2976' && o.choferNombre === 'DABRIO JUAN'), 'Dabrio dayObs must be preserved');
  assert.strictEqual(mergedA.coches.find((c) => c.coche === '2976')?.lastChoferNombre, 'PEREZ CARLOS', 'Car #2976 live slot must show current afternoon driver');

  // Scenario B: Even if morning secondary had NO dayObs, changing driver on same car #2976 synthesizes Dabrio into dayObs!
  const mergedB = apiMod334.mergeFlotaLineData(
    afternoonDegradedLine106B,
    { ...morningBundleLine106B, dayObs: [], todayTrips: [], dayTrips: [] },
    today334,
    { allowTripsFromSecondary: true, primaryIsDegraded: true, nowMs: afternoonTs }
  );
  assert.ok(
    mergedB.dayObs.some((o) => o.coche === '2976' && o.choferNombre === 'DABRIO JUAN'),
    'Switching driver on #2976 without secondary dayObs must still synthesize DABRIO JUAN into dayObs'
  );

  // Scenario C: Healthy DO response with supersededTripKey (allowTripsFromSecondary: false) must NOT resurrect superseded trip,
  // yet MUST still rescue a driver completely missing from DO!
  const healthyDoWithCorrection = {
    ...afternoonDegradedLine106B,
    todayTrips: [
      {
        tripKey: '106b:s1:t1:corrected',
        turnoHora: '05:00',
        coche: '2976',
        choferNombre: 'DABRIO JUAN',
        choferLegajo: '4001',
        updatedAt: morningTs + 60_000
      }
    ]
  };
  const localWithOldAndMissing = {
    ...morningBundleLine106B,
    todayTrips: [
      {
        tripKey: '106b:s2:t1:old_superseded',
        turnoHora: '05:15',
        coche: '2976',
        choferNombre: 'DABRIO JUAN',
        choferLegajo: '4001',
        updatedAt: morningTs
      },
      {
        tripKey: '106b:s2:t1:estigarribia',
        turnoHora: '05:20',
        coche: '2905',
        choferNombre: 'ESTIGARRIBIA',
        choferLegajo: '4010',
        updatedAt: morningTs
      }
    ]
  };
  const mergedC = apiMod334.mergeFlotaLineData(healthyDoWithCorrection, localWithOldAndMissing, today334, {
    allowTripsFromSecondary: false,
    primaryIsDegraded: false,
    nowMs: afternoonTs
  });
  assert.ok(mergedC.todayTrips.some((t) => t.tripKey === '106b:s1:t1:corrected'), 'Corrected DO trip must stay');
  assert.ok(!mergedC.todayTrips.some((t) => t.tripKey === '106b:s2:t1:old_superseded'), 'Superseded old trip for same driver must NOT be resurrected');
  assert.ok(mergedC.todayTrips.some((t) => t.tripKey === '106b:s2:t1:estigarribia'), 'Missing driver Estigarribia with 0 DO trips must still be rescued');

  // Scenario D: Day rollover must NEVER leak yesterday's trips/obs into today or mark yesterday's drivers as vistoHoy
  const yesterdaySecondary = {
    ...morningBundleLine106B,
    dayKey: yest334,
    selectedDayKey: yest334,
    coches: [{ ...morningBundleLine106B.coches[0], lastDayKey: yest334, vistoHoy: true }],
    choferes: [{ ...morningBundleLine106B.choferes[0], lastDayKey: yest334, vistoHoy: true }],
    dayObs: [{ ...morningBundleLine106B.dayObs[0], dayKey: yest334 }]
  };
  const mergedRollover = apiMod334.mergeFlotaLineData(afternoonDegradedLine106B, yesterdaySecondary, today334, {
    allowTripsFromSecondary: true,
    primaryIsDegraded: true,
    nowMs: afternoonTs
  });
  assert.strictEqual(mergedRollover.todayTrips.length, 0, 'Yesterday trips must NEVER leak into todayTrips');
  assert.strictEqual(mergedRollover.dayObs.length, 0, 'Yesterday dayObs must NEVER leak into today dayObs');
  assert.strictEqual(mergedRollover.choferes.find((d) => d.choferNombre === 'DABRIO JUAN')?.vistoHoy, false, 'Yesterday driver must have vistoHoy=false today');

  // Scenario E: mergeOfflineBundleData preserves Dabrio in lines['351'] when degraded bundle omits him
  const mergedBundle334 = apiMod334.mergeOfflineBundleData(
    { dayKey: today334, lines: { '351': { ...afternoonDegradedLine106B, dayTripsByDay: { [today334]: [] }, dayObsByDay: { [today334]: [] } } } },
    {
      dayKey: today334,
      lines: {
        '351': {
          ...morningBundleLine106B,
          dayTripsByDay: { [today334]: morningBundleLine106B.todayTrips },
          dayObsByDay: { [today334]: morningBundleLine106B.dayObs }
        }
      }
    },
    { allowTripsFromSecondary: true, nowMs: afternoonTs }
  );
  assert.ok(
    mergedBundle334.lines['351'].dayTripsByDay[today334].some((t) => t.choferNombre === 'DABRIO JUAN'),
    'mergeOfflineBundleData must preserve DABRIO JUAN in dayTripsByDay'
  );

  // Scenario F: Worker /api/flota & /api/offline-bundle degraded DO error hardening (HTTP 500 DO must NOT leak as fleet-memory-do!)
  const failingDoEnv = {
    FLEET_MEMORY: {
      idFromName: () => 'id',
      get: () => ({
        fetch: async () => new Response('Exceeded daily SQLite quota', { status: 500 })
      })
    }
  };
  const degradedFlotaRes = await workerMod333.default.fetch(
    new Request('https://worker.test/api/flota?codLinea=351&live=0'),
    failingDoEnv,
    {}
  );
  assert.strictEqual(degradedFlotaRes.status, 200);
  const degradedFlotaJson = await degradedFlotaRes.json();
  assert.strictEqual(degradedFlotaJson.degraded, true, 'Worker /api/flota must flag degraded=true when DO returns HTTP 500');
  assert.notStrictEqual(degradedFlotaJson.source, 'fleet-memory-do', 'Worker must NEVER mask HTTP 500 DO error as fleet-memory-do');
  assert.ok(Array.isArray(degradedFlotaJson.data?.todayTrips), 'Degraded /api/flota must include todayTrips array');
  assert.ok(Array.isArray(degradedFlotaJson.data?.dayObs), 'Degraded /api/flota must include dayObs array');

  // Warm /api/offline-bundle cache with healthy DO, then simulate DO HTTP 500 -> must serve offline-bundle-stale (degraded: true)!
  const healthyBundleEnv = {
    FLEET_MEMORY: {
      idFromName: () => 'id',
      get: () => ({
        fetch: async () =>
          Response.json({
            dayKey: today334,
            retentionDays: 3,
            lines: { '351': { codigoLinea: 351, descripcionLinea: '106B', coches: morningBundleLine106B.coches, choferes: morningBundleLine106B.choferes, dayTripsByDay: { [today334]: morningBundleLine106B.todayTrips }, dayObsByDay: { [today334]: morningBundleLine106B.dayObs } } },
            resumen: { lineas: [] },
            activeUnits: []
          })
      })
    }
  };
  const warmBunRes = await workerMod333.default.fetch(new Request('https://worker.test/api/offline-bundle'), healthyBundleEnv, {});
  assert.strictEqual((await warmBunRes.json()).source, 'offline-bundle-do');
  const origDateNow = Date.now;
  let staleBunJson;
  try {
    Date.now = () => origDateNow() + 305_000;
    const staleBunRes = await workerMod333.default.fetch(new Request('https://worker.test/api/offline-bundle'), failingDoEnv, {});
    staleBunJson = await staleBunRes.json();
  } finally {
    Date.now = origDateNow;
  }
  assert.strictEqual(staleBunJson.source, 'offline-bundle-stale', 'After DO HTTP 500, /api/offline-bundle must serve stale cache before empty fallback');
  assert.strictEqual(staleBunJson.degraded, true, 'Stale /api/offline-bundle must flag degraded=true');
  assert.ok(staleBunJson.data?.lines?.['351'], 'Stale /api/offline-bundle must preserve warmed line 351 data');

  // Scenario G: Verify api.js and app.js wiring for self-healing & non-misleading online fallback label
  const apiSrc334 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'api.js'), 'utf8');
  const appSrc334 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8');
  assert.ok(
    apiSrc334.includes('isDegradedServerResponse') &&
      apiSrc334.includes('syncMergedLineIntoBundleMem') &&
      apiSrc334.includes('if (lineData && bundleLineData)') &&
      apiSrc334.includes('isServerFallback: true'),
    'api.js must detect degraded server responses, self-heal flota_line + offline_bundle, and report isServerFallback'
  );
  assert.ok(
    appSrc334.includes('En vivo + respaldo local') &&
      appSrc334.includes('eventsIsServerFallback') &&
      appSrc334.includes('servingServerFallback'),
    'app.js must show "En vivo + respaldo local" instead of misleading "Sin conexión" when online during server fallback'
  );

  console.log('  ✓ Verified v3.3.4 (unified Eventos/Servicios merge, Dabrio morning shift preservation, poisoned-cache self-healing, Worker degraded=true & stale fallback, online backup banner)');

  // ── v4.0.0 Direct Mega Redesign & Smart Move Pro Operational Modules Suite ──
  const [
    idx400,
    css400,
    man400,
    strXml400,
    capCfg400,
    bgXml400,
    verJson400,
    iconSvg400,
    proMod400
  ] = await Promise.all([
    fs.readFile(path.join(ROOT, 'docs', 'index.html'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'css', 'styles.css'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'manifest.json'), 'utf8'),
    fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'res', 'values', 'strings.xml'), 'utf8'),
    fs.readFile(path.join(ROOT, 'capacitor.config.json'), 'utf8'),
    fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'res', 'values', 'ic_launcher_background.xml'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'version.json'), 'utf8'),
    fs.readFile(path.join(ROOT, 'docs', 'icon.svg'), 'utf8'),
    importLocal('docs/js/pro-modules.js')
  ]);

  // 1) Direct identity, logo, Android branding & Smart Move Pro Chrome DOM/CSS
  assert.ok(idx400.includes('<title>Direct · Transporte en Vivo — Corrientes</title>'), 'index.html title must be Direct');
  for (const reqTok of [
    'id="btn-open-drawer"',
    'id="nav-drawer"',
    'id="pro-module-overlay"',
    'id="btn-map-fab"',
    'data-drawer-nav="mapa"',
    'data-drawer-nav="estado"',
    'data-drawer-nav="prediccion"',
    'data-drawer-nav="sabana"',
    'data-drawer-nav="vehiculos"',
    'data-drawer-nav="personas"',
    'Estado actual',
    'Predicción y patrones',
    'Sábana Horaria',
    'Módulo vehículos',
    'Módulo personas',
    'Ficha histórica (14 días)'
  ]) {
    assert.ok(idx400.includes(reqTok), `docs/index.html must include Smart Move Pro element: ${reqTok}`);
  }
  assert.ok(!idx400.includes('DIRECT GPS'), 'docs/index.html must have zero leftover DIRECT GPS labels');
  assert.ok(!idx400.includes('data-drawer-nav="cruces"') && !idx400.includes('Cruces de puntos de paso'), 'v4.1.0: Cruces de puntos de paso must be completely removed from docs/index.html');
  assert.ok(!man400.includes('cruces de puntos de paso'), 'v4.1.0: Cruces must be removed from manifest.json');
  assert.ok(
    css400.includes('.nav-drawer') &&
      css400.includes('.direct-map-fab') &&
      css400.includes('.pro-module-overlay') &&
      css400.includes('.pred-service-card') &&
      css400.includes('.pred-cal-strip') &&
      css400.includes('--brand-crimson: #c80000'),
    'styles.css must define Direct Crimson AppBar, Material Drawer, Map FAB, Pro Modules & Predicción 14d styles'
  );
  assert.ok(!css400.includes('.pro-cruce-row') && !css400.includes('.pro-cruces-controls'), 'v4.1.0: obsolete Cruces CSS rules must be removed');
  assert.ok(!css400.includes('monospace') && !css400.includes('JetBrains'), 'styles.css must keep sober Inter font with zero monospace');
  const manObj400 = JSON.parse(man400);
  assert.strictEqual(manObj400.short_name, 'Direct');
  assert.strictEqual(manObj400.theme_color, '#C80000');
  assert.ok(strXml400.includes('<string name="app_name">Direct</string>'), 'Android strings.xml app_name must be Direct');
  assert.ok(bgXml400.includes('#C80000'), 'Android adaptive icon background must be Direct Crimson #C80000');
  assert.strictEqual(JSON.parse(capCfg400).appName, 'Direct');
  assert.strictEqual(JSON.parse(verJson400).version, '4.1.1');
  assert.strictEqual(JSON.parse(verJson400).versionCode, 411);
  assert.ok(iconSvg400.includes('#C8000F') && iconSvg400.includes('fill-rule="evenodd"'), 'docs/icon.svg must be new Direct geometric crimson logo');

  // 1b) v4.0.1/v4.0.2/v4.0.3 Minimal AppBar, Drawer Quick Controls, Fixed Mobile Bar, Fullscreen Eventos & Android <select> Splash-Leak Regression Guard
  const topBarMatch = idx400.match(/<header class="top-bar"[\s\S]*?<\/header>/);
  const drawerMatch = idx400.match(/<aside id="nav-drawer"[\s\S]*?<\/aside>/);
  assert.ok(topBarMatch && drawerMatch, 'index.html must contain top-bar and nav-drawer landmarks');
  for (const relocatedId of ['id="btn-live-mode"', 'id="btn-sound-toggle"', 'id="btn-theme-toggle"', 'id="btn-changelog"']) {
    assert.ok(!topBarMatch[0].includes(relocatedId), `Minimal Crimson AppBar must NOT crowd ${relocatedId}`);
    assert.ok(drawerMatch[0].includes(relocatedId), `Left Navigation Drawer must host ${relocatedId}`);
  }
  assert.ok(
    drawerMatch[0].includes('id="drawer-btn-all-buses"') && drawerMatch[0].includes('id="drawer-btn-night-map"'),
    'Left Navigation Drawer must include Flota en calle (Mapa) and Mapa nocturno toggles'
  );
  assert.ok(
    idx400.includes('id="tab-mapa"') &&
      idx400.includes('<body class="mobile-full-panel">') &&
      idx400.includes('settings-tabs-bar'),
    'index.html must include fixed mobile Mapa tab, zero-FOUC body class, and 3-column settings-tabs-bar'
  );
  assert.ok(
    idx400.includes('id="events-modal" class="pro-module-overlay events-module-overlay hidden"') &&
      !idx400.includes('id="events-modal" class="modal-backdrop') &&
      idx400.includes('id="btn-events-refresh"'),
    'v4.0.3 regression: Eventos globales (#events-modal) must be a full-screen .pro-module-overlay workspace (NOT a popup .modal-backdrop)'
  );
  const proModSrc410 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'pro-modules.js'), 'utf8');
  assert.ok(
    proModSrc410.includes("eventos: 'Eventos globales'") &&
      proModSrc410.includes("prediccion: 'Predicción y patrones'") &&
      proModSrc410.includes("if (kind === 'eventos')") &&
      proModSrc410.includes("dest === 'prediccion'") &&
      !proModSrc410.includes('buildCrucesPuntosPaso') &&
      !proModSrc410.includes("dest === 'cruces'"),
    'v4.1.0: pro-modules.js must expose Predicción y patrones & Eventos globales and have Cruces completely removed'
  );
  assert.strictEqual(proMod400.buildCrucesPuntosPaso, undefined, 'v4.1.0: buildCrucesPuntosPaso export must be removed');
  assert.ok(
    css400.includes('body.mobile-full-panel') &&
      css400.includes('body.mobile-radar-split') &&
      css400.includes('body.mobile-map-mode') &&
      css400.includes('.dock-mobile-strip {\n    display: none !important;') &&
      css400.includes('.nav-drawer-hero::after') &&
      css400.includes('body.pro-module-open .pro-module-overlay') &&
      css400.includes('.events-module-shell') &&
      css400.includes('.settings-tabs-bar') &&
      css400.includes('.pro-select option'),
    'styles.css must implement fixed mobile layout modes, fullscreen Eventos module, dock Pro Modules cleanly above fixed bottom bar, style settings-tabs-bar and <select> options'
  );
  const androidStylesXml = await fs.readFile(path.join(ROOT, 'android', 'app', 'src', 'main', 'res', 'values', 'styles.xml'), 'utf8');
  assert.ok(
    !androidStylesXml.includes('name="android:background"'),
    'v4.0.2 regression: android styles.xml must NEVER set android:background on Activity theme (leaks splash bitmap into native WebView <select> rows!)'
  );
  assert.ok(
    androidStylesXml.includes('name="android:windowBackground">@drawable/splash</item>') &&
      androidStylesXml.includes('name="postSplashScreenTheme">@style/AppTheme.NoActionBar</item>'),
    'v4.0.2 regression: AppTheme.NoActionBarLaunch must use android:windowBackground + postSplashScreenTheme'
  );

  // 2) Pure unit tests for Estado actual
  const estadoRes = proMod400.buildEstadoActualRows({
    liveUnits: [
      {
        codigoLinea: 351,
        descripcionLinea: '106B',
        identificadorCoche: '2976',
        choferNombre: 'DABRIO JUAN',
        choferLegajo: '4001',
        esAdaptado: true,
        descripcionBandera: 'B°NUEVO-PUERTO',
        desvio: { raw: '-04:10', seconds: -250 },
        ultimaFechaHoraGPS: '02/12/2026 08:15:10',
        rawLat: -27.47,
        rawLng: -58.83
      },
      {
        codigoLinea: 350,
        descripcionLinea: '106A',
        identificadorCoche: '2905',
        choferNombre: 'ESTIGARRIBIA',
        descripcionBandera: 'PUERTO-B°NUEVO',
        desvio: { raw: '+00:20', seconds: 20 },
        ultimaFechaHoraGPS: '02/12/2026 08:15:12',
        rawLat: -27.46,
        rawLng: -58.84
      }
    ],
    bundleData: {
      activeUnits: [
        {
          codigoLinea: 351,
          coche: '2976',
          choferNombre: 'OLD DRIVER',
          desvioRaw: '+00:00',
          desvioSec: 0,
          lastSeenAt: Date.now()
        }
      ]
    },
    lineas: [
      { codigo: 351, descripcion: '106B' },
      { codigo: 350, descripcion: '106A' }
    ]
  });
  assert.strictEqual(estadoRes.kpi.total, 2, 'Estado actual must dedupe live + bundle active units cleanly');
  assert.strictEqual(estadoRes.kpi.late, 1);
  assert.strictEqual(estadoRes.kpi.onTime, 1);
  assert.strictEqual(estadoRes.kpi.adapted, 1);
  const row2976 = estadoRes.rows.find((r) => r.coche === '2976');
  assert.strictEqual(row2976.choferNombre, 'DABRIO JUAN', 'Live unit must override stale bundle and keep driver name in ALL CAPS');
  assert.strictEqual(row2976.bandera, 'B° Nuevo - Puerto', 'Estado actual must format bandera cleanly');

  // 3) Pure unit tests for Módulo vehículos & Módulo personas global multi-line directories
  const now400 = Date.now();
  const sampleBundle400 = {
    dayKey: '2026-12-02',
    lines: {
      '351': {
        codigoLinea: 351,
        descripcionLinea: '106B',
        coches: [
          {
            coche: '2976',
            esAdaptado: true,
            vistoHoy: true,
            enLineaAhora: true,
            lastChoferNombre: 'DABRIO JUAN',
            lastChoferLegajo: '4001',
            lastBandera: 'B°NUEVO-PUERTO',
            lastSeenAt: now400 - 60_000
          }
        ],
        choferes: [
          {
            driverKey: 'leg:4001',
            choferNombre: 'DABRIO JUAN',
            choferLegajo: '4001',
            lastCoche: '2976',
            vistoHoy: true,
            enLineaAhora: true,
            lastBandera: 'B°NUEVO-PUERTO',
            lastSeenAt: now400 - 60_000
          }
        ]
      },
      '350': {
        codigoLinea: 350,
        descripcionLinea: '106A',
        coches: [
          {
            coche: '2976',
            vistoHoy: false,
            enLineaAhora: false,
            lastChoferNombre: 'DABRIO JUAN',
            lastChoferLegajo: '4001',
            lastSeenAt: now400 - 24 * 3600_000
          }
        ],
        choferes: [
          {
            driverKey: 'name:DABRIO JUAN',
            choferNombre: 'DABRIO JUAN',
            choferLegajo: '',
            lastCoche: '2905',
            vistoHoy: false,
            enLineaAhora: false,
            lastSeenAt: now400 - 24 * 3600_000
          }
        ]
      }
    }
  };
  const vehDir = proMod400.buildGlobalVehiclesDirectory({ bundleData: sampleBundle400, liveUnits: [], nowMs: now400 });
  assert.strictEqual(vehDir.kpi.total, 1, 'Global Vehicles must dedupe #2976 across 106B + 106A');
  assert.strictEqual(vehDir.rows[0].lineName, '106B');
  assert.deepStrictEqual(vehDir.rows[0].otherLines, ['106A']);
  assert.strictEqual(vehDir.rows[0].choferNombre, 'DABRIO JUAN');

  const drvDir = proMod400.buildGlobalDriversDirectory({ bundleData: sampleBundle400, liveUnits: [], nowMs: now400 });
  assert.strictEqual(drvDir.kpi.total, 1, 'Global Drivers must dedupe DABRIO JUAN across legajo + name entries');
  assert.strictEqual(drvDir.rows[0].choferNombre, 'DABRIO JUAN', 'Driver name must remain ALL CAPS without commas');
  assert.deepStrictEqual(drvDir.rows[0].otherLines, ['106A']);
  assert.deepStrictEqual(drvDir.rows[0].otherCars, ['2905']);

  // ── v4.1.0 Tiered 14-Day Cloudflare DO Optimization & Intelligent Pattern Prediction Suite ──
  const patternMod = await importLocal('docs/js/pattern-engine.js');
  const apiMod410 = await importLocal('docs/js/api.js');

  // 4) Tiered 14d DO Quota Optimization: immutable past-day RAM archive, selective invalidation, tiered prune & _car skip
  const do410SqlLog = [];
  const do410Deletes = [];
  const do410MockSql = {
    exec(sql, ...params) {
      const q = String(sql || '').trim();
      do410SqlLog.push({ q, params });
      if (/^DELETE\s+FROM\s+(\w+)/i.test(q)) {
        const tbl = q.match(/^DELETE\s+FROM\s+(\w+)/i)[1];
        do410Deletes.push({ tbl, params });
        return { toArray: () => [], rowsWritten: 1, rowsRead: 0 };
      }
      if (/FROM\s+fleet_daily_obs\s+WHERE\s+day_key\s*<\s*\?\s+AND\s+last_seen_at\s*>=\s*\?/i.test(q)) {
        return {
          toArray: () => [
            {
              day_key: '2026-11-24',
              codigo_linea: 351,
              coche: '2976',
              driver_key: 'leg:4001',
              chofer_nombre: 'PEREZ JUAN',
              chofer_legajo: '4001',
              es_adaptado: 1,
              last_bandera: 'B°NUEVO-PUERTO',
              last_gps: '24/11/2026 07:15:00',
              last_stop_id: '',
              last_lat: -27.47,
              last_lng: -58.83,
              last_desvio_sec: 0,
              last_desvio_raw: '+00:00',
              last_trip_key: '351:I@06:00',
              last_service_num: 1,
              last_turno_idx: 1,
              first_seen_at: Date.UTC(2026, 10, 24, 9, 0, 0),
              last_seen_at: Date.UTC(2026, 10, 24, 15, 0, 0),
              seen_count: 5
            }
          ],
          rowsWritten: 0,
          rowsRead: 1
        };
      }
      if (/FROM\s+live_horarios_daily/i.test(q)) {
        return { toArray: () => [], rowsWritten: 0, rowsRead: 1 };
      }
      return { toArray: () => [], rowsWritten: 0, rowsRead: 1 };
    }
  };
  const do410 = new workerMod333.FleetMemory({ storage: { sql: do410MockSql } }, {});
  const bundleReq1 = await do410.fetch(new Request('https://fleet-memory/offline-bundle'));
  const bundleJson1 = await bundleReq1.json();
  assert.strictEqual(bundleJson1.retentionDays, 14, 'DO /offline-bundle must report retentionDays = 14');
  assert.strictEqual(bundleJson1.tripRetentionDays, 3, 'DO /offline-bundle must report tripRetentionDays = 3');
  const histObsQueries1 = do410SqlLog.filter((x) =>
    /FROM\s+fleet_daily_obs\s+WHERE\s+day_key\s*<\s*\?\s+AND\s+last_seen_at\s*>=\s*\?/i.test(x.q)
  ).length;
  const horAllQueries1 = do410SqlLog.filter((x) => /FROM\s+live_horarios_daily/i.test(x.q)).length;
  assert.strictEqual(histObsQueries1, 1, 'First /offline-bundle loads immutable historical archive from SQLite once');
  assert.strictEqual(horAllQueries1, 1, 'First /offline-bundle loads live_horarios_daily into DO RAM once');

  // Force DO read cache miss (simulating 6 min later) + live single-unit ingest -> immutable past archive & horarios RAM MUST NOT re-query SQLite!
  do410._readCache.delete('offline-bundle');
  await do410.fetch(
    new Request('https://fleet-memory/live-city-ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        units: [
          {
            codigoLinea: 351,
            coche: '2976',
            choferNombre: 'PEREZ JUAN',
            choferLegajo: '4001',
            bandera: 'B°NUEVO-PUERTO',
            ultimaGps: '03/12/2026 07:10:00'
          }
        ]
      })
    })
  );
  // Immediately send a second driverless ping for the same car #2976 -> MUST NOT insert redundant '_car' dummy row!
  const preDummyInserts = do410SqlLog.filter((x) => x.q.includes('INSERT INTO fleet_daily_obs') && x.params.includes('_car')).length;
  await do410.fetch(
    new Request('https://fleet-memory/live-city-ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        units: [
          {
            codigoLinea: 351,
            coche: '2976',
            choferNombre: '',
            choferLegajo: '',
            bandera: 'B°NUEVO-PUERTO',
            ultimaGps: '03/12/2026 07:12:00'
          }
        ]
      })
    })
  );
  const postDummyInserts = do410SqlLog.filter((x) => x.q.includes('INSERT INTO fleet_daily_obs') && x.params.includes('_car')).length;
  assert.strictEqual(postDummyInserts, preDummyInserts, 'DO must skip redundant _car dummy row in fleet_daily_obs when a real driver is already observed today');

  do410._readCache.delete('offline-bundle');
  await do410.fetch(new Request('https://fleet-memory/offline-bundle'));
  const histObsQueries2 = do410SqlLog.filter((x) =>
    /FROM\s+fleet_daily_obs\s+WHERE\s+day_key\s*<\s*\?\s+AND\s+last_seen_at\s*>=\s*\?/i.test(x.q)
  ).length;
  const horAllQueries2 = do410SqlLog.filter((x) => /FROM\s+live_horarios_daily/i.test(x.q)).length;
  assert.strictEqual(histObsQueries2, 1, 'Subsequent /offline-bundle calls must serve past 13 days from _histBundleRam with ZERO extra SQLite reads');
  assert.strictEqual(horAllQueries2, 1, 'Subsequent /offline-bundle calls must serve horarios from _horariosAllRam with ZERO extra SQLite reads');

  // Verify tiered _pruneOld cutoffs (fleet_daily_obs/cars/drivers 14d vs trip_assignments 3d vs live_horarios_daily 3d)
  do410Deletes.length = 0;
  const pruneNow410 = Date.UTC(2026, 11, 3, 15, 0, 0); // 2026-12-03 12:00 ART
  do410._pruneOld(pruneNow410);
  const delObs = do410Deletes.find((d) => d.tbl === 'fleet_daily_obs');
  const delTrips = do410Deletes.find((d) => d.tbl === 'trip_assignments');
  const delHor = do410Deletes.find((d) => d.tbl === 'live_horarios_daily');
  assert.strictEqual(delObs?.params?.[0], pruneNow410 - 14 * 86400_000, 'fleet_daily_obs cutoff must be 14 days');
  assert.strictEqual(delTrips?.params?.[0], pruneNow410 - 3 * 86400_000, 'trip_assignments cutoff must be 3 days');
  assert.strictEqual(delHor?.params?.[0], '2026-11-30', 'live_horarios_daily cutoff for 2026-12-03 with 3d retention must be 2026-11-30');

  // 5) Client mergeOfflineBundleData tiered pruning (keeps 14d dayObs, prunes >14d dayObs and >3d dayTrips)
  const mergedBundle410 = apiMod410.mergeOfflineBundleData(
    {
      dayKey: '2026-12-03',
      retentionDays: 14,
      tripRetentionDays: 3,
      lines: {
        '351': {
          codigoLinea: 351,
          descripcionLinea: '106B',
          daysWithData: ['2026-12-03', '2026-11-24', '2026-11-10'],
          coches: [],
          choferes: [],
          dayObsByDay: { '2026-12-03': [], '2026-11-24': [{ coche: '2976', driverKey: 'leg:4001', choferNombre: 'PEREZ JUAN' }], '2026-11-10': [{ coche: '2976' }] },
          dayTripsByDay: { '2026-12-03': [], '2026-12-01': [], '2026-11-25': [{ tripKey: 'old' }] }
        }
      }
    },
    {
      dayKey: '2026-12-03',
      lines: {
        '351': { codigoLinea: 351, descripcionLinea: '106B', coches: [], choferes: [], dayObsByDay: {}, dayTripsByDay: {} }
      }
    }
  );
  assert.ok(mergedBundle410.lines['351'].dayObsByDay['2026-11-24'], 'mergeOfflineBundleData must keep 9-day-old dayObsByDay');
  assert.strictEqual(mergedBundle410.lines['351'].dayObsByDay['2026-11-10'], undefined, 'mergeOfflineBundleData must prune >14d dayObsByDay');
  assert.ok(mergedBundle410.lines['351'].dayTripsByDay['2026-12-01'], 'mergeOfflineBundleData must keep 3-day-old dayTripsByDay');
  assert.strictEqual(mergedBundle410.lines['351'].dayTripsByDay['2026-11-25'], undefined, 'mergeOfflineBundleData must prune >3d dayTripsByDay');

  // 6) Intelligent 14-Day Pattern Recognition & Prediction Engine (pattern-engine.js) on realistic Corrientes fleet!
  const today410 = '2026-12-03'; // Thursday
  const mkDayMs = (dk, hhArt, mmArt = 0) => {
    const [y, m, d] = dk.split('-').map(Number);
    return Date.UTC(y, m - 1, d, hhArt + 3, mmArt, 0);
  };
  const mkObs = (dk, cod, coche, leg, nom, hhStart, hhEnd, srv, turno) => ({
    dayKey: dk,
    coche,
    driverKey: `leg:${leg}`,
    choferLegajo: leg,
    choferNombre: nom,
    esAdaptado: coche === '2976',
    firstSeenAt: mkDayMs(dk, hhStart, 10),
    lastSeenAt: mkDayMs(dk, hhEnd, 0),
    lastGps: `${dk.split('-').reverse().join('/')} ${String(hhEnd).padStart(2, '0')}:00:00`,
    lastServiceNum: srv,
    lastTurnoIdx: turno
  });

  const synthBundle410 = {
    dayKey: today410,
    retentionDays: 14,
    lines: {
      '351': { codigoLinea: 351, descripcionLinea: '106B', coches: [], choferes: [], dayObsByDay: {}, dayTripsByDay: {} },
      '350': { codigoLinea: 350, descripcionLinea: '106A', coches: [], choferes: [], dayObsByDay: {}, dayTripsByDay: {} },
      '347': { codigoLinea: 347, descripcionLinea: '105C', coches: [], choferes: [], dayObsByDay: {}, dayTripsByDay: {} },
      '343': { codigoLinea: 343, descripcionLinea: '103B', coches: [], choferes: [], dayObsByDay: {}, dayTripsByDay: {} }
    }
  };
  const pushObs410 = (cod, o) => {
    const line = synthBundle410.lines[String(cod)];
    if (!line.dayObsByDay[o.dayKey]) line.dayObsByDay[o.dayKey] = [];
    line.dayObsByDay[o.dayKey].push(o);
  };

  // Build 14 days (2026-11-20 .. 2026-12-03; skip 2026-11-21 completely to test missing-data outage guard!)
  for (let delta = -13; delta <= 0; delta++) {
    const dk = patternMod.shiftDayKeyIso(today410, delta);
    if (dk === '2026-11-21') continue; // Simulated telemetry outage day -> MUST be marked 'nodata', NOT false franco!
    const dow = patternMod.dayKeyToDow(dk);
    const workIdx = delta + 13;

    // Pair A (#2976 on 106B): PEREZ JUAN (fixed Mañana, off Sundays, rotating +1 service) + GOMEZ CARLOS (fixed Tarde, off Fridays = tomorrow 2026-12-04!)
    if (dow !== 0) {
      const rotSrv = (workIdx % 4) + 1;
      pushObs410(351, mkObs(dk, 351, '2976', '4001', 'PEREZ JUAN', 5, 13, rotSrv, 1));
    }
    // GOMEZ CARLOS off on Fridays (2026-11-20 & 2026-11-27 -> 6-day streak on Thu 12-03 -> HIGH franco prob on Fri 12-04!)
    if (dow !== 5 && delta < 0) {
      const rotSrv = (workIdx % 4) + 1;
      pushObs410(351, mkObs(dk, 351, '2976', '4002', 'GOMEZ CARLOS', 13, 21, rotSrv, 2));
    }

    // Pair B (#2977 on 106B): LOPEZ DIEGO (fixed Mañana, fixed Service 2, off Wednesdays) + RUIZ PEDRO (fixed Tarde, 6-day rotating cycle: off -11d and -5d -> due tomorrow +1d!)
    if (dow !== 3) {
      pushObs410(351, mkObs(dk, 351, '2977', '4003', 'LOPEZ DIEGO', 5, 13, 2, 1));
    }
    if (delta !== -11 && delta !== -5 && delta < 0) {
      pushObs410(351, mkObs(dk, 351, '2977', '4004', 'RUIZ PEDRO', 13, 21, 2, 2));
    }

    // Pair C (#2978 on 106B): DIAZ LUCAS (Mañana, worked yesterday & today -> low franco tomorrow) + SOSA MARTIN (Tarde, off yesterday -1d -> fresh & available tomorrow!)
    if (delta !== -7) {
      pushObs410(351, mkObs(dk, 351, '2978', '4005', 'DIAZ LUCAS', 5, 13, 3, 1));
    }
    if (delta !== -8 && delta !== -1 && delta < 0) {
      pushObs410(351, mkObs(dk, 351, '2978', '4006', 'SOSA MARTIN', 13, 21, 3, 2));
    }

    // Morning absent driver today: FERNANDEZ RAUL (worked -13..-1 every day except -6, absent today at 14:00 -> high franco TODAY!)
    if (delta < 0 && delta !== -6) {
      pushObs410(351, mkObs(dk, 351, '2979', '4007', 'FERNANDEZ RAUL', 5, 13, 4, 1));
    }

    // Multi-line Chofer Comodín (Tarde): SILVA MARIO hops across 106B, 106A, 105C, 103B (off -2d -> available today & tomorrow!)
    if (delta !== -9 && delta !== -2 && delta < 0) {
      const hopLines = [351, 350, 347, 343];
      const hopCars = ['2999', '2980', '2981', '2982', '2983'];
      const hCod = hopLines[workIdx % hopLines.length];
      const hCar = hopCars[workIdx % hopCars.length];
      pushObs410(hCod, mkObs(dk, hCod, hCar, '4010', 'SILVA MARIO', 14, 21, 1, 2));
    }

    // Multi-line Coche Comodín (#2999): hops across 106B, 106A, 105C, 103B with 6 distinct drivers (no fixed pair!)
    if (delta < 0) {
      const cLines = [351, 350, 347, 343];
      const cDrvs = [
        ['5001', 'ALVAREZ JOSE'],
        ['5002', 'BENITEZ LUIS'],
        ['5003', 'CASTRO HUGO'],
        ['5004', 'DUARTE OMAR'],
        ['5005', 'ENCINA RAUL'],
        ['5006', 'FLORES NESTOR']
      ];
      const cCod = cLines[workIdx % cLines.length];
      const [cLeg, cNom] = cDrvs[workIdx % cDrvs.length];
      pushObs410(cCod, mkObs(dk, cCod, '2999', cLeg, cNom, 6, 12, 1, 1));
    }
  }

  // Live unit busy on 106A right now (SOSA MARTIN driving 106A live -> must be excluded from 106B today-rest!)
  const liveUnits410 = [
    {
      codigoLinea: 350,
      descripcionLinea: '106A',
      identificadorCoche: '2950',
      choferNombre: 'SOSA MARTIN',
      choferLegajo: '4006',
      ultimaFechaHoraGPS: '03/12/2026 11:30:00'
    }
  ];

  const patterns410 = patternMod.analyzeFleetPatterns({
    bundleData: synthBundle410,
    liveUnits: liveUnits410,
    lineas: [
      { codigo: 351, descripcion: '106B' },
      { codigo: 350, descripcion: '106A' },
      { codigo: 347, descripcion: '105C' },
      { codigo: 343, descripcion: '103B' }
    ],
    todayKey: today410,
    nowSec: 13.7 * 3600 // 13:42 ART (past morning window, before afternoon relevos)
  });

  // 6a) Data maturity & missing-data guard
  assert.strictEqual(patterns410.observedDaysCount, 13, '13 of 14 days have observations (outage day 2026-11-21 excluded)');
  assert.strictEqual(patterns410.dataMaturity.level, 'alta');
  const pPerez = patternMod.getEntityPatternSummary('chofer', '4001', patterns410);
  const pGomez = patternMod.getEntityPatternSummary('chofer', '4002', patterns410);
  const pLopez = patternMod.getEntityPatternSummary('chofer', '4003', patterns410);
  const pRuiz = patternMod.getEntityPatternSummary('chofer', '4004', patterns410);
  const pFernandez = patternMod.getEntityPatternSummary('chofer', '4007', patterns410);
  const pSilva = patternMod.getEntityPatternSummary('chofer', '4010', patterns410);
  const car2976 = patternMod.getEntityPatternSummary('coche', '2976', patterns410);
  const car2999 = patternMod.getEntityPatternSummary('coche', '2999', patterns410);

  const outageCell = pPerez.calendar14d.find((c) => c.dayKey === '2026-11-21');
  assert.strictEqual(outageCell?.status, 'nodata', 'Days with zero fleet telemetry must be marked nodata (never false franco)');

  // 6b) Fixed Shift Detection (Mañana vs Tarde)
  assert.strictEqual(pPerez.shiftProfile.dominantShift, 'manana');
  assert.strictEqual(pPerez.shiftProfile.shiftConsistencyPct, 100);
  assert.strictEqual(pGomez.shiftProfile.dominantShift, 'tarde');
  assert.strictEqual(pGomez.shiftProfile.shiftConsistencyPct, 100);

  // 6c) Service Pattern Detection (fixed vs rotating)
  assert.strictEqual(pLopez.servicePattern.kind, 'fijo', 'LOPEZ DIEGO on Srv 2 every day must be detected as fixed service');
  assert.strictEqual(pLopez.servicePattern.fixedServiceNum, 2);
  assert.ok(pPerez.servicePattern.kind === 'ciclico' || pPerez.servicePattern.kind === 'rotativo', 'PEREZ JUAN rotating Srv 1->2->3->4 must be detected as cyclic/rotating');

  // 6d) Chofer Comodín & Coche Comodín vs Pareja Titular Fija
  assert.strictEqual(pSilva.isComodin, true, 'SILVA MARIO hopping 4 lines must be recognized as Chofer Comodín');
  assert.ok(pSilva.comodinScore >= 60, `SILVA MARIO comodinScore must be >=60 (got ${pSilva.comodinScore})`);
  assert.strictEqual(pPerez.isComodin, false, 'PEREZ JUAN fixed on 106B must NOT be marked Comodín');
  assert.strictEqual(car2976.fixedPair.hasFixedPair, true, 'Car #2976 with PEREZ (M) + GOMEZ (T) must be detected as Pareja Titular Fija');
  assert.strictEqual(car2976.isComodin, false, 'Car #2976 fixed pair must NOT be marked Coche Comodín');
  assert.strictEqual(car2999.isComodin, true, 'Car #2999 hopping 4 lines with 6 drivers must be recognized as Coche Comodín');
  assert.strictEqual(car2999.fixedPair.hasFixedPair, false);

  // 6e) Franco Prediction Intelligence
  assert.strictEqual(pPerez.francoToday.probabilityPct, 0, 'Driver who worked today must have 0% franco probability today');
  assert.ok(pFernandez.francoToday.probabilityPct >= 75, `Morning driver absent at 13:42 must have >=75% franco today (got ${pFernandez.francoToday.probabilityPct}%)`);
  assert.ok(pGomez.francoTomorrow.probabilityPct >= 70, `GOMEZ CARLOS (off last 2 Fridays + 6-day streak) must have >=70% franco on Friday (got ${pGomez.francoTomorrow.probabilityPct}%)`);
  assert.strictEqual(pRuiz.detectedFrancoCycleDays, 6, 'RUIZ PEDRO off at -11d and -5d must detect 6-day rotating franco cycle');
  assert.ok(pRuiz.francoTomorrow.probabilityPct >= 62, `RUIZ PEDRO due on 6-day cycle tomorrow must have >=62% franco (got ${pRuiz.francoTomorrow.probabilityPct}%)`);
  assert.ok(!pGomez.francoTomorrow.reasons.some((r) => /s$/i.test(r) && /vierness|luness|miércoless/i.test(r)), 'Spanish weekday plurals must never double-s');

  // 6f) Work Plan Prediction on REAL Corrientes 106B schedule (Resto de hoy + Mañana)
  const hor106B410 = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'horarios', '351.json'), 'utf8'));
  const brs106B410 = parseRouteBranches(JSON.parse(await fs.readFile(path.join(DATA_DIR, 'recorridos', '351.json'), 'utf8')));
  const model106B410 = buildLineScheduleModel(351, brs106B410, hor106B410, 'vacaciones');
  model106B410.codLinea = 351;
  const srv1 = model106B410.fleetSummary.services[0];
  assert.ok(srv1 && srv1.turnos.length >= 2, '106B Vacaciones Service 1 must have T1 and T2 turnos');

  // Resto de hoy: PEREZ JUAN is confirmed live on Srv 1 T1 (#2976) -> GOMEZ CARLOS (his habitual reliever, NOT on franco today!) must be predicted for T2 on #2976!
  const todayAssign410 = new Map([
    [
      srv1.turnos[0].blockId,
      { coche: '2976', choferNombre: 'PEREZ JUAN', choferLegajo: '4001', esAdaptado: true, enLineaAhora: true }
    ]
  ]);
  const planTodayRest = patternMod.predictLineWorkPlan({
    codLinea: 351,
    lineName: '106B',
    targetMode: 'today-rest',
    targetDayKey: today410,
    targetTipoDia: 'vacaciones',
    model: model106B410,
    patterns: patterns410,
    todayAssignMap: todayAssign410,
    liveUnits: liveUnits410,
    nowSec: 11.5 * 3600
  });
  const s1Today = planTodayRest.services[0];
  assert.strictEqual(s1Today.turnos[0].status, 'en_linea');
  assert.strictEqual(s1Today.turnos[0].choferNombre, 'PEREZ JUAN');
  assert.strictEqual(s1Today.turnos[1].status, 'predicho', 'Upcoming T2 relevo on Resto de hoy must be predicted');
  assert.strictEqual(s1Today.turnos[1].choferNombre, 'GOMEZ CARLOS', 'Habitual reliever GOMEZ CARLOS must be predicted to relieve PEREZ JUAN on #2976');
  assert.strictEqual(s1Today.turnos[1].coche, '2976', 'Relevo en línea must preserve car #2976 continuity');
  assert.ok(s1Today.turnos[1].probabilityPct >= 40 && s1Today.turnos[1].probabilityPct <= 94, 'Predicted probability must be calibrated');
  // SOSA MARTIN is live on 106A -> must NEVER be predicted for any 106B slot on today-rest!
  for (const srv of planTodayRest.services) {
    for (const t of srv.turnos) {
      if (t.status === 'predicho') {
        assert.notStrictEqual(t.choferNombre, 'SOSA MARTIN', 'Driver currently live on 106A must NEVER be double-booked onto 106B');
      }
    }
  }

  // Mañana (Friday 2026-12-04): Full conflict-free work plan + fixed-shift enforcement + titular-on-franco alert!
  const planTomorrow = patternMod.predictLineWorkPlan({
    codLinea: 351,
    lineName: '106B',
    targetMode: 'tomorrow',
    targetDayKey: '2026-12-04',
    targetTipoDia: 'vacaciones',
    model: model106B410,
    patterns: patterns410,
    liveUnits: [],
    nowSec: 11.5 * 3600
  });
  assert.ok(planTomorrow.kpi.predictedStarts >= 2, 'Tomorrow plan must predict T1 starting drivers');
  assert.ok(planTomorrow.kpi.predictedRelevos >= 1, 'Tomorrow plan must predict T2 relieving drivers');
  assert.ok(planTomorrow.expectedFrancos.some((f) => f.choferNombre === 'GOMEZ CARLOS'), 'GOMEZ CARLOS must appear in 106B expectedFrancos on Friday');

  const seenTomorrowDrivers = new Set();
  const seenTomorrowStartCars = new Set();
  let sawTitularFrancoAlert = false;
  for (const srv of planTomorrow.services) {
    for (let ti = 0; ti < srv.turnos.length; ti++) {
      const t = srv.turnos[ti];
      if (t.status !== 'predicho') continue;
      assert.ok(!seenTomorrowDrivers.has(t.driverKey), `Tomorrow plan must NOT double-book driver ${t.choferNombre}`);
      seenTomorrowDrivers.add(t.driverKey);
      if (ti === 0 && t.coche) {
        assert.ok(!seenTomorrowStartCars.has(t.coche), `Tomorrow plan must NOT double-book starting car #${t.coche}`);
        seenTomorrowStartCars.add(t.coche);
      }
      // Fixed-shift guard: Mañana-only driver must never be put on Tarde, Tarde-only must never be put on Mañana!
      const dp = patterns410.driversByKey.get(t.driverKey);
      if (dp && dp.shiftProfile.shiftConsistencyPct >= 80) {
        if (t.shift === 'manana') assert.notStrictEqual(dp.shiftProfile.dominantShift, 'tarde', `Fixed Tarde driver ${t.choferNombre} must not be assigned to Mañana start`);
        if (t.shift === 'tarde') assert.notStrictEqual(dp.shiftProfile.dominantShift, 'manana', `Fixed Mañana driver ${t.choferNombre} must not be assigned to Tarde relevo`);
      }
      if (t.titularFrancoAlert) sawTitularFrancoAlert = true;
    }
  }
  assert.ok(sawTitularFrancoAlert, 'Tomorrow plan must emit titularFrancoAlert when habitual T2 reliever (GOMEZ/RUIZ) has high franco probability');

  // ── 7) v4.1.1 Critical Predictor & Ficha 14d Bugfix Regression Suite ──
  // 7a) Bayesian multiplicative franco-cover: when habitual T2 reliever (GOMEZ CARLOS, >=70% franco) triggers
  //     titularFrancoAlert AND available Tarde covers (SILVA MARIO / SOSA MARTIN) exist, the franco titular MUST
  //     NOT win #1 under his own franco alert!
  let checkedFrancoCover = false;
  for (const srv of planTomorrow.services) {
    for (const t of srv.turnos) {
      if (t.status === 'predicho' && t.titularFrancoAlert?.choferNombre === 'GOMEZ CARLOS') {
        checkedFrancoCover = true;
        assert.notStrictEqual(
          t.choferNombre,
          'GOMEZ CARLOS',
          `v4.1.1 Bayesian franco-cover: GOMEZ CARLOS (${t.titularFrancoAlert.francoPct}% franco) must yield to available cover/comodín instead of winning #1 under his own franco alert`
        );
      }
    }
  }
  assert.ok(checkedFrancoCover, 'v4.1.1: must verify Bayesian franco-cover replacement for GOMEZ CARLOS on Friday');

  // 7b) Cloudflare Worker SQL & RAM day-change / driver-swap resets (prevents yesterday's Srv 1 leaking onto today!)
  const workerSrc411 = await fs.readFile(path.join(ROOT, 'cloudflare-worker', 'worker.js'), 'utf8');
  assert.ok(
    workerSrc411.includes('excluded.last_day_key != fleet_drivers.last_day_key') &&
      workerSrc411.includes('excluded.last_coche != fleet_drivers.last_coche') &&
      workerSrc411.includes('const canCarryService = sameDay && !driverChanged;') &&
      workerSrc411.includes('const drvCanCarrySrv = Boolean('),
    'v4.1.1: worker.js must reset service/turno/tripKey on day change or car/driver swap in fleet_drivers SQL, _touchLiveRam, and fallback roster'
  );
  // Test _touchLiveRam day-change & driver-change reset directly
  do410._touchLiveRam(351, '2976', { choferLegajo: '10304', choferNombre: 'DABRIO JUAN', serviceNumber: 1, turnoIndex: 1, tripKey: 'B@05:00' }, '2026-12-02', Date.UTC(2026, 11, 2, 10, 0, 0));
  const nextDayRam = do410._touchLiveRam(351, '2976', { choferLegajo: '10304', choferNombre: 'DABRIO JUAN' }, '2026-12-03', Date.UTC(2026, 11, 3, 10, 28, 0));
  assert.strictEqual(nextDayRam.serviceNum, 0, 'v4.1.1: _touchLiveRam must NOT carry yesterday serviceNum=1 onto new day');
  assert.strictEqual(nextDayRam.tripKey, '', 'v4.1.1: _touchLiveRam must NOT carry yesterday tripKey onto new day');
  do410._touchLiveRam(351, '2976', { choferLegajo: '10304', choferNombre: 'DABRIO JUAN', serviceNumber: 2, turnoIndex: 1, tripKey: 'B@05:15' }, '2026-12-03', Date.UTC(2026, 11, 3, 10, 30, 0));
  const relevoRam = do410._touchLiveRam(351, '2976', { choferLegajo: '99999', choferNombre: 'RELEVO TARDE' }, '2026-12-03', Date.UTC(2026, 11, 3, 16, 0, 0));
  assert.strictEqual(relevoRam.serviceNum, 0, 'v4.1.1: _touchLiveRam must clear serviceNum on same-day driver handover (relevo)');

  // 7c) api.js mergeFlotaLineData must NEVER copy yesterday's lastServiceNum/lastTurnoStart/lastTripKey onto today!
  const mergedDayGuard = apiMod410.mergeFlotaLineData(
    {
      dayKey: '2026-12-03',
      selectedDayKey: '2026-12-03',
      coches: [
        { coche: '2976', lastDayKey: '2026-12-03', lastSeenAt: Date.UTC(2026, 11, 3, 10, 28, 0), vistoHoy: true, enLineaAhora: true, lastChoferNombre: 'DABRIO JUAN', lastChoferLegajo: '10304', lastServiceNum: 0, lastTurnoIdx: 0, lastTripKey: '' }
      ],
      choferes: [
        { driverKey: 'leg:10304', choferNombre: 'DABRIO JUAN', choferLegajo: '10304', lastCoche: '2976', lastDayKey: '2026-12-03', lastSeenAt: Date.UTC(2026, 11, 3, 10, 28, 0), vistoHoy: true, enLineaAhora: true, lastServiceNum: 0, lastTurnoIdx: 0, lastTurnoStart: '', lastTurnoEnd: '', lastTripKey: '' }
      ],
      dayObs: [],
      todayTrips: []
    },
    {
      dayKey: '2026-12-02',
      selectedDayKey: '2026-12-02',
      coches: [
        { coche: '2976', lastDayKey: '2026-12-02', lastSeenAt: Date.UTC(2026, 11, 2, 14, 0, 0), vistoHoy: false, lastChoferNombre: 'DABRIO JUAN', lastChoferLegajo: '10304', lastServiceNum: 1, lastTurnoIdx: 1, lastTurnoStart: '05:00', lastTurnoEnd: '12:30', lastTripKey: 'B@05:00' }
      ],
      choferes: [
        { driverKey: 'leg:10304', choferNombre: 'DABRIO JUAN', choferLegajo: '10304', lastCoche: '2976', lastDayKey: '2026-12-02', lastSeenAt: Date.UTC(2026, 11, 2, 14, 0, 0), vistoHoy: false, lastServiceNum: 1, lastTurnoIdx: 1, lastTurnoStart: '05:00', lastTurnoEnd: '12:30', lastTripKey: 'B@05:00' }
      ],
      dayObs: [],
      todayTrips: []
    }
  );
  assert.strictEqual(mergedDayGuard.coches[0].lastServiceNum, 0, 'v4.1.1: mergeFlotaLineData must NOT leak yesterday coche lastServiceNum onto today');
  assert.strictEqual(mergedDayGuard.choferes[0].lastServiceNum, 0, 'v4.1.1: mergeFlotaLineData must NOT leak yesterday chofer lastServiceNum onto today');
  assert.strictEqual(mergedDayGuard.choferes[0].lastTurnoStart, '', 'v4.1.1: mergeFlotaLineData must NOT leak yesterday lastTurnoStart onto today');
  assert.strictEqual(mergedDayGuard.choferes[0].lastTripKey, '', 'v4.1.1: mergeFlotaLineData must NOT leak yesterday lastTripKey onto today');

  // 7d) Exact DABRIO JUAN screenshot scenario:
  //     - Stale fleet_drivers says Srv 1 · T1 (05:00–12:30) on 2026-12-03 with GPS "03/12/2026 7:28:44"
  //     - Stray parked car #9999 in coches has lastDayKey "2026-11-28" (S 28 false orange franco bug!)
  //     - Authoritative live resolver says Srv 2 · T1 (05:15–12:45) (confidence 4) on 2026-12-03, Srv 1 on 2026-12-02
  const dabrioBundle = {
    dayKey: '2026-12-03',
    lines: {
      '351': {
        codigoLinea: 351,
        descripcionLinea: '106B',
        coches: [
          { coche: '2976', lastDayKey: '2026-12-03', lastSeenAt: Date.UTC(2026, 11, 3, 10, 28, 44), lastChoferNombre: 'DABRIO JUAN', lastChoferLegajo: '10304', lastServiceNum: 1, lastTurnoIdx: 1, lastTurnoStart: '05:00', lastTurnoEnd: '12:30', lastGps: '03/12/2026 7:28:44', lastLat: -27.479, lastLng: -58.812, enLineaAhora: true },
          // Stray parked car from 2026-11-28 (S 28) — MUST NOT create a false orange franco!
          { coche: '9999', lastDayKey: '2026-11-28', lastSeenAt: Date.UTC(2026, 10, 28, 15, 0, 0), lastChoferNombre: 'OTRO CHOFER', lastChoferLegajo: '9001', lastGps: '28/11/2026 12:00:00' }
        ],
        choferes: [
          { driverKey: 'leg:10304', choferNombre: 'DABRIO JUAN', choferLegajo: '10304', lastCoche: '2976', lastDayKey: '2026-12-03', lastSeenAt: Date.UTC(2026, 11, 3, 10, 28, 44), lastServiceNum: 1, lastTurnoIdx: 1, lastTurnoStart: '05:00', lastTurnoEnd: '12:30', lastGps: '03/12/2026 7:28:44', lastLat: -27.479, lastLng: -58.812, enLineaAhora: true }
        ],
        dayObsByDay: {
          '2026-12-03': [
            { dayKey: '2026-12-03', coche: '2976', driverKey: 'leg:10304', choferNombre: 'DABRIO JUAN', choferLegajo: '10304', lastServiceNum: 0, lastGps: '03/12/2026 7:28:44', lastLat: -27.479, lastLng: -58.812, firstSeenAt: Date.UTC(2026, 11, 3, 8, 15, 0), lastSeenAt: Date.UTC(2026, 11, 3, 10, 28, 44) },
            { dayKey: '2026-12-03', coche: '2977', driverKey: 'leg:10305', choferNombre: 'PEREZ LUIS', choferLegajo: '10305', lastServiceNum: 1, lastGps: '03/12/2026 7:28:00', firstSeenAt: Date.UTC(2026, 11, 3, 8, 0, 0), lastSeenAt: Date.UTC(2026, 11, 3, 10, 28, 0) }
          ],
          '2026-12-02': [
            { dayKey: '2026-12-02', coche: '2976', driverKey: 'leg:10304', choferNombre: 'DABRIO JUAN', choferLegajo: '10304', lastServiceNum: 1, lastTurnoIdx: 1, lastGps: '02/12/2026 12:25:00', firstSeenAt: Date.UTC(2026, 11, 2, 8, 0, 0), lastSeenAt: Date.UTC(2026, 11, 2, 15, 25, 0) },
            { dayKey: '2026-12-02', coche: '2977', driverKey: 'leg:10305', choferNombre: 'PEREZ LUIS', choferLegajo: '10305', lastServiceNum: 2, lastTurnoIdx: 1, lastGps: '02/12/2026 12:30:00', firstSeenAt: Date.UTC(2026, 11, 2, 8, 15, 0), lastSeenAt: Date.UTC(2026, 11, 2, 15, 30, 0) }
          ]
        },
        dayTripsByDay: {}
      }
    }
  };
  const dabrioLive = [
    { codigoLinea: 351, descripcionLinea: '106B', identificadorCoche: '2976', coche: '2976', choferNombre: 'DABRIO JUAN', choferLegajo: '10304', bandera: 'BARRIO NUEVO - PUERTO', ultimaGps: '03/12/2026 7:28:44', lat: -27.479, lng: -58.812, desvioRaw: '-02:10', desvioSec: -130, lastSeenAt: Date.UTC(2026, 11, 3, 10, 28, 44) }
  ];
  const dabrioResolver = (cod, dk, obs) => {
    if (cod === 351 && dk === '2026-12-03' && String(obs.coche) === '2976') {
      return { serviceNumber: 2, turnoIndex: 1, startHHMM: '05:15', endHHMM: '12:45', confidence: 4 };
    }
    if (cod === 351 && dk === '2026-12-02' && String(obs.coche) === '2976') {
      return { serviceNumber: 1, turnoIndex: 1, startHHMM: '05:00', endHHMM: '12:30', confidence: 2 };
    }
    return null;
  };
  const dabrioProf = buildEntitySevenDayProfile('chofer', '10304', dabrioBundle, dabrioLive, null, {
    resolveUnitServiceForDay: dabrioResolver,
    todayKey: '2026-12-03'
  });
  const dabrioTodayEntry = dabrioProf.days.find((d) => d.dayKey === '2026-12-03');
  assert.strictEqual(dabrioTodayEntry?.entries?.length, 1, 'v4.1.1: Dabrio today entries must merge cleanly without duplicate stale Srv 1 row');
  assert.strictEqual(dabrioTodayEntry?.entries?.[0]?.serviceNumber, 2, 'v4.1.1: Dabrio live Ficha 14d MUST show Srv 2 (NEVER stale yesterday Srv 1!)');
  assert.strictEqual(dabrioTodayEntry?.entries?.[0]?.turnoStart, '05:15');
  assert.strictEqual(dabrioTodayEntry?.entries?.[0]?.turnoEnd, '12:45');
  assert.strictEqual(dabrioProf.liveNow?._resolvedServiceMeta?.serviceNumber, 2, 'v4.1.1: Live banner metadata must resolve Srv 2');
  assert.strictEqual(dabrioProf.lastPosition?.serviceNumber, 2, 'v4.1.1: lastPosition must reflect Srv 2');

  const dabrioPatterns = patternMod.analyzeFleetPatterns({
    bundleData: dabrioBundle,
    liveUnits: dabrioLive,
    lineas: [{ codigo: 351, descripcion: '106B' }],
    todayKey: '2026-12-03',
    nowSec: 7.5 * 3600,
    resolveUnitServiceForDay: dabrioResolver
  });
  const pDabrio = patternMod.getEntityPatternSummary('chofer', '10304', dabrioPatterns);
  assert.strictEqual(pDabrio.todayServiceNum, 2, 'v4.1.1: Pattern engine must resolve Dabrio todayServiceNum=2 (NEVER stale 1!)');
  assert.notStrictEqual(pDabrio.servicePattern.kind, 'fijo', 'v4.1.1: Dabrio doing Srv 1 -> Srv 2 must NEVER be labeled Servicio fijo');
  const s28Cell = pDabrio.calendar14d.find((c) => c.dayKey === '2026-11-28');
  assert.strictEqual(s28Cell?.status, 'nodata', 'v4.1.1: Stray parked car #9999 on 2026-11-28 must NOT create a false orange franco (must remain nodata)');

  // 7e) 2/2 days on the same service must stay "en aprendizaje" (require >=4 days & >=78% for Servicio fijo!)
  const twoDayFixedBundle = {
    dayKey: '2026-12-03',
    lines: {
      '351': {
        codigoLinea: 351,
        descripcionLinea: '106B',
        coches: [],
        choferes: [],
        dayObsByDay: {
          '2026-12-02': [
            { dayKey: '2026-12-02', coche: '2976', driverKey: 'leg:5001', choferNombre: 'TEST ROTATIVO', choferLegajo: '5001', lastServiceNum: 1, lastTurnoIdx: 1, firstSeenAt: Date.UTC(2026, 11, 2, 8, 0, 0), lastSeenAt: Date.UTC(2026, 11, 2, 15, 0, 0) },
            { dayKey: '2026-12-02', coche: '2977', driverKey: 'leg:5002', choferNombre: 'TEST OTRO', choferLegajo: '5002', lastServiceNum: 2, lastTurnoIdx: 1, firstSeenAt: Date.UTC(2026, 11, 2, 8, 0, 0), lastSeenAt: Date.UTC(2026, 11, 2, 15, 0, 0) }
          ],
          '2026-12-03': [
            { dayKey: '2026-12-03', coche: '2976', driverKey: 'leg:5001', choferNombre: 'TEST ROTATIVO', choferLegajo: '5001', lastServiceNum: 1, lastTurnoIdx: 1, firstSeenAt: Date.UTC(2026, 11, 3, 8, 0, 0), lastSeenAt: Date.UTC(2026, 11, 3, 11, 0, 0) },
            { dayKey: '2026-12-03', coche: '2977', driverKey: 'leg:5002', choferNombre: 'TEST OTRO', choferLegajo: '5002', lastServiceNum: 2, lastTurnoIdx: 1, firstSeenAt: Date.UTC(2026, 11, 3, 8, 0, 0), lastSeenAt: Date.UTC(2026, 11, 3, 11, 0, 0) }
          ]
        },
        dayTripsByDay: {}
      }
    }
  };
  const twoDayPat = patternMod.analyzeFleetPatterns({ bundleData: twoDayFixedBundle, todayKey: '2026-12-03', nowSec: 9 * 3600 });
  const pTwoDay = patternMod.getEntityPatternSummary('chofer', '5001', twoDayPat);
  assert.strictEqual(pTwoDay.servicePattern.kind, 'insuficiente', 'v4.1.1: 2/2 days on Srv 1 must stay insuficiente (en aprendizaje), NOT Servicio fijo');
  assert.ok(pTwoDay.servicePattern.label.includes('en aprendizaje'), 'v4.1.1: 2/2 days label must indicate en aprendizaje');

  // 7f) Single-digit morning GPS clock parsing (e.g. "03/12/2026 7:28:44" -> "07:28", NEVER "28:44"!)
  const uiExtrasSrc411 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'ui-extras.js'), 'utf8');
  assert.ok(
    uiExtrasSrc411.includes('function extractGpsHHMM') && !uiExtrasSrc411.includes('match(/(\\d{2}:\\d{2})/)'),
    'v4.1.1: ui-extras.js must use anchored extractGpsHHMM (never unanchored /(\\d{2}:\\d{2})/ that parses 7:28:44 as 28:44)'
  );
  const testGpsMatch = '03/12/2026 7:28:44'.match(/(?:^|\s|T)(\d{1,2}):(\d{2})(?::\d{2})?(?=$|\s|\.|Z|[+-])/);
  assert.strictEqual(`${testGpsMatch?.[1]?.padStart(2, '0')}:${testGpsMatch?.[2]}`, '07:28', 'v4.1.1: single-digit morning GPS stamp must format as 07:28');
  const appSrc411 = await fs.readFile(path.join(ROOT, 'docs', 'js', 'app.js'), 'utf8');
  assert.ok(
    appSrc411.includes('function buildPatternServiceResolver') &&
      appSrc411.includes('ensureScheduleAssetsLoaded: (codes) => ensureScheduleAssetsLoaded(codes)'),
    'v4.1.1: app.js must wire buildPatternServiceResolver and ensureScheduleAssetsLoaded into both uiExtras and proModules'
  );

  console.log('  ✓ Verified v4.1.1 Direct (Dabrio Srv 2 live resolution, worker/api day-change service resets, anchored 07:28 GPS clock, nodata S 28 calendar guard, >=4d fixed-service threshold, Bayesian franco-cover relevo prediction)');
}





