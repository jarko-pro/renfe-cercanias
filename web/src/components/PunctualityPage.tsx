import { slugify, type PunctualityLine, type PunctualityReport, type PunctualityTrain } from '@renfe/shared';
import { useEffect, useState, type ReactNode } from 'react';
import { ApiError, fetchPunctuality, isAbort } from '../lib/api';
import { track } from '../lib/analytics';
import { delayClass } from '../lib/text';
import { LineChip } from './LineChip';

/** Ranking de todos los núcleos juntos: lo que se ve al abrir la página. */
const ALL = 'todos';
/** En el ranking de todos, las líneas que se ven antes de pulsar "Ver todas". */
const ALL_LINES_SHOWN = 10;

const minutes = (sec: number) => Math.max(0, Math.round(sec / 60));
const pct = (share: number) => `${Math.round(share * 100)} %`;
const dayFmt = new Intl.DateTimeFormat('es-ES', { day: 'numeric', month: 'short', timeZone: 'UTC' });
const formatDay = (iso: string) => dayFmt.format(new Date(`${iso}T12:00:00Z`));
/** Segundos desde el inicio del día de servicio -> "08:15". */
const clock = (sec: number) => {
  const m = Math.floor(sec / 60) % (24 * 60);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};
/** "+6 min", "en hora" (menos de 1 min). */
const late = (sec: number) => (minutes(sec) ? `+${minutes(sec)} min` : 'en hora');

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
              {report.days} días con datos, del {formatDay(report.from)} al {formatDay(report.to)}, sin contar los de
              huelga. <strong>Puntual</strong> = llega a su destino con menos de 3 min de retraso.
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

