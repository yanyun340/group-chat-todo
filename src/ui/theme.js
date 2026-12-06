// 双主题切换（纸白 / 牛皮纸圆形展开）与开屏动画控制

const THEME_KEY = 'group-chat-todo:theme';
const THEME_META = { paper: '#F4EFE6', kraft: '#D8C7A6' };

export function initTheme(themeToggleBtn) {
  const themeMetaEl = document.querySelector('meta[name="theme-color"]');

  function currentTheme() {
    return document.documentElement.getAttribute('data-theme') === 'kraft' ? 'kraft' : 'paper';
  }

  function reflectTheme(theme) {
    const kraft = theme === 'kraft';
    if (themeToggleBtn) {
      themeToggleBtn.setAttribute('aria-pressed', kraft ? 'true' : 'false');
      themeToggleBtn.setAttribute('title', kraft ? '切换到纸白主题' : '切换到牛皮纸主题');
    }
    if (themeMetaEl) themeMetaEl.setAttribute('content', THEME_META[theme]);
  }

  function applyTheme(theme) {
    if (theme === 'kraft') document.documentElement.setAttribute('data-theme', 'kraft');
    else document.documentElement.removeAttribute('data-theme');
    reflectTheme(theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* 隐私模式忽略 */ }
    document.dispatchEvent(new CustomEvent('themechange', { detail: { theme } }));
  }

  function toggleTheme(e) {
    const next = currentTheme() === 'kraft' ? 'paper' : 'kraft';
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    if (!document.startViewTransition || reduce) {
      applyTheme(next);
      return;
    }

    const rect = themeToggleBtn.getBoundingClientRect();
    const x = (e && e.clientX) ? e.clientX : rect.left + rect.width / 2;
    const y = (e && e.clientY) ? e.clientY : rect.top + rect.height / 2;
    const radius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y)
    );
    const ease = getComputedStyle(document.documentElement)
      .getPropertyValue('--ease-out').trim() || 'cubic-bezier(0.23, 1, 0.32, 1)';

    const transition = document.startViewTransition(() => { applyTheme(next); });
    transition.ready.then(() => {
      document.documentElement.animate(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${radius}px at ${x}px ${y}px)`
          ]
        },
        {
          duration: 420,
          easing: ease,
          pseudoElement: '::view-transition-new(root)'
        }
      );
    }).catch(() => { /* 过渡被跳过时主题已经切好 */ });
  }

  if (themeToggleBtn) themeToggleBtn.addEventListener('click', toggleTheme);
  reflectTheme(currentTheme());
}

export function initIntro() {
  const introEl = document.getElementById('intro');
  if (!introEl) return;

  const root = document.documentElement;
  const page = document.querySelector('.page');
  const topbar = document.querySelector('.topbar');

  function unlockInteraction() {
    if (page) page.inert = false;
    if (topbar) topbar.inert = false;
  }

  function unlockPage() {
    root.classList.remove('intro-lock');
    unlockInteraction();
  }

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const introParam = new URLSearchParams(location.search).get('intro');
  const force = introParam === '1' || (location.protocol === 'file:' && introParam !== '0');
  if (!force && (reduce || root.classList.contains('intro-skip'))) {
    introEl.remove();
    unlockPage();
    return;
  }

  const now = new Date();
  const today = now.getFullYear() + '-'
    + String(now.getMonth() + 1).padStart(2, '0') + '-'
    + String(now.getDate()).padStart(2, '0');
  if (!force) {
    try { localStorage.setItem('group-chat-todo:intro-day', today); } catch { /* 忽略 */ }
  }

  root.classList.add('intro-lock');
  if (page) page.inert = true;
  if (topbar) topbar.inert = true;

  let finished = false;
  let leaveTimer = 0;
  let fallbackTimer = 0;

  function finish() {
    if (finished) return;
    finished = true;
    clearTimeout(leaveTimer);
    clearTimeout(fallbackTimer);
    window.removeEventListener('pointerdown', onSkip);
    window.removeEventListener('keydown', onSkip);
    window.removeEventListener('wheel', onSkip);
    unlockPage();
    introEl.remove();
  }

  function skip() {
    if (finished) return;
    clearTimeout(fallbackTimer);
    introEl.classList.add('is-leaving');
    unlockInteraction();
    leaveTimer = setTimeout(finish, 180);
  }

  function onSkip() { skip(); }

  introEl.addEventListener('animationstart', (e) => {
    if (e.animationName === 'intro-exit') unlockInteraction();
  });
  introEl.addEventListener('animationend', (e) => {
    if (e.animationName === 'intro-exit') finish();
  });

  window.addEventListener('pointerdown', onSkip, { passive: true });
  window.addEventListener('keydown', onSkip);
  window.addEventListener('wheel', onSkip, { passive: true });
  fallbackTimer = setTimeout(finish, 2400);
}

export function reserveScrollbarGutter() {
  const root = document.documentElement;
  if (!root.classList.contains('intro-lock')) return;
  root.classList.remove('intro-lock');
  const unlockedW = root.getBoundingClientRect().width;
  root.classList.add('intro-lock');
  const barW = root.getBoundingClientRect().width - unlockedW;
  if (barW > 0) {
    root.style.setProperty('--sbw', barW.toFixed(3) + 'px');
  }
}
