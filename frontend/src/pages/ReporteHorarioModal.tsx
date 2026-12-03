import React, { useState, useMemo, useEffect, useRef } from 'react';
import ExcelJS from 'exceljs';
import {
  X,
  FileSpreadsheet,
  Printer,
  CalendarClock,
  Loader2,
  Building2,
  Users,
  UserPlus,
  AlertTriangle,
} from 'lucide-react';
import { apiFetch } from '../api/client.js';
import { useModalUx } from '../hooks/useModalUx.js';
import { usePnfColors } from '../context/PnfColorContext.js';
import { imprimirHtml } from '../utils/print.js';
import { logoDataUri, logoBase64 } from '../utils/logo.js';
import { getEncabezado, saveEncabezado } from '../utils/plantillas.js';
import { conTituloProfesor } from '../utils/profesorNombre.js';
import { MateriaAsignableRow, labelLapso } from './AgregarMateriaModal.js';
import { InputBusqueda } from './InputBusqueda.js';
import {
  HorarioEntry,
  SeccionRef,
  Turno,
  Aula,
  seccionesDe,
  DIAS_NOMBRES,
  fmtHoraCfg,
  minutos,
  traslapan,
  pnfLabel,
  ordenTrayecto,
} from './horarios/types.js';

interface ReporteHorarioModalProps {
  isOpen: boolean;
  onClose: () => void;
  periodo: string | null;
  periodoNombre?: string | null;
  lapsoActual: string; // 'TRIMESTRAL:1' — sus secciones vienen pre-marcadas
  lapsos: string[]; // todos los lapsos con carga docente ('TRIMESTRAL:1' … 'SEMESTRAL:2')
  rows: MateriaAsignableRow[];
  aulas: Aula[];
  turnos: Turno[];
  formato12?: boolean;
  // Modo docente: pre-selecciona este profesor en cada lapso y muestra solo el
  // grupo "Profesores" (las secciones/aulas ocultas producirían hojas parciales
  // porque los entries del invitado ya vienen filtrados del servidor).
  profesorPreseleccionado?: number;
  soloProfesores?: boolean;
}

// Contenido de una celda del reporte: materia en negrita + líneas secundarias
interface CeldaRep {
  mat: string;
  subs: string[];
}

type FilaRep =
  | { kind: 'sep'; texto: string } // fila separadora de turno
  | { kind: 'rec'; texto: string } // receso (fila combinada)
  | { kind: 'bloque'; hora: string; celdas: (CeldaRep[] | null)[] }; // una por día

interface HojaRep {
  nombre: string; // base para nombrar la hoja de Excel
  lineas: string[]; // encabezado institucional
  dias: number[];
  filas: FilaRep[];
  spans: Map<string, number>; // 'filaIdx:diaIdx' → alto del bloque fusionado
  cubiertas: Set<string>; // celdas absorbidas por un span (no se dibujan)
  leyenda?: { trayecto: string; items: string[] }[]; // pie de hoja: materias asignadas por trayecto
  nota?: string; // nota al pie del borde inferior de la página (secciones/profesores)
}

// Notas institucionales al pie de cada página impresa — las aulas no llevan.
const NOTA_SECCION =
  'NOTA: ESTE HORARIO PUEDE ESTAR SUJETO A CAMBIO EN FUNCIÓN DE LAS NECESIDADES INSTITUCIONALES';
const NOTA_PROFESOR = `${NOTA_SECCION}, EN CASO DE SER ASI SE LE INFORMARÁ OPORTUNAMENTE`;

// Firma de una celda para decidir si se fusiona con la de arriba: mismas
// clases (materia + datos secundarios) = misma clase continuando.
const sigCeldaRep = (c: CeldaRep[] | null): string | null =>
  c && c.length > 0 ? c.map((x) => `${x.mat}|${x.subs.join('|')}`).join(';;') : null;

// Fusiones verticales: celdas contiguas del mismo día con la misma firma
// forman una sola celda alta (como el rowspan de la vista). Una fila
// separadora/receso entre medias corta la fusión.
const fusionesDe = (filas: FilaRep[], nDias: number) => {
  const spans = new Map<string, number>();
  const cubiertas = new Set<string>();
  for (let d = 0; d < nDias; d++) {
    let i = 0;
    while (i < filas.length) {
      const f = filas[i];
      if (f.kind !== 'bloque' || !sigCeldaRep(f.celdas[d])) {
        i++;
        continue;
      }
      const sig = sigCeldaRep(f.celdas[d]);
      let j = i + 1;
      while (
        j < filas.length &&
        filas[j].kind === 'bloque' &&
        sigCeldaRep((filas[j] as { celdas: (CeldaRep[] | null)[] }).celdas[d]) === sig
      )
        j++;
      if (j - i > 1) {
        spans.set(`${i}:${d}`, j - i);
        for (let k = i + 1; k < j; k++) cubiertas.add(`${k}:${d}`);
      }
      i = j;
    }
  }
  return { spans, cubiertas };
};

// Estima las líneas de texto que ocupa una celda: materia + líneas
// secundarias (con envoltura según `cpl` caracteres por línea) más una
// línea por cada separador entre clases simultáneas.
const lineasCeldaRep = (celda: CeldaRep[], cpl: number): number => {
  let lineas = 0;
  celda.forEach((x, xi) => {
    if (xi > 0) lineas += 1; // separador '— — —'
    lineas += Math.max(1, Math.ceil(x.mat.length / cpl));
    for (const s of x.subs) lineas += Math.max(1, Math.ceil(s.length / cpl));
  });
  return lineas;
};

// Altura de cada fila en líneas de texto, UNIFORME para toda la hoja: las
// filas de una sola clase marcan la altura base y todas las demás la
// adoptan; solo las filas con varias clases simultáneas (conflictos de
// lapsos superpuestos) pueden crecer por encima de ella si lo necesitan.
// El contenido de una celda fusionada verticalmente se reparte entre todas
// las filas que cubre — si se asignara solo a la fila ancla, las demás
// quedarían bajas y el alto total no alcanzaría.
const alturasUniformes = (h: HojaRep, cpl: number): number[] => {
  const alturas: number[] = h.filas.map(() => 3); // 3 líneas ≈ una clase simple
  h.filas.forEach((f, fi) => {
    if (f.kind !== 'bloque') return;
    f.celdas.forEach((celda, i) => {
      if (!celda || celda.length === 0 || h.cubiertas.has(`${fi}:${i}`)) return;
      const lineas = lineasCeldaRep(celda, cpl);
      const sp = h.spans.get(`${fi}:${i}`) ?? 1;
      const porFila = Math.ceil(lineas / sp);
      for (let k = fi; k < fi + sp && k < alturas.length; k++)
        alturas[k] = Math.max(alturas[k], porFila);
    });
  });
  let base = 3;
  h.filas.forEach((f, fi) => {
    if (f.kind !== 'bloque') return;
    const multi = f.celdas.some((c) => (c?.length ?? 0) > 1);
    if (!multi) base = Math.max(base, alturas[fi]);
  });
  return alturas.map((a) => Math.max(base, a));
};

