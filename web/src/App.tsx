import { useEffect } from 'react'
import { useStore } from './store.ts'
import Sidebar from './components/Sidebar.tsx'
import ChatView from './components/ChatView.tsx'
import SettingsPage from './components/SettingsPage.tsx'
import AgentsPage from './components/AgentsPage.tsx'
import Lightbox from './components/Lightbox.tsx'
import { GamePlayer } from './components/GamePlayer.tsx'

export default function App() {
  const view = useStore((s) => s.view)
  const toast = useStore((s) => s.toast)

  useEffect(() => {
    void useStore.getState().init()
  }, [])

  return (
    <div className="flex h-screen overflow-hidden bg-[var(--bg-app)] text-sm text-[var(--tx)]">
      <Sidebar />
      <main className="relative flex min-w-0 flex-1 flex-col">
        {view === 'settings' ? <SettingsPage /> : view === 'agents' ? <AgentsPage /> : <ChatView />}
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
