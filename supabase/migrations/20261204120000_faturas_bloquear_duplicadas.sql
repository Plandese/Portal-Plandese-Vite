-- Impede faturas duplicadas no servidor.
-- Antes só o browser verificava (NIF + número, contra a lista em memória). Em 2026-10-21 a mesma fatura da
-- Secil entrou duas vezes porque o Claude leu o NIF de forma diferente em cada leitura (501113103 vs 500368880).
-- Regra: mesmo número (só letras e dígitos, sem maiúsculas) e, além disso, mesmo NIF, mesmo fornecedor
-- ou mesmo total na mesma data. As faturas de teste só se comparam entre si.

create or replace function public.fn_fatura_num_norm(p text)
returns text language sql immutable set search_path = public as $$
  select regexp_replace(lower(coalesce(p, '')), '[^a-z0-9]', '', 'g')
$$;

create or replace function public.fn_faturas_bloquear_duplicada()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_id bigint;
  v_num text := public.fn_fatura_num_norm(new.numero);
begin
  if v_num = '' then return new; end if;
  -- numa edição só verifica se mudou algum dos campos que identificam a fatura
  if tg_op = 'UPDATE'
     and new.numero is not distinct from old.numero
     and new.nif is not distinct from old.nif
     and new.fornecedor is not distinct from old.fornecedor
     and new.total is not distinct from old.total
     and new.data is not distinct from old.data then
    return new;
  end if;

  select f.id into v_id
    from faturas f
   where f.id <> coalesce(new.id, -1)
     and f.teste = coalesce(new.teste, false)
     and public.fn_fatura_num_norm(f.numero) = v_num
     and (
          (coalesce(f.nif, '') <> '' and f.nif = new.nif)
       or (coalesce(f.fornecedor, '') <> '' and lower(trim(f.fornecedor)) = lower(trim(new.fornecedor)))
       or (f.total = new.total and f.data = new.data)
     )
   limit 1;

  if v_id is not null then
    raise exception 'Fatura duplicada: já existe a fatura % de % (registo %)', new.numero, coalesce(new.fornecedor, 'fornecedor'), v_id
      using errcode = '23505', hint = 'fatura_duplicada';
  end if;
  return new;
end $$;

drop trigger if exists faturas_bloquear_duplicada on public.faturas;
create trigger faturas_bloquear_duplicada
  before insert or update of numero, nif, fornecedor, total, data on public.faturas
  for each row execute function public.fn_faturas_bloquear_duplicada();

create index if not exists faturas_numero_norm_idx on public.faturas (public.fn_fatura_num_norm(numero));
