-- Bucket privado para PDFs
insert into storage.buckets (id, name, public)
values ('pdfs', 'pdfs', false);

-- El paciente puede leer/escribir solo en su propia carpeta
create policy "paciente_upload_pdf" on storage.objects
  for insert with check (
    bucket_id = 'pdfs'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  );

create policy "paciente_read_pdf" on storage.objects
  for select using (
    bucket_id = 'pdfs'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  );

create policy "paciente_delete_pdf" on storage.objects
  for delete using (
    bucket_id = 'pdfs'
    and auth.uid()::text = (string_to_array(name, '/'))[1]
  );
