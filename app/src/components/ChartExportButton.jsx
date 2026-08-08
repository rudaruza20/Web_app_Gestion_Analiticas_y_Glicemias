import { useState, useEffect, useRef } from 'react'
import { exportChart } from '../lib/chartExport'

const FORMATS = [
  { id: 'png',  label: 'PNG  — transparente' },
  { id: 'jpeg', label: 'JPEG — fondo blanco'  },
  { id: 'tiff', label: 'TIFF — transparente'  },
  { id: 'svg',  label: 'SVG  — transparente'  },
]

export default function ChartExportButton({ chartRef, filename = 'grafica', kpiItems }) {
  const [open, setOpen] = useState(false)
  const wrapRef = useRef(null)

  // Cerrar al hacer clic fuera
  useEffect(() => {
    if (!open) return
    function handler(e) { if (!wrapRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  function handleExport(format) {
    setOpen(false)
    exportChart(chartRef, format, filename, kpiItems)
  }

  return (
    <div ref={wrapRef} className="relative">
      <button
        onClick={() => setOpen(o => !o)}
        className="flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg px-3 py-1.5 hover:bg-gray-50 transition-colors"
      >
        <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
        </svg>
        Guardar imagen
        <svg className={`w-3 h-3 transition-transform ${open ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {open && (
        <div className="absolute right-0 mt-1 w-52 bg-white border border-gray-200 rounded-lg shadow-lg z-20 py-1">
          {FORMATS.map(f => (
            <button
              key={f.id}
              onClick={() => handleExport(f.id)}
              className="w-full text-left px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 transition-colors font-mono tracking-tight"
            >
              {f.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
