-- Alertas de revisão dos equipamentos (por km/horas e por data)
-- A data da última revisão continua a ser equipamentos.ultima_manutencao.
alter table public.equipamentos
  add column if not exists rev_intervalo_km    integer,   -- revisão a cada N km (ou horas, nas máquinas)
  add column if not exists rev_intervalo_meses integer,   -- ... ou a cada N meses, o que chegar primeiro
  add column if not exists rev_ultima_km       numeric,   -- km/horas na última revisão
  add column if not exists rev_proxima_km      numeric,   -- próxima revisão (manual; vazio = última + intervalo)
  add column if not exists rev_proxima_data    date,      -- próxima revisão (manual; vazio = última + meses)
  add column if not exists rev_aviso_km        integer,   -- avisar quando faltarem ≤ N km (vazio = 10% do intervalo)
  add column if not exists alertas_notas       text;

comment on column public.equipamentos.rev_proxima_km   is 'Próxima revisão em km/horas, escrita à mão; vazio = rev_ultima_km + rev_intervalo_km';
comment on column public.equipamentos.rev_proxima_data is 'Data da próxima revisão, escrita à mão; vazio = ultima_manutencao + rev_intervalo_meses';

-- Os km/horas do equipamento acompanham o contador dos abastecimentos (nunca descem por aqui)
create or replace function public.fn_eq_kms_do_abastecimento()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.equipamento_id is not null and new.contador_valor is not null
     and coalesce(new.aprovacao, '') <> 'rejeitado' then
    update public.equipamentos
       set kms_horas = new.contador_valor
     where id::text = new.equipamento_id::text
       and (kms_horas is null or kms_horas < new.contador_valor);
  end if;
  return new;
end;
$$;

drop trigger if exists trg_eq_kms_do_abastecimento on public.registos_combustivel;
create trigger trg_eq_kms_do_abastecimento
  after insert or update of contador_valor, aprovacao on public.registos_combustivel
  for each row execute function public.fn_eq_kms_do_abastecimento();

-- Acerto inicial com os abastecimentos já registados
update public.equipamentos e
   set kms_horas = c.maxv
  from (select equipamento_id::text as eid, max(contador_valor) as maxv
          from public.registos_combustivel
         where contador_valor is not null and coalesce(aprovacao, '') <> 'rejeitado'
           and equipamento_id is not null
         group by 1) c
 where e.id::text = c.eid
   and (e.kms_horas is null or e.kms_horas < c.maxv);
