window.__ModuleLoader__.load({
  id: '@local/approval-alert',
  factory(require) {
    const { createElement: h, useEffect, useState } = require('react')
    const choices = [
      ['snapshot', '经典清透玻璃', '清晰背景，轻微折射'],
      ['flclash', 'FlClash 彩边玻璃', '边缘带彩色分光'],
      ['pill-standard', '柔光底栏 · 标准', '柔化背景文字，保留色块和弧形折射'],
      ['pill', '柔光底栏 · 超高', '混合原图与柔光，边缘可见细节倒映'],
      ['clear', '透明 · 无折射', '直接透出桌面'],
    ]

    async function preference(style, signal) {
      const response = await fetch('/api/approval-alert/render-style', {
        method: style ? 'POST' : 'GET',
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
        headers: style ? { 'Content-Type': 'application/json' } : {},
        body: style ? JSON.stringify({ style }) : undefined,
      })
      if (!response.ok) throw new Error(String(response.status))
      const result = await response.json()
      if (!choices.some(([value]) => value === result.style)) throw new Error('Invalid style')
      return result.style
    }

    function RenderSettings() {
      const [current, setCurrent] = useState('')
      const [busy, setBusy] = useState(true)
      const [message, setMessage] = useState('正在读取渲染效果…')
      async function update(style, signal) {
        setBusy(true)
        setMessage(style ? '正在保存…' : '正在读取渲染效果…')
        try {
          const next = await preference(style, signal)
          if (signal?.aborted) return
          setCurrent(next)
          setMessage(style ? '已保存，下次弹出横幅时生效。' : '选择后自动保存，下次弹出横幅时生效。')
        } catch {
          if (!signal?.aborted) setMessage(style ? '保存失败，请重新选择。' : '请先启用插件，再重试。')
        } finally {
          if (!signal?.aborted) setBusy(false)
        }
      }
      useEffect(() => {
        const controller = new AbortController()
        update(null, controller.signal)
        return () => controller.abort()
      }, [])
      return h('section', { style: { padding: '12px 0' } },
        h('fieldset', { disabled: busy || !current, style: { margin: 0, padding: 0, border: 0, minWidth: 0 } },
          h('legend', { style: { fontWeight: 600, marginBottom: 10 } }, '横幅渲染效果'),
          h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(220px,100%),1fr))', gap: 8 } },
            choices.map(([value, title, hint]) => h('label', {
              key: value,
              style: { display: 'flex', alignItems: 'center', gap: 10, padding: 12, borderRadius: 10,
                border: current === value ? '1px solid #4888df' : '1px solid #8884',
                background: current === value ? '#4888df12' : 'transparent', cursor: busy ? 'wait' : 'pointer' },
            }, h('input', { type: 'radio', name: 'approval-alert-style', value, checked: current === value,
              onChange: () => update(value) }),
            h('span', null, title, h('small', { style: { display: 'block', marginTop: 4, opacity: 0.75 } }, hint)))))),
        h('div', { role: 'status', style: { marginTop: 10, fontSize: 13 } }, message,
          !current && !busy && h('button', { type: 'button', onClick: () => update() }, '重试')))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: '@local/approval-alert',
        }, RenderSettings))
      },
    }
  },
})