function Report({ report }: { report: PunctualityReport }) {
  const all = report.network === ALL;
  const [showAll, setShowAll] = useState(false);
  const lines = all && !showAll ? report.lines.slice(0, ALL_LINES_SHOWN) : report.lines;
  // Todas las líneas comparten la misma tira de horas, para poder compararlas en vertical.
  const hours = report.lines.flatMap((l) => l.hours.map((h) => h.hour));
  const first = Math.min(...hours);
  const last = Math.max(...hours);
  const range = hours.length ? Array.from({ length: last - first + 1 }, (_, i) => first + i) : [];

  return (
    <>
      <section className="pp-section">
        <h2>Líneas</h2>
        <p className="pp-hint">
          De peor a mejor{all ? ', las de todos los núcleos juntas' : ''}. Cada cuadradito es una hora de salida, del
          verde al rojo según cuánto suelen llegar tarde los trenes que salen a esa hora.
        </p>
        <ul className="pp-lines">
          {lines.map((l) => (
            <LineRow key={`${l.network ?? ''}|${l.line.name}`} line={l} range={range} />
          ))}
        </ul>
        {range.length > 0 && (
          <div className="pp-hours-axis" aria-hidden="true">
            <span>{first} h</span>
            <span>{last} h</span>
          </div>
        )}
        {lines.length < report.lines.length && (
          <button type="button" className="pp-more" onClick={() => setShowAll(true)}>
            Ver las {report.lines.length} líneas
          </button>
        )}
      </section>

      <section className="pp-section">
        <h2>Trenes que más tardan</h2>
        <p className="pp-hint">Con cuánto retraso suelen llegar a su destino (la mediana de los días que circularon).</p>
        {report.slowest.length ? (
          <ol className="pp-trains">
            {report.slowest.map((t) => (
              <TrainRow key={`${t.network ?? ''}|${t.trainNumber}`} train={t}>
                <span className={`badge live ${delayClass(minutes(t.medianDelaySec))}`}>
                  <span className="dot" />
                  {late(t.medianDelaySec)}
                </span>
                <span className="pp-note">
                  puntual {t.punctualDays} de {t.ran} días
                </span>
              </TrainRow>
            ))}
          </ol>
        ) : (
          <p className="pp-empty">Ningún tren llega tarde de forma habitual.</p>
        )}
      </section>

      <section className="pp-section">
        <h2>Trenes que más fallan</h2>
        <p className="pp-hint">
          Días que Renfe lo canceló, no dio ninguna señal de él o lo dejó parado en su origen hasta quitarlo (puede
          que no saliera o que circulara sin datos). No salen los que casi nunca circulan, como los suprimidos por obras.
        </p>
        {report.failing.length ? (
          <ol className="pp-trains">
            {report.failing.map((t) => (
              <TrainRow key={`${t.network ?? ''}|${t.trainNumber}`} train={t}>
                <span className="badge unconfirmed">
                  {t.cancelled + t.noData} de {t.days} días
                </span>
                <span className="pp-note">
                  {[t.cancelled && `${t.cancelled} ${t.cancelled === 1 ? "cancelado" : "cancelados"}`, t.noData && `${t.noData} sin señal`]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </TrainRow>
            ))}
          </ol>
        ) : (
          <p className="pp-empty">Ningún tren ha fallado más de un día.</p>
        )}
      </section>

      <section className="pp-section">
        <h2>Dónde se acumula el retraso</h2>
        <p className="pp-hint">Tramos entre dos estaciones seguidas en los que los trenes más tiempo pierden, de media.</p>
        {report.segments.length ? (
          <ol className="pp-trains">
            {report.segments.map((s) => (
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
                  <span className="pp-gain">+{(s.avgGainSec / 60).toLocaleString('es-ES', { maximumFractionDigits: 1 })} min</span>
                  <span className="pp-note">{s.runs.toLocaleString('es-ES')} trenes medidos</span>
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="pp-empty">Aún no hay tramos con datos suficientes.</p>
        )}
      </section>
    </>
  );
}

function LineRow({ line: l, range }: { line: PunctualityLine; range: number[] }) {
  const byHour = new Map(l.hours.map((h) => [h.hour, h]));
  const worst = l.hours.reduce<PunctualityLine['hours'][number] | null>(
    (w, h) => (!w || h.medianDelaySec > w.medianDelaySec ? h : w),
    null,
  );
  const cls = delayClass(minutes(l.medianDelaySec));
  return (
    <li className="pp-line">
      <div className="pp-line-head">
        <LineChip line={l.line} />
        {l.network && <NetworkTag name={l.network} />}
        <div className="pp-bar" title={`${pct(l.punctualShare)} de ${l.runs} trenes llegan puntuales`}>
          <span className={`pp-bar-fill ${cls}`} style={{ width: `${Math.max(2, l.punctualShare * 100)}%` }} />
        </div>
        <span className="pp-share">{pct(l.punctualShare)}</span>
      </div>
      <div className="pp-line-meta">
        <span>Suelen llegar {late(l.medianDelaySec)}</span>
        {worst && minutes(worst.medianDelaySec) > minutes(l.medianDelaySec) && (
          <span>
            · peor de {worst.hour} a {worst.hour + 1} h ({late(worst.medianDelaySec)})
          </span>
        )}
        {l.failShare >= 0.01 && <span>· {pct(l.failShare)} cancelados o sin señal</span>}
      </div>
      {range.length > 0 && (
        <div className="pp-hours" role="img" aria-label={`Retraso habitual de la ${l.line.name} por hora de salida`}>
          {range.map((hour) => {
            const h = byHour.get(hour);
            return (
              <span
                key={hour}
                className={`pp-hour${h ? ` ${delayClass(minutes(h.medianDelaySec))}` : ' none'}`}
                title={
                  h
                    ? `De ${hour} a ${hour + 1} h: suelen llegar ${late(h.medianDelaySec)}, ${pct(h.punctualShare)} puntuales (${h.runs} trenes)`
                    : `De ${hour} a ${hour + 1} h: sin datos suficientes`
                }
              />
            );
          })}
        </div>
      )}
    </li>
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
          <span className="pp-number">
            {clock(t.depTime)} · tren {t.trainNumber}
          </span>
        </span>
        <span className="pp-route">
          {t.from} → {t.to}
        </span>
      </div>
      <div className="pp-train-side">{children}</div>
    </li>
  );
}
