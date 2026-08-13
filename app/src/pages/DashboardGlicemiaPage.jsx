import { useEffect, useState, useRef, useMemo } from 'react'
import { useAuth } from '../lib/AuthContext'
import {
  Chart as ChartJS,
  CategoryScale,
  LinearScale,
  PointElement,
  LineElement,
  BarElement,
  BarController,
  Title,
  Tooltip,
  Legend,
} from 'chart.js'
import { Line, Bar } from 'react-chartjs-2'
import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'
import { supabase } from '../lib/supabase'
import ChartExportButton from '../components/ChartExportButton'
import { usePublicarContexto } from '../lib/ChatContext'

// Pinta una banda translúcida entre opts.min y opts.max en el eje Y, detrás de
// los puntos/líneas. Solo se dibuja en el gráfico que declara plugins.refBand
// en sus opciones (los demás gráficos no se ven afectados).
const refBandPlugin = {
  id: 'refBand',
  beforeDatasetsDraw(chart, _args, opts) {
    if (!opts || opts.min == null || opts.max == null) return
    const { ctx, chartArea, scales } = chart
    if (!chartArea) return
    const yTop = scales.y.getPixelForValue(opts.max)
    const yBottom = scales.y.getPixelForValue(opts.min)
    ctx.save()
    ctx.fillStyle = opts.color || 'rgba(34,197,94,0.08)'
    ctx.fillRect(chartArea.left, yTop, chartArea.right - chartArea.left, yBottom - yTop)
    ctx.restore()
  },
}

// Rotula el número de lecturas de cada hora en la gráfica de dispersión.
// Todas las etiquetas van a la MISMA altura, justo por encima de la lectura
// más alta del conjunto: alinearlas sobre el máximo de cada columna daría una
// fila irregular y difícil de leer.
const hourCountsPlugin = {
  id: 'hourCounts',
  afterDatasetsDraw(chart, _args, opts) {
    const conteos = opts?.conteos
    if (!conteos?.length) return
    const { ctx, chartArea, scales } = chart
    if (!chartArea) return

    // Un poco por encima del punto más alto, sin salirse del área de dibujo
    const yMaxDato = scales.y.getPixelForValue(opts.valorMaximo)
    const y = Math.max(chartArea.top + 9, yMaxDato - 14)

    ctx.save()
    ctx.font = '10px sans-serif'
    ctx.fillStyle = '#6b7280'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'

    let ultimoX = -Infinity
    conteos.forEach(({ hora, n }) => {
      const x = scales.x.getPixelForValue(hora)
      if (x < chartArea.left || x > chartArea.right) return
      // Evita amontonar etiquetas cuando las horas quedan muy juntas
      const ancho = ctx.measureText(`n=${n}`).width
      if (x - ultimoX < ancho + 6) return
      ctx.fillText(`n=${n}`, x, y)
      ultimoX = x
    })
    ctx.restore()
  },
}

ChartJS.register(
  CategoryScale, LinearScale, PointElement, LineElement, BarElement, BarController,
  Title, Tooltip, Legend, refBandPlugin, hourCountsPlugin
)

const UMBRAL_OPS = [
  { value: '', label: 'Sin umbral' },
  { value: 'gt', label: 'Mayor que' },
  { value: 'lt', label: 'Menor que' },
]

// Etiquetas de los 12 bins de 2h del histograma de hipoglucemias
const HIST_LABELS = ['00–02', '02–04', '04–06', '06–08', '08–10', '10–12',
  '12–14', '14–16', '16–18', '18–20', '20–22', '22–24']

function isoToDisplay(iso) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  return `${d}/${m}/${y}`
}

// Hora decimal a partir de "YYYY-MM-DD HH:MM[:SS]" (7.5 = 07:30)
function horaDecimalDe(fechaHora) {
  const s = (fechaHora || '').replace('T', ' ')
  const time = s.split(' ')[1] || ''
  const [h, m] = time.split(':').map(Number)
  if (Number.isNaN(h)) return null
  return h + (m || 0) / 60
}

