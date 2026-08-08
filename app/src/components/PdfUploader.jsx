import { useRef, useState } from 'react'

export default function PdfUploader({ onFile, disabled, accept, hint }) {
  const inputRef = useRef(null)
  const [dragging, setDragging] = useState(false)

  const acceptTypes = accept || 'application/pdf'

  function handleFile(file) {
    if (file) onFile(file)
  }

  return (
    <div
      onDragOver={e => { e.preventDefault(); setDragging(true) }}
      onDragLeave={() => setDragging(false)}
      onDrop={e => { e.preventDefault(); setDragging(false); handleFile(e.dataTransfer.files[0]) }}
      onClick={() => !disabled && inputRef.current?.click()}
      className={`border-2 border-dashed rounded-xl p-10 text-center cursor-pointer transition-colors
        ${dragging ? 'border-blue-500 bg-blue-50' : 'border-gray-300 hover:border-gray-400'}
        ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
    >
      <input
        ref={inputRef}
        type="file"
        accept={acceptTypes}
        className="hidden"
        disabled={disabled}
        onChange={e => handleFile(e.target.files[0])}
      />
      <p className="text-gray-500 text-sm">
        {hint || 'Arrastra un PDF aquí o'}{' '}
        <span className="text-blue-600 font-medium">haz clic para seleccionar</span>
      </p>
      <p className="text-gray-400 text-xs mt-1">Solo archivos PDF · máx. 20 MB</p>
    </div>
  )
}
