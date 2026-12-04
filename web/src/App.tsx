import { useEffect } from 'react'
import { useStore } from './store.ts'
import Sidebar from './components/Sidebar.tsx'
import ChatView from './components/ChatView.tsx'
import SettingsPage from './components/SettingsPage.tsx'
import AgentsPage from './components/AgentsPage.tsx'
import SchedulesPage from './components/SchedulesPage.tsx'
import Lightbox from './components/Lightbox.tsx'
import { GamePlayer } from './components/GamePlayer.tsx'

export default function App() {
  const view = useStore((s) => s.view)
  const sidebarOpen = useStore((s) => s.sidebarOpen)
  const toggleSidebar = useStore((s) => s.toggleSidebar)
  const toast = useStore((s) => s.toast)

  useEffect(() => {
    void useStore.getState().init()
    // 用户选择过「整站 HTTPS」后，http 入口自动迁移（游戏音频等同源能力才完整）
    if (location.protocol === 'http:') {
      try {
        if (localStorage.getItem('ah.preferHttps') === '1') {
          void fetch('/api/health')
            .then((r) => r.json())
            .then((h) => { if (h?.httpsPort > 0) location.replace(`https://${location.hostname}:${h.httpsPort}/`) })
            .catch(() => {})
        }
      } catch {}
    }
  }, [])

  return (
    <div className="flex h-screen overflow-hidden bg-[var(--bg-app)] text-sm text-[var(--tx)]">
      {sidebarOpen && <Sidebar />}
      {!sidebarOpen && (
        <button
          onClick={() => toggleSidebar()}
          title="展开侧栏"
          className="fixed left-2 top-2 z-40 flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--bg-panel)] text-[var(--tx-dim)] shadow-lg hover:bg-[var(--hover)]"
        >
          ☰
        </button>
      )}
      <main className="relative flex min-w-0 flex-1 flex-col">
        {view === 'settings' ? <SettingsPage /> : view === 'agents' ? <AgentsPage /> : view === 'schedules' ? <SchedulesPage /> : <ChatView />}
      </main>
      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-50 max-w-md rounded-lg px-4 py-3 text-white shadow-xl ${
            toast.kind === 'error' ? 'bg-red-600/95' : 'bg-slate-700/95'
          }`}
        >
          {toast.text}
        </div>
      )}
      <Lightbox />
      <GamePlayer />
    </div>
  )
}
