import 'leaflet/dist/leaflet.css';
import { lazy, StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initAnalytics } from './lib/analytics';
import './styles.css';

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js').catch(() => {
    /* no es imprescindible: la web funciona igual sin él */
  });
}

initAnalytics();

// La página de puntualidad va en su propio trozo de JS: la app del mapa no la carga.
const PunctualityPage = lazy(() =>
  import('./components/PunctualityPage').then((m) => ({ default: m.PunctualityPage })),
);
const isPunctuality = /^\/puntualidad\/?$/.test(location.pathname);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {isPunctuality ? (
      <Suspense fallback={null}>
        <PunctualityPage />
      </Suspense>
    ) : (
      <App />
    )}
  </StrictMode>,
);
