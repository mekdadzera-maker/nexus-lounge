import React, { useState, useEffect } from "react";
import { Tag, Plus, Trash2, Save, Loader2, X, Pencil } from "lucide-react";
import {
  getLocalPricingTiers,
  createLocalPricingTier,
  updateLocalPricingTier,
  deleteLocalPricingTier,
} from "@/lib/localSync";
import { useLang } from "@/lib/i18n";

const CATS = ["PS5", "Forza", "Billiards"];
const inputCls = "w-full rounded-lg border border-white/10 bg-white/5 px-2.5 py-2 text-sm text-white outline-none focus:border-blue-500";

export default function PricingPanel() {
  const { t } = useLang();
  const [tiers, setTiers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [adding, setAdding] = useState(false);
  const [editingTier, setEditingTier] = useState(null);
  const [confirmId, setConfirmId] = useState(null);

  const load = async () => {
    const data = await getLocalPricingTiers();
    setTiers(data || []);
    setLoading(false);
  };

  useEffect(() => { load(); }, []);

  const grouped = CATS.map((c) => ({
    category: c,
    rows: tiers.filter((r) => r.station_category === c),
  }));

  const saveRow = async (row) => {
    await updateLocalPricingTier(row);
    await load();
  };

  const deleteRow = async (id) => {
    await deleteLocalPricingTier(id);
    setConfirmId(null);
    await load();
  };

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 font-heading text-lg font-bold text-white">
          <Tag className="h-5 w-5 text-blue-400" />
          {t("admin.tab.pricing")}
        </h2>
        <button
          onClick={() => setAdding(true)}
          className="inline-flex items-center gap-1.5 rounded-xl bg-white px-4 py-2 text-sm font-semibold text-[#08080a]"
        >
          <Plus className="h-4 w-4" /> {t("adm.add")}
        </button>
      </div>

      {loading ? (
        <Loader2 className="h-6 w-6 animate-spin text-white/50" />
      ) : grouped.map((g) => (
        <div key={g.category} className="rounded-2xl border border-white/10 bg-white/5 p-5">
          <h3 className="mb-3 text-sm font-semibold uppercase tracking-wider text-blue-400">
            {t("adm.cat." + g.category)}
          </h3>
          <div className="space-y-2">
            {g.rows.map((r) => (
              <PricingRow
                key={r.id}
                tier={r}
                onSave={saveRow}
                onEdit={() => setEditingTier(r)}
                onDelete={() => setConfirmId(r.id)}
              />
            ))}
            {g.rows.length === 0 && (
              <p className="text-sm text-white/30">No pricing tiers yet.</p>
            )}
          </div>
        </div>
      ))}

      {adding && (
        <AddModal
          onClose={() => setAdding(false)}
          onCreated={() => { setAdding(false); load(); }}
        />
      )}

      {editingTier && (
        <EditModal
          tier={editingTier}
          onClose={() => setEditingTier(null)}
          onSave={async (row) => {
            await saveRow(row);
            setEditingTier(null);
          }}
        />
      )}

      {confirmId && (
        <ConfirmModal
          message={t("admin.confirmDelete")}
          onConfirm={() => deleteRow(confirmId)}
          onCancel={() => setConfirmId(null)}
        />
      )}
    </div>
  );
}

function PricingRow({ tier, onSave, onEdit, onDelete }) {
  const [row, setRow] = useState(tier);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setRow(tier);
  }, [tier]);

  const dirty =
    row.label !== tier.label ||
    String(row.price) !== String(tier.price);

  return (
    <div className="flex flex-col gap-2 sm:grid sm:grid-cols-12 sm:items-center">
      <input
        className={`${inputCls} sm:col-span-6`}
        value={row.label}
        onChange={(e) => setRow({ ...row, label: e.target.value })}
      />

      <div className="flex items-center gap-2 sm:col-span-6">
        <input
          className={`${inputCls} flex-1`}
          type="number"
          value={row.price}
          onChange={(e) => setRow({ ...row, price: e.target.value })}
        />

        <button
          onClick={() => {
            setSaving(true);
            onSave(row).finally(() => setSaving(false));
          }}
          disabled={!dirty || saving}
          title="Save name and price"
          className="shrink-0 rounded-lg p-2 text-emerald-400 hover:bg-white/10 disabled:opacity-30"
        >
          {saving
            ? <Loader2 className="h-4 w-4 animate-spin" />
            : <Save className="h-4 w-4" />}
        </button>

        <button
          onClick={onEdit}
          title="Edit pricing times"
          className="shrink-0 rounded-lg p-2 text-blue-400 hover:bg-blue-500/10"
        >
          <Pencil className="h-4 w-4" />
        </button>

        <button
          onClick={onDelete}
          title="Delete pricing tier"
          className="shrink-0 rounded-lg p-2 text-red-400 hover:bg-red-500/10"
        >
          <Trash2 className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}

