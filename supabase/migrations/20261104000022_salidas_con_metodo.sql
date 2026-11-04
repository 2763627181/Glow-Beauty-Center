-- Glow Beauty Center — SALIDAS DE DINERO con método de pago y gastos del negocio (préstamo, luz, agua, alquiler…).
-- Hasta ahora la caja solo anotaba salidas de EFECTIVO de la gaveta. Ahora una salida puede pagarse con efectivo o con transferencia
-- (o cualquier método de pago activo) y hay categorías para los gastos del negocio.
--
--  • cash_movements.method : cómo se pagó (clave de payment_methods; «efectivo» por defecto). Solo las salidas en EFECTIVO bajan el
--    efectivo que debe haber en la caja y piden efectivo suficiente; las demás (transferencia…) quedan anotadas en el turno y en su
--    reporte, pero no tocan la gaveta. Una ENTRADA sigue siendo solo de efectivo.
--  • Categorías nuevas de salida: prestamo, luz, agua, alquiler, internet, impuestos (los gastos del negocio no piden detalle).
--  • _cash_totals: «salidas» = salidas en efectivo (como siempre); «salidas_otros» = salidas pagadas con otro método.
--  • Compatible hacia atrás: lo que ya está registrado queda como efectivo y el código anterior sigue funcionando (el parámetro nuevo
--    de add_cash_movement es opcional). Se puede volver a ejecutar sin romper nada.

-- ───────────── 1. Cómo se pagó cada movimiento ─────────────
alter table public.cash_movements add column if not exists method text not null default 'efectivo' references public.payment_methods(key);

-- ───────────── 2. Categorías ─────────────
-- La lista en línea de la columna (cash_movements_category_check) y la que relaciona categoría y tipo (cash_movements_category_ck) se amplían.
alter table public.cash_movements drop constraint if exists cash_movements_category_check;
alter table public.cash_movements drop constraint if exists cash_movements_category_ck;
alter table public.cash_movements add constraint cash_movements_category_ck check (
  (kind = 'entrada' and category in ('aporte', 'otro')) or
  (kind = 'salida' and category in ('pago_especialista', 'propina', 'compra', 'gasto', 'retiro', 'otro',
                                    'prestamo', 'luz', 'agua', 'alquiler', 'internet', 'impuestos')));

