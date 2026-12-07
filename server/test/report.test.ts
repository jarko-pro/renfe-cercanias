import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TrainRun } from '../src/history/collector.js';
import { insertRuns, migrate, type Db } from '../src/history/db.js';
import { buildReport, loadReport, type RawReport } from '../src/history/report.js';
import type { GtfsData } from '../src/gtfs/types.js';

const run = (date: string, train: string, over: Partial<TrainRun> = {}): TrainRun => ({
  service_date: date,
  network: '10',
  train,
  line: 'C1',
  trip_id: `1004J${train}C1-${date}`,
  dep_time: 8 * 3600 + 15 * 60,
  status: 'ok',
  stops: ['S1', 'S2', 'S3'],
  delays: [0, 60, 120],
  ...over,
});

// Laborables limpios (el 17 es día de huelga y no cuenta).
const DAYS = ['2026-11-16', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26'];

let pg: PGlite;
let raw: RawReport;
beforeAll(async () => {
  pg = new PGlite();
  const db = pg as unknown as Db;
  await migrate(db);
  const runs: TrainRun[] = [];
  DAYS.forEach((d, i) => {
    // 19799 (C1): llega con 6 min casi siempre; entre S2 y S3 gana 5 min.
    runs.push(run(d, '19799', { delays: [0, 60, i === 0 ? 60 : 360] }));
    // 19801 (C1): puntual, el último dato es de S2 (S3 sin dato).
    runs.push(run(d, '19801', { delays: [0, 30, null] }));
    // 19803 (C5): 3 días cancelado y 1 sin datos.
    runs.push(
      run(d, '19803', {
        line: 'C5',
        status: i < 3 ? 'cancelled' : i === 3 ? 'no_data' : 'ok',
        delays: i < 4 ? [null, null, null] : [0, 0, 0],
      }),
    );
    // 19805 (C5): más tarde, a las 18 h, 1 min.
    runs.push(run(d, '19805', { line: 'C5', dep_time: 18 * 3600, stops: ['S4', 'S5'], delays: [0, 60] }));
    // Otro núcleo.
    runs.push(run(d, '25001', { network: '40', line: 'C3', delays: [0, 0, -60] })); // llega 1 min antes
    // 25009 (C5 de Valencia): todo a 0 siempre: Renfe no publica su retraso real, no sale.
    runs.push(run(d, '25009', { network: '40', line: 'C5', delays: [0, 0, 0] }));
    // Murcia/Alicante: datos de relleno y valores imposibles.
    const c2 = { network: '41', line: 'C2' };
    // 84900: siempre +40 min, en una sola parada o en todas: relleno, no cuenta como medido.
    runs.push(run(d, '84900', { ...c2, delays: i % 2 ? [null, 2460, null] : [2400, 2400, 2400] }));
    // 84901: 1-2 min y en la última parada +42: vale el dato anterior (2 min).
    runs.push(run(d, '84901', { ...c2, delays: [60, 120, 2520] }));
    // 84902: un valor imposible (Renfe se equivoca de día) no cuenta.
    runs.push(run(d, '84902', { ...c2, delays: [-90000, 60, 90] }));
  });
  // Huelga: no cuenta.
  runs.push(run('2026-11-17', '19801', { delays: [3600, 3600, 3600] }));
  // 19809: nunca dio señal ningún día (Renfe no publica datos de él): no cuenta en nada.
  DAYS.forEach((d) => runs.push(run(d, '19809', { status: 'no_data', delays: [null, null, null] })));
  // 25003: suprimido (cancelado todos los días): no es un tren que "falle", no sale en la lista.
  DAYS.forEach((d) => runs.push(run(d, '25003', { network: '40', line: 'C3', status: 'cancelled', delays: [null, null, null] })));
  // 19807: un día y cancelado: ni circuló ni es un fallo habitual, no sale en ninguna lista.
  runs.push(run('2026-11-16', '19807', { status: 'cancelled', delays: [null, null, null] }));
  await insertRuns(db, runs);
  raw = await loadReport(db, '20261130', 1);
});
afterAll(() => pg.close());

describe('loadReport', () => {
  it('cuenta los días limpios y su rango', () => {
    expect(raw.days).toBe(8);
    expect(raw.from).toBe('2026-11-16');
    expect(raw.to).toBe('2026-11-26');
    expect([...raw.networks.keys()].sort()).toEqual(['10', '40', '41']);
  });

  it('no enseña las líneas con el retraso siempre a 0 (sin datos reales)', () => {
    expect(raw.networks.get('40')!.lines.map((l) => l.line)).toEqual(['C3']);
  });

  it('no cuenta los datos de relleno ni los imposibles', () => {
    const n = raw.networks.get('41')!;
    // 24 viajes, 16 medidos (sin el 84900): 2 min y 1,5 min, todos puntuales.
    expect(n.lines).toMatchObject([{ line: 'C2', runs: 24, punctualShare: 1, medianDelaySec: 105 }]);
    expect(n.slowest.map((t) => [t.train, t.medianDelaySec, t.measured])).toEqual([
      ['84901', 120, 8],
      ['84902', 90, 8],
    ]);
  });

  it('ordena las líneas de peor a mejor por trenes puntuales al llegar', () => {
    const lines = raw.networks.get('10')!.lines;
    expect(lines.map((l) => l.line)).toEqual(['C1', 'C5']);
    const c1 = lines[0];
    // 16 viajes (el 19807 no circuló ningún día: no cuenta); puntuales el 19801 siempre
    // (último dato 30 s) y el 19799 solo el primer día.
    expect(c1.runs).toBe(16);
    expect(c1.punctualShare).toBeCloseTo(9 / 16);
    expect(c1.failShare).toBe(0);
    const c5 = lines[1];
    expect(c5.failShare).toBeCloseTo(4 / 16);
    expect(c5.punctualShare).toBe(1);
    // Por hora de salida, solo con bastantes viajes medidos.
    expect(c5.hours.map((h) => h.hour)).toEqual([18]); // a las 8 solo 4 viajes medidos
    expect(c1.hours).toMatchObject([{ hour: 8, runs: 16, punctual: 9, medianDelaySec: 45, punctualShare: 9 / 16 }]);
    expect(c1.hours[0].p90DelaySec).toBeGreaterThanOrEqual(45);
    expect(c1).toMatchObject({ measured: 16, punctual: 9 });
    expect(c1.p90DelaySec).toBeGreaterThanOrEqual(c1.medianDelaySec);
    // Últimos viajes, del más antiguo al más reciente.
    expect(c1.recent.length).toBe(16);
    expect(c1.recent.at(-1)).toMatchObject({ date: '2026-11-26', status: 'ok' });
    expect(c1.recent[0].date).toBe('2026-11-16');
    expect(c5.recent.filter((v) => v.status !== "ok").length).toBe(4);
  });

  it('da los trenes que más tardan, con su recorrido', () => {
    const slowest = raw.networks.get('10')!.slowest;
    expect(slowest[0]).toMatchObject({
      train: '19799',
      medianDelaySec: 360,
      measured: 8,
      punctual: 1,
      firstStop: 'S1',
      lastStop: 'S3',
      depTime: 8 * 3600 + 15 * 60,
    });
    expect(slowest.map((t) => t.train)).not.toContain('19803'); // retraso 0
  });

  it('da los trenes que más fallan, sin los de un fallo suelto', () => {
    const failing = raw.networks.get('10')!.failing;
    expect(failing.map((t) => t.train)).toEqual(['19803']);
    expect(failing[0]).toMatchObject({ days: 8, cancelled: 3, noData: 1 });
  });

  it('no cuenta los trenes suprimidos (cancelados todos los días) en nada', () => {
    const valencia = raw.networks.get('40')!;
    expect(valencia.failing).toEqual([]);
    expect(valencia.lines[0]).toMatchObject({ line: 'C3', runs: 8, failShare: 0 });
  });

  it('da los tramos donde se acumula el retraso (con bastantes pasos)', () => {
    // Solo 8 pasos por tramo: por debajo del mínimo.
    expect(raw.networks.get('10')!.segments).toEqual([]);
  });
});

describe('loadReport: tramos', () => {
  it('suma todos los trenes que pasan por el tramo, de cualquier línea', async () => {
    const db2 = new PGlite();
    await migrate(db2 as unknown as Db);
    const runs: TrainRun[] = [];
    DAYS.forEach((d) => {
      for (let k = 0; k < 13; k++) {
        runs.push(run(d, `199${String(k).padStart(2, '0')}`, { line: k % 2 ? 'C3' : 'C4', delays: [0, 120, 150] }));
      }
      // Un salto de 25 min en un tramo es una incidencia: no cuenta para la media de ese tramo.
      runs.push(run(d, '19950', { line: 'C4', delays: [0, 1500, 1530] }));
    });
    await insertRuns(db2 as unknown as Db, runs);
    const r = await loadReport(db2 as unknown as Db, '20261130', 1);
    expect(r.networks.get('10')!.segments).toEqual([
      { a: 'S1', b: 'S2', lines: ['C3', 'C4'], runs: 104, avgGainSec: 120 },
      { a: 'S2', b: 'S3', lines: ['C3', 'C4'], runs: 112, avgGainSec: 30 },
    ]);
    await db2.close();
  });
});

describe('buildReport', () => {
  it('pone nombres de estación y colores de línea', () => {
    const data = {
      lines: new Map([
        ['10T0001C1', { name: 'C1', color: '75B6E0', textColor: 'FFFFFF' }],
        ['40T0001C1', { name: 'C1', color: 'FF0000', textColor: 'FFFFFF' }],
      ]),
      stops: new Map([
        ['S1', { name: 'Atocha' }],
        ['S3', { name: 'Príncipe Pío' }],
      ]),
    } as unknown as GtfsData;
    const rep = buildReport(raw, '10', data)!;
    expect(rep.networkName).toBe('Madrid');
    expect(rep.networks).toEqual([
      { id: '10', name: 'Madrid' },
      { id: '41', name: 'Murcia/Alicante' },
      { id: '40', name: 'Valencia' },
    ]);
    expect(rep.lines[0].line.color).toBe('75B6E0');
    expect(rep.lines[1].line).toMatchObject({ name: 'C5', color: '7A7A7A' }); // sin color en el GTFS
    expect(rep.slowest[0]).toMatchObject({ trainNumber: '19799', from: 'Atocha', to: 'Príncipe Pío', punctualDays: 1, ran: 8 });
    expect(rep.slowest[0].network).toBeUndefined();
    expect(buildReport(raw, '99', data)).toBeNull();
  });

  it('junta todos los núcleos, con el nombre de cada uno', () => {
    const data = { lines: new Map(), stops: new Map() } as unknown as GtfsData;
    const rep = buildReport(raw, 'todos', data)!;
    expect(rep.network).toBe('todos');
    expect(rep.networkName).toBe('Todos los núcleos');
    // Las líneas con pocos viajes (aquí todas) no entran en el ranking de todos.
    expect(rep.lines).toEqual([]);
    expect(rep.slowest.map((t) => [t.trainNumber, t.network])).toEqual([
      ['19799', 'Madrid'],
      ['84901', 'Murcia/Alicante'],
      ['84902', 'Murcia/Alicante'],
      ['19805', 'Madrid'],
      ['19801', 'Madrid'],
    ]);
    expect(rep.failing.map((t) => [t.trainNumber, t.network])).toEqual([['19803', 'Madrid']]);
  });
});
