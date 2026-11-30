import { BUS_FEEDS, parseBusStopId, type Line } from '@renfe/shared';
import L from 'leaflet';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Circle, CircleMarker, MapContainer, Marker, Pane, Polyline, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import type { TransportMode } from '../lib/mode';
import { BUS_PATH } from './icons';

/** Lo que el mapa necesita de una estación de tren o una parada de autobús. */
export interface MapStop {
  id: string;
  name: string;
  lat: number;
  lon: number;
  lines: Line[];
}

/** Un autobús que viene hacia la parada abierta, donde está ahora. */
export interface BusVehicle {
  id: string;
  lat: number;
  lon: number;
  line: Line;
  headsign: string;
}

export interface TrainPosition {
  tripId: string;
  lat: number;
  lon: number;
  /** Color de la línea, hex sin '#'. */
  color: string;
  /** Sin datos nuevos hace rato (p. ej. sin conexión): se pinta en gris. */
  stale?: boolean;
}

interface Props {
  mode: TransportMode;
  stops: MapStop[];
  selectedId: string | null;
  favoriteIds: string[];
  /** Parada a la que volar (cambia la referencia para volver a centrar). */
  focus: { lat: number; lon: number; zoom?: number; key: number } | null;
  onSelect: (stop: MapStop) => void;
  /** Tren que se está siguiendo, si lo hay. */
  train: TrainPosition | null;
  /** Trazado del tren seguido, de origen a destino. */
  route: { path: [number, number][]; color: string } | null;
  /** Autobuses que vienen a la parada abierta. */
  buses?: BusVehicle[];
  /** Autobús elegido en el panel: se encuadra con la parada (cambia `key` para repetir). */
  busFocus?: { vehicle: BusVehicle; key: number } | null;
}

const SPAIN: [number, number] = [40.2, -3.7];
/** Cada modo recuerda su propia vista: los trenes en España entera, los buses en su ciudad. */
const VIEW_KEYS: Record<TransportMode, string> = { tren: 'renfe:view:v1', bus: 'renfe:view:bus:v1' };
/** En modo bus, por debajo de este zoom se ve una burbuja por ciudad en vez de sus paradas. */
const BUS_MIN_ZOOM = 12;
/** Más paradas que esto en pantalla (Madrid entera) irían lentas en el móvil: se ve la burbuja. */
const BUS_MAX_VISIBLE = 1200;
/**
 * Todas las paradas de bus del mismo color: tienen muchas líneas y el color de una confundiría.
 * Verde: el azul se confundía con otros puntos del mapa (tu ubicación, el metro). Contraste
 * WCAG ≥ 3:1 (gráficos) con todo lo que hay debajo: fondo 4,5, parques 4,0, calles 3,8, edificios 3,4.
 */
const BUS_COLOR = '#1e7d32';

/** Última vista del mapa guardada en el dispositivo; si no hay, España entera (o la única ciudad con buses). */
type View = { center: [number, number]; zoom: number } | { bounds: L.LatLngBoundsExpression };

function initialView(mode: TransportMode): View {
  try {
    const v = JSON.parse(localStorage.getItem(VIEW_KEYS[mode]) ?? 'null');
    if (v && Number.isFinite(v.lat) && Number.isFinite(v.lon) && Number.isFinite(v.zoom)) {
      return { center: [v.lat, v.lon], zoom: v.zoom };
    }
  } catch {
    /* sin almacenamiento o dato corrupto */
  }
  if (mode === 'bus' && BUS_FEEDS.length === 1) return { center: BUS_FEEDS[0].center, zoom: BUS_FEEDS[0].zoom };
  // Varias ciudades: que se vean todas, también en un móvil estrecho (Barcelona se salía).
  if (mode === 'bus') return { bounds: BUS_FEEDS.map((f) => f.center) };
  return { center: SPAIN, zoom: 6 };
}

/** Guarda la vista cada vez que el mapa se para, para abrir ahí la próxima vez. */
function RememberView({ storageKey }: { storageKey: string }) {
  const map = useMapEvents({
    moveend: () => {
      const c = map.getCenter();
      try {
        localStorage.setItem(storageKey, JSON.stringify({ lat: c.lat, lon: c.lng, zoom: map.getZoom() }));
      } catch {
        /* modo privado: no se recuerda */
      }
    },
  });
  return null;
}

