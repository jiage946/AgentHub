import { useRef } from 'react'

/** 长按手势（触屏/鼠标通用）：按住 450ms 不移动即触发。返回可直接铺到元素上的 props。 */
export function useLongPress(onLong: () => void, ms = 450) {
  const timer = useRef<number>(0)

  const cleanup = () => {
    clearTimeout(timer.current)
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', cleanup)
    window.removeEventListener('pointercancel', cleanup)
  }
  const start = (e: React.PointerEvent) => {
    if (e.button !== undefined && e.button !== 0) return
    const x = e.clientX
    const y = e.clientY
    timer.current = window.setTimeout(() => {
      try {
        navigator.vibrate?.(30)
      } catch {
        /* 不支持就静默 */
      }
      onLong()
      cleanup()
    }, ms)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', cleanup)
    window.addEventListener('pointercancel', cleanup)
  }
  function move(e: PointerEvent) {
    if (Math.abs(e.movementX) + Math.abs(e.movementY) > 0) {
      // 累计抖动超过 12px 视为拖动，取消长按
      cancelRef.current += Math.abs(e.movementX) + Math.abs(e.movementY)
      if (cancelRef.current > 12) cleanup()
    }
  }
  const cancelRef = useRef(0)

  return {
    onPointerDown: (e: React.PointerEvent) => {
      cancelRef.current = 0
      start(e)
    },
    onContextMenu: (e: React.MouseEvent) => e.preventDefault(),
  }
}

/** 群内 @ 提及：任何地方长按头像 → 广播事件，Composer 收到后在光标处插入 @名字 */
export function mentionAgent(name: string) {
  window.dispatchEvent(new CustomEvent<string>('ah-mention', { detail: name }))
}
