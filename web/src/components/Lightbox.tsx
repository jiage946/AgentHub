import { useStore } from '../store.ts'

/** 图片灯箱：加载的就是原图；点击任意位置（包括图片本身）关闭 */
export default function Lightbox() {
  const url = useStore((s) => s.lightboxUrl)
  const close = useStore((s) => s.closeLightbox)

  if (!url) return null
  return (
    <div
      onClick={close}
      onWheel={(e) => e.stopPropagation()}
      className="fixed inset-0 z-50 flex cursor-zoom-out items-center justify-center bg-[var(--overlay-strong)] p-6 backdrop-blur-sm"
    >
      <img src={url} alt="" className="max-h-full max-w-full" />
    </div>
  )
}
