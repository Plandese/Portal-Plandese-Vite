-- Importação dos dados de revisão da folha «Veículos» (dezembro de 2026) para os Alertas dos equipamentos.
-- Só mexe na revisão, nos km e na última inspeção; seguro e IPO ficam como estão no portal.
with f(matricula, verif_km, rev_data, rev_km, prox_data, prox_km, insp_feita, int_km, int_meses, notas) as (values
  ('86-ZJ-20', 247904, '2026-07-28'::date, 244850, '2027-03-19'::date, 264850, '2025-08-14'::date, 20000, 12, 'Aos 20.000 km ou anualmente'),
  ('64-OE-66', 254970, '2026-06-01'::date, 254970, '2027-06-01'::date, 269970, '2024-11-16'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('90-TV-16', 311186, '2025-07-01'::date, 298153, '2028-05-25'::date, 328153, '2025-10-23'::date, 30000, 24, 'Aos 30.000 km ou 2 anos'),
  ('AE-61-GV', 173110, '2026-08-10'::date, 165840, '2028-08-10'::date, 180840, '2025-11-03'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('BP-15-SU', 24381, '2026-01-09'::date, 9267, '2027-01-09'::date, 29267, '2025-12-19'::date, 20000, 12, '20.000 km ou anualmente'),
  ('BP-16-SU', 32041, '2026-02-04'::date, 15364, '2027-02-02'::date, 35364, '2025-12-19'::date, 20000, 12, '20.000 km ou anualmente'),
  ('17-UC-52', 233143, '2025-07-15'::date, 216287, '2027-04-01'::date, 236287, '2023-12-13'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('AF-12-OH', 215639, '2026-02-12'::date, 213451, '2027-06-16'::date, 228451, '2026-02-04'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('AF-00-OI', 131704, '2026-02-26'::date, 124000, '2027-02-26'::date, 140000, '2026-02-26'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('AG-35-CX', 161730, '2026-02-10'::date, 140000, '2027-02-10'::date, 170000, '2026-03-12'::date, 30000, 12, 'Aos 30.000 km ou 1 ano'),
  ('47-ON-06', 146076, '2025-08-21'::date, 146796, '2027-09-21'::date, 176796, '2024-03-09'::date, 30000, 24, 'Óleo LL - aos 30.000 km ou 2 anos'),
  ('73-77-ZT', 216394, '2025-09-18'::date, 201555, '2027-04-23'::date, 216555, '2025-03-17'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('33-HN-84', 337312, '2025-04-15'::date, 337312, '2028-10-27'::date, 367312, '2026-04-15'::date, 30000, 24, 'Óleo LL - aos 30.000 km ou 2 anos'),
  ('BJ-49-MB', 69040, '2026-11-09'::date, 69040, '2028-11-09'::date, 109040, '2025-05-09'::date, 40000, 24, 'Aos 40.000 km ou 2 anos'),
  ('69-UX-75', 265514, '2026-07-24'::date, 253857, '2027-07-24'::date, 268857, '2026-07-24'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('34-XT-67', 190873, '2026-08-05'::date, 188320, '2028-08-05'::date, 218320, '2025-06-24'::date, 30000, 24, 'Aos 30.000 km ou 2 anos'),
  ('44-VD-08', 244380, '2026-07-29'::date, 236972, '2028-07-29'::date, 266972, '2026-07-20'::date, 30000, 24, 'Aos 30.000 km ou 2 anos'),
  ('31-XZ-29', 302932, '2026-06-20'::date, 301701, '2027-10-13'::date, 316701, '2026-07-30'::date, 15000, 12, 'Aos 15.000 km ou anualmente'),
  ('BG-54-VJ', 341947, '2026-08-26'::date, 340307, '2027-08-26'::date, 370307, '2026-08-26'::date, 30000, 24, 'Aos 30.000 km ou 2 anos'),
  ('07-ZD-75', 159343, '2026-07-27'::date, 152784, '2027-07-27'::date, 172784, '2026-08-20'::date, 20000, 12, 'Aos 20.000 km ou anualmente'),
  ('AJ-62-DP', 194787, '2026-09-18'::date, 189382, '2027-09-18'::date, 219382, null::date, 30000, 24, 'Aos 30.000 km ou 2 anos'),
  ('19-TN-42', 135636, '2025-07-30'::date, 127884, '2027-07-16'::date, 147884, '2026-09-05'::date, 20000, 12, 'Aos 20.000 km ou anualmente'),
  ('01-TR-23', 233093, '2025-10-22'::date, 217605, '2027-07-22'::date, 257605, '2026-09-18'::date, 40000, 24, 'Aos 40.000 km ou 2 anos'),
  ('CH-71-DR', 9559, '2026-06-12'::date, 0, '2028-06-12'::date, 40000, null::date, 40000, 24, 'Aos 40.000 km ou 2 anos')
)
update public.equipamentos e set
  kms_horas           = case when e.matricula = '31-XZ-29' then f.verif_km          -- contador errado (3 032 241) num abastecimento
                             else greatest(coalesce(e.kms_horas, 0), f.verif_km) end,
  ultima_manutencao   = greatest(e.ultima_manutencao, f.rev_data),
  rev_ultima_km       = f.rev_km,
  rev_proxima_km      = f.prox_km,
  rev_proxima_data    = f.prox_data,
  rev_intervalo_km    = f.int_km,
  rev_intervalo_meses = f.int_meses,
  ultima_inspecao     = case when f.insp_feita <= current_date then greatest(e.ultima_inspecao, f.insp_feita) else e.ultima_inspecao end,
  alertas_notas       = coalesce(e.alertas_notas, f.notas),
  atualizado_em       = now()
from f
where e.matricula = f.matricula;

-- Lexus sem dados de revisão na folha: só os km
update public.equipamentos set kms_horas = 50593, atualizado_em = now()
 where matricula = 'BQ-15-FX' and (kms_horas is null or kms_horas < 50593);
