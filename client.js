/**
 * dsh-vibe-lite — composer allowance pill.
 *
 * Reads `/vibe-lite/quota` (the Host route backed by GET /v1/billing/budget) and
 * shows the remaining percentage of the bucket this route spends, plus the
 * other bucket at a glance. Hover for amounts and the reset date; click to
 * refresh. Nothing is shown when the route is absent or the page is not
 * authenticated, so a headless or disabled quota keeps the composer clean.
 */
window.__ModuleLoader__.load({
  id: 'dsh-vibe-lite',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    function money(value, currency) {
      const amount = Number(value)
      if (!Number.isFinite(amount)) return '—'
      try {
        return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 2 }).format(amount)
      } catch {
        return `$${amount.toFixed(2)}`
      }
    }

    function resetText(value) {
      if (typeof value !== 'string' || value.length === 0) return 'unknown reset'
      const at = Date.parse(value)
      if (!Number.isFinite(at)) return value
      return new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
    }

    function toneOf(remaining) {
      if (!Number.isFinite(remaining)) return 'secondary'
      if (remaining <= 5) return 'error'
      if (remaining <= 20) return 'warn'
      return 'success'
    }

    function titleOf(data) {
      const lines = (data.buckets ?? []).map(bucket => {
        const used = Number(bucket.percent)
        const remaining = Number(bucket.remainingPercent)
        return `${bucket.label}: ${Number.isFinite(used) ? used.toFixed(1) : '?'}% used`
          + ` · ${money(bucket.used, bucket.currency)} / ${money(bucket.amount, bucket.currency)}`
          + (Number.isFinite(remaining) ? ` · ${remaining.toFixed(1)}% left` : '')
          + ` · resets ${resetText(bucket.resetAt)}`
      })
      if (lines.length === 0) return 'Vibe allowance unavailable'
      return `${lines.join('\n')}\nClick to refresh`
    }

    function QuotaPill() {
      const [state, setState] = useState({ kind: 'loading' })
      const [refreshing, setRefreshing] = useState(false)
      const alive = useRef(true)

      const load = useCallback(async (force = false) => {
        try {
          const response = await fetch(`/vibe-lite/quota${force ? '?refresh=1' : ''}`, {
            headers: { accept: 'application/json' },
            credentials: 'same-origin',
          })
          if (!response.ok) {
            if (alive.current) {
              setState(response.status === 401 || response.status === 403
                ? { kind: 'error', message: 'The quota route rejected this browser session.' }
                : { kind: 'hidden' })
            }
            return
          }
          const type = response.headers.get('content-type') ?? ''
          if (!type.includes('application/json')) {
            if (alive.current) setState({ kind: 'hidden' })
            return
          }
          const data = await response.json()
          if (alive.current) setState({ kind: 'data', data })
        } catch {
          if (alive.current) setState({ kind: 'hidden' })
        } finally {
          if (alive.current) setRefreshing(false)
        }
      }, [])

      useEffect(() => {
        alive.current = true
        load(false)
        const timer = setInterval(() => load(false), 60 * 1000)
        const onVisible = () => { if (document.visibilityState === 'visible') load(false) }
        document.addEventListener('visibilitychange', onVisible)
        return () => {
          alive.current = false
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
        }
      }, [load])

      if (state.kind === 'error') {
        return h('span', {
          role: 'status',
          title: state.message,
          style: pillStyle('secondary'),
        }, h('span', { style: dotStyle('secondary') }), 'Vibe ?')
      }
      if (state.kind !== 'data') return null
      const data = state.data
      const buckets = Array.isArray(data.buckets) ? data.buckets : []
      const primary = buckets.find(bucket => bucket.id === data.primary) ?? buckets[0]
      if (data.ok !== true || primary === undefined) {
        const label = data.primary === 'api' ? 'API' : 'Vibe'
        return h('span', {
          role: 'status',
          title: data.error?.message ?? 'Allowance unavailable',
          style: pillStyle('secondary'),
        }, h('span', { style: dotStyle('secondary') }), `${label} —`)
      }
      const remaining = Number(primary.remainingPercent)
      const tone = toneOf(remaining)
      const others = buckets.filter(bucket => bucket.id !== primary.id)
      const title = titleOf(data)
      return h('button', {
        type: 'button',
        role: 'status',
        title,
        'aria-label': title,
        'aria-busy': refreshing ? 'true' : 'false',
        onClick: () => { setRefreshing(true); load(true) },
        style: { ...pillStyle(tone), cursor: 'pointer', opacity: refreshing ? 0.65 : 1 },
      },
      h('span', { style: dotStyle(tone) }),
      h('span', null, `${primary.label} ${Number.isFinite(remaining) ? Math.round(remaining) : '?'}%`),
      ...others.map(bucket => h('span', { key: bucket.id, style: { opacity: 0.75 } },
        `· ${bucket.label} ${Number.isFinite(Number(bucket.remainingPercent)) ? Math.round(Number(bucket.remainingPercent)) : '?'}%`)))
    }

    function pillStyle(tone) {
      return {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '2px 8px',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 999,
        background: 'var(--dsw-alias-bg-layer-1)',
        color: tone === 'secondary' ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 11,
        lineHeight: '16px',
        whiteSpace: 'nowrap',
      }
    }

    function dotStyle(tone) {
      const color = tone === 'secondary'
        ? 'var(--dsw-alias-state-idle-primary)'
        : `var(--dsw-alias-state-${tone}-primary)`
      return { width: 6, height: 6, borderRadius: 3, background: color, flex: '0 0 auto' }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'vibe-quota',
          order: 2,
          label: 'Vibe allowance',
        }, QuotaPill))
      },
    }
  },
})
