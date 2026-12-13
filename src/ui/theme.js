// 三主题循环切换（纸白 → 牛皮纸 → 墨夜，带圆形展开动效）与开屏动画控制

const THEME_KEY = 'group-chat-todo:theme';
const THEME_ORDER = ['paper', 'kraft', 'ink'];
const THEME_META = { paper: '#F4EFE6', kraft: '#D8C7A6', ink: '#171614' };
const THEME_LABEL = { paper: '纸白', kraft: '牛皮纸', ink: '墨夜' };

export function nextThemeName(current) {
  const idx = THEME_ORDER.indexOf(current);
  return THEME_ORDER[(idx + 1) % THEME_ORDER.length];
}

export function initTheme(themeToggleBtn) {
  const themeMetaEl = document.querySelector('meta[name="theme-color"]');
  const labelEl = themeToggleBtn ? themeToggleBtn.querySelector('[data-theme-label]') : null;

  function currentTheme() {
    const attr = document.documentElement.getAttribute('data-theme');
    return THEME_ORDER.includes(attr) ? attr : 'paper';
  }

  function reflectTheme(theme) {
    const next = nextThemeName(theme);
    if (themeToggleBtn) {
      if (labelEl) labelEl.textContent = THEME_LABEL[theme] || '纸白';
      themeToggleBtn.setAttribute('title', `当前：${THEME_LABEL[theme]}，点击切换到${THEME_LABEL[next]}主题`);
      themeToggleBtn.setAttribute('aria-label', `当前主题：${THEME_LABEL[theme]}，点击切换到${THEME_LABEL[next]}`);
    }
    if (themeMetaEl) themeMetaEl.setAttribute('content', THEME_META[theme] || THEME_META.paper);
  }

  function applyTheme(theme) {
    if (theme === 'kraft' || theme === 'ink') {
      document.documentElement.setAttribute('data-theme', theme);
    } else {
      document.documentElement.removeAttribute('data-theme');
    }
    reflectTheme(theme);
    try { localStorage.setItem(THEME_KEY, theme); } catch { /* 隐私模式忽略 */ }
    document.dispatchEvent(new CustomEvent('themechange', { detail: { theme } }));
  }

  function toggleTheme(e) {
    const next = nextThemeName(currentTheme());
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
