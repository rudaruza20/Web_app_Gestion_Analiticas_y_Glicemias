import { useEffect, useState, useRef } from 'react'
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
  Filler,
} from 'chart.js'
import { Line } from 'react-chartjs-2'
import { supabase } from '../lib/supabase'
import ChartExportButton from '../components/ChartExportButton'
import { usePublicarContexto } from '../lib/ChatContext'

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

// Dibuja la leyenda de estados (Dentro/Fuera de rango, Sin rango de referencia)
// directamente sobre el lienzo, ubicándola en la esquina con menos puntos de la
// curva para minimizar el solape visual.
const statusLegendPlugin = {
  id: 'statusLegend',
  afterDraw(chart, _args, opts) {
    const items = opts?.items
    if (!items || !items.length) return
    const { ctx, chartArea } = chart
    if (!chartArea) return

    const meta = chart.getDatasetMeta(opts.mainDatasetIndex ?? 0)
    const pts = (meta.data || [])
      .map(p => ({ x: p.x, y: p.y }))
      .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))

    const { left, right, top, bottom } = chartArea
    const midX = (left + right) / 2
    const midY = (top + bottom) / 2
    const counts = { tl: 0, tr: 0, bl: 0, br: 0 }
    for (const p of pts) {
      const key = (p.y < midY ? 't' : 'b') + (p.x < midX ? 'l' : 'r')
      counts[key]++
    }
    const corner = Object.entries(counts).sort((a, b) => a[1] - b[1])[0][0]

    ctx.save()
    ctx.font = '11px sans-serif'
    const padding = 8
    const swatch = 9
    const gapSwatch = 6
    const lineHeight = 17
    const textWidths = items.map(it => ctx.measureText(it.label).width)
    const boxWidth = Math.max(...textWidths) + swatch + gapSwatch + padding * 2
    const boxHeight = items.length * lineHeight + padding * 2

    const margin = 8
    let x, y
    if (corner === 'tl') { x = left + margin; y = top + margin }
    else if (corner === 'tr') { x = right - margin - boxWidth; y = top + margin }
    else if (corner === 'bl') { x = left + margin; y = bottom - margin - boxHeight }
    else { x = right - margin - boxWidth; y = bottom - margin - boxHeight }

    ctx.fillStyle = 'rgba(255,255,255,0.88)'
    ctx.strokeStyle = 'rgba(0,0,0,0.1)'
    ctx.lineWidth = 1
    roundRect(ctx, x, y, boxWidth, boxHeight, 6)
    ctx.fill()
    ctx.stroke()

    items.forEach((it, i) => {
      const iy = y + padding + i * lineHeight + lineHeight / 2
      ctx.beginPath()
      ctx.arc(x + padding + swatch / 2, iy, swatch / 2, 0, Math.PI * 2)
      ctx.fillStyle = it.color
      ctx.fill()
      ctx.fillStyle = '#374151'
      ctx.textBaseline = 'middle'
      ctx.fillText(it.label, x + padding + swatch + gapSwatch, iy)
    })
    ctx.restore()
  },
}

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Title, Tooltip, Legend, Filler, statusLegendPlugin)

