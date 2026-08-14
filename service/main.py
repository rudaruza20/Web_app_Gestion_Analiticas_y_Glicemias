import base64
import io
import json
import os
import re
import time
from datetime import datetime

import anthropic
import jwt
import pdfplumber
import psycopg
from dotenv import load_dotenv
from fastapi import FastAPI, File, Header, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel

load_dotenv()

app = FastAPI(title="Extracción de PDFs médicos")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://localhost:4173"],
    allow_methods=["POST"],
    allow_headers=["*"],
)

_anthropic = anthropic.Anthropic(api_key=os.environ["ANTHROPIC_API_KEY"])

# Umbral mínimo de caracteres para considerar que pdfplumber extrajo contenido útil
_MARKDOWN_MIN_CHARS = 200

# Tope de tokens de salida para la extracción.
# Una analítica completa de hospital puede superar los 140 parámetros; a ~40
# tokens por objeto JSON el resultado ronda los 6.000 tokens. Con el límite
# anterior (4096) la respuesta se truncaba a mitad de objeto y el JSON quedaba
# corrupto. Es solo un tope: no se factura lo que no se genera.
_MAX_TOKENS_EXTRACCION = 16384

# System prompt para entrada Markdown (flujo principal — tokens mínimos)
_SYSTEM_PROMPT_MARKDOWN = """Eres un extractor de datos de analíticas de sangre.
Recibirás el contenido en texto/Markdown de una analítica de laboratorio y debes extraer ÚNICAMENTE los valores numéricos presentes.

Devuelve SOLO un objeto JSON válido con esta estructura exacta, sin ningún texto adicional:
{
  "fecha": "YYYY-MM-DD",
  "laboratorio": "nombre del laboratorio o null si no aparece",
  "valores": [
    {
      "parametro": "nombre exacto del parámetro",
      "valor": numero,
      "unidad": "unidad o null",
      "rango_min": numero o null,
      "rango_max": numero o null
    }
  ]
}

Reglas:
- La fecha debe estar en formato ISO 8601 (YYYY-MM-DD). Si hay varias fechas, usa la de extracción/resultado.
- Los valores numéricos deben ser números, no strings.
- Si un rango aparece como "70 - 100", rango_min=70 y rango_max=100.
- Si no hay rango de referencia para un parámetro, usa null.
- Incluye TODOS los parámetros con valor numérico que encuentres.
- No incluyas parámetros sin valor numérico.
- Las tablas pueden tener una columna con \\* o \\*\\* que indica que el valor está fuera del rango de referencia. Ese marcador NO es parte del valor numérico; ignóralo y extrae solo el número.
- No añadas explicaciones, solo el JSON."""

# System prompt para entrada PDF base64 (fallback — PDFs escaneados)
_SYSTEM_PROMPT_PDF = """Eres un extractor de datos de analíticas de sangre.
Recibirás el PDF de una analítica de laboratorio y debes extraer ÚNICAMENTE los valores numéricos presentes.

Devuelve SOLO un objeto JSON válido con esta estructura exacta, sin ningún texto adicional:
{
  "fecha": "YYYY-MM-DD",
  "laboratorio": "nombre del laboratorio o null si no aparece",
  "valores": [
    {
      "parametro": "nombre exacto del parámetro",
      "valor": numero,
      "unidad": "unidad o null",
      "rango_min": numero o null,
      "rango_max": numero o null
    }
  ]
}

Reglas:
- La fecha debe estar en formato ISO 8601 (YYYY-MM-DD). Si hay varias fechas, usa la de extracción/resultado.
- Los valores numéricos deben ser números, no strings.
- Si un rango aparece como "70 - 100", rango_min=70 y rango_max=100.
- Si no hay rango de referencia para un parámetro, usa null.
- Incluye TODOS los parámetros con valor numérico que encuentres en el PDF.
- No incluyas parámetros sin valor numérico.
- No añadas explicaciones, solo el JSON."""


# ---------------------------------------------------------------------------
# Endpoint principal: analíticas de sangre
# ---------------------------------------------------------------------------

@app.post("/extract/blood-test")
async def extract_blood_test(file: UploadFile = File(...)):
    if file.content_type != "application/pdf":
        raise HTTPException(status_code=400, detail="El archivo debe ser un PDF")

    pdf_bytes = await file.read()
    if len(pdf_bytes) > 20 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="El PDF supera el límite de 20 MB")

    # --- Intento 1: Markdown con pdfplumber (barato, rápido) ---
    markdown = _pdf_to_markdown(pdf_bytes)

    if len(markdown.strip()) >= _MARKDOWN_MIN_CHARS:
        try:
            return await _extract_from_markdown(markdown)
        except Exception:
            # Si falla la extracción del Markdown, caemos al fallback
            pass

    # --- Fallback: PDF en base64 (PDFs escaneados o layouts complejos) ---
    return await _extract_from_pdf_b64(pdf_bytes)


# ---------------------------------------------------------------------------
# Extracción vía Markdown (flujo principal)
# ---------------------------------------------------------------------------

async def _extract_from_markdown(markdown: str) -> dict:
    response = _anthropic.messages.create(
        model="claude-haiku-4-5-20251001",
        max_tokens=_MAX_TOKENS_EXTRACCION,
        system=[
            {
                "type": "text",
                "text": _SYSTEM_PROMPT_MARKDOWN,
                "cache_control": {"type": "ephemeral"},
            }
        ],
        messages=[
            {
                "role": "user",
                "content": f"Extrae los datos de esta analítica y devuelve el JSON:\n\n{markdown}",
            }
        ],
    )
    return _parse_llm_response(response)


# ---------------------------------------------------------------------------
# Fallback: PDF en base64 (PDFs escaneados)
# ---------------------------------------------------------------------------