function EditModal({ tier, onClose, onSave }) {
  const { t } = useLang();
  const [form, setForm] = useState({
    ...tier,
    start_time: tier.start_time || "",
    end_time: tier.end_time || "",
    duration_minutes: tier.duration_minutes || 60,
  });
  const [saving, setSaving] = useState(false);

  const save = async () => {
    if (!form.label.trim() || saving) return;

    setSaving(true);
    try {
      await onSave({
        ...form,
        price: Number(form.price) || 0,
        duration_minutes: Math.max(1, Number(form.duration_minutes) || 60),
        start_time: form.start_time || null,
        end_time: form.end_time || null,
      });
    } catch (error) {
      console.error("Pricing update failed:", error);
      alert("Could not update pricing locally.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#101012] p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-5 flex items-center justify-between">
          <h3 className="font-heading text-lg font-bold text-white">
            Edit pricing tier
          </h3>
          <button onClick={onClose} className="text-white/40 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-3">
          <label className="block space-y-1 text-xs text-white/60">
            Tier name
            <input
              className={inputCls}
              value={form.label}
              onChange={(e) => setForm({ ...form, label: e.target.value })}
            />
          </label>

          <label className="block space-y-1 text-xs text-white/60">
            Price (DA)
            <input
              type="number"
              min="0"
              className={inputCls}
              value={form.price}
              onChange={(e) => setForm({ ...form, price: e.target.value })}
            />
          </label>

          <label className="block space-y-1 text-xs text-white/60">
            Start time
            <input
              type="time"
              className={inputCls}
              value={form.start_time}
              onChange={(e) => setForm({ ...form, start_time: e.target.value })}
            />
          </label>

          <label className="block space-y-1 text-xs text-white/60">
            End time
            <input
              type="time"
              className={inputCls}
              value={form.end_time}
              onChange={(e) => setForm({ ...form, end_time: e.target.value })}
            />
          </label>

          <label className="block space-y-1 text-xs text-white/60">
            Session duration (minutes)
            <input
              type="number"
              min="1"
              className={inputCls}
              value={form.duration_minutes}
              onChange={(e) => setForm({ ...form, duration_minutes: Math.max(1, Number(e.target.value) || 1) })}
            />
          </label>
        </div>

        <button
          onClick={save}
          disabled={saving || !form.label.trim()}
          className="mt-5 w-full rounded-xl bg-white py-2.5 text-sm font-semibold text-[#08080a] disabled:opacity-50"
        >
          {saving
            ? <Loader2 className="mx-auto h-4 w-4 animate-spin" />
            : t("admin.save")}
        </button>
      </div>
    </div>
  );
}

function AddModal({ onClose, onCreated }) {
  const { t } = useLang();
  const [form, setForm] = useState({
    label: "",
    station_category: CATS[0],
    price: "",
    start_time: "",
    end_time: "",
    duration_minutes: 60,
  });
  const [saving, setSaving] = useState(false);

  const create = async () => {
    if (!form.label.trim() || saving) return;

    setSaving(true);
    try {
      await createLocalPricingTier({
        ...form,
        price: Number(form.price) || 0,
        duration_minutes: Math.max(1, Number(form.duration_minutes) || 60),
      });
      onCreated();
    } catch (error) {
      console.error("Pricing creation failed:", error);
      alert("Could not save pricing locally.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#101012] p-6"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-4 flex items-center justify-between">
          <h3 className="font-heading text-lg font-bold text-white">
            {t("adm.pr.addRate")}
          </h3>
          <button onClick={onClose} className="text-white/40 hover:text-white">
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-3">
          <input
            placeholder={t("adm.pr.namePh")}
            value={form.label}
            onChange={(e) => setForm({ ...form, label: e.target.value })}
            className={`${inputCls} px-3`}
          />

          <select
            value={form.station_category}
            onChange={(e) => setForm({ ...form, station_category: e.target.value })}
            className={`${inputCls} px-3`}
          >
            {CATS.map((c) => (
              <option key={c} value={c} className="bg-[#101012]">
                {t("adm.cat." + c)}
              </option>
            ))}
          </select>

          <input
            type="number"
            min="0"
            placeholder={t("adm.pr.pricePh")}
            value={form.price}
            onChange={(e) => setForm({ ...form, price: e.target.value })}
            className={`${inputCls} px-3`}
          />

          <label className="block space-y-1 text-xs text-white/60">
            Start time
            <input
              type="time"
              value={form.start_time}
              onChange={(e) => setForm({ ...form, start_time: e.target.value })}
              className={inputCls}
            />
          </label>

          <label className="block space-y-1 text-xs text-white/60">
            End time
            <input
              type="time"
              value={form.end_time}
              onChange={(e) => setForm({ ...form, end_time: e.target.value })}
              className={inputCls}
            />
          </label>

          <label className="block space-y-1 text-xs text-white/60">
            Session duration (minutes)
            <input
              type="number"
              min="1"
              value={form.duration_minutes}
              onChange={(e) => setForm({ ...form, duration_minutes: Math.max(1, Number(e.target.value) || 1) })}
              className={inputCls}
            />
          </label>
        </div>

        <button
          onClick={create}
          disabled={saving || !form.label.trim()}
          className="mt-5 w-full rounded-xl bg-white py-2.5 text-sm font-semibold text-[#08080a] disabled:opacity-50"
        >
          {saving
            ? <Loader2 className="mx-auto h-4 w-4 animate-spin" />
            : t("admin.save")}
        </button>
      </div>
    </div>
  );
}

export function ConfirmModal({ message, onConfirm, onCancel }) {
  const { t } = useLang();

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#101012] p-6 text-center"
        onClick={(e) => e.stopPropagation()}
      >
        <p className="text-sm text-white/80">{message}</p>
        <div className="mt-5 flex gap-2">
          <button
            onClick={onCancel}
            className="flex-1 rounded-xl border border-white/10 bg-white/5 py-2.5 text-sm font-medium text-white/70 hover:bg-white/10"
          >
            {t("admin.cancel")}
          </button>
          <button
            onClick={onConfirm}
            className="flex-1 rounded-xl bg-red-500 py-2.5 text-sm font-semibold text-white hover:bg-red-400"
          >
            {t("admin.delete")}
          </button>
        </div>
      </div>
    </div>
  );
}