/**
 * Centro que deja el punto en la parte del mapa que se ve: en el móvil el panel tapa la parte de
 * abajo (hasta el 58 % de la altura) y arriba está el buscador; en escritorio el panel va a la izquierda.
 */
function visibleCenter(map: L.Map, at: L.LatLngExpression, zoom: number): L.LatLng {
  const target = L.latLng(at);
  const panel = document.querySelector('.panel');
  if (!panel) return target;
  const { y: h } = map.getSize();
  const offset =
    window.innerWidth <= 640
      ? L.point(0, h / 2 - (90 + h * 0.42) / 2)
      : L.point(-panel.getBoundingClientRect().right / 2, 0);
  return map.unproject(map.project(target, zoom).add(offset), zoom);
}

function FlyTo({ focus }: { focus: Props['focus'] }) {
  const map = useMap();
  useEffect(() => {
    if (!focus) return;
    const zoom = Math.max(map.getZoom(), focus.zoom ?? 14);
    map.flyTo(visibleCenter(map, [focus.lat, focus.lon], zoom), zoom, { duration: 0.8 });
  }, [focus, map]);
  return null;
}

/** Silueta de tren de cercanías vista de frente (blanca sobre el color de la línea). */
const TRAIN_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">' +
  '<path fill="#fff" d="M12 2C8 2 5 2.5 5 6v9.5A3.5 3.5 0 0 0 8.5 19L7 20.5v.5h2.2l2-2h1.6l2 2H17v-.5L15.5 19a3.5 3.5 0 0 0 3.5-3.5V6c0-3.5-3-4-7-4Zm-5 5h4.2v4H7V7Zm5.8 0H17v4h-4.2V7ZM8.5 14a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Zm7 0a1.5 1.5 0 1 1 0 3 1.5 1.5 0 0 1 0-3Z"/>' +
  '</svg>';

/** Tiempo que tarda el marcador en deslizarse hasta la nueva posición. */
const GLIDE_MS = 2_000;

/**
 * Tren seguido: un punto del color de su línea con un pulso. Entre posiciones (llegan cada
 * ~30 s) se desliza en línea recta en vez de saltar.
 */
function TrainMarker({ train }: { train: TrainPosition }) {
  const ref = useRef<L.Marker>(null);
  const shown = useRef<[number, number]>([train.lat, train.lon]);
  const icon = useMemo(
    () =>
      L.divIcon({
        className: `train-marker${train.stale ? ' stale' : ''}`,
        html: `<span style="--line:#${train.color}">${TRAIN_SVG}</span>`,
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      }),
    [train.color, train.stale],
  );

  useEffect(() => {
    const marker = ref.current;
    if (!marker) return;
    const [fromLat, fromLon] = shown.current;
    const { lat, lon } = train;
    if (fromLat === lat && fromLon === lon) return;
    const t0 = performance.now();
    let frame = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / GLIDE_MS);
      const e = k * (2 - k); // frena al final
      shown.current = [fromLat + (lat - fromLat) * e, fromLon + (lon - fromLon) * e];
      marker.setLatLng(shown.current);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [train.lat, train.lon]);

  return (
    <Marker ref={ref} position={shown.current} icon={icon} keyboard={false} interactive={false} zIndexOffset={1000} />
  );
}

/**
 * Autobús seguido: una pastilla oscura con el número de su línea. Como el tren, entre
 * posiciones (cada ~30 s) se desliza en vez de saltar.
 */
