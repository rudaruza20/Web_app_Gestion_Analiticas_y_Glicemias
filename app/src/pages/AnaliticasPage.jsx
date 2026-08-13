import { useState, useMemo, useEffect, useRef } from 'react'
import { useAuth } from '../lib/AuthContext'
import { supabase } from '../lib/supabase'
import PdfUploader from '../components/PdfUploader'

const EXTRACTION_URL = import.meta.env.VITE_EXTRACTION_API_URL

// ── Utilidades ────────────────────────────────────────────────────────────

/** SHA-256 del archivo usando la Web Crypto API nativa del navegador */
async function computeFileHash(file) {
  const buf = await file.arrayBuffer()
  const hashBuf = await crypto.subtle.digest('SHA-256', buf)
  return Array.from(new Uint8Array(hashBuf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('')
}

/** Formatea "YYYY-MM-DD" → "DD/MM/YYYY" */
function formatDate(iso) {
  if (!iso) return ''
  const [y, m, d] = iso.split('-')
  return `${d}/${m}/${y}`
}

// ── Normalización de parámetros ───────────────────────────────────────────

function normalizeParam(name) {
  return (name || '')
    .toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function isSimilar(normA, normB) {
  if (!normA || !normB || normA === normB) return false
  if (normA.includes(normB) || normB.includes(normA)) return true
  const tokA = new Set(normA.split(' ').filter(t => t.length > 1))
  const tokB = new Set(normB.split(' ').filter(t => t.length > 1))
  if (tokA.size === 0 || tokB.size === 0) return false
  const inter = [...tokA].filter(t => tokB.has(t)).length
  const union = new Set([...tokA, ...tokB]).size
  return inter / union >= 0.5
}

// ── Estilos de fila ───────────────────────────────────────────────────────

function rowClass(flag) {
  if (flag === 'yellow') return 'bg-yellow-200 hover:bg-yellow-300 transition-colors'
  if (flag === 'orange') return 'bg-orange-200 hover:bg-orange-300 transition-colors'
  return 'hover:bg-gray-50 transition-colors'
}

function ringClass(flag) {
  if (flag === 'yellow') return 'focus:ring-yellow-400'
  if (flag === 'orange') return 'focus:ring-orange-400'
  return 'focus:ring-blue-400'
}

// ─────────────────────────────────────────────────────────────────────────
export default function AnaliticasPage() {
  const { user } = useAuth()

  // Archivo
  const [file, setFile]               = useState(null)
  const [fileHash, setFileHash]       = useState(null)

  // Deduplicación — hash (antes de extraer)
  const [checkingDup, setCheckingDup]     = useState(false)
  const [hashDuplicate, setHashDuplicate] = useState(null)  // {fecha, laboratorio} | null
  const [hashConfirmed, setHashConfirmed] = useState(false)

  // Deduplicación — fecha+lab (después de extraer, antes de guardar)
  const [dateDuplicate, setDateDuplicate] = useState(null)  // {fecha, laboratorio} | null

  // Extracción y previsualización
  const [extracting, setExtracting] = useState(false)
  const [preview, setPreview]       = useState(null)
  const [existingParams, setExistingParams] = useState(null)

  // Guardado
  const [saving, setSaving] = useState(false)
  const [saved, setSaved]   = useState(false)
  const [error, setError]   = useState('')

  // Tabla de exámenes existentes
  const [analiticasList, setAnaliticasList] = useState([])
  const [listSaveStatus, setListSaveStatus] = useState('') // '' | 'saving' | 'saved' | 'error'
  const listSaveTimer = useRef(null)

  useEffect(() => { loadAnaliticas() }, [])

  async function loadAnaliticas() {
    const { data } = await supabase
      .from('analiticas')
      .select('id, fecha, laboratorio, tipo')
      .order('fecha', { ascending: false })
    setAnaliticasList(data || [])
  }

  // ── Edición en línea de la tabla de exámenes (autoguardado al salir) ──────
  function setAnaliticaLocal(id, field, value) {
    setAnaliticasList(prev => prev.map(a => (a.id === id ? { ...a, [field]: value } : a)))
  }
  async function saveAnalitica(id, field, value) {
    if (field === 'fecha' && !value) return // fecha es NOT NULL: no persistir vacío
    const payload = { [field]: value === '' ? null : value }
    setListSaveStatus('saving')
    const { error: err } = await supabase.from('analiticas').update(payload).eq('id', id)
    setListSaveStatus(err ? 'error' : 'saved')
    clearTimeout(listSaveTimer.current)
    listSaveTimer.current = setTimeout(() => setListSaveStatus(''), 2000)
  }

  const listCellInput = 'w-full bg-transparent border border-transparent rounded px-2 py-1 text-sm ' +
    'hover:border-gray-200 focus:border-blue-400 focus:ring-1 focus:ring-blue-400 focus:outline-none'

  // ── 1. Selección de archivo: computa hash y verifica duplicado ───────────
  async function handleFileChange(f) {
    // Limpiar todo el estado anterior
    setFile(f)
    setFileHash(null)
    setHashDuplicate(null)
    setHashConfirmed(false)
    setDateDuplicate(null)
    setPreview(null)
    setExistingParams(null)
    setSaved(false)
    setError('')
    if (!f) return

    setCheckingDup(true)
    try {
      const hash = await computeFileHash(f)
      setFileHash(hash)

      // Buscar el mismo hash en analíticas del paciente (RLS filtra por usuario)
      const { data } = await supabase
        .from('analiticas')
        .select('fecha, laboratorio')
        .eq('archivo_hash', hash)
        .limit(1)

      if (data?.length) setHashDuplicate(data[0])
    } catch {
      // Fallo no crítico: si la verificación falla, se permite continuar
    } finally {
      setCheckingDup(false)
    }
  }

  // ── 2. Extracción: llama a la API y verifica duplicado fecha+lab ─────────
  async function handleExtract() {
    if (!file) return
    setError('')
    setExtracting(true)
    setSaved(false)
    setDateDuplicate(null)
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await fetch(`${EXTRACTION_URL}/extract/blood-test`, {
        method: 'POST', body: form,
      })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.detail || `Error ${res.status}`)
      }
      const data = await res.json()

      // Verificar duplicado por fecha + laboratorio (no bloquea, solo advierte)
      if (data.fecha) {
        let q = supabase
          .from('analiticas')
          .select('fecha, laboratorio')
          .eq('fecha', data.fecha)
        if (data.laboratorio) q = q.ilike('laboratorio', data.laboratorio)
        const { data: existing } = await q.limit(1)
        if (existing?.length) setDateDuplicate(existing[0])
      }

      // Normalizar nombres de parámetro a minúsculas; inicializar tipo y nota
      const normalized = {
        ...data,
        tipo: '',
        valores: (data.valores || []).map(v => ({
          ...v,
          parametro: (v.parametro || '').toLowerCase(),
          nota: '',
        })),
      }

      const ep = await fetchExistingParams()
      setExistingParams(ep)
      setPreview(normalized)
    } catch (e) {
      setError(e.message)
    } finally {
      setExtracting(false)
    }
  }

  // ── Carga parámetros existentes (para alertas de unidad/nombre similar) ──
  async function fetchExistingParams() {
    const { data } = await supabase.from('analitica_valores').select('parametro, unidad')
    if (!data) return { map: {}, allNorms: [] }
    const map = {}
    for (const v of data) {
      const norm = normalizeParam(v.parametro)
      if (!map[norm]) map[norm] = new Set()
      map[norm].add((v.unidad || '').trim().toLowerCase())
    }
    return { map, allNorms: Object.keys(map) }
  }

  // ── Flags de color por fila (recalculados en tiempo real) ────────────────
  const flags = useMemo(() => {
    if (!preview || !existingParams) return []
    const { map, allNorms } = existingParams
    return preview.valores.map(v => {
      const norm = normalizeParam(v.parametro)
      const curUnit = (v.unidad || '').trim().toLowerCase()
      if (map[norm]) {
        const unitMismatch = ![...map[norm]].some(u => u === curUnit)
        return unitMismatch ? 'yellow' : null
      }
      return allNorms.some(existing => isSimilar(norm, existing)) ? 'orange' : null
    })
  }, [preview, existingParams])

  const hasYellow = flags.some(f => f === 'yellow')
  const hasOrange = flags.some(f => f === 'orange')

  // ── Edición de celdas ─────────────────────────────────────────────────────
  function updateValor(index, field, value) {
    setPreview(prev => {
      const valores = [...prev.valores]
      const newValue = field === 'parametro'
        ? (value || '').toLowerCase()
        : value === '' ? null : value
      valores[index] = { ...valores[index], [field]: newValue }
      return { ...prev, valores }
    })
  }

  // Cuando cambia 'tipo', sincroniza automáticamente todas las notas que
  // aún coincidan con el valor anterior de tipo (respeta ediciones individuales)
  function handleTipoChange(newTipo) {
    setPreview(prev => {
      const oldTipo = prev.tipo || ''
      const valores = prev.valores.map(v => ({
        ...v,
        nota: v.nota === oldTipo ? newTipo : v.nota,
      }))
      return { ...prev, tipo: newTipo, valores }
    })
  }

  function removeValor(index) {
    setPreview(prev => ({
      ...prev,
      valores: prev.valores.filter((_, i) => i !== index),
    }))
  }

  // ── Confirmación y guardado ───────────────────────────────────────────────
  async function handleConfirm() {
    if (!preview) return
    setSaving(true)
    setError('')
    try {
      const path = `${user.id}/${Date.now()}_${file.name}`
      const { error: uploadErr } = await supabase.storage.from('pdfs').upload(path, file)
      if (uploadErr) throw uploadErr

      const { data: analitica, error: insertErr } = await supabase
        .from('analiticas')
        .insert({
          paciente_id:   user.id,
          fecha:         preview.fecha,
          laboratorio:   preview.laboratorio || null,
          tipo:          preview.tipo?.trim().slice(0, 100) || null,
          archivo_path:  path,
          archivo_hash:  fileHash || null,
        })
        .select('id')
        .single()
      if (insertErr) throw insertErr

      const valoresPayload = preview.valores
        .filter(v => v.parametro && v.valor !== '' && v.valor !== null)
        .map(v => ({
          analitica_id: analitica.id,
          parametro:    (v.parametro || '').toLowerCase(),
          valor:        parseFloat(v.valor),
          unidad:       v.unidad || null,
          rango_min:    v.rango_min != null && v.rango_min !== '' ? parseFloat(v.rango_min) : null,
          rango_max:    v.rango_max != null && v.rango_max !== '' ? parseFloat(v.rango_max) : null,
          nota:         v.nota?.trim().slice(0, 100) || null,
        }))

      const { error: valErr } = await supabase.from('analitica_valores').insert(valoresPayload)
      if (valErr) throw valErr

      setSaved(true)
      setPreview(null)
      setFile(null)
      setFileHash(null)
      setExistingParams(null)
      setHashDuplicate(null)
      setDateDuplicate(null)
      loadAnaliticas()
    } catch (e) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Subir Analítica de Sangre</h1>

      {/* ── Tabla de exámenes ya ingresados (editable) ──────────────────── */}
      {analiticasList.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-gray-200">
          <div className="px-4 py-3 bg-gray-50 border-b border-gray-200 flex items-center justify-between">
            <h2 className="text-sm font-semibold text-gray-700">Exámenes registrados <span className="font-normal text-gray-400">(editable)</span></h2>
            {listSaveStatus && (
              <span className={`text-xs font-medium ${
                listSaveStatus === 'saving' ? 'text-gray-400'
                  : listSaveStatus === 'saved' ? 'text-green-600' : 'text-red-600'
              }`}>
                {listSaveStatus === 'saving' ? 'Guardando…' : listSaveStatus === 'saved' ? 'Guardado ✓' : 'Error al guardar'}
              </span>
            )}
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
              {analiticasList.map((a, i) => (
                <tr key={a.id} className="hover:bg-gray-50">
                  <td className="px-4 py-2 text-gray-400">{i + 1}</td>
                  <td className="px-4 py-2">
                    <input type="date" className={listCellInput}
                      value={a.fecha || ''}
                      onChange={e => setAnaliticaLocal(a.id, 'fecha', e.target.value)}
                      onBlur={e => saveAnalitica(a.id, 'fecha', e.target.value)} />
                  </td>
                  <td className="px-4 py-2 text-gray-600">
                    <input type="text" className={listCellInput} placeholder="—"
                      value={a.laboratorio ?? ''}
                      onChange={e => setAnaliticaLocal(a.id, 'laboratorio', e.target.value)}
                      onBlur={e => saveAnalitica(a.id, 'laboratorio', e.target.value)} />
                  </td>
                  <td className="px-4 py-2 text-gray-600">
                    <input type="text" className={listCellInput} placeholder="—" maxLength={100}
                      value={a.tipo ?? ''}
                      onChange={e => setAnaliticaLocal(a.id, 'tipo', e.target.value)}
                      onBlur={e => saveAnalitica(a.id, 'tipo', e.target.value)} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="px-4 py-2 bg-gray-50 border-t border-gray-100 text-xs text-gray-400">
            {analiticasList.length} examen{analiticasList.length !== 1 ? 'es' : ''} registrado{analiticasList.length !== 1 ? 's' : ''}
          </div>
        </div>
      )}

      {/* ── Selector de archivo ─────────────────────────────────────────── */}
      {!preview && (
        <div className="space-y-3">
          <PdfUploader
            onFile={handleFileChange}
            disabled={extracting}
          />

          {file && (
            <>
              {/* Nombre del archivo + estado de verificación */}
              <div className="flex items-center gap-3">
                <span className="text-sm text-gray-600 flex-1 truncate">{file.name}</span>
                {checkingDup && (
                  <span className="text-xs text-gray-400 animate-pulse">
                    Verificando duplicados…
                  </span>
                )}
              </div>

              {/* ── Advertencia: PDF ya registrado (hash) ───────────────── */}
              {hashDuplicate && !hashConfirmed ? (
                <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-3">
                  <div className="flex gap-3">
                    <span className="text-amber-500 text-lg leading-none mt-0.5">⚠️</span>
                    <div className="text-sm">
                      <p className="font-semibold text-amber-900">
                        Este PDF ya fue registrado anteriormente
                      </p>
                      <p className="text-amber-800 mt-1">
                        El archivo coincide con una analítica del{' '}
                        <strong>{formatDate(hashDuplicate.fecha)}</strong>
                        {hashDuplicate.laboratorio && (
                          <> ({hashDuplicate.laboratorio})</>
                        )}.
                        Si extraes los datos de nuevo se consumirán tokens de IA
                        innecesariamente.
                      </p>
                    </div>
                  </div>
                  <div className="flex gap-3 pl-7">
                    <button
                      onClick={() => { setHashConfirmed(true); handleExtract() }}
                      disabled={extracting}
                      className="bg-amber-600 text-white rounded-lg px-4 py-1.5 text-sm font-medium hover:bg-amber-700 disabled:opacity-50 transition-colors"
                    >
                      {extracting ? 'Extrayendo…' : 'Extraer igualmente'}
                    </button>
                    <button
                      onClick={() => handleFileChange(null)}
                      className="text-gray-500 hover:text-gray-800 text-sm px-3 py-1.5"
                    >
                      Cancelar
                    </button>
                  </div>
                </div>
              ) : (
                /* Botón normal cuando no hay duplicado de hash */
                !checkingDup && (
                  <button
                    onClick={handleExtract}
                    disabled={extracting}
                    className="bg-blue-600 text-white rounded-lg px-5 py-2 text-sm font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors"
                  >
                    {extracting ? 'Extrayendo con IA…' : 'Extraer valores'}
                  </button>
                )
              )}
            </>
          )}
        </div>
      )}

      {/* Guardado correcto */}
      {saved && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-4 text-green-800 text-sm">
          Analítica guardada correctamente.
          <button className="ml-3 text-green-700 underline" onClick={() => setSaved(false)}>
            Subir otra
          </button>
        </div>
      )}

      {/* Error */}
      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4 text-red-700 text-sm">
          {error}
        </div>
      )}

      {/* ── Vista previa editable ──────────────────────────────────────────── */}
      {preview && (
        <div className="space-y-4">
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-sm text-blue-800">
            Revisa y corrige los valores antes de confirmar. Los nombres de parámetro se guardan
            siempre en <strong>minúsculas</strong>.
          </div>

          {/* ── Advertencia: analítica con misma fecha+lab ya existe ─────── */}
          {dateDuplicate && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 flex gap-3">
              <span className="text-amber-500 text-lg leading-none mt-0.5 flex-shrink-0">⚠️</span>
              <div className="text-sm">
                <p className="font-semibold text-amber-900">
                  Posible analítica duplicada
                </p>
                <p className="text-amber-800 mt-1">
                  Ya existe una analítica del{' '}
                  <strong>{formatDate(dateDuplicate.fecha)}</strong>
                  {dateDuplicate.laboratorio && (
                    <> del laboratorio <strong>{dateDuplicate.laboratorio}</strong></>
                  )}.
                  Si es una analítica distinta del mismo día, puedes confirmar igualmente.
                </p>
              </div>
            </div>
          )}

          {/* Fecha, laboratorio y tipo de pedido */}
          <div className="flex gap-4 flex-wrap">
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Fecha</label>
              <input
                type="date"
                value={preview.fecha || ''}
                onChange={e => setPreview(p => ({ ...p, fecha: e.target.value }))}
                className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">Laboratorio</label>
              <input
                type="text"
                value={preview.laboratorio || ''}
                onChange={e => setPreview(p => ({ ...p, laboratorio: e.target.value }))}
                placeholder="Opcional"
                className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 mb-1">
                Tipo de pedido
                <span className="ml-1 text-gray-400 font-normal">(se copia a todas las notas)</span>
              </label>
              <input
                type="text"
                value={preview.tipo || ''}
                onChange={e => handleTipoChange(e.target.value.slice(0, 100))}
                placeholder="Ej.: Control mensual"
                maxLength={100}
                className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 w-52"
              />
            </div>
          </div>

          {/* Tabla de valores */}
          <div className="overflow-x-auto rounded-xl border border-gray-200">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <th className="text-left px-4 py-3 font-medium">Parámetro</th>
                  <th className="text-left px-4 py-3 font-medium">Valor</th>
                  <th className="text-left px-4 py-3 font-medium">Unidad</th>
                  <th className="text-left px-4 py-3 font-medium">Rango mín.</th>
                  <th className="text-left px-4 py-3 font-medium">Rango máx.</th>
                  <th className="text-left px-4 py-3 font-medium">Nota</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {preview.valores.map((v, i) => {
                  const flag = flags[i] ?? null
                  const ring = ringClass(flag)
                  const inputBase = `border-0 bg-transparent focus:outline-none focus:ring-1 rounded px-1 ${ring}`
                  return (
                    <tr key={i} className={rowClass(flag)}>
                      <td className="px-4 py-2">
                        <input
                          value={v.parametro}
                          onChange={e => updateValor(i, 'parametro', e.target.value)}
                          className={`w-full ${inputBase}`}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <input
                          type="number"
                          value={v.valor ?? ''}
                          onChange={e => updateValor(i, 'valor', e.target.value)}
                          className={`w-24 ${inputBase}`}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <input
                          value={v.unidad ?? ''}
                          onChange={e => updateValor(i, 'unidad', e.target.value)}
                          className={`w-20 ${inputBase}`}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <input
                          type="number"
                          value={v.rango_min ?? ''}
                          onChange={e => updateValor(i, 'rango_min', e.target.value)}
                          className={`w-20 ${inputBase}`}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <input
                          type="number"
                          value={v.rango_max ?? ''}
                          onChange={e => updateValor(i, 'rango_max', e.target.value)}
                          className={`w-20 ${inputBase}`}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <input
                          value={v.nota ?? ''}
                          onChange={e => updateValor(i, 'nota', e.target.value.slice(0, 100))}
                          maxLength={100}
                          placeholder={preview.tipo || '—'}
                          className={`w-36 ${inputBase} placeholder-gray-300`}
                        />
                      </td>
                      <td className="px-4 py-2">
                        <button
                          onClick={() => removeValor(i)}
                          className="text-red-400 hover:text-red-600 text-xs"
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {/* ── Leyenda de advertencias de parámetros ───────────────────── */}
          {(hasYellow || hasOrange) && (
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 space-y-3 text-sm">
              <p className="font-semibold text-gray-700">Leyenda de advertencias</p>
              {hasYellow && (
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex-shrink-0 w-5 h-5 rounded bg-yellow-200 border border-yellow-400" />
                  <div>
                    <span className="font-medium text-yellow-800">Unidad diferente</span>
                    <p className="text-gray-600 mt-0.5">
                      Este parámetro ya existe en la base de datos con una unidad distinta.
                      Verifica y corrige la <strong>unidad</strong> para mantener la consistencia.
                    </p>
                  </div>
                </div>
              )}
              {hasOrange && (
                <div className="flex items-start gap-3">
                  <span className="mt-0.5 flex-shrink-0 w-5 h-5 rounded bg-orange-200 border border-orange-400" />
                  <div>
                    <span className="font-medium text-orange-800">Nombre similar</span>
                    <p className="text-gray-600 mt-0.5">
                      Existe un parámetro con nombre parecido en la base de datos.
                      Verifica si es el mismo y corrige el <strong>nombre</strong> para
                      evitar duplicados innecesarios.
                    </p>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Botones de acción */}
          <div className="flex gap-3">
            <button
              onClick={handleConfirm}
              disabled={saving}
              className="bg-green-600 text-white rounded-lg px-6 py-2 text-sm font-medium hover:bg-green-700 disabled:opacity-50 transition-colors"
            >
              {saving ? 'Guardando…' : 'Confirmar y guardar'}
            </button>
            <button
              onClick={() => {
                setPreview(null)
                setFile(null)
                setFileHash(null)
                setExistingParams(null)
                setHashDuplicate(null)
                setHashConfirmed(false)
                setDateDuplicate(null)
              }}
              className="text-gray-600 hover:text-gray-900 text-sm px-4 py-2"
            >
              Cancelar
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
