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
import { jsPDF } from 'jspdf'
import autoTable from 'jspdf-autotable'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/AuthContext'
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

// ── Estadísticos para el diagrama de cajas ────────────────────────────────

/** Cuantil por interpolación lineal (equivalente al tipo 7 de R / numpy). */
function cuantil(ordenados, q) {
  const pos = (ordenados.length - 1) * q
  const base = Math.floor(pos)
  const resto = pos - base
  const siguiente = ordenados[base + 1]
  return siguiente !== undefined
    ? ordenados[base] + resto * (siguiente - ordenados[base])
    : ordenados[base]
}

/** Resumen de cinco números + media y atípicos (criterio de Tukey, 1,5×RIC). */
function estadisticosCaja(valores) {
  const ord = [...valores].filter(v => v !== null && !Number.isNaN(v)).sort((a, b) => a - b)
  const n = ord.length
  if (!n) return null

  const q1 = cuantil(ord, 0.25)
  const mediana = cuantil(ord, 0.5)
  const q3 = cuantil(ord, 0.75)
  const ric = q3 - q1
  const vallaInf = q1 - 1.5 * ric
  const vallaSup = q3 + 1.5 * ric

  const dentro = ord.filter(v => v >= vallaInf && v <= vallaSup)
  const atipicos = ord.filter(v => v < vallaInf || v > vallaSup)

  return {
    n,
    min: ord[0],
    max: ord[n - 1],
    q1,
    mediana,
    q3,
    media: ord.reduce((a, b) => a + b, 0) / n,
    bigoteInf: dentro.length ? dentro[0] : ord[0],
    bigoteSup: dentro.length ? dentro[dentro.length - 1] : ord[n - 1],
    atipicos,
    valores: ord,
  }
}

/**
 * Estadísticos de un grupo a partir de una lista de atípicos ya identificada.
 *
 * Los atípicos se determinan UNA sola vez sobre el conjunto completo del
 * parámetro y esa misma lista se aplica a los tres grupos. Calcularlos por
 * grupo daba resultados incoherentes: una medición podía quedar excluida de
 * "Todas" y a la vez conservarse en "Hospitalización", porque las vallas de
 * cada subconjunto son distintas.
 */
function estadisticosGrupo(valores, atipicosGlobales, incluirAtipicos) {
  const esAtipico = v => atipicosGlobales.includes(v)
  const usados = incluirAtipicos ? valores : valores.filter(v => !esAtipico(v))

  const base = estadisticosCaja(usados)
  if (!base) return null

  // Los bigotes llegan hasta el extremo no atípico, según el mismo criterio
  const dentro = usados.filter(v => !esAtipico(v))

  return {
    ...base,
    atipicos: incluirAtipicos ? usados.filter(esAtipico) : [],
    bigoteInf: dentro.length ? Math.min(...dentro) : base.min,
    bigoteSup: dentro.length ? Math.max(...dentro) : base.max,
    excluidos: incluirAtipicos ? 0 : valores.length - usados.length,
  }
}

// Con menos de 5 observaciones los cuartiles no son informativos: se dibujan
// los puntos y la mediana, pero no la caja, para no sugerir más precisión de
// la que respaldan los datos.
const MIN_N_CAJA = 5

// Jerarquía visual: la mediana es el estadístico principal, así que lleva
// color propio y el trazo más fuerte. La caja y los bigotes son contexto y se
// mantienen tenues. Media y atípicos se distinguen además por FORMA (rombo y
// círculo hueco), de modo que siguen siendo legibles sin depender del color.
const BOX_COLORES = {
  cajaFondo: 'rgba(59,130,246,0.10)',
  cajaBorde: 'rgba(37,99,235,0.55)',
  bigote:    'rgba(37,99,235,0.45)',
  mediana:   'rgb(109,40,217)',    // violeta intenso
  media:     'rgb(217,119,6)',     // ámbar
  atipico:   'rgb(220,38,38)',     // rojo
  punto:     'rgba(71,85,105,0.45)', // gris pizarra neutro
}

/**
 * Dibuja el diagrama de cajas sobre el lienzo.
 * Chart.js no trae este tipo de gráfico; se compone a mano a partir de las
 * escalas, lo que además evita añadir una dependencia al proyecto.
 */
