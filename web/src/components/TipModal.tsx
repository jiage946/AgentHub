import { useStore } from '../store.ts'

export default function TipModal({ onClose }: { onClose: () => void }) {
  const openLightbox = useStore((s) => s.openLightbox)
  const qr = [
    { src: '/tips/alipay.webp', label: '支付宝', color: 'text-[var(--accent-tx)]' },
    { src: '/tips/wechat.png', label: '微信支付', color: 'text-[var(--ok-tx)]' },
  ]
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[var(--overlay)] p-4" onClick={onClose}>
      <div className="w-full max-w-md rounded-2xl border border-[var(--line)] bg-[var(--bg-card)] p-5 text-center shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 text-3xl">☕</div>
        <h3 className="text-base font-semibold">打赏支持</h3>
        <p className="mx-auto mt-2 max-w-xs text-xs leading-relaxed text-[var(--tx-dim)]">
          如果 Agent Hub 给你带来了一点快乐，欢迎请我喝杯咖啡——
          <b className="text-[var(--warn-tx)]">您的打赏就是持续更新的动力</b> ❤️
          <br />
          <span className="text-[var(--tx-mute)]">（长按或点击图片可放大扫码）</span>
        </p>
        <div className="mt-4 grid grid-cols-2 gap-4">
          {qr.map((q) => (
            <div key={q.label} className="flex flex-col items-center gap-2">
              <button onClick={() => openLightbox(q.src)} className="rounded-xl border border-[var(--line)] bg-white p-2 transition-transform hover:scale-[1.03]">
                <img src={q.src} alt={q.label} className="h-36 w-36 object-contain" />
              </button>
              <span className={`text-xs font-medium ${q.color}`}>{q.label}</span>
            </div>
          ))}
        </div>
        <div className="mt-4 flex justify-center">
          <button onClick={onClose} className="rounded-lg border border-[var(--line)] px-4 py-1.5 text-xs text-[var(--tx)] hover:bg-[var(--hover)]">
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}
