import { Outlet, NavLink, useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabase'
import { useAuth } from '../lib/AuthContext'
import { ChatProvider } from '../lib/ChatContext'
import ChatAsistente from './ChatAsistente'

const navItems = [
  { to: '/analiticas', label: 'Subir Analítica' },
  { to: '/glicemia', label: 'Subir Glicemia' },
  { to: '/dashboard/analiticas', label: 'Dashboard Analíticas' },
  { to: '/dashboard/glicemia', label: 'Dashboard Glicemia' },
  { to: '/dashboard/glicemia-tendencias', label: 'Dashboard Tendencias Glicemia' },
]

export default function DashboardLayout() {
  const { user } = useAuth()
  const navigate = useNavigate()

  async function handleLogout() {
    await supabase.auth.signOut()
    navigate('/login')
  }

  return (
    <ChatProvider>
    <div className="min-h-screen bg-gray-50 flex flex-col">
      <header className="bg-white shadow-sm">
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between">
          <span className="font-semibold text-gray-800 text-lg">Salud Personal</span>
          <div className="flex items-center gap-4">
            <div className="text-right">
              <div className="text-sm text-gray-500">{user?.email}</div>
              <div className="text-xs text-gray-400">
                Bienvenid@ {user?.user_metadata?.nombre || ''}
              </div>
            </div>
            <button
              onClick={handleLogout}
              className="text-sm text-red-600 hover:text-red-800 transition-colors"
            >
              Cerrar sesión
            </button>
          </div>
        </div>
      </header>

      <nav className="bg-white border-b">
        <div className="max-w-6xl mx-auto px-4 flex gap-1">
          {navItems.map(({ to, label }) => (
            <NavLink
              key={to}
              to={to}
              className={({ isActive }) =>
                `px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
                  isActive
                    ? 'border-blue-600 text-blue-600'
                    : 'border-transparent text-gray-600 hover:text-gray-900'
                }`
              }
            >
              {label}
            </NavLink>
          ))}
        </div>
      </nav>

      <main className="flex-1 max-w-6xl mx-auto w-full px-4 py-8">
        <Outlet />
      </main>

      <ChatAsistente />
    </div>
    </ChatProvider>
  )
}
