import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';
import { buildGtfsData } from '../src/gtfs/build.js';
import type { GtfsData, GtfsSource } from '../src/gtfs/types.js';
import { createCollector, type TrainRun } from '../src/history/collector.js';
import { insertRuns, loadRecentRuns, migrate, type Db } from '../src/history/db.js';
import type { TripRealtime } from '../src/realtime/poller.js';
import type { VehicleState } from '../src/realtime/vehicles.js';
import { serviceDayBase } from '../src/time.js';

const TODAY = '20261104';

const FILES: Record<string, string> = {
  'calendar.txt': `service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date
1004J,0,0,1,0,0,0,0,20261104,20261104`,
  'routes.txt': `route_id,route_short_name,route_long_name,route_type,route_color,route_text_color
10T0001C1,C1,Principe Pio-Aeropuerto,2,75B6E0,FFFFFF`,
  'trips.txt': `route_id,service_id,trip_id,trip_headsign
10T0001C1,1004J,1004J19799C1,
10T0001C1,1004J,1004J19801C1,
10T0001C1,1004J,1004J19803C1,`,
  'stops.txt': `stop_id,stop_name,stop_lat,stop_lon
S1,Origen,40.0,-3.0
S2,Atocha,40.4,-3.69
S3,Destino,40.5,-3.7`,
  'stop_times.txt': `trip_id,arrival_time,departure_time,stop_id,stop_sequence
1004J19799C1,08:00:00,08:00:00,S1,1
1004J19799C1,08:10:00,08:11:00,S2,2
1004J19799C1,08:20:00,08:20:00,S3,3
1004J19801C1,09:00:00,09:00:00,S1,1
1004J19801C1,09:20:00,09:20:00,S3,2
1004J19803C1,10:00:00,10:00:00,S1,1
1004J19803C1,10:20:00,10:20:00,S3,2`,
};

function source(files: Record<string, string>): GtfsSource {
  return {
    has: (f) => f in files,
    async *rows(f) {
      const [head, ...lines] = files[f].trim().split('\n');
      const header = head.split(',');
      for (const line of lines) {
        const cells = line.split(',');
        yield Object.fromEntries(header.map((h, i) => [h, cells[i] ?? '']));
      }
    },
  };
}

const at = (hh: number, mm: number) => serviceDayBase(TODAY) + (hh * 3600 + mm * 60) * 1000;
const rt = (stops: [string, number][], cancelled = false): TripRealtime => ({
  cancelled,
  delaySec: stops[0]?.[1],
  stops: new Map(stops.map(([id, d]) => [id, { delaySec: d, skipped: false }])),
});

let data: GtfsData;
beforeAll(async () => {
  data = await buildGtfsData(source(FILES), TODAY);
});

/** Simula lecturas del feed cada 30 s entre dos horas. */
function feed(c: ReturnType<typeof createCollector>, from: number, to: number, trips: (t: number) => Map<string, TripRealtime>) {
  for (let t = from; t <= to; t += 30_000) c.observe(data, trips(t), new Map(), TODAY, t);
}

