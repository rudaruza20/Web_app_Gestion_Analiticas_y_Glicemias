import { useState } from 'react'
import { useAuth } from '../lib/AuthContext'
import { supabase } from '../lib/supabase'
import PdfUploader from '../components/PdfUploader'

const EXTRACTION_URL = import.meta.env.VITE_EXTRACTION_API_URL

export default function GlicemiaPage() {
  const { user } = useAuth()
  const [file, setFile] = useState(null)
  const [extracting, setExtracting] = useState(false)
  const [lecturas, setLecturas] = useState(null)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState('')

  const JSON_ESTRUCTURA = `{
  "lecturas": [
    {
      "fecha_hora": "YYYY-MM-DD HH:MM",
      "valor_mgdl": 95,
      "notas": "texto opcional"
    },
    ...
  ]
}`

  async function handleFile(f) {
    setFile(f)
    setSaved(false)
    setError('')
    setLecturas(null)
    if (!f) return

    if (f.name.endsWith('.json') || f.type === 'application/json') {
      // Procesamiento JSON en el cliente, sin llamada a la API
      try {
        const text = await f.text()
        const data = JSON.parse(text)

        if (!data.lecturas || !Array.isArray(data.lecturas)) {
          throw new Error('ESTRUCTURA_INVALIDA')
        }

        const validas = data.lecturas.filter(l => l.fecha_hora && l.valor_mgdl !== undefined)
        if (!validas.length) throw new Error('ESTRUCTURA_INVALIDA')

        setLecturas(validas)
      } catch (e) {
        if (e.message === 'ESTRUCTURA_INVALIDA' || e instanceof SyntaxError) {
          setError('JSON_INVALIDO')
        } else {
          setError(e.message)
        }
        setFile(null)
      }
    }
    // Si es PDF, el usuario deberá pulsar "Extraer lecturas" como antes
  }

  async function handleExtract() {
    if (!file) return
    setError('')
    setExtracting(true)
    setSaved(false)
    try {
      const form = new FormData()
      form.append('file', file)
      const res = await fetch(`${EXTRACTION_URL}/extract/glucose`, { method: 'POST', body: form })
      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err.detail || `Error ${res.status}`)
      }
      const data = await res.json()
      setLecturas(data.lecturas)
    } catch (e) {
      setError(e.message)
    } finally {
      setExtracting(false)
    }
  }

  function updateLectura(index, field, value) {
    setLecturas(prev => {
      const next = [...prev]
      next[index] = { ...next[index], [field]: value }
      return next
    })
  }

  function removeLectura(index) {
    setLecturas(prev => prev.filter((_, i) => i !== index))
  }

  async function handleConfirm() {
    if (!lecturas?.length) return
    setSaving(true)
    setError('')
    try {
      const payload = lecturas
        .filter(l => l.fecha_hora && l.valor_mgdl !== '')
        .map(l => ({
          paciente_id: user.id,
          fecha_hora: l.fecha_hora,
          valor_mgdl: parseFloat(l.valor_mgdl),
          notas: l.notas || null,
        }))

      // upsert con ignorar duplicados (dedup_idx)
      const { error: err } = await supabase
        .from('glicemias')
        .upsert(payload, { onConflict: 'paciente_id,fecha_hora,valor_mgdl', ignoreDuplicates: true })
      if (err) throw err

      setSaved(true)
      setLecturas(null)
      setFile(null)
    } catch (e) {
      setError(e.message)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-bold text-gray-900">Subir Lecturas de Glicemia</h1>

      {!lecturas && (
        <div className="space-y-4">
          <PdfUploader
            onFile={handleFile}
            disabled={extracting}
            accept="application/pdf,application/json,.json"
            hint="Arrastra aquí tu PDF de mySugar o un archivo JSON de lecturas, o"
          />
          {file && !file.name.endsWith('.json') && (
            <div className="flex items-center gap-3">
              <span className="text-sm text-gray-600 flex-1 truncate">{file.name}</span>
              <button
                onClick={handleExtract}
                disabled={extracting}
                className="bg-blue-600 text-white rounded-lg px-5 py-2 text-sm font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors"
              >
                {extracting ? 'Extrayendo…' : 'Extraer lecturas'}
              </button>
            </div>
          )}
        </div>
      )}

      {saved && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-4 text-green-800 text-sm">
          Lecturas guardadas correctamente.
          <button className="ml-3 text-green-700 underline" onClick={() => setSaved(false)}>Subir otro archivo</button>
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-4 text-red-700 text-sm space-y-2">
          {error === 'JSON_INVALIDO' ? (
            <>
              <p className="font-semibold">El archivo JSON no tiene la estructura esperada.</p>
              <p>El archivo debe tener exactamente este formato:</p>
              <pre className="bg-red-100 rounded-lg p-3 text-xs text-red-800 overflow-x-auto whitespace-pre">
{`{
  "lecturas": [
    {
      "fecha_hora": "YYYY-MM-DD HH:MM",
      "valor_mgdl": 95,
      "notas": "texto opcional"
    },
    {
      "fecha_hora": "2026-01-15 07:30",
      "valor_mgdl": 142,
      "notas": ""
    }
  ]
}`}
              </pre>
              <p className="text-xs text-red-600">
                • <strong>fecha_hora</strong>: fecha y hora en formato 24 h (ej. 2026-01-15 07:30)<br/>
                • <strong>valor_mgdl</strong>: número entero (sin comillas)<br/>
                • <strong>notas</strong>: texto libre, puede dejarse vacío <code className="bg-red-100 px-1 rounded">""</code>
              </p>
            </>
          ) : (
            <p>{error}</p>
          )}
        </div>
      )}

      {lecturas && (
        <div className="space-y-4">
          <div className="bg-blue-50 border border-blue-200 rounded-lg p-4 text-sm text-blue-800">
            {lecturas.length} lecturas encontradas. Revisa y edita antes de confirmar. Los duplicados se ignorarán automáticamente.
          </div>

          <div className="overflow-x-auto rounded-xl border border-gray-200">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-gray-600">
                <tr>
                  <th className="text-left px-4 py-3 font-medium">Fecha y hora</th>
                  <th className="text-left px-4 py-3 font-medium">mg/dL</th>
                  <th className="text-left px-4 py-3 font-medium">Notas</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {lecturas.map((l, i) => {
                  const isLo = l.valor_mgdl === 10
                  const isHi = l.valor_mgdl === 600
                  const isLimit = isLo || isHi
                  return (
                  <tr key={i} className={isLimit ? 'bg-red-50 border-l-4 border-red-500' : 'hover:bg-gray-50'}>
                    <td className="px-4 py-2">
                      <input
                        type="datetime-local"
                        value={l.fecha_hora ? l.fecha_hora.replace(' ', 'T') : ''}
                        onChange={e => updateLectura(i, 'fecha_hora', e.target.value.replace('T', ' '))}
                        className="border-0 bg-transparent focus:outline-none focus:ring-1 focus:ring-blue-400 rounded px-1 text-sm"
                      />
                    </td>
                    <td className="px-4 py-2">
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          value={l.valor_mgdl}
                          onChange={e => updateLectura(i, 'valor_mgdl', e.target.value)}
                          className="w-20 border-0 bg-transparent focus:outline-none focus:ring-1 focus:ring-blue-400 rounded px-1"
                        />
                        {isLo && <span className="text-xs font-bold text-red-600 bg-red-100 px-1.5 py-0.5 rounded">LO</span>}
                        {isHi && <span className="text-xs font-bold text-red-600 bg-red-100 px-1.5 py-0.5 rounded">HI</span>}
                      </div>
                    </td>
                    <td className="px-4 py-2">
                      <input
                        value={l.notas || ''}
                        onChange={e => updateLectura(i, 'notas', e.target.value)}
                        placeholder={isLimit && !l.notas ? 'Añade una nota para este valor límite' : 'Opcional'}
                        className={`w-full border-0 bg-transparent focus:outline-none focus:ring-1 rounded px-1 ${isLimit ? 'placeholder-red-400 focus:ring-red-400' : 'focus:ring-blue-400'}`}
                      />
                    </td>
                    <td className="px-4 py-2">
                      <button onClick={() => removeLectura(i)} className="text-red-400 hover:text-red-600 text-xs">✕</button>
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="flex gap-3">
            <button
              onClick={handleConfirm}
              disabled={saving}
              className="bg-green-600 text-white rounded-lg px-6 py-2 text-sm font-medium hover:bg-green-700 disabled:opacity-50 transition-colors"
            >
              {saving ? 'Guardando…' : 'Confirmar y guardar'}
            </button>
            <button
              onClick={() => { setLecturas(null); setFile(null) }}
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
