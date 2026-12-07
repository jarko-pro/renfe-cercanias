import { slugify, type PunctualityLine, type PunctualityReport, type PunctualityRun, type PunctualityTrain } from '@renfe/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, fetchPunctuality, isAbort } from '../lib/api';
import { track } from '../lib/analytics';
import { delayClass } from '../lib/text';
import { LineChip } from './LineChip';
import { Tip } from './Tip';

/** Ranking de todos los núcleos juntos: lo que se ve al abrir la página. */
const ALL = 'todos';
/** En el ranking de todos, las líneas que se ven antes de pulsar "Ver todas". */
const ALL_LINES_SHOWN = 10;

const minutes = (sec: number) => Math.max(0, Math.round(sec / 60));
const pct = (share: number) => `${Math.round(share * 100)} %`;
const num = (n: number) => n.toLocaleString('es-ES');
const dayFmt = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const formatDay = (iso: string) => dayFmt.format(new Date(`${iso}T12:00:00Z`));
const weekdayFmt = new Intl.DateTimeFormat('es-ES', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const formatWeekday = (iso: string) => weekdayFmt.format(new Date(`${iso}T12:00:00Z`));
/** Segundos desde el inicio del día de servicio -> "08:15". */
const clock = (sec: number) => {
  const m = Math.floor(sec / 60) % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
/** "+6 min", "en hora" (menos de 1 min). */
const late = (sec: number) => (minutes(sec) ? `+${minutes(sec)} min` : 'en hora');
/** "con 6 min de retraso o menos", "en hora (menos de 1 min de retraso)". */
const atMost = (sec: number) =>
  minutes(sec) ? `con ${minutes(sec)} min de retraso o menos` : 'en hora (menos de 1 min de retraso)';
const days = (n: number) => `${num(n)} ${n === 1 ? 'día' : 'días'}`;

/** Leyenda de colores de los últimos viajes (mismos cortes que `delayClass`). */
const LEGEND = [
  ['d0', 'en hora'],
  ['d1', '1-2 min'],
  ['d2', '3-5 min'],
  ['d3', '6-10 min'],
  ['d4', 'más de 10'],
  ['fail', 'cancelado o sin señal'],
] as const;
/** Cuántos viajes se ven en la tira de cada línea (el servidor manda como mucho estos). */
const RECENT = 20;

/** Clase de color de un viaje. */
const runClass = (v: PunctualityRun) =>
  v.status !== 'ok' ? 'fail' : v.delaySec == null ? 'none' : delayClass(minutes(v.delaySec));

/** Núcleo de la URL (?nucleo=madrid); sin él, todos. */
const initialNetwork = () => new URLSearchParams(location.search).get('nucleo') ?? ALL;

/** Página pública /puntualidad/: rankings de un núcleo con los datos de los últimos días. */
export function PunctualityPage() {
  const [network, setNetwork] = useState(initialNetwork);
  const [report, setReport] = useState<PunctualityReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctrl = new AbortController();
    setError(null);
    fetchPunctuality(network, ctrl.signal)
      .then((r) => {
        setReport(r);
        document.title =
          r.network === ALL
            ? 'Puntualidad de Cercanías: líneas y trenes que más se retrasan'
            : `Puntualidad de Cercanías ${r.networkName}: líneas y trenes que más se retrasan`;
        track('puntualidad', { nucleo: r.networkName });
      })
      .catch((e) => {
        if (isAbort(e)) return;
        setError(
          e instanceof ApiError && e.unavailable
            ? 'El servidor está arrancando. Prueba de nuevo en unos segundos.'
            : (e as Error).message,
        );
      });
    return () => ctrl.abort();
  }, [network]);

  const choose = (id: string) => {
    const name = report?.networks.find((n) => n.id === id)?.name;
    const slug = name ? slugify(name) : ALL;
    history.replaceState(null, '', slug === ALL ? location.pathname : `${location.pathname}?nucleo=${slug}`);
    setNetwork(slug);
  };

  return (
    <div className="pp">
      <div className="pp-inner">
        <a className="pp-back" href="/">
          ← Ver los trenes en directo
        </a>
        <h1>Puntualidad de Cercanías</h1>

        {report && (
          <>
            <label className="pp-network">
              <span>Núcleo</span>
              <select value={report.network} onChange={(e) => choose(e.target.value)}>
                <option value={ALL}>Todos</option>
                {report.networks.map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.name}
                  </option>
                ))}
              </select>
            </label>
            <p className="pp-sub">
              <Tip
                className="tip-text"
                tip={
                  <>
                    <strong>De dónde salen los datos</strong>
                    <p>
                      Renfe publica en abierto, en tiempo real, el retraso de cada tren. Esta web lo guarda cada día, tren
                      a tren y parada a parada.
                    </p>
                    <p>
                      Se miran las últimas 6 semanas como mucho. No cuentan el día de hoy (aún no ha acabado) ni los días
                      de huelga, que no son un día normal.
                    </p>
                  </>
                }
              >
                {report.days} días con datos
              </Tip>
              , del {formatDay(report.from)} al {formatDay(report.to)}, sin contar los de huelga.{' '}
              <Tip
                className="tip-text"
                tip={
                  <>
                    <strong>Qué es llegar puntual</strong>
                    <p>
                      Cuenta el retraso con el que el tren llega a su <em>destino final</em> (el último que dio Renfe en
                      su recorrido): es el que nota quien va hasta el final.
                    </p>
                    <p>Si es de menos de 3 minutos, el tren es puntual. Con 3 min o más, llega tarde.</p>
                  </>
                }
              >
                <strong>Puntual</strong> = llega a su destino con menos de 3 min de retraso.
              </Tip>{' '}
              Pasa el ratón o toca cualquier dato para ver de dónde sale.
            </p>
            <p className="pp-why">
              <strong>¿Por qué salen números tan bajos?</strong> Se mide cada tren al llegar a su destino final, con el
              retraso que publica la propia Renfe, y basta con llegar 3 min tarde para no ser puntual. Los trenes
              cancelados no cuentan en el %. Las cifras oficiales pueden calcularse de otra manera, así que no se
              pueden comparar directamente.
            </p>
          </>
        )}

        {error && <p className="pp-error">{error}</p>}
        {!report && !error && <p className="pp-loading">Cargando…</p>}
        {report && <Report report={report} />}

        <p className="pp-foot">
          Calculado a partir de los datos abiertos en tiempo real de Renfe, que esta web guarda cada día. No cuentan
          los datos imposibles ni el "+41 min" de los trenes que no salen de su origen (Renfe les suma un minuto de
          retraso por minuto parado y, a los 41, los quita). No es una estadística oficial de Renfe. <a href="/privacidad.html">Privacidad</a>
        </p>
      </div>
    </div>
  );
}

