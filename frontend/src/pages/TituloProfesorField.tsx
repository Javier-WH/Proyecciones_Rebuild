import React, { useEffect, useMemo, useState } from 'react';
import { apiFetch } from '../api/client.js';
import { ConfirmModal } from './ConfirmModal.js';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Plus,
  Save,
  Settings2,
  Trash2,
  XCircle,
} from 'lucide-react';

export interface TituloAcademico {
  id: number;
  nombre: string;
  abreviatura: string;
  activo: number;
}

interface EditableTitulo extends TituloAcademico {
  dirty?: boolean;
}

interface TituloProfesorFieldProps {
  value: number | '';
  onChange: (value: number | '') => void;
}

// Selector de título + gestor compacto del catálogo, embebido en el modal de
// profesor. Las altas/ediciones del catálogo se guardan de inmediato; la
// selección del título sí forma parte del formulario del profesor.
export const TituloProfesorField: React.FC<TituloProfesorFieldProps> = ({ value, onChange }) => {
  const [titulos, setTitulos] = useState<EditableTitulo[]>([]);
  const [loading, setLoading] = useState(false);
  const [gestionOpen, setGestionOpen] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [savingId, setSavingId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [creating, setCreating] = useState(false);
  const [nuevoNombre, setNuevoNombre] = useState('');
  const [nuevaAbreviatura, setNuevaAbreviatura] = useState('');
  const [borrandoTitulo, setBorrandoTitulo] = useState<EditableTitulo | null>(null);

  const fetchTitulos = async () => {
    setLoading(true);
    const res = await apiFetch<TituloAcademico[]>('/profesores/titulos?incluir_inactivos=1');
    if (res.success && res.data) {
      setTitulos(res.data);
    } else {
      setFeedback({ type: 'err', text: res.message || 'Error cargando títulos académicos.' });
    }
    setLoading(false);
  };

  useEffect(() => {
    fetchTitulos();
  }, []);

  // Solo los activos son asignables; el título actual se conserva visible
  // aunque haya sido desactivado después de asignarse.
  const opciones = useMemo(
    () => titulos.filter((t) => t.activo || t.id === value),
    [titulos, value]
  );

  const updateLocal = (id: number, patch: Partial<EditableTitulo>) => {
    setTitulos((prev) => prev.map((t) => (t.id === id ? { ...t, ...patch, dirty: true } : t)));
  };

  const evitarSubmitPadre = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') e.preventDefault();
  };

  const handleSave = async (t: EditableTitulo) => {
    setSavingId(t.id);
    setFeedback(null);
    const res = await apiFetch(`/profesores/titulos/${t.id}`, {
      method: 'PUT',
      body: JSON.stringify({
        nombre: t.nombre,
        abreviatura: t.abreviatura,
        activo: !!t.activo,
      }),
    });
    setSavingId(null);
    if (res.success) {
      setTitulos((prev) => prev.map((x) => (x.id === t.id ? { ...x, dirty: false } : x)));
      setFeedback({ type: 'ok', text: res.message || 'Título actualizado.' });
    } else {
      setFeedback({ type: 'err', text: res.message || 'Error actualizando título académico.' });
    }
  };

  const handleCreate = async () => {
    const nombre = nuevoNombre.trim();
    const abreviatura = nuevaAbreviatura.trim();
    if (!nombre || !abreviatura) {
      setFeedback({ type: 'err', text: 'Indique el nombre completo y la abreviatura del nuevo título.' });
      return;
    }
    setCreating(true);
    setFeedback(null);
    const res = await apiFetch<{ id: number }>('/profesores/titulos', {
      method: 'POST',
      body: JSON.stringify({ nombre, abreviatura }),
    });
    setCreating(false);
    if (res.success) {
      const nuevoId = res.data?.id;
      setNuevoNombre('');
      setNuevaAbreviatura('');
      await fetchTitulos();
      if (nuevoId) onChange(nuevoId);
      setFeedback({ type: 'ok', text: res.message || 'Título creado y seleccionado.' });
    } else {
      setFeedback({ type: 'err', text: res.message || 'Error creando título académico.' });
    }
  };

  const handleDelete = async (t: EditableTitulo) => {
    setBorrandoTitulo(null);
    setDeletingId(t.id);
    setFeedback(null);
    const res = await apiFetch<{ eliminado?: boolean; desactivado?: boolean }>(
      `/profesores/titulos/${t.id}`,
      { method: 'DELETE' }
    );
    setDeletingId(null);
    if (res.success) {
      if (res.data?.eliminado && value === t.id) onChange('');
      await fetchTitulos();
      setFeedback({ type: 'ok', text: res.message || 'Título actualizado.' });
    } else {
      setFeedback({ type: 'err', text: res.message || 'Error eliminando título académico.' });
    }
  };

  return (
    <div className="sm:col-span-2">
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <label className="block font-semibold text-slate-300 uppercase tracking-wider">
          Título Académico
        </label>
        <button
          type="button"
          onClick={() => setGestionOpen((v) => !v)}
          className="text-[10px] text-indigo-300 hover:text-indigo-200 font-semibold flex items-center gap-1 cursor-pointer"
        >
          <Settings2 className="w-3 h-3" />
          <span>Gestionar títulos</span>
          {gestionOpen ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>
      </div>

      <select
        value={value}
        onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))}
        className="w-full bg-slate-950 border border-slate-700/80 rounded-xl px-3.5 py-2.5 text-white text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none"
      >
        <option value="">Sin título</option>
        {opciones.map((t) => (
          <option key={t.id} value={t.id}>
            {t.abreviatura} — {t.nombre}{t.activo ? '' : ' (inactivo)'}
          </option>
        ))}
      </select>

      {gestionOpen && (
        <div className="mt-2 border border-slate-800 rounded-2xl p-3 bg-slate-950/60 space-y-3">
          {feedback && (
            <div
              className={`p-2.5 rounded-xl border flex items-center gap-2 text-[11px] ${
                feedback.type === 'ok'
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  : 'bg-red-500/10 border-red-500/30 text-red-300'
              }`}
            >
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>{feedback.text}</span>
            </div>
          )}

          {loading ? (
            <div className="py-4 text-center text-slate-400 flex justify-center items-center gap-2 text-[11px]">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-indigo-400" />
              <span>Cargando títulos...</span>
            </div>
          ) : (
            <div className="space-y-2 max-h-52 overflow-y-auto pr-1">
              {titulos.map((t) => (
                <div
                  key={t.id}
                  className={`bg-slate-900/70 border rounded-xl p-2 flex items-center gap-2 ${
                    t.activo ? 'border-slate-800' : 'border-slate-800/60 opacity-65'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => updateLocal(t.id, { activo: t.activo ? 0 : 1 })}
                    title={t.activo ? 'Desactivar' : 'Activar'}
                    className={`shrink-0 cursor-pointer ${t.activo ? 'text-emerald-400' : 'text-slate-600'}`}
                  >
                    {t.activo ? <CheckCircle2 className="w-4 h-4" /> : <XCircle className="w-4 h-4" />}
                  </button>

                  <input
                    type="text"
                    value={t.nombre}
                    onKeyDown={evitarSubmitPadre}
                    onChange={(e) => updateLocal(t.id, { nombre: e.target.value })}
                    placeholder="Nombre completo"
                    className="flex-1 min-w-0 bg-transparent border border-transparent hover:border-slate-700 focus:border-indigo-500 rounded-lg px-2 py-1.5 text-white font-semibold focus:outline-none"
                  />
                  <input
                    type="text"
                    value={t.abreviatura}
                    onKeyDown={evitarSubmitPadre}
                    onChange={(e) => updateLocal(t.id, { abreviatura: e.target.value })}
                    placeholder="Abrev."
                    maxLength={20}
                    className="w-20 bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-white text-center font-bold focus:ring-1 focus:ring-indigo-500 focus:outline-none"
                  />

                  <button
                    type="button"
                    onClick={() => handleSave(t)}
                    disabled={!t.dirty || savingId === t.id}
                    className="p-1.5 bg-indigo-600/20 hover:bg-indigo-600/40 border border-indigo-500/30 text-indigo-300 rounded-lg transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-default shrink-0"
                    title="Guardar cambios"
                  >
                    {savingId === t.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                  </button>
                  <button
                    type="button"
                    onClick={() => setBorrandoTitulo(t)}
                    disabled={deletingId === t.id}
                    className="p-1.5 bg-red-600/15 hover:bg-red-600/35 border border-red-500/30 text-red-400 rounded-lg transition-colors cursor-pointer disabled:opacity-30 disabled:cursor-default shrink-0"
                    title="Eliminar o desactivar título"
                  >
                    {deletingId === t.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  </button>
                </div>
              ))}
              {titulos.length === 0 && (
                <div className="py-3 text-center text-slate-500 text-[11px] italic">
                  No hay títulos registrados.
                </div>
              )}
            </div>
          )}

          <div className="border-t border-slate-800 pt-3">
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={nuevoNombre}
                onChange={(e) => setNuevoNombre(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleCreate();
                  }
                }}
                placeholder="Nuevo título (ej. Ingeniera)"
                maxLength={100}
                className="flex-1 min-w-0 bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-white text-xs focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
              <input
                type="text"
                value={nuevaAbreviatura}
                onChange={(e) => setNuevaAbreviatura(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    handleCreate();
                  }
                }}
                placeholder="Abrev."
                maxLength={20}
                className="w-20 bg-slate-950 border border-slate-700/80 rounded-xl px-3 py-2 text-white text-xs text-center focus:ring-2 focus:ring-indigo-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={handleCreate}
                disabled={creating}
                className="px-3 py-2 bg-indigo-600 hover:bg-indigo-500 text-white rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer shrink-0 disabled:opacity-50"
              >
                {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                <span>Agregar</span>
              </button>
            </div>
            <p className="text-[10px] text-slate-500 mt-1.5">
              En horarios y reportes se mostrará la abreviatura junto al nombre del profesor.
            </p>
          </div>
        </div>
      )}

      {borrandoTitulo && (
        <ConfirmModal
          titulo={`Eliminar título "${borrandoTitulo.nombre}"`}
          icono={<Trash2 className="w-5 h-5 text-red-400" />}
          danger
          confirmLabel="Eliminar"
          mensaje={`Se eliminará el título "${borrandoTitulo.nombre}" si no está en uso. Si hay profesores asignados, se desactivará para conservar su información.`}
          onConfirm={() => handleDelete(borrandoTitulo)}
          onCancel={() => setBorrandoTitulo(null)}
        />
      )}
    </div>
  );
};