function BusMarker({ bus }: { bus: BusVehicle }) {
  const ref = useRef<L.Marker>(null);
  const shown = useRef<[number, number]>([bus.lat, bus.lon]);
  const icon = useMemo(() => {
    const name = bus.line.name.replace(/[<>&"]/g, '');
    // Pastilla oscura con el icono de bus y el número de línea.
    return L.divIcon({
      className: 'bus-marker',
      html: `<span><svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="${BUS_PATH}"/></svg>${name}</span>`,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
    });
  }, [bus.line]);

  useEffect(() => {
    const marker = ref.current;
    if (!marker) return;
    const [fromLat, fromLon] = shown.current;
    const { lat, lon } = bus;
    if (fromLat === lat && fromLon === lon) return;
    const t0 = performance.now();
    let frame = 0;
    const step = (t: number) => {
      const k = Math.min(1, (t - t0) / GLIDE_MS);
      const e = k * (2 - k);
      shown.current = [fromLat + (lat - fromLat) * e, fromLon + (lon - fromLon) * e];
      marker.setLatLng(shown.current);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [bus.lat, bus.lon]);

  return (
    <Marker
      ref={ref}
      position={shown.current}
      icon={icon}
      keyboard={false}
      interactive={false}
      zIndexOffset={1000}
    />
  );
}

/** Al tocar un autobús en el panel, encuadra la parada y ese autobús. */
function FitBus({ focus, stop }: { focus: Props['busFocus']; stop: MapStop | undefined }) {
  const map = useMap();
  useEffect(() => {
    if (!focus || !stop) return;
    const { lat, lon } = focus.vehicle;
    // Deja libre lo que tapa el panel: lo de abajo en el móvil (mide lo que ocupa), la izquierda en escritorio.
    const mobile = window.innerWidth <= 640;
    const panelTop = document.querySelector('.bus-panel')?.getBoundingClientRect().top ?? window.innerHeight * 0.45;
    const below = Math.max(120, Math.round(window.innerHeight - panelTop + 40));
    map.flyToBounds(
      [
        [stop.lat, stop.lon],
        [lat, lon],
      ],
      {
        paddingTopLeft: mobile ? [40, 90] : [420, 40],
        paddingBottomRight: mobile ? [40, below] : [40, 40],
        maxZoom: 16,
        duration: 0.8,
      },
    );
  }, [focus?.key]);
  return null;
}

/** Tramo del trazado que le queda al tren: desde el punto más cercano a él hasta el destino. */
function aheadOf(path: [number, number][], train: TrainPosition | null): [number, number][] {
  if (!train) return path;
  let best = 0;
  let bestD = Infinity;
  const k = Math.cos((train.lat * Math.PI) / 180);
  path.forEach(([lat, lon], i) => {
    const d = (lat - train.lat) ** 2 + ((lon - train.lon) * k) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  });
  return [[train.lat, train.lon], ...path.slice(best + 1)];
}

/** Al empezar a seguir un tren, encuadra la estación y el tren (una sola vez por tren). */
function FitTrain({ train, stop }: { train: TrainPosition | null; stop: MapStop | undefined }) {
  const map = useMap();
  const fitted = useRef<string | null>(null);
  useEffect(() => {
    if (!train) {
      fitted.current = null;
      return;
    }
    if (!stop || fitted.current === train.tripId) return;
    fitted.current = train.tripId;
    // Deja libre la zona que tapa el panel: abajo en el móvil, a la izquierda en escritorio.
    const mobile = window.innerWidth <= 640;
    map.flyToBounds(
      [
        [stop.lat, stop.lon],
        [train.lat, train.lon],
      ],
      {
        paddingTopLeft: mobile ? [40, 90] : [420, 40],
        // En el móvil el panel se reduce a la fila del tren seguido (unos 130 px).
        paddingBottomRight: mobile ? [40, 190] : [40, 40],
        maxZoom: 15,
        duration: 0.8,
      },
    );
  }, [train, stop, map]);
  return null;
}

/** Distancia (px) a la que un clic o un toque cuenta como sobre una estación. */
const HIT_MOUSE = 14;
const HIT_TOUCH = 22;
/** Margen (px) alrededor del nombre que sigue contando como "encima", para llegar a él sin que se cierre. */
const TIP_MARGIN = 10;
/** Tiempo de gracia antes de cerrar el nombre al salir de la zona. */
const TIP_HIDE_MS = 250;

/**
 * Clics y nombre de las estaciones. En lugar de que cada punto detecte el clic con su tamaño
 * visible (muy pequeño en el móvil), se busca la estación más cercana dentro de un radio amplio:
 * si dos puntos se solapan, gana el más cercano al dedo. El nombre (al pasar el ratón) también se
 * puede pulsar, pero siempre después de los puntos: si el clic cae sobre un punto, gana el punto.
 */
function StopHits({ stops, onSelect }: { stops: MapStop[]; onSelect: (stop: MapStop) => void }) {
  const map = useMap();
  const tooltip = useRef<L.Tooltip | null>(null);
  const hovered = useRef<MapStop | null>(null);
  const stopsRef = useRef(stops);
  stopsRef.current = stops;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  useEffect(() => {
    const coarse = window.matchMedia('(pointer: coarse)');
    const container = map.getContainer();
    // interactive: el nombre recibe sus propios clics (y muestra la mano), en vez de depender de que
    // el clic lo atraviese hasta el mapa.
    const tip = L.tooltip({ direction: 'top', offset: [0, -6], opacity: 0.9, interactive: true });
    tooltip.current = tip;

    /** Estación más cercana al punto (coordenadas del contenedor), dentro del radio. */
    const nearest = (p: L.Point, radius: number): MapStop | null => {
      let best: MapStop | null = null;
      let bestD = radius * radius;
      const b = map.getBounds().pad(0.05);
      for (const s of stopsRef.current) {
        if (!b.contains([s.lat, s.lon])) continue;
        const q = map.latLngToContainerPoint([s.lat, s.lon]);
        const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
        if (d <= bestD) {
          bestD = d;
          best = s;
        }
      }
      return best;
    };

    /**
     * ¿Está el puntero encima del nombre que se está mostrando? La zona va desde el nombre hasta
     * su punto (más un margen), para no dejar un hueco entre los dos al subir en diagonal.
     */
    const overTooltip = (e: MouseEvent): boolean => {
      const el = map.hasLayer(tip) ? tip.getElement() : null;
      const s = hovered.current;
      if (!el || !s) return false;
      const r = el.getBoundingClientRect();
      const c = container.getBoundingClientRect();
      const dotY = c.top + map.latLngToContainerPoint([s.lat, s.lon]).y;
      return (
        e.clientX >= r.left - TIP_MARGIN &&
        e.clientX <= r.right + TIP_MARGIN &&
        e.clientY >= r.top - TIP_MARGIN &&
        e.clientY <= Math.max(r.bottom, dotY) + TIP_MARGIN
      );
    };

    let hideTimer = 0;
    const show = (s: MapStop | null) => {
      if (s) {
        clearTimeout(hideTimer);
        hideTimer = 0;
        if (s === hovered.current) return;
        hovered.current = s;
        tip.setLatLng([s.lat, s.lon]).setContent(s.name).addTo(map);
      } else if (hovered.current && !hideTimer) {
        hideTimer = window.setTimeout(() => {
          hideTimer = 0;
          hovered.current = null;
          tip.remove();
        }, TIP_HIDE_MS);
      }
    };
    const hideNow = () => {
      clearTimeout(hideTimer);
      hideTimer = 0;
      hovered.current = null;
      tip.remove();
    };

    let frame = 0;
    const onMove = (ev: L.LeafletMouseEvent) => {
      const e = ev.originalEvent;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const s = nearest(ev.containerPoint, HIT_MOUSE);
        // Sin punto cerca, el nombre que ya está a la vista se mantiene mientras el ratón esté encima.
        const keep = !s && hovered.current && overTooltip(e) ? hovered.current : s;
        show(keep);
        container.style.cursor = keep ? 'pointer' : '';
      });
    };

    const onClick = (ev: L.LeafletMouseEvent) => {
      const s = nearest(ev.containerPoint, coarse.matches ? HIT_TOUCH : HIT_MOUSE);
      if (s) return onSelectRef.current(s);
      if (hovered.current && overTooltip(ev.originalEvent)) onSelectRef.current(hovered.current);
    };

    // Clic sobre el nombre: si debajo hay un punto, gana el punto; si no, la estación del nombre.
    const onTipClick = (e: MouseEvent) => {
      L.DomEvent.stop(e); // que no llegue también al mapa (abriría dos veces)
      const s = nearest(map.mouseEventToContainerPoint(e), coarse.matches ? HIT_TOUCH : HIT_MOUSE);
      const pick = s ?? hovered.current;
      if (pick) onSelectRef.current(pick);
    };
    // El elemento del nombre se crea la primera vez que se muestra; se engancha entonces.
    const onTipOpen = () => {
      const el = tip.getElement();
      if (!el || (el as HTMLElement & { _hits?: boolean })._hits) return;
      (el as HTMLElement & { _hits?: boolean })._hits = true;
      L.DomEvent.disableClickPropagation(el);
      L.DomEvent.on(el, 'click', onTipClick as L.DomEvent.EventHandlerFn);
    };
    tip.on('add', onTipOpen);

    const onOut = () => {
      hideNow();
      container.style.cursor = '';
    };

    map.on('mousemove', onMove);
    map.on('click', onClick);
    map.on('mouseout movestart zoomstart', onOut);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(hideTimer);
      map.off('mousemove', onMove);
      map.off('click', onClick);
      map.off('mouseout movestart zoomstart', onOut);
      tip.off('add', onTipOpen);
      const el = tip.getElement();
      if (el) L.DomEvent.off(el, 'click', onTipClick as L.DomEvent.EventHandlerFn);
      tip.remove();
    };
  }, [map]);

  // Si cambia la lista (p. ej. al llegar del servidor), el nombre mostrado puede ser de otra copia.
  useEffect(() => {
    hovered.current = null;
    tooltip.current?.remove();
  }, [stops]);

  return null;
}

/** Burbuja de una ciudad con autobuses (modo bus, mapa alejado): al tocarla se acerca a ella. */
function cityIcon(city: string) {
  return L.divIcon({
    className: 'city-marker',
    html:
      `<span class="city-bubble"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">` +
      `<path fill="currentColor" d="${BUS_PATH}"/></svg>${city}</span>`,
    iconSize: [140, 36],
    iconAnchor: [70, 18],
  });
}

const HALO_PANE = 'bus-halo';

/**
 * Capa del halo de las paradas de bus, debajo de los puntos. La transparencia es de la capa entera y
 * no de cada círculo: así, donde se solapan varios halos no se forma una mancha oscura. Se crea una
 * vez y se queda: con <Pane>, cada desmontaje (alejar, cambiar a trenes) dejaría un lienzo huérfano.
 */
function ensureHaloPane(map: L.Map) {
  if (map.getPane(HALO_PANE)) return;
  const { style } = map.createPane(HALO_PANE);
  style.zIndex = '395';
  style.opacity = '0.3';
  style.pointerEvents = 'none';
}

/**
 * Paradas de autobús. Alejado, una burbuja por ciudad (miles de paradas en España no se
 * distinguirían); de cerca, solo las paradas de la zona visible.
 */
function BusLayer({
  stops,
  selectedId,
  favoriteIds,
  onSelect,
}: {
  stops: MapStop[];
  selectedId: string | null;
  favoriteIds: string[];
  onSelect: (stop: MapStop) => void;
}) {
  const map = useMap();
  ensureHaloPane(map);
  const read = () => ({ zoom: map.getZoom(), bounds: map.getBounds().pad(0.25) });
  const [view, setView] = useState(read);
  useMapEvents({ moveend: () => setView(read()) });
  const icons = useMemo(() => new Map(BUS_FEEDS.map((f) => [f.id, cityIcon(f.city)])), []);
  const visible = useMemo(
    () => (view.zoom < BUS_MIN_ZOOM ? [] : stops.filter((s) => view.bounds.contains([s.lat, s.lon]))),
    [stops, view],
  );

  if (view.zoom >= BUS_MIN_ZOOM && visible.length > BUS_MAX_VISIBLE) {
    // Una sola burbuja en el centro de lo que se ve; al tocarla, se acerca ahí mismo.
    const center = map.getCenter();
    const feed = parseBusStopId(visible[Math.floor(visible.length / 2)].id)?.feed ?? '';
    return (
      <Marker
        position={center}
        icon={icons.get(feed) ?? icons.values().next().value!}
        keyboard={false}
        eventHandlers={{ click: () => map.flyTo(center, 15, { duration: 0.8 }) }}
      />
    );
  }

  if (view.zoom < BUS_MIN_ZOOM) {
    return (
      <>
        {BUS_FEEDS.map((f) => (
          <Marker
            key={f.id}
            position={f.center}
            icon={icons.get(f.id)!}
            keyboard={false}
            eventHandlers={{ click: () => map.flyTo(f.center, f.zoom, { duration: 0.8 }) }}
          />
        ))}
      </>
    );
  }
  const base = view.zoom >= 16 ? 8 : view.zoom >= 15 ? 7 : view.zoom >= 14 ? 6 : 5;
  const halo = view.zoom >= 15 ? 6 : view.zoom >= 14 ? 4 : 3;
  const radiusOf = (s: MapStop) => (s.id === selectedId ? 12 : favoriteIds.includes(s.id) ? base + 2 : base);
  return (
    <>
      {visible.map((s) => (
        <CircleMarker
          key={`halo-${s.id}`}
          pane={HALO_PANE}
          center={[s.lat, s.lon]}
          radius={radiusOf(s) + halo}
          pathOptions={{ stroke: false, fillColor: BUS_COLOR, fillOpacity: 1 }}
          interactive={false}
        />
      ))}
      {visible.map((s) => {
        const selected = s.id === selectedId;
        return (
          <CircleMarker
            key={s.id}
            center={[s.lat, s.lon]}
            radius={radiusOf(s)}
            pathOptions={{
              color: selected ? '#111' : '#fff',
              weight: selected ? 3 : 2,
              fillColor: BUS_COLOR,
              fillOpacity: 1,
            }}
            interactive={false}
          />
        );
      })}
      <StopHits stops={visible} onSelect={onSelect} />
    </>
  );
}

function RouteLine({ path, color }: { path: [number, number][]; color: string }) {
  return (
    <>
      <Polyline positions={path} interactive={false} pathOptions={{ color: '#fff', weight: 8, opacity: 0.9 }} />
      <Polyline positions={path} interactive={false} pathOptions={{ color: `#${color}`, weight: 5, opacity: 1 }} />
    </>
  );
}

/** Tu ubicación: punto azul con un halo que late, para que no se confunda con una estación. */
const USER_ICON = L.divIcon({
  className: 'user-marker',
  // Halo y punto como dos elementos apilados (sin ::after, inset ni z-index negativo), para
  // que se vea igual en los motores antiguos que puede usar la app de Android.
  html: '<span class="user-halo"></span><span class="user-dot"></span>',
  iconSize: [22, 22],
  iconAnchor: [11, 11],
});

interface UserPosition {
  lat: number;
  lon: number;
  /** Radio de precisión del GPS en metros. */
  accuracy: number;
}

function UserMarker({ pos }: { pos: UserPosition }) {
  return (
    <>
      {/* Precisión del GPS: solo si aporta algo (ni diminuta ni enorme). */}
      {pos.accuracy > 15 && pos.accuracy < 1500 && (
        <Circle
          center={[pos.lat, pos.lon]}
          radius={pos.accuracy}
          interactive={false}
          pathOptions={{ color: '#1a73e8', weight: 1, opacity: 0.35, fillColor: '#1a73e8', fillOpacity: 0.1 }}
        />
      )}
      <Marker position={[pos.lat, pos.lon]} icon={USER_ICON} keyboard={false} interactive={false} zIndexOffset={900} />
    </>
  );
}

function LocateButton({ onLocated }: { onLocated: (pos: UserPosition) => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'error'>('idle');
  const locate = () => {
    if (!('geolocation' in navigator)) return setState('error');
    setState('busy');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setState('idle');
        onLocated({ lat: pos.coords.latitude, lon: pos.coords.longitude, accuracy: pos.coords.accuracy });
      },
      () => setState('error'),
      { enableHighAccuracy: true, timeout: 10_000 },
    );
  };
  return (
    <button
      className={`locate-btn ${state}`}
      onClick={locate}
      title={state === 'error' ? 'No se pudo obtener tu ubicación' : 'Mi ubicación'}
      aria-label="Centrar en mi ubicación"
    >
      <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
        <circle cx="12" cy="12" r="4" fill="currentColor" />
        <path d="M12 2v3M12 19v3M2 12h3M19 12h3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <circle cx="12" cy="12" r="7.5" fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
    </button>
  );
}

