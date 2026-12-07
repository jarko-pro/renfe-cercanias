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
/** Id del ranking con todos los núcleos juntos. */
export const ALL = 'todos';
/** Últimos viajes de cada línea que se enseñan, uno a uno. */
export const RECENT = 20;
/** Una hora de una línea se enseña con al menos estos viajes medidos. */
const MIN_HOUR_RUNS = 8;
/** Un tramo necesita al menos estos pasos medidos para que su media sea fiable. */
const MIN_SEGMENT_RUNS = 100;
/** En el ranking de todos los núcleos, una línea necesita al menos estos viajes. */
const MIN_ALL_LINE_RUNS = 100;
/** Para "los que más tardan", un tren necesita al menos estos días medidos. */
const MIN_TRAIN_DAYS = 7;
/** Un tren solo "falla" si le ha pasado al menos estos días (uno suelto puede ser mala suerte). */
const MIN_FAILS = 2;

/**
 * Retrasos imposibles (p. ej. -85.000 s: Renfe se equivoca de día) no cuentan.
 * Medido en noviembre de 2026: ~2.100 de 1,7 millones de valores fuera de este rango.
 */
const SANE_MIN = -30 * 60;
const SANE_MAX = 4 * 3600;
/** En un solo tramo, ganar más de 15 min (o recuperar más de 10) es una incidencia o un dato malo. */
const GAIN_MIN = -10 * 60;
const GAIN_MAX = 15 * 60;
/**
 * Un viaje cuyos datos son todos el mismo retraso grande no cuenta: es un valor de relleno de
 * Renfe, en una sola parada o repetido en todas (un tren que va tarde de verdad varía por el
 * camino). Así salían los 806xx de la C9 de Madrid y los 808xx de la C6 de Asturias con +40 min
 * todos los días. Medido en noviembre de 2026, en viajes con un solo dato: 2460 s aparece 1.251 veces y
 * 2400 s 555 (en 6 núcleos), frente a ~28 de cualquier otro valor parecido (1200, 1260...).
 */
const LONE_MAX_SEC = 20 * 60;

const sane = (x: string) => `${x} between ${SANE_MIN} and ${SANE_MAX}`;

/**
 * Si el último dato salta más que esto sobre el anterior, vale el anterior: hay trenes que van
 * con 2-5 min todo el recorrido y en la última parada Renfe pone +40 (p. ej. el 20923 de la C5).
 * Saltos así en una sola parada son raros (<0,2 %) también cuando son de verdad.
 */
const LAST_JUMP_MAX_SEC = 20 * 60;

// Los trenes que no han circulado normalmente al menos MIN_DAYS días no cuentan: o Renfe no publica datos
// en directo de ellos (el autobús de FEVE en León, la T1 de Cádiz, la RT1 de Rodalies...) o están
// suprimidos aunque sigan en el horario (cancelados casi todos los días, p. ej. por obras). No es que
// "fallen": señalarlos sería injusto y taparía a los que fallan de verdad.

const WITH_FINAL = `${BASE},
  f00 as (
    select r.*,
      (select array_agg(d order by i desc) from (
        select d, i from unnest(r.delays) with ordinality as x(d, i) where ${sane('d')} order by i desc limit 2
      ) as t) as last2,
      (select count(*) from unnest(r.delays) as d where ${sane('d')}) as n_ok,
      (select min(d) = max(d) from unnest(r.delays) as d where ${sane('d')}) as flat,
      count(*) filter (where r.status = 'ok') over (partition by r.network, r.train) as ran
    from r
  ),
  f as (
    select f00.*,
      case
        when flat and last2[1] >= ${LONE_MAX_SEC} then null
        when n_ok >= 2 and last2[1] - last2[2] > ${LAST_JUMP_MAX_SEC} then last2[2]
        else last2[1]
      end as fin
    from f00
    where ran >= ${MIN_DAYS}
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
    count(*) filter (where status = 'ok' and fin <> 0)::int as moving,
    round(percentile_cont(0.5) within group (order by fin) filter (where status = 'ok'))::int as median,
    round(percentile_cont(0.9) within group (order by fin) filter (where status = 'ok'))::int as p90,
    count(*) filter (where status <> 'ok')::int as fails
  from f group by network, line
  having count(distinct service_date) >= ${MIN_DAYS}`;

