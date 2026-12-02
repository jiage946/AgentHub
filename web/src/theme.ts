export type ThemePref = 'auto' | 'dark' | 'light'

const KEY = 'ah.theme'

export function getThemePref(): ThemePref {
  const v = localStorage.getItem(KEY)
  return v === 'dark' || v === 'light' || v === 'auto' ? v : 'auto'
}

export function resolveTheme(pref: ThemePref): 'dark' | 'light' {
  if (pref !== 'auto') return pref
  return window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark'
}

/** 把主题写到 <html data-theme>，同步 meta theme-color（手机状态栏/浏览器顶栏跟着变） */
export function applyTheme(pref: ThemePref) {
  const resolved = resolveTheme(pref)
  document.documentElement.dataset.theme = resolved
  const color = resolved === 'light' ? '#e9edf3' : '#0a0d12'
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.appendChild(meta)
  }
  meta.setAttribute('content', color)
}

/** 跟随系统：pref=auto 时监听系统切换 */
export function watchSystemTheme() {
  window.matchMedia?.('(prefers-color-scheme: light)').addEventListener('change', () => {
    if (getThemePref() === 'auto') applyTheme('auto')
  })
}
