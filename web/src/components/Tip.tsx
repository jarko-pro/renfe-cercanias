import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Cierra el tooltip abierto: solo hay uno a la vez. */
let closeOpen: (() => void) | null = null;

/**
 * Explicación de un dato: aparece al pasar el ratón (o al enfocarlo con el teclado) y, en el
 * móvil, al tocarlo. Se pinta en el <body> para que no lo recorte ningún contenedor.
 */
export function Tip({ tip, className, children }: { tip: ReactNode; className?: string; children?: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const bubble = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; below: boolean } | null>(null);
  const touch = useRef(false);

  const show = () => {
    if (closeOpen && closeOpen !== hide) closeOpen();
    closeOpen = hide;
    setOpen(true);
  };
  function hide() {
    if (closeOpen === hide) closeOpen = null;
    setOpen(false);
    setPos(null);
  }

  // Colocación: encima del elemento (debajo si no cabe), sin salirse por los lados.
  useLayoutEffect(() => {
    if (!open || !ref.current || !bubble.current) return;
    const r = ref.current.getBoundingClientRect();
    const b = bubble.current.getBoundingClientRect();
    const margin = 8;
    const left = Math.min(Math.max(margin, r.left + r.width / 2 - b.width / 2), window.innerWidth - b.width - margin);
    const below = r.top - b.height - margin < 0;
    setPos({ left, top: below ? r.bottom + 6 : r.top - b.height - 6, below });
  }, [open]);

  // En el móvil se cierra al tocar fuera; con cualquier scroll, siempre.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) hide();
    };
    const close = () => hide();
    document.addEventListener('pointerdown', outside);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  return (
    <span
      ref={ref}
      className={`tip-target${className ? ` ${className}` : ''}`}
      tabIndex={0}
      onPointerDown={(e) => (touch.current = e.pointerType !== 'mouse')}
      onPointerEnter={(e) => e.pointerType === 'mouse' && show()}
      onPointerLeave={(e) => e.pointerType === 'mouse' && hide()}
      onClick={() => touch.current && (open ? hide() : show())}
      onFocus={() => !touch.current && show()}
      onBlur={hide}
      onKeyDown={(e) => e.key === 'Escape' && hide()}
    >
      {children}
      {open &&
        createPortal(
          <div
            ref={bubble}
            role="tooltip"
            className={`tip${pos?.below ? ' below' : ''}`}
            style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}
          >
            {tip}
          </div>,
          document.body,
        )}
    </span>
  );
}
