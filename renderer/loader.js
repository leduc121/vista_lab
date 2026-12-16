// The one loading indicator of VISTA Desktop ("Swirling", after loading-ui.com). Animation lives in style.css (.rw-swirl).
// A CSS animation restarts whenever its element is re-created or re-attached: keep the node in place while loading and change only the text around it.
const svg = (tag, attrs) => { const el = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };
export function swirl(size = 24) {
  const el = svg('svg', { viewBox: '0 0 800 800', width: size, height: size, class: 'rw-swirl', 'aria-hidden': 'true' });
  el.append(svg('circle', { cx: 400, cy: 400, r: 200, fill: 'none', stroke: 'currentColor', 'stroke-linecap': 'round', 'stroke-width': size < 40 ? 90 : 50 }));
  return el;
}
/** Spinner with its text, for a section or a whole view that is loading. */
export function loading(label, size = 48) {
  const box = document.createElement('div'), text = document.createElement('p');
  box.className = 'vista-loading'; box.setAttribute('role', 'status'); text.textContent = label;
  box.append(swirl(size), text);
  return box;
}
