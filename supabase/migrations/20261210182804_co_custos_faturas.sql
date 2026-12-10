-- Controlo de Obras: custos das faturas aprovadas pelos diretores de obra
-- Regra (mês de corte por obra): até co_obra.custos_excel_ate contam só os custos do Excel (CentralGest);
-- a partir do mês seguinte contam as faturas aprovadas (mês = data da fatura, valor sem IVA).
-- A rubrica de cada fatura aprende-se com o histórico do Excel (co_custo_det) pelo fornecedor,
-- podendo ser corrigida à mão (co_forn_rubrica), o que fica memorizado.

-- ── Mês de corte por obra (último mês com custos do Excel) ──
alter table public.co_obra
  add column if not exists custos_excel_ate text check (custos_excel_ate is null or custos_excel_ate ~ '^[0-9]{4}-[0-9]{2}$');

insert into public.co_obra (obra_id, custos_excel_ate)
select obra_id, max(mes)
  from public.co_mensal
 where coalesce(mo,0)+coalesce(eq,0)+coalesce(mat,0)+coalesce(geral,0)+coalesce(sub,0)+coalesce(outros,0) <> 0
 group by obra_id
on conflict (obra_id) do update set custos_excel_ate = excluded.custos_excel_ate;

-- ── Chave do fornecedor (para cruzar o nome da fatura com o nome no Excel) ──
-- minúsculas, sem acentos, sem "123 - ", sem Lda/SA/Unipessoal…, primeiras duas palavras
create or replace function public.fn_co_forn_key(t text) returns text
language sql immutable as $$
  select array_to_string((regexp_split_to_array(trim(regexp_replace(
           regexp_replace(
             regexp_replace(
               regexp_replace(translate(lower(coalesce(t,'')),
                 'áàâãäéèêëíìîïóòôõöúùûüç','aaaaaeeeeiiiiooooouuuuc'),
               '^\s*\d+\s*-\s*', ''),
             '[^a-z0-9]+', ' ', 'g'),
           '\m(lda|ld|sa|unipessoal|unip|limitada|sociedade)\M|\ms a\M', ' ', 'g'),
         '\s+', ' ', 'g')), ' '))[1:2], ' ')
$$;

-- ── Rubrica escolhida à mão para um fornecedor ──
create table if not exists public.co_forn_rubrica (
  forn_key   text primary key,
  tipologia  text not null check (tipologia in ('mo','eq','mat','geral','sub','outros')),
  fornecedor text not null default '',
  atualizado timestamptz not null default now(),
  atualizado_por text
);
alter table public.co_forn_rubrica enable row level security;
drop policy if exists ler on public.co_forn_rubrica;
drop policy if exists inserir on public.co_forn_rubrica;
drop policy if exists alterar on public.co_forn_rubrica;
drop policy if exists apagar on public.co_forn_rubrica;
create policy ler     on public.co_forn_rubrica for select to authenticated using (fn_cap('prod'));
create policy inserir on public.co_forn_rubrica for insert to authenticated with check (fn_cap('prod'));
create policy alterar on public.co_forn_rubrica for update to authenticated using (fn_cap('prod')) with check (fn_cap('prod'));
create policy apagar  on public.co_forn_rubrica for delete to authenticated using (fn_cap('prod'));
grant select, insert, update, delete on public.co_forn_rubrica to authenticated;

-- ── Custos das faturas aprovadas, por obra/mês/rubrica ──
-- security definer: quem vê o Controlo de Obras não precisa de acesso às Faturas; só recebe estes campos.
create or replace function public.co_custos_faturas()
returns table (fatura_id bigint, obra_id text, mes text, tipologia text, rubrica_origem text,
               fornecedor text, numero text, data date, valor numeric)
language sql stable security definer set search_path = public as $$
  with ob as (
    select id, substring(nome from '^(O\d+)') as cod from public.obras
  ),
  aprend as (
    select public.fn_co_forn_key(d.fornecedor) as k, d.tipologia, sum(d.valor) as v
      from public.co_custo_det d
     group by 1, 2
  ),
  melhor as (
    select distinct on (k) k, tipologia from aprend where k <> '' order by k, v desc
  )
  select f.id::bigint, ob.id, to_char(f.data, 'YYYY-MM'),
         coalesce(m.tipologia, b.tipologia, 'outros'),
         case when m.tipologia is not null then 'manual' when b.tipologia is not null then 'excel' else 'nenhuma' end,
         f.fornecedor, f.numero, f.data,
         round(coalesce(f.base, f.total - coalesce(f.iva, 0), 0)::numeric, 2)
    from public.faturas f
    join ob on ob.cod = substring(f.centro_custo from '^(O\d+)')
    left join public.co_forn_rubrica m on m.forn_key = public.fn_co_forn_key(f.fornecedor)
    left join melhor b on b.k = public.fn_co_forn_key(f.fornecedor)
   where public.fn_cap('prod')
     and f.teste = false
     and f.status in ('aprovada', 'validada', 'paga')
     and f.data is not null
     and ob.cod <> 'O099'
$$;
revoke all on function public.co_custos_faturas() from public, anon;
grant execute on function public.co_custos_faturas() to authenticated;

-- ── Corrigir a rubrica de um fornecedor (fica memorizada para as faturas seguintes) ──
-- security invoker: as policies de co_forn_rubrica (fn_cap('prod')) aplicam-se
create or replace function public.co_definir_rubrica(p_fornecedor text, p_tipologia text)
returns void language sql security invoker set search_path = public as $$
  insert into public.co_forn_rubrica (forn_key, tipologia, fornecedor, atualizado, atualizado_por)
  values (public.fn_co_forn_key(p_fornecedor), p_tipologia, coalesce(p_fornecedor,''), now(), auth.jwt() ->> 'email')
  on conflict (forn_key) do update
    set tipologia = excluded.tipologia, fornecedor = excluded.fornecedor,
        atualizado = now(), atualizado_por = excluded.atualizado_por
$$;
revoke all on function public.co_definir_rubrica(text, text) from public, anon;
grant execute on function public.co_definir_rubrica(text, text) to authenticated;
