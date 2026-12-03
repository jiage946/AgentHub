import React from 'react'

/**
 * 段落渲染：把单个换行渲染为 <br/>（Markdown 默认把段内换行折叠成空格）。
 * 配合「消息换行」基本技能，保证智能体按句换行的意图在界面上真实呈现。
 */
export function MdP({ children }: { children?: React.ReactNode }) {
  const flat = React.Children.toArray(children)
  const out: React.ReactNode[] = []
  flat.forEach((ch, i) => {
    if (typeof ch === 'string') {
      const parts = ch.split('\n')
      parts.forEach((p, j) => {
        if (j) out.push(<br key={`${i}-${j}`} />)
        if (p) out.push(p)
      })
    } else if (ch != null) {
      out.push(ch)
    }
  })
  return <p>{out}</p>
}