async def _extract_from_pdf_b64(pdf_bytes: bytes) -> dict:
    pdf_b64 = base64.standard_b64encode(pdf_bytes).decode("utf-8")

    response = _anthropic.messages.create(
        model="claude-haiku-4-5-20251001",
        max_tokens=_MAX_TOKENS_EXTRACCION,
        system=[
            {
                "type": "text",
                "text": _SYSTEM_PROMPT_PDF,
                "cache_control": {"type": "ephemeral"},
            }
        ],
        messages=[
            {
                "role": "user",
                "content": [
                    {
                        "type": "document",
                        "source": {
                            "type": "base64",
                            "media_type": "application/pdf",
                            "data": pdf_b64,
                        },
                    },
                    {
                        "type": "text",
                        "text": "Extrae los datos de esta analítica y devuelve el JSON.",
                    },
                ],
            }
        ],
    )
    return _parse_llm_response(response)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _pdf_to_markdown(pdf_bytes: bytes) -> str:
    """
    Convierte un PDF con texto nativo a Markdown usando pdfplumber.
    Devuelve string vacío si el PDF es una imagen escaneada.

    Estrategia de doble capa:
    1. Tablas → Markdown tables (estructura clara para el LLM).
    2. Texto crudo completo de la página → siempre incluido como respaldo.

    La capa 2 garantiza que parámetros cuyos nombres y valores pdfplumber
    coloca en elementos PDF distintos (nombre en texto libre, valor en
    micro-tabla o viceversa) siempre lleguen juntos al modelo, ya que
    extract_text() preserva la relación espacial de toda la página.
    La leve duplicación de datos no afecta la precisión del LLM y sigue
    siendo mucho más económica que enviar el PDF en base64.
    """
    lines = []

    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        for page in pdf.pages:
            # ── Capa 1: tablas estructuradas ─────────────────────────────
            tables = page.extract_tables()
            for table in tables:
                if not table:
                    continue
                md_table = _table_to_markdown(table)
                if md_table:
                    lines.append(md_table)

            # ── Capa 2: texto crudo completo (ningún dato queda huérfano) ─
            raw_text = page.extract_text() or ""
            if raw_text.strip():
                lines.append(raw_text.strip())

    return "\n\n".join(lines)


# Términos que indican que una fila es cabecera de tabla (no datos)
_HEADER_TERMS = {
    "examen", "resultado", "unidades", "rango", "metodo", "método",
    "referencia", "parametro", "parámetro", "valor", "item", "ítem",
}


def _table_to_markdown(table: list) -> str:
    """
    Convierte una tabla de pdfplumber a formato Markdown.

    - Escapa | y * para evitar interpretación Markdown errónea.
    - Detecta si la primera fila es una cabecera real (contiene términos
      de encabezado de laboratorio). Si no lo es, inserta una cabecera
      vacía para que el Markdown sea válido y todos los datos queden
      como filas de datos.
    """
    if not table:
        return ""

    def clean(cell) -> str:
        if not cell:
            return ""
        return (str(cell)
                .replace("|", "\\|")
                .replace("*", "\\*")   # * y ** son marcadores de rango, no Markdown
                .replace("\n", " ")
                .strip())

    rows = [[clean(c) for c in row] for row in table]
    if not rows:
        return ""

    col_count = max(len(r) for r in rows)
    rows = [r + [""] * (col_count - len(r)) for r in rows]

    separator = "| " + " | ".join(["---"] * col_count) + " |"

    # ¿La primera fila es una cabecera real de la tabla?
    first_row_text = " ".join(rows[0]).lower()
    is_real_header = any(term in first_row_text for term in _HEADER_TERMS)

    if is_real_header:
        # Primera fila = cabecera, resto = datos
        header = "| " + " | ".join(rows[0]) + " |"
        body = "\n".join("| " + " | ".join(r) + " |" for r in rows[1:])
        return f"{header}\n{separator}\n{body}" if body else f"{header}\n{separator}"
    else:
        # Todas las filas son datos: cabecera vacía genérica + todas las filas
        empty_header = "| " + " | ".join([""] * col_count) + " |"
        body = "\n".join("| " + " | ".join(r) + " |" for r in rows)
        return f"{empty_header}\n{separator}\n{body}"


def _parse_llm_response(response) -> dict:
    """Extrae y valida el JSON de la respuesta del modelo.

    Normaliza los nombres de parámetro a minúsculas para garantizar
    consistencia en la base de datos independientemente del formato
    que devuelva el LLM.
    """
    # Si la respuesta se cortó por el tope de tokens, el JSON queda incompleto.
    # Se detecta aquí para dar un mensaje accionable en lugar del error de
    # sintaxis que produciría json.loads sobre un fragmento truncado.
    if getattr(response, "stop_reason", None) == "max_tokens":
        raise HTTPException(
            status_code=502,
            detail=(
                "La analítica es demasiado extensa y la extracción se truncó. "
                "Prueba a dividir el PDF en partes o súbelo por secciones."
            ),
        )

    raw_text = response.content[0].text.strip()

    # Tolerar backticks o texto extra alrededor del JSON
    match = re.search(r"\{[\s\S]*\}", raw_text)
    if not match:
        raise HTTPException(status_code=502, detail="El modelo no devolvió JSON válido")

    try:
        data = json.loads(match.group())
    except json.JSONDecodeError as exc:
        raise HTTPException(status_code=502, detail=f"JSON inválido: {exc}") from exc

    # Normalizar nombres de parámetro a minúsculas
    if "valores" in data and isinstance(data["valores"], list):
        for v in data["valores"]:
            if isinstance(v.get("parametro"), str):
                v["parametro"] = v["parametro"].lower()

    return data


# ---------------------------------------------------------------------------
# Endpoint: glicemia (parser determinista, cero tokens)
# ---------------------------------------------------------------------------

@app.post("/extract/glucose")
async def extract_glucose(file: UploadFile = File(...)):
    if file.content_type != "application/pdf":
        raise HTTPException(status_code=400, detail="El archivo debe ser un PDF")

    pdf_bytes = await file.read()
    lecturas = _parse_glucose_pdf(pdf_bytes)

    if not lecturas:
        raise HTTPException(
            status_code=422,
            detail="No se encontraron lecturas de glicemia en el PDF. Verifica que sea el formato correcto.",
        )

    return {"lecturas": lecturas}


def _parse_glucose_pdf(pdf_bytes: bytes) -> list[dict]:
    """
    Detecta el formato del PDF y delega al parser adecuado.
    Actualmente soporta: mySugr, tablas genéricas y texto libre.
    """
    # Detección de formato mySugr
    if _is_mysugr_format(pdf_bytes):
        lecturas = _parse_mysugr_pdf(pdf_bytes)
        if lecturas:
            return _deduplicate_glucose(lecturas)

    # Parser genérico (tablas + texto libre)
    lecturas = []
    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        for page in pdf.pages:
            tables = page.extract_tables()
            for table in tables:
                lecturas.extend(_process_glucose_table(table))
            if not tables:
                text = page.extract_text() or ""
                lecturas.extend(_parse_glucose_text(text))

    return _deduplicate_glucose(lecturas)


def _deduplicate_glucose(lecturas: list[dict]) -> list[dict]:
    seen = set()
    unique = []
    for r in lecturas:
        key = (r["fecha_hora"], r["valor_mgdl"])
        if key not in seen:
            seen.add(key)
            unique.append(r)
    return sorted(unique, key=lambda r: r["fecha_hora"])


# ---------------------------------------------------------------------------
# Parser mySugr
# ---------------------------------------------------------------------------

# Slots de 2 horas comenzando a la 1:00 am (12 slots por día)
_MYSUGR_TIMES = [
    "01:00", "03:00", "05:00", "07:00", "09:00", "11:00",
    "13:00", "15:00", "17:00", "19:00", "21:00", "23:00",
]

