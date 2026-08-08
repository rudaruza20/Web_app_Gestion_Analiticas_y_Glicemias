import { useEffect, useState, useRef, useMemo } from 'react'
import {
  Chart as ChartJS,
  LinearScale,
  PointElement,
  LineElement,
  Title,
  Tooltip,
  Legend,
} from 'chart.js'
import { Line } from 'react-chartjs-2'
import { supabase } from '../lib/supabase'
import ChartExportButton from '../components/ChartExportButton'
import { usePublicarContexto } from '../lib/ChatContext'

ChartJS.register(LinearScale, PointElement, LineElement, Title, Tooltip, Legend)

// Paleta de colores para los rangos de fechas
const PALETTE = ['#7c3aed', '#2563eb', '#059669', '#dc2626', '#d97706', '#0891b2', '#db2777', '#65a30d']

let _seq = 0
const nextId = () => `r${++_seq}`

function isoToDisplay(iso) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  return `${d}/${m}/${y}`
}

// "HH:MM" -> hora decimal (6.5 = 06:30)
function parseHora(hhmm) {
  const [h, m] = (hhmm || '0:0').split(':').map(Number)
  return h + (m || 0) / 60
}

// Extrae hora decimal de "YYYY-MM-DD HH:MM[:SS]"
function horaDecimalDe(fechaHora) {
  const s = (fechaHora || '').replace('T', ' ')
  const time = s.split(' ')[1] || ''
  const [h, m] = time.split(':').map(Number)
  if (Number.isNaN(h)) return null
  return h + (m || 0) / 60
}

// Regresión lineal por mínimos cuadrados sobre puntos crudos {x, y}
function linreg(points) {
  const n = points.length
  if (n < 2) return null
  let sx = 0, sy = 0, sxy = 0, sxx = 0
  for (const p of points) { sx += p.x; sy += p.y; sxy += p.x * p.y; sxx += p.x * p.x }
  const d = n * sxx - sx * sx
  if (d === 0) return null
  const b = (n * sxy - sx * sy) / d
  const a = (sy - b * sx) / n
  return { a, b }
}

// Escala Y "nice-step" (mismo criterio que los otros dashboards)
function niceYScale(vals) {
  const v = vals.filter(x => x !== null && !Number.isNaN(x))
  if (!v.length) return { min: 0, max: 100 }
  const dataMin = Math.min(...v)
  const dataMax = Math.max(...v)
  const span = dataMax - dataMin || dataMax || 1
  const pad = span * 0.25
  const rawStep = (span + 2 * pad) / 6
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)))
  const niceStep = Math.ceil(rawStep / magnitude) * magnitude
  return {
    min: Math.max(0, Math.floor((dataMin - pad) / niceStep) * niceStep),
    max: Math.ceil((dataMax + pad) / niceStep) * niceStep,
  }
}