describe('collector', () => {
  it('guarda el último retraso previsto de cada parada al pasar el tren', () => {
    const c = createCollector(at(7, 0));
    feed(c, at(7, 50), at(9, 30), (t) => {
      const m = new Map<string, TripRealtime>();
      // 19799: va a S2 con 2 min, que suben a 3 justo antes de llegar; luego a S3 con 4 min.
      if (t < at(8, 5)) m.set('1004J19799C1', rt([['S2', 120]]));
      else if (t < at(8, 14)) m.set('1004J19799C1', rt([['S2', 180]]));
      else if (t < at(8, 25)) m.set('1004J19799C1', rt([['S3', 240]]));
      // 19801: cancelado por Renfe.
      if (t > at(8, 50) && t < at(9, 10)) m.set('1004J19801C1', rt([], true));
      return m;
    });
    const runs = c.collect(data, TODAY, at(10, 0));
    const r = runs.find((x) => x.train === '19799')!;
    expect(r).toMatchObject({ service_date: '2026-11-04', network: '10', line: 'C1', status: 'ok', dep_time: 8 * 3600 });
    expect(r.stops).toEqual(['S1', 'S2', 'S3']);
    expect(r.delays).toEqual([null, 180, 240]);
    expect(runs.find((x) => x.train === '19801')!.status).toBe('cancelled');
  });

  it('no cierra un viaje hasta su hora de llegada (con retraso) más un margen', () => {
    const c = createCollector(at(7, 0));
    feed(c, at(7, 50), at(8, 20), () => new Map([['1004J19799C1', rt([['S3', 600]])]]));
    expect(c.collect(data, TODAY, at(8, 45)).map((r) => r.train)).not.toContain('19799');
    expect(c.collect(data, TODAY, at(9, 1)).map((r) => r.train)).toContain('19799');
    // Y no lo devuelve dos veces.
    expect(c.collect(data, TODAY, at(9, 30)).map((r) => r.train)).not.toContain('19799');
  });

  it('marca "sin datos" los trenes que Renfe nunca publicó, solo si los vimos enteros', () => {
    const c = createCollector(at(8, 30)); // arranca después de que saliera el 19799
    feed(c, at(8, 30), at(11, 0), () => new Map());
    const runs = c.collect(data, TODAY, at(11, 0));
    expect(runs.find((r) => r.train === '19801')).toMatchObject({ status: 'no_data', delays: [null, null] });
    expect(runs.find((r) => r.train === '19799')).toBeUndefined();
  });

  it('no marca "sin datos" si el feed estuvo caído durante el viaje', () => {
    const c = createCollector(at(7, 0));
    feed(c, at(7, 0), at(9, 5), () => new Map());
    feed(c, at(9, 30), at(11, 0), () => new Map()); // 25 min sin lecturas
    const runs = c.collect(data, TODAY, at(11, 0));
    expect(runs.find((r) => r.train === '19801')).toBeUndefined();
    expect(runs.find((r) => r.train === '19803')!.status).toBe('no_data');
  });
});

describe('collector: trenes que no salen de su origen', () => {
  const parked = (stopId: string): VehicleState => ({ lat: 40, lon: -3, stopId, status: 'stopped', timestamp: null });
  /** El 19799 debía salir a las 8:00. Lecturas cada 30 s con su retraso y su posición. */
  function run(c: ReturnType<typeof createCollector>, from: number, to: number, at8: (t: number) => [TripRealtime | null, VehicleState | null]) {
    for (let t = from; t <= to; t += 30_000) {
      const [r, v] = at8(t);
      c.observe(data, new Map(r ? [['1004J19799C1', r]] : []), new Map(v ? [['1004J19799C1', v]] : []), TODAY, t);
    }
  }
  // Parado en S1 desde las 8:00; Renfe suma un minuto por minuto hasta 41 y lo quita a las 8:41.
  const stuck = (t: number): [TripRealtime | null, VehicleState | null] =>
    t < at(8, 41) ? [rt([['S2', Math.max(0, Math.round((t - at(8, 0)) / 60_000) * 60)]]), parked('S1')] : [null, null];

  it('no da por bueno su "+41 min": se guarda como viaje sin datos', () => {
    const c = createCollector(at(7, 0));
    run(c, at(7, 50), at(10, 0), stuck);
    const r = c.collect(data, TODAY, at(10, 0)).find((x) => x.train === '19799')!;
    expect(r).toMatchObject({ status: 'no_data', delays: [null, null, null] });
    expect(c.observed(TODAY, '1004J19799C1')).toMatchObject({ status: 'no_data', delays: [null, null, null] });
  });

  it('mientras sigue en el feed se ve su retraso; cuando Renfe lo quita, ya no', () => {
    const c = createCollector(at(7, 0));
    run(c, at(7, 50), at(8, 30), stuck);
    expect(c.observed(TODAY, '1004J19799C1')!.delays[1]).toBe(1800);
    run(c, at(8, 30), at(8, 50), stuck);
    expect(c.observed(TODAY, '1004J19799C1')).toMatchObject({ status: 'running', delays: [null, null, null] });
  });

  it('si sale tarde, cuenta su retraso', () => {
    const c = createCollector(at(7, 0));
    run(c, at(7, 50), at(9, 0), (t) =>
      t < at(8, 25) ? stuck(t) : t < at(8, 35) ? [rt([['S2', 1500]]), parked('S2')] : t < at(8, 46) ? [rt([['S3', 1560]]), null] : [null, null],
    );
    const r = c.collect(data, TODAY, at(10, 0)).find((x) => x.train === '19799')!;
    expect(r).toMatchObject({ status: 'ok', delays: [null, 1500, 1560] });
  });

  it('si la posición se queda en el origen pero el retraso avanza de parada, también cuenta', () => {
    const c = createCollector(at(7, 0));
    run(c, at(7, 50), at(9, 0), (t) =>
      t < at(8, 25) ? stuck(t) : t < at(8, 46) ? [rt([['S3', 1560]]), parked('S1')] : [null, null],
    );
    const r = c.collect(data, TODAY, at(10, 0)).find((x) => x.train === '19799')!;
    expect(r).toMatchObject({ status: 'ok', delays: [null, 1500, 1560] });
  });
});