const boxPlotPlugin = {
  id: 'boxPlot',

  // Banda de referencia por detrás de todo
  beforeDatasetsDraw(chart, _args, opts) {
    if (!opts?.banda) return
    const { ctx, chartArea, scales } = chart
    if (!chartArea) return
    const { min, max } = opts.banda
    const yTop = scales.y.getPixelForValue(max)
    const yBot = scales.y.getPixelForValue(min)
    ctx.save()
    ctx.fillStyle = 'rgba(34,197,94,0.12)'
    ctx.fillRect(chartArea.left, yTop, chartArea.right - chartArea.left, yBot - yTop)
    ctx.restore()
  },

  afterDatasetsDraw(chart, _args, opts) {
    const grupos = opts?.grupos
    if (!grupos?.length) return
    const { ctx, chartArea, scales } = chart
    if (!chartArea) return

    const C = BOX_COLORES
    const anchoCaja = Math.min(64, ((chartArea.right - chartArea.left) / grupos.length) * 0.36)

    ctx.save()
    grupos.forEach((g, i) => {
      const s = g.stats
      if (!s) return
      const cx = scales.x.getPixelForValue(i)
      const py = v => scales.y.getPixelForValue(v)

      if (s.n >= MIN_N_CAJA) {
        // Bigotes: finos y tenues, son el elemento menos relevante
        ctx.strokeStyle = C.bigote
        ctx.lineWidth = 1.25
        ctx.beginPath()
        ctx.moveTo(cx, py(s.bigoteSup)); ctx.lineTo(cx, py(s.q3))
        ctx.moveTo(cx, py(s.q1));        ctx.lineTo(cx, py(s.bigoteInf))
        ctx.stroke()

        const tope = anchoCaja * 0.32
        ctx.beginPath()
        ctx.moveTo(cx - tope, py(s.bigoteSup)); ctx.lineTo(cx + tope, py(s.bigoteSup))
        ctx.moveTo(cx - tope, py(s.bigoteInf)); ctx.lineTo(cx + tope, py(s.bigoteInf))
        ctx.stroke()

        // Caja Q1–Q3: relleno muy suave, es contexto, no protagonista
        const yQ3 = py(s.q3)
        const alto = Math.max(1, py(s.q1) - yQ3)
        ctx.fillStyle = C.cajaFondo
        ctx.strokeStyle = C.cajaBorde
        ctx.lineWidth = 1.25
        ctx.fillRect(cx - anchoCaja / 2, yQ3, anchoCaja, alto)
        ctx.strokeRect(cx - anchoCaja / 2, yQ3, anchoCaja, alto)
      }

      // Puntos individuales: neutros y pequeños, para no competir con la caja
      s.valores.forEach((v, k) => {
        const jitter = ((k % 5) - 2) * (anchoCaja * 0.12)
        ctx.beginPath()
        ctx.arc(cx + jitter, py(v), 2.2, 0, Math.PI * 2)
        ctx.fillStyle = C.punto
        ctx.fill()
      })

      // Atípicos: círculo hueco rojo, la forma los distingue del resto
      s.atipicos.forEach(v => {
        ctx.beginPath()
        ctx.arc(cx, py(v), 4.5, 0, Math.PI * 2)
        ctx.strokeStyle = C.atipico
        ctx.lineWidth = 1.75
        ctx.stroke()
      })

      // Media: rombo ámbar
      const ym = py(s.media)
      ctx.beginPath()
      ctx.moveTo(cx, ym - 5); ctx.lineTo(cx + 5, ym)
      ctx.lineTo(cx, ym + 5); ctx.lineTo(cx - 5, ym)
      ctx.closePath()
      ctx.fillStyle = C.media
      ctx.fill()
      ctx.strokeStyle = '#fff'
      ctx.lineWidth = 1
      ctx.stroke()

      // Mediana: el estadístico principal -> color propio, trazo grueso y
      // ligeramente más ancho que la caja, con halo blanco para que resalte
      // por encima de los puntos.
      const ymed = py(s.mediana)
      const semi = anchoCaja / 2 + 4
      ctx.strokeStyle = '#fff'
      ctx.lineWidth = 6
      ctx.beginPath()
      ctx.moveTo(cx - semi, ymed); ctx.lineTo(cx + semi, ymed)
      ctx.stroke()
      ctx.strokeStyle = C.mediana
      ctx.lineWidth = 3.5
      ctx.beginPath()
      ctx.moveTo(cx - semi, ymed); ctx.lineTo(cx + semi, ymed)
      ctx.stroke()
    })

    // Leyenda: se dibuja en el margen superior (fuera del área de datos), así
    // nunca puede solaparse con las cajas. Centrada horizontalmente.
    // "Atípico" solo aparece si hay alguno dibujado: al excluirlos, el símbolo
    // desaparece del gráfico y no debe quedar huérfano en la leyenda.
    const hayAtipicos = grupos.some(g => g.stats?.atipicos?.length)
    const items = [
      { tipo: 'linea',   color: C.mediana, texto: 'Mediana' },
      { tipo: 'rombo',   color: C.media,   texto: 'Media' },
      ...(hayAtipicos ? [{ tipo: 'circulo', color: C.atipico, texto: 'Atípico' }] : []),
      { tipo: 'punto',   color: C.punto,   texto: 'Medición' },
    ]
    ctx.font = '11px sans-serif'
    ctx.textBaseline = 'middle'
    ctx.textAlign = 'left'

    const SIMBOLO = 16, HUECO = 6, SEPARACION = 18
    const anchoTotal = items.reduce(
      (t, it) => t + SIMBOLO + HUECO + ctx.measureText(it.texto).width + SEPARACION, 0
    ) - SEPARACION

    let lx = (chartArea.left + chartArea.right) / 2 - anchoTotal / 2
    const ly = chartArea.top - 14

    items.forEach(it => {
      const sx = lx + SIMBOLO / 2
      ctx.lineWidth = 1.5
      if (it.tipo === 'linea') {
        ctx.strokeStyle = it.color; ctx.lineWidth = 3.5
        ctx.beginPath(); ctx.moveTo(sx - 7, ly); ctx.lineTo(sx + 7, ly); ctx.stroke()
      } else if (it.tipo === 'rombo') {
        ctx.beginPath()
        ctx.moveTo(sx, ly - 5); ctx.lineTo(sx + 5, ly)
        ctx.lineTo(sx, ly + 5); ctx.lineTo(sx - 5, ly)
        ctx.closePath(); ctx.fillStyle = it.color; ctx.fill()
      } else if (it.tipo === 'circulo') {
        ctx.beginPath(); ctx.arc(sx, ly, 4.5, 0, Math.PI * 2)
        ctx.strokeStyle = it.color; ctx.lineWidth = 1.75; ctx.stroke()
      } else {
        ctx.beginPath(); ctx.arc(sx, ly, 2.2, 0, Math.PI * 2)
        ctx.fillStyle = it.color; ctx.fill()
      }
      ctx.fillStyle = '#4b5563'
      ctx.fillText(it.texto, lx + SIMBOLO + HUECO, ly)
      lx += SIMBOLO + HUECO + ctx.measureText(it.texto).width + SEPARACION
    })

    ctx.restore()
  },
}