export default function DashboardTendenciasGlicemiaPage() {
  // Franja horaria (aplica a todos los rangos)
  const [horaDesde, setHoraDesde] = useState('00:00')
  const [horaHasta, setHoraHasta] = useState('23:59')

  // Rangos de fechas
  const [ranges, setRanges] = useState([
    { id: nextId(), desde: '', hasta: '', color: PALETTE[0], label: '' },
  ])

  // Datos crudos por rango: { [id]: lectura[] }
  const [datosPorRango, setDatosPorRango] = useState({})
  const [loading, setLoading] = useState(false)

  // Toggles de tendencia
  const [showAvg, setShowAvg] = useState(true)
  const [showReg, setShowReg] = useState(true)

  const chartRef = useRef(null)

  // Clave estable de las fechas de los rangos para disparar la carga
  const rangesKey = ranges.map(r => `${r.id}:${r.desde}:${r.hasta}`).join('|')

  useEffect(() => {
    let cancelled = false
    async function load() {
      const toFetch = ranges.filter(r => r.desde && r.hasta)
      if (!toFetch.length) { setDatosPorRango({}); return }
      setLoading(true)
      const results = await Promise.all(
        toFetch.map(async r => {
          const { data } = await supabase
            .from('glicemias')
            .select('fecha_hora, valor_mgdl')
            .gte('fecha_hora', r.desde + ' 00:00:00')
            .lte('fecha_hora', r.hasta + ' 23:59:59')
            .order('fecha_hora', { ascending: true })
          return [r.id, data || []]
        })
      )
      if (cancelled) return
      setDatosPorRango(Object.fromEntries(results))
      setLoading(false)
    }
    load()
    return () => { cancelled = true }
  }, [rangesKey]) // eslint-disable-line react-hooks/exhaustive-deps

  function addRange() {
    setRanges(prev => [
      ...prev,
      { id: nextId(), desde: '', hasta: '', color: PALETTE[prev.length % PALETTE.length], label: '' },
    ])
  }
  function removeRange(id) {
    setRanges(prev => prev.filter(r => r.id !== id))
    setDatosPorRango(prev => { const n = { ...prev }; delete n[id]; return n })
  }
  function updateRange(id, field, value) {
    setRanges(prev => prev.map(r => (r.id === id ? { ...r, [field]: value } : r)))
  }

  // Contexto para el asistente de análisis
  usePublicarContexto({
    vista: 'Tendencias por horario',
    franja: `${horaDesde}–${horaHasta}`,
    rangos: ranges.filter(r => r.desde && r.hasta).length
      ? ranges.filter(r => r.desde && r.hasta).map(r => `${r.desde}..${r.hasta}`).join(' / ')
      : null,
  })

  function labelDe(r) {
    if (r.label.trim()) return r.label.trim()
    if (r.desde && r.hasta) return `${isoToDisplay(r.desde)}–${isoToDisplay(r.hasta)}`
    return 'Rango'
  }

  // ── Construcción de datasets ────────────────────────────────────────────
  const { datasets, yScale, hayDatos } = useMemo(() => {
    const hd = parseHora(horaDesde)
    const hh = parseHora(horaHasta)
    const ds = []
    const allY = []

    for (const r of ranges) {
      const raw = datosPorRango[r.id]
      if (!raw || !raw.length) continue

      // Puntos crudos dentro de la franja horaria: {x: horaDecimal, y: valor}
      const pts = []
      for (const lec of raw) {
        const hx = horaDecimalDe(lec.fecha_hora)
        if (hx === null || hx < hd || hx > hh) continue
        pts.push({ x: hx, y: lec.valor_mgdl })
      }
      if (!pts.length) continue

      // Promedios por hora entera
      const buckets = {}
      for (const p of pts) {
        const hInt = Math.floor(p.x)
        if (!buckets[hInt]) buckets[hInt] = { sum: 0, n: 0 }
        buckets[hInt].sum += p.y
        buckets[hInt].n += 1
      }
      const avgPoints = Object.keys(buckets)
        .map(Number)
        .sort((a, b) => a - b)
        .map(h => ({ x: h, y: Math.round((buckets[h].sum / buckets[h].n) * 10) / 10 }))

      if (showAvg && avgPoints.length) {
        avgPoints.forEach(p => allY.push(p.y))
        ds.push({
          label: labelDe(r),
          data: avgPoints,
          borderColor: r.color,
          backgroundColor: r.color,
          pointRadius: 3,
          tension: 0.3,
          _kind: 'avg',
        })
      }

      // Recta de regresión sobre puntos crudos, dibujada en la franja horaria
      if (showReg) {
        const reg = linreg(pts)
        if (reg) {
          const y0 = reg.a + reg.b * hd
          const y1 = reg.a + reg.b * hh
          allY.push(y0, y1)
          ds.push({
            label: `${labelDe(r)} (tendencia)`,
            data: [{ x: hd, y: Math.round(y0 * 10) / 10 }, { x: hh, y: Math.round(y1 * 10) / 10 }],
            borderColor: r.color,
            backgroundColor: r.color,
            borderDash: [6, 4],
            pointRadius: 0,
            borderWidth: 2,
            tension: 0,
            _kind: 'reg',
          })
        }
      }
    }

    return { datasets: ds, yScale: niceYScale(allY), hayDatos: ds.length > 0 }
  }, [datosPorRango, ranges, horaDesde, horaHasta, showAvg, showReg])

  const chartData = { datasets }

  const chartOptions = useMemo(() => ({
    responsive: true,
    animation: false,
    parsing: false,
    plugins: {
      legend: { display: false }, // usamos leyenda propia por color de rango
      tooltip: {
        callbacks: {
          title: items => {
            const h = items[0]?.parsed?.x
            return h == null ? '' : `${String(Math.round(h)).padStart(2, '0')}:00`
          },
          label: ctx => `${ctx.dataset.label}: ${ctx.parsed.y} mg/dL`,
        },
      },
    },
    scales: {
      y: {
        min: yScale.min,
        max: yScale.max,
        title: { display: true, text: 'mg/dL' },
      },
      x: {
        type: 'linear',
        min: parseHora(horaDesde),
        max: parseHora(horaHasta),
        title: { display: true, text: 'Hora del día' },
        ticks: {
          stepSize: 1,
          callback: v => `${String(v).padStart(2, '0')}:00`,
          maxTicksLimit: 13,
        },
      },
    },
  }), [yScale, horaDesde, horaHasta])

  const horaValida = parseHora(horaDesde) < parseHora(horaHasta)

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Dashboard Tendencias Glicemia</h1>
      <p className="text-sm text-gray-500 -mt-4">
        Perfil de glicemia por hora del día. Añade uno o más rangos de fechas para comparar sus tendencias
        dentro de una franja horaria.
      </p>

      {/* Franja horaria */}
      <div className="bg-white rounded-xl border border-gray-200 p-5 flex flex-wrap gap-4 items-end">
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Hora desde</label>
          <input type="time" value={horaDesde} onChange={e => setHoraDesde(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-600 mb-1">Hora hasta</label>
          <input type="time" value={horaHasta} onChange={e => setHoraHasta(e.target.value)}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
        </div>
        {!horaValida && (
          <span className="text-xs text-red-600 self-center">La hora «desde» debe ser menor que «hasta».</span>
        )}
        {/* Toggles de tendencia */}
        <div className="ml-auto flex items-end gap-2">
          <button
            onClick={() => setShowAvg(v => !v)}
            className={`text-sm rounded-lg px-4 py-2 border transition-colors ${showAvg ? 'bg-purple-600 text-white border-purple-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}
          >
            Promedios {showAvg ? 'On' : 'Off'}
          </button>
          <button
            onClick={() => setShowReg(v => !v)}
            className={`text-sm rounded-lg px-4 py-2 border transition-colors ${showReg ? 'bg-purple-600 text-white border-purple-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'}`}
          >
            Regresión {showReg ? 'On' : 'Off'}
          </button>
        </div>
      </div>

      {/* Rangos de fechas */}
      <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-gray-700">Rangos de fechas</h2>
          <button onClick={addRange} className="text-sm text-purple-700 hover:text-purple-900 font-medium">
            + Añadir rango
          </button>
        </div>
        {ranges.map(r => (
          <div key={r.id} className="flex flex-wrap items-end gap-3">
            <span className="w-4 h-4 rounded-full self-center" style={{ backgroundColor: r.color }} />
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Desde</label>
              <input type="date" value={r.desde} onChange={e => updateRange(r.id, 'desde', e.target.value)}
                className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Hasta</label>
              <input type="date" value={r.hasta} onChange={e => updateRange(r.id, 'hasta', e.target.value)}
                className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
            </div>
            <div className="flex-1 min-w-[160px]">
              <label className="block text-xs font-medium text-gray-600 mb-1">Nombre (opcional)</label>
              <input type="text" value={r.label} maxLength={30}
                onChange={e => updateRange(r.id, 'label', e.target.value)}
                placeholder={r.desde && r.hasta ? `${isoToDisplay(r.desde)}–${isoToDisplay(r.hasta)}` : 'Ej. Octubre'}
                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
            </div>
            {ranges.length > 1 && (
              <button onClick={() => removeRange(r.id)} className="text-red-400 hover:text-red-600 text-sm self-center pb-2">✕</button>
            )}
          </div>
        ))}
      </div>

      {/* Gráfica */}
      <div className="bg-white rounded-xl border border-gray-200 p-5">
        {hayDatos && (
          <div className="flex flex-wrap items-center gap-4 mb-3">
            {/* Leyenda propia por rango */}
            <div className="flex flex-wrap gap-4 text-xs text-gray-600">
              {ranges.filter(r => datosPorRango[r.id]?.length).map(r => (
                <span key={r.id} className="flex items-center gap-1.5">
                  <span className="w-3 h-0.5 inline-block" style={{ backgroundColor: r.color }} />
                  {labelDe(r)}
                </span>
              ))}
            </div>
            <div className="ml-auto">
              <ChartExportButton chartRef={chartRef} filename="tendencias_glicemia" />
            </div>
          </div>
        )}
        {loading && <p className="text-sm text-gray-400">Cargando…</p>}
        {!loading && !hayDatos && (
          <p className="text-sm text-gray-500 text-center py-12">
            Añade al menos un rango de fechas con datos para ver las tendencias.
          </p>
        )}
        {hayDatos && <Line ref={chartRef} data={chartData} options={chartOptions} />}
      </div>
    </div>
  )
}