const Q_HOURS = `${WITH_FINAL}
  select network, line, (dep_time / 3600) % 24 as hour,
    count(*)::int as runs,
    round(percentile_cont(0.5) within group (order by fin))::int as median,
    round(percentile_cont(0.9) within group (order by fin))::int as p90,
    count(*) filter (where fin < ${PUNCTUAL_SEC})::int as punctual
  from f where status = 'ok' and fin is not null
  group by network, line, (dep_time / 3600) % 24
  having count(*) >= ${MIN_HOUR_RUNS} and count(distinct service_date) >= ${MIN_DAYS}`;

const Q_RECENT = `${WITH_FINAL},
  k as (
    select network, line, train, service_date, dep_time, status, fin,
      stops[1] as a, stops[array_length(stops, 1)] as b,
      row_number() over (partition by network, line order by service_date desc, dep_time desc, train desc) as rn
    from f
  )
  select network, line, train, to_char(service_date, 'YYYY-MM-DD') as date, dep_time, status, fin, a, b
  from k where rn <= ${RECENT}
  order by network, line, service_date, dep_time, train`;

const Q_TRAINS = `${WITH_FINAL}
  select network, train,
    count(*)::int as days,
    count(*) filter (where status = 'cancelled')::int as cancelled,
    count(*) filter (where status = 'no_data')::int as no_data,
    count(*) filter (where status = 'ok' and fin is not null)::int as measured,
    count(*) filter (where status = 'ok' and fin < ${PUNCTUAL_SEC})::int as punctual,
    round(percentile_cont(0.5) within group (order by fin) filter (where status = 'ok'))::int as median,
    max(fin) filter (where status = 'ok')::int as worst,
    (array_agg(line order by service_date desc))[1] as line,
    (array_agg(dep_time order by service_date desc))[1] as dep_time,
    (array_agg(stops[1] order by service_date desc))[1] as first_stop,
    (array_agg(stops[array_length(stops, 1)] order by service_date desc))[1] as last_stop
  from f group by network, train
  having count(*) >= ${MIN_DAYS}`;

const Q_SEGMENTS = `${WITH_FINAL},
  g as (
    select f.network, f.line, f.service_date, f.stops[i] as a, f.stops[i + 1] as b, f.delays[i + 1] - f.delays[i] as gain
    from f cross join lateral generate_subscripts(f.stops, 1) as i
    where f.status = 'ok' and i < array_length(f.stops, 1)
      and ${sane('f.delays[i]')} and ${sane('f.delays[i + 1]')}
  )
  select network, a, b,
    count(*)::int as runs,
    round(avg(gain))::int as gain,
    array_agg(distinct line) as lines
  from g where gain between ${GAIN_MIN} and ${GAIN_MAX}
  group by network, a, b
  having count(*) >= ${MIN_SEGMENT_RUNS} and count(distinct service_date) >= ${MIN_DAYS}`;

interface RawTrain {
  train: string;
  line: string;
  depTime: number;
  firstStop: string;
  lastStop: string;
  days: number;
  measured: number;
  punctual: number;
  medianDelaySec: number;
  worstDelaySec: number;
  cancelled: number;
  noData: number;
}

interface RawLine {
  line: string;
  runs: number;
  measured: number;
  punctual: number;
  fails: number;
  punctualShare: number;
  medianDelaySec: number;
  p90DelaySec: number;
  failShare: number;
  hours: { hour: number; runs: number; punctual: number; medianDelaySec: number; p90DelaySec: number; punctualShare: number }[];
  recent: RawRecent[];
}

interface RawRecent {
  train: string;
  date: string;
  depTime: number;
  status: 'ok' | 'cancelled' | 'no_data';
  delaySec: number | null;
  a: string;
  b: string;
}

interface RawSegment {
  a: string;
  b: string;
  lines: string[];
  runs: number;
  avgGainSec: number;
}

interface RawNetwork {
  lines: RawLine[];
  slowest: RawTrain[];
  failing: RawTrain[];
  segments: RawSegment[];
}

/** Lo calculado en la base de datos, sin nombres (esos salen del GTFS al responder). */
export interface RawReport {
  loadedAt: number;
  days: number;
  from: string;
  to: string;
  networks: Map<string, RawNetwork>;
}

