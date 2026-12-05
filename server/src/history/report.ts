import type { Line, PunctualityReport, PunctualityTrain } from '@renfe/shared';
import type { GtfsData } from '../gtfs/types.js';
import { networkName } from '../gtfs/networks.js';
import type { Db } from './db.js';
import { BASE, MIN_DAYS, PUNCTUAL_SEC, windowParams } from './insights.js';

/**
 * Página de puntualidad: rankings por núcleo sacados del histórico (`train_runs`). Se calcula en
 * Postgres una vez al día, junto a las estadísticas de referencia, y se guarda solo lo que se
 * enseña (unas decenas de filas por núcleo).
 *
 * El retraso de un viaje es el último que dio Renfe (el de su llegada al destino o lo más cerca
 * que se sepa): es el que nota quien va hasta el final y no cuenta dos veces el mismo retraso.
 */

/** Cuántos trenes y tramos se enseñan en cada lista. */
export const TOP = 10;
/** Una hora de una línea se enseña con al menos estos viajes medidos. */
const MIN_HOUR_RUNS = 8;
/** Un tramo necesita al menos estos pasos medidos para que su media sea fiable. */
const MIN_SEGMENT_RUNS = 30;
/** Un tren solo "falla" si le ha pasado al menos estos días (uno suelto puede ser mala suerte). */
const MIN_FAILS = 2;

const WITH_FINAL = `${BASE},
  f as (
    select r.*,
      (select d from unnest(r.delays) with ordinality as x(d, i) where d is not null order by i desc limit 1) as fin
    from r
  )`;

const Q_RANGE = `${BASE}
  select count(distinct service_date)::int as days,
    to_char(min(service_date), 'YYYY-MM-DD') as first, to_char(max(service_date), 'YYYY-MM-DD') as last
  from r`;

const Q_LINES = `${WITH_FINAL}
  select network, line,
    count(*)::int as runs,
    count(*) filter (where status = 'ok' and fin is not null)::int as measured,
    count(*) filter (where status = 'ok' and fin < ${PUNCTUAL_SEC})::int as punctual,
    round(percentile_cont(0.5) within group (order by fin) filter (where status = 'ok'))::int as median,
    count(*) filter (where status <> 'ok')::int as fails
  from f group by network, line
  having count(distinct service_date) >= ${MIN_DAYS}`;

const Q_HOURS = `${WITH_FINAL}
  select network, line, (dep_time / 3600) % 24 as hour,
    count(*)::int as runs,
    round(percentile_cont(0.5) within group (order by fin))::int as median,
    count(*) filter (where fin < ${PUNCTUAL_SEC})::int as punctual
  from f where status = 'ok' and fin is not null
  group by network, line, (dep_time / 3600) % 24
  having count(*) >= ${MIN_HOUR_RUNS} and count(distinct service_date) >= ${MIN_DAYS}`;

const Q_TRAINS = `${WITH_FINAL}
  select network, train,
    count(*)::int as days,
    count(*) filter (where status = 'ok')::int as ran,
    count(*) filter (where status = 'cancelled')::int as cancelled,
    count(*) filter (where status = 'no_data')::int as no_data,
    count(*) filter (where status = 'ok' and fin is not null)::int as measured,
    count(*) filter (where status = 'ok' and fin < ${PUNCTUAL_SEC})::int as punctual,
    round(percentile_cont(0.5) within group (order by fin) filter (where status = 'ok'))::int as median,
    (array_agg(line order by service_date desc))[1] as line,
    (array_agg(dep_time order by service_date desc))[1] as dep_time,
    (array_agg(stops[1] order by service_date desc))[1] as first_stop,
    (array_agg(stops[array_length(stops, 1)] order by service_date desc))[1] as last_stop
  from f group by network, train
  having count(*) >= ${MIN_DAYS}`;