/** Atribución obligatoria de los datos abiertos de cada modo. */
const OSM =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> · <a href="/privacidad.html" target="_blank" rel="noopener">Privacidad</a>';
const ATTRIBUTION: Record<TransportMode, string> = {
  // Renfe exige citar la fuente ("Origen de los datos: Renfe Operadora") en sus datos abiertos.
  tren: `Origen de los datos: <a href="https://data.renfe.com/" target="_blank" rel="noopener">Renfe Operadora</a> · ${OSM}`,
  bus: `Datos: ${BUS_FEEDS.map((f) => `<a href="${f.sourceUrl}" target="_blank" rel="noopener">${f.source}</a>`).join(', ')} · ${OSM}`,
};

export function MapView({ mode, stops, selectedId, favoriteIds, focus, onSelect, train, route, buses, busFocus }: Props) {
  const selectedStop = useMemo(() => stops.find((s) => s.id === selectedId), [stops, selectedId]);
  const [userPos, setUserPos] = useState<UserPosition | null>(null);
  const [locFocus, setLocFocus] = useState<Props['focus']>(null);
  // Se lee una vez: al cambiar de modo, el mapa se monta de nuevo (key) con la vista de ese modo.
  const [view] = useState(() => initialView(mode));

  return (
    <div className="map-wrap">
      <MapContainer
        {...('bounds' in view ? { bounds: view.bounds, boundsOptions: { padding: [60, 60] } } : view)}
        preferCanvas zoomControl={false} className="map">
        <TileLayer attribution={ATTRIBUTION[mode]} url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" maxZoom={19} />
        {mode === 'bus' && (
          <BusLayer stops={stops} selectedId={selectedId} favoriteIds={favoriteIds} onSelect={onSelect} />
        )}
        {mode === 'tren' && stops.map((s) => {
          const selected = s.id === selectedId;
          const fav = favoriteIds.includes(s.id);
          return (
            <CircleMarker
              key={s.id}
              center={[s.lat, s.lon]}
              radius={selected ? 10 : fav ? 7 : 5.5}
              pathOptions={{
                color: selected ? '#111' : '#fff',
                weight: selected ? 3 : 1.5,
                fillColor: `#${s.lines[0]?.color ?? '8a0b3a'}`,
                fillOpacity: 1,
              }}
              // Los clics y el nombre los gestiona StopHits, con un área mayor que el punto.
              interactive={false}
            />
          );
        })}
        {userPos && <UserMarker pos={userPos} />}
        {route && (
          // Por debajo de las paradas (overlayPane = 400) para que se vean encima de la vía.
          <Pane name="route" style={{ zIndex: 390 }}>
            <RouteLine path={aheadOf(route.path, train)} color={route.color} />
          </Pane>
        )}
        {train && <TrainMarker key={train.tripId} train={train} />}
        {buses?.map((b) => (
          <BusMarker key={b.id} bus={b} />
        ))}
        <FitBus focus={busFocus ?? null} stop={selectedStop} />
        {mode === 'tren' && <StopHits stops={stops} onSelect={onSelect} />}
        <FitTrain train={train} stop={selectedStop} />
        <FlyTo focus={focus} />
        <FlyTo focus={locFocus} />
        <RememberView storageKey={VIEW_KEYS[mode]} />
      </MapContainer>
      <LocateButton
        onLocated={(pos) => {
          const { lat, lon } = pos;
          setUserPos(pos);
          // Bien cerca: con las paradas de bus (o en una ciudad con muchas estaciones) se ve qué hay alrededor.
          setLocFocus({ lat, lon, zoom: mode === 'bus' ? 17 : 16, key: Date.now() });
        }}
      />
    </div>
  );
}
