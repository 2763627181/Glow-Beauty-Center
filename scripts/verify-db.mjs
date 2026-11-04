// Verifica reglas críticas de la BD y los permisos de cada rol dentro de una transacción que SIEMPRE se revierte.
// Uso: node --env-file=.env.local scripts/verify-db.mjs
import { readFileSync } from "node:fs";
import pg from "pg";

const MIGRATIONS_DIR = process.env.GLOW_MIGRATIONS_DIR ?? new URL("../supabase/migrations/", import.meta.url);
const c = new pg.Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
await c.connect();
const q = (sql, p) => c.query(sql, p);
let fails = 0, total = 0;
const check = (name, ok, extra = "") => { total++; console.log(ok ? "OK  " : "FAIL", name, extra); if (!ok) fails++; };

/** Ejecuta sql y espera un error que contenga `msg`. */
async function expectErr(name, sql, params, msg) {
  await q("savepoint s");
  try { await q(sql, params); check(name, false, "no lanzó error"); }
  catch (e) { check(name, e.message.includes(msg), e.message.includes(msg) ? "" : `(${e.message})`); }
  await q("rollback to savepoint s");
}
/** Ejecuta sql y devuelve filas afectadas (para probar RLS que filtra en silencio). */
async function rows(sql, params) { await q("savepoint r"); try { return (await q(sql, params)).rowCount; } finally { await q("rollback to savepoint r"); } }

const asAdmin = async () => { await q("reset role"); };
async function asUser(uid) {
  await q("reset role");
  await q("select set_config('request.jwt.claims', $1, true)", [JSON.stringify({ sub: uid, role: "authenticated" })]);
  await q("set local role authenticated");
}
async function asAnon() {
  await q("reset role");
  await q("select set_config('request.jwt.claims', '', true)");
  await q("set local role anon");
}
const iso = (ms) => new Date(ms).toISOString();
const booking = (o) => ["select create_booking($1::jsonb) r", [JSON.stringify(o)]];