const Q_SEGMENTS = `${BASE}
  select r.network, r.stops[i] as a, r.stops[i + 1] as b,
    count(*)::int as runs,
    round(avg(r.delays[i + 1] - r.delays[i]))::int as gain,
    array_agg(distinct r.line) as lines
  from r cross join lateral generate_subscripts(r.stops, 1) as i
  where r.status = 'ok' and i < array_length(r.stops, 1)
    and r.delays[i] is not null and r.delays[i + 1] is not null
  group by r.network, r.stops[i], r.stops[i + 1]
  having count(*) >= ${MIN_SEGMENT_RUNS} and count(distinct r.service_date) >= ${MIN_DAYS}`;

interface RawTrain {
  train: string;
  line: string;
  depTime: number;
  firstStop: string;
  lastStop: string;
  days: number;
  ran: number;
  measured: number;
  punctual: number;
  medianDelaySec: number;
  cancelled: number;
  noData: number;
}

interface RawNetwork {
  lines: {
    line: string;
    runs: number;
    punctualShare: number;
    medianDelaySec: number;
    failShare: number;
    hours: { hour: number; runs: number; medianDelaySec: number; punctualShare: number }[];
  }[];
  slowest: RawTrain[];
  failing: RawTrain[];
  segments: { a: string; b: string; lines: string[]; runs: number; avgGainSec: number }[];
}

/** Lo calculado en la base de datos, sin nombres (esos salen del GTFS al responder). */
export interface RawReport {
  loadedAt: number;
  days: number;
  from: string;
  to: string;
  networks: Map<string, RawNetwork>;
}

export async function loadReport(db: Db, today: string, nowMs = Date.now()): Promise<RawReport> {
  const params = windowParams(today);
  const [range, lines, hours, trains, segments] = await Promise.all([
    db.query<{ days: number; first: string | null; last: string | null }>(Q_RANGE, params),
    db.query<{ network: string; line: string; runs: number; measured: number; punctual: number; median: number | null; fails: number }>(
      Q_LINES,
      params,
    ),
    db.query<{ network: string; line: string; hour: number; runs: number; median: number; punctual: number }>(Q_HOURS, params),
    db.query<{
      network: string;
      train: string;
      days: number;
      ran: number;
      cancelled: number;
      no_data: number;
      measured: number;
      punctual: number;
      median: number | null;
      line: string;
      dep_time: number;
      first_stop: string;
      last_stop: string;
    }>(Q_TRAINS, params),
    db.query<{ network: string; a: string; b: string; runs: number; gain: number; lines: string[] }>(Q_SEGMENTS, params),
  ]);

  const networks = new Map<string, RawNetwork>();
  const net = (id: string) => {
    let n = networks.get(id);
    if (!n) networks.set(id, (n = { lines: [], slowest: [], failing: [], segments: [] }));
    return n;
  };

  const hoursOf = new Map<string, RawNetwork['lines'][number]['hours']>();
  for (const h of hours.rows) {
    const k = `${h.network}|${h.line}`;
    const list = hoursOf.get(k) ?? [];
    list.push({ hour: Number(h.hour), runs: h.runs, medianDelaySec: h.median, punctualShare: h.punctual / h.runs });
    hoursOf.set(k, list);
  }
  for (const l of lines.rows) {
    if (!l.measured) continue;
    net(l.network).lines.push({
      line: l.line,
      runs: l.runs,
      punctualShare: l.punctual / l.measured,
      medianDelaySec: l.median ?? 0,
      failShare: l.fails / l.runs,
      hours: (hoursOf.get(`${l.network}|${l.line}`) ?? []).sort((a, b) => a.hour - b.hour),
    });
  }
  for (const n of networks.values())
    n.lines.sort((a, b) => a.punctualShare - b.punctualShare || b.medianDelaySec - a.medianDelaySec);

  const byNetwork = new Map<string, RawTrain[]>();
  for (const t of trains.rows) {
    const list = byNetwork.get(t.network) ?? [];
    list.push({
      train: t.train,
      line: t.line,
      depTime: t.dep_time,
      firstStop: t.first_stop,
      lastStop: t.last_stop,
      days: t.days,
      ran: t.ran,
      measured: t.measured,
      punctual: t.punctual,
      medianDelaySec: t.median ?? 0,
      cancelled: t.cancelled,
      noData: t.no_data,
    });
    byNetwork.set(t.network, list);
  }
  for (const [id, list] of byNetwork) {
    const n = net(id);
    n.slowest = list
      .filter((t) => t.measured >= MIN_DAYS && t.medianDelaySec > 0)
      .sort((a, b) => b.medianDelaySec - a.medianDelaySec || a.punctual / a.measured - b.punctual / b.measured)
      .slice(0, TOP);
    const fails = (t: RawTrain) => t.cancelled + t.noData;
    n.failing = list
      .filter((t) => fails(t) >= MIN_FAILS)
      .sort((a, b) => fails(b) / b.days - fails(a) / a.days || fails(b) - fails(a))
      .slice(0, TOP);
  }

  const segs = new Map<string, RawNetwork['segments']>();
  for (const s of segments.rows) {
    if (s.gain <= 0) continue;
    const list = segs.get(s.network) ?? [];
    list.push({ a: s.a, b: s.b, lines: [...s.lines].sort(), runs: s.runs, avgGainSec: s.gain });
    segs.set(s.network, list);
  }
  for (const [id, list] of segs) net(id).segments = list.sort((a, b) => b.avgGainSec - a.avgGainSec).slice(0, TOP);

  const r = range.rows[0];
  return { loadedAt: nowMs, days: r?.days ?? 0, from: r?.first ?? '', to: r?.last ?? '', networks };
}