ChartJS.register(CategoryScale, LinearScale, PointElement, LineElement, Title, Tooltip, Legend, Filler, statusLegendPlugin, boxPlotPlugin)

export default function DashboardAnaliticasPage() {
  const [parametros, setParametros] = useState([])
  const [selectedParam, setSelectedParam] = useState('')
  const [desde, setDesde] = useState('')
  const [hasta, setHasta] = useState('')
  const [datos, setDatos] = useState([])
  const [loading, setLoading] = useState(false)
  const [saveStatus, setSaveStatus] = useState('') // '' | 'saving' | 'saved' | 'error'
  const [printing, setPrinting] = useState(false)
  const [showBoxPlot, setShowBoxPlot] = useState(false) // bajo demanda, OFF por defecto
  const [incluirAtipicos, setIncluirAtipicos] = useState(true)          // diagrama de cajas
  const [incluirAtipicosLinea, setIncluirAtipicosLinea] = useState(true) // gráfica temporal
  const chartRef = useRef(null)
  const boxPlotRef = useRef(null)
  const saveTimer = useRef(null)
  const { user } = useAuth()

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

  // Atípicos de la serie, con el MISMO criterio (Tukey 1,5×RIC) que el
  // diagrama de cajas, para que ambas gráficas excluyan exactamente lo mismo.
  const atipicosSerie = (() => {
    const s = estadisticosCaja(datos.map(r => num(r.valor)))
    return s ? s.atipicos : []
  })()

  // Conjunto que alimenta SOLO la gráfica temporal. Las tablas siguen usando
  // `datos` completo: son el registro de datos y además son editables.
  const datosLinea =
    incluirAtipicosLinea || !atipicosSerie.length
      ? datos
      : datos.filter(r => !atipicosSerie.includes(num(r.valor)))

  const excluidosLinea = datos.length - datosLinea.length

  // dd-mm-aaaa para el eje X y el tooltip
  const labels = datosLinea.map(r => {
    const [y, m, d] = (r.analiticas.fecha || '').split('-')
    return y ? `${d}-${m}-${y}` : ''
  })
  const valores = datosLinea.map(r => num(r.valor))
  const rangoMin = datosLinea.map(r => num(r.rango_min))
  const rangoMax = datosLinea.map(r => num(r.rango_max))
  const unidad = datos[0]?.unidad || ''

  // Calcular banda de referencia como área rellena entre rango_min y rango_max
  const hasRange = datosLinea.some(r => num(r.rango_min) !== null && num(r.rango_max) !== null)

  // Estados presentes en los datos filtrados (para la leyenda dentro del lienzo)
  const rangoStates = datosLinea.map(r => {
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
        pointBackgroundColor: datosLinea.map(r => {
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

  // Escala Y ceñida a los datos. Se descartó el redondeo a un paso "bonito"
  // porque inflaba el rango (unos datos de 0,45–3,41 acababan sobre un eje
  // 0–4,8) y dejaba la curva aplastada. Chart.js elige las marcas.
  const yScale = (() => {
    const vals = valores.filter(v => v !== null)
    if (!vals.length) return { min: 0, max: 100 }
    const dataMin = Math.min(...vals)
    const dataMax = Math.max(...vals)
    const span = dataMax - dataMin || dataMax || 1

    // Los límites de referencia se incorporan solo si caen cerca de los datos:
    // un rango_max muy por encima estiraría el eje sin aportar nada.
    const cerca = v =>
      v !== null && v >= dataMin - span * 0.5 && v <= dataMax + span * 0.5
    const refs = [...rangoMin, ...rangoMax].filter(cerca)

    const lo = Math.min(dataMin, ...refs)
    const hi = Math.max(dataMax, ...refs)
    const pad = (hi - lo || hi || 1) * 0.08
    return { min: Math.max(0, lo - pad), max: hi + pad }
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
            const d = datosLinea[ctx.dataIndex]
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

  // ── Diagrama de cajas ────────────────────────────────────────────────────
  // El campo `tipo` es texto libre (28 variantes distintas), así que la
  // clasificación se hace por palabra clave sobre el texto normalizado.
  const normalizaTexto = s =>
    (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')

  const gruposCaja = (() => {
    const valorDe = r => num(r.valor)
    const todos = datos.map(valorDe).filter(v => v !== null)
    const hosp = datos.filter(r => normalizaTexto(r.analiticas?.tipo).includes('hospi'))
      .map(valorDe).filter(v => v !== null)
    const ctrl = datos.filter(r => normalizaTexto(r.analiticas?.tipo).includes('control'))
      .map(valorDe).filter(v => v !== null)

    // Se reutiliza la lista de atípicos de la serie completa (la misma que usa
    // la gráfica temporal), de modo que los tres grupos excluyan lo mismo.
    return [
      { etiqueta: 'Todas', stats: estadisticosGrupo(todos, atipicosSerie, incluirAtipicos) },
      { etiqueta: 'Hospitalización', stats: estadisticosGrupo(hosp, atipicosSerie, incluirAtipicos) },
      { etiqueta: 'Control', stats: estadisticosGrupo(ctrl, atipicosSerie, incluirAtipicos) },
    ]
  })()

  const totalExcluidos = gruposCaja.reduce((t, g) => t + (g.stats?.excluidos || 0), 0)

  const hayDatosCaja = gruposCaja.some(g => g.stats)

  // Banda de referencia: primer par de rangos no nulo de los datos filtrados
  const bandaRef = (() => {
    const conRango = datos.find(r => num(r.rango_min) !== null && num(r.rango_max) !== null)
    return conRango
      ? { min: num(conRango.rango_min), max: num(conRango.rango_max) }
      : null
  })()

  // Escala Y del diagrama: ceñida a los datos para aprovechar la altura.
  // A diferencia de la gráfica de líneas, aquí NO se redondea a un paso
  // "bonito": ese redondeo inflaba el rango (unos datos de 1,9–15 acababan
  // dibujándose sobre un eje 0–20) y encogía las cajas. Chart.js elige las
  // marcas dentro del rango que le damos.
  const yScaleCaja = (() => {
    const vals = gruposCaja.flatMap(g => g.stats?.valores || [])
    if (!vals.length) return { min: 0, max: 100 }
    const dataMin = Math.min(...vals)
    const dataMax = Math.max(...vals)
    const span = dataMax - dataMin || dataMax || 1

    // La banda de referencia se incluye solo si queda cerca de los datos. Con
    // neutrófilos, por ejemplo, el rango llega a 6,6 mientras las cajas están
    // entre 0,4 y 3,4: incluirlo aplastaría las cajas contra el suelo.
    const cerca = v => v >= dataMin - span * 0.5 && v <= dataMax + span * 0.5
    const refs = bandaRef ? [bandaRef.min, bandaRef.max].filter(cerca) : []

    const lo = Math.min(dataMin, ...refs)
    const hi = Math.max(dataMax, ...refs)
    const pad = (hi - lo || hi || 1) * 0.08
    return { min: Math.max(0, lo - pad), max: hi + pad }
  })()

  const boxPlotData = {
    // Etiqueta multilínea: Chart.js dibuja la n bajo el nombre del grupo, sin
    // riesgo de solaparse (antes se pintaba a mano bajo el eje).
    labels: gruposCaja.map(g => [g.etiqueta, `n=${g.stats?.n ?? 0}`]),
    datasets: [{ label: 'Distribución', data: [null, null, null], pointRadius: 0 }],
  }

  const boxPlotOptions = {
    responsive: true,
    animation: false,
    // Más alto que ancho de lo habitual (por defecto 2): da recorrido vertical
    // a las cajas, que es donde está la información.
    aspectRatio: 1.7,
    plugins: {
      legend: { display: false },
      tooltip: { enabled: false },      // el dibujo es manual: los datos van en la tabla
      title: {
        display: true,
        text: `Distribución de ${paramTitle}`,
        font: { size: 18, weight: 'bold' },
        // El hueco inferior del título es la banda donde se dibuja la leyenda;
        // así queda entre el título y el área de datos, sin solaparse con nada.
        padding: { top: 2, bottom: 34 },
      },
      boxPlot: { grupos: gruposCaja, banda: bandaRef },
    },
    scales: {
      y: {
        min: yScaleCaja.min,
        max: yScaleCaja.max,
        title: { display: !!unidad, text: unidad, font: { size: 14, weight: 'bold' } },
      },
      // offset: true centra cada categoría en su banda y deja margen en los
      // extremos, de modo que las cajas de "Todas" y "Control" no se recorten.
      x: { offset: true, grid: { display: false } },
    },
  }

  const fmtNum = v =>
    v === null || v === undefined ? '—' : String(Number(Number(v).toFixed(2)))

  // ── Generación del PDF ───────────────────────────────────────────────────
  function fechaDisplay(iso) {
    if (!iso) return ''
    const [y, m, d] = iso.split('-')
    return `${d}/${m}/${y}`
  }

  async function handlePrint() {
    if (!datos.length || !chartRef.current) return
    setPrinting(true)
    try {
      const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' })
      const pageWidth = doc.internal.pageSize.getWidth()

      // H1
      doc.setFontSize(18)
      doc.setFont('helvetica', 'bold')
      doc.text('Reporte de Analíticas', pageWidth / 2, 20, { align: 'center' })

      // H2 – nombre del paciente
      const patientName = user?.user_metadata?.nombre || user?.email || 'Paciente'
      doc.setFontSize(13)
      doc.text(patientName, pageWidth / 2, 30, { align: 'center' })

      // H3 – parámetro y período (los filtros activos en pantalla)
      const periodoDesde = fechaDisplay(desde || datos[0]?.analiticas?.fecha)
      const periodoHasta = fechaDisplay(hasta || datos[datos.length - 1]?.analiticas?.fecha)
      doc.setFontSize(11)
      doc.text(`Parámetro: ${paramTitle}${unidad ? ` (${unidad})` : ''}`, 15, 40)
      doc.text(`Periodo: ${periodoDesde} - ${periodoHasta}`, 15, 46)

      // Resumen de valores
      const vals = valores.filter(v => v !== null)
      if (vals.length) {
        const media = vals.reduce((a, b) => a + b, 0) / vals.length
        // El resumen se calcula sobre lo que realmente muestra la gráfica
        const fueraRango = datosLinea.filter(r => {
          const rmin = num(r.rango_min), rmax = num(r.rango_max), val = num(r.valor)
          return rmin !== null && rmax !== null && (val < rmin || val > rmax)
        }).length
        doc.setFont('helvetica', 'normal')
        doc.setFontSize(9)
        doc.text(
          `Mediciones: ${vals.length}   |   Mín: ${Math.min(...vals)}   |   Máx: ${Math.max(...vals)}   |   `
          + `Media: ${Number(media.toFixed(2))}   |   Fuera de rango: ${fueraRango}`,
          15, 53
        )
        if (!incluirAtipicosLinea && excluidosLinea > 0) {
          doc.setFontSize(8)
          doc.setTextColor(120)
          doc.text(
            `Grafica y resumen calculados excluyendo ${excluidosLinea} valor(es) atipico(s). `
            + 'La tabla de valores conserva todos los registros.',
            15, 57.5
          )
          doc.setTextColor(0)
        }
      }

      // Gráfica (título, ejes y leyenda ya van dibujados dentro de la imagen)
      const chartImgData = chartRef.current.toBase64Image('image/png', 1)
      doc.addImage(chartImgData, 'PNG', 10, 58, 190, 75)

      // Diagrama de cajas — solo si está activado en pantalla, para que el
      // reporte refleje exactamente lo que ve el usuario.
      let valoresTituloY = 140
      if (showBoxPlot && hayDatosCaja && boxPlotRef.current) {
        doc.addPage()
        const boxImg = boxPlotRef.current.toBase64Image('image/png', 1)
        doc.addImage(boxImg, 'PNG', 10, 15, 190, 80)

        autoTable(doc, {
          startY: 102,
          head: [['Grupo', 'n', 'Mín', 'Q1', 'Mediana', 'Media', 'Q3', 'Máx', 'Atípicos']],
          body: gruposCaja.map(g => [
            g.etiqueta,
            g.stats?.n ?? 0,
            fmtNum(g.stats?.min),
            g.stats && g.stats.n >= 5 ? fmtNum(g.stats.q1) : '—',
            fmtNum(g.stats?.mediana),
            fmtNum(g.stats?.media),
            g.stats && g.stats.n >= 5 ? fmtNum(g.stats.q3) : '—',
            fmtNum(g.stats?.max),
            g.stats?.atipicos.length ? g.stats.atipicos.map(v => fmtNum(v)).join(', ') : '—',
          ]),
          styles: { fontSize: 8, cellPadding: 2 },
          headStyles: { fillColor: [59, 130, 246], textColor: 255, fontStyle: 'bold' },
          alternateRowStyles: { fillColor: [239, 246, 255] },
        })

        doc.setFontSize(8)
        doc.setFont('helvetica', 'normal')
        doc.setTextColor(120)
        doc.text(
          'Con menos de 5 observaciones no se dibuja la caja ni se muestran los cuartiles.',
          15, doc.lastAutoTable.finalY + 5
        )
        if (!incluirAtipicos && totalExcluidos > 0) {
          doc.text(
            `Estadisticos recalculados descartando ${totalExcluidos} valor(es) atipico(s), `
            + 'identificados sobre el conjunto completo.',
            15, doc.lastAutoTable.finalY + 10
          )
        }
        doc.setTextColor(0)

        doc.addPage()
        valoresTituloY = 20
      }

      // Tabla de valores
      doc.setFontSize(11)
      doc.setFont('helvetica', 'bold')
      doc.text('Valores', 15, valoresTituloY)

      autoTable(doc, {
        startY: valoresTituloY + 4,
        head: [['Fecha', 'Valor', 'Unidad', 'Rango ref.', 'Estado', 'Nota']],
        body: datos.map(r => {
          const rmin = num(r.rango_min), rmax = num(r.rango_max), val = num(r.valor)
          const tieneRango = rmin !== null && rmax !== null
          const fuera = tieneRango && (val < rmin || val > rmax)
          return [
            fechaDisplay(r.analiticas?.fecha),
            r.valor,
            r.unidad || '—',
            tieneRango ? `${rmin} – ${rmax}` : '—',
            !tieneRango ? '—' : fuera ? 'Fuera de rango' : 'Normal',
            r.nota || '—',
          ]
        }),
        styles: { fontSize: 8, cellPadding: 2 },
        headStyles: { fillColor: [59, 130, 246], textColor: 255, fontStyle: 'bold' },
        alternateRowStyles: { fillColor: [239, 246, 255] },
        didParseCell(data) {
          if (data.section === 'body' && data.column.index === 4) {
            const estado = data.cell.raw
            if (estado === 'Fuera de rango') data.cell.styles.textColor = [220, 38, 38]
            else if (estado === 'Normal') data.cell.styles.textColor = [22, 163, 74]
          }
        },
      })

      // Tabla de exámenes de procedencia
      if (examenes.length) {
        // Si no queda sitio para el título más unas filas, empezar página nueva
        const pageHeight = doc.internal.pageSize.getHeight()
        let tituloY = doc.lastAutoTable.finalY + 10
        if (tituloY > pageHeight - 40) {
          doc.addPage()
          tituloY = 20
        }

        doc.setFontSize(11)
        doc.setFont('helvetica', 'bold')
        doc.text('Exámenes de los que provienen', 15, tituloY)

        autoTable(doc, {
          startY: tituloY + 4,
          head: [['#', 'Fecha', 'Laboratorio', 'Tipo']],
          body: examenes.map((e, i) => [
            i + 1,
            fechaDisplay(e.fecha),
            e.laboratorio || '—',
            e.tipo || '—',
          ]),
          styles: { fontSize: 8, cellPadding: 2 },
          headStyles: { fillColor: [107, 114, 128], textColor: 255, fontStyle: 'bold' },
          alternateRowStyles: { fillColor: [249, 250, 251] },
        })
      }

      const nombreParam = (selectedParam || 'analitica').replace(/\s+/g, '_')
      doc.save(`reporte-analiticas_${nombreParam}_${periodoDesde.replace(/\//g, '-')}_${periodoHasta.replace(/\//g, '-')}.pdf`)
    } finally {
      setPrinting(false)
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Dashboard Analíticas</h1>
        {!loading && datos.length > 0 && (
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
          <div className="flex items-center justify-between gap-4 mb-2">
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={incluirAtipicosLinea}
                onChange={e => setIncluirAtipicosLinea(e.target.checked)}
                className="rounded border-gray-300 text-blue-600 focus:ring-blue-500"
              />
              <span className="text-sm text-gray-600">Incluir valores atípicos</span>
              {!incluirAtipicosLinea && excluidosLinea > 0 && (
                <span className="text-xs text-red-500 font-medium">
                  ({excluidosLinea} excluido{excluidosLinea !== 1 ? 's' : ''})
                </span>
              )}
            </label>
            <ChartExportButton
              chartRef={chartRef}
              filename={`analitica_${selectedParam.replace(/\s+/g, '_')}${incluirAtipicosLinea ? '' : '_sin_atipicos'}`}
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

      {/* Toggle: diagrama de cajas bajo demanda */}
      {!loading && datos.length > 0 && (
        <div className="flex items-center gap-3">
          <button
            onClick={() => setShowBoxPlot(v => !v)}
            className={`text-sm rounded-lg px-4 py-2 border transition-colors ${
              showBoxPlot ? 'bg-purple-600 text-white border-purple-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
            }`}
          >
            Diagrama de Cajas {showBoxPlot ? 'On' : 'Off'}
          </button>
          <span className="text-xs text-gray-400">
            {gruposCaja[0].stats?.n ?? 0} mediciones
            {' · '}{gruposCaja[1].stats?.n ?? 0} hospitalización
            {' · '}{gruposCaja[2].stats?.n ?? 0} control
          </span>
        </div>
      )}

      {/* Diagrama de cajas (bajo demanda) */}
      {showBoxPlot && !loading && datos.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200">
          {hayDatosCaja && (
            <div className="flex items-center justify-between gap-4 px-5 pt-3">
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={incluirAtipicos}
                  onChange={e => setIncluirAtipicos(e.target.checked)}
                  className="rounded border-gray-300 text-purple-600 focus:ring-purple-500"
                />
                <span className="text-sm text-gray-600">Incluir valores atípicos</span>
                {!incluirAtipicos && totalExcluidos > 0 && (
                  <span className="text-xs text-red-500 font-medium">
                    ({totalExcluidos} excluido{totalExcluidos !== 1 ? 's' : ''})
                  </span>
                )}
              </label>
              <ChartExportButton
                chartRef={boxPlotRef}
                filename={`distribucion_${selectedParam.replace(/\s+/g, '_')}${incluirAtipicos ? '' : '_sin_atipicos'}`}
              />
            </div>
          )}
          <div className="p-5">
            {!hayDatosCaja ? (
              <p className="text-sm text-gray-500 text-center py-12">
                No hay valores suficientes para el diagrama de cajas.
              </p>
            ) : (
              <>
                <Line ref={boxPlotRef} data={boxPlotData} options={boxPlotOptions} />

                {/* Tabla de estadísticos */}
                <div className="overflow-x-auto mt-4">
                  <table className="w-full text-xs border border-gray-200 rounded">
                    <thead className="bg-gray-50 text-gray-600">
                      <tr>
                        {['Grupo', 'n', 'Mín', 'Q1', 'Mediana', 'Media', 'Q3', 'Máx', 'Atípicos'].map(h => (
                          <th key={h} className="text-left px-3 py-2 font-medium">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {gruposCaja.map(g => (
                        <tr key={g.etiqueta} className="hover:bg-gray-50">
                          <td className="px-3 py-1.5 font-medium text-gray-700">{g.etiqueta}</td>
                          <td className="px-3 py-1.5">{g.stats?.n ?? 0}</td>
                          <td className="px-3 py-1.5">{fmtNum(g.stats?.min)}</td>
                          <td className="px-3 py-1.5">{g.stats && g.stats.n >= 5 ? fmtNum(g.stats.q1) : '—'}</td>
                          <td className="px-3 py-1.5 font-medium">{fmtNum(g.stats?.mediana)}</td>
                          <td className="px-3 py-1.5">{fmtNum(g.stats?.media)}</td>
                          <td className="px-3 py-1.5">{g.stats && g.stats.n >= 5 ? fmtNum(g.stats.q3) : '—'}</td>
                          <td className="px-3 py-1.5">{fmtNum(g.stats?.max)}</td>
                          <td className="px-3 py-1.5 text-red-600">
                            {g.stats?.atipicos.length
                              ? g.stats.atipicos.map(v => fmtNum(v)).join(', ')
                              : '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="text-xs text-gray-400 mt-2">
                  Con menos de 5 observaciones no se dibuja la caja ni se muestran los cuartiles:
                  con tan pocos datos no serían representativos.
                  {!incluirAtipicos && totalExcluidos > 0 && (
                    <>
                      {' '}Los estadísticos se han recalculado descartando{' '}
                      <strong className="text-red-500">{totalExcluidos} valor{totalExcluidos !== 1 ? 'es' : ''} atípico{totalExcluidos !== 1 ? 's' : ''}</strong>,
                      identificado{totalExcluidos !== 1 ? 's' : ''} sobre el conjunto completo.
                    </>
                  )}
                </p>
              </>
            )}
          </div>
        </div>
      )}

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