# Mapeo de nombres de meses en español
_MONTHS_ES = {
    "enero": 1, "febrero": 2, "marzo": 3, "abril": 4,
    "mayo": 5, "junio": 6, "julio": 7, "agosto": 8,
    "septiembre": 9, "octubre": 10, "noviembre": 11, "diciembre": 12,
}

# Patrón para detectar cabecera de día: "DOM, 10." / "LUN, 11." / "SÁB, 16." etc.
# Incluye mayúsculas acentuadas (Á, É, Í, Ó, Ú, Ü, Ñ) porque "SÁB" (sábado) y
# "MIÉ" (miércoles) contienen letras no ASCII; con solo [A-Z] el sábado no se
# detectaba y sus lecturas se asignaban al día anterior.
_DAY_HEADER_RE = re.compile(r"[A-ZÁÉÍÓÚÜÑ]{2,3}[^,\d]*,\s*(\d{1,2})\.")

# Notas al pie: se extraen con una función dedicada (ver _extract_footnotes)


def _is_mysugr_format(pdf_bytes: bytes) -> bool:
    """Detecta si el PDF fue exportado por la app mySugr."""
    try:
        with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
            text = (pdf.pages[0].extract_text() or "").lower()
            return "mysugr" in text
    except Exception:
        return False


def _parse_mysugr_pdf(pdf_bytes: bytes) -> list[dict]:
    """
    Parser específico para el informe semanal de mySugr.

    Estructura de la tabla (26 columnas):
      col 0        → etiqueta de fila (nombre del día o "Basal\\nBolo\\nGlucemia...")
      cols 1-24    → 12 slots temporales × 2 columnas c/u (slot = (col-1)//2)
      col 25       → TOTAL (ignorado)

    Superíndices: pdfplumber concatena "32²" → "322".
    Se resuelven usando análisis de tamaño de fuente: los superíndices son
    caracteres dígito con tamaño < 75% de la mediana de la página. Se detecta
    qué dígito final de cada celda es superíndice comparando con el bbox de la celda.

    Las notas al pie tienen alcance POR DÍA: los índices (1, 2, 3…) se reinician
    para cada día, por lo que se extraen agrupadas por día (ver
    _extract_footnotes_by_day) y se buscan usando el día de la lectura.
    """
    lecturas = []

    with pdfplumber.open(io.BytesIO(pdf_bytes)) as pdf:
        for page_num, page in enumerate(pdf.pages):
            if page_num == 0:
                continue  # Página 1 = resumen, sin lecturas individuales

            page_text = page.extract_text() or ""
            week = _extract_week_range(page_text)
            if not week:
                continue

            # Notas al pie agrupadas por día de esta página
            footnotes_by_day = _extract_footnotes_by_day(page_text)

            # Detectar posiciones de superíndices por tamaño de fuente
            superscript_chars = _detect_superscript_chars(page)

            # Usar find_tables() para tener tanto datos como bounding boxes
            table_objs = page.find_tables()
            if not table_objs:
                continue

            table_obj = table_objs[0]
            table_data = table_obj.extract()

            current_day = None

            for row_idx, row in enumerate(table_data):
                if not row:
                    continue

                col0 = str(row[0]).strip() if row[0] else ""
                day_match = _DAY_HEADER_RE.search(col0)
                if day_match:
                    current_day = int(day_match.group(1))
                    continue

                if row[0] is None and current_day:
                    # Obtener bounding boxes de las celdas de esta fila
                    try:
                        cell_bboxes = table_obj.rows[row_idx].cells
                    except (IndexError, AttributeError):
                        cell_bboxes = []

                    for col_idx in range(1, min(25, len(row))):
                        cell = row[col_idx]
                        if not cell or not str(cell).strip():
                            continue

                        cell_str = str(cell).strip()
                        bbox = cell_bboxes[col_idx] if col_idx < len(cell_bboxes) else None

                        valor, marker = _resolve_cell_value(
                            cell_str, bbox, superscript_chars
                        )
                        if valor is None or not (10 <= valor <= 600):
                            continue

                        day_notes = footnotes_by_day.get(current_day, {})
                        nota = day_notes.get(marker, "") if marker else ""
                        # Prefijo LO/HI para visibilidad en la previsualización
                        if valor == 10.0:
                            nota = ("LO" + (f" / {nota}" if nota else "")).strip()
                        elif valor == 600.0:
                            nota = ("HI" + (f" / {nota}" if nota else "")).strip()

                        slot = (col_idx - 1) // 2
                        if slot >= len(_MYSUGR_TIMES):
                            continue

                        # El mes/año se resuelve por día porque una semana puede
                        # cruzar el límite de mes (oct 26 → nov 1) o de año (dic → ene).
                        yy, mm = _day_to_year_month(current_day, week)
                        fecha_hora = (
                            f"{yy:04d}-{mm:02d}-{current_day:02d}"
                            f" {_MYSUGR_TIMES[slot]}"
                        )
                        lecturas.append({
                            "fecha_hora": fecha_hora,
                            "valor_mgdl": valor,
                            "notas": nota,
                        })

    return lecturas


