// src/layout.js — small screens, the height of the bars, and menus that drop down from them.

// The same condition as in app.css: phones either way up, and tablets held upright.
const SMALL = '(max-width: 900px), (max-height: 500px)';

export function isSmallScreen() {
  return window.matchMedia(SMALL).matches;
}

// The lower edge of the bars. Menus that float over the board stay below it.
export function topEdge() {
  const top = document.getElementById('top');
  return top ? top.getBoundingClientRect().bottom : 0;
}

// Side panels begin where the bars end, however tall those are just now.
export function initLayout() {
  const top = document.getElementById('top');
  if (!top) return;
  const measure = () => document.documentElement.style.setProperty('--top', `${top.offsetHeight}px`);
  measure();
  new ResizeObserver(measure).observe(top);
}

// A menu that opens from a button and closes on Escape or a press outside it. Presses
// rather than clicks: the canvas swallows the click after a touch.
export function dropDown(btn, menu, { closeOnPick = false } = {}) {
  if (!btn || !menu) return;
  const setOpen = (open) => {
    menu.classList.toggle('open', open);
    btn.setAttribute('aria-expanded', String(open));
  };
  btn.addEventListener('click', () => setOpen(!menu.classList.contains('open')));
  if (closeOnPick) menu.addEventListener('click', () => setOpen(false));
  document.addEventListener('pointerdown', (e) => {
    if (!menu.contains(e.target) && !btn.contains(e.target)) setOpen(false);
  }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setOpen(false); });
}