const GREY: Line = { name: '?', color: '7A7A7A', textColor: 'FFFFFF' };

/** Núcleos con algo que enseñar, ordenados por nombre. */
export function reportNetworks(raw: RawReport): { id: string; name: string }[] {
  return [...raw.networks.entries()]
    .filter(([, n]) => n.lines.length)
    .map(([id]) => ({ id, name: networkName(id) }))
    .sort((a, b) => a.name.localeCompare(b.name, 'es'));
}

/** El informe de un núcleo con los nombres de estaciones y los colores de línea del GTFS actual. */
export function buildReport(raw: RawReport, network: string, data: GtfsData): PunctualityReport | null {
  const n = raw.networks.get(network);
  if (!n || !n.lines.length) return null;

  const linesByName = new Map<string, Line>();
  for (const [routeId, line] of data.lines) if (routeId.startsWith(network)) linesByName.set(line.name, line);
  const lineOf = (name: string): Line => linesByName.get(name) ?? { ...GREY, name: name || '?' };
  const stopName = (id: string) => data.stops.get(id)?.name ?? id;

  const train = (t: RawTrain): PunctualityTrain => ({
    trainNumber: t.train,
    line: lineOf(t.line),
    depTime: t.depTime,
    from: stopName(t.firstStop),
    to: stopName(t.lastStop),
    days: t.days,
    ran: t.measured,
    medianDelaySec: t.medianDelaySec,
    punctualDays: t.punctual,
    cancelled: t.cancelled,
    noData: t.noData,
  });

  return {
    network,
    networkName: networkName(network),
    networks: reportNetworks(raw),
    days: raw.days,
    from: raw.from,
    to: raw.to,
    lines: n.lines.map(({ line, ...rest }) => ({ line: lineOf(line), ...rest })),
    slowest: n.slowest.map(train),
    failing: n.failing.map(train),
    segments: n.segments.map((s) => ({
      from: stopName(s.a),
      to: stopName(s.b),
      lines: s.lines.map(lineOf),
      runs: s.runs,
      avgGainSec: s.avgGainSec,
    })),
  };
}
