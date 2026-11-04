"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/Button";
import { addCashMovement } from "@/lib/actions/admin/cash";
import { categoriesFor, MOVE_HINT, MOVE_LABEL, needsDescription, needsEmployee, OUT_GROUPS, round2, type MoveCategory, type MoveKind } from "@/lib/domain/cash";
import { money } from "@/lib/format";
import { useAdmin } from "../AdminContext";
import { NumInput } from "../NumInput";
import { Alert } from "../primitives";
import { Modal, useToast } from "../overlay";
import u from "../ui.module.css";

export type MovementPreset = { category?: MoveCategory; employeeId?: string; amount?: number; description?: string };

/**
 * Registrar una salida (dinero que sale del negocio: préstamo, luz, compras, pago a una especialista…) o una entrada (dinero que se mete a la caja).
 * Una salida puede pagarse en efectivo (sale de la caja y no puede ser mayor que el efectivo que hay) o por transferencia u otro método
 * (queda anotada en el turno, pero no toca el efectivo de la caja). Una entrada es siempre en efectivo.
 */
export function MovementModal({ kind, expected, preset, onClose }: { kind: MoveKind; expected: number; preset?: MovementPreset; onClose: () => void }) {
  const { staff, paymentMethods } = useAdmin();
  const router = useRouter();
  const toast = useToast();
  const [busy, start] = useTransition();
  const cats = categoriesFor(kind);
  const [category, setCategory] = useState<MoveCategory>(preset?.category && cats.includes(preset.category) ? preset.category : cats[0]);
  const [employeeId, setEmployeeId] = useState(preset?.employeeId ?? "");
  const [amount, setAmount] = useState<number | null>(preset?.amount ?? null);
  const [description, setDescription] = useState(preset?.description ?? "");
  const cashMethod = paymentMethods.find((m) => m.isCash) ?? paymentMethods[0];
  const [method, setMethod] = useState(cashMethod.key);
  const [error, setError] = useState<string | null>(null);
  const out = kind === "salida";
  const chosen = paymentMethods.find((m) => m.key === method) ?? cashMethod;
  const fromCash = !out || chosen.isCash; // lo que sale (o entra) por la gaveta
  const after = round2(expected + (amount ?? 0) * (out ? -1 : 1));
  const people = staff.filter((s) => s.active);

  function submit() {
    setError(null);
    if (amount == null || amount <= 0) return setError("Escribe un monto mayor a 0.");
    if (out && fromCash && amount > expected + 0.004) return setError(`En la caja solo hay ${money(expected)}.`);
    if (needsEmployee(category) && !employeeId) return setError("Elige a la especialista.");
    if (needsDescription(category) && !description.trim()) return setError(out ? "Escribe en qué se usó el dinero." : "Escribe de dónde viene el dinero.");
    start(async () => {
      const r = await addCashMovement({ kind, category, amount, description: description.trim() || undefined, employeeId: needsEmployee(category) ? employeeId : null, method: out ? chosen.key : undefined });
      if (!r.ok) return setError(r.error);
      toast(out ? `Salida de ${money(amount)} registrada` : `Entrada de ${money(amount)} registrada`);
      router.refresh();
      onClose();
    });
  }

  return (
    <Modal open onClose={onClose} title={out ? "Salida de dinero" : "Entrada de efectivo"}>
      <form className={u.grid} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <p className={u.sub}>{out ? "Dinero que sale del negocio: préstamo, luz, compras, pagos al personal…" : "Dinero que se mete a la caja."} Ahora hay <strong>{money(expected)}</strong> en efectivo en la caja.</p>
        <div className={u.field}>
          <label htmlFor="mv-cat">{out ? "¿Para qué es?" : "¿De dónde viene?"}</label>
          <select id="mv-cat" value={category} onChange={(e) => setCategory(e.target.value as MoveCategory)}>
            {out
              ? OUT_GROUPS.map((g) => <optgroup key={g.label} label={g.label}>{g.items.map((c) => <option key={c} value={c}>{MOVE_LABEL[c]}</option>)}</optgroup>)
              : cats.map((c) => <option key={c} value={c}>{MOVE_LABEL[c]}</option>)}
          </select>
          {MOVE_HINT[category] && <span className={u.hint}>{MOVE_HINT[category]}</span>}
        </div>
        {out && (
          <div className={u.field}>
            <label htmlFor="mv-method">¿Cómo se pagó?</label>
            <select id="mv-method" value={method} onChange={(e) => setMethod(e.target.value)} aria-describedby="mv-method-hint">
              {paymentMethods.map((m) => <option key={m.key} value={m.key}>{m.label}</option>)}
            </select>
            <span id="mv-method-hint" className={u.hint}>{chosen.isCash ? "Sale del efectivo de la caja." : `Se paga con ${chosen.label.toLowerCase()}: queda anotado en el turno pero no baja el efectivo de la caja.`}</span>
          </div>
        )}
        {needsEmployee(category) && (
          <div className={u.field}>
            <label htmlFor="mv-emp">Especialista</label>
            <select id="mv-emp" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
              <option value="">Elegir…</option>
              {people.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </div>
        )}
        <div className={u.field}>
          <label htmlFor="mv-amount">Monto (RD$)</label>
          <NumInput id="mv-amount" min={0} value={amount} onValue={setAmount} />
        </div>
        <div className={u.field}>
          <label htmlFor="mv-desc">{needsDescription(category) ? "Detalle (obligatorio)" : "Detalle (opcional)"}</label>
          <input id="mv-desc" maxLength={200} value={description} onChange={(e) => setDescription(e.target.value)} placeholder={out ? "Ej.: cuota 4 del préstamo, luz de octubre" : "Ej.: cambio menudo"} />
        </div>
        {amount != null && amount > 0 && (
          <p className={u.sub} aria-live="polite">
            {fromCash
              ? <>Después de esto quedarían <strong>{money(Math.max(after, 0))}</strong> en caja.</>
              : <>No cambia el efectivo de la caja: siguen <strong>{money(expected)}</strong>.</>}
          </p>
        )}
        {error && <Alert>{error}</Alert>}
        <Button type="submit" block disabled={busy}>{busy ? "Registrando…" : out ? "Registrar salida" : "Registrar entrada"}</Button>
      </form>
    </Modal>
  );
}
