-- Amplía tipo/nota de 50 a 100 caracteres.
-- Ampliar un varchar no puede truncar datos existentes, por lo que la
-- conversión es segura y no requiere migración de datos.
ALTER TABLE analiticas ALTER COLUMN tipo TYPE varchar(100);
ALTER TABLE analitica_valores ALTER COLUMN nota TYPE varchar(100);