-- ───────────── 3. Totales del turno ─────────────
-- efectivo esperado = fondo inicial + efectivo cobrado − efectivo reembolsado + entradas − salidas EN EFECTIVO
create or replace function public._cash_totals(p_session uuid, p_end timestamptz default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s public.cash_sessions; v_end timestamptz; v_in numeric; v_ref numeric; v_ent numeric; v_sal numeric; v_sal_otros numeric;
begin
  select * into s from public.cash_sessions where id = p_session;
  if not found then raise exception 'cash_session_not_found'; end if;
  v_end := coalesce(p_end, s.closed_at);
  select coalesce(sum(p.amount) filter (where p.paid_at >= s.opened_at and (v_end is null or p.paid_at < v_end)), 0),
         coalesce(sum(p.amount) filter (where p.status = 'reembolsado' and p.refunded_at >= s.opened_at and (v_end is null or p.refunded_at < v_end)), 0)
    into v_in, v_ref
    from public.payments p join public.payment_methods m on m.key = p.method
   where m.is_cash and (p.paid_at >= s.opened_at or p.refunded_at >= s.opened_at);
  select coalesce(sum(mv.amount) filter (where mv.kind = 'entrada'), 0),
         coalesce(sum(mv.amount) filter (where mv.kind = 'salida' and pm.is_cash), 0),
         coalesce(sum(mv.amount) filter (where mv.kind = 'salida' and not pm.is_cash), 0)
    into v_ent, v_sal, v_sal_otros
    from public.cash_movements mv join public.payment_methods pm on pm.key = mv.method
   where mv.session_id = s.id and mv.voided_at is null;
  return jsonb_build_object('opening', s.opening_amount, 'cash_in', v_in, 'cash_refunds', v_ref, 'entradas', v_ent, 'salidas', v_sal,
                            'salidas_otros', v_sal_otros, 'expected', s.opening_amount + v_in - v_ref + v_ent - v_sal);
end $$;

-- ───────────── 4. Reporte del turno: cada movimiento dice cómo se pagó ─────────────
create or replace function public._cash_report(p_session uuid, p_end timestamptz default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare s public.cash_sessions; v_end timestamptz; v_methods jsonb; v_pays jsonb; v_moves jsonb; v_prod jsonb; v_sales jsonb;
begin
  select * into s from public.cash_sessions where id = p_session;
  if not found then raise exception 'cash_session_not_found'; end if;
  v_end := coalesce(p_end, s.closed_at);

  -- cobrado por método (bruto) y reembolsado en el turno
  select coalesce(jsonb_agg(jsonb_build_object('method', x.key, 'label', x.label, 'is_cash', x.is_cash, 'count', x.cnt, 'total', x.total, 'refunded', x.refunded)
                            order by x.is_cash desc, x.display_order, x.label), '[]'::jsonb)
    into v_methods
    from (
      select m.key, m.label, m.is_cash, m.display_order,
             count(*) filter (where p.paid_at >= s.opened_at and (v_end is null or p.paid_at < v_end)) as cnt,
             coalesce(sum(p.amount) filter (where p.paid_at >= s.opened_at and (v_end is null or p.paid_at < v_end)), 0) as total,
             coalesce(sum(p.amount) filter (where p.status = 'reembolsado' and p.refunded_at >= s.opened_at and (v_end is null or p.refunded_at < v_end)), 0) as refunded
        from public.payments p join public.payment_methods m on m.key = p.method
       where p.paid_at >= s.opened_at or p.refunded_at >= s.opened_at
       group by m.key, m.label, m.is_cash, m.display_order
    ) x
   where x.cnt > 0 or x.refunded > 0;

  -- cada cobro del turno (y los reembolsos hechos en el turno de cobros anteriores)
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'paid_at', p.paid_at, 'refunded_at', p.refunded_at, 'status', p.status, 'method', p.method, 'label', m.label, 'is_cash', m.is_cash,
           'amount', p.amount, 'tendered', p.tendered, 'reference', p.reference, 'sale_id', p.sale_id, 'sale_number', sa.sale_number,
           'appointment_id', coalesce(p.appointment_id, sa.appointment_id),
           'client', coalesce(nullif(trim(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '')), ''), sa.customer_name), 'by', pr.full_name,
           'paid_in_turn', (p.paid_at >= s.opened_at and (v_end is null or p.paid_at < v_end)),
           'refunded_in_turn', (p.status = 'reembolsado' and p.refunded_at >= s.opened_at and (v_end is null or p.refunded_at < v_end))
         ) order by p.paid_at), '[]'::jsonb)
    into v_pays
    from public.payments p
    join public.payment_methods m on m.key = p.method
    left join public.sales sa on sa.id = p.sale_id
    left join public.appointments ap on ap.id = coalesce(p.appointment_id, sa.appointment_id)
    left join public.clients c on c.id = coalesce(sa.client_id, ap.client_id)
    left join public.profiles pr on pr.id = p.created_by
   where (p.paid_at >= s.opened_at and (v_end is null or p.paid_at < v_end))
      or (p.status = 'reembolsado' and p.refunded_at >= s.opened_at and (v_end is null or p.refunded_at < v_end));

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', mv.id, 'at', mv.created_at, 'kind', mv.kind, 'category', mv.category, 'amount', mv.amount, 'description', mv.description,
           'method', mv.method, 'method_label', pm.label, 'is_cash', pm.is_cash,
           'employee_id', mv.employee_id, 'employee_name', coalesce(e.full_name, mv.employee_name), 'by', pr.full_name,
           'voided_at', mv.voided_at, 'void_reason', mv.void_reason) order by mv.created_at), '[]'::jsonb)
    into v_moves
    from public.cash_movements mv
    join public.payment_methods pm on pm.key = mv.method
    left join public.employees e on e.id = mv.employee_id
    left join public.profiles pr on pr.id = mv.created_by
   where mv.session_id = s.id;

  -- producción por especialista (ventas completadas en el turno, sin anuladas) y lo ya entregado desde la caja.
  -- «earned» = lo que le corresponde a ella según su porcentaje; el resto es del salón. «unknown» = producción sin porcentaje configurado.
  with prod as (
    select si.employee_id, count(*) as services, sum(si.total) as production,
           coalesce(sum(si.total * coalesce(si.commission_pct, e.commission_pct) / 100) filter (where coalesce(si.commission_pct, e.commission_pct) is not null), 0) as earned,
           coalesce(sum(si.total) filter (where coalesce(si.commission_pct, e.commission_pct) is null), 0) as no_pct
      from public.sale_items si
      join public.sales sa on sa.id = si.sale_id
      left join public.employees e on e.id = si.employee_id
     where sa.voided_at is null and sa.completed_at >= s.opened_at and (v_end is null or sa.completed_at < v_end)
     group by si.employee_id
  ), paid as (
    select mv.employee_id,
           coalesce(sum(mv.amount) filter (where mv.category = 'pago_especialista'), 0) as paid_out,
           coalesce(sum(mv.amount) filter (where mv.category = 'propina'), 0) as tips_out
      from public.cash_movements mv
     where mv.session_id = s.id and mv.kind = 'salida' and mv.voided_at is null and mv.employee_id is not null
     group by mv.employee_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'employee_id', r.employee_id, 'name', r.name, 'services', r.services, 'production', r.production, 'earned', round(r.earned, 2),
           'no_pct', r.no_pct, 'paid_out', r.paid_out, 'tips_out', r.tips_out) order by r.production desc, r.name), '[]'::jsonb)
    into v_prod
    from (
      select coalesce(pr.employee_id, pd.employee_id) as employee_id, coalesce(e.full_name, 'Sin especialista') as name,
             coalesce(pr.services, 0) as services, coalesce(pr.production, 0) as production, coalesce(pr.earned, 0) as earned,
             coalesce(pr.no_pct, 0) as no_pct, coalesce(pd.paid_out, 0) as paid_out, coalesce(pd.tips_out, 0) as tips_out
        from prod pr
        full join paid pd on pd.employee_id = pr.employee_id
        left join public.employees e on e.id = coalesce(pr.employee_id, pd.employee_id)
    ) r;

  select jsonb_build_object('count', count(*), 'total', coalesce(sum(sa.total), 0), 'tips', coalesce(sum(sa.tip), 0), 'discount', coalesce(sum(sa.discount), 0),
                            'pending', coalesce(sum(greatest(sa.total - coalesce(pd.paid, 0), 0)), 0))
    into v_sales
    from public.sales sa
    left join lateral (select sum(amount) as paid from public.payments where sale_id = sa.id and status = 'pagado') pd on true
   where sa.voided_at is null and sa.completed_at >= s.opened_at and (v_end is null or sa.completed_at < v_end);

  return jsonb_build_object('totals', public._cash_totals(p_session, p_end), 'methods', v_methods, 'payments', v_pays, 'movements', v_moves,
                            'production', v_prod, 'sales', v_sales);