/** Título de sección con un "i" que explica cómo se calcula. */
function Heading({ children, info }: { children: ReactNode; info: ReactNode }) {
  return (
    <h2>
      {children}{' '}
      <Tip className="pp-info" tip={info}>
        i
      </Tip>
    </h2>
  );
}

function Report({ report }: { report: PunctualityReport }) {
  const all = report.network === ALL;
  const [showAll, setShowAll] = useState(false);
  const lines = all && !showAll ? report.lines.slice(0, ALL_LINES_SHOWN) : report.lines;
  const withRecent = report.lines.some((l) => l.recent?.length);

  return (
    <>
      <section className="pp-section">
        <Heading
          info={
            <>
              <strong>Cómo se ordenan las líneas</strong>
              <p>
                Por el % de trenes que llegan puntuales a su destino, de menos a más. Si empatan, va antes la que suele
                llegar con más retraso.
              </p>
              <p>
                Cada viaje es un tren un día concreto: el mismo tren de lunes a viernes cuenta 5 veces.
                {all ? ' En "Todos" solo salen las líneas con al menos 100 viajes.' : ''}
              </p>
            </>
          }
        >
          Líneas
        </Heading>
        <p className="pp-hint">
          De peor a mejor{all ? ', las de todos los núcleos juntas' : ''}. La barra es el % de trenes puntuales. Debajo,
          sus últimos {RECENT} viajes: cada cuadradito es un tren, del más antiguo (izquierda) al más reciente
          (derecha), con el color del retraso con que llegó.
        </p>
        <ul className="pp-lines">
          {lines.map((l) => (
            <LineRow key={`${l.network ?? ''}|${l.line.name}`} line={l} />
          ))}
        </ul>
        {withRecent && (
          <>
            <div className="pp-hours-axis" aria-hidden="true">
              <span>más antiguo</span>
              <span>último viaje →</span>
            </div>
            <div className="pp-legend">
              <span>Retraso al llegar:</span>
              {LEGEND.map(([cls, label]) => (
                <span key={cls} className="pp-legend-item">
                  <span className={`pp-hour ${cls}`} />
                  {label}
                </span>
              ))}
            </div>
          </>
        )}
        {lines.length < report.lines.length && (
          <button type="button" className="pp-more" onClick={() => setShowAll(true)}>
            Ver las {report.lines.length} líneas
          </button>
        )}
      </section>

      <section className="pp-section">
        <Heading
          info={
            <>
              <strong>Cómo se elige</strong>
              <p>
                Cada tren (por su número) con al menos 7 días medidos. Se ordenan por la mediana del retraso con el que
                llegan a su destino: la mitad de los días llegan con ese retraso o más.
              </p>
              <p>La mediana no se deja llevar por un solo día malo, como pasaría con la media.</p>
            </>
          }
        >
          Trenes que más tardan
        </Heading>
        <p className="pp-hint">Con cuánto retraso suelen llegar a su destino (la mediana de los días que circularon).</p>
        {report.slowest.length ? (
          <ol className="pp-trains">
            {report.slowest.map((t) => (
              <TrainRow key={`${t.network ?? ''}|${t.trainNumber}`} train={t}>
                <Tip
                  className={`badge live ${delayClass(minutes(t.medianDelaySec))}`}
                  tip={
                    <>
                      <strong>Suele llegar {late(t.medianDelaySec)}</strong>
                      <p>
                        De los {days(t.ran)} que circuló con datos, la mitad llegó a {t.to}{' '}
                        {minutes(t.medianDelaySec)
                          ? `con ${minutes(t.medianDelaySec)} min de retraso o más`
                          : 'en hora o con algo de retraso'}
                        .
                      </p>
                      <p>Su peor día llegó {late(t.worstDelaySec)}.</p>
                    </>
                  }
                >
                  <span className="dot" />
                  {late(t.medianDelaySec)}
                </Tip>
                <Tip className="pp-note tip-text" tip={<TrainDays train={t} />}>
                  puntual {t.punctualDays} de {t.ran} días
                </Tip>
              </TrainRow>
            ))}
          </ol>
        ) : (
          <p className="pp-empty">Ningún tren llega tarde de forma habitual.</p>
        )}
      </section>

      <section className="pp-section">
        <Heading
          info={
            <>
              <strong>Cómo se elige</strong>
              <p>
                Se ordenan por la proporción de días que el tren falló (cancelado o sin señal) sobre los días que estaba
                en el horario.
              </p>
              <p>
                Solo salen los que han fallado al menos 2 días (uno suelto puede ser mala suerte) y que han circulado con
                normalidad al menos 4 días.
              </p>
            </>
          }
        >
          Trenes que más fallan
        </Heading>
        <p className="pp-hint">
          Días que Renfe lo canceló, no dio ninguna señal de él o lo dejó parado en su origen hasta quitarlo (puede
          que no saliera o que circulara sin datos). No salen los que casi nunca circulan, como los suprimidos por obras.
        </p>
        {report.failing.length ? (
          <ol className="pp-trains">
            {report.failing.map((t) => (
              <TrainRow key={`${t.network ?? ''}|${t.trainNumber}`} train={t}>
                <Tip className="badge unconfirmed" tip={<TrainDays train={t} />}>
                  {t.cancelled + t.noData} de {t.days} días
                </Tip>
                <Tip className="pp-note tip-text" tip={<TrainDays train={t} />}>
                  {[t.cancelled && `${t.cancelled} ${t.cancelled === 1 ? "cancelado" : "cancelados"}`, t.noData && `${t.noData} sin señal`]
                    .filter(Boolean)
                    .join(' · ')}
                </Tip>
              </TrainRow>
            ))}
          </ol>
        ) : (
          <p className="pp-empty">Ningún tren ha fallado más de un día.</p>
        )}
      </section>

      <section className="pp-section">
        <Heading
          info={
            <>
              <strong>Cómo se calcula</strong>
              <p>
                Para cada par de estaciones seguidas, se resta el retraso que llevaba cada tren en la primera al que
                llevaba en la segunda, y se hace la media.
              </p>
              <p>
                Solo tramos con al menos 100 pasos medidos en 4 días distintos. No cuentan saltos de más de 15 min en un
                solo tramo, que suelen ser una incidencia o un dato erróneo.
              </p>
            </>
          }
        >
          Dónde se acumula el retraso
        </Heading>
        <p className="pp-hint">Tramos entre dos estaciones seguidas en los que los trenes más tiempo pierden, de media.</p>
        {report.segments.length ? (
          <ol className="pp-trains">
            {report.segments.map((s) => {
              const gain = (s.avgGainSec / 60).toLocaleString('es-ES', { maximumFractionDigits: 1 });
              return (
                <li key={`${s.network ?? ''}|${s.from}|${s.to}`} className="pp-train">
                  <div className="pp-train-main">
                    <span className="pp-chips">
                      {s.lines.map((l) => (
                        <LineChip key={l.name} line={l} small />
                      ))}
                      {s.network && <NetworkTag name={s.network} />}
                    </span>
                    <span className="pp-route">
                      {s.from} → {s.to}
                    </span>
                  </div>
                  <div className="pp-train-side">
                    <Tip
                      className="pp-gain tip-text"
                      tip={
                        <>
                          <strong>+{gain} min de media en este tramo</strong>
                          <p>
                            Es lo que crece el retraso de un tren entre {s.from} y {s.to}: uno que pasa por {s.from} con
                            +2 min suele llegar a {s.to} con unos +{(2 + s.avgGainSec / 60).toLocaleString('es-ES', { maximumFractionDigits: 1 })}.
                          </p>
                          <p>
                            Media de {num(s.runs)} pasos de trenes de {s.lines.map((l) => l.name).join(', ')}.
                          </p>
                        </>
                      }
                    >
                      +{gain} min
                    </Tip>
                    <Tip
                      className="pp-note tip-text"
                      tip={
                        <p>
                          {num(s.runs)} veces que un tren pasó por {s.from} y {s.to} con datos de Renfe en las dos. Cada
                          tren cuenta una vez por día que circuló.
                        </p>
                      }
                    >
                      {num(s.runs)} trenes medidos
                    </Tip>
                  </div>
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="pp-empty">Aún no hay tramos con datos suficientes.</p>
        )}
      </section>
    </>
  );
}

/** Tooltip de una hora de salida de una línea. */
function HourTip({ line, hour: h }: { line: string; hour: PunctualityLine['hours'][number] }) {
  return (
    <>
      <strong>
        {line}: trenes que salen de su origen de {h.hour} a {h.hour + 1} h
      </strong>
      <p>
        {num(h.punctual)} de {num(h.runs)} llegaron puntuales ({pct(h.punctualShare)}).
      </p>
      <p>
        La mitad llegó {atMost(h.medianDelaySec)}; 9 de cada 10, {atMost(h.p90DelaySec)}.
      </p>
    </>
  );
}

/** Tooltip de un viaje concreto. */
function RunTip({ line, run: v }: { line: string; run: PunctualityRun }) {
  return (
    <>
      <strong>
        {line} · tren {v.train}
      </strong>
      <p>
        {formatWeekday(v.date)}, sale de {v.from} a las {clock(v.depTime)} hacia {v.to}.
      </p>
      <p>
        {v.status === 'cancelled'
          ? 'Renfe lo canceló.'
          : v.status === 'no_data'
            ? 'Renfe no dio ninguna señal de él: puede que no saliera o que circulara sin datos.'
            : v.delaySec == null
              ? 'Sus datos de retraso eran imposibles y no cuentan.'
              : minutes(v.delaySec)
                ? `Llegó con ${minutes(v.delaySec)} min de retraso${v.delaySec < 180 ? ' (puntual)' : ''}.`
                : 'Llegó en hora.'}
      </p>
    </>
  );
}

function LineRow({ line: l }: { line: PunctualityLine }) {
  const worst = l.hours.reduce<PunctualityLine['hours'][number] | null>(
    (w, h) => (!w || h.medianDelaySec > w.medianDelaySec ? h : w),
    null,
  );
  const cls = delayClass(minutes(l.medianDelaySec));
  const name = l.line.name;
  const discarded = l.runs - l.measured - l.fails;
  const punctualTip = (
    <>
      <strong>
        {pct(l.punctualShare)} puntuales en la {name}
      </strong>
      <p>
        {num(l.punctual)} de {num(l.measured)} trenes llegaron a su destino con menos de 3 min de retraso. Los otros{' '}
        {num(l.measured - l.punctual)} llegaron con 3 min o más.
      </p>
      <p>9 de cada 10 llegaron {atMost(l.p90DelaySec)}.</p>
    </>
  );
  return (
    <li className="pp-line">
      <div className="pp-line-head">
        <Tip
          tip={
            <>
              <strong>
                {name}
                {l.network ? ` (${l.network})` : ''}
              </strong>
              <p>
                {num(l.runs)} viajes programados en estos días (cada tren, cada día que tocaba). De ellos:
              </p>
              <ul>
                <li>{num(l.measured)} llegaron con datos de Renfe: con ellos se calcula la puntualidad.</li>
                {l.fails > 0 && <li>{num(l.fails)} cancelados o sin ninguna señal.</li>}
                {discarded > 0 && <li>{num(discarded)} con datos imposibles, que no cuentan.</li>}
              </ul>
            </>
          }
        >
          <LineChip line={l.line} />
        </Tip>
        {l.network && <NetworkTag name={l.network} />}
        <Tip className="pp-bar" tip={punctualTip}>
          <span className={`pp-bar-fill ${cls}`} style={{ width: `${Math.max(2, l.punctualShare * 100)}%` }} />
        </Tip>
        <Tip className="pp-share" tip={punctualTip}>
          {pct(l.punctualShare)}
        </Tip>
      </div>
      <div className="pp-line-meta">
        <Tip
          className="tip-text"
          tip={
            <>
              <strong>Retraso habitual: {late(l.medianDelaySec)}</strong>
              <p>
                Es la mediana: la mitad de los {num(l.measured)} trenes llegó {atMost(l.medianDelaySec)} y la otra mitad
                con más.
              </p>
              <p>9 de cada 10 llegaron {atMost(l.p90DelaySec)}.</p>
            </>
          }
        >
          Suelen llegar {late(l.medianDelaySec)}
        </Tip>
        {worst && minutes(worst.medianDelaySec) > minutes(l.medianDelaySec) && (
          <Tip className="tip-text" tip={<HourTip line={name} hour={worst} />}>
            · peor de {worst.hour} a {worst.hour + 1} h ({late(worst.medianDelaySec)})
          </Tip>
        )}
        {l.failShare >= 0.01 && (
          <Tip
            className="tip-text"
            tip={
              <>
                <strong>
                  {num(l.fails)} de {num(l.runs)} viajes
                </strong>
                <p>
                  Renfe canceló el tren o no dio ninguna señal de él: puede que no saliera o que circulara sin datos.
                  Estos viajes no cuentan en el % de puntuales.
                </p>
              </>
            }
          >
            · {pct(l.failShare)} cancelados o sin señal
          </Tip>
        )}
      </div>
      {(l.recent?.length ?? 0) > 0 && (
        <div className="pp-hours" role="img" aria-label={`Retraso de los últimos ${l.recent.length} viajes de la ${name}`}>
          {/* Huecos a la izquierda si hay menos viajes, para que el último quede siempre a la derecha. */}
          {Array.from({ length: RECENT - l.recent.length }, (_, i) => (
            <span key={`e${i}`} className="pp-hour empty" />
          ))}
          {l.recent.map((v) => (
            <Tip key={`${v.date}|${v.train}`} className={`pp-hour ${runClass(v)}`} tip={<RunTip line={name} run={v} />} />
          ))}
        </div>
      )}
    </li>
  );
}

/** Qué pasó con un tren los días que estaba en el horario. */
function TrainDays({ train: t }: { train: PunctualityTrain }) {
  const other = t.days - t.ran - t.cancelled - t.noData;
  return (
    <>
      <strong>
        Tren {t.trainNumber}: {days(t.days)} en el horario
      </strong>
      <ul>
        <li>
          {days(t.ran)} circuló con datos. Llegó puntual (menos de 3 min de retraso) {days(t.punctualDays)} de esos.
        </li>
        {t.cancelled > 0 && <li>{days(t.cancelled)} cancelado por Renfe.</li>}
        {t.noData > 0 && <li>{days(t.noData)} sin ninguna señal: no se sabe si salió.</li>}
        {other > 0 && <li>{days(other)} con datos imposibles, que no cuentan.</li>}
      </ul>
    </>
  );
}

/** Núcleo de una fila en el ranking de todos ("Rodalies" en vez del nombre largo). */
function NetworkTag({ name }: { name: string }) {
  return <span className="pp-net">{name === 'Rodalies de Catalunya' ? 'Rodalies' : name}</span>;
}

function TrainRow({ train: t, children }: { train: PunctualityTrain; children: ReactNode }) {
  return (
    <li className="pp-train">
      <div className="pp-train-main">
        <span className="pp-chips">
          <LineChip line={t.line} small />
          {t.network && <NetworkTag name={t.network} />}
          <Tip
            className="pp-number tip-text"
            tip={
              <p>
                Sale de {t.from} a las {clock(t.depTime)} según el horario y va hasta {t.to}. {t.trainNumber} es su
                número de tren en Renfe.
              </p>
            }
          >
            {clock(t.depTime)} · tren {t.trainNumber}
          </Tip>
        </span>
        <span className="pp-route">
          {t.from} → {t.to}
        </span>
      </div>
      <div className="pp-train-side">{children}</div>
    </li>
  );
}
