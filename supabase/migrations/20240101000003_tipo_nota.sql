-- Tipo de pedido médico en la analítica (ej. "Control mensual", "Urgencias")
ALTER TABLE analiticas ADD COLUMN IF NOT EXISTS tipo varchar(30);

-- Nota por valor, se pre-rellena con el tipo de la analítica padre
ALTER TABLE analitica_valores ADD COLUMN IF NOT EXISTS nota varchar(30);