try {
  await q("begin");
  // Vista previa de una migración que aún no está en la base: se aplica DENTRO de esta transacción (que siempre se revierte) y se prueba.
  // Uso: VERIFY_WITH_MIGRATION=supabase/migrations/20261008000015_x.sql,supabase/migrations/20261008000016_caja.sql npm run verify:db (varias, separadas por coma)
  if (process.env.VERIFY_WITH_MIGRATION) { for (const file of process.env.VERIFY_WITH_MIGRATION.split(",")) await q(readFileSync(file.trim(), "utf8")); console.log("(migración aplicada solo dentro de la transacción de prueba)"); }
  // Funciona también con la base real (donde las especialistas demo ya están desactivadas): todo corre en una transacción que se revierte.
  await q("update employees set active = true, accepts_online_booking = true where is_demo");
  // Si las especialistas demo ya se eliminaron de la base, se recrean aquí (con su horario y sus servicios, igual que en la semilla):
  // viven solo dentro de esta transacción, que siempre se revierte.
  if (!(await q("select 1 from employees where is_demo and full_name like 'Ana%'")).rows.length) {
    await q("insert into employees (full_name, specialty, bio, is_demo, display_order) values ('Ana (demo)','Uñas y pedicure','Especialista en manicure, builder y soft gel.',true,1), ('Carla (demo)','Cabello','Especialista en lavado, color y keratina.',true,2)");
    await q("insert into employee_schedules (employee_id, weekday, start_time, end_time, break_start, break_end) select e.id, d, '09:00'::time, (case when d = 6 then '16:00' else '18:00' end)::time, '13:00'::time, '14:00'::time from employees e, generate_series(1,6) d where e.is_demo");
    await q("insert into employee_services (employee_id, service_id) select e.id, s.id from employees e join services s on true join service_categories c on c.id = s.category_id where e.is_demo and ((e.full_name like 'Ana%' and c.slug in ('unas','pies-spa')) or (e.full_name like 'Carla%' and c.slug in ('cabello','tratamientos'))) on conflict do nothing");
  }

  /* ───────── datos base ───────── */
  const ana = (await q("select id from employees where is_demo and full_name like 'Ana%'")).rows[0].id;
  const carla = (await q("select id from employees where is_demo and full_name like 'Carla%'")).rows[0].id;
  const svc = async (slug) => (await q("select id from services where slug=$1", [slug])).rows[0].id;
  const man = await svc("manicure"), gel = await svc("pintura-de-manos-gel"), lav = await svc("lavado-y-secado");
  const lavLargo = (await q("select id from service_variants where service_id=$1 and name='Pelo largo'", [lav])).rows[0].id;
  const pend = (await q("select id from services where pending_review limit 1")).rows[0].id;
  const base = Date.now() + 9 * 864e5; // lejos de las citas demo
  const t0 = iso(base);
  const mk = async (name, role, employeeId = null) => {
    const id = (await q("insert into auth.users (id, email, instance_id, aud, role) values (gen_random_uuid(), $1, '00000000-0000-0000-0000-000000000000','authenticated','authenticated') returning id", [`${name}@verify.local`])).rows[0].id;
    await q("insert into profiles (id, full_name, role, employee_id, active) values ($1,$2,$3,$4,true)", [id, name, role, employeeId]);
    return id;
  };
  const uManager = await mk("manager", "manager"), uRecep = await mk("recep", "receptionist"), uSpec = await mk("spec", "specialist", carla);
  const uAdmin = await mk("admin", "super_admin");

  /* ───────── reservas y anti-solapes por línea ───────── */
  console.log("\n— Reservas y agenda —");
  const a1 = (await q(...booking({ first_name: "T", last_name: "Uno", phone: "+1 (809) 555-7777", employee_id: ana, start_time: t0, services: [{ service_id: man }] }))).rows[0].r;
  check("reserva simple: total calculado desde la BD", Number(a1.estimated_total) === 600);
  // Citas simultáneas: el personal puede agendar varias a la misma hora con la misma especialista
  await q(...booking({ first_name: "T", last_name: "Dos", phone: "8095557778", employee_id: ana, source: "phone", start_time: iso(base + 600e3), services: [{ service_id: man }] }));
  check("recepción: dos citas a la misma hora con la misma especialista se aceptan",
    Number((await q("select count(*) from appointment_services where employee_id=$1 and active and start_time < $3 and end_time > $2", [ana, t0, iso(base + 3600e3)])).rows[0].count) >= 2);
  await q(...booking({ first_name: "T", last_name: "Uno", phone: "809-555-7777", start_time: t0, services: [{ service_id: man }] }));
  check("teléfono en 3 formatos = 1 cliente", (await q("select count(*) from clients where phone_normalized='8095557777'")).rows[0].count === "1");
  await expectErr("rechaza servicio pendiente de confirmar", ...booking({ first_name: "T", last_name: "X", phone: "8095557779", start_time: t0, services: [{ service_id: pend }] }), "service_unavailable");
  await expectErr("rechaza fecha pasada", ...booking({ first_name: "T", last_name: "X", phone: "8095557779", start_time: iso(Date.now() - 864e5), services: [{ service_id: man }] }), "past_date");
  await expectErr("rechaza teléfono inválido", ...booking({ first_name: "T", last_name: "X", phone: "123", start_time: t0, services: [{ service_id: man }] }), "invalid_phone");
  await expectErr("exige elegir variante cuando el servicio las tiene", ...booking({ first_name: "T", last_name: "X", phone: "8095557779", start_time: t0, services: [{ service_id: lav }] }), "variant_required");
  await expectErr("rechaza especialista que no realiza el servicio", ...booking({ first_name: "T", last_name: "X", phone: "8095557779", employee_id: carla, start_time: iso(base + 5 * 36e5), services: [{ service_id: man }] }), "employee_cannot_perform");
  // Recepción y gerencia: sin esa restricción (la web sí la conserva, arriba)
  await q("savepoint staff1");
  const okStaff = (await q(...booking({ first_name: "T", last_name: "Y", phone: "8095557780", employee_id: carla, source: "phone", start_time: iso(base + 5 * 36e5), services: [{ service_id: man }] }))).rows[0].r;
  check("recepción: puede asignar a una especialista que no tiene marcado el servicio", !!okStaff.id);
  const pastOk = (await q(...booking({ first_name: "T", last_name: "Z", phone: "8095557781", source: "admin", start_time: iso(Date.now() - 5 * 36e5), services: [{ service_id: man }] }))).rows[0].r;
  check("recepción: puede registrar una cita a una hora que ya pasó (la web no)", !!pastOk.id);
  await q("rollback to savepoint staff1");

  // combo multi-especialista: uñas con Ana → cabello con Carla, en secuencia
  const t1 = base + 24 * 36e5;
  const combo = (await q(...booking({ first_name: "Combo", last_name: "Cliente", phone: "8295550001", start_time: iso(t1),
    services: [{ service_id: man, employee_id: ana }, { service_id: lav, variant_id: lavLargo, employee_id: carla }] }))).rows[0].r;
  const lines = (await q("select position, employee_id, start_time, end_time from appointment_services where appointment_id=$1 order by position", [combo.id])).rows;
  check("combo: 2 líneas con especialistas distintos", lines.length === 2 && lines[0].employee_id === ana && lines[1].employee_id === carla);
  check("combo: líneas en secuencia sin hueco", +new Date(lines[0].end_time) === +new Date(lines[1].start_time));
  const apptCombo = (await q("select employee_id, start_time, end_time from appointments where id=$1", [combo.id])).rows[0];
  check("combo: la cita abarca todo y su especialista principal es el primero", apptCombo.employee_id === ana && +new Date(apptCombo.end_time) === +new Date(lines[1].end_time));
  // Ana está libre mientras Carla trabaja → se puede reservar a Ana en ese tramo
  const midCarla = +new Date(lines[1].start_time) + 5 * 60e3;
  await q("savepoint x");
  await q(...booking({ first_name: "Libre", last_name: "Ana", phone: "8295550002", employee_id: ana, start_time: iso(midCarla), services: [{ service_id: gel }] }));
  check("combo: Ana queda libre durante el tramo de Carla", true);
  await q("rollback to savepoint x");
  await q("savepoint y");
  const busyCarla = (await q(...booking({ first_name: "X", last_name: "Y", phone: "8295550003", employee_id: carla, source: "admin", start_time: iso(midCarla), services: [{ service_id: lav, variant_id: lavLargo }] }))).rows[0].r;
  check("combo: Carla ocupada en su tramo igual se puede agendar (citas simultáneas)", !!busyCarla.id);
  await q("rollback to savepoint y");

  // cancelar libera; reabrir con conflicto falla
  await q("update appointments set status='cancelado' where id=$1", [combo.id]);
  check("cancelar desactiva las líneas", (await q("select count(*) from appointment_services where appointment_id=$1 and active", [combo.id])).rows[0].count === "0");
  const rebook = (await q(...booking({ first_name: "Otro", last_name: "Cliente", phone: "8295550004", employee_id: carla, start_time: iso(midCarla), services: [{ service_id: lav, variant_id: lavLargo }] }))).rows[0].r;
  check("el horario liberado se puede reservar de nuevo", !!rebook.id);
  await q("savepoint reo");
  await q("update appointments set status='solicitud' where id=$1", [combo.id]);
  check("reabrir una cita cuyo horario fue tomado ahora se permite", Number((await q("select count(*) from appointment_services where appointment_id=$1 and active", [combo.id])).rows[0].count) > 0);
  await q("rollback to savepoint reo");

  // promociones
  const promoIns = (await q("insert into promotions (name, original_price, promo_price, active) values ('Combo test', 1300, 1000, true) returning id")).rows[0].id;
  await q("insert into promotion_services (promotion_id, service_id) values ($1,$2),($1,$3)", [promoIns, man, gel]);
  const tp = base + 48 * 36e5;
  const withPromo = (await q(...booking({ first_name: "Promo", last_name: "Cliente", phone: "8495550005", start_time: iso(tp), promotion_id: promoIns, services: [{ service_id: man }, { service_id: gel }] }))).rows[0].r;
  const ap = (await q("select discount, estimated_total from appointments where id=$1", [withPromo.id])).rows[0];
  check("promoción: descuento = lista − precio promo", Number(ap.discount) === 300 && Number(ap.estimated_total) === 1000, `desc=${ap.discount} total=${ap.estimated_total}`);
  await expectErr("promoción: exige incluir sus servicios", ...booking({ first_name: "P", last_name: "X", phone: "8495550006", start_time: iso(tp + 36e5 * 3), promotion_id: promoIns, services: [{ service_id: man }] }), "promotion_invalid");
  await q("update promotions set ends_on = current_date - 1 where id=$1", [promoIns]);
  await expectErr("promoción vencida se rechaza", ...booking({ first_name: "P", last_name: "X", phone: "8495550006", start_time: iso(tp + 36e5 * 3), promotion_id: promoIns, services: [{ service_id: man }, { service_id: gel }] }), "promotion_invalid");

  // anti-spam web
  for (let i = 0; i < 4; i++) await q(...booking({ first_name: "Spam", last_name: "Bot", phone: "8095559999", start_time: iso(base + (100 + i) * 36e5), services: [{ service_id: man }] }));
  await expectErr("anti-spam: máx. 4 solicitudes abiertas por teléfono", ...booking({ first_name: "Spam", last_name: "Bot", phone: "8095559999", start_time: iso(base + 110 * 36e5), services: [{ service_id: man }] }), "too_many_requests");

  /* ───────── edición, reprogramación, cobros ───────── */
  console.log("\n— Edición, ventas y cobros —");
  await asAdmin();
  const e1 = (await q(...booking({ first_name: "E", last_name: "Dit", phone: "8295550010", employee_id: ana, start_time: iso(base + 200 * 36e5), services: [{ service_id: man }, { service_id: gel }] }))).rows[0].r;
  await asUser(uRecep);
  const eLines = (await q("select id, service_id from appointment_services where appointment_id=$1 order by position", [e1.id])).rows;
  const upd = (await q("select update_appointment($1, $2::jsonb) r", [e1.id, JSON.stringify({
    start_time: iso(base + 201 * 36e5), discount: 100, tip: 50, notes: "editada",
    lines: [{ id: eLines[1].id, final_price: 650, employee_id: ana }, { id: eLines[0].id }, { name: "Shampoo", final_price: 400, quantity: 2 }],
  })])).rows[0].r;
  // subtotal = 650 + 600 + 800 = 2050; − 100 = 1950 (la propina de 50 se anota aparte y NO entra en el total)
  check("editar cita: total correcto (precio final, línea libre y descuento; la propina no suma)", Number(upd.total) === 1950, `total=${upd.total}`);
  const ed = (await q("select estimated_total, notes, start_time from appointments where id=$1", [e1.id])).rows[0];
  check("editar cita: estimado = subtotal − descuento y notas guardadas", Number(ed.estimated_total) === 1950 && ed.notes === "editada");
  const timed = (await q("select position, start_time, end_time from appointment_services where appointment_id=$1 and start_time is not null order by position", [e1.id])).rows;
  check("editar cita: las líneas con horario se reordenan en secuencia", timed.length === 2 && +new Date(timed[0].end_time) === +new Date(timed[1].start_time) && +new Date(timed[0].start_time) === +new Date(ed.start_time));
  await expectErr("editar: el descuento no puede superar el subtotal", "select update_appointment($1, $2::jsonb)", [e1.id, JSON.stringify({ discount: 99999, lines: [{ id: eLines[0].id }] })], "discount_exceeds_subtotal");
  await q("savepoint ed");
  const reasg = (await q("select update_appointment($1, $2::jsonb) r", [e1.id, JSON.stringify({ lines: [{ id: eLines[0].id, employee_id: carla }] })])).rows[0].r;
  check("editar: el personal puede asignar a una especialista que no tiene marcado el servicio", !!reasg.id && (await q("select employee_id from appointment_services where id=$1", [eLines[0].id])).rows[0].employee_id === carla);
  await q("rollback to savepoint ed");

  const r1 = (await q("select reschedule_appointment($1, $2, null) r", [e1.id, iso(base + 210 * 36e5)])).rows[0].r;
  check("reprogramar mueve la cita", !!r1.id);
  await q("savepoint pas");
  const rPast = (await q("select reschedule_appointment($1, $2, null) r", [e1.id, iso(Date.now() - 36e5)])).rows[0].r;
  check("reprogramar a una hora que ya pasó se permite al personal", !!rPast.id);
  await q("rollback to savepoint pas");
  const rOver = (await q("select reschedule_appointment($1, $2, null) r", [e1.id, t0])).rows[0].r;
  check("reprogramar sobre otra cita de la misma especialista se permite", !!rOver.id);

  // completar → venta; pagos
  await q("update appointments set status='en_servicio' where id=$1", [e1.id]);
  const done = (await q("select complete_appointment($1) r", [e1.id])).rows[0].r;
  const done2 = (await q("select complete_appointment($1) r", [e1.id])).rows[0].r;
  check("completar 2 veces = 1 venta (idempotente)", done.sale_id === done2.sale_id && done2.already_completed === true && /^GBC-\d{6}-\d{5}$/.test(done.sale_number), done.sale_number);
  check("la venta copia las 3 líneas con su precio final", (await q("select count(*), sum(total) s from sale_items where sale_id=$1", [done.sale_id])).rows[0].s === "2050.00");
  await expectErr("no se edita una cita ya completada", "select update_appointment($1, $2::jsonb)", [e1.id, JSON.stringify({ lines: [{ id: eLines[0].id }] })], "appointment_closed");
  await expectErr("método de pago inexistente se rechaza", "select record_sale_payment($1, 100, 'bitcoin')", [done.sale_id], "invalid_method");
  await q("select record_sale_payment($1, 1000, 'efectivo')", [done.sale_id]);
  check("pago parcial → venta 'parcial'", (await q("select payment_status from sales where id=$1", [done.sale_id])).rows[0].payment_status === "parcial");
  await expectErr("sobrepago sin confirmar se rechaza", "select record_sale_payment($1, 5000, 'tarjeta')", [done.sale_id], "overpayment");
  await q("select record_sale_payment($1, 950, 'tarjeta', 'ref-1')", [done.sale_id]); // total 1,950: la propina de 50 no se cobra como parte de la venta
  check("saldo completo → 'pagado'", (await q("select payment_status from sales where id=$1", [done.sale_id])).rows[0].payment_status === "pagado");
  await expectErr("recepción NO puede anular ventas", "select void_sale($1, 'error')", [done.sale_id], "forbidden");
  await expectErr("recepción NO puede reembolsar", "select refund_payment((select id from payments where sale_id=$1 limit 1))", [done.sale_id], "forbidden");

  await asUser(uManager);
  await expectErr("anular exige motivo", "select void_sale($1, '  ')", [done.sale_id], "reason_required");
  await q("select void_sale($1, 'Cobro duplicado')", [done.sale_id]);
  const vs = (await q("select payment_status, voided_at from sales where id=$1", [done.sale_id])).rows[0];
  check("anular venta: estado reembolsado y pagos reembolsados", vs.payment_status === "reembolsado" && vs.voided_at && (await q("select count(*) from payments where sale_id=$1 and status='pagado'", [done.sale_id])).rows[0].count === "0");
  check("anular venta: la cita queda cancelada", (await q("select status from appointments where id=$1", [e1.id])).rows[0].status === "cancelado");
  check("anular dos veces es idempotente", (await q("select void_sale($1, 'otra vez') r", [done.sale_id])).rows[0].r.already_voided === true);
  await expectErr("no se cobra una venta anulada", "select record_sale_payment($1, 100, 'efectivo')", [done.sale_id], "sale_voided");

  // métodos de pago configurables (gerencia)
  await q("insert into payment_methods (key, label, display_order) values ('zelle','Zelle',9)");
  await asUser(uRecep);
  const qs = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Shampoo", quantity: 2, unit_price: 500 }], payments: [{ method: "zelle", amount: 1000 }] })])).rows[0].r;
  check("venta rápida con método personalizado → pagada", (await q("select payment_status, total from sales where id=$1", [qs.sale_id])).rows[0].payment_status === "pagado" && /^GBC-/.test(qs.sale_number));
  await expectErr("venta rápida: descuento mayor al subtotal", "select create_quick_sale($1::jsonb)", [JSON.stringify({ discount: 5000, items: [{ description: "X", quantity: 1, unit_price: 100 }] })], "discount_exceeds_subtotal");
  await expectErr("venta rápida: ítem inválido", "select create_quick_sale($1::jsonb)", [JSON.stringify({ items: [{ description: "", quantity: 1, unit_price: 100 }] })], "invalid_item");
  await asAdmin();
  await q("update payment_methods set active=false where key='zelle'");
  await asUser(uRecep);
  await expectErr("método desactivado no se puede usar", "select create_quick_sale($1::jsonb)", [JSON.stringify({ items: [{ description: "X", quantity: 1, unit_price: 100 }], payments: [{ method: "zelle", amount: 100 }] })], "invalid_method");

  /* ───────── permisos por rol ───────── */
  console.log("\n— Permisos por rol —");
  await asAdmin();
  const sale0 = qs.sale_id;
  // recepción
  await asUser(uRecep);
  check("recepción: lee citas, clientes y ventas", (await q("select count(*) from appointments")).rows[0].count > "0" && (await q("select count(*) from sales")).rows[0].count > "0");
  check("recepción: NO elimina citas", (await rows("delete from appointments where id=$1", [e1.id])) === 0);
  check("recepción: NO elimina clientes", (await rows("delete from clients where id=(select client_id from appointments limit 1)")) === 0);
  check("recepción: NO modifica precios de servicios", (await rows("update services set price = 1 where slug='manicure'")) === 0);
  check("recepción: NO lee la auditoría", (await q("select count(*) from audit_logs")).rows[0].count === "0");
  check("recepción: NO administra perfiles", (await rows("update profiles set role='super_admin' where id=$1", [uRecep])) === 0);
  check("recepción: NO toca los métodos de pago", (await rows("update payment_methods set label='x' where key='efectivo'")) === 0);
  await expectErr("recepción: NO puede ejecutar create_booking directo", "select create_booking('{}'::jsonb)", [], "permission denied");

  // gerente
  await asUser(uManager);
  check("gerente: lee la auditoría", (await q("select count(*) from audit_logs")).rows[0].count > "0");
  check("gerente: edita servicios", (await rows("update services set featured = featured where slug='manicure'")) === 1);
  check("gerente: elimina citas", (await rows("delete from appointments where id=$1", [a1.id])) === 1);
  check("gerente: NO administra perfiles", (await rows("update profiles set role='super_admin' where id=$1", [uManager])) === 0);
  check("gerente: lee y gestiona métodos de pago", (await rows("update payment_methods set label='Efectivo' where key='efectivo'")) === 1);

  // super admin
  await asUser(uAdmin);
  check("super admin: administra perfiles", (await rows("update profiles set active = active where id=$1", [uRecep])) === 1);

  // especialista (Carla): solo sus citas
  await asAdmin();
  const expectSpec = Number((await q("select count(*) from appointments a where a.employee_id=$1 or exists (select 1 from appointment_services s where s.appointment_id=a.id and s.employee_id=$1)", [carla])).rows[0].count);
  const spAppt = (await q(...booking({ first_name: "Esp", last_name: "Prueba", phone: "8295550020", employee_id: carla, start_time: iso(base + 300 * 36e5), status: "confirmado", services: [{ service_id: lav, variant_id: lavLargo }] }))).rows[0].r;
  await asUser(uSpec);
  const seen = Number((await q("select count(*) from appointments")).rows[0].count);
  check("especialista: ve únicamente sus citas", seen === expectSpec + 1, `ve ${seen}, esperadas ${expectSpec + 1}`);
  check("especialista: no ve citas de otros", (await q("select count(*) from appointments where employee_id=$1 and id not in (select appointment_id from appointment_services where employee_id=$2)", [ana, carla])).rows[0].count === "0");
  for (const t of ["sales", "payments", "audit_logs", "notifications"]) check(`especialista: NO ve ${t}`, (await q(`select count(*) from ${t}`)).rows[0].count === "0");
  check("especialista: ve solo clientes asignados", Number((await q("select count(*) from clients")).rows[0].count) <= expectSpec + 1);
  await expectErr("especialista: NO puede cambiar el precio de su cita", "update appointments set estimated_total = 1 where id=$1", [spAppt.id], "forbidden");
  await expectErr("especialista: NO puede cancelar", "update appointments set status='cancelado' where id=$1", [spAppt.id], "forbidden");
  await expectErr("especialista: no salta pasos (confirmado→completado)", "update appointments set status='completado' where id=$1", [spAppt.id], "forbidden");
  await q("update appointments set status='en_servicio' where id=$1", [spAppt.id]);
  check("especialista: inicia su servicio", (await q("select status from appointments where id=$1", [spAppt.id])).rows[0].status === "en_servicio");
  const spDone = (await q("select complete_appointment($1) r", [spAppt.id])).rows[0].r;
  check("especialista: completa su cita y se genera la venta", /^GBC-/.test(spDone.sale_number));
  await expectErr("especialista: NO puede cobrar", "select record_sale_payment($1, 100, 'efectivo')", [spDone.sale_id], "forbidden");
  await expectErr("especialista: NO puede hacer ventas rápidas", "select create_quick_sale($1::jsonb)", [JSON.stringify({ items: [{ description: "X", quantity: 1, unit_price: 1 }] })], "forbidden");
  await expectErr("especialista: NO puede editar citas", "select update_appointment($1, '{}'::jsonb)", [spAppt.id], "forbidden");
  await asAdmin();
  const anaAppt = (await q("select a.id from appointments a where a.employee_id=$1 and a.status in ('contactando','solicitud','confirmado') limit 1", [ana])).rows[0];
  await asUser(uSpec);
  if (anaAppt) check("especialista: NO modifica citas ajenas", (await rows("update appointments set status='en_servicio' where id=$1", [anaAppt.id])) === 0);

  /* ───────── anónimo ───────── */
  console.log("\n— Acceso anónimo —");
  await asAdmin();
  await q("update employees set accepts_online_booking=false where id=$1", [carla]);
  const expectedServices = (await q("select count(*) from services where active and not pending_review")).rows[0].count;
  const expectedEmps = (await q("select id from employees where active and accepts_online_booking order by id")).rows.map((r) => r.id);
  await asAnon();
  for (const t of ["clients", "appointments", "appointment_services", "sales", "payments", "audit_logs", "profiles", "notifications", "payment_methods", "products", "schedule_blocks", "employee_time_off"]) {
    check(`anon no ve ${t}`, (await q(`select count(*) from ${t}`)).rows[0].count === "0");
  }
  check("anon ve solo servicios publicados", (await q("select count(*) from services")).rows[0].count === expectedServices, `ve ${(await q("select count(*) from services")).rows[0].count}, esperados ${expectedServices}`);
  const emps = (await q("select id from employees")).rows.map((r) => r.id);
  check("anon ve solo especialistas activos y reservables (Carla oculta)", !emps.includes(carla) && emps.includes(ana) && JSON.stringify([...emps].sort()) === JSON.stringify(expectedEmps));
  await expectErr("anon NO puede leer datos privados del equipo (email/comisión)", "select email, commission_pct from employees", [], "permission denied");
  for (const fn of ["complete_appointment(gen_random_uuid())", "create_quick_sale('{}')", "next_sale_number()", "void_sale(gen_random_uuid(),'x')", "update_appointment(gen_random_uuid(),'{}')", "generate_reminders()", "create_booking('{}')"]) {
    await expectErr(`anon NO puede ejecutar ${fn.split("(")[0]}`, `select public.${fn}`, [], "permission denied");
  }
  await expectErr("anon NO puede escribir tablas", "insert into services (name, slug, category_id, price, duration_minutes) values ('x','x',(select id from service_categories limit 1),1,1)", [], "permission denied");

  /* ───────── recordatorios ───────── */
  console.log("\n— Recordatorios —");
  await asAdmin();
  const soon = (await q(...booking({ first_name: "Pronto", last_name: "Cita", phone: "8295550030", status: "confirmado", start_time: iso(Date.now() + 30 * 60e3), services: [{ service_id: gel }] }))).rows[0].r;
  const n1 = (await q("select generate_reminders() n")).rows[0].n;
  const n2 = (await q("select generate_reminders() n")).rows[0].n;
  check("recordatorio 'cita próxima' se crea una sola vez", n1 >= 1 && n2 === 0 && (await q("select count(*) from notifications where type='cita_proxima' and appointment_id=$1", [soon.id])).rows[0].count === "1");
  await q("update sales set completed_at = now() - interval '3 hours' where id=$1", [sale0]);
  await q("update payments set status='reembolsado' where sale_id=$1", [sale0]);
  await q("update sales set payment_status='pendiente' where id=$1", [sale0]);
  await q("select generate_reminders()");
  check("recordatorio 'pago pendiente' se crea para ventas con saldo", (await q("select count(*) from notifications where type='pago_pendiente' and sale_id=$1", [sale0])).rows[0].count === "1");

  /* ───────── clientes y autoservicio ───────── */
  console.log("\n— Clientes y autoservicio —");
  await asAdmin();
  const mk2 = async (n, phone, offsetH) => (await q(...booking({ first_name: n, last_name: "Merge", phone, start_time: iso(base + offsetH * 36e5), services: [{ service_id: man }] }))).rows[0].r;
  const keepA = await mk2("Keep", "8095558001", 400), dupA = await mk2("Dup", "8295558002", 410);
  await asUser(uRecep);
  await expectErr("recepción NO puede fusionar clientes", "select merge_clients($1, $2)", [keepA.client_id, dupA.client_id], "forbidden");
  await asUser(uManager);
  const mg = (await q("select merge_clients($1, $2) r", [keepA.client_id, dupA.client_id])).rows[0].r;
  check("fusionar: las citas del duplicado pasan al cliente principal", mg.appointments === 1 && (await q("select count(*) from appointments where client_id=$1", [keepA.client_id])).rows[0].count === "2");
  check("fusionar: el duplicado desaparece", (await q("select count(*) from clients where id=$1", [dupA.client_id])).rows[0].count === "0");
  await expectErr("fusionar un cliente consigo mismo se rechaza", "select merge_clients($1, $1)", [keepA.client_id], "invalid_item");

  await asAdmin();
  const far = (await q(...booking({ first_name: "Auto", last_name: "Servicio", phone: "8495558003", status: "confirmado", start_time: iso(base + 500 * 36e5), employee_id: ana, services: [{ service_id: man }] }))).rows[0].r;
  const near = (await q(...booking({ first_name: "Cerca", last_name: "Hora", phone: "8495558004", status: "confirmado", start_time: iso(Date.now() + 60 * 60e3), services: [{ service_id: gel }] }))).rows[0].r;
  const lk = (await q("select lookup_booking_public($1, $2) r", [far.request_number.toLowerCase(), "+1 849 555 8003"])).rows[0].r;
  check("consultar cita: número (sin importar mayúsculas) + teléfono en cualquier formato", lk.id === far.id && lk.cancellable === true && lk.lines.length === 1);
  await expectErr("consultar con teléfono ajeno se rechaza", "select lookup_booking_public($1, '8095550000')", [far.request_number], "booking_not_found");
  await expectErr("cancelar fuera del plazo se rechaza (cita en 1 hora)", "select cancel_booking_public($1, '8495558004')", [near.request_number], "booking_too_late");
  await q("select cancel_booking_public($1, '8495558003')", [far.request_number]);
  check("cancelar: estado 'cancelado' y horario liberado", (await q("select status from appointments where id=$1", [far.id])).rows[0].status === "cancelado" && (await q("select count(*) from appointment_services where appointment_id=$1 and active", [far.id])).rows[0].count === "0");
  await expectErr("cancelar una cita ya cancelada se rechaza", "select cancel_booking_public($1, '8495558003')", [far.request_number], "booking_not_cancellable");
  await asAnon();
  await expectErr("anon NO puede consultar citas por la API", "select public.lookup_booking_public('SOL-X','8095550000')", [], "permission denied");
  await expectErr("anon NO puede cancelar citas por la API", "select public.cancel_booking_public('SOL-X','8095550000')", [], "permission denied");
  await asAdmin();
  check("dr_today() es la fecha local de Santo Domingo", (await q("select dr_today()::text d")).rows[0].d === new Date(Date.now() - 4 * 36e5).toISOString().slice(0, 10));

  /* ───────── citas simultáneas (tope de la reserva en línea) ───────── */
  console.log("\n— Citas simultáneas —");
  await asAdmin();
  const tc = iso(base + 700 * 36e5);
  const web = (n, at = tc, extra = {}) => booking({ first_name: "Web", last_name: String(n), phone: "82955512" + String(n).padStart(2, "0"), employee_id: ana, start_time: at, services: [{ service_id: man }], ...extra });
  const cnt = async (at) => Number((await q("select count(*) from appointment_services where employee_id=$1 and active and start_time=$2", [ana, at])).rows[0].count);
  const setMax = (v) => q("update business_settings set value = jsonb_set(value, '{max_simultaneous}', $1::jsonb) where key='booking'", [JSON.stringify(v)]);
  await q("update business_settings set value = value - 'max_simultaneous' where key='booking'");
  for (const n of [10, 11, 12, 13]) await q(...web(n));
  check("web: sin tope configurado (valor por defecto) se aceptan 4 solicitudes a la misma hora con la misma especialista", (await cnt(tc)) === 4);
  await q(...web(14, tc, { source: "admin" })); await q(...web(15, tc, { source: "phone" }));
  check("personal: las citas manuales tampoco tienen tope (6 a la misma hora)", (await cnt(tc)) === 6);
  // Tope 2 explícito
  await setMax(2);
  const tc3 = iso(base + 710 * 36e5);
  await q(...web(30, tc3)); await q(...web(31, tc3));
  await expectErr("web: con tope 2 la 3.ª solicitud a la misma hora se rechaza", ...web(32, tc3), "slot_taken");
  const endTc = (await q("select max(end_time) e from appointment_services where employee_id=$1 and start_time=$2", [ana, tc3])).rows[0].e;
  await q(...web(33, iso(+new Date(endTc))));
  check("web: una solicitud que empieza justo cuando terminan las otras sí cabe", true);
  await q(...web(34, tc3, { source: "admin" }));
  check("personal: con tope 2 en la web, recepción igual puede agendar otra a esa hora", (await cnt(tc3)) === 3);
  // Tope 1
  await setMax(1);
  const tc1 = iso(base + 720 * 36e5);
  await q(...web(16, tc1));
  await expectErr("web: con tope 1 la 2.ª solicitud a la misma hora se rechaza", ...web(17, tc1), "slot_taken");
  // Tope 3
  await setMax(3);
  await q(...web(18, tc1)); await q(...web(19, tc1));
  await expectErr("web: con tope 3 la 4.ª se rechaza", ...web(20, tc1), "slot_taken");
  // 0 = sin límite; un valor inválido también equivale a sin límite
  await setMax(0);
  const tc2 = iso(base + 740 * 36e5);
  for (const n of [21, 22, 23, 24, 25]) await q(...web(n, tc2));
  check("web: tope 0 = sin límite", (await cnt(tc2)) === 5);
  await setMax("abc");
  const tc4 = iso(base + 760 * 36e5);
  for (const n of [40, 41, 42]) await q(...web(n, tc4));
  check("web: un valor inválido equivale a sin límite", (await cnt(tc4)) === 3);
  await q("update business_settings set value = value - 'max_simultaneous' where key='booking'");

  /* ───────── equipos de especialistas por servicio y servicios al mismo tiempo ───────── */
  console.log("\n— Equipos y servicios al mismo tiempo —");
  await asAdmin();
  const lineRows = async (id) => (await q("select id, employee_id, price::float p, final_price::float fp, start_time, end_time, parallel, team_id, span_minutes from appointment_services where appointment_id=$1 order by position, id", [id])).rows;
  const tA = iso(base + 800 * 36e5);
  const A = (await q(...booking({ first_name: "Eq", last_name: "Uno", phone: "8295552001", source: "admin", start_time: tA, services: [
    { service_id: man, employee_id: ana, team: "m1" }, { service_id: man, employee_id: carla, team: "m1", parallel: true }] }))).rows[0].r;
  const la = await lineRows(A.id);
  check("equipo: dos especialistas en el mismo servicio quedan con su propia línea, a la misma hora",
    la.length === 2 && +la[0].start_time === +la[1].start_time && +la[0].end_time === +la[1].end_time && la[0].employee_id === ana && la[1].employee_id === carla);
  check("equipo: el precio se reparte entre ellas y el total de la cita no cambia", la[0].p === 300 && la[1].p === 300 && la[0].fp + la[1].fp === 600 && Number(A.estimated_total) === 600, JSON.stringify(la.map((l) => l.p)));
  check("equipo: comparten team_id y la segunda va «al mismo tiempo»", !!la[0].team_id && la[0].team_id === la[1].team_id && la[0].parallel === false && la[1].parallel === true);
  check("equipo: la cita dura lo de un solo servicio (no se suman)", +new Date(A.end_time) - +new Date(tA) === la[0].span_minutes * 60e3);

  const tB = iso(base + 810 * 36e5);
  const B = (await q(...booking({ first_name: "Eq", last_name: "Dos", phone: "8295552002", source: "admin", start_time: tB, services: [
    { service_id: man, employee_id: ana }, { service_id: gel, employee_id: carla, parallel: true }, { service_id: man, employee_id: ana }] }))).rows[0].r;
  const lb = await lineRows(B.id);
  check("al mismo tiempo: manicure con una y pintura con otra empiezan juntas, y el servicio siguiente va después del bloque más largo",
    +lb[0].start_time === +lb[1].start_time && lb[1].parallel === true && +lb[2].start_time === Math.max(+lb[0].end_time, +lb[1].end_time) && lb[2].parallel === false);
  check("al mismo tiempo: la cita termina cuando termina su última línea", +new Date(B.end_time) === +lb[2].end_time);
  const dur = (l) => l.span_minutes * 60e3;
  check("al mismo tiempo: sin equipos el precio no se reparte", lb[0].p === 600 && lb[1].p > 0);
  void dur;

  const tercera = (await q("insert into employees (full_name, active) values ('Tercera test', true) returning id")).rows[0].id;
  const D = (await q(...booking({ first_name: "Eq", last_name: "Tres", phone: "8295552003", source: "admin", start_time: iso(base + 820 * 36e5), services: [
    { service_id: gel, employee_id: ana, team: "g" }, { service_id: gel, employee_id: carla, team: "g", parallel: true }, { service_id: gel, employee_id: tercera, team: "g", parallel: true }] }))).rows[0].r;
  const ld = await lineRows(D.id);
  check("equipo de 3: el reparto suma exacto (la primera recibe el centavo que sobra)", ld.map((l) => l.p).join() === "233.34,233.33,233.33" && Number(D.estimated_total) === 700, ld.map((l) => l.p).join());

  // Reprogramar conserva la estructura (misma hora de inicio de las líneas simultáneas)
  await asUser(uManager);
  const newB = iso(base + 830 * 36e5);
  await q("select reschedule_appointment($1, $2, null)", [B.id, newB]);
  const lb2 = await lineRows(B.id);
  check("reprogramar: las líneas simultáneas siguen juntas y todo se corre al nuevo horario", +lb2[0].start_time === +new Date(newB) && +lb2[0].start_time === +lb2[1].start_time && lb2[1].parallel === true && +lb2[2].start_time === Math.max(+lb2[0].end_time, +lb2[1].end_time));

  // Editar: sumar una tercera especialista al equipo existente y repartir el precio
  const teamId = la[0].team_id;
  await q("select update_appointment($1, $2::jsonb)", [A.id, JSON.stringify({ lines: [
    { id: la[0].id, final_price: 200, team: teamId }, { id: la[1].id, final_price: 200, team: teamId },
    { service_id: man, employee_id: tercera, parallel: true, team: teamId, final_price: 200 }] })]);
  const la2 = await lineRows(A.id);
  check("editar: se suma una especialista al equipo, a la misma hora y con el mismo team_id", la2.length === 3 && new Set(la2.map((l) => l.team_id)).size === 1 && new Set(la2.map((l) => +l.start_time)).size === 1 && la2[2].parallel === true);
  check("editar: el precio repartido suma el precio del servicio", la2.reduce((s, l) => s + l.fp, 0) === 600);
  await q("select update_appointment($1, $2::jsonb)", [A.id, JSON.stringify({ lines: [{ id: la[0].id, final_price: 600, team: null }, { id: la[1].id, final_price: 0, team: null }] })]);
  const la3 = await lineRows(A.id);
  check("editar: quitar a una especialista y deshacer el equipo deja las líneas sin team_id", la3.length === 2 && la3.every((l) => l.team_id === null));
  await asAdmin();

  // Completar: la venta conserva el equipo; una especialista que NO es la primera también puede completar
  const G = (await q(...booking({ first_name: "Eq", last_name: "Cuatro", phone: "8295552004", source: "admin", status: "en_servicio", start_time: iso(base + 840 * 36e5), services: [
    { service_id: man, employee_id: ana, team: "c" }, { service_id: man, employee_id: carla, team: "c", parallel: true }] }))).rows[0].r;
  await asUser(uSpec); // Carla: es la segunda del equipo
  const doneG = (await q("select complete_appointment($1) r", [G.id])).rows[0].r;
  await asAdmin();
  const si = (await q("select employee_id, total::float t, team_id from sale_items where sale_id=$1 order by employee_id", [doneG.sale_id])).rows;
  check("completar: la especialista que no es la primera del equipo puede completar la cita", !!doneG.sale_id && !doneG.already_completed);
  check("completar: la venta tiene una línea por especialista, con su parte y el mismo team_id", si.length === 2 && si.every((r) => r.t === 300) && si[0].team_id && si[0].team_id === si[1].team_id && new Set(si.map((r) => r.employee_id)).size === 2);

  // La clienta ve un solo servicio por equipo en «Mi cita»
  const H = (await q(...booking({ first_name: "Eq", last_name: "Cinco", phone: "8295552005", source: "admin", start_time: iso(base + 850 * 36e5), services: [
    { service_id: man, employee_id: ana, team: "w" }, { service_id: man, employee_id: carla, team: "w", parallel: true }] }))).rows[0].r;
  const lkH = (await q("select lookup_booking_public($1, '8295552005') r", [H.request_number])).rows[0].r;
  check("mi cita: un equipo se muestra como un solo servicio con el precio completo", lkH.lines.length === 1 && lkH.lines[0].name === "Manicure" && Number(lkH.lines[0].price) === 600, JSON.stringify(lkH.lines));


  /* ───────── eliminar registros (citas, solicitudes, ventas, clientes, notificaciones) ───────── */
  console.log("\n— Eliminar registros —");
  await asAdmin();
  const mkAppt = async (last, phone, status, hours) => (await q(...booking({ first_name: "Del", last_name: last, phone, source: "admin", status, start_time: iso(base + hours * 36e5), services: [{ service_id: man, employee_id: ana }] }))).rows[0].r;
  const exists = async (table, id) => (await q("select 1 from " + table + " where id=$1", [id])).rows.length === 1;
  const D1 = await mkAppt("Uno", "8295553001", "en_servicio", 900), D2 = await mkAppt("Dos", "8295553002", "confirmado", 910), D3 = await mkAppt("Tres", "8295553003", "solicitud", 920);
  await asUser(uManager);
  const sale1 = (await q("select complete_appointment($1) r", [D1.id])).rows[0].r;
  await q("select record_sale_payment($1, 100, 'efectivo')", [sale1.sale_id]);
  await asAdmin();

  // Permisos: solo super admin y gerencia borran; recepción y especialista no; anónimo tampoco
  await asUser(uRecep);
  await expectErr("eliminar: recepción NO puede borrar citas", "select delete_appointments($1)", [[D3.id]], "forbidden");
  await expectErr("eliminar: recepción NO puede borrar ventas", "select delete_sales($1, false)", [[sale1.sale_id]], "forbidden");
  await expectErr("eliminar: recepción NO puede borrar clientes", "select delete_clients($1, true)", [[D3.client_id]], "forbidden");
  await expectErr("eliminar: recepción NO puede ver la vista previa", "select describe_deletion('appointments', $1)", [[D3.id]], "forbidden");
  await asUser(uSpec);
  await expectErr("eliminar: el especialista NO puede borrar citas", "select delete_appointments($1)", [[D3.id]], "forbidden");
  await expectErr("eliminar: el especialista NO puede limpiar notificaciones", "select clear_notifications(true)", [], "forbidden");
  await asAnon();
  await expectErr("eliminar: anon NO puede borrar", "select public.delete_appointments('{}')", [], "permission denied");
  await expectErr("eliminar: anon NO puede limpiar notificaciones", "select public.clear_notifications(true)", [], "permission denied");
  await asAdmin();
  check("eliminar: las citas siguen ahí tras los intentos sin permiso", (await exists("appointments", D3.id)) && (await exists("appointments", D1.id)));

  // Gerencia: vista previa y borrado de una solicitud sin venta
  await asUser(uManager);
  const dv = (await q("select describe_deletion('appointments', $1) r", [[D1.id]])).rows[0].r;
  check("vista previa de una cita completada: 1 cita, 1 venta, 1 pago", dv.appointments === 1 && dv.sales === 1 && dv.payments === 1 && Number(dv.paid_total) === 100, JSON.stringify(dv));
  const dvSolo = (await q("select describe_deletion('appointments', $1) r", [[D3.id]])).rows[0].r;
  check("vista previa de una solicitud sin venta: nada de dinero", dvSolo.appointments === 1 && dvSolo.sales === 0 && dvSolo.payments === 0);
  await expectErr("eliminar: sin seleccionar nada se rechaza", "select delete_appointments('{}')", [], "nothing_selected");
  const del3 = (await q("select delete_appointments($1) r", [[D3.id]])).rows[0].r;
  check("eliminar una solicitud: se va sola y las demás citas siguen", del3.appointments === 1 && !(await exists("appointments", D3.id)) && (await exists("appointments", D2.id)));

  // Cita completada con venta y pago: se llevan todo
  const del1 = (await q("select delete_appointments($1) r", [[D1.id]])).rows[0].r;
  check("eliminar una cita completada: se borran también su venta y su pago", del1.appointments === 1 && del1.sales === 1 && del1.payments === 1 && !(await exists("appointments", D1.id)) && !(await exists("sales", sale1.sale_id)) && (await q("select count(*) from payments where sale_id=$1", [sale1.sale_id])).rows[0].count === "0");
  check("eliminar: queda en la auditoría con los datos que tenía", Number((await q("select count(*) from audit_logs where entity in ('appointments','sales','payments') and action='delete'")).rows[0].count) >= 3);

  // Ventas: dejando la cita o llevándosela
  await asAdmin();
  const D4 = await mkAppt("Cuatro", "8295553004", "en_servicio", 930), D5 = await mkAppt("Cinco", "8295553005", "en_servicio", 940);
  await asUser(uManager);
  const sale4 = (await q("select complete_appointment($1) r", [D4.id])).rows[0].r, sale5 = (await q("select complete_appointment($1) r", [D5.id])).rows[0].r;
  await q("select record_sale_payment($1, 50, 'efectivo')", [sale4.sale_id]);
  const dvs = (await q("select describe_deletion('sales', $1) r", [[sale4.sale_id, sale5.sale_id]])).rows[0].r;
  check("vista previa de ventas: cuenta pagos y citas ligadas", dvs.sales === 2 && dvs.payments === 1 && dvs.linked_appointments === 2, JSON.stringify(dvs));
  const ds4 = (await q("select delete_sales($1, false) r", [[sale4.sale_id]])).rows[0].r;
  const a4 = (await q("select status, final_total, completed_at from appointments where id=$1", [D4.id])).rows[0];
  check("eliminar una venta dejando la cita: la cita vuelve a «confirmada» para cobrarla de nuevo", ds4.sales === 1 && ds4.reopened === 1 && a4.status === "confirmado" && a4.final_total === null && a4.completed_at === null && !(await exists("sales", sale4.sale_id)));
  check("eliminar una venta: se van también sus pagos", ds4.payments === 1 && (await q("select count(*) from payments where sale_id=$1", [sale4.sale_id])).rows[0].count === "0");
  const ds5 = (await q("select delete_sales($1, true) r", [[sale5.sale_id]])).rows[0].r;
  check("eliminar una venta junto con su cita: se van las dos", ds5.sales === 1 && ds5.appointments === 1 && !(await exists("appointments", D5.id)) && !(await exists("sales", sale5.sale_id)));
  const qs2 = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Venta suelta", quantity: 1, unit_price: 100 }], payments: [{ method: "efectivo", amount: 100 }] })])).rows[0].r;
  const dsq = (await q("select delete_sales($1, false) r", [[qs2.sale_id]])).rows[0].r;
  check("eliminar una venta de mostrador (sin cita): se borra con su pago", dsq.sales === 1 && dsq.payments === 1 && dsq.appointments === 0 && !(await exists("sales", qs2.sale_id)));

  // Clientes: sin historial se borran; con historial solo si se pide
  await asAdmin();
  const cClean = (await q("insert into clients (first_name, last_name, phone) values ('Sin','Historial','8295553010') returning id")).rows[0].id;
  const D6 = await mkAppt("Seis", "8295553006", "en_servicio", 950);
  await asUser(uManager);
  const sale6 = (await q("select complete_appointment($1) r", [D6.id])).rows[0].r;
  await q("select record_sale_payment($1, 70, 'efectivo')", [sale6.sale_id]);
  const dvc = (await q("select describe_deletion('clients', $1) r", [[cClean, D6.client_id]])).rows[0].r;
  check("vista previa de clientes: separa los que tienen historial", dvc.clients_clean === 1 && dvc.clients_with_history === 1 && dvc.appointments === 1 && dvc.sales === 1 && dvc.payments === 1, JSON.stringify(dvc));
  const dc1 = (await q("select delete_clients($1, false) r", [[cClean, D6.client_id]])).rows[0].r;
  check("eliminar clientes sin pedir el historial: borra al que no tiene y conserva (y avisa de) al que sí", dc1.clients === 1 && dc1.skipped === 1 && !(await exists("clients", cClean)) && (await exists("clients", D6.client_id)) && (await exists("appointments", D6.id)));
  const dc2 = (await q("select delete_clients($1, true) r", [[D6.client_id]])).rows[0].r;
  check("eliminar un cliente CON su historial: se van sus citas, ventas y pagos", dc2.clients === 1 && dc2.appointments === 1 && dc2.sales === 1 && dc2.payments === 1 && !(await exists("clients", D6.client_id)) && !(await exists("appointments", D6.id)) && !(await exists("sales", sale6.sale_id)));

  // Notificaciones
  await asAdmin();
  await q("insert into notifications (type, title, read_at) values ('prueba', 'leída', now()), ('prueba', 'sin leer', null)");
  await asUser(uRecep);
  const cn1 = (await q("select clear_notifications(true) n")).rows[0].n;
  const left1 = (await q("select count(*) from notifications where type='prueba'")).rows[0].count;
  check("notificaciones: «borrar leídas» deja las que faltan por leer", cn1 >= 1 && left1 === "1");
  const cn2 = (await q("select clear_notifications(false) n")).rows[0].n;
  check("notificaciones: «borrar todas» las limpia (recepción puede)", cn2 >= 1 && (await q("select count(*) from notifications")).rows[0].count === "0");
  await asAdmin();


  /* ───────── cumpleaños del personal ───────── */
  console.log("\n— Cumpleaños del personal —");
  await asAdmin();
  const [, bm, bd] = (await q("select dr_today()::text d")).rows[0].d.split("-").map(Number);
  await expectErr("cumpleaños: el 30 de febrero no existe", "update employees set birth_month=2, birth_day=30 where id=$1", [ana], "employees_birthday_ck");
  await expectErr("cumpleaños: el 31 de abril no existe", "update employees set birth_month=4, birth_day=31 where id=$1", [ana], "employees_birthday_ck");
  await expectErr("cumpleaños: día sin mes se rechaza", "update employees set birth_month=null, birth_day=5 where id=$1", [ana], "employees_birthday_ck");
  await expectErr("cumpleaños: mes sin día se rechaza", "update employees set birth_month=3, birth_day=null where id=$1", [ana], "employees_birthday_ck");
  check("cumpleaños: el 29 de febrero sí es válido", (await rows("update employees set birth_month=2, birth_day=29 where id=$1", [ana])) === 1);
  await q("update employees set birth_month=$2, birth_day=$3 where id=$1", [ana, bm, bd]);
  await q("update employees set active=false, birth_month=$2, birth_day=$3 where id=$1", [carla, bm, bd]);
  await q("select generate_reminders()");
  const bn = (await q("select title, body, employee_id from notifications where type='cumpleanos' and employee_id=$1", [ana])).rows;
  check("cumpleaños: el día se crea la notificación de la especialista", bn.length === 1 && /Ana/.test(bn[0].title) && /felicitar/.test(bn[0].body));
  await q("select generate_reminders()");
  check("cumpleaños: no se repite (aunque corra cada 5 minutos)", (await q("select count(*) from notifications where type='cumpleanos' and employee_id=$1", [ana])).rows[0].count === "1");
  check("cumpleaños: una especialista inactiva no genera aviso", (await q("select count(*) from notifications where type='cumpleanos' and employee_id=$1", [carla])).rows[0].count === "0");
  await asUser(uRecep);
  check("cumpleaños: recepción ve el aviso", Number((await q("select count(*) from notifications where type='cumpleanos'")).rows[0].count) >= 1);
  await asAdmin();
  await q("update employees set active=true where id=$1", [carla]);
  await q("update employees set birth_month=null, birth_day=null where id in ($1,$2)", [ana, carla]);

  /* ───────── horarios por defecto (relleno de la migración 11) ───────── */
  console.log("\n— Horarios por defecto —");
  const mig = readFileSync(new URL("20261006000011_simultaneous_birthdays_schedules.sql", MIGRATIONS_DIR), "utf8");
  const backfill = mig.slice(mig.indexOf("-- ───────────── 4. Horarios por defecto"));
  const nuevaId = (await q("insert into employees (full_name, active, accepts_online_booking) values ('Sin Horario Test', true, true) returning id")).rows[0].id;
  const anaBefore = (await q("select count(*) from employee_schedules where employee_id=$1", [ana])).rows[0].count;
  await q(backfill);
  const hours = (await q("select value from business_settings where key='hours'")).rows[0].value;
  const openDays = Object.entries(hours).filter(([, h]) => h && h.open && h.close);
  const got = (await q("select weekday, to_char(start_time,'HH24:MI') s, to_char(end_time,'HH24:MI') e from employee_schedules where employee_id=$1 order by weekday", [nuevaId])).rows;
  check("horarios por defecto: una especialista sin horario recibe el del negocio (días cerrados quedan libres)",
    got.length === openDays.length && openDays.every(([wd, h]) => got.some((g) => g.weekday === Number(wd) && g.s === h.open && g.e === h.close)));
  check("horarios por defecto: no toca a quien ya tiene horario", (await q("select count(*) from employee_schedules where employee_id=$1", [ana])).rows[0].count === anaBefore);
  await q(backfill);
  check("horarios por defecto: correrlo otra vez no duplica nada", (await q("select count(*) from employee_schedules where employee_id=$1", [nuevaId])).rows[0].count === String(openDays.length));

  /* ───────── nómina de pago ───────── */
  console.log("\n— Nómina de pago —");
  await asAdmin();
  const run1 = (await q("insert into payroll_runs (title, period_start, period_end) values ('Quincena de prueba','2026-09-01','2026-09-15') returning id, run_number, status")).rows[0];
  check("nómina: nace en borrador con número NOM-####", run1.status === "borrador" && /^NOM-\d{4}$/.test(run1.run_number));
  const pl = (employee, run, a, b, cols = "") => ["insert into payroll_lines (run_id, employee_id, employee_name, period_start, period_end" + (cols ? ", " + cols.split("=")[0] : "") + ") values ($1,$2,'E',$3::date,$4::date" + (cols ? ", " + cols.split("=")[1] : "") + ") returning id, net", [run, employee, a, b]];
  const l1 = (await q("insert into payroll_lines (run_id, employee_id, employee_name, period_start, period_end, commission, tips, base_salary, bonus, deductions) values ($1,$2,'Ana','2026-09-01','2026-09-15',3200.50,800,5000,500,1000.25) returning id, net", [run1.id, ana])).rows[0];
  check("nómina: neto = base + comisión + propinas + bonos − descuentos", Number(l1.net) === 8500.25, "neto " + l1.net);
  const run2 = (await q("insert into payroll_runs (title, period_start, period_end) values ('Solapada','2026-09-10','2026-09-20') returning id")).rows[0];
  await expectErr("nómina: no se le paga dos veces el mismo día a la misma especialista", ...pl(ana, run2.id, "2026-09-10", "2026-09-20"), "payroll_lines_no_double_pay");
  await q(...pl(carla, run2.id, "2026-09-10", "2026-09-20"));
  check("nómina: otra especialista sí puede estar en un período que se cruza", true);
  const run3 = (await q("insert into payroll_runs (title, period_start, period_end) values ('Siguiente quincena','2026-09-16','2026-09-30') returning id")).rows[0];
  await q(...pl(ana, run3.id, "2026-09-16", "2026-09-30"));
  check("nómina: períodos seguidos (1–15 y 16–30) no chocan", true);
  await expectErr("nómina: una especialista no se repite en la misma nómina", ...pl(ana, run1.id, "2026-09-01", "2026-09-15"), "payroll_lines_run_emp_uq");
  await expectErr("nómina: los montos no pueden ser negativos", "update payroll_lines set bonus=-1 where id=$1", [l1.id], "payroll_lines_amounts_ck");
  await expectErr("nómina: el período de una nómina no se puede cambiar", "update payroll_runs set period_end='2026-09-30' where id=$1", [run1.id], "payroll_period_locked");
  await expectErr("nómina: pagada exige fecha de pago", "update payroll_runs set status='pagada' where id=$1", [run1.id], "check constraint");
  await q("update payroll_runs set status='pagada', paid_on='2026-09-16', paid_method='Efectivo' where id=$1", [run1.id]);
  await expectErr("nómina pagada: no se edita un volante", "update payroll_lines set bonus=1 where id=$1", [l1.id], "payroll_paid");
  await expectErr("nómina pagada: no se borra un volante", "delete from payroll_lines where id=$1", [l1.id], "payroll_paid");
  await expectErr("nómina pagada: no se agregan volantes", ...pl(carla, run1.id, "2026-09-01", "2026-09-15"), "payroll_paid");
  await expectErr("nómina pagada: no se elimina", "delete from payroll_runs where id=$1", [run1.id], "payroll_paid");
  await expectErr("nómina pagada: no se vuelve a 'pagar' con otros datos", "update payroll_runs set paid_method='Cheque' where id=$1", [run1.id], "payroll_paid");
  await q("update payroll_runs set status='borrador', paid_on=null, paid_method=null where id=$1", [run1.id]);
  await q("update payroll_lines set bonus=700 where id=$1", [l1.id]);
  check("nómina reabierta: se puede corregir y el neto se recalcula solo", Number((await q("select net from payroll_lines where id=$1", [l1.id])).rows[0].net) === 8700.25);
  await q("delete from payroll_runs where id=$1", [run2.id]);
  check("nómina en borrador: al eliminarla se van sus volantes", (await q("select count(*) from payroll_lines where run_id=$1", [run2.id])).rows[0].count === "0");
  await expectErr("especialista con nómina: no se puede eliminar", "delete from employees where id=$1", [ana], "foreign key");
  check("nómina: queda en la auditoría", Number((await q("select count(*) from audit_logs where entity in ('payroll_runs','payroll_lines')")).rows[0].count) > 0);
  // permisos
  await asUser(uRecep);
  check("nómina: recepción NO la ve", (await q("select count(*) from payroll_runs")).rows[0].count === "0" && (await q("select count(*) from payroll_lines")).rows[0].count === "0");
  await expectErr("nómina: recepción NO puede crearla", "insert into payroll_runs (title, period_start, period_end) values ('x','2026-01-01','2026-01-02')", [], "row-level security");
  await asUser(uSpec);
  check("nómina: el especialista NO la ve", (await q("select count(*) from payroll_lines")).rows[0].count === "0");
  await asUser(uManager);
  check("nómina: gerente la ve", Number((await q("select count(*) from payroll_runs")).rows[0].count) >= 2);
  check("nómina: gerente puede crearla", (await rows("insert into payroll_runs (title, period_start, period_end) values ('Gerente','2026-01-01','2026-01-02')")) === 1);
  await asUser(uAdmin);
  check("nómina: super admin la ve", Number((await q("select count(*) from payroll_runs")).rows[0].count) >= 2);
  await asAnon();
  await expectErr("nómina: anon NO puede leerla", "select count(*) from payroll_runs", [], "permission denied");
  await asAdmin();

  /* ───────── caja: turnos, efectivo recibido y vuelto, entradas y salidas ───────── */
  console.log("\n— Caja —");
  await asAdmin();
  // Si la base ya tiene una caja abierta (uso real), se aparta dentro de esta transacción, que se revierte
  await q("delete from cash_movements");
  await q("delete from cash_sessions");
  const report = async (id) => (await q("select cash_session_report($1) r", [id])).rows[0].r;
  const expectedNow = async (id) => Number((await report(id)).totals.expected);
  check("caja: «Efectivo» es efectivo y tarjeta/transferencia no", (await q("select key from payment_methods where is_cash order by key")).rows.map((r) => r.key).join() === "efectivo");
  check("caja: la hora de cada pago es la hora real en que se registra (no la de inicio de la transacción)", await (async () => {
    const s0 = (await q("insert into sales (sale_number, subtotal, total) values ('T-CAJA-0', 100, 100) returning id")).rows[0].id;
    await q("insert into payments (sale_id, amount, method) values ($1, 10, 'efectivo')", [s0]);
    const ok = (await q("select paid_at > now() as ok from payments where sale_id=$1", [s0])).rows[0].ok;
    await q("delete from payments where sale_id=$1", [s0]); await q("delete from sales where id=$1", [s0]);
    return ok === true;
  })());

  // un cobro en efectivo ANTES de abrir la caja no entra al turno
  await asUser(uRecep);
  const qPre = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Antes de abrir", quantity: 1, unit_price: 250 }], payments: [{ method: "efectivo", amount: 250 }] })])).rows[0].r;
  await asUser(uSpec);
  await expectErr("caja: el especialista NO puede abrirla", "select open_cash_session(100)", [], "forbidden");
  await asUser(uRecep);
  await expectErr("caja: fondo inicial negativo se rechaza", "select open_cash_session(-1)", [], "invalid_amount");
  await expectErr("caja: no se puede mover dinero con la caja cerrada", "select add_cash_movement('salida', 'gasto', 10)", [], "cash_not_open");
  await expectErr("caja: no se puede cerrar si no hay caja abierta", "select close_cash_session(0)", [], "cash_not_open");
  const open = (await q("select open_cash_session(1000, '  Fondo del día  ') r")).rows[0].r;
  check("caja: abre con número CAJA-#### y fondo inicial", /^CAJA-\d{4}$/.test(open.number));
  await expectErr("caja: solo puede haber una abierta a la vez", "select open_cash_session(500)", [], "cash_already_open");
  await asAdmin();
  await expectErr("caja: tampoco se abre otra directamente (índice único)", "insert into cash_sessions (opening_amount) values (5)", [], "cash_sessions_one_open");
  check("caja: la nota de apertura se limpia", (await q("select opening_note from cash_sessions where id=$1", [open.id])).rows[0].opening_note === "Fondo del día");

  // ── cobros: efectivo con vuelto, tarjeta aparte, parcial
  await asUser(uRecep);
  const cashSale = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Servicio de uñas", quantity: 1, unit_price: 1700 }], payments: [{ method: "efectivo", amount: 1700, tendered: 2000 }] })])).rows[0].r;
  const cashPay = (await q("select id, amount, tendered from payments where sale_id=$1", [cashSale.sale_id])).rows[0];
  check("cobro: servicio de 1,700 pagado con 2,000 → queda cobrado 1,700 y se recibió 2,000 (vuelto 300)", Number(cashPay.amount) === 1700 && Number(cashPay.tendered) === 2000);
  check("cobro: la venta queda pagada", (await q("select payment_status from sales where id=$1", [cashSale.sale_id])).rows[0].payment_status === "pagado");
  await expectErr("cobro: recibir menos de lo cobrado se rechaza", "select create_quick_sale($1::jsonb)", [JSON.stringify({ items: [{ description: "X", quantity: 1, unit_price: 500 }], payments: [{ method: "efectivo", amount: 500, tendered: 400 }] })], "tendered_too_low");
  await expectErr("cobro: «recibido» no aplica a tarjeta o transferencia", "select create_quick_sale($1::jsonb)", [JSON.stringify({ items: [{ description: "X", quantity: 1, unit_price: 500 }], payments: [{ method: "tarjeta", amount: 500, tendered: 600 }] })], "tendered_not_cash");
  const cardSale = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Keratina", quantity: 1, unit_price: 800 }], payments: [{ method: "tarjeta", amount: 800, reference: "AUT-4455" }] })])).rows[0].r;
  check("cobro con tarjeta: queda registrado con su referencia y sin efectivo recibido", (await q("select reference, tendered from payments where sale_id=$1", [cardSale.sale_id])).rows[0].reference === "AUT-4455");
  const partial = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Gel", quantity: 1, unit_price: 500 }], payments: [{ method: "efectivo", amount: 300, tendered: 500 }] })])).rows[0].r;
  check("cobro parcial en efectivo con vuelto → venta 'parcial'", (await q("select payment_status from sales where id=$1", [partial.sale_id])).rows[0].payment_status === "parcial");
  await expectErr("cobro de saldo: recibido menor se rechaza", "select record_sale_payment($1, 200, 'efectivo', null, false, 150)", [partial.sale_id], "tendered_too_low");
  const restPay = (await q("select record_sale_payment($1, 200, 'efectivo', null, false, 200) r", [partial.sale_id])).rows[0].r;
  check("cobro de saldo exacto: venta pagada", Number(restPay.pending) === 0 && (await q("select payment_status from sales where id=$1", [partial.sale_id])).rows[0].payment_status === "pagado");
  await asAdmin();
  await expectErr("cobro: el efectivo recibido nunca es menor al cobrado (restricción)", "update payments set tendered = 1 where id=$1", [cashPay.id], "payments_tendered_ck");

  // ── cobro de una cita (antes de completarla) con producción para la especialista
  await q("update employees set commission_pct = 85 where id=$1", [ana]);
  const apCaja = (await q(...booking({ first_name: "Caja", last_name: "Cita", phone: "8095558801", employee_id: ana, source: "phone", start_time: iso(base + 400 * 36e5), services: [{ service_id: man }] }))).rows[0].r;
  await asUser(uRecep);
  await q("select record_payment($1, 600, 'efectivo', null, false, 1000)", [apCaja.id]);
  const apSale = (await q("select complete_appointment($1) r", [apCaja.id])).rows[0].r;
  check("cobro de cita: el pago hecho antes de completar pasa a la venta con su efectivo recibido", Number((await q("select tendered from payments where sale_id=$1", [apSale.sale_id])).rows[0].tendered) === 1000);
  await asAdmin();
  await q("update sales set completed_at = clock_timestamp() where id=$1", [apSale.sale_id]);
  await q("update sale_items set commission_pct = null where sale_id=$1", [apSale.sale_id]); // sin porcentaje propio del servicio: manda el de la especialista

  // ── reporte del turno
  let rep = await report(open.id);
  // efectivo = 1700 + 300 + 200 + 600 = 2800; no entra lo cobrado antes de abrir (250) ni la tarjeta (800)
  check("caja: efectivo cobrado = solo lo cobrado en efectivo DESPUÉS de abrir (no el de antes ni la tarjeta)", Number(rep.totals.cash_in) === 2800, "cash_in " + rep.totals.cash_in);
  check("caja: lo cobrado en efectivo antes de abrir la caja no aparece en el turno", rep.payments.every((p) => p.sale_id !== qPre.sale_id));
  check("caja: efectivo esperado = fondo + cobrado", Number(rep.totals.expected) === 3800 && Number(rep.totals.opening) === 1000);
  check("caja: el vuelto no cambia la caja (se cuenta lo cobrado, no lo recibido)", Number(rep.totals.cash_in) === 2800);
  const mTarjeta = rep.methods.find((m) => m.method === "tarjeta"), mEfectivo = rep.methods.find((m) => m.method === "efectivo");
  check("caja: por método — tarjeta aparte, sin sumarse al efectivo", mTarjeta && !mTarjeta.is_cash && Number(mTarjeta.total) === 800 && mEfectivo.is_cash && Number(mEfectivo.total) === 2800);
  check("caja: el reporte lista cada cobro con cliente/venta y lo recibido", rep.payments.length === 5 && rep.payments.some((p) => Number(p.tendered) === 2000 && /^GBC-/.test(p.sale_number)) && rep.payments.some((p) => p.client === "Caja Cita"));
  check("caja: ventas del turno", Number(rep.sales.count) === 4 && Number(rep.sales.total) === 3600);
  const prodAna = rep.production.find((p) => p.employee_id === ana);
  check("producción: Ana 600 → le corresponde el 85% (510) y 90 son del salón", prodAna && Number(prodAna.production) === 600 && Number(prodAna.earned) === 510 && Number(prodAna.services) === 1, JSON.stringify(prodAna));
  const prodNone = rep.production.find((p) => p.employee_id === null);
  check("producción: lo vendido sin especialista queda aparte y sin porcentaje", prodNone && Number(prodNone.production) === 3000 && Number(prodNone.no_pct) === 3000);
  // un servicio con su propio porcentaje manda sobre el de la especialista
  await q("update sale_items set commission_pct = 70 where sale_id=$1", [apSale.sale_id]);
  check("producción: el porcentaje propio del servicio manda sobre el de la especialista", Number((await report(open.id)).production.find((p) => p.employee_id === ana).earned) === 420);
  await q("update sale_items set commission_pct = null where sale_id=$1", [apSale.sale_id]);

  // ── entradas y salidas de efectivo
  await asUser(uRecep);
  const out1 = (await q("select add_cash_movement('salida', 'compra', 300, 'Esponjas y limas') r")).rows[0].r;
  check("salida: baja el efectivo esperado", Number(out1.expected) === 3500 && await expectedNow(open.id) === 3500);
  await expectErr("salida: a una especialista exige elegirla", "select add_cash_movement('salida', 'pago_especialista', 100)", [], "employee_required");
  await expectErr("salida: especialista que no existe", "select add_cash_movement('salida', 'pago_especialista', 100, null, gen_random_uuid())", [], "employee_required");
  await expectErr("salida «otro» exige explicar en qué", "select add_cash_movement('salida', 'otro', 100)", [], "description_required");
  await expectErr("salida: no puede ser mayor que el efectivo en caja", "select add_cash_movement('salida', 'retiro', 3500.01)", [], "insufficient_cash");
  await expectErr("movimiento: monto cero o negativo", "select add_cash_movement('salida', 'gasto', 0)", [], "invalid_amount");
  await expectErr("movimiento: categoría que no corresponde al tipo", "select add_cash_movement('entrada', 'gasto', 10)", [], "invalid_category");
  await expectErr("movimiento: tipo desconocido", "select add_cash_movement('prestamo', 'otro', 10, 'x')", [], "invalid_movement_kind");
  const outAna = (await q("select add_cash_movement('salida', 'pago_especialista', 510, 'Producción del día', $1) r", [ana])).rows[0].r;
  check("pago a especialista: baja la caja y queda con su nombre", Number(outAna.expected) === 2990 && (await q("select employee_name from cash_movements where id=$1", [outAna.id])).rows[0].employee_name === "Ana (demo)");
  const inn = (await q("select add_cash_movement('entrada', 'aporte', 200, 'Cambio menudo') r")).rows[0].r;
  check("entrada: sube la caja", Number(inn.expected) === 3190);
  rep = await report(open.id);
  check("reporte: suma entradas y salidas del turno", Number(rep.totals.salidas) === 810 && Number(rep.totals.entradas) === 200 && rep.movements.length === 3);
  check("producción: lo entregado a la especialista desde la caja aparece en su fila", Number(rep.production.find((p) => p.employee_id === ana).paid_out) === 510);
  await expectErr("anular un movimiento: recepción NO puede", "select void_cash_movement($1, 'error')", [out1.id], "forbidden");
  await asUser(uManager);
  await expectErr("anular un movimiento: exige motivo", "select void_cash_movement($1, ' ')", [out1.id], "reason_required");
  await q("select add_cash_movement('salida', 'retiro', 3100, 'Retiro de prueba')");
  await expectErr("anular una entrada que dejaría la caja en negativo se rechaza", "select void_cash_movement($1, 'x')", [inn.id], "insufficient_cash");
  const anuladoRetiro = (await q("select id from cash_movements where description='Retiro de prueba'")).rows[0].id;
  const v1 = (await q("select void_cash_movement($1, 'Se registró dos veces') r", [anuladoRetiro])).rows[0].r;
  check("anular una salida devuelve el dinero a la caja", Number(v1.expected) === 3190 && await expectedNow(open.id) === 3190);
  await expectErr("un movimiento no se anula dos veces", "select void_cash_movement($1, 'otra vez')", [anuladoRetiro], "cash_movement_voided");
  check("el movimiento anulado se queda en la lista con su motivo", (await report(open.id)).movements.some((m) => m.id === anuladoRetiro && m.void_reason === "Se registró dos veces"));
  await asAdmin();
  await expectErr("movimientos: nadie cambia el monto después", "update cash_movements set amount = 1 where id=$1", [out1.id], "cash_movement_locked");

  // ── reembolsos: el efectivo devuelto sale de la caja del momento; lo de tarjeta no toca la caja
  await asUser(uManager);
  const before = await expectedNow(open.id);
  await q("select refund_payment($1)", [(await q("select id from payments where sale_id=$1 and amount=200", [partial.sale_id])).rows[0].id]);
  check("reembolso en efectivo: baja la caja y guarda cuándo se devolvió", await expectedNow(open.id) === before - 200 && (await q("select refunded_at from payments where sale_id=$1 and amount=200", [partial.sale_id])).rows[0].refunded_at !== null);
  rep = await report(open.id);
  check("reembolso: el cobro sigue en el reporte marcado como reembolsado en el turno", rep.payments.some((p) => Number(p.amount) === 200 && p.status === "reembolsado" && p.refunded_in_turn === true) && Number(rep.totals.cash_refunds) === 200);
  const beforeCard = await expectedNow(open.id);
  await q("select void_sale($1, 'Cliente canceló')", [cardSale.sale_id]);
  check("anular una venta pagada con tarjeta no mueve el efectivo de la caja", await expectedNow(open.id) === beforeCard);
  check("anular venta: los cobros quedan con la hora del reembolso", (await q("select refunded_at from payments where sale_id=$1", [cardSale.sale_id])).rows[0].refunded_at !== null);
  rep = await report(open.id);
  check("producción: las ventas anuladas ya no cuentan", Number(rep.production.find((p) => p.employee_id === null).production) === 2200);

  // ── cierre
  await asUser(uRecep);
  const expectedClose = await expectedNow(open.id);
  await expectErr("cierre: el efectivo contado no puede ser negativo", "select close_cash_session(-5)", [], "invalid_amount");
  await expectErr("cierre: si hay diferencia, la nota es obligatoria", "select close_cash_session($1)", [expectedClose - 25], "difference_note_required");
  await expectErr("cierre: la nota en blanco no cuenta", "select close_cash_session($1, '   ')", [expectedClose + 10], "difference_note_required");
  const closed = (await q("select close_cash_session($1, 'Faltaron 25 pesos del cambio') r", [expectedClose - 25])).rows[0].r;
  check("cierre: guarda lo esperado, lo contado y la diferencia (faltante)", Number(closed.expected) === expectedClose && Number(closed.difference) === -25);
  const cs = (await q("select closed_at, closed_by, expected_cash, counted_cash, difference, closing_note, report is not null has_report from cash_sessions where id=$1", [open.id])).rows[0];
  check("cierre: queda cerrada con quién la cerró y una foto del reporte", cs.closed_at && cs.closed_by === uRecep && cs.has_report && cs.closing_note.startsWith("Faltaron"));
  await expectErr("cierre: no se cierra dos veces", "select close_cash_session(1)", [], "cash_not_open");
  await expectErr("cierre: ya no se mueve dinero en un turno cerrado", "select add_cash_movement('salida', 'gasto', 1)", [], "cash_not_open");
  await asAdmin();
  await expectErr("cierre: un turno cerrado no se modifica directamente", "update cash_sessions set counted_cash = 1 where id=$1", [open.id], "cash_session_closed");
  await expectErr("cierre: tampoco se le agregan movimientos por la puerta de atrás", "insert into cash_movements (session_id, kind, category, amount) values ($1, 'salida', 'gasto', 1)", [open.id], "cash_session_closed");
  await asUser(uManager);
  await expectErr("cierre: ni se anulan movimientos de un turno cerrado", "select void_cash_movement($1, 'x')", [out1.id], "cash_session_closed");
  // la foto del cierre no cambia por lo que pase después
  const snap = JSON.stringify((await report(open.id)).totals);
  await asUser(uRecep);
  await q("select create_quick_sale($1::jsonb)", [JSON.stringify({ items: [{ description: "Cobro con la caja cerrada", quantity: 1, unit_price: 100 }], payments: [{ method: "efectivo", amount: 100 }] })]);
  await asUser(uManager);
  check("cierre: el reporte guardado no cambia con cobros posteriores", JSON.stringify((await report(open.id)).totals) === snap);

  // ── reabrir
  await asUser(uRecep);
  await expectErr("reabrir: recepción NO puede", "select reopen_cash_session($1, 'x')", [open.id], "forbidden");
  await asUser(uManager);
  await expectErr("reabrir: exige motivo", "select reopen_cash_session($1, '')", [open.id], "reason_required");
  const ro = (await q("select reopen_cash_session($1, 'Contó mal') r", [open.id])).rows[0].r;
  const rs = (await q("select closed_at, counted_cash, report from cash_sessions where id=$1", [open.id])).rows[0];
  check("reabrir: vuelve a estar abierta, sin cierre ni foto", ro.number === open.number && rs.closed_at === null && rs.counted_cash === null && rs.report === null);
  check("reabrir: queda en la auditoría con el motivo", (await q("select count(*) from audit_logs where action='reopen_cash_session' and after_data->>'reason'='Contó mal'")).rows[0].count === "1");
  // al reabrir, lo cobrado en efectivo mientras estuvo cerrada (100) vuelve a contar: ese dinero sí estuvo en la caja
  const exp2 = await expectedNow(open.id);
  check("reabrir: el efectivo cobrado mientras estuvo cerrada vuelve a contar", exp2 === expectedClose + 100);
  const exact = (await q("select close_cash_session($1) r", [exp2])).rows[0].r;
  check("cierre exacto: diferencia 0 y no pide nota", Number(exact.difference) === 0);
  const rep1 = JSON.stringify((await report(open.id)).totals);

  // ── dos turnos seguidos no se cuentan dos veces
  await asUser(uRecep);
  const open2 = (await q("select open_cash_session($1) r", [exp2])).rows[0].r;
  await asUser(uManager);
  await expectErr("reabrir: no se puede si hay otra caja abierta", "select reopen_cash_session($1, 'x')", [open.id], "cash_already_open");
  await asUser(uRecep);
  const s2 = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Turno 2", quantity: 1, unit_price: 400 }], payments: [{ method: "efectivo", amount: 400, tendered: 500 }] })])).rows[0].r;
  const rep2 = await report(open2.id);
  check("dos turnos: el segundo solo cuenta sus propios cobros", Number(rep2.totals.cash_in) === 400 && Number(rep2.totals.expected) === exp2 + 400 && rep2.payments.length === 1 && rep2.payments[0].sale_id === s2.sale_id);
  check("dos turnos: el primero sigue igual", JSON.stringify((await report(open.id)).totals) === rep1);
  // un reembolso de un cobro del turno anterior sale de la caja de HOY
  await asUser(uManager);
  await q("select refund_payment($1)", [cashPay.id]);
  const rep2b = await report(open2.id);
  check("dos turnos: el efectivo devuelto hoy de un cobro de ayer sale de la caja de hoy", Number(rep2b.totals.cash_refunds) === 1700 && Number(rep2b.totals.expected) === exp2 + 400 - 1700);
  check("dos turnos: y no cambia el turno de ayer", JSON.stringify((await report(open.id)).totals) === rep1);
  await q("select add_cash_movement('salida', 'retiro', 100, 'Para el banco')");
  await q("select close_cash_session($1)", [await expectedNow(open2.id)]);
  await expectErr("reabrir: solo el último turno", "select reopen_cash_session($1, 'x')", [open.id], "cash_not_latest");

  // ── efectivo cobrado fuera de todo turno: se avisa (no se pierde)
  await asUser(uRecep);
  const orphan = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ items: [{ description: "Con la caja cerrada", quantity: 1, unit_price: 350 }], payments: [{ method: "efectivo", amount: 350 }] })])).rows[0].r;
  const un = (await q("select cash_unassigned() r")).rows[0].r;
  check("caja: el efectivo cobrado con la caja cerrada (y ya usándola) se avisa", Number(un.count) >= 1 && un.items.some((i) => i.sale_id === orphan.sale_id && Number(i.amount) === 350));
  check("caja: lo cobrado antes del primer turno o dentro de un turno NO se marca como suelto", !un.items.some((i) => i.sale_id === qPre.sale_id || i.sale_id === cashSale.sale_id || i.sale_id === s2.sale_id));
  await asUser(uSpec);
  await expectErr("caja: el especialista NO pide el efectivo suelto", "select cash_unassigned()", [], "forbidden");
  await asUser(uRecep);
  // ── permisos y datos
  await asUser(uSpec);
  check("caja: el especialista NO ve turnos ni movimientos", (await q("select count(*) from cash_sessions")).rows[0].count === "0" && (await q("select count(*) from cash_movements")).rows[0].count === "0");
  await expectErr("caja: el especialista NO pide el reporte", "select cash_session_report($1)", [open.id], "forbidden");
  await asUser(uRecep);
  check("caja: recepción sí ve los turnos", Number((await q("select count(*) from cash_sessions")).rows[0].count) === 2);
  await expectErr("caja: nadie escribe las tablas directamente", "insert into cash_movements (session_id, kind, category, amount) values ($1, 'salida', 'gasto', 1)", [open2.id], "permission denied");
  await expectErr("caja: nadie edita los turnos directamente", "update cash_sessions set opening_amount = 9 where id=$1", [open2.id], "permission denied");
  await asAnon();
  await expectErr("caja: anon NO puede leerla", "select count(*) from cash_sessions", [], "permission denied");
  await expectErr("caja: anon NO puede abrirla", "select open_cash_session(1)", [], "permission denied");
  await asAdmin();
  check("caja: movimientos y aperturas/cierres quedan en la auditoría", Number((await q("select count(*) from audit_logs where action in ('open_cash_session','close_cash_session')")).rows[0].count) >= 3
    && Number((await q("select count(*) from audit_logs where entity='cash_movements'")).rows[0].count) >= 4);

  // ── borrar usuarios y especialistas no se queda atorado por el historial de caja
  const tmpEmp = (await q("insert into employees (full_name, is_demo) values ('Temp Caja', false) returning id")).rows[0].id;
  const tmpUser = await mk("tmpcaja", "receptionist");
  await asUser(uManager);
  // el turno 2 sigue abierto o cerrado según la prueba anterior: se usa el abierto, o uno nuevo
  const openNow = (await q("select id from cash_sessions where closed_at is null")).rows[0];
  let sid = openNow?.id;
  if (!sid) { sid = (await q("select open_cash_session(2000) r")).rows[0].r.id; }
  await q("select add_cash_movement('salida', 'propina', 50, null, $1)", [tmpEmp]);
  await asAdmin();
  await q("delete from employees where id=$1", [tmpEmp]);
  check("caja: eliminar una especialista deja el movimiento con su nombre", (await q("select employee_id, employee_name from cash_movements where employee_name='Temp Caja'")).rows[0].employee_id === null);
  await q("update cash_sessions set opened_by=$1 where id=$2", [tmpUser, sid]);
  await q("delete from auth.users where id=$1", [tmpUser]);
  check("caja: eliminar a quien abrió o registró no se atora", true);

  /* ───────── número de especialista ───────── */
  console.log("\n— Número de especialista —");
  await asAdmin();
  // Números libres de esta base (en la real las especialistas ya usan algunos, p. ej. el 00): se eligen dinámicamente
  const free = (await q("select g from generate_series(0, 99) g where g not in (select employee_number from employees where employee_number is not null) order by g desc limit 3")).rows.map((r) => r.g);
  const [nA, nB, nC] = free; // tres números libres distintos
  await q("insert into employees (full_name, employee_number, is_demo) values ('Num A', $1, false)", [nA]);
  check("número: se guarda en la ficha", (await q("select employee_number from employees where full_name='Num A'")).rows[0].employee_number === nA);
  await expectErr("número: no se repite entre especialistas", "insert into employees (full_name, employee_number) values ('Num B', $1)", [nA], "employees_number_uidx");
  await expectErr("número: solo de 0 a 99", "insert into employees (full_name, employee_number) values ('Num C', 100)", [], "employees_number_ck");
  await expectErr("número: no puede ser negativo", "insert into employees (full_name, employee_number) values ('Num D', -1)", [], "employees_number_ck");
  await q("insert into employees (full_name) values ('Sin número 1'), ('Sin número 2')");
  check("número: es opcional (varias especialistas pueden no tener)", (await q("select count(*) from employees where full_name like 'Sin número %' and employee_number is null")).rows[0].count === "2");
  await q("insert into employees (full_name, employee_number, is_demo) values ('Otro', $1, false)", [nB]);
  check("número: dos especialistas con números distintos conviven", (await q("select count(distinct employee_number) c from employees where full_name in ('Num A', 'Otro')")).rows[0].c === "2");
  if ((await q("select count(*) c from employees where employee_number = 0")).rows[0].c === "0") {
    await q("insert into employees (full_name, employee_number, is_demo) values ('Cero', 0, false)");
    check("número: el 00 es válido", (await q("select employee_number from employees where full_name='Cero'")).rows[0].employee_number === 0);
  } else check("número: el 00 es válido (ya lo usa una especialista)", (await q("select count(*) c from employees where employee_number = 0")).rows[0].c === "1");
  void nC;
  await asAnon();
  await expectErr("número: la página pública NO lo puede leer", "select employee_number from employees", [], "permission denied");
  await asUser(uManager);
  check("número: el gerente sí lo ve", (await q("select employee_number from employees where full_name='Num A'")).rows[0].employee_number === nA);
  await asAdmin();

  /* ───────── la propina no entra en la venta ───────── */
  console.log("\n— Propina fuera de la venta —");
  await asAdmin();
  const apTip = (await q(...booking({ first_name: "Propina", last_name: "Cita", phone: "8095558901", employee_id: ana, source: "phone", start_time: iso(base + 500 * 36e5), services: [{ service_id: man }] }))).rows[0].r;
  await asUser(uRecep);
  const tipLine = (await q("select id from appointment_services where appointment_id=$1", [apTip.id])).rows[0].id;
  const updTip = (await q("select update_appointment($1, $2::jsonb) r", [apTip.id, JSON.stringify({ discount: 50, tip: 200, lines: [{ id: tipLine }] })])).rows[0].r;
  check("propina: el total de la cita es servicios − descuento (600 − 50), sin la propina", Number(updTip.total) === 550, "total " + updTip.total);
  const apRow = (await q("select estimated_total, tip from appointments where id=$1", [apTip.id])).rows[0];
  check("propina: la cita guarda la propina aparte", Number(apRow.estimated_total) === 550 && Number(apRow.tip) === 200);
  await q("select record_payment($1, 550, 'tarjeta')", [apTip.id]);
  await expectErr("propina: no se cobra como parte de la venta (550 + 200 es sobrepago)", "select record_payment($1, 200, 'tarjeta')", [apTip.id], "overpayment");
  const saleTip = (await q("select complete_appointment($1) r", [apTip.id])).rows[0].r;
  const stRow = (await q("select subtotal, discount, tip, total, payment_status from sales where id=$1", [saleTip.sale_id])).rows[0];
  check("propina: la venta queda en 550 (600 − 50) y la propina de 200 aparte", Number(stRow.total) === 550 && Number(stRow.tip) === 200 && Number(stRow.subtotal) === 600 && Number(stRow.discount) === 50);
  check("propina: cobrado el total sin la propina, la venta está pagada", stRow.payment_status === "pagado");
  check("propina: el total final de la cita tampoco la incluye", Number((await q("select final_total from appointments where id=$1", [apTip.id])).rows[0].final_total) === 550);
  const qsTip = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ tip: 100, items: [{ description: "Producto", quantity: 1, unit_price: 1000 }], payments: [{ method: "tarjeta", amount: 1000 }] })])).rows[0].r;
  const qsRow = (await q("select total, tip, payment_status from sales where id=$1", [qsTip.sale_id])).rows[0];
  check("propina: venta de mostrador de 1,000 con propina de 100 → total 1,000 y pagada", Number(qsRow.total) === 1000 && Number(qsRow.tip) === 100 && qsRow.payment_status === "pagado");
  await expectErr("propina: en la venta de mostrador tampoco se cobra como parte de la venta", "select create_quick_sale($1::jsonb)", [JSON.stringify({ tip: 100, items: [{ description: "Producto", quantity: 1, unit_price: 1000 }], payments: [{ method: "tarjeta", amount: 1100 }] })], "overpayment");
  // ventas anteriores a este cambio (la propina estaba dentro del total): se corrigen y no se vuelven a tocar
  await asAdmin();
  const legacy = async (n, sub, tip, paid, status = "pagado") => {
    const s = (await q("insert into sales (sale_number, subtotal, discount, tip, total, payment_status) values ($1,$2,0,$3,$4,$5) returning id", [n, sub, tip, sub + tip, status])).rows[0].id;
    if (paid) await q("insert into payments (sale_id, amount, method) values ($1,$2,'efectivo')", [s, paid]);
    return s;
  };
  const pl1 = await legacy("T-PROP-1", 800, 100, 900), pl2 = await legacy("T-PROP-2", 1000, 100, 600, "parcial"), pl3 = await legacy("T-PROP-3", 500, 0, 0, "pendiente");
  const pl4 = await legacy("T-PROP-4", 700, 50, 0, "reembolsado");
  await q("update sales set voided_at = now(), void_reason = 'prueba' where id=$1", [pl4]);
  const fixed = Number((await q("select _exclude_tips_from_totals() n")).rows[0].n);
  const tot = async (id) => (await q("select total, payment_status from sales where id=$1", [id])).rows[0];
  check("propina (ventas anteriores): el total deja de incluir la propina", fixed >= 3 && Number((await tot(pl1)).total) === 800 && Number((await tot(pl2)).total) === 1000 && Number((await tot(pl4)).total) === 700);
  check("propina (ventas anteriores): lo cobrado no se toca y el estado se recalcula", (await tot(pl1)).payment_status === "pagado" && (await tot(pl2)).payment_status === "parcial" && (await q("select sum(amount) s from payments where sale_id=$1", [pl1])).rows[0].s === "900.00");
  check("propina (ventas anteriores): una venta sin propina o anulada no cambia de estado", Number((await tot(pl3)).total) === 500 && (await tot(pl4)).payment_status === "reembolsado");
  check("propina (ventas anteriores): correrlo otra vez no vuelve a restar", Number((await q("select _exclude_tips_from_totals() n")).rows[0].n) === 0 && Number((await tot(pl1)).total) === 800);
  await asUser(uRecep);
  await expectErr("propina: la función de corrección no la puede llamar el personal", "select _exclude_tips_from_totals()", [], "permission denied");
  await asAdmin();

  /* ───────── inventario de productos ───────── */
  console.log("\n— Inventario —");
  await asUser(uManager);
  const supId = (await q("insert into supplies (name, unit, expected_services_per_unit) values ('Pintura de gel (prueba)', 'pote', 8) returning id")).rows[0].id;
  await q("insert into supply_services (supply_id, service_id) values ($1, $2)", [supId, man]);
  const lotId = (await q("insert into supply_lots (supply_id, received_on, quantity, unit_cost, supplier) values ($1, '2026-10-01', 10, 450, 'Proveedor X') returning id", [supId])).rows[0].id;
  check("inventario: el gerente crea productos, sus servicios y sus entradas", (await q("select count(*) c from supply_lots where supply_id=$1", [supId])).rows[0].c === "1");
  await q("update supply_lots set depleted_on = '2026-10-21' where id=$1", [lotId]);
  check("inventario: se marca cuándo se agotó", (await q("select depleted_on::text d from supply_lots where id=$1", [lotId])).rows[0].d === "2026-10-21");
  await expectErr("inventario: no se puede agotar antes de que llegara", "update supply_lots set depleted_on = '2026-09-30' where id=$1", [lotId], "supply_lots_depleted_ck");
  await expectErr("inventario: la cantidad debe ser mayor que 0", "insert into supply_lots (supply_id, received_on, quantity) values ($1, '2026-10-02', 0)", [supId], "check constraint");
  await expectErr("inventario: el costo no puede ser negativo", "insert into supply_lots (supply_id, received_on, quantity, unit_cost) values ($1, '2026-10-02', 1, -5)", [supId], "check constraint");
  await expectErr("inventario: la unidad es una sola palabra", "insert into supplies (name, unit) values ('Otro', 'dos palabras')", [], "check constraint");
  await expectErr("inventario: el rendimiento esperado debe ser mayor que 0", "insert into supplies (name, unit, expected_services_per_unit) values ('Otro', 'pote', 0)", [], "check constraint");
  await expectErr("inventario: el nombre no puede quedar vacío", "insert into supplies (name) values ('  ')", [], "check constraint");
  await expectErr("inventario: un servicio no se repite en el mismo producto", "insert into supply_services (supply_id, service_id) values ($1, $2)", [supId, man], "duplicate key");
  await asUser(uRecep);
  check("inventario: recepción NO ve productos ni entradas", (await q("select count(*) c from supplies")).rows[0].c === "0" && (await q("select count(*) c from supply_lots")).rows[0].c === "0" && (await q("select count(*) c from supply_services")).rows[0].c === "0");
  await expectErr("inventario: recepción NO puede crear productos", "insert into supplies (name) values ('Intruso')", [], "row-level security");
  await expectErr("inventario: recepción NO puede registrar entradas", "insert into supply_lots (supply_id, received_on, quantity) values ($1, '2026-10-02', 1)", [supId], "row-level security");
  await asUser(uSpec);
  check("inventario: el especialista NO lo ve", (await q("select count(*) c from supplies")).rows[0].c === "0");
  await asAnon();
  await expectErr("inventario: anon NO lo puede leer", "select count(*) from supplies", [], "permission denied");
  await asUser(uAdmin);
  check("inventario: el super administrador sí lo ve", (await q("select count(*) c from supplies where id=$1", [supId])).rows[0].c === "1");
  await asAdmin();
  check("inventario: cambios y altas quedan en la auditoría", Number((await q("select count(*) c from audit_logs where entity in ('supplies','supply_lots') and entity_id in ($1, $2)", [supId, lotId])).rows[0].c) >= 3);
  await q("delete from supplies where id=$1", [supId]);
  check("inventario: al borrar un producto se van sus entradas y servicios", (await q("select count(*) c from supply_lots where supply_id=$1", [supId])).rows[0].c === "0" && (await q("select count(*) c from supply_services where supply_id=$1", [supId])).rows[0].c === "0");

  /* ───────── nombre del cliente en la venta de mostrador y totales de la caja ───────── */
  console.log("\n— Nombre del cliente en la venta —");
  await asUser(uManager);
  let sesAbierta = (await q("select id from cash_sessions where closed_at is null")).rows[0];
  if (!sesAbierta) sesAbierta = (await q("select open_cash_session(0) r")).rows[0].r;
  const sesId = sesAbierta.id;
  await asUser(uRecep);
  const ventaNombre = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ customer_name: "  María Pérez  ", items: [{ description: "Producto", quantity: 1, unit_price: 500 }], payments: [{ method: "transferencia", amount: 500 }] })])).rows[0].r;
  check("nombre: la venta sin cliente registrado guarda el nombre escrito (sin espacios de más)", (await q("select customer_name n, client_id from sales where id=$1", [ventaNombre.sale_id])).rows[0].n === "María Pérez");
  await asUser(uManager);
  const repN0 = (await q("select cash_session_report($1) r", [sesId])).rows[0].r;
  const pay0 = repN0.payments.find((p) => p.sale_id === ventaNombre.sale_id);
  check("nombre: el movimiento de la caja muestra el nombre del cliente y la factura", pay0 && pay0.client === "María Pérez" && /^GBC-/.test(pay0.sale_number));
  const tm = repN0.methods.find((m) => m.method === "transferencia");
  check("nombre: lo cobrado por transferencia está en el reporte del turno (para el total cobrado)", tm && Number(tm.total) >= 500 && tm.is_cash === false);
  await asUser(uRecep);
  const ventaBlanco = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ customer_name: "   ", items: [{ description: "Producto", quantity: 1, unit_price: 100 }], payments: [{ method: "tarjeta", amount: 100 }] })])).rows[0].r;
  check("nombre: un nombre en blanco no se guarda", (await q("select customer_name n from sales where id=$1", [ventaBlanco.sale_id])).rows[0].n === null);
  const regCli = (await q("select id, first_name || ' ' || last_name nm from clients limit 1")).rows[0];
  const withCli = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ client_id: regCli.id, customer_name: "Otro Nombre", items: [{ description: "Producto", quantity: 1, unit_price: 100 }], payments: [{ method: "tarjeta", amount: 100 }] })])).rows[0].r;
  check("nombre: si hay cliente registrado manda su nombre y no se guarda el escrito", (await q("select customer_name n from sales where id=$1", [withCli.sale_id])).rows[0].n === null);
  await asUser(uManager);
  const repN1 = (await q("select cash_session_report($1) r", [sesId])).rows[0].r;
  check("nombre: con cliente registrado, la caja muestra el nombre del cliente", repN1.payments.find((p) => p.sale_id === withCli.sale_id)?.client === regCli.nm.trim());
  await asAdmin();
  await expectErr("nombre: no más de 80 letras", "update sales set customer_name = repeat('x', 81) where id=$1", [ventaNombre.sale_id], "sales_customer_name_ck");

  /* ───────── corregir el método de un cobro (una tarjeta que se guardó como efectivo) ───────── */
  console.log("\n— Corregir el método de un cobro —");
  await asUser(uRecep);
  const malCobro = (await q("select create_quick_sale($1::jsonb) r", [JSON.stringify({ customer_name: "Cobro mal registrado", items: [{ description: "Producto", quantity: 1, unit_price: 850 }], payments: [{ method: "efectivo", amount: 850, tendered: 1000 }] })])).rows[0].r;
  const malPago = (await q("select id from payments where sale_id=$1", [malCobro.sale_id])).rows[0].id;
  await asUser(uManager);
  const esperadoAntes = Number((await q("select cash_session_report($1) r", [sesId])).rows[0].r.totals.expected);
  await asUser(uRecep);
  await expectErr("método: recepción no puede cambiar el método de un cobro", "select change_payment_method($1, 'tarjeta')", [malPago], "forbidden");
  await asUser(uManager);
  await expectErr("método: el mismo método no se cambia", "select change_payment_method($1, 'efectivo')", [malPago], "same_method");
  await expectErr("método: un método que no existe se rechaza", "select change_payment_method($1, 'metodo_falso')", [malPago], "invalid_method");
  await expectErr("método: un cobro que no existe se rechaza", "select change_payment_method(gen_random_uuid(), 'tarjeta')", [], "payment_not_found");
  const cambio = (await q("select change_payment_method($1, 'tarjeta', '  Fue con tarjeta  ') r", [malPago])).rows[0].r;
  const trasCambio = (await q("select method, tendered from payments where id=$1", [malPago])).rows[0];
  check("método: el cobro en efectivo pasa a tarjeta y se borra el «recibido»", trasCambio.method === "tarjeta" && trasCambio.tendered === null && cambio.was_cash === true && cambio.is_cash === false);
  const repTarjeta = (await q("select cash_session_report($1) r", [sesId])).rows[0].r;
  check("método: el efectivo que debe haber baja lo mismo que el cobro", Math.abs(esperadoAntes - Number(repTarjeta.totals.expected) - 850) < 0.005);
  const pagoEnReporte = repTarjeta.payments.find((p) => p.id === malPago);
  check("método: el reporte de la caja lo muestra como tarjeta (cobrado aparte) con el nombre del cliente", pagoEnReporte?.method === "tarjeta" && pagoEnReporte?.is_cash === false && pagoEnReporte?.client === "Cobro mal registrado");
  const auditoria = (await q("select before_data b, after_data a from audit_logs where action='change_payment_method' and entity_id=$1", [malPago])).rows[0];
  check("método: queda en Auditoría con el método anterior, el nuevo y el motivo", auditoria && auditoria.b.method === "efectivo" && auditoria.a.method === "tarjeta" && auditoria.a.reason === "Fue con tarjeta");
  await q("select change_payment_method($1, 'efectivo')", [malPago]);
  const deVuelta = (await q("select method, tendered, amount from payments where id=$1", [malPago])).rows[0];
  check("método: de tarjeta a efectivo queda recibido exacto (sin vuelto)", deVuelta.method === "efectivo" && Number(deVuelta.tendered) === Number(deVuelta.amount));
  check("método: y el efectivo que debe haber vuelve a su valor", Math.abs(Number((await q("select cash_session_report($1) r", [sesId])).rows[0].r.totals.expected) - esperadoAntes) < 0.005);
  await q("select change_payment_method($1, 'tarjeta')", [malPago]);
  await q("select refund_payment($1)", [malPago]);
  await expectErr("método: un cobro reembolsado no se puede cambiar", "select change_payment_method($1, 'transferencia')", [malPago], "payment_not_paid");
  const otroPago = (await q("select id from payments where sale_id=$1 limit 1", [ventaNombre.sale_id])).rows[0].id;
  await q("select close_cash_session($1)", [Number((await q("select cash_session_report($1) r", [sesId])).rows[0].r.totals.expected)]);
  await expectErr("método: un cobro dentro de una caja ya cerrada no se puede cambiar", "select change_payment_method($1, 'tarjeta')", [otroPago], "payment_in_closed_cash");

  /* ───────── salidas de dinero con método de pago (efectivo o transferencia) y gastos del negocio ───────── */
  console.log("\n— Salidas de dinero: efectivo o transferencia —");
  await asAdmin();
  await q("delete from cash_movements");
  await q("delete from cash_sessions");
  await asUser(uRecep);
  const sM = (await q("select open_cash_session(1000, 'Salidas con método') r")).rows[0].r;
  const totalsOf = async (id) => (await report(id)).totals;
  // sin decir el método es efectivo (el código anterior, que no lo manda, sigue funcionando)
  const luz = (await q("select add_cash_movement('salida', 'luz', 300, 'Luz de octubre') r")).rows[0].r;
  check("salida sin decir el método: es efectivo y baja el efectivo que debe haber", Number(luz.expected) === 700 && (await q("select method from cash_movements where id=$1", [luz.id])).rows[0].method === "efectivo");
  // préstamo por transferencia: mucho más de lo que hay en la gaveta y no baja el efectivo
  const prest = (await q("select add_cash_movement('salida', 'prestamo', 50000, 'Cuota 4 del préstamo', null, 'transferencia') r")).rows[0].r;
  check("salida por transferencia: aunque sea mucho mayor que el efectivo de la caja, se anota y NO baja el efectivo", Number(prest.expected) === 700 && await expectedNow(sM.id) === 700);
  let tt = await totalsOf(sM.id);
  check("totales: «salidas» es solo efectivo (300) y «salidas_otros» lo pagado por transferencia (50,000)", Number(tt.salidas) === 300 && Number(tt.salidas_otros) === 50000 && Number(tt.expected) === 700);
  const repM = await report(sM.id);
  const mvP = repM.movements.find((m) => m.id === prest.id);
  check("reporte: cada movimiento dice cómo se pagó", mvP.method === "transferencia" && mvP.method_label === "Transferencia" && mvP.is_cash === false && repM.movements.find((m) => m.id === luz.id).is_cash === true);
  await expectErr("salida en efectivo mayor al efectivo de la caja: se sigue rechazando", "select add_cash_movement('salida', 'alquiler', 700.01)", [], "insufficient_cash");
  await expectErr("salida en efectivo diciendo el método: igual se rechaza", "select add_cash_movement('salida', 'alquiler', 700.01, null, null, 'efectivo')", [], "insufficient_cash");
  const alq = (await q("select add_cash_movement('salida', 'alquiler', 700.01, 'Alquiler del local', null, 'transferencia') r")).rows[0].r;
  check("la misma cantidad pagada por transferencia sí se anota (no toca la gaveta)", Number(alq.expected) === 700);
  await expectErr("método que no existe se rechaza", "select add_cash_movement('salida', 'luz', 10, null, null, 'metodo_falso')", [], "invalid_method");
  await asAdmin();
  await q("update payment_methods set active = false where key = 'tarjeta'");
  await asUser(uRecep);
  await expectErr("método desactivado se rechaza", "select add_cash_movement('salida', 'luz', 10, null, null, 'tarjeta')", [], "invalid_method");
  await asAdmin();
  await q("update payment_methods set active = true where key = 'tarjeta'");
  await asUser(uRecep);
  await expectErr("una entrada solo puede ser en efectivo", "select add_cash_movement('entrada', 'aporte', 10, null, null, 'transferencia')", [], "invalid_method");
  await expectErr("préstamo, luz… no son categorías de entrada", "select add_cash_movement('entrada', 'prestamo', 10)", [], "invalid_category");
  for (const cat of ["agua", "internet", "impuestos"]) await q("select add_cash_movement('salida', $1, 10, null, null, 'transferencia')", [cat]);
  check("categorías nuevas: agua, internet e impuestos se registran sin pedir detalle", (await q("select count(*) c from cash_movements where session_id=$1 and category in ('agua','internet','impuestos')", [sM.id])).rows[0].c === "3");
  await expectErr("pago a especialista por transferencia: sigue exigiendo elegirla", "select add_cash_movement('salida', 'pago_especialista', 100, null, null, 'transferencia')", [], "employee_required");
  const pagoT = (await q("select add_cash_movement('salida', 'pago_especialista', 800, 'Producción', $1, 'transferencia') r", [ana])).rows[0].r;
  check("pago a especialista por transferencia: cuenta como entregado y no baja la caja", Number(pagoT.expected) === 700 && Number((await report(sM.id)).production.find((p) => p.employee_id === ana).paid_out) === 800);
  // dentro de la base
  await asAdmin();
  const leg = (await q("insert into cash_movements (session_id, kind, category, amount) values ($1, 'salida', 'gasto', 5) returning id, method", [sM.id])).rows[0];
  check("un movimiento que no dice el método (como los de antes) queda como efectivo", leg.method === "efectivo");
  await q("delete from cash_movements where id=$1", [leg.id]);
  await expectErr("la base impide una categoría de salida en una entrada", "insert into cash_movements (session_id, kind, category, amount) values ($1, 'entrada', 'prestamo', 5)", [sM.id], "cash_movements_category_ck");
  await expectErr("el método de un movimiento tiene que existir", "insert into cash_movements (session_id, kind, category, amount, method) values ($1, 'salida', 'gasto', 5, 'inventado')", [sM.id], "cash_movements_method_fkey");
  await expectErr("el método de un movimiento no se cambia después", "update cash_movements set method = 'tarjeta' where id=$1", [luz.id], "cash_movement_locked");
  check("las salidas quedan en Auditoría con su método", (await q("select after_data->>'method' m from audit_logs where entity='cash_movements' and entity_id=$1 and action='insert'", [prest.id])).rows[0]?.m === "transferencia");
  // permisos
  await asUser(uSpec);
  await expectErr("el especialista NO registra salidas", "select add_cash_movement('salida', 'luz', 10, null, null, 'transferencia')", [], "forbidden");
  await asAnon();
  await expectErr("anon NO puede registrar salidas", "select add_cash_movement('salida', 'luz', 10)", [], "permission denied");
  // anular
  await asUser(uRecep);
  await expectErr("anular una salida: recepción NO puede", "select void_cash_movement($1, 'x')", [prest.id], "forbidden");
  await asUser(uManager);
  const vP = (await q("select void_cash_movement($1, 'Se pagó otro día') r", [prest.id])).rows[0].r;
  check("anular una salida pagada por transferencia no cambia el efectivo de la caja", Number(vP.expected) === 700 && await expectedNow(sM.id) === 700);
  tt = await totalsOf(sM.id);
  check("totales: lo anulado ya no cuenta en «salidas_otros»", Math.abs(Number(tt.salidas_otros) - 1530.01) < 0.005, "salidas_otros " + tt.salidas_otros); // 700.01 + 10 + 10 + 10 + 800
  const vL = (await q("select void_cash_movement($1, 'Se pagó con tarjeta') r", [luz.id])).rows[0].r;
  check("anular una salida en efectivo devuelve el dinero a la caja", Number(vL.expected) === 1000 && await expectedNow(sM.id) === 1000);
  // cierre: lo pagado por transferencia no entra al cuadre y la foto lo guarda
  await asUser(uRecep);
  const clM = (await q("select close_cash_session(1000) r")).rows[0].r;
  check("cierre: el efectivo esperado no cuenta lo pagado por transferencia (cuadra exacto)", Number(clM.expected) === 1000 && Number(clM.difference) === 0);
  const snapM = await report(sM.id);
  check("cierre: la foto guarda lo pagado aparte y cómo se pagó cada movimiento", Math.abs(Number(snapM.totals.salidas_otros) - 1530.01) < 0.005 && snapM.movements.length >= 7 && snapM.movements.every((m) => typeof m.method === "string" && typeof m.is_cash === "boolean"));
  // la migración se puede volver a ejecutar y la función sigue sirviendo
  await asAdmin();
  await q(readFileSync(new URL("20261104000022_salidas_con_metodo.sql", MIGRATIONS_DIR), "utf8"));
  await asUser(uRecep);
  const sM2 = (await q("select open_cash_session(500) r")).rows[0].r;
  const aguaRe = (await q("select add_cash_movement('salida', 'agua', 50) r")).rows[0].r;
  check("migración 22: se puede volver a ejecutar y registrar salidas sigue funcionando", Number(aguaRe.expected) === 450 && await expectedNow(sM2.id) === 450);
  await q("select close_cash_session(450)");

  /* ───────── nómina: seguro de salud (SFS 3.04 %) y AFP (2.87 %) ───────── */
  console.log("\n— Nómina: SFS y AFP —");
  await asAdmin();
  const empNew = (await q("insert into employees (full_name) values ('Con SFS') returning tss_withholding")).rows[0];
  check("especialista nueva: por defecto se le descuentan SFS y AFP", empNew.tss_withholding === true);
  await asAnon();
  await expectErr("SFS y AFP: la página pública NO lee la casilla de la ficha", "select tss_withholding from employees", [], "permission denied");
  await asAdmin();
  const runL = (await q("insert into payroll_runs (title, period_start, period_end) values ('Hecha como antes','2026-07-01','2026-07-15') returning id, sfs_pct, afp_pct")).rows[0];
  check("nómina hecha como antes (sin porcentajes): SFS y AFP en 0", Number(runL.sfs_pct) === 0 && Number(runL.afp_pct) === 0);
  const lOld = (await q("insert into payroll_lines (run_id, employee_id, employee_name, period_start, period_end, base_salary) values ($1,$2,'Antes','2026-07-01','2026-07-15',7000) returning net, sfs, afp, withhold_tss", [runL.id, ana])).rows[0];
  check("volante hecho como antes: sin retenciones y con el mismo neto", Number(lOld.net) === 7000 && Number(lOld.sfs) === 0 && Number(lOld.afp) === 0 && lOld.withhold_tss === false);
  const runN = (await q("insert into payroll_runs (title, period_start, period_end, sfs_pct, afp_pct) values ('Nueva con SFS y AFP','2026-08-01','2026-08-15',3.04,2.87) returning id, sfs_pct, afp_pct")).rows[0];
  check("nómina nueva: guarda los porcentajes con que se hizo", Number(runN.sfs_pct) === 3.04 && Number(runN.afp_pct) === 2.87);
  const lN = (await q("insert into payroll_lines (run_id, employee_id, employee_name, period_start, period_end, base_salary, withhold_tss, sfs, afp) values ($1,$2,'Quincena de 7,000','2026-08-01','2026-08-15',7000,true,212.80,200.90) returning id, net", [runN.id, ana])).rows[0];
  check("neto de una quincena de 7,000 con SFS 212.80 y AFP 200.90 = 6,586.30", Number(lN.net) === 6586.3, "neto " + lN.net);
  const lN2 = (await q("insert into payroll_lines (run_id, employee_id, employee_name, period_start, period_end, commission, tips, base_salary, bonus, deductions, withhold_tss, sfs, afp) values ($1,$2,'Con todo','2026-08-01','2026-08-15',1234.56,300,7000,500,100,true,250.33,236.33) returning id, net", [runN.id, carla])).rows[0];
  check("neto = base + comisión + propinas + bonos − descuentos − SFS − AFP", Number(lN2.net) === 8447.9, "neto " + lN2.net);
  await expectErr("SFS no puede ser negativo", "update payroll_lines set sfs = -1 where id=$1", [lN.id], "payroll_lines_sfs_check");
  await expectErr("AFP no puede ser negativo", "update payroll_lines set afp = -1 where id=$1", [lN.id], "payroll_lines_afp_check");
  await expectErr("el porcentaje de SFS es de 0 a 100", "update payroll_runs set sfs_pct = 101 where id=$1", [runN.id], "payroll_runs_sfs_pct_check");
  await expectErr("el porcentaje de AFP es de 0 a 100", "update payroll_runs set afp_pct = -1 where id=$1", [runN.id], "payroll_runs_afp_pct_check");
  await q("update payroll_runs set status='pagada', paid_on='2026-08-16', paid_method='Transferencia' where id=$1", [runN.id]);
  await expectErr("nómina pagada: SFS y AFP tampoco se tocan", "update payroll_lines set sfs = 1 where id=$1", [lN.id], "payroll_paid");
  check("nómina pagada: el neto guardado no cambia", Number((await q("select net from payroll_lines where id=$1", [lN.id])).rows[0].net) === 6586.3);
  await q("update payroll_runs set status='borrador', paid_on=null, paid_method=null where id=$1", [runN.id]);
  await q("update payroll_lines set sfs = 200, afp = 150 where id=$1", [lN.id]);
  check("nómina reabierta: SFS y AFP se corrigen y el neto se recalcula solo", Number((await q("select net from payroll_lines where id=$1", [lN.id])).rows[0].net) === 6650);
  await asUser(uRecep);
  check("SFS y AFP: recepción NO ve los volantes", (await q("select count(*) from payroll_lines")).rows[0].count === "0");
  await asUser(uManager);
  check("SFS y AFP: el gerente ve lo retenido", Math.abs(Number((await q("select sum(sfs) s from payroll_lines where run_id=$1", [runN.id])).rows[0].s) - 450.33) < 0.005);
  // la migración sobre una base que todavía tiene el neto viejo (sin SFS ni AFP): lo ya registrado conserva su neto
  await asAdmin();
  await q("alter table payroll_lines drop column net");
  await q("alter table payroll_lines add column net numeric(12,2) generated always as (base_salary + commission + tips + bonus - deductions) stored");
  const netosAntes = (await q("select id, net from payroll_lines where sfs = 0 and afp = 0 order by id")).rows;
  await q(readFileSync(new URL("20261104000023_nomina_sfs_afp.sql", MIGRATIONS_DIR), "utf8"));
  const netosDespues = (await q("select id, net from payroll_lines where sfs = 0 and afp = 0 order by id")).rows;
  check("migración 23: los volantes ya registrados conservan su neto al cambiar la fórmula", netosAntes.length >= 3 && JSON.stringify(netosAntes) === JSON.stringify(netosDespues), `${netosAntes.length} volantes`);
  check("migración 23: y desde entonces el neto resta SFS y AFP", Number((await q("select net from payroll_lines where id=$1", [lN2.id])).rows[0].net) === 8447.9 && Number((await q("select net from payroll_lines where id=$1", [lN.id])).rows[0].net) === 6650);
  await q(readFileSync(new URL("20261104000023_nomina_sfs_afp.sql", MIGRATIONS_DIR), "utf8"));
  check("migración 23: se puede volver a ejecutar sin perder datos", Number((await q("select net from payroll_lines where id=$1", [lN2.id])).rows[0].net) === 8447.9);

} catch (e) {
  console.error("ERROR inesperado:", e.message);
  fails++;
} finally {
  await q("rollback").catch(() => {});
  await c.end();
}
console.log(fails ? `\n${fails} fallo(s) de ${total}` : `\nTodo OK — ${total} verificaciones (transacción revertida)`);
process.exit(fails ? 1 : 0);