export default function DashboardGlicemiaPage() {
  const { user } = useAuth()
  const [desde, setDesde] = useState('')
  const [hasta, setHasta] = useState('')
  const [minVal, setMinVal] = useState('')
  const [maxVal, setMaxVal] = useState('')
  const [umbralOp, setUmbralOp] = useState('')
  const [umbralVal, setUmbralVal] = useState('')
  const [notasFilter, setNotasFilter] = useState('')
  const [datos, setDatos] = useState([])
  const [loading, setLoading] = useState(true)
  const [printing, setPrinting] = useState(false)
  const [saveStatus, setSaveStatus] = useState('') // '' | 'saving' | 'saved' | 'error'
  const saveTimer = useRef(null)
  const [showHypoHist, setShowHypoHist] = useState(false) // histograma bajo demanda, OFF por defecto

  // Brush para zoom: coordenadas relativas al contenedor del gráfico
  const [brush, setBrush] = useState(null) // { x0, x1 } | null

  const datosRef = useRef([])
  useEffect(() => { datosRef.current = datos }, [datos])

  const chartRef = useRef(null)
  const chartContainerRef = useRef(null)
  const scatterChartRef = useRef(null)
  const hypoHistRef = useRef(null)

  useEffect(() => { fetchDatos() }, [desde, hasta, minVal, maxVal, umbralOp, umbralVal, notasFilter])

  async function fetchDatos() {
    setLoading(true)

    // Aplica todos los filtros activos a una consulta base.
    const buildQuery = () => {
      let query = supabase
        .from('glicemias')
        .select('id, fecha_hora, valor_mgdl, notas')
        .order('fecha_hora', { ascending: true })

      if (desde) query = query.gte('fecha_hora', desde + ' 00:00:00')
      if (hasta) query = query.lte('fecha_hora', hasta + ' 23:59:59')
      if (minVal !== '') query = query.gte('valor_mgdl', parseFloat(minVal))
      if (maxVal !== '') query = query.lte('valor_mgdl', parseFloat(maxVal))
      if (umbralOp === 'gt' && umbralVal !== '') query = query.gt('valor_mgdl', parseFloat(umbralVal))
      if (umbralOp === 'lt' && umbralVal !== '') query = query.lt('valor_mgdl', parseFloat(umbralVal))
      if (notasFilter.trim()) query = query.ilike('notas', `%${notasFilter.trim()}%`)
      return query
    }

    // Supabase/PostgREST devuelve como máximo 1000 filas por consulta. Paginamos
    // con .range() hasta agotar los resultados para no truncar métricas ni gráfico.
    const PAGE = 1000
    const all = []
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await buildQuery().range(from, from + PAGE - 1)
      if (error || !data) break
      all.push(...data)
      if (data.length < PAGE) break
    }

    setDatos(all)
    setLoading(false)
  }

  function clearFilters() {
    setDesde(''); setHasta(''); setMinVal(''); setMaxVal(''); setUmbralOp(''); setUmbralVal(''); setNotasFilter('')
  }

  function formatDt(fechaHora) {
    const s = (fechaHora || '').replace('T', ' ')
    const [date, time = ''] = s.split(' ')
    const [yyyy, mm, dd] = (date || '').split('-')
    const hhmm = time.substring(0, 5)
    return `${dd}/${mm}/${yyyy} ${hhmm}`
  }

  // ── Edición en línea de la tabla (autoguardado al salir del campo) ───────
  function setLecturaLocal(id, field, value) {
    setDatos(prev => prev.map(r => (r.id === id ? { ...r, [field]: value } : r)))
  }
  async function saveLectura(row, field, value) {
    let payload
    if (field === 'valor_mgdl') {
      const n = value === '' ? null : Number(value)
      if (n === null || Number.isNaN(n)) return // valor_mgdl es NOT NULL: no persistir vacío/ inválido
      payload = { valor_mgdl: n }
    } else {
      payload = { notas: value === '' ? null : value }
    }
    setSaveStatus('saving')
    const { error: err } = await supabase.from('glicemias').update(payload).eq('id', row.id)
    setSaveStatus(err ? 'error' : 'saved')
    clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => setSaveStatus(''), 2000)
  }

  const cellInput = 'w-full bg-transparent border border-transparent rounded px-2 py-1 text-sm ' +
    'hover:border-gray-200 focus:border-purple-400 focus:ring-1 focus:ring-purple-400 focus:outline-none'

  // Contexto para el asistente de análisis
  usePublicarContexto({
    vista: 'Glicemias',
    desde: desde || null,
    hasta: hasta || null,
    umbral: umbralOp && umbralVal ? `${umbralOp === 'gt' ? '>' : '<'} ${umbralVal} mg/dL` : null,
    notas: notasFilter || null,
    registros: datos.length ? `${datos.length} lecturas` : null,
  })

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

  // ── Estadísticas del período ─────────────────────────────────────────────
  const stats = useMemo(() => {
    if (!datos.length) return null
    const vals = datos.map(r => r.valor_mgdl)
    const n = vals.length
    const mean = vals.reduce((a, b) => a + b, 0) / n
    const avg = Math.round(mean)

    // Mediana (promedio de los dos centrales si n es par)
    const sorted = [...vals].sort((a, b) => a - b)
    const mid = Math.floor(n / 2)
    const median = Math.round(n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2)

    // Desviación típica poblacional, redondeada (<.5 abajo, ≥.5 arriba)
    const variance = vals.reduce((s, v) => s + (v - mean) ** 2, 0) / n
    const std = Math.round(Math.sqrt(variance))

    return {
      avg,
      median,
      std,
      min: Math.min(...vals),
      max: Math.max(...vals),
      count: n,
      lows: vals.filter(v => v < 70).length,
      highs: vals.filter(v => v > 180).length,
      avgColor: avg > 180 ? 'text-red-600' : avg < 70 ? 'text-amber-500' : 'text-green-600',
    }
  }, [datos])

  // KPIs para incrustar en la imagen exportada (misma info que la barra en pantalla,
  // sin moverla; solo se usa al descargar el gráfico)
  const kpiItems = useMemo(() => {
    if (!stats) return null
    const avgHex = stats.avg > 180 ? '#dc2626' : stats.avg < 70 ? '#f59e0b' : '#16a34a'
    return [
      { label: 'Promedio', value: `${stats.avg} mg/dL`, color: avgHex },
      { label: 'Mínimo', value: `${stats.min}` },
      { label: 'Máximo', value: `${stats.max}` },
      { label: 'Mediana', value: `${stats.median} mg/dL` },
      { label: 'Desv. típica', value: `${stats.std} mg/dL` },
      { label: 'Lecturas', value: `${stats.count}` },
      { label: 'Bajos (<70)', value: `${stats.lows}`, color: '#f59e0b' },
      { label: 'Altos (>180)', value: `${stats.highs}`, color: '#dc2626' },
    ]
  }, [stats])

  // ── Brush: eventos de ratón sobre el contenedor del gráfico ─────────────
  function getContainerX(e) {
    const rect = chartContainerRef.current.getBoundingClientRect()
    return e.clientX - rect.left
  }

  function handleMouseDown(e) {
    // Solo botón primario
    if (e.button !== 0) return
    setBrush({ x0: getContainerX(e), x1: getContainerX(e) })
  }

  function handleMouseMove(e) {
    if (!brush) return
    setBrush(prev => ({ ...prev, x1: getContainerX(e) }))
  }

  function handleMouseUp(e) {
    if (!brush) return
    const { x0, x1 } = brush
    setBrush(null)

    // Ignorar clics sin arrastre real
    if (Math.abs(x1 - x0) < 8) return

    const chart = chartRef.current
    if (!chart || !datosRef.current.length) return

    // Convertir coordenadas del contenedor → coordenadas del canvas CSS
    const containerRect = chartContainerRef.current.getBoundingClientRect()
    const canvasRect = chart.canvas.getBoundingClientRect()
    const offsetX = canvasRect.left - containerRect.left

    const leftCanvas = Math.min(x0, x1) - offsetX
    const rightCanvas = Math.max(x0, x1) - offsetX

    // Mapear a índices usando la escala X del chart
    const xScale = chart.scales.x
    const i0 = Math.max(0, Math.floor(xScale.getValueForPixel(leftCanvas)))
    const i1 = Math.min(datosRef.current.length - 1, Math.ceil(xScale.getValueForPixel(rightCanvas)))

    if (i0 >= i1) return

    const minDate = datosRef.current[i0]?.fecha_hora?.substring(0, 10)
    const maxDate = datosRef.current[i1]?.fecha_hora?.substring(0, 10)
    if (minDate && maxDate) {
      setDesde(minDate)
      setHasta(maxDate)
    }
  }

  // ── Datos del gráfico ────────────────────────────────────────────────────
  // Etiqueta en dos líneas: ['dd/mm/aa', 'HH:MM'] → Chart.js la dibuja multilinea
  const labels = datos.map(r => {
    const s = (r.fecha_hora || '').replace('T', ' ')
    const [date, time = ''] = s.split(' ')
    const [yyyy, mm, dd] = (date || '').split('-')
    const yy = (yyyy || '').slice(2)
    return [`${dd}/${mm}/${yy}`, time.substring(0, 5)]
  })

  // Detectar qué estados existen en los datos filtrados (leyenda dinámica)
  const hasNormal = datos.some(r => r.valor_mgdl >= 70 && r.valor_mgdl <= 180)
  const hasHiper  = datos.some(r => r.valor_mgdl > 180)
  const hasHipo   = datos.some(r => r.valor_mgdl < 70)

  const chartData = {
    labels,
    datasets: [
      {
        label: 'Glicemia (mg/dL)',
        data: datos.map(r => r.valor_mgdl),
        borderColor: 'rgb(168,85,247)',
        backgroundColor: 'rgba(168,85,247,0.1)',
        pointBackgroundColor: datos.map(r =>
          r.valor_mgdl > 180 ? 'rgb(239,68,68)' : r.valor_mgdl < 70 ? 'rgb(245,158,11)' : 'rgb(34,197,94)'
        ),
        pointRadius: 4,
        tension: 0.3,
      },
      // Datasets fantasma — sin datos, solo para la leyenda interna del canvas.
      // Se incluyen dinámicamente según los estados presentes en los datos filtrados.
      ...(hasNormal ? [{ label: 'Normal (70–180)',      data: [], borderColor: 'rgb(34,197,94)',  pointBackgroundColor: 'rgb(34,197,94)'  }] : []),
      ...(hasHiper  ? [{ label: 'Hiperglucemia (>180)', data: [], borderColor: 'rgb(239,68,68)',  pointBackgroundColor: 'rgb(239,68,68)'  }] : []),
      ...(hasHipo   ? [{ label: 'Hipoglucemia (<70)',   data: [], borderColor: 'rgb(245,158,11)', pointBackgroundColor: 'rgb(245,158,11)' }] : []),
    ],
  }

  // Límites del eje Y compartidos por la gráfica de líneas y la de dispersión,
  // para que ambas usen exactamente la misma escala y sean comparables.
  const yBounds = useMemo(() => {
    const vals = datos.map(r => r.valor_mgdl)
    const dataMin = vals.length ? Math.min(...vals) : 40
    const dataMax = vals.length ? Math.max(...vals) : 250
    const pad = 15
    return {
      yMin: Math.max(0, Math.floor((dataMin - pad) / 10) * 10),
      yMax: Math.ceil((dataMax + pad) / 10) * 10,
    }
  }, [datos])

  const chartOptions = useMemo(() => {
    const { yMin, yMax } = yBounds

    return {
      responsive: true,
      animation: false,
      plugins: {
        legend: {
          position: 'top',
          labels: {
            usePointStyle: true,
            boxHeight: 8,
            generateLabels(chart) {
              return chart.data.datasets.map((ds, i) => ({
                text:            ds.label,
                fillStyle:       i === 0 ? ds.borderColor : ds.pointBackgroundColor,
                strokeStyle:     i === 0 ? ds.borderColor : ds.pointBackgroundColor,
                pointStyle:      i === 0 ? 'line' : 'circle',
                lineWidth:       i === 0 ? 3 : 0,
                // línea larga para Glicemia; círculos cuadrados (ancho = alto = 8)
                pointStyleWidth: i === 0 ? 28 : 8,
                hidden:          !chart.isDatasetVisible(i),
                datasetIndex:    i,
              }))
            },
          },
        },
        tooltip: {
          filter: item => item.datasetIndex === 0,
          callbacks: {
            afterLabel: ctx => {
              const d = datosRef.current[ctx.dataIndex]
              return d?.notas ? `Notas: ${d.notas}` : ''
            },
          },
        },
      },
      scales: {
        y: {
          min: yMin,
          max: yMax,
          title: { display: true, text: 'mg/dL', font: { size: 14, weight: 'bold' } },
        },
        x: {
          title: { display: true, text: 'Fecha y Hora', font: { size: 14, weight: 'bold' } },
          ticks: {
            maxTicksLimit: 14,
            maxRotation: 0,
            minRotation: 0,
            autoSkip: true,
          },
        },
      },
    }
  }, [yBounds]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Gráfico de dispersión: Glicemia por hora del día ─────────────────────
  const scatterGroups = useMemo(() => {
    const groups = { normal: [], hiper: [], hipo: [] }
    for (const r of datos) {
      const hx = horaDecimalDe(r.fecha_hora)
      if (hx === null) continue
      const pt = { x: hx, y: r.valor_mgdl, fecha_hora: r.fecha_hora, notas: r.notas }
      if (r.valor_mgdl > 180) groups.hiper.push(pt)
      else if (r.valor_mgdl < 70) groups.hipo.push(pt)
      else groups.normal.push(pt)
    }
    return groups
  }, [datos])

  // Lecturas por hora del día y valor máximo, para rotular la dispersión
  const scatterConteos = useMemo(() => {
    const porHora = {}
    let valorMaximo = 0
    for (const g of Object.values(scatterGroups)) {
      for (const p of g) {
        const h = Math.floor(p.x)
        porHora[h] = (porHora[h] || 0) + 1
        if (p.y > valorMaximo) valorMaximo = p.y
      }
    }
    return {
      // +0,5 centra la etiqueta en la franja de la hora, no en su inicio
      conteos: Object.keys(porHora)
        .map(Number)
        .sort((a, b) => a - b)
        .map(h => ({ hora: h + 0.5, n: porHora[h] })),
      valorMaximo,
    }
  }, [scatterGroups])

  const scatterData = {
    datasets: [
      ...(scatterGroups.normal.length ? [{
        label: 'Normal (70–180)',
        data: scatterGroups.normal,
        showLine: false,
        borderColor: 'rgb(34,197,94)',
        backgroundColor: 'rgba(34,197,94,0.55)',
        pointRadius: 4,
        pointHoverRadius: 6,
      }] : []),
      ...(scatterGroups.hiper.length ? [{
        label: 'Hiperglucemia (>180)',
        data: scatterGroups.hiper,
        showLine: false,
        borderColor: 'rgb(239,68,68)',
        backgroundColor: 'rgba(239,68,68,0.55)',
        pointRadius: 4,
        pointHoverRadius: 6,
      }] : []),
      ...(scatterGroups.hipo.length ? [{
        label: 'Hipoglucemia (<70)',
        data: scatterGroups.hipo,
        showLine: false,
        borderColor: 'rgb(245,158,11)',
        backgroundColor: 'rgba(245,158,11,0.55)',
        pointRadius: 4,
        pointHoverRadius: 6,
      }] : []),
    ],
  }

  const scatterOptions = useMemo(() => {
    const { yMin, yMax } = yBounds
    return {
      responsive: true,
      animation: false,
      plugins: {
        title: {
          display: true,
          text: 'Dispersión de Glicemia por Hora del Día',
          font: { size: 18, weight: 'bold' },
        },
        legend: { position: 'top' },
        refBand: { min: 70, max: 180, color: 'rgba(34,197,94,0.08)' },
        hourCounts: scatterConteos,
        tooltip: {
          callbacks: {
            title: items => {
              const d = items[0]?.raw
              if (!d) return ''
              const s = (d.fecha_hora || '').replace('T', ' ')
              const [date, time = ''] = s.split(' ')
              const [yyyy, mm, dd] = (date || '').split('-')
              return `${dd}-${mm}-${(yyyy || '').slice(2)} ${time.substring(0, 5)}`
            },
            label: ctx => `${ctx.dataset.label}: ${ctx.raw.y} mg/dL`,
            afterLabel: ctx => (ctx.raw?.notas ? `Notas: ${ctx.raw.notas}` : ''),
          },
        },
      },
      scales: {
        y: {
          min: yMin,
          max: yMax,
          title: { display: true, text: 'mg/dL', font: { size: 14, weight: 'bold' } },
        },
        x: {
          type: 'linear',
          min: 0,
          max: 24,
          title: { display: true, text: 'Hora del día', font: { size: 14, weight: 'bold' } },
          ticks: {
            stepSize: 2,
            callback: v => `${String(v).padStart(2, '0')}:00`,
          },
        },
      },
    }
  }, [yBounds, scatterConteos])

  // ── Histograma de hipoglucemias por hora del día (bajo demanda) ──────────
  const hypoHistogram = useMemo(() => {
    const bins = Array(12).fill(0)
    for (const r of datos) {
      if (r.valor_mgdl >= 70) continue // solo hipoglucemias (incluye las "LO" forzadas a 10)
      const hx = horaDecimalDe(r.fecha_hora)
      if (hx === null) continue
      const idx = Math.min(11, Math.max(0, Math.floor(hx / 2)))
      bins[idx]++
    }
    return bins
  }, [datos])

  const hypoTotal = hypoHistogram.reduce((a, b) => a + b, 0)

  const hypoHistData = {
    labels: HIST_LABELS,
    datasets: [{
      label: 'Hipoglucemias',
      data: hypoHistogram,
      backgroundColor: 'rgba(245,158,11,0.7)',
      borderColor: 'rgb(245,158,11)',
      borderWidth: 1,
      borderRadius: 4,
    }],
  }

  const hypoHistOptions = useMemo(() => ({
    responsive: true,
    animation: false,
    plugins: {
      title: {
        display: true,
        text: 'Histograma de Hipoglucemias por Hora del Día',
        font: { size: 18, weight: 'bold' },
      },
      legend: { display: false },
      tooltip: {
        callbacks: {
          label: ctx => `${ctx.parsed.y} lectura${ctx.parsed.y !== 1 ? 's' : ''}`,
        },
      },
    },
    scales: {
      x: {
        title: { display: true, text: 'Hora del día', font: { size: 14, weight: 'bold' } },
      },
      y: {
        beginAtZero: true,
        ticks: { precision: 0 },
        title: { display: true, text: 'Frecuencia absoluta', font: { size: 14, weight: 'bold' } },
      },
    },
  }), [])

  // ── Generación del PDF ───────────────────────────────────────────────────
  async function handlePrint() {
    if (!datos.length || !chartRef.current) return
    setPrinting(true)
    try {
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
      const pageWidth = doc.internal.pageSize.getWidth()

      // H1
      doc.setFontSize(18)
      doc.setFont('helvetica', 'bold')
      doc.text('Reporte de Glicemias MySugar Accu-Chek', pageWidth / 2, 20, { align: 'center' })

      // H2 – nombre del paciente
      const patientName = user?.user_metadata?.nombre || user?.email || 'Paciente'
      doc.setFontSize(13)
      doc.text(patientName, pageWidth / 2, 30, { align: 'center' })

      // H3 – período
      const periodoDesde = desde
        ? isoToDisplay(desde)
        : isoToDisplay(datos[0]?.fecha_hora?.substring(0, 10))
      const periodoHasta = hasta
        ? isoToDisplay(hasta)
        : isoToDisplay(datos[datos.length - 1]?.fecha_hora?.substring(0, 10))
      doc.setFontSize(11)
      doc.text(`Periodo: ${periodoDesde} - ${periodoHasta}`, 15, 40)

      // Estadísticas resumidas (en dos renglones para que quepan en A4)
      if (stats) {
        doc.setFont('helvetica', 'normal')
        doc.setFontSize(9)
        doc.text(
          `Promedio: ${stats.avg} mg/dL   |   Mediana: ${stats.median} mg/dL   |   Desv. típica: ${stats.std} mg/dL`,
          15, 47
        )
        doc.text(
          `Mín: ${stats.min}   |   Máx: ${stats.max}   |   Lecturas: ${stats.count}   |   Bajos (<70): ${stats.lows}   |   Altos (>180): ${stats.highs}`,
          15, 53
        )
      }

      // Gráfica de líneas (igual que en pantalla)
      const chartImgData = chartRef.current.toBase64Image('image/png', 1)
      doc.addImage(chartImgData, 'PNG', 10, 58, 190, 75)

      // Gráfica de dispersión por hora del día (igual que en pantalla; su título
      // y ejes ya van dibujados dentro de la propia imagen, no hace falta texto extra)
      if (scatterChartRef.current) {
        const scatterImgData = scatterChartRef.current.toBase64Image('image/png', 1)
        doc.addImage(scatterImgData, 'PNG', 10, 136, 190, 75)
      }

      // Histograma de hipoglucemias — solo si el toggle está activado en pantalla
      // (el reporte refleja exactamente lo que se ve, incluida la visibilidad bajo demanda)
      let tableStartY = 214
      if (showHypoHist) {
        doc.addPage()
        if (hypoHistRef.current) {
          const histImgData = hypoHistRef.current.toBase64Image('image/png', 1)
          doc.addImage(histImgData, 'PNG', 10, 15, 190, 80)
          tableStartY = 100
        } else {
          doc.setFont('helvetica', 'normal')
          doc.setFontSize(11)
          doc.text('No hay hipoglucemias en el período/filtros seleccionados.', 15, 20)
          tableStartY = 30
        }
      }

      // Tabla (más reciente primero)
      const tableRows = [...datos].reverse().map(r => {
        const val = r.valor_mgdl
        const estado = val > 180 ? 'Hiperglucemia' : val < 70 ? 'Hipoglucemia' : 'Normal'
        return [formatDt(r.fecha_hora), val, estado, r.notas || '—']
      })

      autoTable(doc, {
        startY: tableStartY,
        head: [['Fecha y Hora', 'mg/dL', 'Estado', 'Notas']],
        body: tableRows,
        styles: { fontSize: 8, cellPadding: 2 },
        headStyles: { fillColor: [168, 85, 247], textColor: 255, fontStyle: 'bold' },
        alternateRowStyles: { fillColor: [248, 245, 255] },
        didParseCell(data) {
          if (data.section === 'body' && data.column.index === 2) {
            const val = data.row.raw[1]
            if (val > 180) data.cell.styles.textColor = [220, 38, 38]
            else if (val < 70) data.cell.styles.textColor = [217, 119, 6]
            else data.cell.styles.textColor = [22, 163, 74]
          }
        },
      })

      const fileName = `reporte-glicemias_${periodoDesde.replace(/\//g, '-')}_${periodoHasta.replace(/\//g, '-')}.pdf`
      doc.save(fileName)
    } finally {
      setPrinting(false)
    }
  }

  const hasFilters = desde || hasta || minVal !== '' || maxVal !== '' || umbralOp || notasFilter

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Dashboard Glicemia</h1>
        {datos.length > 0 && (
          <button
            onClick={handlePrint}
            disabled={printing}
            className="flex items-center gap-2 bg-purple-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-purple-700 disabled:opacity-50 transition-colors"
          >
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M17 17h2a2 2 0 002-2v-4a2 2 0 00-2-2H5a2 2 0 00-2 2v4a2 2 0 002 2h2m2 4h6a2 2 0 002-2v-4a2 2 0 00-2-2H9a2 2 0 00-2 2v4a2 2 0 002 2zm8-12V5a2 2 0 00-2-2H9a2 2 0 00-2 2v4h10z" />
            </svg>
            {printing ? 'Generando PDF…' : 'Imprimir Reporte'}
          </button>
        )}
      </div>

      {/* Filtros */}
      <div className="bg-white rounded-xl border border-gray-200 p-5 space-y-4">
        <div className="flex flex-wrap gap-4 items-end">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Desde</label>
            <input type="date" value={desde} onChange={e => setDesde(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Hasta</label>
            <input type="date" value={hasta} onChange={e => setHasta(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">mg/dL mínimo</label>
            <input type="number" placeholder="ej. 70" value={minVal} onChange={e => setMinVal(e.target.value)}
              className="w-28 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
          </div>
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">mg/dL máximo</label>
            <input type="number" placeholder="ej. 180" value={maxVal} onChange={e => setMaxVal(e.target.value)}
              className="w-28 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
          </div>
        </div>

        <div className="flex flex-wrap gap-4 items-end">
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Filtro por umbral</label>
            <select value={umbralOp} onChange={e => setUmbralOp(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500">
              {UMBRAL_OPS.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
          {umbralOp && (
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Valor umbral (mg/dL)</label>
              <input type="number" value={umbralVal} onChange={e => setUmbralVal(e.target.value)}
                className="w-28 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
            </div>
          )}
          <div>
            <label className="block text-xs font-medium text-gray-600 mb-1">Contiene en notas</label>
            <input
              type="text"
              placeholder="Buscar texto…"
              value={notasFilter}
              onChange={e => setNotasFilter(e.target.value)}
              className="w-44 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-purple-500"
            />
          </div>
          {hasFilters && (
            <button onClick={clearFilters} className="text-sm text-gray-500 hover:text-gray-700 self-end pb-2">
              Limpiar filtros
            </button>
          )}
        </div>
      </div>

      {/* Gráfica con estadísticas y brush de zoom */}
      <div className="bg-white rounded-xl border border-gray-200">
        {!loading && datos.length > 0 && (
          <div className="flex justify-end px-5 pt-3">
            <ChartExportButton
              chartRef={chartRef}
              filename={`glicemia${desde ? '_' + desde : ''}${hasta ? '_' + hasta : ''}`}
              kpiItems={kpiItems}
            />
          </div>
        )}
        {!loading && stats && (
          <div className="flex flex-wrap items-center gap-6 px-5 pt-3 pb-2 border-b border-gray-100">
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Promedio</div>
              <div className={`text-2xl font-bold ${stats.avgColor}`}>{stats.avg} <span className="text-sm font-normal">mg/dL</span></div>
            </div>
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Mínimo</div>
              <div className="text-xl font-semibold text-gray-700">{stats.min}</div>
            </div>
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Máximo</div>
              <div className="text-xl font-semibold text-gray-700">{stats.max}</div>
            </div>
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Mediana</div>
              <div className="text-xl font-semibold text-gray-700">{stats.median} <span className="text-sm font-normal">mg/dL</span></div>
            </div>
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Desv. típica</div>
              <div className="text-xl font-semibold text-gray-700">{stats.std} <span className="text-sm font-normal">mg/dL</span></div>
            </div>
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Lecturas</div>
              <div className="text-xl font-semibold text-gray-700">{stats.count}</div>
            </div>
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Bajos (&lt;70)</div>
              <div className="text-xl font-semibold text-amber-500">{stats.lows}</div>
            </div>
            <div className="text-center">
              <div className="text-xs text-gray-500 mb-0.5">Altos (&gt;180)</div>
              <div className="text-xl font-semibold text-red-600">{stats.highs}</div>
            </div>
            <div className="ml-auto text-xs text-gray-400 italic self-end pb-1">
              Arrastra sobre la gráfica para aplicar un zoom de tiempo
            </div>
          </div>
        )}

        <div className="p-5">
          {loading && <p className="text-sm text-gray-400">Cargando…</p>}
          {!loading && datos.length === 0 && (
            <p className="text-sm text-gray-500 text-center py-12">No hay lecturas para los filtros seleccionados.</p>
          )}
          {!loading && datos.length > 0 && (
            /* Contenedor relativo: el overlay de selección se posiciona sobre el canvas */
            <div
              ref={chartContainerRef}
              className="relative select-none"
              style={{ cursor: brush ? 'col-resize' : 'crosshair' }}
              onMouseDown={handleMouseDown}
              onMouseMove={handleMouseMove}
              onMouseUp={handleMouseUp}
              onMouseLeave={() => setBrush(null)}
            >
              <Line ref={chartRef} data={chartData} options={chartOptions} />
              {brush && (
                <div
                  className="absolute top-0 bottom-0 pointer-events-none bg-purple-300/30 border-x-2 border-purple-500"
                  style={{
                    left: Math.min(brush.x0, brush.x1),
                    width: Math.max(1, Math.abs(brush.x1 - brush.x0)),
                  }}
                />
              )}
            </div>
          )}
        </div>
      </div>

      {/* Gráfica de dispersión: Glicemia por hora del día (mismos filtros) */}
      <div className="bg-white rounded-xl border border-gray-200">
        {!loading && datos.length > 0 && (
          <div className="flex justify-end px-5 pt-3">
            <ChartExportButton
              chartRef={scatterChartRef}
              filename={`dispersion_glicemia${desde ? '_' + desde : ''}${hasta ? '_' + hasta : ''}`}
            />
          </div>
        )}
        <div className="p-5">
          {loading && <p className="text-sm text-gray-400">Cargando…</p>}
          {!loading && datos.length === 0 && (
            <p className="text-sm text-gray-500 text-center py-12">No hay lecturas para los filtros seleccionados.</p>
          )}
          {!loading && datos.length > 0 && (
            <Line ref={scatterChartRef} data={scatterData} options={scatterOptions} />
          )}
        </div>
      </div>

      {/* Toggle: histograma de hipoglucemias bajo demanda */}
      {!loading && datos.length > 0 && (
        <div className="flex items-center gap-3">
          <button
            onClick={() => setShowHypoHist(v => !v)}
            className={`text-sm rounded-lg px-4 py-2 border transition-colors ${
              showHypoHist ? 'bg-purple-600 text-white border-purple-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
            }`}
          >
            Histograma Hipoglucemias {showHypoHist ? 'On' : 'Off'}
          </button>
          <span className="text-xs text-gray-400">
            {hypoTotal} hipoglucemia{hypoTotal !== 1 ? 's' : ''} en el período/filtros seleccionados
          </span>
        </div>
      )}

      {/* Gráfica: histograma de hipoglucemias por hora del día (bajo demanda) */}
      {showHypoHist && !loading && datos.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200">
          <div className="flex justify-end px-5 pt-3">
            <ChartExportButton
              chartRef={hypoHistRef}
              filename={`histograma_hipoglucemias${desde ? '_' + desde : ''}${hasta ? '_' + hasta : ''}`}
            />
          </div>
          <div className="p-5">
            {hypoTotal === 0 ? (
              <p className="text-sm text-gray-500 text-center py-12">
                No hay hipoglucemias en el período/filtros seleccionados.
              </p>
            ) : (
              <Bar ref={hypoHistRef} data={hypoHistData} options={hypoHistOptions} />
            )}
          </div>
        </div>
      )}

      {/* Tabla (editable) */}
      {!loading && datos.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-gray-200">
          <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-700">Lecturas <span className="font-normal text-gray-400">(editable)</span></h2>
            <SaveStatus />
          </div>
          <table className="w-full text-sm table-fixed">
            <thead className="bg-gray-50 text-gray-600">
              <tr>
                <th className="text-left px-4 py-3 font-medium w-[18%]">Fecha y hora</th>
                <th className="text-left px-4 py-3 font-medium w-[12%]">mg/dL</th>
                <th className="text-left px-4 py-3 font-medium w-[15%]">Estado</th>
                <th className="text-left px-4 py-3 font-medium w-[55%]">Notas</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {[...datos].reverse().map(r => {
                const estado = r.valor_mgdl > 180 ? 'hiperglucemia'
                  : r.valor_mgdl < 70 ? 'hipoglucemia'
                  : 'normal'
                const estadoStyle = {
                  hiperglucemia: 'text-red-600',
                  hipoglucemia: 'text-amber-600',
                  normal: 'text-green-600',
                }
                return (
                  <tr key={r.id} className="hover:bg-gray-50">
                    <td className="px-4 py-2 whitespace-nowrap">{formatDt(r.fecha_hora)}</td>
                    <td className="px-4 py-2 font-medium">
                      <input type="number" step="any" className={`${cellInput} w-full`}
                        value={r.valor_mgdl ?? ''}
                        onChange={e => setLecturaLocal(r.id, 'valor_mgdl', e.target.value)}
                        onBlur={e => saveLectura(r, 'valor_mgdl', e.target.value)} />
                    </td>
                    <td className={`px-4 py-2 whitespace-nowrap text-xs font-medium capitalize ${estadoStyle[estado]}`}>{estado}</td>
                    <td className="px-4 py-2 text-gray-500">
                      <input type="text" className={`${cellInput} w-full`} placeholder="—"
                        value={r.notas ?? ''}
                        onChange={e => setLecturaLocal(r.id, 'notas', e.target.value)}
                        onBlur={e => saveLectura(r, 'notas', e.target.value)} />
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          <div className="px-4 py-3 bg-gray-50 text-xs text-gray-500 border-t border-gray-100">
            {datos.length} lectura{datos.length !== 1 ? 's' : ''}
          </div>
        </div>
      )}
    </div>
  )
}