interface GrupoLapso {
  tipo: string;
  n: number;
  label: string;
  secciones: SeccionRef[];
  profesores: { id: number; nombre: string; cedula: string | null }[];
  aulas: { id: number; codigo: string }[];
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const crearNombradorHojas = () => {
  const usados = new Set<string>();
  return (base: string): string => {
    let nombre = base.replace(/[:\\/?*[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Hoja';
    if (usados.has(nombre)) {
      let i = 2;
      while (usados.has(`${nombre.slice(0, 28)} ${i}`)) i++;
      nombre = `${nombre.slice(0, 28)} ${i}`;
    }
    usados.add(nombre);
    return nombre;
  };
};

const nomProf = (e: HorarioEntry): string =>
  e.prof_apellidos
    ? conTituloProfesor(
        `${e.prof_apellidos} ${e.prof_nombres ?? ''}`.trim(),
        e.prof_titulo_abreviatura
      )
    : 'Sin profesor';

const normNombre = (s: string): string =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase();

// Orden fijo de bandas: Mañana → Tarde → Noche (mismo criterio que VistaRecurso)
const ordenTurno = (nombre: string): number => {
  const n = normNombre(nombre);
  if (n.includes('MANANA') || n.includes('MATUT')) return 0;
  if (n.includes('TARDE') || n.includes('VESPERT')) return 1;
  if (n.includes('NOCHE') || n.includes('NOCTURN')) return 2;
  return 3;
};

const esDiurno = (nombre: string): boolean => normNombre(nombre).includes('DIURN');

// Rango horario de una fila del reporte. En formato 12h va compacto en una
// sola línea: un solo meridiano cuando inicio y fin comparten AM/PM
// ('7:00-7:45 AM'); ambos solo cuando el rango cruza el mediodía
// ('11:45 AM-1:00 PM'). Apilar ambos en dos líneas inflaba las filas.
const fmtRangoHora = (inicio: string, fin: string, usa12?: boolean): string => {
  if (!usa12) return `${fmtHoraCfg(inicio)}-${fmtHoraCfg(fin)}`;
  const hi = fmtHoraCfg(inicio, true);
  const hf = fmtHoraCfg(fin, true);
  return hi.slice(-2) === hf.slice(-2) ? `${hi.slice(0, -3)}-${hf}` : `${hi}-${hf}`;
};

// Encabezado por defecto — hay una plantilla independiente por tipo de
// hoja (sección / aula / profesor) editable en la pestaña "Encabezado".
// Placeholders de sección: {SECCION} {PROYECCION} {PROGRAMA} {TURNO}
// {TRAYECTO} {PNF}; agendas: {PROFESOR} {AULA}; comunes: {TITULO}
// (línea completa) {LAPSO} {PERIODO}.
const ENCABEZADO_DEFAULT = [
  'HORARIO DE CLASE',
  'U.P.T. DE LOS LLANOS "JUANA RAMÍREZ", EXTENSIÓN ALTAGRACIA DE ORITUCO',
  '{TITULO}',
  '{LAPSO} — PERIODO {PERIODO}',
];

type TipoEncabezado = 'seccion' | 'aula' | 'profesor';

// Clave de la plantilla en reportes_plantillas según el tipo de hoja
const CLAVE_PLANTILLA: Record<TipoEncabezado, string> = {
  seccion: 'horarios_seccion',
  aula: 'horarios_aulas',
  profesor: 'horarios_profesores',
};

export const ReporteHorarioModal: React.FC<ReporteHorarioModalProps> = ({
  isOpen,
  onClose,
  periodo,
  periodoNombre,
  lapsoActual,
  lapsos,
  rows,
  aulas,
  turnos,
  formato12,
  profesorPreseleccionado,
  soloProfesores,
}) => {
  const [lapsoTab, setLapsoTab] = useState<string>('');
  const [selSec, setSelSec] = useState<Set<string>>(new Set());
  const [selAula, setSelAula] = useState<Set<string>>(new Set());
  const [selProf, setSelProf] = useState<Set<string>>(new Set());
  const [profQuery, setProfQuery] = useState('');
  const [pnfTab, setPnfTab] = useState('');
  const [ocupReal, setOcupReal] = useState(false);
  // Leyenda de materias asignadas al pie de las hojas de profesores (opcional)
  const [leyendaProf, setLeyendaProf] = useState(false);
  const [entradas, setEntradas] = useState<Map<string, HorarioEntry[]>>(new Map());
  const [cargando, setCargando] = useState(false);
  const [generando, setGenerando] = useState(false);
  const [aviso, setAviso] = useState<string | null>(null);
  const [vista, setVista] = useState<'seleccion' | 'encabezado'>('seleccion');
  // Tres plantillas independientes: secciones, aulas y profesores
  const [encabezados, setEncabezados] = useState<Record<TipoEncabezado, string[]>>({
    seccion: ENCABEZADO_DEFAULT,
    aula: ENCABEZADO_DEFAULT,
    profesor: ENCABEZADO_DEFAULT,
  });
  const [encabezadoTab, setEncabezadoTab] = useState<TipoEncabezado>('seccion');
  // Evita guardar la plantilla por defecto sobre la de BD antes de cargarla
  const encabezadoListo = useRef(false);

  // Nombre completo del PNF por saga_id — las celdas de las agendas de aulas
  // y profesores identifican cada clase con "P.N.F. … · T. …".
  const { catalogo: catalogoPnf } = usePnfColors();
  const pnfNomPorId = useMemo(() => {
    const m = new Map<number, string>();
    for (const p of catalogoPnf) m.set(p.id, p.nombre);
    return m;
  }, [catalogoPnf]);

  // Al abrir el modal se cargan las tres plantillas de BD; 'horarios' queda
  // como respaldo heredado por si existía una plantilla única anterior.
  // En modo docente (soloProfesores) el encabezado ni se carga ni se edita.
  useEffect(() => {
    if (!isOpen || soloProfesores) {
      encabezadoListo.current = false;
      return;
    }
    Promise.all([
      getEncabezado('horarios'),
      getEncabezado(CLAVE_PLANTILLA.seccion),
      getEncabezado(CLAVE_PLANTILLA.aula),
      getEncabezado(CLAVE_PLANTILLA.profesor),
    ])
      .then(([legacy, sec, aul, prof]) => {
        setEncabezados({
          seccion: sec ?? legacy ?? ENCABEZADO_DEFAULT,
          aula: aul ?? legacy ?? ENCABEZADO_DEFAULT,
          profesor: prof ?? legacy ?? ENCABEZADO_DEFAULT,
        });
      })
      .catch(() => {})
      .finally(() => {
        encabezadoListo.current = true;
      });
  }, [isOpen]);

  // Guardado automático con debounce: cada edición se persiste en BD ~800ms
  // después del último cambio (también el Restaurar).
  useEffect(() => {
    if (!isOpen || soloProfesores || !encabezadoListo.current) return;
    const t = setTimeout(() => {
      saveEncabezado(CLAVE_PLANTILLA.seccion, encabezados.seccion).catch(() => {});
      saveEncabezado(CLAVE_PLANTILLA.aula, encabezados.aula).catch(() => {});
      saveEncabezado(CLAVE_PLANTILLA.profesor, encabezados.profesor).catch(() => {});
    }, 800);
    return () => clearTimeout(t);
  }, [encabezados, isOpen]);

  // Al abrir: secciones del lapso activo pre-marcadas + entries de todos los
  // lapsos (el endpoint devuelve también los lapsos rivales).
  useEffect(() => {
    if (!isOpen) return;
    setLapsoTab(lapsos.includes(lapsoActual) ? lapsoActual : lapsos[0] ?? '');
    setProfQuery('');
    setPnfTab('');
    setSelSec(new Set());
    setSelProf(new Set());
    setSelAula(new Set());
    setOcupReal(false);
    setLeyendaProf(false);

    setCargando(true);
    // En periodo de planificación hay que pedir las entradas de ESE periodo;
    // sin ?periodo el backend devuelve las del activo y el reporte sale vacío.
    const qsPeriodo = periodo ? `&periodo=${encodeURIComponent(periodo)}` : '';
    Promise.all(
      lapsos.map(async (lk) => {
        const [t, nn] = lk.split(':');
        const res = await apiFetch<{ entries: HorarioEntry[] }>(
          `/horarios/entries?tipo=${t}&trimestre=${nn}${qsPeriodo}`
        );
        return [lk, res.success && res.data ? res.data.entries || [] : []] as const;
      })
    ).then((pares) => {
      setEntradas(new Map(pares));
      setCargando(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  // Listas por lapso: secciones y profesores (materia asignada) vienen de la
  // carga docente; aulas, de las clases agendadas de cada lapso.
  const grupos = useMemo<Map<string, GrupoLapso>>(() => {
    const m = new Map<string, GrupoLapso>();
    for (const lk of lapsos) {
      const [tipo, nStr] = lk.split(':');
      const n = Number(nStr);
      const rowsL = rows.filter((r) => r.tipo_proyeccion === tipo && r.trimestre === n);
      const profMap = new Map<number, { nombre: string; cedula: string | null }>();
      for (const r of rowsL) {
        if (r.profesor_id != null && !profMap.has(r.profesor_id)) {
          profMap.set(r.profesor_id, {
            nombre:
              conTituloProfesor(
                `${r.prof_apellidos ?? ''} ${r.prof_nombres ?? ''}`.trim(),
                r.prof_titulo_abreviatura
              ) || 'Sin nombre',
            cedula: r.prof_cedula ?? null,
          });
        }
      }
      const propias = (entradas.get(lk) ?? []).filter(
        (e) => e.tipo_proyeccion === tipo && e.trimestre === n
      );
      const aulaIds = new Set(propias.map((e) => e.aula_id));
      m.set(lk, {
        tipo,
        n,
        label: labelLapso(n, tipo),
        secciones: seccionesDe(rowsL),
        profesores: [...profMap.entries()]
          .map(([id, v]) => ({ id, nombre: v.nombre, cedula: v.cedula }))
          .sort((a, b) => a.nombre.localeCompare(b.nombre)),
        aulas: aulas
          .filter((a) => aulaIds.has(a.id))
          .map((a) => ({ id: a.id, codigo: a.nombre || a.codigo }))
          .sort((a, b) => a.codigo.localeCompare(b.codigo)),
      });
    }
    return m;
  }, [lapsos, rows, entradas, aulas]);

  const propiasDe = (lk: string): HorarioEntry[] => {
    const g = grupos.get(lk);
    if (!g) return [];
    return (entradas.get(lk) ?? []).filter(
      (e) => e.tipo_proyeccion === g.tipo && e.trimestre === g.n
    );
  };

  // Bandas de una agenda con mezcla de turno Diurno: una clase diurna se
  // coloca en la banda (Mañana/Tarde/Noche) cuyos bloques coincidan con sus
  // horas. La banda 'Diurno' solo aparece si no existe turno equivalente
  // para esas horas. Las filas de cada banda son sus propios bloques.
  interface BandaRep {
    nombre: string;
    bloques: { id: number; hora_inicio: string; hora_fin: string; es_receso: number }[];
    items: HorarioEntry[];
  }
  const bandasDe = (lista: HorarioEntry[]): BandaRep[] => {
    // Turnos configurados, orden Mañana → Tarde → Noche → otros (Diurno cae
    // al final por ordenTurno, solo se muestra como fallback).
    const cfg = turnos
      .map((t) => ({ turno: t, bloques: [...t.bloques].sort((a, b) => a.orden - b.orden) }))
      .filter((b) => b.bloques.length > 0)
      .sort(
        (a, b) =>
          ordenTurno(a.turno.nombre) - ordenTurno(b.turno.nombre) ||
          minutos(a.bloques[0].hora_inicio) - minutos(b.bloques[0].hora_inicio)
      );
    const porTurno = new Map(turnos.map((t) => [t.id, t]));
    const asignadas = new Map<number, HorarioEntry[]>();
    const otras: HorarioEntry[] = [];
    for (const e of lista) {
      const propio = porTurno.get(e.turno_id);
      let destino: Turno | undefined = propio;
      if (propio && esDiurno(propio.nombre)) {
        const eq = cfg.find(
          (c) =>
            !esDiurno(c.turno.nombre) &&
            c.bloques.some((b) =>
              traslapan(e.hora_inicio, e.hora_fin, b.hora_inicio, b.hora_fin)
            )
        );
        if (eq) destino = eq.turno;
      }
      if (destino && cfg.some((c) => c.turno.id === destino!.id)) {
        const arr = asignadas.get(destino.id) || [];
        arr.push(e);
        asignadas.set(destino.id, arr);
      } else {
        otras.push(e);
      }
    }
    const bandas: BandaRep[] = cfg
      .filter((c) => (asignadas.get(c.turno.id) ?? []).length > 0)
      .map((c) => ({ nombre: c.turno.nombre, bloques: c.bloques, items: asignadas.get(c.turno.id)! }));
    if (otras.length > 0) {
      const rangos = new Map<string, { inicio: string; fin: string }>();
      for (const e of otras)
        rangos.set(`${e.hora_inicio}-${e.hora_fin}`, { inicio: e.hora_inicio, fin: e.hora_fin });
      bandas.push({
        nombre: 'Otras horas',
        bloques: [...rangos.values()]
          .sort((a, b) => minutos(a.inicio) - minutos(b.inicio))
          .map((r, i) => ({
            id: -(i + 1),
            hora_inicio: r.inicio,
            hora_fin: r.fin,
            es_receso: 0,
          })),
        items: otras,
      });
    }
    return bandas;
  };

  const diasAgenda = (bandas: BandaRep[], lista: HorarioEntry[]): number[] => {
    const set = new Set<number>();
    for (const e of lista) set.add(e.dia_semana);
    for (const t of turnos) {
      if (bandas.some((b) => b.nombre === t.nombre)) {
        String(t.dias_semana)
          .split(',')
          .map(Number)
          .filter(Boolean)
          .forEach((d) => set.add(d));
      }
    }
    const arr = [...set].sort((a, b) => a - b);
    return arr.length > 0 ? arr : [1, 2, 3, 4, 5];
  };

  // Encabezado editable: cada línea es una plantilla que se resuelve contra
  // el mapa de valores de la hoja (placeholders sin valor en esa hoja → '').
  // Cada tipo de hoja usa su propia plantilla guardada.
  const lineasEncabezado = (tipo: TipoEncabezado, ctx: Record<string, string>): string[] =>
    encabezados[tipo].map((tpl) =>
      tpl.replace(/\{([A-Z]+)\}/gi, (_m, k: string) => ctx[k.toUpperCase()] ?? '')
    );

  // Hoja de una sección: su turno fijo define la grilla (igual que antes)
  const hojaSeccion = (lk: string, s: SeccionRef): HojaRep => {
    const g = grupos.get(lk)!;
    const turno = turnos.find((t) => t.saga_id === s.turno_saga_id) ?? null;
    const dias = turno
      ? String(turno.dias_semana).split(',').map(Number).filter(Boolean).sort()
      : [1, 2, 3, 4, 5];
    const porCelda = new Map<string, HorarioEntry>();
    for (const e of propiasDe(lk)) {
      if (e.seccion_id === s.seccion_id) porCelda.set(`${e.bloque_id}:${e.dia_semana}`, e);
    }
    const filas: FilaRep[] = (turno?.bloques ?? []).map((b) => {
      const hora = fmtRangoHora(b.hora_inicio, b.hora_fin, formato12);
      if (b.es_receso) return { kind: 'rec', texto: `${hora}  ·  RECESO` };
      return {
        kind: 'bloque',
        hora,
        celdas: dias.map((d) => {
          const e = porCelda.get(`${b.id}:${d}`);
          return e ? [{ mat: e.materia_nombre, subs: [nomProf(e), e.aula_nombre] }] : null;
        }),
      };
    });
    return {
      nombre: `${s.seccion_nombre} ${g.label}`,
      lineas: lineasEncabezado('seccion', {
        TITULO: `SECCIÓN ${s.seccion_nombre} — ${s.proyeccion_nombre} — TURNO ${s.turno_nombre.toUpperCase()}`,
        SECCION: s.seccion_nombre,
        PROYECCION: s.proyeccion_nombre,
        PROGRAMA: s.pnf_nombre || s.proyeccion_nombre,
        TURNO: s.turno_nombre.toUpperCase(),
        TRAYECTO: s.trayecto_nombre ?? '',
        PNF: s.pnf_nombre ?? '',
        LAPSO: g.label.toUpperCase(),
        PERIODO: periodoNombre || periodo || '',
      }),
      dias,
      filas,
      ...fusionesDe(filas, dias.length),
      nota: NOTA_SECCION,
    };
  };

  // Hoja agenda de aula o profesor: una sola tabla, bandas por turno con
  // fila separadora que lleva el nombre del turno.
  const hojaAgenda = (
    lk: string,
    recurso: 'aula' | 'profesor',
    id: number,
    titulo: string,
    nombreHoja: string,
    ctxExtra: Record<string, string> = {}
  ): HojaRep => {
    const g = grupos.get(lk)!;
    const base = entradas.get(lk) ?? [];
    const propias = ocupReal ? base : propiasDe(lk);
    const lista = propias.filter((e) =>
      recurso === 'aula' ? e.aula_id === id : e.profesor_id === id
    );
    const bandas = bandasDe(lista);
    const dias = diasAgenda(bandas, lista);
    const filas: FilaRep[] = [];
    for (const banda of bandas) {
      filas.push({ kind: 'sep', texto: banda.nombre.toUpperCase() });
      for (const b of banda.bloques) {
        const hora = fmtRangoHora(b.hora_inicio, b.hora_fin, formato12);
        if (b.es_receso) {
          filas.push({ kind: 'rec', texto: `${hora}  ·  RECESO` });
          continue;
        }
        filas.push({
          kind: 'bloque',
          hora,
          celdas: dias.map((d) => {
            const items = banda.items.filter(
              (e) =>
                e.dia_semana === d &&
                traslapan(e.hora_inicio, e.hora_fin, b.hora_inicio, b.hora_fin)
            );
            if (items.length === 0) return null;
            // Orden determinista por texto: cada bloque horario es una entry
            // distinta y llegan en orden arbitrario; si el orden cambia de una
            // fila a otra la firma de la celda difiere y fusionesDe no une
            // verticalmente las clases que continúan (se repiten por fila).
            return items
              .map((e) => {
                // PNF completo + trayecto abreviado identifican la cohorte de
                // la clase — en un aula/profesor se mezclan varios programas.
                const pnfNom = e.pnf_saga_id != null ? pnfNomPorId.get(e.pnf_saga_id) : undefined;
                const trayAbrev = e.trayecto_nombre
                  ? e.trayecto_nombre.replace(/^\s*trayecto\s*/i, 'T. ').replace(/\s+/g, ' ')
                  : null;
                const pnfTray = [pnfNom, trayAbrev].filter(Boolean).join(' · ');
                const cab = pnfTray ? [pnfTray] : [];
                if (recurso === 'aula')
                  return {
                    mat: e.materia_nombre,
                    subs: [
                      ...cab,
                      `Sección ${e.seccion_nombre} (${labelLapso(e.trimestre, e.tipo_proyeccion)})`,
                      nomProf(e),
                    ],
                  };
                // Profesor: materia / PNF / trayecto - sección / aula
                const traySec = [trayAbrev, `Sección ${e.seccion_nombre}`]
                  .filter(Boolean)
                  .join(' - ');
                return {
                  mat: e.materia_nombre,
                  subs: [
                    ...(pnfNom ? [pnfNom] : []),
                    traySec,
                    e.aula_nombre,
                  ],
                };
              })
              .sort((a, b) =>
                `${a.mat}|${a.subs.join('|')}`.localeCompare(`${b.mat}|${b.subs.join('|')}`)
              );
          }),
        });
      }
    }
    // Leyenda opcional (solo profesores): materias asignadas en carga docente
    // de este lapso, agrupadas por trayecto — "MATERIA — SECCIÓN".
    let leyenda: HojaRep['leyenda'];
    if (recurso === 'profesor' && leyendaProf) {
      const porTrayecto = new Map<
        string,
        { nombre: string; sagaId: number; items: Set<string> }
      >();
      for (const r of rows) {
        if (
          r.tipo_proyeccion === g.tipo &&
          r.trimestre === g.n &&
          r.profesor_id === id
        ) {
          const key = r.trayecto_nombre || 'Sin trayecto';
          if (!porTrayecto.has(key))
            porTrayecto.set(key, {
              nombre: key,
              sagaId: r.trayecto_saga_id ?? 0,
              items: new Set(),
            });
          porTrayecto
            .get(key)!
            .items.add(`${r.materia_nombre} — Sección ${r.seccion_nombre}`);
        }
      }
      const gruposL = [...porTrayecto.values()].sort(
        (a, b) => ordenTrayecto(a.nombre, a.sagaId) - ordenTrayecto(b.nombre, b.sagaId)
      );
      if (gruposL.length > 0)
        leyenda = gruposL.map((x) => ({ trayecto: x.nombre, items: [...x.items].sort() }));
    }

    return {
      nombre: nombreHoja,
      lineas: lineasEncabezado(recurso, {
        TITULO: titulo,
        LAPSO: g.label.toUpperCase(),
        PERIODO: periodoNombre || periodo || '',
        ...ctxExtra,
      }),
      dias,
      filas,
      ...fusionesDe(filas, dias.length),
      leyenda,
      ...(recurso === 'profesor' ? { nota: NOTA_PROFESOR } : {}),
    };
  };

  // Todas las hojas seleccionadas: secciones → aulas → profesores, por lapso
  const hojas = useMemo<HojaRep[]>(() => {
    const out: HojaRep[] = [];
    for (const lk of lapsos) {
      const g = grupos.get(lk);
      if (!g) continue;
      for (const s of g.secciones) {
        if (selSec.has(`${lk}:${s.seccion_id}`)) out.push(hojaSeccion(lk, s));
      }
      for (const a of g.aulas) {
        if (selAula.has(`${lk}:${a.id}`))
          out.push(
            hojaAgenda(lk, 'aula', a.id, a.codigo.toUpperCase(), `${a.codigo} ${g.label}`, {
              AULA: a.codigo.toUpperCase(),
            })
          );
      }
      for (const p of g.profesores) {
        if (selProf.has(`${lk}:${p.id}`))
          out.push(
            hojaAgenda(lk, 'profesor', p.id, `PROF. ${p.nombre.toUpperCase()}`, `${p.nombre} ${g.label}`, {
              PROFESOR: p.nombre.toUpperCase(),
            })
          );
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lapsos, grupos, selSec, selAula, selProf, ocupReal, leyendaProf, rows, turnos, periodo, periodoNombre, encabezados, formato12]);

  const toggle = (set: Set<string>, setSet: (s: Set<string>) => void, clave: string) => {
    const n = new Set(set);
    if (n.has(clave)) n.delete(clave);
    else n.add(clave);
    setSet(n);
  };

  const toggleGrupo = (
    set: Set<string>,
    setSet: (s: Set<string>) => void,
    lk: string,
    ids: (string | number)[]
  ) => {
    const n = new Set(set);
    const claves = ids.map((id) => `${lk}:${id}`);
    const todoMarcado = claves.every((c) => n.has(c));
    for (const c of claves) {
      if (todoMarcado) n.delete(c);
      else n.add(c);
    }
    setSet(n);
  };

  // ------------------------- EXCEL -------------------------
  const generarExcel = async () => {
    if (hojas.length === 0) {
      setAviso('No hay nada seleccionado.');
      return;
    }
    setGenerando(true);
    try {
      const wb = new ExcelJS.Workbook();
      const thin: Partial<ExcelJS.Border> = { style: 'thin' };
      const borde: Partial<ExcelJS.Borders> = { top: thin, left: thin, bottom: thin, right: thin };
      const nombrar = crearNombradorHojas();
      const logoImg = wb.addImage({ base64: await logoBase64(), extension: 'png' });

      for (const h of hojas) {
        const ws = wb.addWorksheet(nombrar(h.nombre));
        // Logo institucional: 21px desde la izquierda, 7.50" desde arriba
        // (EMU: px × 9525, pulgadas × 914400; nativeColOff sí lo lee
        // Anchor aunque el tipo público solo declare { col, row })
        ws.addImage(logoImg, {
          tl: {
            nativeCol: 0,
            nativeColOff: 200025,
            nativeRow: 0,
            nativeRowOff: 6858000,
          } as unknown as { col: number; row: number },
          ext: { width: 127, height: 60 },
        });
        const cols = 1 + h.dias.length;
        // En 12h el rango compacto ('10:15-11:00 AM') necesita un poco más de ancho
        ws.columns = [{ width: formato12 ? 15.5 : 14 }, ...h.dias.map(() => ({ width: 26 }))];

        h.lineas.forEach((linea, i) => {
          const r = ws.getRow(i + 1);
          ws.mergeCells(i + 1, 1, i + 1, cols);
          const c = r.getCell(1);
          c.value = linea;
          c.font = { bold: true, size: 11 };
          c.alignment = { horizontal: 'center', vertical: 'middle' };
        });

        let fila = h.lineas.length + 2;
        const rH = ws.getRow(fila);
        rH.getCell(1).value = 'Hora';
        h.dias.forEach((d, i) => {
          rH.getCell(2 + i).value = DIAS_NOMBRES[d];
        });
        for (let c = 1; c <= cols; c++) {
          const cell = rH.getCell(c);
          cell.font = { bold: true };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
          cell.border = borde;
        }
        fila++;

        // Altura uniforme por hoja, compacta: texto de las clases a 9pt
        // (~28 caracteres por línea en columnas de ancho 26), así las filas
        // quedan del mismo alto ocupando el mínimo espacio posible; solo las
        // de conflictos multi-clase crecen si lo necesitan.
        const alturas = alturasUniformes(h, 28);

        h.filas.forEach((f, fi) => {
          const r = ws.getRow(fila);
          if (f.kind === 'sep' || f.kind === 'rec') {
            ws.mergeCells(fila, 1, fila, cols);
            const c = r.getCell(1);
            c.value = f.texto;
            c.font = { bold: true, size: 9, color: { argb: 'FF666666' } };
            c.alignment = { horizontal: 'center', vertical: 'middle' };
            if (f.kind === 'sep') c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEEEEEE' } };
          } else {
            r.getCell(1).value = f.hora;
            r.getCell(1).font = { size: 9 };
            r.getCell(1).alignment = { horizontal: 'center', vertical: 'middle', wrapText: formato12 };
            f.celdas.forEach((celda, i) => {
              const c = r.getCell(2 + i);
              if (h.cubiertas.has(`${fi}:${i}`)) return; // absorbida por el merge de arriba
              if (celda && celda.length > 0) {
                c.value = celda.map((x) => `${x.mat}\n${x.subs.join('\n')}`).join('\n— — —\n');
                c.font = { size: 9 };
                c.alignment = { wrapText: true, vertical: 'middle' };
                const sp = h.spans.get(`${fi}:${i}`);
                if (sp && sp > 1) ws.mergeCells(fila, 2 + i, fila + sp - 1, 2 + i);
              } else {
                c.alignment = { vertical: 'middle' };
              }
            });
            r.height = alturas[fi] * 12 + 3;
          }
          for (let c = 1; c <= cols; c++) r.getCell(c).border = borde;
          fila++;
        });

        // Leyenda discreta: trayecto + materias asignadas (sin bordes, gris)
        if (h.leyenda && h.leyenda.length > 0) {
          fila++;
          for (const gL of h.leyenda) {
            const rT = ws.getRow(fila);
            ws.mergeCells(fila, 1, fila, cols);
            const cT = rT.getCell(1);
            cT.value = gL.trayecto.toUpperCase();
            cT.font = { bold: true, size: 8, color: { argb: 'FF666666' } };
            fila++;
            for (const it of gL.items) {
              const rI = ws.getRow(fila);
              ws.mergeCells(fila, 1, fila, cols);
              const cI = rI.getCell(1);
              cI.value = `   ${it}`;
              cI.font = { size: 8, color: { argb: 'FF555555' } };
              fila++;
            }
          }
        }

        ws.pageSetup = {
          paperSize: 5,
          orientation: 'landscape',
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 1,
        } as ExcelJS.PageSetup;
        // Nota institucional en el pie de cada página impresa (secciones y
        // profesores; las aulas no la llevan). &C centra y &7 la reduce a 7pt.
        if (h.nota) ws.headerFooter = { oddFooter: `&C&7${h.nota}` };
      }

      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `Horarios_${periodo ?? ''}.xlsx`;
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setGenerando(false);
    }
  };

  // ------------------------- IMPRESIÓN -------------------------
  const imprimir = async () => {
    if (hojas.length === 0) {
      setAviso('No hay nada seleccionado.');
      return;
    }
    const logo = await logoDataUri();
    const seccionesHtml = hojas
      .map((h) => {
        const encabezado = h.lineas.map((l) => `<div class="hline">${escapeHtml(l)}</div>`).join('');
        // Altura uniforme por hoja (~30 caracteres por línea en las columnas
        // anchas de impresión): sin ella cada fila crece según su contenido
        // y la grilla se ve despareja. La altura actúa como mínimo — el
        // contenido que la supere (estimación conservadora) expande su fila.
        const alturas = alturasUniformes(h, 30);
        const filas = h.filas
          .map((f, fi) => {
            if (f.kind === 'sep')
              return `<tr><td colspan="${h.dias.length + 1}" class="sep">${escapeHtml(f.texto)}</td></tr>`;
            if (f.kind === 'rec')
              return `<tr><td colspan="${h.dias.length + 1}" class="receso">${escapeHtml(f.texto)}</td></tr>`;
            const tds = f.celdas
              .map((celda, di) => {
                if (h.cubiertas.has(`${fi}:${di}`)) return ''; // absorbida por rowspan
                const sp = h.spans.get(`${fi}:${di}`);
                const rs = sp && sp > 1 ? ` rowspan="${sp}"` : '';
                return celda && celda.length > 0
                  ? `<td${rs} class="clase">${celda
                      .map(
                        (x) =>
                          `<div class="mat">${escapeHtml(x.mat)}</div>` +
                          x.subs.map((s) => `<div class="sub">${escapeHtml(s)}</div>`).join('')
                      )
                      .join('<div class="cardsep"></div>')}</td>`
                  : `<td${rs}></td>`;
              })
              .join('');
            const horaHtml = escapeHtml(f.hora);
            // ~9pt por línea de 8pt con interlineado 1.15 + padding compacto
            const alto = Math.round(alturas[fi] * 9 + 4);
            return `<tr style="height:${alto}pt"><td class="hora">${horaHtml}</td>${tds}</tr>`;
          })
          .join('');
        // Escala para que la hoja quepa en una sola página carta horizontal:
        // 612pt de alto menos márgenes de 1.2cm (~34pt c/u) y un ~3% de
        // seguridad por redondeos de paginación del navegador → 528pt útiles.
        // Las filas de bloque tienen altura explícita, así que la estimación
        // es fiable; sep/receso ~14pt y el thead ~17pt.
        let altoContenido = Math.max(h.lineas.length * 12.2, 41.5) + 7.5 + 17;
        h.filas.forEach((f, fi) => {
          altoContenido += f.kind === 'bloque' ? alturas[fi] * 9 + 4 : 14;
        });
        if (h.leyenda && h.leyenda.length > 0) {
          const itemsLey = h.leyenda.reduce((n, g) => n + g.items.length + 1, 0);
          altoContenido += Math.ceil(itemsLey / 3) * 8.5 + 8;
        }
        // Las hojas con nota al pie reservan ~14pt para que la tabla no se
        // solape con ella; la nota va posicionada en el borde inferior.
        const altoUtil = h.nota ? 514 : 528;
        const zoom = Math.max(0.5, Math.min(1, Math.floor((altoUtil / altoContenido) * 100) / 100));
        const thDias = h.dias.map((d) => `<th>${escapeHtml(DIAS_NOMBRES[d])}</th>`).join('');
        const leyendaHtml =
          h.leyenda && h.leyenda.length > 0
            ? `<div class="leyenda">${h.leyenda
                .map(
                  (gL) =>
                    `<div class="lgrupo"><div class="ltray">${escapeHtml(gL.trayecto.toUpperCase())}</div>` +
                    gL.items
                      .map((it) => `<div class="litem">${escapeHtml(it)}</div>`)
                      .join('') +
                    `</div>`
                )
                .join('')}</div>`
            : '';
        // Altura mínima de la sección: en papel ocupa ~536pt (el alto
        // imprimible de la carta horizontal con un pequeño margen de
        // seguridad), así la nota absoluta en bottom:0 queda en el borde
        // inferior de la página. Es min-height y no height: si el contenido
        // real supera lo estimado la sección crece y la paginación natural lo
        // lleva a otra página en vez de recortarlo silenciosamente.
        const altoHoja = Math.round(536 / zoom);
        const notaHtml = h.nota ? `<div class="nota">${escapeHtml(h.nota)}</div>` : '';
        return `<section class="hoja" style="min-height:${altoHoja}pt;${zoom < 1 ? `zoom:${zoom};` : ''}"><img class="logo" src="${logo}" alt="">${encabezado}
<table><thead><tr><th>Hora</th>${thDias}</tr></thead><tbody>${filas}</tbody></table>${leyendaHtml}${notaHtml}</section>`;
      })
      .join('\n');

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Horario</title>
<style>
@page { size: letter landscape; margin: 1.2cm 1.4cm; }
body { font-family: Calibri, Arial, sans-serif; font-size: 9pt; color: #000; }
.hoja { page-break-after: always; position: relative; }
.hoja:last-child { page-break-after: auto; }
img.logo { position: absolute; left: 0; top: 0; height: 1.46cm; }
.hline { text-align: center; font-weight: bold; line-height: 1.35; }
table { width: 100%; border-collapse: collapse; margin-top: 10px; table-layout: fixed; }
th, td { border: 1px solid #000; padding: 2px 3px; font-size: 8pt; vertical-align: top; overflow-wrap: break-word; line-height: 1.15; }
th:first-child { width: ${formato12 ? 78 : 64}px; }
th { text-align: center; vertical-align: middle; font-weight: bold; }
td.hora { text-align: center; vertical-align: middle; font-size: 7.5pt; white-space: nowrap; }
td.receso { text-align: center; font-weight: bold; letter-spacing: 0.3em; color: #666; font-size: 7.5pt; }
td.sep { text-align: center; font-weight: bold; letter-spacing: 0.3em; background: #eee; font-size: 7.5pt; }
td.clase { vertical-align: middle; }
.mat { font-weight: bold; }
.sub { font-size: 7.5pt; color: #333; }
.cardsep { border-top: 1px dashed #999; margin: 3px 0; }
.leyenda { margin-top: 8px; font-size: 6.5pt; color: #555; columns: 3; column-gap: 18px; }
.lgrupo { break-inside: avoid; margin-bottom: 3px; }
.ltray { font-weight: bold; color: #444; }
.litem { padding-left: 6px; line-height: 1.25; }
.nota { position: absolute; bottom: 0; left: 0; right: 0; text-align: center; font-size: 7pt; font-style: italic; color: #444; }
</style></head><body>${seccionesHtml}</body></html>`;

    imprimirHtml(html);
  };

  useModalUx({ enabled: isOpen, onEscape: generando ? undefined : onClose });

  if (!isOpen) return null;

  // ---------- UI de selección ----------
  const grupoTitulo = (titulo: string, icono: React.ReactNode) => (
    <label className="text-[11px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5 mb-2">
      {icono} {titulo}
    </label>
  );

  const subGrupo = (
    lk: string,
    label: string,
    ids: (string | number)[],
    set: Set<string>,
    setSet: (s: Set<string>) => void,
    children: React.ReactNode
  ) => {
    if (ids.length === 0) {
      return (
        <div>
          <div className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">{label}</div>
          <div className="text-[10px] text-slate-600 italic px-1 py-0.5">— sin opciones —</div>
        </div>
      );
    }
    const claves = ids.map((id) => `${lk}:${id}`);
    const marcadas = claves.filter((c) => set.has(c)).length;
    return (
      <div>
        <label className="flex items-center gap-2 px-1 py-0.5 cursor-pointer">
          <input
            type="checkbox"
            checked={marcadas === ids.length}
            ref={(el) => {
              if (el) el.indeterminate = marcadas > 0 && marcadas < ids.length;
            }}
            onChange={() => toggleGrupo(set, setSet, lk, ids)}
            className="accent-blue-500"
          />
          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
            {label} <span className="text-slate-600 normal-case">({marcadas}/{ids.length})</span>
          </span>
        </label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1 ml-5 mt-0.5">{children}</div>
      </div>
    );
  };

  const itemCheck = (
    clave: string,
    texto: string,
    set: Set<string>,
    setSet: (s: Set<string>) => void
  ) => (
    <label
      key={clave}
      className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer text-xs transition-colors ${
        set.has(clave)
          ? 'bg-blue-500/15 text-blue-300 border border-blue-500/30'
          : 'text-slate-300 hover:bg-slate-800/60 border border-transparent'
      }`}
    >
      <input
        type="checkbox"
        checked={set.has(clave)}
        onChange={() => toggle(set, setSet, clave)}
        className="accent-blue-500 shrink-0"
      />
      <span className="truncate" title={texto}>
        {texto}
      </span>
    </label>
  );

  // Grupo "Profesores": check de todos + buscador (nombre/apellido/cédula) con
  // botón Agregar. La lista de agregados son los profesores a imprimir; con
  // "todos" activo el buscador queda inactivo y la lista se oculta (redundante).
  const profGrupo = (lk: string, g: GrupoLapso) => {
    const ids = g.profesores.map((p) => p.id);
    const claves = ids.map((id) => `${lk}:${id}`);
    const marcadas = claves.filter((c) => selProf.has(c)).length;
    const todosMarcados = ids.length > 0 && marcadas === ids.length;
    const agregados = g.profesores.filter((p) => selProf.has(`${lk}:${p.id}`));
    const q = normNombre(profQuery.trim());
    const qNum = profQuery.trim().replace(/[^0-9]/g, '');
    const sugerencias = profQuery.trim()
      ? g.profesores
          .filter((p) => !selProf.has(`${lk}:${p.id}`))
          .filter(
            (p) =>
              normNombre(p.nombre).includes(q) ||
              (qNum.length > 0 && (p.cedula ?? '').replace(/\D/g, '').includes(qNum))
          )
          .slice(0, 8)
      : [];

    const agregar = (id: number) => {
      const n = new Set(selProf);
      n.add(`${lk}:${id}`);
      setSelProf(n);
      setProfQuery('');
    };
    const quitar = (id: number) => {
      const n = new Set(selProf);
      n.delete(`${lk}:${id}`);
      setSelProf(n);
    };

    if (ids.length === 0) {
      return <div className="text-[10px] text-slate-600 italic px-1 py-0.5">— sin profesores con materias asignadas —</div>;
    }

    return (
      <div>
        <label className="flex items-center gap-2 px-1 py-0.5 cursor-pointer w-fit">
          <input
            type="checkbox"
            checked={todosMarcados}
            ref={(el) => {
              if (el) el.indeterminate = marcadas > 0 && marcadas < ids.length;
            }}
            onChange={() => toggleGrupo(selProf, setSelProf, lk, ids)}
            className="accent-blue-500"
          />
          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
            Todos los profesores <span className="text-slate-600 normal-case">({marcadas}/{ids.length})</span>
          </span>
        </label>

        <div className="mt-2">
          <div className="relative">
            <div className="flex gap-2">
              <InputBusqueda
                value={profQuery}
                disabled={todosMarcados}
                onChange={setProfQuery}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && sugerencias.length > 0) {
                    e.preventDefault();
                    agregar(sugerencias[0].id);
                  }
                }}
                placeholder="Buscar por nombre, apellido o cédula…"
                className="flex-1"
                iconoClassName="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                inputClassName="w-full pl-9 pr-8 py-2 bg-slate-900 border border-slate-700/80 rounded-lg text-xs text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-40 disabled:cursor-not-allowed"
              />
              <button
                onClick={() => sugerencias.length > 0 && agregar(sugerencias[0].id)}
                disabled={todosMarcados || sugerencias.length === 0}
                className="px-3 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-semibold flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <UserPlus className="w-3.5 h-3.5" />
                Agregar
              </button>
            </div>
            {!todosMarcados && sugerencias.length > 0 && (
              <div className="absolute top-full left-0 right-0 mt-1 z-20 bg-slate-900 border border-slate-700 rounded-xl shadow-2xl shadow-black/60 overflow-hidden">
                {sugerencias.map((p) => (
                  <button
                    key={p.id}
                    onClick={() => agregar(p.id)}
                    className="w-full px-3 py-2 text-left text-xs text-slate-200 hover:bg-slate-800 flex items-center justify-between gap-2 cursor-pointer transition-colors"
                  >
                    <span className="truncate">{p.nombre}</span>
                    {p.cedula && <span className="text-[10px] text-slate-500 shrink-0">C.I. {p.cedula}</span>}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="mt-2 h-40 overflow-y-auto space-y-1 pr-1">
            {todosMarcados ? (
              <div className="h-full flex items-center justify-center">
                <p className="text-[11px] text-slate-500 italic text-center px-4">
                  Se imprimirá la agenda de todos los profesores de este lapso.
                </p>
              </div>
            ) : agregados.length > 0 ? (
              agregados.map((p) => (
                <div
                  key={p.id}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-blue-500/10 border border-blue-500/25 text-xs text-blue-200"
                >
                  <span className="truncate">
                    {p.nombre}
                    {p.cedula && <span className="text-blue-300/60"> · C.I. {p.cedula}</span>}
                  </span>
                  <button
                    onClick={() => quitar(p.id)}
                    className="text-blue-300/70 hover:text-white shrink-0 cursor-pointer"
                    title="Quitar"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            ) : (
              <p className="text-[10px] text-slate-600 italic px-1 pt-2">
                — sin profesores agregados —
              </p>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-4xl max-h-[85vh] flex flex-col shadow-2xl overflow-hidden">
        <div className="modal-head px-6 py-5 border-b border-slate-800 bg-slate-950 shrink-0">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <CalendarClock className="w-5 h-5 text-blue-400" /> Imprimir / exportar horarios
            </h3>
            <button onClick={onClose} className="text-slate-400 hover:text-white">
              <X className="w-5 h-5" />
            </button>
          </div>
          <p className="text-[11px] text-slate-400 mt-1">
            Periodo {periodoNombre || periodo || '—'} · Una hoja por cada elemento seleccionado.
          </p>
          {/* Pestañas: separa la selección de hojas del editor de encabezado.
              El docente solo imprime — no puede editar la plantilla */}
          {!soloProfesores && (
            <div className="flex gap-1.5 mt-4 p-1 bg-slate-900 border border-slate-800 rounded-xl w-fit">
              {(
                [
                  ['seleccion', 'Contenido'],
                  ['encabezado', 'Encabezado'],
                ] as const
              ).map(([v, label]) => (
                <button
                  key={v}
                  onClick={() => setVista(v)}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                    vista === v
                      ? 'bg-blue-600 text-white shadow-md'
                      : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {vista === 'encabezado' && !soloProfesores ? (
            <div>
              {grupoTitulo('Encabezado del reporte', <Printer className="w-3.5 h-3.5" />)}
              {/* Sub-pestañas: cada tipo de hoja tiene su propia plantilla */}
              <div className="flex gap-1.5 mb-3 p-1 bg-slate-950 border border-slate-800 rounded-xl w-fit">
                {(
                  [
                    ['seccion', 'Secciones'],
                    ['aula', 'Aulas'],
                    ['profesor', 'Profesores'],
                  ] as const
                ).map(([t, label]) => (
                  <button
                    key={t}
                    onClick={() => setEncabezadoTab(t)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                      encabezadoTab === t
                        ? 'bg-indigo-600 text-white shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-1.5">
                {encabezados[encabezadoTab].map((tpl, i) => (
                  <input
                    key={i}
                    type="text"
                    value={tpl}
                    onChange={(e) =>
                      setEncabezados((prev) => ({
                        ...prev,
                        [encabezadoTab]: prev[encabezadoTab].map((l, j) =>
                          j === i ? e.target.value : l
                        ),
                      }))
                    }
                    className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder={ENCABEZADO_DEFAULT[i]}
                  />
                ))}
              </div>
              <div className="flex items-center justify-between mt-1.5 gap-3">
                <p className="text-[10px] text-slate-500">
                  Placeholders:{' '}
                  {(
                    ({
                      seccion: ['{TITULO}', '{SECCION}', '{PROGRAMA}', '{TRAYECTO}', '{TURNO}', '{PNF}', '{LAPSO}', '{PERIODO}'],
                      aula: ['{TITULO}', '{AULA}', '{LAPSO}', '{PERIODO}'],
                      profesor: ['{TITULO}', '{PROFESOR}', '{LAPSO}', '{PERIODO}'],
                    }) satisfies Record<TipoEncabezado, string[]>
                  )[encabezadoTab].map((p) => (
                    <code key={p} className="text-slate-400 mr-1.5">
                      {p}
                    </code>
                  ))}
                </p>
                <button
                  onClick={() =>
                    setEncabezados((prev) => ({ ...prev, [encabezadoTab]: [...ENCABEZADO_DEFAULT] }))
                  }
                  className="text-[10px] text-slate-400 hover:text-blue-300 font-semibold cursor-pointer shrink-0"
                >
                  Restaurar encabezado
                </button>
              </div>
            </div>
          ) : (
          <>
          {cargando && (
            <div className="flex items-center gap-2 text-[11px] text-slate-400 mb-3">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Cargando clases de todos los lapsos…
            </div>
          )}

          {soloProfesores ? (
            /* Modo docente: un checkbox por lapso — solo su propia agenda */
            <div className="mb-4">
              {grupoTitulo('Mis horarios', <CalendarClock className="w-3.5 h-3.5" />)}
              <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 space-y-1">
                {lapsos.map((lk) => {
                  const g = grupos.get(lk);
                  if (!g || !g.profesores.some((p) => p.id === profesorPreseleccionado))
                    return null;
                  const clave = `${lk}:${profesorPreseleccionado}`;
                  const marcado = selProf.has(clave);
                  return (
                    <label
                      key={lk}
                      className={`flex items-center gap-2.5 px-2.5 py-2 rounded-lg cursor-pointer text-xs transition-colors ${
                        marcado
                          ? 'bg-blue-500/15 text-blue-300 border border-blue-500/30'
                          : 'text-slate-300 hover:bg-slate-800/60 border border-transparent'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={marcado}
                        onChange={() => toggle(selProf, setSelProf, clave)}
                        className="accent-blue-500 shrink-0"
                      />
                      <span>Horario del {g.label}</span>
                    </label>
                  );
                })}
                <label className="flex items-center gap-2 px-2.5 pt-2.5 mt-1.5 border-t border-slate-800/70 cursor-pointer w-fit">
                  <input
                    type="checkbox"
                    checked={leyendaProf}
                    onChange={() => setLeyendaProf((v) => !v)}
                    className="accent-blue-500 shrink-0"
                  />
                  <span className="text-xs text-slate-300">
                    Incluir leyenda de mis materias asignadas al pie
                    <span className="text-slate-500"> (trayecto · materia · sección)</span>
                  </span>
                </label>
              </div>
            </div>
          ) : (
          <>
          {/* Tabs por lapso — el badge indica cuántas hojas hay marcadas en cada uno */}
          {lapsos.length > 1 && (
            <div className="flex flex-wrap gap-1.5 mb-5 p-1 bg-slate-950 border border-slate-800 rounded-xl w-fit">
              {lapsos.map((lk) => {
                const g = grupos.get(lk);
                if (!g) return null;
                const nSel =
                  g.secciones.filter((s) => selSec.has(`${lk}:${s.seccion_id}`)).length +
                  g.aulas.filter((a) => selAula.has(`${lk}:${a.id}`)).length +
                  g.profesores.filter((p) => selProf.has(`${lk}:${p.id}`)).length;
                const activo = lk === (lapsoTab || lapsos[0]);
                return (
                  <button
                    key={lk}
                    onClick={() => {
                      setLapsoTab(lk);
                      setProfQuery('');
                      setPnfTab('');
                    }}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                      activo
                        ? 'bg-blue-600 text-white shadow-md'
                        : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
                    }`}
                  >
                    {g.label}
                    {nSel > 0 && (
                      <span
                        className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${
                          activo ? 'bg-white/20 text-white' : 'bg-blue-500/15 text-blue-300'
                        }`}
                      >
                        {nSel}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}

          {(() => {
            const lkActivo = lapsoTab || lapsos[0] || '';
            const g = grupos.get(lkActivo);
            if (!g) return null;
            return (
              <>
                {!soloProfesores && (
                  <div className="mb-4">
                    {grupoTitulo('Secciones', <CalendarClock className="w-3.5 h-3.5" />)}
                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-3">
                      {(() => {
                        const pnfs = [...new Set(g.secciones.map((s) => s.pnf_nombre))].sort();
                        const pnfAct = pnfs.includes(pnfTab) ? pnfTab : pnfs[0];
                        const secPnf = g.secciones.filter((s) => s.pnf_nombre === pnfAct);
                        return (
                          <>
                            {pnfs.length > 1 && (
                              <div className="flex flex-wrap gap-1 mb-2.5 p-1 bg-slate-900/80 border border-slate-800 rounded-lg w-fit max-w-full">
                                {pnfs.map((pnf) => {
                                  const nSel = g.secciones.filter(
                                    (s) => s.pnf_nombre === pnf && selSec.has(`${lkActivo}:${s.seccion_id}`)
                                  ).length;
                                  const act = pnf === pnfAct;
                                  return (
                                    <button
                                      key={pnf}
                                      onClick={() => setPnfTab(pnf)}
                                      className={`px-2.5 py-1 rounded-md text-[10px] font-semibold flex items-center gap-1.5 transition-all cursor-pointer ${
                                        act
                                          ? 'bg-indigo-600 text-white shadow'
                                          : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
                                      }`}
                                      title={pnfLabel(pnf)}
                                    >
                                      {pnfLabel(pnf)}
                                      {nSel > 0 && (
                                        <span
                                          className={`text-[9px] font-bold px-1.5 py-0.5 rounded-full ${
                                            act ? 'bg-white/20 text-white' : 'bg-indigo-500/15 text-indigo-300'
                                          }`}
                                        >
                                          {nSel}
                                        </span>
                                      )}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                            <div className="h-56 overflow-y-auto">
                              {subGrupo(lkActivo, 'Todas las secciones', secPnf.map((s) => s.seccion_id), selSec, setSelSec,
                                secPnf.map((s) =>
                                  itemCheck(
                                    `${lkActivo}:${s.seccion_id}`,
                                    `${s.trayecto_nombre} · ${s.seccion_nombre} (${s.turno_nombre})`,
                                    selSec,
                                    setSelSec
                                  )
                                )
                              )}
                            </div>
                          </>
                        );
                      })()}
                    </div>
                  </div>
                )}

                {!soloProfesores && (
                  <div className="mb-4">
                    {grupoTitulo('Aulas', <Building2 className="w-3.5 h-3.5" />)}
                    <div className="bg-slate-950 border border-slate-800 rounded-xl p-3 h-56 overflow-y-auto">
                      {subGrupo(lkActivo, 'Todas las aulas', g.aulas.map((a) => a.id), selAula, setSelAula,
                        g.aulas.map((a) => itemCheck(`${lkActivo}:${a.id}`, a.codigo, selAula, setSelAula))
                      )}
                    </div>
                  </div>
                )}

                <div className="mb-4">
                  {grupoTitulo('Profesores', <Users className="w-3.5 h-3.5" />)}
                  <div className="bg-slate-950 border border-slate-800 rounded-xl p-3">
                    {profGrupo(lkActivo, g)}
                    <label className="flex items-center gap-2 px-1 pt-2.5 mt-2 border-t border-slate-800/70 cursor-pointer w-fit">
                      <input
                        type="checkbox"
                        checked={leyendaProf}
                        onChange={() => setLeyendaProf((v) => !v)}
                        className="accent-blue-500"
                      />
                      <span className="text-xs text-slate-300">
                        Incluir leyenda de materias asignadas al pie de cada hoja
                        <span className="text-slate-500"> (trayecto · materia · sección)</span>
                      </span>
                    </label>
                  </div>
                </div>
              </>
            );
          })()}
          </>
          )}

          <label className="flex items-center gap-2 px-1 py-1 cursor-pointer w-fit">
            <input
              type="checkbox"
              checked={ocupReal}
              onChange={() => setOcupReal((v) => !v)}
              className="accent-emerald-500"
            />
            <span className="text-xs text-slate-300">
              Ocupación real: las agendas incluyen también las clases de lapsos superpuestos
              (p. ej. Semestre 1 incluye T1 y T2)
            </span>
          </label>
          </>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            {aviso && (
              <span className="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-1.5 inline-flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                {aviso}
                <button onClick={() => setAviso(null)} className="hover:text-white cursor-pointer">
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
            <span className="text-[11px] text-slate-500">
              {hojas.length} hoja{hojas.length === 1 ? '' : 's'} seleccionada{hojas.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="flex gap-2">
            <button
              onClick={imprimir}
              disabled={generando || cargando || hojas.length === 0}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 text-xs font-semibold flex items-center gap-2 cursor-pointer"
            >
              <Printer className="w-4 h-4" /> Imprimir
            </button>
            <button
              onClick={generarExcel}
              disabled={generando || cargando || hojas.length === 0}
              className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-2 cursor-pointer"
            >
              <FileSpreadsheet className="w-4 h-4" /> {generando ? 'Generando…' : 'Excel'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
