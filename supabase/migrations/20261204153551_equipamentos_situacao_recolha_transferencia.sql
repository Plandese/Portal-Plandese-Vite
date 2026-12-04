-- Equipamentos: situação (em obra / em pausa / arquivo), recolha tira da obra, transferência reparte o aluguer por obra.
--  · Aluguer recolhido pelo fornecedor → sai da obra e passa para «Arquivo».
--  · Equipamento sem obra (retirado) → «Em pausa».
--  · Aluguer com período aberto que muda de obra (transferência, QR, encarregado) → fecha o período
--    na obra antiga (fim_tipo = 'transferencia') e abre um novo na obra nova.

alter table public.equipamentos
  add column if not exists situacao text not null default 'em_obra'
  check (situacao in ('em_obra','pausa','arquivo'));

alter table public.eq_alugueres
  add column if not exists obra_id text references public.obras(id) on delete set null,
  add column if not exists fim_tipo text check (fim_tipo in ('recolha','transferencia'));

update public.eq_alugueres set obra_id = public.fn_eq_obra_por_local(obra_nome) where obra_id is null and obra_nome is not null;

-- ── Dados existentes: alugueres cujo último período já está fechado (recolhidos) mas que ainda aparecem em obra ──
with arq as (
  select e.id, e.obra_id, e.ultimo_local, a.recolhido_em
  from public.equipamentos e
  join lateral (select x.recolhido_em from public.eq_alugueres x where x.equip_id = e.id
                order by (x.recolhido_em is null) desc, x.entrega_em desc, x.id desc limit 1) a on true
  where e.propriedade = 'aluguer' and a.recolhido_em is not null
), mov as (
  insert into public.eq_movimentos (equip_id, obra_id, obra_nome, obs, encarregado, criado_em)
  select id, null, 'Arquivo', left('Recolhido pelo fornecedor em ' || to_char(recolhido_em,'DD/MM/YYYY') || coalesce(' (estava em «' || ultimo_local || '»)','') || ' — passou para Arquivo', 500), 'Portal', now()
  from arq where obra_id is not null or ultimo_local is not null
  returning equip_id
)
update public.equipamentos e
   set situacao = 'arquivo', obra_id = null, ultimo_local = null, ultimo_lat = null, ultimo_lng = null
  from arq where e.id = arq.id;

-- Equipamentos sem obra nem local → «Em pausa»
update public.equipamentos set situacao = 'pausa'
 where situacao = 'em_obra' and obra_id is null and ultimo_local is null;

-- ── Situação acompanha a obra (corre depois de eq_obra_auto, que calcula o obra_id) ──
create or replace function public.trg_eq_situacao() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and new.situacao is distinct from old.situacao then
    return new;                                    -- situação escolhida explicitamente
  end if;
  if new.obra_id is not null and (tg_op = 'INSERT' or new.obra_id is distinct from old.obra_id) then
    new.situacao := 'em_obra';                     -- entrou numa obra
  elsif new.obra_id is null and new.ultimo_local is null and new.situacao = 'em_obra' then
    new.situacao := 'pausa';                       -- ficou sem obra nem local
  end if;
  return new;
end $$;

drop trigger if exists eq_situacao_auto on public.equipamentos;
create trigger eq_situacao_auto before insert or update on public.equipamentos
for each row execute function public.trg_eq_situacao();

-- ── Aluguer: mudar de obra reparte o período; passar a Arquivo fecha-o como recolha ──
create or replace function public.trg_eq_aluguer_obra() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_aberto public.eq_alugueres; v_nome text;
begin
  if new.propriedade is distinct from 'aluguer' then return null; end if;

  select * into v_aberto from public.eq_alugueres
   where equip_id = new.id and recolhido_em is null
   order by entrega_em desc, id desc limit 1;

  -- passou para Arquivo com período aberto: foi devolvido ao fornecedor
  if new.situacao = 'arquivo' and old.situacao is distinct from 'arquivo' then
    if v_aberto.id is not null then
      update public.eq_alugueres set recolhido_em = current_date, fim_tipo = 'recolha' where id = v_aberto.id;
    end if;
    return null;
  end if;

  if new.obra_id is null or new.obra_id is not distinct from old.obra_id then return null; end if;
  select nome into v_nome from public.obras where id = new.obra_id;
  v_nome := coalesce(v_nome, new.ultimo_local);

  if v_aberto.id is null then
    -- entregue (de novo) numa obra
    insert into public.eq_alugueres (equip_id, obra_id, obra_nome, entrega_em) values (new.id, new.obra_id, v_nome, current_date);
  elsif v_aberto.obra_id is distinct from new.obra_id then
    if v_aberto.entrega_em >= current_date then
      -- entregue hoje: só corrige a obra
      update public.eq_alugueres set obra_id = new.obra_id, obra_nome = v_nome where id = v_aberto.id;
    else
      update public.eq_alugueres set recolhido_em = current_date, fim_tipo = 'transferencia' where id = v_aberto.id;
      insert into public.eq_alugueres (equip_id, obra_id, obra_nome, entrega_em, pedido_recolha_em)
      values (new.id, new.obra_id, v_nome, current_date, v_aberto.pedido_recolha_em);
    end if;
  end if;
  return null;
end $$;

drop trigger if exists eq_aluguer_obra on public.equipamentos;
create trigger eq_aluguer_obra after update on public.equipamentos
for each row execute function public.trg_eq_aluguer_obra();

-- ── Recolha registada (botão do detalhe ou separador Recolha EQ) → equipamento sai da obra para Arquivo ──
create or replace function public.trg_eq_aluguer_recolhido() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_local text;
begin
  if new.recolhido_em is null or old.recolhido_em is not null or coalesce(new.fim_tipo,'recolha') <> 'recolha' then return null; end if;
  if new.fim_tipo is null then
    update public.eq_alugueres set fim_tipo = 'recolha' where id = new.id;
  end if;
  select coalesce(ultimo_local, obra_id) into v_local from public.equipamentos where id = new.equip_id and situacao <> 'arquivo';
  if not found then return null; end if;
  update public.equipamentos
     set situacao = 'arquivo', obra_id = null, ultimo_local = null, ultimo_lat = null, ultimo_lng = null, ultimo_registo = now()
   where id = new.equip_id;
  insert into public.eq_movimentos (equip_id, obra_id, obra_nome, obs, encarregado, criado_em)
  values (new.equip_id, null, 'Arquivo',
          left('Recolhido pelo fornecedor' || coalesce(' (estava em «' || v_local || '»)','') || ' — passou para Arquivo', 500), 'Portal', now());
  return null;
end $$;

drop trigger if exists eq_aluguer_recolhido on public.eq_alugueres;
create trigger eq_aluguer_recolhido after update of recolhido_em on public.eq_alugueres
for each row execute function public.trg_eq_aluguer_recolhido();
