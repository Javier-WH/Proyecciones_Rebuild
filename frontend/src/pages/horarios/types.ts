import { MateriaAsignableRow } from '../AgregarMateriaModal.js';

export interface Turno {
  id: number;
  saga_id: number | null;
  nombre: string;
  dias_semana: string; // CSV 1=Lun..7=Dom
  activo: number;
  horas_jornada: number; // horas de clase semanales del turno (30 normal, 60 diurno)
  bloques: Bloque[];
}

export interface Bloque {
  id: number;
  turno_id: number;
  orden: number;
  hora_inicio: string; // 'HH:MM:SS'
  hora_fin: string;
  es_receso: number;
}

export interface Aula {
  id: number;
  codigo: string;
  nombre: string;
  capacidad: number;
  ubicacion: string | null;
  tipo: 'AULA_REGULAR' | 'LABORATORIO' | 'TALLER' | 'AUDITORIO' | 'INSTALACION_DEPORTIVA' | 'SALA_LECTURA';
  pnf_saga_id: number | null;
  pnf_nombre: string | null;
  activa: number;
  en_uso?: number;
  materias?: string[]; // materias preferidas del aula (por nombre)
}

// Normaliza nombre de materia para compararlo con las preferidas del aula
export const normMateria = (s: string | null | undefined): string =>
  String(s ?? '').trim().toUpperCase();

export interface HorarioEntry {
  id: number;
  periodo_academico: string;
  tipo_proyeccion: 'TRIMESTRAL' | 'SEMESTRAL';
  trimestre: number;
  materia_id: number;
  materia_nombre: string;
  horas_semanales: number;
  pnf_saga_id: number | null;
  trayecto_nombre: string | null; // 'Trayecto IV', 'Inicial'… (vistas por aula/profesor)
  seccion_id: number;
  seccion_nombre: string;
  turno_saga_id: number;
  turno_nombre: string;
  profesor_id: number | null;
  prof_nombres: string | null;
  prof_apellidos: string | null;
  prof_titulo_nombre?: string | null;
  prof_titulo_abreviatura?: string | null;
  prof_pnf_saga_id: number | null; // PNF del docente asignado (alcance del coordinador)
  dia_semana: number;
  bloque_id: number;
  aula_id: number;
  aula_codigo: string;
  aula_nombre: string;
  bloque_orden: number;
  hora_inicio: string;
  hora_fin: string;
  es_receso: number;
  turno_id: number;
  turno_bloque_nombre: string;
}

// Reglas configurables de generación automática
export interface HorarioConfig {
  min_horas_bloque: number;
  max_horas_dia: number;
  formato_12h?: boolean; // la BD siempre guarda 24h; esto solo cambia la vista
}

export interface SeccionRef {
  seccion_id: number;
  seccion_nombre: string;
  turno_saga_id: number;
  turno_nombre: string;
  pnf_saga_id?: number | null;
  pnf_nombre: string;
  proyeccion_nombre: string;
  trayecto_saga_id?: number;
  trayecto_nombre: string;
}

// Orden de trayectos: Inicial primero, luego I, II, III, IV, V.
// Fallback: saga_id (los IDs de SAGA suelen seguir ese orden), luego nombre.
export const ordenTrayecto = (
  nombre: string | null | undefined,
  sagaId?: number | null
): number => {
  const t = (nombre || '').toLowerCase();
  if (t.includes('inicial')) return 0;
  const romanos: Record<string, number> = { v: 5, iv: 4, iii: 3, ii: 2, i: 1 };
  const m = t.match(/\b(v|iv|iii|ii|i)\b/);
  if (m) return romanos[m[1]] ?? 99;
  return 50 + (sagaId ?? 999); // desconocidos al final, por saga_id
};

// Mensaje de conflicto para el punto rojo / panel de errores:
// `titulo` opcional se muestra en línea más grande, `texto` es la descripción.
export interface ErrorClase {
  titulo?: string;
  texto: string;
}

