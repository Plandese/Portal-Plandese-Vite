-- Rubrica das faturas: se o nome (duas primeiras palavras) não aparece no Excel, tenta só a primeira palavra
-- (ex.: «ARTECIMEL, Lda.» ↔ «ARTECIMEL - RUAS E NEVES LDA.»), ignorando palavras genéricas ou curtas.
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
  ),
  aprend1 as (
    select split_part(k, ' ', 1) as k1, tipologia, sum(v) as v
      from aprend
     where length(split_part(k, ' ', 1)) >= 5
       and split_part(k, ' ', 1) not in ('grupo','construcoes','comercio','empresa','transportes','materiais','servicos','industria','engenharia','sociedade','aluguer','instalacoes','municipio','camara')
     group by 1, 2
  ),
  melhor1 as (
    select distinct on (k1) k1, tipologia from aprend1 order by k1, v desc
  )
  select f.id::bigint, ob.id, to_char(f.data, 'YYYY-MM'),
         coalesce(m.tipologia, b.tipologia, b1.tipologia, 'outros'),
         case when m.tipologia is not null then 'manual' when coalesce(b.tipologia, b1.tipologia) is not null then 'excel' else 'nenhuma' end,
         f.fornecedor, f.numero, f.data,
         round(coalesce(f.base, f.total - coalesce(f.iva, 0), 0)::numeric, 2)
    from public.faturas f
    join ob on ob.cod = substring(f.centro_custo from '^(O\d+)')
    left join public.co_forn_rubrica m on m.forn_key = public.fn_co_forn_key(f.fornecedor)
    left join melhor b on b.k = public.fn_co_forn_key(f.fornecedor)
    left join melhor1 b1 on b1.k1 = split_part(public.fn_co_forn_key(f.fornecedor), ' ', 1)
   where public.fn_cap('prod')
     and f.teste = false
     and f.status in ('aprovada', 'validada', 'paga')
     and f.data is not null
     and ob.cod <> 'O099'
$$;
revoke all on function public.co_custos_faturas() from public, anon;
grant execute on function public.co_custos_faturas() to authenticated;
