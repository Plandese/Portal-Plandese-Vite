-- Data da última inspeção (IPO) feita ao equipamento; a validade continua em ipo_validade
alter table public.equipamentos
  add column if not exists ultima_inspecao date;