def _detect_superscript_chars(page) -> list[dict]:
    """
    Devuelve los caracteres dígito que son superíndices en la página.
    Un superíndice se detecta por tener tamaño de fuente < 75% de la mediana.
    """
    digit_chars = [
        c for c in page.chars
        if c.get("text", "").strip().isdigit() and c.get("size", 0) > 0
    ]
    if not digit_chars:
        return []
    sizes = sorted(c["size"] for c in digit_chars)
    median = sizes[len(sizes) // 2]
    threshold = median * 0.75
    return [c for c in digit_chars if c["size"] < threshold]


def _resolve_cell_value(
    cell_str: str,
    bbox: tuple | None,
    superscript_chars: list[dict],
) -> tuple[float | None, str | None]:
    """
    Devuelve (valor_glucosa, marcador_superindice) para una celda.

    Si la celda contiene un superíndice (detectado por bbox + tamaño de fuente),
    lo separa del valor y devuelve el marcador por separado.
    Si no hay superíndice, devuelve (valor, None).
    """
    # Encontrar superíndices dentro del bbox de esta celda
    super_in_cell = ""
    if bbox and superscript_chars:
        x0, top, x1, bottom = bbox
        supers_here = [
            c for c in superscript_chars
            if x0 <= c["x0"] <= x1 and top <= c["top"] <= bottom
        ]
        if supers_here:
            # Ordenar por posición x para concatenar el marcador correctamente
            supers_here.sort(key=lambda c: c["x0"])
            super_in_cell = "".join(c["text"] for c in supers_here)

    # Separar base y marcador antes de comprobar LO/HI
    if super_in_cell:
        if cell_str.endswith(super_in_cell):
            base_str, marker = cell_str[: -len(super_in_cell)], super_in_cell
        elif cell_str.startswith(super_in_cell):
            base_str, marker = cell_str[len(super_in_cell):], super_in_cell
        else:
            base_str, marker = cell_str, super_in_cell
    else:
        base_str, marker = cell_str, None
        # Fallback: si la detección por tamaño de fuente no capturó el superíndice,
        # detectar patrón "LO"/"HI" seguido de dígitos directamente en el string
        # (ej. "LO2" cuando el "2" no fue identificado como superíndice por bbox/size)
        lo_hi_match = re.match(r'^(LO|HI)(\d+)$', cell_str.strip(), re.IGNORECASE)
        if lo_hi_match:
            base_str = lo_hi_match.group(1)
            marker = lo_hi_match.group(2)

    # Detectar indicadores de límite de dispositivo (LO / HI)
    base_upper = base_str.strip().upper()
    if base_upper == "LO":
        return 10.0, marker
    if base_upper == "HI":
        return 600.0, marker

    # Intentar parseo numérico con superíndice separado
    if marker:
        try:
            v = float(base_str)
            if 10 <= v <= 600:
                return v, marker
        except ValueError:
            pass

    # Sin superíndice / fallback: parseo directo
    try:
        v = float(cell_str)
        if 10 <= v <= 600:
            return v, None
        # >600: fallback sin info de fuente (PDF con superíndices no detectados)
        if v > 600:
            for n in (1, 2):
                try:
                    base_v = float(cell_str[:-n])
                    if 10 <= base_v <= 600:
                        return base_v, cell_str[-n:]
                except ValueError:
                    pass
    except ValueError:
        pass

    return None, None


# Pie de página del informe mySugr; nunca forma parte de una nota.
_FOOTER_RE = re.compile(r"Informe creado|mysugr\.com|Página\s+\d+\s+de\s+\d+", re.IGNORECASE)


def _extract_footnotes_by_day(page_text: str) -> dict[int, dict]:
    """
    Extrae notas al pie agrupadas por día.

    En el informe mySugr los índices de nota (1, 2, 3…) se reinician para CADA
    día y las notas aparecen justo debajo de la fila del día al que pertenecen.
    Por tanto deben asociarse al día correcto y no a toda la página: de lo
    contrario el índice "1" del martes pisaría al "1" del miércoles.

    Se segmenta el texto por los encabezados de día ("MAR, 24.", "MIÉ, 25.") y
    se extraen las notas dentro de cada segmento.
    """
    headers = list(_DAY_HEADER_RE.finditer(page_text))
    by_day: dict[int, dict] = {}
    for i, m in enumerate(headers):
        day = int(m.group(1))
        start = m.end()
        end = headers[i + 1].start() if i + 1 < len(headers) else len(page_text)
        by_day[day] = _extract_footnotes(page_text[start:end])
    return by_day


def _extract_footnotes(page_text: str) -> dict:
    """
    Extrae notas al pie de un segmento de texto mySugr (normalmente de un día).

    Soporta dos formatos:
      Formato A (con barra): "1 / Me quedo dormida   2 / 19, me quedo dormida."
      Formato B (sin barra): "3 Promedio de LO, 71 mg/dL" (índice + mayúscula)

    El texto de una nota PUEDE empezar por dígito (p.ej. "19, me quedo dormida")
    y PUEDE contener '/' (p.ej. "71 mg/dL"). pdfplumber suele unir todas las
    notas de un día en una sola línea con espacios simples y puede partir una
    nota larga en varias líneas (continuación). La frontera entre notas se
    detecta por el INICIO de la siguiente nota.
    """
    footnotes: dict[str, str] = {}

    # Aislar la región de notas: empieza en la primera línea que arranca con un
    # índice "N /" y llega hasta el final del segmento. Así se excluye la fila de
    # datos de glucemia ("Glucemia 70 LO 77 …", donde "70 LO" parece índice +
    # mayúscula) y se unen las líneas de continuación ("…incomoda," / "sudorosa.").
    # Se DETIENE en el pie de página ("Informe creado…", "Página N de M",
    # "mysugr.com/apps"), que no es parte de ninguna nota.
    lines = page_text.splitlines()
    start = None
    for i, ln in enumerate(lines):
        if re.match(r"\s*\d{1,2}\s*/", ln):
            start = i
            break
    if start is None:
        return footnotes
    kept = []
    for ln in lines[start:]:
        if _FOOTER_RE.search(ln):
            break
        if ln.strip():
            kept.append(ln.strip())
    blob = " ".join(kept)

    # Frontera = inicio de la siguiente nota:
    #   - Formato A: "N /"  (índice + barra)
    #   - Formato B: índice + espacio + MAYÚSCULA ("3 Promedio")
    # No corta en "71 mg/dL" (no es dígito-barra; "mg" minúscula) ni en
    # "16, incomoda" (coma, no mayúscula) ni en "las 6 estaba" (minúscula).
    _NEXT = r"(?:\s+\d{1,2}\s*/|\s+\d{1,2}\s+[A-ZÁÉÍÓÚ])"

    # Formato A: "N / Texto"
    for m in re.finditer(rf"(?:^|\s)(\d{{1,2}})\s*/\s*(\S.*?)(?={_NEXT}|\s*$)", blob):
        key = m.group(1)
        if key not in footnotes:
            footnotes[key] = m.group(2).strip()

    # Formato B: "N Texto" (sin barra, índice + mayúscula)
    for m in re.finditer(rf"(?:^|\s)(\d{{1,2}})\s+([A-ZÁÉÍÓÚ].*?)(?={_NEXT}|\s*$)", blob):
        key = m.group(1)
        if key not in footnotes:
            footnotes[key] = m.group(2).strip()

    return footnotes



# Rango de semana: "dom octubre 19 2025 - sáb octubre 25 2025".
# Se capturan mes/día/año de AMBOS extremos porque una semana puede cruzar el
# límite de mes o de año. Se parsea SOLO esta línea (no todo el texto) para no
# confundir con el pie de página ("Informe creado el 26 de febrero de 2026…"),
# que antes hacía que se leyera el mes equivocado.
_MONTH_NAMES = "|".join(_MONTHS_ES.keys())
_WEEK_RANGE_RE = re.compile(
    rf"({_MONTH_NAMES})\s+(\d{{1,2}})\s+(20\d{{2}})"
    rf"\s*[-–—]\s*(?:[a-záéíóúñ]{{2,4}}\.?\s+)?"
    rf"({_MONTH_NAMES})\s+(\d{{1,2}})\s+(20\d{{2}})",
    re.IGNORECASE,
)


def _extract_week_range(text: str):
    """
    Devuelve (mes_ini, día_ini, año_ini, mes_fin, día_fin, año_fin) o None.
    """
    mt = _WEEK_RANGE_RE.search(text)
    if not mt:
        return None
    return (
        _MONTHS_ES[mt.group(1).lower()], int(mt.group(2)), int(mt.group(3)),
        _MONTHS_ES[mt.group(4).lower()], int(mt.group(5)), int(mt.group(6)),
    )


def _day_to_year_month(day: int, week: tuple) -> tuple[int, int]:
    """
    Asigna año/mes a un número de día dentro de la semana. La semana es contigua
    (día_ini … fin de mes, 1 … día_fin); por eso los días >= día_ini pertenecen
    al mes/año inicial y el resto al mes/año final.
    """
    sm, sd, sy, em, ed, ey = week
    if day >= sd:
        return sy, sm
    return ey, em


def _process_glucose_table(table: list) -> list[dict]:
    lecturas = []
    if not table or len(table) < 2:
        return lecturas

    header = [str(c).lower().strip() if c else "" for c in table[0]]
    date_idx = _find_col(header, ["fecha", "date", "día"])
    time_idx = _find_col(header, ["hora", "time", "hh:mm"])
    val_idx = _find_col(header, ["glucosa", "glucose", "valor", "mg/dl", "result"])
    notes_idx = _find_col(header, ["notas", "notes", "contexto", "tipo", "event"])

    if date_idx is None and val_idx is None:
        date_idx, time_idx, val_idx, notes_idx = _guess_columns(table)

    if val_idx is None:
        return lecturas

    for row in table[1:]:
        if not row or len(row) <= val_idx:
            continue
        lectura = _parse_glucose_row(row, date_idx, time_idx, val_idx, notes_idx)
        if lectura:
            lecturas.append(lectura)

    return lecturas


def _find_col(header: list[str], keywords: list[str]) -> int | None:
    for i, cell in enumerate(header):
        if any(kw in cell for kw in keywords):
            return i
    return None


def _guess_columns(table: list) -> tuple:
    date_idx = time_idx = val_idx = notes_idx = None
    if len(table) < 2:
        return date_idx, time_idx, val_idx, notes_idx

    samples = table[1:min(5, len(table))]
    for col_i in range(len(table[0])):
        values = [str(row[col_i]).strip() if row and col_i < len(row) and row[col_i] else "" for row in samples]
        if any(_is_date(v) for v in values) and date_idx is None:
            date_idx = col_i
        elif any(_is_time(v) for v in values) and time_idx is None:
            time_idx = col_i
        elif any(_is_glucose_value(v) for v in values) and val_idx is None:
            val_idx = col_i

    return date_idx, time_idx, val_idx, notes_idx


def _parse_glucose_row(row, date_idx, time_idx, val_idx, notes_idx) -> dict | None:
    def cell(idx):
        if idx is None or idx >= len(row):
            return ""
        return str(row[idx]).strip() if row[idx] else ""

    val_str = cell(val_idx)
    val_upper = val_str.strip().upper()
    if val_upper == "LO":
        valor = 10.0
        lo_hi_prefix = "LO"
    elif val_upper == "HI":
        valor = 600.0
        lo_hi_prefix = "HI"
    else:
        try:
            valor = float(val_str.replace(",", "."))
        except ValueError:
            return None
        if not (10 <= valor <= 600):
            return None
        lo_hi_prefix = ""

    date_str = cell(date_idx)
    time_str = cell(time_idx)
    fecha_hora = _build_datetime(date_str, time_str)
    if not fecha_hora:
        return None

    notas = cell(notes_idx) if notes_idx is not None else ""
    if lo_hi_prefix:
        notas = (lo_hi_prefix + (f" / {notas}" if notas else "")).strip()
    return {"fecha_hora": fecha_hora, "valor_mgdl": valor, "notas": notas}


def _parse_glucose_text(text: str) -> list[dict]:
    lecturas = []
    pattern = re.compile(
        r"(\d{1,2}[/\-\.]\d{1,2}[/\-\.]\d{2,4})\s+(\d{1,2}:\d{2})\s+(\d{2,3})"
    )
    for m in pattern.finditer(text):
        fecha_hora = _build_datetime(m.group(1), m.group(2))
        if not fecha_hora:
            continue
        try:
            valor = float(m.group(3))
        except ValueError:
            continue
        if 20 <= valor <= 600:
            lecturas.append({"fecha_hora": fecha_hora, "valor_mgdl": valor, "notas": ""})
    return lecturas


# --- helpers de parsing de fechas/horas ---

_DATE_FMTS = [
    "%d/%m/%Y", "%d-%m-%Y", "%d.%m.%Y",
    "%d/%m/%y", "%d-%m-%y",
    "%Y-%m-%d", "%Y/%m/%d",
    "%m/%d/%Y", "%m-%d-%Y",
]
_TIME_FMTS = ["%H:%M:%S", "%H:%M", "%I:%M %p", "%I:%M%p"]


def _is_date(s: str) -> bool:
    return any(_try_parse_date(s, fmt) for fmt in _DATE_FMTS)


def _is_time(s: str) -> bool:
    return bool(re.match(r"^\d{1,2}:\d{2}", s))


def _is_glucose_value(s: str) -> bool:
    try:
        v = float(s.replace(",", "."))
        return 20 <= v <= 600
    except ValueError:
        return False


def _try_parse_date(s: str, fmt: str):
    try:
        return datetime.strptime(s.strip(), fmt)
    except ValueError:
        return None


def _build_datetime(date_str: str, time_str: str) -> str | None:
    dt = None
    for fmt in _DATE_FMTS:
        dt = _try_parse_date(date_str, fmt)
        if dt:
            break
    if not dt:
        return None

    if time_str:
        for fmt in _TIME_FMTS:
            try:
                t = datetime.strptime(time_str.strip(), fmt)
                dt = dt.replace(hour=t.hour, minute=t.minute, second=t.second)
                break
            except ValueError:
                continue

    return dt.strftime("%Y-%m-%d %H:%M")


# ===========================================================================
# Chatbot analítico
# ===========================================================================
#
# El modelo genera SQL contra el esquema real y el backend lo ejecuta bajo
# tres capas de protección:
#   1. Validación sintáctica (solo SELECT/WITH, sin sentencias encadenadas)
#   2. Transacción READ ONLY  -> garantía a nivel de motor Postgres
#   3. Límites de recursos    -> statement_timeout y tope de filas
#
# Se eligió SQL generado frente a herramientas predefinidas porque las
# preguntas analíticas útiles (correlaciones, agrupación por franja horaria,
# comparativas por trimestre) requieren consultas a medida.

# Conexión del asistente. DEBE ser el rol de solo lectura `chatbot_ro`:
# no es propietario de las tablas ni tiene BYPASSRLS, así que las políticas
# RLS (paciente_id = auth.uid()) se le aplican. Con el rol `postgres`, que es
# superusuario, las políticas se ignoran y el asistente vería los datos de
# todos los pacientes.
DATABASE_URL = os.environ.get("DATABASE_URL_CHATBOT")

# Contexto clínico del paciente: se lee del entorno para no versionar datos
# de salud en el repositorio.
CONTEXTO_CLINICO = os.environ.get("CONTEXTO_CLINICO", "").strip()

# Verificación de identidad -------------------------------------------------
# Supabase firma los tokens de sesión con ES256 y publica la clave PÚBLICA en
# su endpoint JWKS, así que no hace falta custodiar ningún secreto: basta con
# comprobar la firma contra esa clave.
SUPABASE_URL = os.environ.get("SUPABASE_URL", "http://127.0.0.1:54321").rstrip("/")
_JWKS_URL = f"{SUPABASE_URL}/auth/v1/.well-known/jwks.json"

# PyJWKClient cachea las claves; se crea de forma perezosa para no bloquear el
# arranque si Supabase todavía no está levantado.
_jwks_client = None


def _cliente_jwks() -> jwt.PyJWKClient:
    global _jwks_client
    if _jwks_client is None:
        _jwks_client = jwt.PyJWKClient(_JWKS_URL, cache_keys=True)
    return _jwks_client


def _paciente_desde_token(authorization: str | None) -> str:
    """Verifica el token de sesión y devuelve el id del paciente.

    El id se toma SIEMPRE del token firmado, nunca del cuerpo de la petición:
    un campo enviado por el cliente sería trivial de falsificar y permitiría
    consultar los datos de otro paciente.
    """
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Falta el token de sesión")

    token = authorization.split(" ", 1)[1].strip()
    try:
        clave = _cliente_jwks().get_signing_key_from_jwt(token)
        datos = jwt.decode(
            token,
            clave.key,
            algorithms=["ES256", "RS256"],
            audience="authenticated",
            options={"require": ["exp", "sub"]},
        )
    except jwt.ExpiredSignatureError:
        raise HTTPException(status_code=401, detail="La sesión ha caducado, vuelve a entrar")
    except Exception:
        # Sin detalles: describir por qué falla la validación ayudaría a
        # alguien que estuviera probando tokens manipulados.
        raise HTTPException(status_code=401, detail="Token de sesión no válido")

    paciente_id = datos.get("sub")
    if not paciente_id:
        raise HTTPException(status_code=401, detail="El token no identifica a ningún paciente")
    return paciente_id


def _verificar_rol_seguro() -> None:
    """Comprueba que la conexión del asistente no puede saltarse RLS.

    Salvaguarda contra regresiones: si alguien devuelve la cadena de conexión
    al rol `postgres`, el fallo debe ser ruidoso e inmediato en lugar de
    reabrir en silencio el acceso a los datos de todos los pacientes.
    """
    if not DATABASE_URL:
        return
    with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT current_user, rolsuper, rolbypassrls "
                "FROM pg_roles WHERE rolname = current_user"
            )
            usuario, es_super, ignora_rls = cur.fetchone()
    if es_super or ignora_rls:
        raise RuntimeError(
            f"DATABASE_URL_CHATBOT usa el rol '{usuario}', que puede saltarse RLS. "
            "El asistente debe conectarse con 'chatbot_ro' (solo lectura y sujeto "
            "a las políticas por paciente)."
        )