const byLineRank = (a: RawLine, b: RawLine) => a.punctualShare - b.punctualShare || b.medianDelaySec - a.medianDelaySec;
const bySlowest = (a: RawTrain, b: RawTrain) =>
  b.medianDelaySec - a.medianDelaySec || a.punctual / a.measured - b.punctual / b.measured;
const fails = (t: RawTrain) => t.cancelled + t.noData;
const byFailing = (a: RawTrain, b: RawTrain) => fails(b) / b.days - fails(a) / a.days || fails(b) - fails(a);
const bySegment = (a: RawSegment, b: RawSegment) => b.avgGainSec - a.avgGainSec;

export async function loadReport(db: Db, today: string, nowMs = Date.now()): Promise<RawReport> {
  const params = windowParams(today);
  // Una consulta detrás de otra: juntas pesan demasiado para el plan gratuito de la base de datos.
  const range = await db.query<{ days: number; first: string | null; last: string | null }>(Q_RANGE, params);
  const lines = await db.query<{
    network: string;
    line: string;
    runs: number;
    measured: number;
    punctual: number;
    median: number | null;
    p90: number | null;
    moving: number;
    fails: number;
  }>(Q_LINES, params);
  const hours = await db.query<{
    network: string;
    line: string;
    hour: number;
    runs: number;
    median: number;
    p90: number;
    punctual: number;
  }>(
    Q_HOURS,
    params,
  );
  const recent = await db.query<{
    network: string;
    line: string;
    train: string;
    date: string;
    dep_time: number;
    status: RawRecent['status'];
    fin: number | null;
    a: string;
    b: string;
  }>(Q_RECENT, params);
  const trains = await db.query<{
    network: string;
    train: string;
    days: number;
    cancelled: number;
    no_data: number;
    measured: number;
    punctual: number;
    median: number | null;
    worst: number | null;
    line: string;
    dep_time: number;
    first_stop: string;
    last_stop: string;
  }>(Q_TRAINS, params);
  const segments = await db.query<{ network: string; a: string; b: string; runs: number; gain: number; lines: string[] }>(
    Q_SEGMENTS,
    params,
  );

  const networks = new Map<string, RawNetwork>();
  const net = (id: string) => {
    let n = networks.get(id);
    if (!n) networks.set(id, (n = { lines: [], slowest: [], failing: [], segments: [] }));
    return n;
  };

  const hoursOf = new Map<string, RawLine['hours']>();
  for (const h of hours.rows) {
    const k = `${h.network}|${h.line}`;
    const list = hoursOf.get(k) ?? [];
    list.push({
      hour: Number(h.hour),
      runs: h.runs,
      punctual: h.punctual,
      medianDelaySec: h.median,
      p90DelaySec: h.p90,
      punctualShare: h.punctual / h.runs,
    });
    hoursOf.set(k, list);
  }
  const recentOf = new Map<string, RawRecent[]>();
  for (const v of recent.rows) {
    const k = `${v.network}|${v.line}`;
    const list = recentOf.get(k) ?? [];
    list.push({ train: v.train, date: v.date, depTime: v.dep_time, status: v.status, delaySec: v.fin, a: v.a, b: v.b });
    recentOf.set(k, list);
  }
  for (const l of lines.rows) {
    // Una línea cuyo retraso es siempre 0 no es puntual: Renfe no publica su retraso real (la C5 de
    // Valencia, 205 viajes con todo a 0 en noviembre de 2026).
    if (!l.measured || !l.moving) continue;
    net(l.network).lines.push({
      line: l.line,
      runs: l.runs,
      measured: l.measured,
      punctual: l.punctual,
      fails: l.fails,
      punctualShare: l.punctual / l.measured,
      medianDelaySec: l.median ?? 0,
      p90DelaySec: l.p90 ?? 0,
      failShare: l.fails / l.runs,
      hours: (hoursOf.get(`${l.network}|${l.line}`) ?? []).sort((a, b) => a.hour - b.hour),
      recent: recentOf.get(`${l.network}|${l.line}`) ?? [],
    });
  }
  for (const n of networks.values()) n.lines.sort(byLineRank);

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
      measured: t.measured,
      punctual: t.punctual,
      medianDelaySec: t.median ?? 0,
      worstDelaySec: t.worst ?? 0,
      cancelled: t.cancelled,
      noData: t.no_data,
    });
    byNetwork.set(t.network, list);
  }
  for (const [id, list] of byNetwork) {
    const n = net(id);
    n.slowest = list
      .filter((t) => t.measured >= MIN_TRAIN_DAYS && t.medianDelaySec > 0)
      .sort(bySlowest)
      .slice(0, TOP);
    n.failing = list
      .filter((t) => fails(t) >= MIN_FAILS)
      .sort(byFailing)
      .slice(0, TOP);
  }

  const segs = new Map<string, RawSegment[]>();
  for (const s of segments.rows) {
    if (s.gain <= 0) continue;
    const list = segs.get(s.network) ?? [];
    list.push({ a: s.a, b: s.b, lines: [...s.lines].sort(), runs: s.runs, avgGainSec: s.gain });
    segs.set(s.network, list);
  }
  for (const [id, list] of segs) net(id).segments = list.sort(bySegment).slice(0, TOP);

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

