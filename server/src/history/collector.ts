import type { GtfsData } from '../gtfs/types.js';
import type { TripRealtime } from '../realtime/poller.js';
import type { VehicleState } from '../realtime/vehicles.js';
import { leftOrigin } from '../arrivals.js';
import { addDays, serviceDayBase } from '../time.js';
import { trainNumber } from '../gtfs/networks.js';

/** Un viaje terminado, listo para guardar. */
export interface TrainRun {
  service_date: string; // YYYY-MM-DD
  network: string; // prefijo del route_id, p. ej. '10' = Madrid
  train: string; // número de tren, p. ej. '19799'
  line: string;
  trip_id: string;
  /** Salida programada del origen, en segundos desde el inicio del día de servicio. */
  dep_time: number;
  /** ok = con datos de Renfe; cancelled = Renfe lo canceló; no_data = Renfe nunca publicó nada. */
  status: 'ok' | 'cancelled' | 'no_data';
  stops: string[];
  /** Retraso (s) con el que llegó a cada parada; null si no hubo dato. */
  delays: (number | null)[];
}

/** Lo que se sabe de un viaje de hoy o de ayer: en curso o ya terminado. */
export interface Observed {
  stops: string[];
  /** Último retraso (s) previsto o con el que pasó por cada parada; null si no hubo dato. */
  delays: (number | null)[];
  cancelled: boolean;
  /** no_data: terminó sin que Renfe publicara nada. */
  status: 'running' | TrainRun['status'];
}

/** Un viaje ya guardado en la base de datos, para recuperarlo al arrancar. */
export interface StoredRun {
  date: string; // YYYYMMDD
  trip_id: string;
  status: TrainRun['status'];
  stops: string[];
  delays: (number | null)[];
}

interface Tracked {
  date: string;
  stops: string[];
  delays: (number | null)[];
  cancelled: boolean;
  lastDelay: number;
  /** Se le ha visto parado en su origen / ya fuera de él. */
  atOrigin: boolean;
  left: boolean;
  /** Parada más avanzada (índice) para la que Renfe ha dado retraso. */
  maxStop: number;
  /** Última lectura en la que salía en algún feed. */
  seenAt: number;
}

/**
 * Nunca salió de su origen. Renfe le va sumando un minuto de retraso por minuto parado y, a
 * los ~41 min, lo quita del feed: ese "+41 min" no es un retraso, el tren no llegó a circular
 * (medido el 2026-12-05: 7 de 7 trenes con el retraso subiendo así estaban quietos en su
 * origen, y desaparecieron en 2400-2460 s). Sus retrasos no se cuentan.
 */
const neverLeft = (t: Tracked) => t.atOrigin && !t.left && t.maxStop <= 1;

/** Margen tras la hora prevista de llegada al destino antes de dar el viaje por terminado. */
const END_MARGIN_MS = 30 * 60_000;
/** Un hueco mayor que esto entre lecturas del feed cuenta como caída (no se marcan "sin datos"). */
const OUTAGE_MS = 3 * 60_000;

/** trip_id -> [salida del origen, llegada al destino] en segundos del día de servicio. */
const spanCache = new WeakMap<GtfsData, Map<string, [number, number]>>();
function spanSecs(data: GtfsData): Map<string, [number, number]> {
  let m = spanCache.get(data);
  if (m) return m;
  m = new Map();
  for (const list of data.stopTimesByStop.values())
    for (const st of list) {
      const s = m.get(st.tripId);
      if (!s) m.set(st.tripId, [st.dep, st.arr]);
      else {
        s[0] = Math.min(s[0], st.dep);
        s[1] = Math.max(s[1], st.arr);
      }
    }
  spanCache.set(data, m);
  return m;
}