describe('collector: horario con la hora real', () => {
  it('sigue sabiendo el retraso de los viajes en curso y de los ya terminados', () => {
    const c = createCollector(at(7, 0));
    feed(c, at(7, 50), at(8, 25), () => new Map([['1004J19799C1', rt([['S2', 120]])]]));
    expect(c.observed(TODAY, '1004J19799C1')).toMatchObject({ status: 'running', delays: [null, 120, null] });
    c.collect(data, TODAY, at(10, 0));
    expect(c.observed(TODAY, '1004J19799C1')).toMatchObject({ status: 'ok', delays: [null, 120, null] });
    expect(c.observed(TODAY, 'NOPE')).toBeNull();
  });

  it('recupera los viajes guardados y no los vuelve a entregar', () => {
    const c = createCollector(at(9, 0));
    c.restore([{ date: TODAY, trip_id: '1004J19799C1', status: 'cancelled', stops: ['S1', 'S2', 'S3'], delays: [null, null, null] }]);
    expect(c.observed(TODAY, '1004J19799C1')).toMatchObject({ status: 'cancelled', cancelled: true });
    feed(c, at(9, 0), at(9, 5), () => new Map([['1004J19799C1', rt([['S3', 60]])]]));
    expect(c.collect(data, TODAY, at(10, 0)).map((r) => r.train)).not.toContain('19799');
  });
});

describe('db', () => {
  it('crea la tabla, inserta y no duplica', async () => {
    const pg = new PGlite();
    const db = pg as unknown as Db;
    await migrate(db);
    await migrate(db); // idempotente
    const run: TrainRun = {
      service_date: '2026-11-04',
      network: '10',
      train: '19799',
      line: 'C1',
      trip_id: '1004J19799C1',
      dep_time: 28800,
      status: 'ok',
      stops: ['S1', 'S2', 'S3'],
      delays: [null, 180, 240],
    };
    await insertRuns(db, [run]);
    await insertRuns(db, [run]);
    const { rows } = await db.query<{ train: string; delays: (number | null)[]; stops: string[] }>(
      'select train, delays, stops from train_runs',
    );
    expect(rows).toEqual([{ train: '19799', delays: [null, 180, 240], stops: ['S1', 'S2', 'S3'] }]);
    await pg.close();
  });

  it('recupera los viajes de los últimos días para el horario', async () => {
    const pg = new PGlite();
    const db = pg as unknown as Db;
    await migrate(db);
    const { rows } = await db.query<{ d: string }>(`select to_char(current_date, 'YYYY-MM-DD') as d`);
    const today = rows[0].d;
    const base = { network: '10', train: '19799', line: 'C1', dep_time: 28800, stops: ['S1', 'S2'], delays: [60, null] };
    await insertRuns(db, [
      { ...base, service_date: today, trip_id: 'HOY', status: 'ok' },
      { ...base, service_date: '2020-01-01', trip_id: 'VIEJO', status: 'ok' },
    ]);
    expect(await loadRecentRuns(db)).toEqual([
      { date: today.replace(/-/g, ''), trip_id: 'HOY', status: 'ok', stops: ['S1', 'S2'], delays: [60, null] },
    ]);
    await pg.close();
  });
});
