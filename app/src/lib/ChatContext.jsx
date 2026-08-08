import { createContext, useContext, useState, useEffect, useRef } from 'react'

/**
 * Contexto de la vista actual para el chatbot.
 *
 * Cada dashboard declara qué está mirando el usuario (parámetro, rango de
 * fechas, nº de registros). El asistente lo antepone a la pregunta para que
 * consultas como "¿y aquí por qué sube?" tengan sentido sin repetir filtros.
 */
const ChatCtx = createContext(null)

export function ChatProvider({ children }) {
  const [contexto, setContexto] = useState(null)
  return (
    <ChatCtx.Provider value={{ contexto, setContexto }}>
      {children}
    </ChatCtx.Provider>
  )
}

export function useChatContext() {
  const ctx = useContext(ChatCtx)
  if (!ctx) throw new Error('useChatContext debe usarse dentro de <ChatProvider>')
  return ctx
}

/**
 * Hook para que una página publique su contexto.
 *
 * Se serializa el objeto para comparar por valor: así el efecto solo se
 * dispara cuando cambia el contenido, no en cada render.
 */
export function usePublicarContexto(datos) {
  const { setContexto } = useChatContext()
  const serializado = JSON.stringify(datos ?? null)
  const setRef = useRef(setContexto)
  useEffect(() => { setRef.current = setContexto }, [setContexto])

  useEffect(() => {
    setRef.current(serializado ? JSON.parse(serializado) : null)
    return () => setRef.current(null)
  }, [serializado])
}

/** Formatea el contexto para mostrarlo como chip en el panel del chat. */
export function describirContexto(contexto) {
  if (!contexto) return null
  return Object.entries(contexto)
    .filter(([, v]) => v !== null && v !== undefined && v !== '')
    .map(([, v]) => String(v))
    .join(' · ')
}
