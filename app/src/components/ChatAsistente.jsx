import { useState, useRef, useEffect } from 'react'
import { useChatContext, describirContexto } from '../lib/ChatContext'
import { supabase } from '../lib/supabase'

const CHAT_URL = import.meta.env.VITE_EXTRACTION_API_URL

const SUGERENCIAS = [
  '¿En qué horas del día hay más hipoglucemias?',
  '¿Cómo ha evolucionado el ácido láctico?',
  'Correlaciona la glucosa con el lactato',
  'Resume mis analíticas del último año',
]

// ── Renderizador de markdown mínimo ───────────────────────────────────────
// Cubre lo que el asistente realmente usa (tablas, listas, negrita, código)
// sin añadir una dependencia npm.

function inline(texto, clave) {
  // Divide por **negrita** y `código`, conservando los delimitadores
  const partes = String(texto).split(/(\*\*[^*]+\*\*|`[^`]+`)/g)
  return partes.map((p, i) => {
    if (p.startsWith('**') && p.endsWith('**')) {
      return <strong key={`${clave}-${i}`} className="font-semibold text-gray-900">{p.slice(2, -2)}</strong>
    }
    if (p.startsWith('`') && p.endsWith('`')) {
      return <code key={`${clave}-${i}`} className="bg-gray-100 text-purple-700 rounded px-1 py-0.5 text-[0.85em]">{p.slice(1, -1)}</code>
    }
    return p
  })
}

function esSeparadorTabla(linea) {
  return /^\s*\|?[\s:-]*-{2,}[\s:|-]*\|?\s*$/.test(linea) && linea.includes('-')
}

function celdas(linea) {
  return linea.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim())
}

function Markdown({ texto }) {
  const lineas = String(texto || '').split('\n')
  const bloques = []
  let i = 0

  while (i < lineas.length) {
    const linea = lineas[i]

    // Tabla: cabecera + separador + filas
    if (linea.includes('|') && i + 1 < lineas.length && esSeparadorTabla(lineas[i + 1])) {
      const cabecera = celdas(linea)
      const filas = []
      i += 2
      while (i < lineas.length && lineas[i].includes('|')) {
        filas.push(celdas(lineas[i]))
        i++
      }
      bloques.push(
        <div key={`t-${i}`} className="overflow-x-auto my-2">
          <table className="w-full text-xs border border-gray-200 rounded">
            <thead className="bg-gray-50">
              <tr>{cabecera.map((c, j) => (
                <th key={j} className="text-left px-2 py-1.5 font-medium text-gray-600 border-b border-gray-200">{inline(c, `th${j}`)}</th>
              ))}</tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {filas.map((f, j) => (
                <tr key={j}>{f.map((c, k) => (
                  <td key={k} className="px-2 py-1.5 text-gray-700 align-top">{inline(c, `td${j}-${k}`)}</td>
                ))}</tr>
              ))}
            </tbody>
          </table>
        </div>
      )
      continue
    }

    // Lista (- o 1.)
    if (/^\s*([-*]|\d+\.)\s+/.test(linea)) {
      const items = []
      while (i < lineas.length && /^\s*([-*]|\d+\.)\s+/.test(lineas[i])) {
        items.push(lineas[i].replace(/^\s*([-*]|\d+\.)\s+/, ''))
        i++
      }
      bloques.push(
        <ul key={`l-${i}`} className="list-disc pl-5 my-1.5 space-y-0.5">
          {items.map((it, j) => <li key={j}>{inline(it, `li${j}`)}</li>)}
        </ul>
      )
      continue
    }

    // Encabezado markdown
    if (/^#{1,6}\s+/.test(linea)) {
      bloques.push(
        <p key={`h-${i}`} className="font-semibold text-gray-900 mt-2 mb-1">
          {inline(linea.replace(/^#{1,6}\s+/, ''), `h${i}`)}
        </p>
      )
      i++
      continue
    }

    // Párrafo (agrupa líneas consecutivas no vacías)
    if (linea.trim()) {
      const parrafo = []
      while (
        i < lineas.length && lineas[i].trim() &&
        !/^\s*([-*]|\d+\.)\s+/.test(lineas[i]) &&
        !/^#{1,6}\s+/.test(lineas[i]) &&
        !(lineas[i].includes('|') && i + 1 < lineas.length && esSeparadorTabla(lineas[i + 1]))
      ) {
        parrafo.push(lineas[i])
        i++
      }
      bloques.push(
        <p key={`p-${i}`} className="my-1.5 leading-relaxed">{inline(parrafo.join(' '), `p${i}`)}</p>
      )
      continue
    }

    i++
  }

  return <>{bloques}</>
}

// ── Componente principal ──────────────────────────────────────────────────

export default function ChatAsistente() {
  const { contexto } = useChatContext()
  const [abierto, setAbierto] = useState(false)
  const [expandido, setExpandido] = useState(false)
  const [mensajes, setMensajes] = useState([])
  const [entrada, setEntrada] = useState('')
  const [cargando, setCargando] = useState(false)
  const [usarContexto, setUsarContexto] = useState(true)
  const [error, setError] = useState('')
  // Se conserva para poder reintentar sin que el usuario reescriba la pregunta
  const [ultimaPregunta, setUltimaPregunta] = useState('')

  const finRef = useRef(null)
  const inputRef = useRef(null)

  const descripcionCtx = describirContexto(contexto)

  useEffect(() => {
    finRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [mensajes, cargando])

  useEffect(() => {
    if (abierto) inputRef.current?.focus()
  }, [abierto])

  // Cerrar con Escape
  useEffect(() => {
    if (!abierto) return
    const onKey = e => { if (e.key === 'Escape') setAbierto(false) }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [abierto])

  /**
   * @param texto         pregunta a enviar (por defecto, lo escrito en el campo)
   * @param historialBase historial sobre el que construir; al reintentar se
   *                      pasa el hilo sin la pregunta que quedó sin responder,
   *                      para no duplicarla
   */
  async function enviar(texto, historialBase) {
    const pregunta = (texto ?? entrada).trim()
    if (!pregunta || cargando) return

    setError('')
    setEntrada('')
    setUltimaPregunta(pregunta)
    const nuevos = [...(historialBase ?? mensajes), { rol: 'user', texto: pregunta }]
    setMensajes(nuevos)
    setCargando(true)

    try {
      // El backend identifica al paciente a partir de este token firmado; no
      // se envía ningún id en el cuerpo, que sería falsificable.
      const { data: { session } } = await supabase.auth.getSession()
      if (!session?.access_token) {
        throw new Error('Tu sesión ha caducado. Vuelve a iniciar sesión para usar el asistente.')
      }

      const res = await fetch(`${CHAT_URL}/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${session.access_token}`,
        },
        body: JSON.stringify({
          mensajes: nuevos.map(m => ({ rol: m.rol, texto: m.texto })),
          contexto: usarContexto && contexto ? contexto : null,
        }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        if (res.status === 401) {
          throw new Error(err.detail || 'Sesión no válida. Vuelve a iniciar sesión.')
        }
        throw new Error(err.detail || `Error ${res.status}`)
      }
      const data = await res.json()
      setMensajes(prev => [...prev, {
        rol: 'assistant',
        texto: data.respuesta,
        pasos: data.pasos || [],
      }])
    } catch (e) {
      setError(e.message)
    } finally {
      setCargando(false)
    }
  }

  // Reenvía la última pregunta descartando la que quedó sin respuesta, para
  // que no aparezca dos veces en el hilo.
  function reintentar() {
    if (!ultimaPregunta || cargando) return
    const base = mensajes[mensajes.length - 1]?.rol === 'user'
      ? mensajes.slice(0, -1)
      : mensajes
    enviar(ultimaPregunta, base)
  }

  const anchoPanel = expandido ? 'w-full sm:w-[min(900px,92vw)]' : 'w-full sm:w-[440px]'

  return (
    <>
      {/* Botón flotante */}
      {!abierto && (
        <button
          onClick={() => setAbierto(true)}
          aria-label="Abrir asistente de análisis"
          className="fixed bottom-6 right-6 z-40 flex items-center gap-2 bg-purple-600 text-white rounded-full shadow-lg px-5 py-3.5 hover:bg-purple-700 transition-colors"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
              d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.86 9.86 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
          </svg>
          <span className="text-sm font-medium">Asistente</span>
        </button>
      )}

      {/* Panel lateral */}
      {abierto && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div className="flex-1 bg-black/20" onClick={() => setAbierto(false)} />

          <aside className={`${anchoPanel} bg-white h-full flex flex-col shadow-2xl border-l border-gray-200`}>
            {/* Cabecera */}
            <div className="flex items-center gap-2 px-4 py-3 border-b border-gray-200">
              <h2 className="text-sm font-semibold text-gray-800 flex-1">Asistente de análisis</h2>
              {mensajes.length > 0 && (
                <button onClick={() => { setMensajes([]); setError('') }}
                  className="text-xs text-gray-400 hover:text-gray-600 px-2 py-1">
                  Limpiar
                </button>
              )}
              <button onClick={() => setExpandido(v => !v)}
                aria-label={expandido ? 'Contraer panel' : 'Expandir panel'}
                className="text-gray-400 hover:text-gray-700 p-1 hidden sm:block">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                    d={expandido ? 'M9 9h6v6H9z' : 'M4 8V4h4M20 8V4h-4M4 16v4h4M20 16v4h-4'} />
                </svg>
              </button>
              <button onClick={() => setAbierto(false)} aria-label="Cerrar asistente"
                className="text-gray-400 hover:text-gray-700 p-1">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Chip de contexto */}
            {descripcionCtx && (
              <div className="px-4 py-2 border-b border-gray-100 bg-gray-50 flex items-center gap-2">
                <label className="flex items-center gap-2 cursor-pointer flex-1 min-w-0">
                  <input type="checkbox" checked={usarContexto}
                    onChange={e => setUsarContexto(e.target.checked)}
                    className="rounded border-gray-300 text-purple-600 focus:ring-purple-500" />
                  <span className="text-xs text-gray-600 truncate" title={descripcionCtx}>
                    Contexto: <span className="font-medium text-gray-800">{descripcionCtx}</span>
                  </span>
                </label>
              </div>
            )}

            {/* Conversación */}
            <div className="flex-1 overflow-y-auto px-4 py-3 space-y-4">
              {mensajes.length === 0 && (
                <div className="pt-6">
                  <p className="text-sm text-gray-500 mb-1">
                    Pregunta en lenguaje natural sobre tus analíticas y glicemias.
                  </p>
                  <p className="text-xs text-gray-400 mb-4">
                    Consulto directamente la base de datos y te muestro la consulta usada.
                  </p>
                  <div className="space-y-2">
                    {SUGERENCIAS.map(s => (
                      <button key={s} onClick={() => enviar(s)}
                        className="w-full text-left text-sm text-gray-700 border border-gray-200 rounded-lg px-3 py-2 hover:bg-purple-50 hover:border-purple-300 transition-colors">
                        {s}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {mensajes.map((m, i) => (
                <div key={i} className={m.rol === 'user' ? 'flex justify-end' : ''}>
                  {m.rol === 'user' ? (
                    <div className="bg-purple-600 text-white rounded-2xl rounded-br-sm px-4 py-2 text-sm max-w-[85%]">
                      {m.texto}
                    </div>
                  ) : (
                    <div className="text-sm text-gray-700">
                      <Markdown texto={m.texto} />
                      {m.pasos?.length > 0 && (
                        <details className="mt-2 group">
                          <summary className="text-xs text-gray-400 hover:text-gray-600 cursor-pointer select-none list-none">
                            Ver consulta ({m.pasos.length})
                          </summary>
                          <div className="mt-1.5 space-y-1.5">
                            {m.pasos.map((p, j) => (
                              <div key={j} className="bg-gray-50 border border-gray-200 rounded-lg p-2">
                                <pre className="text-[11px] text-gray-600 whitespace-pre-wrap font-mono overflow-x-auto">{p.sql}</pre>
                                <p className={`text-[11px] mt-1 ${p.error ? 'text-red-500' : 'text-gray-400'}`}>
                                  {p.error ? `Error: ${p.error}` : `${p.n_filas} fila(s)${p.truncado ? ' — truncado' : ''}`}
                                </p>
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {cargando && (
                <div className="flex items-center gap-2 text-sm text-gray-400">
                  <span className="w-1.5 h-1.5 bg-purple-400 rounded-full animate-pulse" />
                  Consultando los datos…
                </div>
              )}

              {error && (
                <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-xs text-red-700 flex items-start gap-3">
                  <span className="flex-1">{error}</span>
                  {ultimaPregunta && (
                    <button
                      onClick={reintentar}
                      disabled={cargando}
                      className="shrink-0 font-medium underline hover:text-red-900 disabled:opacity-50"
                    >
                      Reintentar
                    </button>
                  )}
                </div>
              )}

              <div ref={finRef} />
            </div>

            {/* Entrada */}
            <div className="border-t border-gray-200 p-3">
              <div className="flex gap-2 items-end">
                <textarea
                  ref={inputRef}
                  rows={1}
                  value={entrada}
                  onChange={e => setEntrada(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); enviar() }
                  }}
                  placeholder="Escribe tu pregunta…"
                  className="flex-1 resize-none border border-gray-300 rounded-lg px-3 py-2 text-sm max-h-32 focus:outline-none focus:ring-2 focus:ring-purple-500"
                />
                <button
                  onClick={() => enviar()}
                  disabled={cargando || !entrada.trim()}
                  className="bg-purple-600 text-white rounded-lg px-4 py-2 text-sm font-medium hover:bg-purple-700 disabled:opacity-40 transition-colors"
                >
                  Enviar
                </button>
              </div>
              <p className="text-[11px] text-gray-400 mt-2 leading-snug">
                Análisis descriptivo de tus propios datos. No constituye consejo médico
                ni sustituye el criterio de tu equipo sanitario.
              </p>
            </div>
          </aside>
        </div>
      )}
    </>
  )
}
