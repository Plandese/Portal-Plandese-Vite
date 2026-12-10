-- Data da última manutenção escrita à mão na ficha do equipamento
-- (o portal mostra a mais recente entre esta e os registos de manutenção resolvidos)
alter table public.equipamentos
  add column if not exists ultima_manutencao date;
