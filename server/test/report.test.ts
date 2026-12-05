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
    runs.push(run(d, '25001', { network: '40', line: 'C3', delays: [0, 0, 0] }));
  });
  // Huelga: no cuenta.
  runs.push(run('2026-11-17', '19801', { delays: [3600, 3600, 3600] }));
  // 19807: con un solo fallo no entra en "los que más fallan" (y con 1 día, en ninguna lista).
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
    expect([...raw.networks.keys()].sort()).toEqual(['10', '40']);
  });

  it('ordena las líneas de peor a mejor por trenes puntuales al llegar', () => {
    const lines = raw.networks.get('10')!.lines;
    expect(lines.map((l) => l.line)).toEqual(['C1', 'C5']);
    const c1 = lines[0];
    // 17 viajes (con el cancelado del 19807); de los 16 medidos, puntuales el 19801 siempre
    // (último dato 30 s) y el 19799 solo el primer día.
    expect(c1.runs).toBe(17);
    expect(c1.punctualShare).toBeCloseTo(9 / 16);
    expect(c1.failShare).toBeCloseTo(1 / 17);
    const c5 = lines[1];
    expect(c5.failShare).toBeCloseTo(4 / 16);
    expect(c5.punctualShare).toBe(1);
    // Por hora de salida, solo con bastantes viajes medidos.
    expect(c5.hours.map((h) => h.hour)).toEqual([18]); // a las 8 solo 4 viajes medidos
    expect(c1.hours).toEqual([{ hour: 8, runs: 16, medianDelaySec: 45, punctualShare: 9 / 16 }]);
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
      for (let k = 0; k < 4; k++) {
        runs.push(run(d, `1990${k}`, { line: k % 2 ? 'C3' : 'C4', delays: [0, 120, 150] }));
      }
    });
    await insertRuns(db2 as unknown as Db, runs);
    const r = await loadReport(db2 as unknown as Db, '20261130', 1);
    expect(r.networks.get('10')!.segments).toEqual([
      { a: 'S1', b: 'S2', lines: ['C3', 'C4'], runs: 32, avgGainSec: 120 },
      { a: 'S2', b: 'S3', lines: ['C3', 'C4'], runs: 32, avgGainSec: 30 },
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
      { id: '40', name: 'Valencia' },
    ]);
    expect(rep.lines[0].line.color).toBe('75B6E0');
    expect(rep.lines[1].line).toMatchObject({ name: 'C5', color: '7A7A7A' }); // sin color en el GTFS
    expect(rep.slowest[0]).toMatchObject({ trainNumber: '19799', from: 'Atocha', to: 'Príncipe Pío', punctualDays: 1, ran: 8 });
    expect(buildReport(raw, '99', data)).toBeNull();
  });
});
