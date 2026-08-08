-- Perfil del paciente, ligado a la auth de Supabase
create table pacientes (
  id uuid primary key references auth.users(id) on delete cascade,
  nombre text not null,
  email text,
  creado_en timestamptz default now()
);

-- Una analítica = un PDF subido
create table analiticas (
  id uuid primary key default gen_random_uuid(),
  paciente_id uuid not null references pacientes(id) on delete cascade,
  fecha date not null,
  laboratorio text,
  archivo_path text,
  creado_en timestamptz default now()
);

-- Valores individuales de cada analítica (clave-valor flexible)
create table analitica_valores (
  id uuid primary key default gen_random_uuid(),
  analitica_id uuid not null references analiticas(id) on delete cascade,
  parametro text not null,
  valor numeric not null,
  unidad text,
  rango_min numeric,
  rango_max numeric
);

-- Lecturas de glicemia
create table glicemias (
  id uuid primary key default gen_random_uuid(),
  paciente_id uuid not null references pacientes(id) on delete cascade,
  fecha_hora timestamptz not null,
  valor_mgdl numeric not null,
  notas text,
  creado_en timestamptz default now()
);

-- Índice único para deduplicación de glicemias
create unique index glicemias_dedup_idx
  on glicemias (paciente_id, fecha_hora, valor_mgdl);

-- RLS
alter table pacientes         enable row level security;
alter table analiticas        enable row level security;
alter table analitica_valores enable row level security;
alter table glicemias         enable row level security;

create policy "paciente_propio" on pacientes
  for all using (id = auth.uid()) with check (id = auth.uid());

create policy "analiticas_propias" on analiticas
  for all using (paciente_id = auth.uid()) with check (paciente_id = auth.uid());

create policy "glicemias_propias" on glicemias
  for all using (paciente_id = auth.uid()) with check (paciente_id = auth.uid());

create policy "valores_propios" on analitica_valores
  for all using (
    exists (select 1 from analiticas a
            where a.id = analitica_id and a.paciente_id = auth.uid())
  ) with check (
    exists (select 1 from analiticas a
            where a.id = analitica_id and a.paciente_id = auth.uid())
  );

-- Trigger: crear fila en pacientes al registrarse un usuario
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  insert into public.pacientes (id, nombre, email)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'nombre', split_part(new.email, '@', 1)),
    new.email
  );
  return new;
end;
$$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute procedure public.handle_new_user();
