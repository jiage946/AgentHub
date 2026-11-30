import { useEffect } from 'react'
import { useStore } from '../store.ts'

/** 图片灯箱：点击任意处或按 Esc 关闭 */
export default function Lightbox() {
  const url = useStore((s) => s.lightboxUrl)
  const close = useStore((s) => s.closeLightbox)

  useEffect(() => {
    if (!url) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [url, close])

  if (!url) return null
  return (
    <div
      onClick={close}
      onWheel={(e) => e.stopPropagation()}
      className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-black/85 p-6 backdrop-blur-sm"
    >
      <img
        src={url}
        alt=""
        onClick={(e) => e.stopPropagation()}
        className="max-h-full max-w-full cursor-default rounded-lg shadow-2xl"
      />
      <div className="absolute bottom-4 left-1/2 -translate-x-1/2 text-xs text-slate-400">
        点击空白处或按 Esc 关闭 ·{' '}
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="text-indigo-400 hover:underline"
        >
          查看原图
        </a>
      </div>
    </div>
  )
}
