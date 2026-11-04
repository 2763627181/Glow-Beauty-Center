-- Glow Beauty Center — NÓMINA: retenciones de ley (Seguro Familiar de Salud 3.04 % y AFP 2.87 %) y total a pagar.
-- A cada trabajadora se le descuenta el SFS y el AFP de su salario (sueldo base + comisión) y el neto a pagar ya sale con esos descuentos.
--
--  • employees.tss_withholding     : si a esta especialista se le descuentan el SFS y el AFP (por defecto sí).
--  • payroll_runs.sfs_pct / afp_pct: porcentajes con que se calculó esa nómina (0 = sin retenciones, como las nóminas anteriores).
--  • payroll_lines.withhold_tss    : si en ese volante se retuvo.
--  • payroll_lines.sfs / afp       : lo retenido en ese volante (se congela al pagar la nómina, como todo lo demás).
--  • payroll_lines.net             : ahora también resta SFS y AFP.
-- Lo que ya existe no cambia: las nóminas hechas antes quedan sin retenciones (0) y con el mismo neto. Se puede volver a ejecutar.

alter table public.employees add column if not exists tss_withholding boolean not null default true;

alter table public.payroll_runs add column if not exists sfs_pct numeric(5,2) not null default 0 check (sfs_pct between 0 and 100);
alter table public.payroll_runs add column if not exists afp_pct numeric(5,2) not null default 0 check (afp_pct between 0 and 100);

alter table public.payroll_lines add column if not exists withhold_tss boolean not null default false;
alter table public.payroll_lines add column if not exists sfs numeric(12,2) not null default 0 check (sfs >= 0);
alter table public.payroll_lines add column if not exists afp numeric(12,2) not null default 0 check (afp >= 0);

-- El neto es una columna calculada: se vuelve a crear con la nueva fórmula (solo si todavía no resta SFS y AFP).
do $$
begin
  if not exists (
    select 1 from pg_attrdef d join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
     where a.attrelid = 'public.payroll_lines'::regclass and a.attname = 'net' and pg_get_expr(d.adbin, d.adrelid) like '%sfs%'
  ) then
    alter table public.payroll_lines drop column net;
    alter table public.payroll_lines add column net numeric(12,2) generated always as (base_salary + commission + tips + bonus - deductions - sfs - afp) stored;
  end if;
end $$;
