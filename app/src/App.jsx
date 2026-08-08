import { Routes, Route, Navigate } from 'react-router-dom'
import { AuthProvider, useAuth } from './lib/AuthContext'
import LoginPage from './pages/LoginPage'
import RegisterPage from './pages/RegisterPage'
import DashboardLayout from './components/DashboardLayout'
import AnaliticasPage from './pages/AnaliticasPage'
import GlicemiaPage from './pages/GlicemiaPage'
import DashboardAnaliticasPage from './pages/DashboardAnaliticasPage'
import DashboardGlicemiaPage from './pages/DashboardGlicemiaPage'
import DashboardTendenciasGlicemiaPage from './pages/DashboardTendenciasGlicemiaPage'

function ProtectedRoute({ children }) {
  const { user } = useAuth()
  if (!user) return <Navigate to="/login" replace />
  return children
}

function PublicRoute({ children }) {
  const { user } = useAuth()
  if (user) return <Navigate to="/analiticas" replace />
  return children
}

export default function App() {
  return (
    <AuthProvider>
      <Routes>
        <Route path="/login" element={<PublicRoute><LoginPage /></PublicRoute>} />
        <Route path="/registro" element={<PublicRoute><RegisterPage /></PublicRoute>} />
        <Route path="/" element={<ProtectedRoute><DashboardLayout /></ProtectedRoute>}>
          <Route index element={<Navigate to="/analiticas" replace />} />
          <Route path="analiticas" element={<AnaliticasPage />} />
          <Route path="glicemia" element={<GlicemiaPage />} />
          <Route path="dashboard/analiticas" element={<DashboardAnaliticasPage />} />
          <Route path="dashboard/glicemia" element={<DashboardGlicemiaPage />} />
          <Route path="dashboard/glicemia-tendencias" element={<DashboardTendenciasGlicemiaPage />} />
        </Route>
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    </AuthProvider>
  )
}