export default function DashboardAnaliticasPage() {
  const [parametros, setParametros] = useState([])
  const [selectedParam, setSelectedParam] = useState('')
  const [desde, setDesde] = useState('')
  const [hasta, setHasta] = useState('')
  const [datos, setDatos] = useState([])
  const [loading, setLoading] = useState(false)
  const [saveStatus, setSaveStatus] = useState('') // '' | 'saving' | 'saved' | 'error'
  const chartRef = useRef(null)
  const saveTimer = useRef(null)

  // Coerción numérica tolerante (permite string vacío durante la edición)
  const num = v => (v === '' || v === null || v === undefined ? null : Number(v))

  // Contexto para el asistente de análisis
  usePublicarContexto({
    vista: 'Analíticas',
    parametro: selectedParam || null,
    desde: desde || null,
    hasta: hasta || null,
    registros: datos.length ? `${datos.length} valores` : null,
  })

  // Cargar lista de parámetros disponibles
  useEffect(() => {
    supabase
      .from('analitica_valores')
      .select('parametro')
      .then(({ data }) => {
        if (!data) return
        const unique = [...new Set(data.map(r => r.parametro))].sort()
        setParametros(unique)
        if (unique.length > 0) setSelectedParam(unique[0])
      })
  }, [])

  useEffect(() => {
    if (!selectedParam) return
    fetchDatos()
  }, [selectedParam, desde, hasta])

  async function fetchDatos() {
    setLoading(true)
    let query = supabase
      .from('analitica_valores')
      .select('id, valor, unidad, rango_min, rango_max, nota, analitica_id, analiticas(id, fecha, laboratorio, tipo)')
      .eq('parametro', selectedParam)
      .order('analiticas(fecha)', { ascending: true })

    if (desde) query = query.gte('analiticas.fecha', desde)
    if (hasta) query = query.lte('analiticas.fecha', hasta)

    const { data } = await query
    const filtered = (data || []).filter(r => r.analiticas?.fecha)
    setDatos(filtered)
    setLoading(false)
  }

  // ── Edición en línea (autoguardado al salir del campo) ───────────────────
  async function persist(fn) {
    setSaveStatus('saving')
    const { error } = await fn()
    setSaveStatus(error ? 'error' : 'saved')
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => setSaveStatus(''), 2000)
  }

  const NUM_FIELDS = ['valor', 'rango_min', 'rango_max']

  // Campos de analitica_valores (fila individual)
  function setValorLocal(rowIndex, field, value) {
    setDatos(prev => prev.map((r, i) => (i === rowIndex ? { ...r, [field]: value } : r)))
  }
  function saveValor(row, field, value) {
    let payload
    if (NUM_FIELDS.includes(field)) {
      const n = num(value)
      if (field === 'valor' && n === null) return // valor es NOT NULL: no persistir vacío
      payload = { [field]: n }
    } else {
      payload = { [field]: value === '' ? null : value }
    }
    persist(() => supabase.from('analitica_valores').update(payload).eq('id', row.id))
  }

  const cellInput = 'w-full bg-transparent border border-transparent rounded px-2 py-1 text-sm ' +
    'hover:border-gray-200 focus:border-blue-400 focus:ring-1 focus:ring-blue-400 focus:outline-none'

  function SaveStatus() {
    if (!saveStatus) return null
    const map = {
      saving: ['Guardando…', 'text-gray-400'],
      saved: ['Guardado ✓', 'text-green-600'],
      error: ['Error al guardar', 'text-red-600'],
    }
    const [txt, cls] = map[saveStatus]
    return <span className={`text-xs font-medium ${cls}`}>{txt}</span>
  }

  // Exámenes únicos de los que provienen los datos filtrados
  const examenes = (() => {
    const seen = new Set()
    const result = []
    for (const r of datos) {
      if (r.analitica_id && !seen.has(r.analitica_id)) {
        seen.add(r.analitica_id)
        result.push({ analitica_id: r.analitica_id, ...r.analiticas })
      }
    }
    return result
  })()

  // dd-mm-aaaa para el eje X y el tooltip
  const labels = datos.map(r => {
    const [y, m, d] = (r.analiticas.fecha || '').split('-')
    return y ? `${d}-${m}-${y}` : ''
  })
  const valores = datos.map(r => num(r.valor))
  const rangoMin = datos.map(r => num(r.rango_min))
  const rangoMax = datos.map(r => num(r.rango_max))
  const unidad = datos[0]?.unidad || ''

  // Calcular banda de referencia como área rellena entre rango_min y rango_max
  const hasRange = datos.some(r => num(r.rango_min) !== null && num(r.rango_max) !== null)

  // Estados presentes en los datos filtrados (para la leyenda dentro del lienzo)
  const rangoStates = datos.map(r => {
    const rmin = num(r.rango_min), rmax = num(r.rango_max), val = num(r.valor)
    if (rmin === null || rmax === null) return 'sin'
    return val < rmin || val > rmax ? 'fuera' : 'dentro'
  })
  const legendItems = [
    rangoStates.includes('dentro') && { color: 'rgb(34,197,94)', label: 'Dentro del rango' },
    rangoStates.includes('fuera') && { color: 'rgb(239,68,68)', label: 'Fuera del rango' },
    rangoStates.includes('sin') && { color: 'rgb(59,130,246)', label: 'Sin rango de referencia' },
  ].filter(Boolean)

  const paramTitle = selectedParam ? selectedParam.charAt(0).toUpperCase() + selectedParam.slice(1) : ''

  const chartData = {
    labels,
    datasets: [
      ...(hasRange ? [
        {
          label: 'Rango máx.',
          data: rangoMax,
          borderColor: 'transparent',
          backgroundColor: 'rgba(34,197,94,0.15)',
          fill: '+1',
          pointRadius: 0,
          tension: 0.3,
        },
        {
          label: 'Rango mín.',
          data: rangoMin,
          borderColor: 'transparent',
          backgroundColor: 'rgba(34,197,94,0.15)',
          fill: false,
          pointRadius: 0,
          tension: 0.3,
        },
      ] : []),
      {
        label: selectedParam + (unidad ? ` (${unidad})` : ''),
        data: valores,
        borderColor: 'rgb(59,130,246)',
        backgroundColor: 'rgba(59,130,246,0.1)',
        pointBackgroundColor: datos.map(r => {
          const rmin = num(r.rango_min), rmax = num(r.rango_max), val = num(r.valor)
          if (rmin === null || rmax === null) return 'rgb(59,130,246)'
          return val < rmin || val > rmax ? 'rgb(239,68,68)' : 'rgb(34,197,94)'
        }),
        pointRadius: 5,
        tension: 0.3,
        fill: false,
      },
    ],
  }

  // Escala Y dinámica con paso "nice" proporcional a la magnitud de los datos
  const yScale = (() => {
    const vals = valores.filter(v => v !== null)
    if (!vals.length) return { min: 0, max: 100 }
    const dataMin = Math.min(...vals)
    const dataMax = Math.max(...vals)
    const span = dataMax - dataMin || dataMax || 1
    const pad = span * 0.25
    // Paso redondeado a la potencia de 10 más cercana
    const rawStep = (span + 2 * pad) / 6
    const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)))
    const niceStep = Math.ceil(rawStep / magnitude) * magnitude
    return {
      min: Math.max(0, Math.floor((dataMin - pad) / niceStep) * niceStep),
      max: Math.ceil((dataMax + pad) / niceStep) * niceStep,
    }
  })()

  const chartOptions = {
    responsive: true,
    animation: false,
    plugins: {
      legend: {
        display: hasRange,
        position: 'top',
        labels: {
          // Solo mostrar "Rango máx./mín."; el parámetro no lleva recuadro propio.
          filter: item => item.text.startsWith('Rango'),
        },
      },
      title: {
        display: !!paramTitle,
        text: paramTitle,
        font: { size: 18, weight: 'bold' },
      },
      statusLegend: {
        items: legendItems,
        mainDatasetIndex: hasRange ? 2 : 0,
      },
      tooltip: {
        callbacks: {
          label: ctx => {
            const d = datos[ctx.dataIndex]
            if (!d) return ''
            const lines = []
            let main = `${ctx.dataset.label}: ${ctx.parsed.y}`
            if (num(d.rango_min) !== null && num(d.rango_max) !== null) {
              main += ` (ref: ${num(d.rango_min)}–${num(d.rango_max)})`
            }
            lines.push(main)
            if (d.nota) lines.push(`📋 ${d.nota}`)
            return lines
          },
        },
      },
    },
    scales: {
      y: {
        min: yScale.min,
        max: yScale.max,
        beginAtZero: false,
        title: { display: !!unidad, text: unidad, font: { size: 14, weight: 'bold' } },
      },
      x: {
        title: { display: true, text: 'Fecha', font: { size: 14, weight: 'bold' } },
        ticks: {
          maxTicksLimit: 12,
          maxRotation: 45,
          minRotation: 0,
        },
      },
    },
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Dashboard Analíticas</h1>

      {/* Filtros */}
      <div className="bg-white rounded-xl border border-gray-200 p-5 flex flex-wrap gap-4 items-end">
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Parámetro</label>
          <select
            value={selectedParam}
            onChange={e => setSelectedParam(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {parametros.map(p => <option key={p}>{p}</option>)}
          </select>
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Desde</label>
          <input
            type="date"
            value={desde}
            onChange={e => setDesde(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Hasta</label>
          <input
            type="date"
            value={hasta}
            onChange={e => setHasta(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
        {(desde || hasta) && (
          <button
            onClick={() => { setDesde(''); setHasta('') }}
            className="text-sm text-gray-500 hover:text-gray-700"
          >
            Limpiar filtros
          </button>
        )}
      </div>

      {/* Gráfica */}
      <div className="bg-white rounded-xl border border-gray-200 p-5">
        {!loading && datos.length > 0 && (
          <div className="flex justify-end mb-2">
            <ChartExportButton
              chartRef={chartRef}
              filename={`analitica_${selectedParam.replace(/\s+/g, '_')}`}
            />
          </div>
        )}
        {loading && <p className="text-sm text-gray-400">Cargando…</p>}
        {!loading && datos.length === 0 && (
          <p className="text-sm text-gray-500 text-center py-12">
            No hay datos para el parámetro y rango seleccionados.
          </p>
        )}
        {!loading && datos.length > 0 && (
          <Line ref={chartRef} data={chartData} options={chartOptions} />
        )}
      </div>

      {/* Tabla de valores (editable) */}
      {!loading && datos.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-gray-200">
          <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-700">Valores <span className="font-normal text-gray-400">(editable)</span></h2>
            <SaveStatus />
          </div>
          <table className="w-full text-sm table-fixed">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <th className="text-left px-4 py-3 font-medium w-[12%]">Fecha</th>
                <th className="text-left px-4 py-3 font-medium w-[11%]">Valor</th>
                <th className="text-left px-4 py-3 font-medium w-[13%]">Unidad</th>
                <th className="text-left px-4 py-3 font-medium w-[24%]">Rango ref. (mín – máx)</th>
                <th className="text-left px-4 py-3 font-medium w-[13%]">Estado</th>
                <th className="text-left px-4 py-3 font-medium w-[27%]">Nota</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {datos.map((r, i) => {
                const rmin = num(r.rango_min), rmax = num(r.rango_max), val = num(r.valor)
                const tieneRango = rmin !== null && rmax !== null
                const fuera = tieneRango && (val < rmin || val > rmax)
                return (
                  <tr key={r.id} className={fuera ? 'bg-red-50' : 'hover:bg-gray-50'}>
                    <td className="px-4 py-2 whitespace-nowrap">{r.analiticas.fecha}</td>
                    <td className="px-4 py-2 font-medium">
                      <input type="number" step="any" className={`${cellInput} w-full`}
                        value={r.valor ?? ''}
                        onChange={e => setValorLocal(i, 'valor', e.target.value)}
                        onBlur={e => saveValor(r, 'valor', e.target.value)} />
                    </td>
                    <td className="px-4 py-2 text-gray-500">
                      <input type="text" className={`${cellInput} w-full`}
                        value={r.unidad ?? ''}
                        onChange={e => setValorLocal(i, 'unidad', e.target.value)}
                        onBlur={e => saveValor(r, 'unidad', e.target.value)} />
                    </td>
                    <td className="px-4 py-2 text-gray-500">
                      <div className="flex items-center gap-1">
                        <input type="number" step="any" className={`${cellInput} flex-1 min-w-0`} placeholder="mín"
                          value={r.rango_min ?? ''}
                          onChange={e => setValorLocal(i, 'rango_min', e.target.value)}
                          onBlur={e => saveValor(r, 'rango_min', e.target.value)} />
                        <span className="text-gray-300">–</span>
                        <input type="number" step="any" className={`${cellInput} flex-1 min-w-0`} placeholder="máx"
                          value={r.rango_max ?? ''}
                          onChange={e => setValorLocal(i, 'rango_max', e.target.value)}
                          onBlur={e => saveValor(r, 'rango_max', e.target.value)} />
                      </div>
                    </td>
                    <td className="px-4 py-2 whitespace-nowrap">
                      {!tieneRango
                        ? <span className="text-gray-400 text-xs">—</span>
                        : fuera
                          ? <span className="text-red-600 text-xs font-medium">Fuera de rango</span>
                          : <span className="text-green-600 text-xs font-medium">Normal</span>
                      }
                    </td>
                    <td className="px-4 py-2 text-gray-500 text-xs">
                      <input type="text" className={cellInput} placeholder="—"
                        value={r.nota ?? ''}
                        onChange={e => setValorLocal(i, 'nota', e.target.value)}
                        onBlur={e => saveValor(r, 'nota', e.target.value)} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* Tabla de exámenes de los que provienen */}
      {!loading && examenes.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-gray-200">
          <div className="px-4 py-3 bg-gray-50 border-b border-gray-200">
            <h2 className="text-sm font-semibold text-gray-700">Exámenes de los que provienen</h2>
          </div>
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <th className="text-left px-4 py-3 font-medium w-12">#</th>
                <th className="text-left px-4 py-3 font-medium">Fecha</th>
                <th className="text-left px-4 py-3 font-medium">Laboratorio</th>
                <th className="text-left px-4 py-3 font-medium">Tipo</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {examenes.map((e, i) => (
                <tr key={e.analitica_id} className="hover:bg-gray-50">
                  <td className="px-4 py-2 text-gray-400">{i + 1}</td>
                  <td className="px-4 py-2">{e.fecha}</td>
                  <td className="px-4 py-2 text-gray-600">{e.laboratorio || '—'}</td>
                  <td className="px-4 py-2 text-gray-600">{e.tipo || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
