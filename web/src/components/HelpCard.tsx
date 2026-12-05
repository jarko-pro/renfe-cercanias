import { BUS_FEEDS } from '@renfe/shared';
import type { TransportMode } from '../lib/mode';
import { CALENDAR } from './icons';

/** Mismo icono que en las filas del panel: el tren se puede seguir en el mapa. */
const PIN = (
  <svg className="live-pin" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
    <path
      fill="currentColor"
      d="M12 2a7 7 0 0 0-7 7c0 5.2 7 13 7 13s7-7.8 7-13a7 7 0 0 0-7-7Zm0 9.5a2.5 2.5 0 1 1 0-5 2.5 2.5 0 0 1 0 5Z"
    />
  </svg>
);

/**
 * Ayuda corta (botón "?" del buscador). En el móvil no hay tooltips, así que es el único
 * sitio donde se explica qué significa cada etiqueta. Usa las mismas etiquetas que el panel.
 */
export function HelpCard({ mode = 'tren' }: { mode?: TransportMode }) {
  if (mode === 'bus') return <BusHelp />;
  return (
    <div className="search-results help-card" role="dialog" aria-label="Cómo funciona">
      <h2>Cómo se usa</h2>
      <ul className="help-steps">
        <li>Toca una estación en el mapa o búscala por su nombre.</li>
        <li>También puedes buscar un tren por su número (5 cifras).</li>
        <li>
          Pulsa <span className="help-star">★</span> en una estación para tenerla a mano la próxima vez.
        </li>
        <li>
          Pulsa <span className="help-cal">{CALENDAR}</span> para ver el horario de todo el día. En los trenes que ya
          han pasado, el color dice con cuánto retraso pasaron.
        </li>
        <li>
          ¿Qué líneas y trenes van peor? Míralo en la <a href="/puntualidad/">página de puntualidad</a>.
        </li>
      </ul>

      <h2>Qué significa cada cosa</h2>
      <dl className="help-legend">
        <dt className="help-scale">
          {[
            ['d0', 'En hora'],
            ['d1', '+2'],
            ['d2', '+4'],
            ['d3', '+8'],
            ['d4', '+15'],
          ].map(([c, t]) => (
            <span key={c} className={`badge live ${c}`}>
              <span className="dot" />
              {t}
            </span>
          ))}
        </dt>
        <dd className="help-scale">Dato en tiempo real de Renfe: el tren va en hora o con esos minutos de retraso. Del verde al rojo según cuánto se retrasa.</dd>

        <dt>
          <span className="badge muted">Programado</span>
        </dt>
        <dd>Renfe no da datos en directo de este tren todavía: es la hora del horario.</dd>

        <dt>
          <span className="badge lost">+7 min · sin señal</span>
        </dt>
        <dd>Renfe ha dejado de dar datos de un tren en marcha: es el último retraso que dio. En el mapa, su última posición en gris.</dd>

        <dt>
          <span className="badge unconfirmed">Sin confirmar</span>
        </dt>
        <dd>
          Ya debería estar circulando, pero Renfe no da señal (o dejó de darla antes de que saliera de su origen). Puede ir
          con retraso, no llegar a salir o estar cancelado.
        </dd>

        <dt>
          <span className="punctuality">
            <span className="pdot d3" aria-hidden="true" />
            Suele ir 8 min tarde
          </span>
        </dt>
        <dd>Al seguir un tren: cómo suele llegar a esa estación, según los últimos días. El color, como el del retraso.</dd>

        <dt>
          <span className="ptag">
            <span className="pdot d1" aria-hidden="true" />
            80 % puntual
          </span>
        </dt>
        <dd>
          En la lista: de los últimos días, en cuántos llegó ese tren a esta estación con menos de 3 min de retraso. Si no
          cabe, solo el porcentaje. El color es el de su retraso habitual.
        </dd>

        <dt>{PIN}</dt>
        <dd>Toca el tren para seguirlo en el mapa.</dd>

        <dt>
          <span className="badge platform">Vía 3</span>
        </dt>
        <dd>Vía por la que entra el tren, cuando Renfe la da.</dd>

        <dt>⚠ Avisos</dt>
        <dd>Incidencias de Renfe que afectan a la estación.</dd>

        <dt>
          <span className="help-grey">En gris</span>
        </dt>
        <dd>Hace rato que no llegan datos nuevos. Revisa tu conexión.</dd>
      </dl>

      <p className="help-foot">
        Datos abiertos de Renfe, actualizados cada 30 s. No es una app oficial de Renfe.{' '}
        <a href="/privacidad.html" target="_blank" rel="noopener">Privacidad</a>
      </p>
    </div>
  );
}

/** Ayuda del modo autobús: menos etiquetas, porque la red solo da cuánto falta. */
function BusHelp() {
  const cities = BUS_FEEDS.map((f) => f.city).join(', ');
  return (
    <div className="search-results help-card" role="dialog" aria-label="Cómo funciona">
      <h2>Cómo se usa</h2>
      <ul className="help-steps">
        <li>Toca una parada en el mapa o búscala por su nombre, su calle o el número que pone en la marquesina.</li>
        <li>
          Pulsa <span className="help-star">★</span> en una parada para tenerla a mano la próxima vez.
        </li>
        <li>Con el botón del tren, a la izquierda del buscador, vuelves a los trenes de Cercanías.</li>
      </ul>

      <h2>Qué significa cada cosa</h2>
      <dl className="help-legend">
        <dt>
          <strong>6</strong> min
        </dt>
        <dd>Lo que le falta al próximo autobús de esa línea, en tiempo real. «Llegando»: está a punto de pasar.</dd>

        <dt>siguiente en 18 min</dt>
        <dd>El autobús que viene detrás, de la misma línea y con el mismo destino.</dd>

        <dt>a 1,2 km</dt>
        <dd>Lo que le queda por recorrer hasta la parada.</dd>

        <dt>Sin autobuses ahora</dt>
        <dd>Líneas que paran aquí pero no tienen ningún autobús en camino (por ejemplo, fuera de su horario).</dd>

        <dt>
          <span className="help-grey">En gris</span>
        </dt>
        <dd>Hace rato que no llegan datos nuevos. Revisa tu conexión.</dd>
      </dl>

      <p className="help-foot">
        Por ahora, autobuses urbanos de {cities}. Datos abiertos de{' '}
        {BUS_FEEDS.map((f, i) => (
          <span key={f.id}>
            {i > 0 && ', '}
            <a href={f.sourceUrl} target="_blank" rel="noopener">
              {f.source}
            </a>
          </span>
        ))}
        , actualizados cada 30 s. No es una app oficial.{' '}
        <a href="/privacidad.html" target="_blank" rel="noopener">
          Privacidad
        </a>
      </p>
    </div>
  );
}
