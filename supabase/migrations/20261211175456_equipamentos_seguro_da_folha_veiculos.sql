-- Validade do seguro das viaturas segundo a folha «Veículos» (dezembro de 2026).
-- A importação do Trello tinha guardado ~20 dias antes da validade (data do aviso).
-- Só avança datas: quando o portal já tem uma validade mais recente (seguro renovado), fica a do portal.
with f(matricula, seguro) as (values
  ('86-ZJ-20', date '2027-07-19'), ('64-OE-66', date '2027-05-01'), ('90-TV-16', date '2027-04-28'),
  ('AE-61-GV', date '2027-03-03'), ('BP-15-SU', date '2027-01-24'), ('BP-16-SU', date '2026-02-21'),
  ('17-UC-52', date '2027-07-14'), ('AF-12-OH', date '2027-03-28'), ('AF-00-OI', date '2027-07-04'),
  ('AG-35-CX', date '2027-05-10'), ('47-ON-06', date '2026-11-14'), ('73-77-ZT', date '2027-05-11'),
  ('33-HN-84', date '2026-12-09'), ('BJ-49-MB', date '2027-06-02'), ('69-UX-75', date '2027-07-14'),
  ('34-XT-67', date '2027-02-16'), ('44-VD-08', date '2027-06-25'), ('31-XZ-29', date '2026-07-25'),
  ('BG-54-VJ', date '2027-05-16'), ('07-ZD-75', date '2027-09-27'), ('AJ-62-DP', date '2026-10-08'),
  ('19-TN-42', date '2027-09-23'), ('01-TR-23', date '2027-07-03'), ('CH-71-DR', date '2027-06-06'),
  ('BQ-15-FX', date '2027-02-17')
)
update public.equipamentos e
   set seguro_validade = f.seguro, atualizado_em = now()
  from f
 where e.matricula = f.matricula
   and (e.seguro_validade is null or e.seguro_validade < f.seguro);
