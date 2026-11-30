import type { WsClientEvent, WsServerEvent } from '../../shared/protocol.ts'

class WsClient {
  private ws: WebSocket | null = null
  private queue: string[] = []
  private retry = 0
  onEvent: ((ev: WsServerEvent) => void) | null = null
  onStatus: ((connected: boolean) => void) | null = null

  connect() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${location.host}/ws`)
    this.ws = ws
    ws.onopen = () => {
      this.retry = 0
      this.onStatus?.(true)
      for (const m of this.queue.splice(0)) ws.send(m)
    }
    ws.onmessage = (e) => {
      try {
        this.onEvent?.(JSON.parse(String(e.data)) as WsServerEvent)
      } catch {
        /* 忽略坏帧 */
      }
    }
    ws.onclose = () => {
      this.onStatus?.(false)
      if (this.ws === ws) this.ws = null
      const delay = Math.min(1000 * 2 ** this.retry++, 10_000)
      window.setTimeout(() => this.connect(), delay)
    }
    ws.onerror = () => {
      try {
        ws.close()
      } catch {
        /* noop */
      }
    }
  }

  send(ev: WsClientEvent) {
    const data = JSON.stringify(ev)
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data)
    } else {
      this.queue.push(data)
      this.connect()
    }
  }
}

export const wsClient = new WsClient()