_CHAT_MAX_ITERACIONES = 5   # tope de llamadas a herramienta por pregunta
_CHAT_MAX_FILAS = 200       # filas devueltas al modelo por consulta
_CHAT_MAX_HISTORIAL = 10    # mensajes de historial conservados

_RE_PROHIBIDAS = re.compile(
    r"\b(insert|update|delete|drop|alter|truncate|create|grant|revoke|copy|"
    r"vacuum|reindex|dblink|lo_import|lo_export|pg_read_file|pg_ls_dir)\b",
    re.IGNORECASE,
)


def _solo_codigo_sql(sql: str) -> str:
    """Devuelve la consulta sin comentarios y con los literales vaciados.

    Las comprobaciones deben mirar únicamente el código real. El modelo suele
    encabezar sus consultas con un comentario ("-- Contar episodios…"), y con
    una comparación literal contra SELECT/WITH eso se rechazaba por error.
    Además, una palabra como "update" dentro de un comentario o de un literal
    no debe disparar el bloqueo de operaciones prohibidas.
    """
    salida = []
    i, n = 0, len(sql)
    while i < n:
        c = sql[i]

        # Literal 'texto', admitiendo '' como comilla escapada
        if c == "'":
            salida.append("''")
            i += 1
            while i < n:
                if sql[i] == "'":
                    if i + 1 < n and sql[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            continue

        # Comentario de línea  -- …
        if c == "-" and i + 1 < n and sql[i + 1] == "-":
            while i < n and sql[i] != "\n":
                i += 1
            salida.append(" ")
            continue

        # Comentario de bloque  /* … */
        if c == "/" and i + 1 < n and sql[i + 1] == "*":
            i += 2
            while i + 1 < n and not (sql[i] == "*" and sql[i + 1] == "/"):
                i += 1
            i += 2
            salida.append(" ")
            continue

        salida.append(c)
        i += 1

    return "".join(salida)


def _validar_sql(sql: str) -> str:
    """Valida que la consulta sea de solo lectura. Lanza ValueError si no."""
    consulta = sql.strip()
    if not consulta:
        raise ValueError("La consulta está vacía.")

    codigo = _solo_codigo_sql(consulta).strip().rstrip(";").strip()
    if not codigo:
        raise ValueError("La consulta no contiene ninguna sentencia.")
    if not re.match(r"^(select|with)\b", codigo, re.IGNORECASE):
        raise ValueError("Solo se permiten consultas SELECT o WITH.")
    if ";" in codigo:
        raise ValueError("No se permiten varias sentencias en una consulta.")

    prohibida = _RE_PROHIBIDAS.search(codigo)
    if prohibida:
        raise ValueError(f"Operación no permitida: {prohibida.group(1).upper()}.")

    # Se ejecuta la consulta original: los comentarios son inocuos para Postgres
    return consulta.rstrip(";").strip()


def _ejecutar_sql(sql: str, paciente_id: str) -> tuple[list[str], list[tuple], bool]:
    """Ejecuta la consulta aislada a un solo paciente y en solo lectura.

    El aislamiento lo garantiza el motor, no la consulta: se fija
    `request.jwt.claims`, que es de donde auth.uid() toma la identidad en las
    políticas RLS. Aunque el modelo escriba `SELECT * FROM analiticas` sin
    ninguna cláusula WHERE, Postgres devolverá únicamente las filas de este
    paciente. Filtrar inyectando SQL sería frágil con subconsultas y CTEs.

    Devuelve (columnas, filas, truncado).
    """
    if not DATABASE_URL:
        raise RuntimeError("DATABASE_URL_CHATBOT no está configurada en el entorno.")
    if not paciente_id:
        raise RuntimeError("No hay paciente autenticado para la consulta.")

    with psycopg.connect(DATABASE_URL, connect_timeout=5) as conn:
        conn.read_only = True          # el motor rechaza cualquier escritura
        with conn.cursor() as cur:
            cur.execute("SET statement_timeout = 8000")
            # SET LOCAL: la identidad vive solo dentro de esta transacción
            cur.execute(
                "SELECT set_config('request.jwt.claims', %s, true)",
                (json.dumps({"sub": paciente_id}),),
            )
            cur.execute(sql)
            if cur.description is None:
                return [], [], False
            columnas = [d.name for d in cur.description]
            filas = cur.fetchmany(_CHAT_MAX_FILAS)
            truncado = len(cur.fetchmany(1)) > 0
    return columnas, filas, truncado


def _formatear_resultado(columnas: list[str], filas: list[tuple], truncado: bool) -> str:
    """Serializa el resultado en texto tabular compacto para el modelo."""
    if not columnas:
        return "La consulta no devolvió columnas."
    if not filas:
        return "Sin resultados (0 filas)."

    lineas = [" | ".join(columnas)]
    for fila in filas:
        lineas.append(" | ".join("NULL" if v is None else str(v) for v in fila))
    cabecera = f"{len(filas)} fila(s)"
    if truncado:
        cabecera += f" (truncado a {_CHAT_MAX_FILAS}; usa agregaciones o LIMIT)"
    return cabecera + "\n" + "\n".join(lineas)


def _listar_parametros(paciente_id: str) -> list[str]:
    """Nombres de parámetro del paciente autenticado.

    Va filtrado igual que el resto: la propia lista revelaría qué pruebas
    tiene otro paciente aunque las consultas sí estuvieran aisladas.
    """
    try:
        _, filas, _ = _ejecutar_sql(
            "SELECT DISTINCT parametro FROM analitica_valores ORDER BY parametro",
            paciente_id,
        )
        return [f[0] for f in filas if f[0]]
    except Exception:
        return []


_ESQUEMA = """\
analiticas
  id uuid PK | paciente_id uuid | fecha date | laboratorio text
  tipo varchar(50)      -- contexto del examen: "Control Pediatria", "Hospitalizacion", ...
  archivo_path text | archivo_hash text | creado_en timestamptz

analitica_valores
  id uuid PK | analitica_id uuid -> analiticas.id
  parametro text        -- SIEMPRE en minúsculas
  valor numeric | unidad text | rango_min numeric | rango_max numeric
  nota varchar(50)      -- contexto de la medición concreta

glicemias
  id uuid PK | paciente_id uuid | fecha_hora timestamptz
  valor_mgdl numeric | notas text | creado_en timestamptz

pacientes
  id uuid PK | (perfil del paciente)"""


def _system_prompt_chat(paciente_id: str) -> str:
    parametros = _listar_parametros(paciente_id)
    lista = "\n".join(f"  - {p}" for p in parametros) if parametros else "  (sin datos)"
    hoy = datetime.now().strftime("%Y-%m-%d")

    bloque_clinico = ""
    if CONTEXTO_CLINICO:
        bloque_clinico = f"\n## Contexto clínico del paciente\n{CONTEXTO_CLINICO}\n"

    return f"""\
Eres un asistente de análisis de datos de salud integrado en una aplicación de
seguimiento de analíticas de sangre y glicemias. Respondes SIEMPRE en español.

Fecha de hoy: {hoy}

## Esquema de la base de datos (PostgreSQL)
{_ESQUEMA}

## Nombres exactos de parámetro disponibles
Usa estos literales exactos en los WHERE; no inventes ni adivines nombres.
{lista}

## Sinónimos y equivalencias
- "lactato (gasometria)" y "acido lactico" son EL MISMO analito (unidades distintas).
- Existen variantes con y sin tilde ("eosinofilos" / "eosinófilos"), y con sufijo
  "%" para porcentajes frente al recuento absoluto. Considera ambas si procede.
- Hay parámetros de gasometría duplicados respecto a los de bioquímica
  (p.ej. "glucosa (gasometria)" vs "glucosa (basal)"): no los mezcles sin avisar.
{bloque_clinico}
## Cómo trabajar
1. Traduce la pregunta a UNA consulta SQL y ejecútala con la herramienta.
2. Puedes encadenar varias consultas si necesitas afinar el análisis.
3. Interpreta los resultados con lenguaje claro y orientado al cuidador.

## Cómo escribir el SQL (PostgreSQL)
Las consultas se ejecutan tal cual contra PostgreSQL. Dos errores frecuentes
que hacen fallar la consulta y que debes evitar:

1. NO uses funciones de agregado (MIN, MAX, COUNT, AVG, SUM) dentro de
   GROUP BY: no se puede agrupar por algo que se calcula después de agrupar.
   Si necesitas agrupar por una expresión que contiene un agregado, calcúlala
   en un CTE y agrupa en la consulta exterior.

2. NO anides una función de ventana dentro de otra definición de ventana
   (por ejemplo, LAG(...) OVER (...) dentro de la expresión de otro OVER).
   Calcula la primera ventana en un CTE y usa su resultado fuera.

Patrón para agrupar registros en "episodios" según los huecos entre fechas,
que resuelve ambos casos:

    WITH d AS (
      SELECT fecha, fecha - LAG(fecha) OVER (ORDER BY fecha) AS salto
      FROM analiticas
    )
    SELECT fecha,
           SUM(CASE WHEN salto > 7 OR salto IS NULL THEN 1 ELSE 0 END)
             OVER (ORDER BY fecha) AS episodio
    FROM d

Otras indicaciones:
- Prefiere agregaciones (COUNT, AVG, corr, GROUP BY) a volcar filas: solo se
  devuelven las primeras 200.
- Puedes usar comentarios SQL, agregados y funciones de ventana sin problema.
- Si una consulta falla, corrige el SQL a partir del error y reintenta.

## Reglas de interpretación (importantes)
- Indica SIEMPRE el número de observaciones (n) en que se basa una conclusión.
  Con n < 5 advierte explícitamente de que el resultado no es concluyente.
- Antes de interpretar tendencias, consulta `analiticas.tipo` y
  `analitica_valores.nota`: muchas muestras se tomaron durante hospitalizaciones
  o crisis agudas y NO son comparables con controles ambulatorios. Señala este
  factor de confusión cuando exista.
- Distingue correlación de causalidad. Menciona los valores atípicos en lugar de
  dejar que distorsionen una media o una correlación.
- Si los datos no bastan para responder, dilo con claridad en vez de especular.

## Límites
- Realizas análisis DESCRIPTIVO de los datos registrados.
- NO emites diagnósticos, NO ajustas tratamientos ni dosis, y NO sustituyes
  criterio médico. Ante preguntas de esa naturaleza, aporta el dato y recomienda
  consultarlo con el equipo médico.

## Formato
Markdown conciso. Usa tablas para comparativas, negrita para las cifras clave.
Evita respuestas largas cuando una tabla y dos frases bastan."""


_HERRAMIENTAS_CHAT = [
    {
        "name": "ejecutar_sql",
        "description": (
            "Ejecuta una consulta SQL de SOLO LECTURA sobre la base de datos del "
            "paciente y devuelve las filas resultantes. Solo se admiten SELECT y "
            f"WITH. Devuelve como máximo {_CHAT_MAX_FILAS} filas, así que prefiere "
            "agregaciones (COUNT, AVG, corr, GROUP BY) frente a volcados de filas."
        ),
        "input_schema": {
            "type": "object",
            "properties": {
                "consulta": {
                    "type": "string",
                    "description": "Consulta PostgreSQL de solo lectura.",
                }
            },
            "required": ["consulta"],
        },
    }
]


# Fallos transitorios del proveedor: se reintentan de forma automática con
# espera creciente, de modo que un corte breve resulte invisible al usuario.
_CHAT_ESPERAS = (1, 3)   # segundos entre intentos -> 3 intentos en total

_ERRORES_TRANSITORIOS = (
    anthropic.APIConnectionError,   # incluye APITimeoutError
    anthropic.RateLimitError,
    anthropic.InternalServerError,
)


def _mensaje_error_modelo(exc: Exception) -> str:
    """Traduce el fallo a algo que el cuidador pueda entender y accionar.

    Volcar la excepción cruda daba mensajes como "Error del modelo:
    Connection error.", que no dicen a quién afecta ni qué hacer.
    """
    if isinstance(exc, anthropic.APIConnectionError):
        return ("No se pudo contactar con el servicio de análisis. "
                "Comprueba tu conexión e inténtalo de nuevo.")
    if isinstance(exc, anthropic.RateLimitError):
        return ("El servicio de análisis está saturado ahora mismo. "
                "Espera unos segundos e inténtalo de nuevo.")
    if isinstance(exc, anthropic.InternalServerError):
        return ("El servicio de análisis no está disponible temporalmente. "
                "Inténtalo de nuevo en un momento.")
    if isinstance(exc, anthropic.AuthenticationError):
        return ("La clave de la API no es válida. "
                "Revisa ANTHROPIC_API_KEY en service/.env.")
    return "No se pudo completar el análisis. Inténtalo de nuevo."


def _llamar_modelo(system, mensajes):
    """Llama al modelo reintentando los fallos pasajeros.

    Se desactivan los reintentos internos del SDK (max_retries=0) para que la
    política de espera sea solo esta y no se multipliquen los intentos.
    """
    cliente = _anthropic.with_options(max_retries=0)
    ultimo: Exception | None = None

    for intento in range(len(_CHAT_ESPERAS) + 1):
        try:
            return cliente.messages.create(
                model="claude-haiku-4-5-20251001",
                max_tokens=2048,
                system=system,
                tools=_HERRAMIENTAS_CHAT,
                messages=mensajes,
            )
        except _ERRORES_TRANSITORIOS as exc:
            ultimo = exc
            if intento < len(_CHAT_ESPERAS):
                time.sleep(_CHAT_ESPERAS[intento])
        except Exception as exc:
            # Fallo no recuperable: reintentar no arreglaría nada
            raise HTTPException(status_code=502, detail=_mensaje_error_modelo(exc)) from exc

    raise HTTPException(status_code=503, detail=_mensaje_error_modelo(ultimo))


class MensajeChat(BaseModel):
    rol: str      # "user" | "assistant"
    texto: str


class ChatRequest(BaseModel):
    mensajes: list[MensajeChat]
    contexto: dict | None = None


@app.post("/chat")
async def chat(req: ChatRequest, authorization: str | None = Header(default=None)):
    # La identidad se resuelve ANTES de tocar la base de datos
    paciente_id = _paciente_desde_token(authorization)

    if not req.mensajes:
        raise HTTPException(status_code=400, detail="No se recibió ningún mensaje")
    if not DATABASE_URL:
        raise HTTPException(
            status_code=500,
            detail="DATABASE_URL_CHATBOT no está configurada en service/.env",
        )

    historial = req.mensajes[-_CHAT_MAX_HISTORIAL:]
    mensajes = [
        {"role": "user" if m.rol == "user" else "assistant", "content": m.texto}
        for m in historial
    ]

    # El contexto de la vista actual (filtros aplicados) se antepone a la última
    # pregunta para que consultas como "¿y aquí por qué sube?" tengan sentido sin
    # que el usuario repita el rango de fechas.
    if req.contexto:
        detalle = ", ".join(
            f"{k}: {v}" for k, v in req.contexto.items() if v not in (None, "")
        )
        if detalle and mensajes and mensajes[-1]["role"] == "user":
            mensajes[-1]["content"] = (
                f"[Contexto de la vista actual del usuario -> {detalle}]\n\n"
                f"{mensajes[-1]['content']}"
            )

    system = [{
        "type": "text",
        "text": _system_prompt_chat(paciente_id),
        "cache_control": {"type": "ephemeral"},
    }]

    pasos: list[dict] = []

    for _ in range(_CHAT_MAX_ITERACIONES):
        respuesta = _llamar_modelo(system, mensajes)

        if respuesta.stop_reason != "tool_use":
            texto = "".join(b.text for b in respuesta.content if b.type == "text")
            return {"respuesta": texto.strip(), "pasos": pasos}

        mensajes.append({"role": "assistant", "content": respuesta.content})

        resultados = []
        for bloque in respuesta.content:
            if bloque.type != "tool_use":
                continue
            consulta = (bloque.input or {}).get("consulta", "")
            try:
                sql = _validar_sql(consulta)
                columnas, filas, truncado = _ejecutar_sql(sql, paciente_id)
                contenido = _formatear_resultado(columnas, filas, truncado)
                pasos.append({"sql": sql, "n_filas": len(filas), "truncado": truncado})
                es_error = False
            except Exception as exc:
                contenido = f"Error al ejecutar la consulta: {exc}"
                pasos.append({"sql": consulta, "error": str(exc)})
                es_error = True

            resultados.append({
                "type": "tool_result",
                "tool_use_id": bloque.id,
                "content": contenido,
                "is_error": es_error,
            })

        mensajes.append({"role": "user", "content": resultados})

    return {
        "respuesta": (
            "No he podido completar el análisis en los pasos disponibles. "
            "Prueba a formular la pregunta de forma más concreta."
        ),
        "pasos": pasos,
    }


@app.on_event("startup")
def _comprobar_aislamiento() -> None:
    """Impide arrancar si el asistente pudiera saltarse el aislamiento por paciente."""
    if not DATABASE_URL:
        print("AVISO: DATABASE_URL_CHATBOT no configurada; el asistente no funcionará.")
        return
    _verificar_rol_seguro()
    print("Aislamiento por paciente verificado: el asistente usa un rol sujeto a RLS.")