/**
 * El informe de un núcleo (o de todos juntos con `ALL`) con los nombres de estaciones y los
 * colores de línea del GTFS actual.
 */
export function buildReport(raw: RawReport, network: string, data: GtfsData): PunctualityReport | null {
  const all = network === ALL;
  const ids = all ? reportNetworks(raw).map((n) => n.id) : [network];
  const nets = ids.flatMap((id) => {
    const n = raw.networks.get(id);
    return n && n.lines.length ? [{ id, n }] : [];
  });
  if (!nets.length) return null;

  // Colores de cada línea, por núcleo (la C1 de Madrid y la de Valencia son distintas).
  const linesByName = new Map<string, Line>();
  for (const [routeId, line] of data.lines) linesByName.set(`${routeId.slice(0, 2)}|${line.name}`, line);
  const lineOf = (id: string, name: string): Line => linesByName.get(`${id}|${name}`) ?? { ...GREY, name: name || '?' };
  const stopName = (id: string) => data.stops.get(id)?.name ?? id;
  const tag = (id: string) => (all ? { network: networkName(id) } : {});

  const train = (id: string, t: RawTrain): PunctualityTrain => ({
    trainNumber: t.train,
    ...tag(id),
    line: lineOf(id, t.line),
    depTime: t.depTime,
    from: stopName(t.firstStop),
    to: stopName(t.lastStop),
    days: t.days,
    ran: t.measured,
    medianDelaySec: t.medianDelaySec,
    worstDelaySec: t.worstDelaySec,
    punctualDays: t.punctual,
    cancelled: t.cancelled,
    noData: t.noData,
  });

  // Cada lista ya viene ordenada y recortada por núcleo: el top de todos sale de juntarlas.
  const merge = <T>(pick: (n: RawNetwork) => T[], cmp: (a: T, b: T) => number, keep: (t: T) => boolean = () => true) =>
    nets
      .flatMap(({ id, n }) => pick(n).filter(keep).map((item) => ({ id, item })))
      .sort((a, b) => cmp(a.item, b.item));

  return {
    network: all ? ALL : network,
    networkName: all ? 'Todos los núcleos' : networkName(network),
    networks: reportNetworks(raw),
    days: raw.days,
    from: raw.from,
    to: raw.to,
    lines: merge(
      (n) => n.lines,
      byLineRank,
      (l) => !all || l.runs >= MIN_ALL_LINE_RUNS,
    ).map(({ id, item: { line, recent, ...rest } }) => ({
      line: lineOf(id, line),
      ...tag(id),
      ...rest,
      recent: recent.map(({ a, b, ...v }) => ({ ...v, from: stopName(a), to: stopName(b) })),
    })),
    slowest: merge((n) => n.slowest, bySlowest)
      .slice(0, TOP)
      .map(({ id, item }) => train(id, item)),
    failing: merge((n) => n.failing, byFailing)
      .slice(0, TOP)
      .map(({ id, item }) => train(id, item)),
    segments: merge((n) => n.segments, bySegment)
      .slice(0, TOP)
      .map(({ id, item: s }) => ({
        ...tag(id),
        from: stopName(s.a),
        to: stopName(s.b),
        lines: s.lines.map((l) => lineOf(id, l)),
        runs: s.runs,
        avgGainSec: s.avgGainSec,
      })),
  };
}