const isoDate =(d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;

/**
 * Va anotando, en cada lectura del feed de Renfe, el último retraso previsto para la parada a
 * la que se dirige cada tren. Cuando el tren pasa de largo, ese último valor queda como su
 * retraso en esa parada. Al terminar el viaje se entrega una fila por tren y día.
 */
export function createCollector(startedAt: number) {
  const tracked = new Map<string, Tracked>(); // `${date}|${tripId}`
  const done = new Set<string>();
  // Viajes terminados de hoy y ayer: el horario muestra a qué hora pasaron de verdad.
  const finished = new Map<string, Observed>();
  const outages: [number, number][] = [];
  let lastObs: number | null = null;

  /** Día de servicio (de ayer u hoy) al que pertenece el viaje. */
  function serviceDate(data: GtfsData, tripId: string, today: string): string | null {
    const sid = data.trips.get(tripId)?.serviceId;
    if (!sid) return null;
    for (const d of [today, addDays(today, -1)]) if (data.servicesByDate.get(d)?.has(sid)) return d;
    return null;
  }

  function observe(
    data: GtfsData,
    trips: Map<string, TripRealtime>,
    vehicles: Map<string, VehicleState>,
    today: string,
    nowMs: number,
  ) {
    if (lastObs != null && nowMs - lastObs > OUTAGE_MS) outages.push([lastObs, nowMs]);
    lastObs = nowMs;

    const touch = (tripId: string): Tracked | null => {
      const date = serviceDate(data, tripId, today);
      const stops = data.tripStops.get(tripId);
      if (!date || !stops) return null;
      const key = `${date}|${tripId}`;
      if (done.has(key)) return null;
      let t = tracked.get(key);
      if (!t)
        tracked.set(
          key,
          (t = { date, stops, delays: stops.map(() => null), cancelled: false, lastDelay: 0, atOrigin: false, left: false, maxStop: -1, seenAt: nowMs }),
        );
      t.seenAt = nowMs;
      return t;
    };

    for (const [tripId, rt] of trips) {
      const t = touch(tripId);
      if (!t) continue;
      if (rt.cancelled) t.cancelled = true;
      for (const [stopId, u] of rt.stops) {
        const i = t.stops.indexOf(stopId);
        const d = u.delaySec ?? rt.delaySec;
        if (i >= 0 && d != null) {
          t.delays[i] = d;
          t.lastDelay = d;
          t.maxStop = Math.max(t.maxStop, i);
        }
      }
    }
    // Con posición (aunque sea sin retraso): al menos consta que circuló, y dónde.
    for (const [tripId, v] of vehicles) {
      const t = touch(tripId);
      // (Antes de 'leftOrigin': si no, una posición fuera del recorrido contaría como "ya salió".)
      if (!t || !t.stops.includes(v.stopId)) continue;
      if (leftOrigin(data, tripId, v)) t.left = true;
      else t.atOrigin = true;
    }
  }

  /** Hora prevista (ms) de salida del origen y de llegada al destino. */
  function span(data: GtfsData, tripId: string, date: string): [number, number] | null {
    const s = spanSecs(data).get(tripId);
    if (!s) return null;
    const base = serviceDayBase(date);
    return [base + s[0] * 1000, base + s[1] * 1000];
  }

  /** Devuelve los viajes que ya han terminado y los olvida. */
  function collect(data: GtfsData, today: string, nowMs: number): TrainRun[] {
    const out: TrainRun[] = [];
    const run = (tripId: string, date: string, status: TrainRun['status'], t?: Tracked): void => {
      const info = data.trips.get(tripId);
      const train = trainNumber(tripId);
      const sp = span(data, tripId, date);
      if (!info || !train || !sp) return;
      const stops = t?.stops ?? data.tripStops.get(tripId) ?? [];
      out.push({
        service_date: isoDate(date),
        network: info.routeId.slice(0, 2),
        train,
        line: data.lines.get(info.routeId)?.name ?? '',
        trip_id: tripId,
        dep_time: Math.round((sp[0] - serviceDayBase(date)) / 1000),
        status,
        stops,
        delays: t?.delays ?? stops.map(() => null),
      });
    };

    // Viajes vistos: se cierran cuando ha pasado su hora de llegada (más el retraso y un margen).
    for (const [key, t] of tracked) {
      const tripId = key.slice(key.indexOf('|') + 1);
      const sp = span(data, tripId, t.date);
      if (sp && nowMs < sp[1] + Math.max(0, t.lastDelay) * 1000 + END_MARGIN_MS) continue;
      tracked.delete(key);
      done.add(key);
      // Si no llegó a salir de su origen, cuenta como un viaje sin datos (no circuló).
      const stuck = !t.cancelled && neverLeft(t);
      const status = t.cancelled ? 'cancelled' : stuck ? 'no_data' : 'ok';
      const delays = stuck ? t.stops.map(() => null) : t.delays;
      run(tripId, t.date, status, { ...t, delays });
      finished.set(key, { stops: t.stops, delays, cancelled: t.cancelled, status });
    }

    // Viajes que Renfe nunca publicó. Solo si los vimos enteros: tras arrancar y sin caídas del feed.
    for (const date of [addDays(today, -1), today]) {
      const services = data.servicesByDate.get(date);
      if (!services) continue;
      for (const [tripId, info] of data.trips) {
        if (!services.has(info.serviceId)) continue;
        const key = `${date}|${tripId}`;
        if (done.has(key) || tracked.has(key)) continue;
        const sp = span(data, tripId, date);
        if (!sp || nowMs < sp[1] + END_MARGIN_MS) continue;
        done.add(key);
        const watched =
          sp[0] >= startedAt && lastObs != null && lastObs >= sp[1] && !outages.some(([a, b]) => a < sp[1] && b > sp[0]);
        if (watched) {
          run(tripId, date, 'no_data');
          const stops = data.tripStops.get(tripId) ?? [];
          finished.set(key, { stops, delays: stops.map(() => null), cancelled: false, status: 'no_data' });
        }
      }
    }

    // Olvida lo de hace más de dos días.
    const keep = addDays(today, -2);
    for (const key of done) if (key.slice(0, 8) < keep) done.delete(key);
    const keepFinished = addDays(today, -1);
    for (const key of finished.keys()) if (key.slice(0, 8) < keepFinished) finished.delete(key);
    while (outages.length && outages[0][1] < nowMs - 2 * 86_400_000) outages.shift();
    return out;
  }

  /** Qué se sabe de un viaje en un día de servicio (YYYYMMDD): en curso, terminado o nada. */
  function observed(date: string, tripId: string): Observed | null {
    const key = `${date}|${tripId}`;
    const t = tracked.get(key);
    if (t) {
      // Renfe ya lo quitó sin que saliera de su origen: su último retraso no vale para las
      // paradas siguientes (no pasó por ellas).
      const gone = neverLeft(t) && lastObs != null && lastObs - t.seenAt > OUTAGE_MS;
      const delays = gone ? t.stops.map(() => null) : t.delays;
      return { stops: t.stops, delays, cancelled: t.cancelled, status: 'running' };
    }
    return finished.get(key) ?? null;
  }

  /** Recupera los viajes ya guardados (tras reiniciar el servidor, la memoria empieza vacía). */
  function restore(runs: StoredRun[]) {
    for (const r of runs) {
      const key = `${r.date}|${r.trip_id}`;
      if (tracked.has(key)) continue;
      done.add(key);
      finished.set(key, { stops: r.stops, delays: r.delays, cancelled: r.status === 'cancelled', status: r.status });
    }
  }

  return { observe, collect, observed, restore, pending: () => tracked.size };
}
