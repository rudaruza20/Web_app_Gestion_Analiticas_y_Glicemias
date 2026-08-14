-- Rol de solo lectura para el asistente analítico.
--
-- Hasta ahora el asistente se conectaba como `postgres`, que es superusuario
-- y por tanto IGNORA las políticas RLS: podía leer los datos de todos los
-- pacientes. Este rol no es propietario de las tablas y no tiene BYPASSRLS,
-- así que las políticas existentes (paciente_id = auth.uid()) sí se le
-- aplican. El backend fija la identidad con
-- `SET LOCAL request.jwt.claims`, que es de donde auth.uid() la lee.
--
-- La contraseña NO se define aquí: este archivo se versiona en un
-- repositorio público. Se asigna aparte con ALTER ROLE ... PASSWORD y se
-- guarda solo en service/.env.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'chatbot_ro') THEN
    CREATE ROLE chatbot_ro
      LOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION
      NOBYPASSRLS;
  END IF;
END
$$;

GRANT CONNECT ON DATABASE postgres TO chatbot_ro;
GRANT USAGE ON SCHEMA public TO chatbot_ro;

-- Solo lectura, y solo sobre las tablas que el asistente necesita consultar
GRANT SELECT ON
  public.analiticas,
  public.analitica_valores,
  public.glicemias,
  public.pacientes
TO chatbot_ro;

-- auth.uid() es la función que evalúan las políticas RLS
GRANT USAGE ON SCHEMA auth TO chatbot_ro;
GRANT EXECUTE ON FUNCTION auth.uid() TO chatbot_ro;

-- Sin permisos por defecto sobre objetos futuros: cualquier tabla nueva
-- queda fuera del alcance del asistente salvo que se conceda expresamente.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM chatbot_ro;