export const DIAS_NOMBRES = ['', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado', 'Domingo'];
export const DIAS_CORTOS = ['', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

// Paleta de colores por materia (estilo horario escolar)
const PALETA = [
  'bg-blue-500/15 border-blue-500/50 text-blue-200',
  'bg-emerald-500/15 border-emerald-500/50 text-emerald-200',
  'bg-violet-500/15 border-violet-500/50 text-violet-200',
  'bg-amber-500/15 border-amber-500/50 text-amber-200',
  'bg-rose-500/15 border-rose-500/50 text-rose-200',
  'bg-cyan-500/15 border-cyan-500/50 text-cyan-200',
  'bg-orange-500/15 border-orange-500/50 text-orange-200',
  'bg-fuchsia-500/15 border-fuchsia-500/50 text-fuchsia-200',
  'bg-teal-500/15 border-teal-500/50 text-teal-200',
  'bg-pink-500/15 border-pink-500/50 text-pink-200',
];
export const colorMateria = (id: number): string => PALETA[id % PALETA.length];

// Orden natural por nombre: "Aula 9" antes que "Aula 10"; desempate por código
export const sortAulas = (aulas: Aula[]): Aula[] =>
  [...aulas].sort(
    (a, b) =>
      a.nombre.localeCompare(b.nombre, 'es', { numeric: true, sensitivity: 'base' }) ||
      a.codigo.localeCompare(b.codigo, 'es', { numeric: true, sensitivity: 'base' })
  );

export const fmtHora = (h: string): string => h?.slice(0, 5) ?? '';

// Antepone 'PNF' solo si el nombre no lo trae ya (p. ej. 'P.N.F. en Informática')
export const pnfLabel = (nombre: string | null | undefined): string =>
  !nombre ? 'PNF —' : /\bp\.?\s?n\.?\s?f\.?\b/i.test(nombre) ? nombre : `PNF ${nombre}`;

export const minutos = (h: string): number => {
  const [hh, mm] = h.split(':').map(Number);
  return hh * 60 + mm;
};

export const traslapan = (i1: string, f1: string, i2: string, f2: string): boolean =>
  minutos(i1) < minutos(f2) && minutos(i2) < minutos(f1);

// ── Traslape lapso↔lapso ────────────────────────────────────────────────────
//   Total (conflicto real): T1↔S1, T3↔S2 y el mismo lapso.
//   Parcial (solo advertencia verde, se permite): T2↔S1, T2↔S2.
//   Sin relación: T1↔S2, T3↔S1, S1↔S2.

// ¿`e` es rival PARCIAL del lapso (tipo, n) que se está viendo?
export const esRivalParcial = (
  tipo: 'TRIMESTRAL' | 'SEMESTRAL' | string,
  n: number,
  e: { tipo_proyeccion: string; trimestre: number }
): boolean =>
  tipo === 'TRIMESTRAL'
    ? n === 2 && e.tipo_proyeccion === 'SEMESTRAL'
    : e.tipo_proyeccion === 'TRIMESTRAL' && e.trimestre === 2;

// ¿El par (a, b) cruza lapsos de traslape parcial? (T2 ↔ cualquier semestre)
export const esParParcial = (
  a: { tipo_proyeccion: string; trimestre: number },
  b: { tipo_proyeccion: string; trimestre: number }
): boolean =>
  (a.tipo_proyeccion === 'SEMESTRAL' && b.tipo_proyeccion === 'TRIMESTRAL' && b.trimestre === 2) ||
  (b.tipo_proyeccion === 'SEMESTRAL' && a.tipo_proyeccion === 'TRIMESTRAL' && a.trimestre === 2);

// Relación temporal entre los lapsos de dos entries:
//   'total'   — coexisten por completo: mismo lapso, T1↔S1, T3↔S2 → conflicto real.
//   'parcial' — T2↔S1 o T2↔S2 → se permite, solo advertencia verde.
//   'ninguna' — nunca coinciden en el tiempo (T1↔T2, T1↔T3, T2↔T3, T1↔S2,
//               T3↔S1, S1↔S2): no pueden chocar.
export const relacionLapsos = (
  a: { tipo_proyeccion: string; trimestre: number },
  b: { tipo_proyeccion: string; trimestre: number }
): 'total' | 'parcial' | 'ninguna' => {
  if (a.tipo_proyeccion === b.tipo_proyeccion)
    return a.trimestre === b.trimestre ? 'total' : 'ninguna';
  const s = a.tipo_proyeccion === 'SEMESTRAL' ? a : b;
  const t = a.tipo_proyeccion === 'TRIMESTRAL' ? a : b;
  if (t.trimestre === 2) return 'parcial';
  if (t.trimestre === 1 && s.trimestre === 1) return 'total';
  if (t.trimestre === 3 && s.trimestre === 2) return 'total';
  return 'ninguna';
};

// ── Formato de hora 12h/24h (la BD siempre guarda 24h) ──────────────────────
// 'HH:MM' 24h → 'h:MM AM/PM'
export const fmtHora12 = (h: string): string => {
  const [hh, mm] = (h ?? '').slice(0, 5).split(':');
  const n = Number(hh);
  if (Number.isNaN(n)) return h;
  const suf = n >= 12 ? 'PM' : 'AM';
  return `${n % 12 === 0 ? 12 : n % 12}:${mm ?? '00'} ${suf}`;
};

export const fmtHoraCfg = (h: string, usa12?: boolean): string =>
  usa12 ? fmtHora12(h) : fmtHora(h);

// Convierte las horas 'HH:MM' dentro de un texto (mensajes que vienen del backend)
export const formatearHorasEnTexto = (texto: string, usa12?: boolean): string =>
  !usa12 ? texto : texto.replace(/\b([01]?\d|2[0-3]):([0-5]\d)\b/g, (m) => fmtHora12(m));

// Descompone 'HH:MM' 24h en partes 12h (para editores con selector AM/PM)
export const hora12De = (h24: string): { hh: string; mm: string; pm: boolean } => {
  const [hh, mm] = (h24 ?? '').split(':');
  const n = Number(hh);
  if (hh === '' || Number.isNaN(n)) return { hh: hh ?? '', mm: mm ?? '', pm: false };
  return { hh: String(n % 12 === 0 ? 12 : n % 12), mm: mm ?? '00', pm: n >= 12 };
};

// hh (1-12) + mm + meridiem → 'HH:MM' 24h
export const a24 = (hh12: string, mm: string, pm: boolean): string => {
  const n = Number(hh12);
  if (hh12 === '' || Number.isNaN(n)) return `${hh12}:${mm}`;
  const h24 = pm ? (n === 12 ? 12 : n + 12) : n === 12 ? 0 : n;
  return `${String(h24).padStart(2, '0')}:${mm}`;
};

// Secciones únicas presentes en las filas de carga docente de un lapso
export function seccionesDe(rows: MateriaAsignableRow[]): SeccionRef[] {
  const map = new Map<number, SeccionRef>();
  for (const r of rows) {
    if (!map.has(r.seccion_id)) {
      map.set(r.seccion_id, {
        seccion_id: r.seccion_id,
        seccion_nombre: r.seccion_nombre,
        turno_saga_id: r.turno_saga_id ?? 0,
        turno_nombre: r.turno_nombre,
        pnf_saga_id: r.pnf_saga_id,
        pnf_nombre: r.pnf_nombre,
        proyeccion_nombre: r.proyeccion_nombre,
        trayecto_saga_id: r.trayecto_saga_id,
        trayecto_nombre: r.trayecto_nombre,
      });
    }
  }
  return [...map.values()].sort(
    (a, b) =>
      a.pnf_nombre.localeCompare(b.pnf_nombre) ||
      a.proyeccion_nombre.localeCompare(b.proyeccion_nombre) ||
      a.seccion_nombre.localeCompare(b.seccion_nombre)
  );
}
