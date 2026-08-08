-- Los campos tipo/nota se cambiaron manualmente a text (sin límite).
-- Se acota de nuevo a 50 caracteres: verificado que ningún valor existente
-- supera esa longitud (máximo actual: 30 caracteres en ambos campos), por lo
-- que la conversión no trunca ni pierde datos.
ALTER TABLE analiticas ALTER COLUMN tipo TYPE varchar(50);
ALTER TABLE analitica_valores ALTER COLUMN nota TYPE varchar(50);
