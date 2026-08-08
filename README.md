# Gestión de Analíticas y Glicemias

App web multiusuario para que cada paciente gestione sus analíticas de sangre y lecturas de glicemia.

## Arquitectura

```
/app        React + Vite + Tailwind + Chart.js (frontend)
/service    Python + FastAPI (extracción de PDFs)
/supabase   Migraciones SQL + config del CLI
```

- **Frontend** habla directamente con **Supabase** (auth, datos, storage).
- **Frontend** llama al **servicio Python** solo para extraer datos de un PDF (sin estado, sin acceso a BD).
- La clave de Anthropic vive únicamente en el servicio Python.

---

## Requisitos previos

| Herramienta | Versión mínima |
|---|---|
| Node.js | 20+ |
| npm | 10+ |
| Python | 3.11+ |
| Docker Desktop | en ejecución |
| Supabase CLI | `npm i -g supabase` |

---

## 1. Supabase local

```bash
# En la raíz del proyecto
supabase start
```

Toma nota de los valores que imprime al arrancar:

```
API URL: http://localhost:54321
anon key: eyJ...
```

---

## 2. Servicio de extracción (Python)

```bash
cd service

# Crear entorno virtual
python -m venv .venv
.venv\Scripts\activate          # Windows
# source .venv/bin/activate     # macOS/Linux

# Instalar dependencias
pip install -r requirements.txt

# Configurar variables de entorno
copy .env.example .env
# Edita .env y pon tu ANTHROPIC_API_KEY

# Arrancar
uvicorn main:app --reload --port 8000
```

El servicio estará en `http://localhost:8000`.

---

## 3. Frontend (React)

```bash
cd app

# Instalar dependencias
npm install

# Configurar variables de entorno
copy .env.example .env
# Edita app/.env con los valores de Supabase:
#   VITE_SUPABASE_URL=http://localhost:54321
#   VITE_SUPABASE_ANON_KEY=<la anon key de supabase start>
#   VITE_EXTRACTION_API_URL=http://localhost:8000

# Arrancar
npm run dev
```

La app estará en `http://localhost:5173`.

---

## Flujo de uso

1. Regístrate con email y contraseña en `/registro`.
2. En **Subir Analítica**: sube un PDF → revisa/edita los valores extraídos por IA → confirma.
3. En **Subir Glicemia**: sube el PDF del glucómetro → revisa las lecturas → confirma.
4. En **Dashboard Analíticas**: filtra por fecha y parámetro; visualiza la evolución con banda de referencia.
5. En **Dashboard Glicemia**: filtra por fecha, rango mg/dL o umbral; visualiza la curva temporal.

---

## Variables de entorno

| Archivo | Variable | Descripción |
|---|---|---|
| `app/.env` | `VITE_SUPABASE_URL` | URL de Supabase local |
| `app/.env` | `VITE_SUPABASE_ANON_KEY` | Clave anónima de Supabase |
| `app/.env` | `VITE_EXTRACTION_API_URL` | URL del servicio Python |
| `service/.env` | `ANTHROPIC_API_KEY` | Clave de la API de Anthropic |

Para migrar a Supabase en la nube, solo cambia `VITE_SUPABASE_URL` y `VITE_SUPABASE_ANON_KEY` apuntando al proyecto cloud.

---

## Seguridad

- RLS activa en todas las tablas: cada paciente ve únicamente sus datos.
- Bucket de Storage privado: el paciente lee/escribe solo en `{su_id}/...`.
- La clave de Anthropic nunca llega al navegador.

---

## Criterios de aceptación (Fase 1)

- [x] Registro, login y aislamiento de datos por paciente
- [x] Subida de analítica → extracción IA → previsualización editable → guardado
- [x] Subida de glicemia → parser determinista → previsualización editable → guardado (dedup automático)
- [x] Dashboard analíticas: filtro fecha + parámetro, gráfica con banda de referencia
- [x] Dashboard glicemia: filtro fecha, rango mg/dL y umbral mayor/menor
- [x] Clave Anthropic solo en el servicio Python
- [x] RLS impide acceso cruzado entre pacientes
