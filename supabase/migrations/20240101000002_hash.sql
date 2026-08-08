-- Añade hash SHA-256 del PDF a la tabla analiticas para deduplicación
ALTER TABLE analiticas ADD COLUMN IF NOT EXISTS archivo_hash text;

-- Índice único por paciente + hash: el mismo PDF no puede subirse dos veces
CREATE UNIQUE INDEX IF NOT EXISTS analiticas_hash_idx
  ON analiticas (paciente_id, archivo_hash)
  WHERE archivo_hash IS NOT NULL;
