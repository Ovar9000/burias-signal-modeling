import { useRef, useState, type HTMLAttributes, type RefObject } from 'react';
import { isPhone } from '../../ui/phoneLayout';

/**
 * On an upright phone the side panels are sheets at the bottom of the screen. Pull the title bar up for
 * more room, or down to shrink the sheet and then put it away. Everywhere else this does nothing.
 *
 * Spread `sheet` on the panel (which needs the class `panel-sheet`) and `handle` on its title bar.
 */
export function useSheet<T extends HTMLElement>(onClose: () => void): {
  sheet: { ref: RefObject<T | null>; 'data-tall': boolean };
  handle: Pick<HTMLAttributes<HTMLElement>, 'onPointerDown'>;
} {
  const ref = useRef<T>(null);
  const [tall, setTall] = useState(false);

  const onPointerDown = (e: React.PointerEvent<HTMLElement>) => {
    const el = ref.current;
    if (!el || e.button !== 0 || !isPhone() || (e.target as Element).closest('button, input, a')) return;
    const bar = e.currentTarget;
    const startY = e.clientY;
    const startHeight = el.offsetHeight;
    const pointer = e.pointerId;
    bar.setPointerCapture(pointer);
    el.style.transition = 'none';

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId === pointer) el.style.height = `${Math.max(56, startHeight - (ev.clientY - startY))}px`;
    };
    const onEnd = (ev: PointerEvent) => {
      if (ev.pointerId !== pointer) return;
      bar.removeEventListener('pointermove', onMove);
      bar.removeEventListener('pointerup', onEnd);
      bar.removeEventListener('pointercancel', onEnd);
      el.style.transition = '';
      el.style.height = '';
      if (ev.type === 'pointercancel') return;
      const down = ev.clientY - startY;
      if (down < -36) setTall(true);
      else if (down > 48 && tall && down < startHeight * 0.55) setTall(false);
      else if (down > 48) onClose();
    };
    bar.addEventListener('pointermove', onMove);
    bar.addEventListener('pointerup', onEnd);
    bar.addEventListener('pointercancel', onEnd);
  };

  return { sheet: { ref, 'data-tall': tall }, handle: { onPointerDown } };
}