end $$;
revoke execute on function public._cash_totals(uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public._cash_report(uuid, timestamptz) from public, anon, authenticated;

-- ───────────── 5. Registrar y anular movimientos ─────────────
-- Entrada o salida en el turno abierto. Una salida EN EFECTIVO no puede ser mayor que el efectivo que hay en la caja; una salida
-- pagada con transferencia (u otro método) no toca la gaveta, así que no pide efectivo. Una entrada solo puede ser en efectivo.
drop function if exists public.add_cash_movement(text, text, numeric, text, uuid);
create or replace function public.add_cash_movement(
  p_kind text, p_category text, p_amount numeric, p_description text default null, p_employee uuid default null, p_method text default 'efectivo'
) returns jsonb language plpgsql security definer set search_path = public as $$
declare
  s public.cash_sessions; v_emp public.employees; v_mv public.cash_movements; v_expected numeric; v_after numeric; v_cash boolean;
  v_desc text := nullif(trim(left(coalesce(p_description, ''), 200)), '');
  v_method text := coalesce(nullif(trim(p_method), ''), 'efectivo');
begin
  if not public.has_role('super_admin', 'manager', 'receptionist') then raise exception 'forbidden'; end if;
  p_amount := round(p_amount, 2);
  if p_amount is null or p_amount <= 0 or p_amount > 10000000 then raise exception 'invalid_amount'; end if;
  if p_kind not in ('entrada', 'salida') then raise exception 'invalid_movement_kind'; end if;
  if not ((p_kind = 'entrada' and p_category in ('aporte', 'otro'))
       or (p_kind = 'salida' and p_category in ('pago_especialista', 'propina', 'compra', 'gasto', 'retiro', 'otro', 'prestamo', 'luz', 'agua', 'alquiler', 'internet', 'impuestos'))) then
    raise exception 'invalid_category';
  end if;
  select is_cash into v_cash from public.payment_methods where key = v_method and active;
  if not found then raise exception 'invalid_method'; end if;
  if p_kind = 'entrada' and not v_cash then raise exception 'invalid_method'; end if;
  if p_category = 'otro' and v_desc is null then raise exception 'description_required'; end if;
  if p_category in ('pago_especialista', 'propina') then
    select * into v_emp from public.employees where id = p_employee;
    if p_employee is null or not found then raise exception 'employee_required'; end if;
  end if;
  select * into s from public.cash_sessions where closed_at is null for update;
  if not found then raise exception 'cash_not_open'; end if;
  v_expected := (public._cash_totals(s.id)->>'expected')::numeric;
  if p_kind = 'salida' and v_cash and p_amount > v_expected then raise exception 'insufficient_cash'; end if;
  insert into public.cash_movements (session_id, kind, category, amount, description, method, employee_id, employee_name, created_by)
  values (s.id, p_kind, p_category, p_amount, v_desc, v_method,
          case when p_category in ('pago_especialista', 'propina') then v_emp.id end,
          case when p_category in ('pago_especialista', 'propina') then v_emp.full_name end, public.actor_id())
  returning * into v_mv;
  v_after := case when not v_cash then v_expected when p_kind = 'salida' then v_expected - p_amount else v_expected + p_amount end;
  return jsonb_build_object('id', v_mv.id, 'expected', v_after);
end $$;

-- Anular un movimiento (solo gerencia). Solo mientras el turno sigue abierto; queda el motivo.
-- Anular una salida pagada con transferencia no cambia el efectivo de la caja.
create or replace function public.void_cash_movement(p_movement uuid, p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_mv public.cash_movements; s public.cash_sessions; v_expected numeric; v_cash boolean;
begin
  if not public.has_role('super_admin', 'manager') then raise exception 'forbidden'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'reason_required'; end if;
  select * into v_mv from public.cash_movements where id = p_movement for update;
  if not found then raise exception 'cash_movement_not_found'; end if;
  if v_mv.voided_at is not null then raise exception 'cash_movement_voided'; end if;
  select * into s from public.cash_sessions where id = v_mv.session_id for update;
  if s.closed_at is not null then raise exception 'cash_session_closed'; end if;
  select is_cash into v_cash from public.payment_methods where key = v_mv.method;
  v_expected := (public._cash_totals(s.id)->>'expected')::numeric;
  if v_mv.kind = 'entrada' and v_expected - v_mv.amount < 0 then raise exception 'insufficient_cash'; end if;
  update public.cash_movements set voided_at = clock_timestamp(), voided_by = public.actor_id(), void_reason = trim(left(p_reason, 300)) where id = v_mv.id;
  return jsonb_build_object('id', v_mv.id, 'expected',
    case when v_mv.kind = 'entrada' then v_expected - v_mv.amount when coalesce(v_cash, true) then v_expected + v_mv.amount else v_expected end);
end $$;

-- ───────────── 6. Permisos de ejecución ─────────────
revoke execute on function public.add_cash_movement(text, text, numeric, text, uuid, text) from public, anon;
grant execute on function public.add_cash_movement(text, text, numeric, text, uuid, text) to authenticated;
revoke execute on function public.void_cash_movement(uuid, text) from public, anon;
grant execute on function public.void_cash_movement(uuid, text) to authenticated;
