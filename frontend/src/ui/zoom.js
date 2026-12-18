/**
 * The whole app is drawn smaller on wide screens (html.app-compact, see
 * theme/global.css) so more fits. With CSS zoom, getBoundingClientRect and
 * mouse positions are in screen pixels, while styles and canvas sizes are in
 * the app's own (unzoomed) pixels: divide by this to convert.
 */
export function zoomFactor() {
  if (typeof document === 'undefined') return 1;
  const z = parseFloat(getComputedStyle(document.documentElement).zoom);
  return z > 0 ? z : 1;
}
