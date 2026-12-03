import React, { useState, useMemo, useEffect, useRef } from 'react';
import ExcelJS from 'exceljs';
import { Profesor } from './ProfesorModal.js';
import { imprimirHtml } from '../utils/print.js';
import { logoDataUri, logoBase64 } from '../utils/logo.js';
import { getEncabezado, saveEncabezado } from '../utils/plantillas.js';
import { MateriaAsignableRow, labelLapso } from './AgregarMateriaModal.js';
import { X, FileSpreadsheet, Printer, Users, AlertTriangle } from 'lucide-react';
import { useModalUx } from '../hooks/useModalUx.js';
import { conTituloProfesor } from '../utils/profesorNombre.js';

// Filas de carga necesarias para el reporte (subconjunto de CargaRow)
export type ReporteRow = MateriaAsignableRow & {
  pnf_saga_id?: number | null;
  prof_cedula?: string | null;
  prof_nacionalidad?: string | null;
  contrato_nombre?: string | null;
};

type TipoLapso = 'TRIMESTRAL' | 'SEMESTRAL';
type LapsoRef = { n: number; tipo: TipoLapso };

interface ProfReporte {
  nombre: string; // APELLIDOS NOMBRES en mayúsculas
  cedula: number; // para ordenar
  dedicacion: string; // tipo de contrato; vacío si no tiene
  items: ReporteRow[];
  total: number;
}

interface HojaReporte {
  nombreHoja: string;
  lapsoLabel: string; // 'TRIMESTRE I'
  pnfTexto: string; // texto que reemplaza a {PNF}
  profes: ProfReporte[];
}

// Reporte anual: una materia×sección pivoteada con sus horas en cada lapso
// del régimen (misma fusión que la vista "Todos los lapsos" de Carga Docente)
interface ItemAnual {
  base: ReporteRow;
  horasPorLapso: Map<number, number>;
}

interface ProfAnual {
  nombre: string;
  cedula: number;
  dedicacion: string;
  items: ItemAnual[];
  totalPorLapso: Map<number, number>;
}

interface HojaAnual {
  nombreHoja: string;
  tipo: TipoLapso;
  lapsosHoja: number[]; // lapsos presentes del régimen, ordenados ([1,2,3] / [1,2])
  lapsoLabel: string; // 'ANUAL'
  pnfTexto: string;
  profes: ProfAnual[];
}

const romano = (n: number): string => ['I', 'II', 'III', 'IV', 'V', 'VI'][n - 1] ?? String(n);

const lapsoTitulo = (l: LapsoRef): string =>
  `${l.tipo === 'SEMESTRAL' ? 'SEMESTRE' : 'TRIMESTRE'} ${romano(l.n)}`;

// Nombre corto de PNF para hoja/archivo: 'P.N.F EN MEDICINA VETERINARIA' -> 'MEDICINA VETERINARIA'
const pnfCorto = (pnf: string): string =>
  pnf.replace(/^\s*(P\.?\s*N\.?\s*F\.?|PNF)\s*/i, '').replace(/^(EN|DE)\s+/i, '').trim() || pnf.trim();

// Factoría: devuelve una función que genera nombres de hoja únicos y válidos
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

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Encabezado por defecto (editable en el modal). Placeholders: {PNF} {LAPSO} {PERIODO}
const HEADER_DEFAULT = [
  'PERSONAL DOCENTE',
  'P.N.F EN {PNF}',
  'U.P.T. DE LOS LLANOS "JUANA RAMÍREZ", EXTENSIÓN ALTAGRACIA DE ORITUCO',
  'CARGA ACADÉMICA {LAPSO}',
  '{PERIODO}',
];

interface ReporteCargaModalProps {
  isOpen: boolean;
  onClose: () => void;
  rows: ReporteRow[];
  profesores: Profesor[];
  periodo: string | null;
  periodoNombre?: string | null;
}

export const ReporteCargaModal: React.FC<ReporteCargaModalProps> = ({
  isOpen,
  onClose,
  rows,
  profesores,
  periodo,
  periodoNombre,
}) => {
  const [pnfSel, setPnfSel] = useState<number[]>([]); // vacío = reporte general
  const [lapsoSel, setLapsoSel] = useState<string[]>([]); // vacío = todos los lapsos
  const [incluirOtrosPnf, setIncluirOtrosPnf] = useState(false); // incluir docentes de otros PNF con materias del PNF seleccionado
  const [incluirSinAsignar, setIncluirSinAsignar] = useState(false); // agrega un bloque "Sin Profesor" al final de cada hoja
  const [incluirPlaceholders, setIncluirPlaceholders] = useState(true); // desmarcar excluye a los docentes sustitutos
  const [reporteAnual, setReporteAnual] = useState(false); // hoja(s) pivotada(s) por régimen (T1-T3 / S1-S2)
  const [header, setHeader] = useState<string[]>(HEADER_DEFAULT);
  const [vista, setVista] = useState<'seleccion' | 'encabezado'>('seleccion');
  // Evita guardar el default sobre la plantilla de BD antes de cargarla
  const headerListo = useRef(false);

  // Al abrir el modal se carga la plantilla guardada (reporte 'carga_docente')
  useEffect(() => {
    if (!isOpen) {
      headerListo.current = false;
      return;
    }
    getEncabezado('carga_docente')
      .then((guardado) => {
        if (guardado) setHeader(guardado);
      })
      .catch(() => {})
      .finally(() => {
        headerListo.current = true;
      });
  }, [isOpen]);

  // Guardado automático con debounce tras cada edición (también el Restaurar)
  useEffect(() => {
    if (!isOpen || !headerListo.current) return;
    const t = setTimeout(() => {
      saveEncabezado('carga_docente', header).catch(() => {});
    }, 800);
    return () => clearTimeout(t);
  }, [header, isOpen]);
  const [generando, setGenerando] = useState(false);
  const [aviso, setAviso] = useState<string | null>(null);

  const profMap = useMemo(() => new Map(profesores.map((p) => [p.id, p])), [profesores]);

  // Opciones de PNF según el PNF asociado del docente
  const pnfOptions = useMemo(() => {
    const map = new Map<number, string>();
    for (const p of profesores) {
      if (p.pnf_saga_id != null && !map.has(p.pnf_saga_id)) {
        map.set(p.pnf_saga_id, p.pnf_nombre || `PNF #${p.pnf_saga_id}`);
      }
    }
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [profesores]);

  // Lapsos presentes en los datos: TRIMESTRAL 1..n, luego SEMESTRAL 1..n
  const lapsos = useMemo<LapsoRef[]>(
    () =>
      (['TRIMESTRAL', 'SEMESTRAL'] as const).flatMap((tipo) =>
        [...new Set(rows.filter((r) => r.tipo_proyeccion === tipo).map((r) => r.trimestre))]
          .sort((a, b) => a - b)
          .map((n) => ({ n, tipo }))
      ),
    [rows]
  );

  // Agrupa filas por docente dentro de un lapso; filtra por PNF asociado (null = todos)
  const profesDe = (lapso: LapsoRef, pnfId: number | null): ProfReporte[] => {
    const grupos = new Map<number, ReporteRow[]>();
    const sinAsignar: ReporteRow[] = [];
    for (const r of rows) {
      if (r.tipo_proyeccion !== lapso.tipo || r.trimestre !== lapso.n) continue;
      if (r.profesor_id == null) {
        // Materias sin docente: van al bloque "Sin Profesor" cuando el check está activo.
        // En hoja por PNF solo entran las del PNF seleccionado (por PNF de la materia).
        if (incluirSinAsignar && (pnfId === null || r.pnf_saga_id === pnfId)) {
          sinAsignar.push(r);
        }
        continue;
      }
      const prof = profMap.get(r.profesor_id);
      // Check "Incluir sustitutos": desmarcado, los docentes placeholder no salen en el reporte
      if (!incluirPlaceholders && prof?.es_placeholder) continue;
      if (pnfId !== null) {
        if (incluirOtrosPnf) {
          // Docentes del propio PNF: todas sus materias. Docentes de otros PNF:
          // solo entran si tienen materias del PNF seleccionado y solo se listan esas
          const esPropio = prof?.pnf_saga_id === pnfId;
          if (!esPropio && r.pnf_saga_id !== pnfId) continue;
        } else if (prof?.pnf_saga_id !== pnfId) {
          continue;
        }
      }
      let g = grupos.get(r.profesor_id);
      if (!g) {
        g = [];
        grupos.set(r.profesor_id, g);
      }
      g.push(r);
    }
    const lista = [...grupos.entries()]
      .map(([id, items]) => {
        const prof = profMap.get(id);
        const nombreBase =
          (prof ? `${prof.apellidos} ${prof.nombres}` : `${items[0].prof_apellidos ?? ''} ${items[0].prof_nombres ?? ''}`)
            .trim() || `Docente #${id}`;
        const nombre = conTituloProfesor(
          nombreBase,
          prof?.titulo_abreviatura ?? items[0].prof_titulo_abreviatura
        ).toUpperCase();
        const cedula = parseInt(prof?.cedula ?? items[0].prof_cedula ?? '', 10) || Number.MAX_SAFE_INTEGER;
        const dedicacion = prof?.tipo_contrato_nombre ?? items[0].contrato_nombre ?? '';
        items.sort((a, b) => a.materia_nombre.localeCompare(b.materia_nombre));
        return { nombre, cedula, dedicacion, items, total: items.reduce((acc, r) => acc + (r.horas_semanales || 0), 0) };
      })
      .sort((a, b) => a.cedula - b.cedula);
    // Bloque "Sin Profesor": siempre al final de la hoja, como un docente más
    if (sinAsignar.length > 0) {
      sinAsignar.sort((a, b) => a.materia_nombre.localeCompare(b.materia_nombre));
      lista.push({
        nombre: 'SIN PROFESOR',
        cedula: Number.MAX_SAFE_INTEGER,
        dedicacion: '',
        items: sinAsignar,
        total: sinAsignar.reduce((acc, r) => acc + (r.horas_semanales || 0), 0),
      });
    }
    return lista;
  };

  // Versión anual de profesDe: agrupa por docente TODAS las filas de un régimen
  // (sin filtro de lapso) y pivotea cada materia×sección en una sola fila con
  // horas por lapso — mismo merge que la vista "Todos los lapsos" de la página.
  const profesAnualDe = (tipo: TipoLapso, pnfId: number | null): ProfAnual[] => {
    const grupos = new Map<number, ReporteRow[]>();
    const sinAsignar: ReporteRow[] = [];
    for (const r of rows) {
      if (r.tipo_proyeccion !== tipo) continue;
      if (r.profesor_id == null) {
        if (incluirSinAsignar && (pnfId === null || r.pnf_saga_id === pnfId)) {
          sinAsignar.push(r);
        }
        continue;
      }
      const prof = profMap.get(r.profesor_id);
      // Check "Incluir sustitutos": desmarcado, los docentes placeholder no salen en el reporte
      if (!incluirPlaceholders && prof?.es_placeholder) continue;
      if (pnfId !== null) {
        if (incluirOtrosPnf) {
          const esPropio = prof?.pnf_saga_id === pnfId;
          if (!esPropio && r.pnf_saga_id !== pnfId) continue;
        } else if (prof?.pnf_saga_id !== pnfId) {
          continue;
        }
      }
      let g = grupos.get(r.profesor_id);
      if (!g) {
        g = [];
        grupos.set(r.profesor_id, g);
      }
      g.push(r);
    }

    // Pivotea: una fila por materia×sección, horas acumuladas por lapso
    const pivotar = (items: ReporteRow[]): ItemAnual[] => {
      const merged = new Map<string, ItemAnual>();
      for (const r of items) {
        const k = `${r.materia_id}:${r.seccion_id}`;
        let e = merged.get(k);
        if (!e) {
          e = { base: r, horasPorLapso: new Map() };
          merged.set(k, e);
        }
        e.horasPorLapso.set(
          r.trimestre,
          (e.horasPorLapso.get(r.trimestre) || 0) + (r.horas_semanales || 0)
        );
      }
      return [...merged.values()].sort((a, b) =>
        a.base.materia_nombre.localeCompare(b.base.materia_nombre)
      );
    };

    const lista = [...grupos.entries()]
      .map(([id, items]) => {
        const prof = profMap.get(id);
        const nombreBase =
          (prof ? `${prof.apellidos} ${prof.nombres}` : `${items[0].prof_apellidos ?? ''} ${items[0].prof_nombres ?? ''}`)
            .trim() || `Docente #${id}`;
        const nombre = conTituloProfesor(
          nombreBase,
          prof?.titulo_abreviatura ?? items[0].prof_titulo_abreviatura
        ).toUpperCase();
        const cedula = parseInt(prof?.cedula ?? items[0].prof_cedula ?? '', 10) || Number.MAX_SAFE_INTEGER;
        const dedicacion = prof?.tipo_contrato_nombre ?? items[0].contrato_nombre ?? '';
        const totalPorLapso = new Map<number, number>();
        for (const r of items) {
          totalPorLapso.set(r.trimestre, (totalPorLapso.get(r.trimestre) || 0) + (r.horas_semanales || 0));
        }
        return { nombre, cedula, dedicacion, items: pivotar(items), totalPorLapso };
      })
      .sort((a, b) => a.cedula - b.cedula);

    // Bloque "Sin Profesor": siempre al final de la hoja, como un docente más
    if (sinAsignar.length > 0) {
      const totalPorLapso = new Map<number, number>();
      for (const r of sinAsignar) {
        totalPorLapso.set(r.trimestre, (totalPorLapso.get(r.trimestre) || 0) + (r.horas_semanales || 0));
      }
      lista.push({
        nombre: 'SIN PROFESOR',
        cedula: Number.MAX_SAFE_INTEGER,
        dedicacion: '',
        items: pivotar(sinAsignar),
        totalPorLapso,
      });
    }
    return lista;
  };

  // Una hoja por (PNF seleccionado × lapso) — o por lapso cuando es reporte general
  const hojas = useMemo<HojaReporte[]>(() => {
    const nombrarHoja = crearNombradorHojas();
    const lista: HojaReporte[] = [];
    // Sin selección se incluyen todos; con selección solo los marcados.
    // Cada hoja se crea solo si hay datos (docentes con carga) en ese lapso.
    // Con reporte anual y sin lapsos seleccionados, solo salen las hojas anuales;
    // con lapsos marcados, se agregan las hojas de esos lapsos además de las anuales
    const lapsosUso =
      lapsoSel.length > 0
        ? lapsos.filter((l) => lapsoSel.includes(`${l.tipo}:${l.n}`))
        : reporteAnual
          ? []
          : lapsos;
    if (pnfSel.length === 0) {
      for (const lapso of lapsosUso) {
        const profes = profesDe(lapso, null);
        if (profes.length === 0) continue;
        lista.push({
          nombreHoja: nombrarHoja(`General ${lapso.tipo === 'SEMESTRAL' ? 'S' : 'T'}-${lapso.n}`),
          lapsoLabel: lapsoTitulo(lapso),
          pnfTexto: 'TODOS LOS PROGRAMAS',
          profes,
        });
      }
    } else {
      for (const pnfId of pnfSel) {
        const pnfNombre = pnfOptions.find(([id]) => id === pnfId)?.[1] ?? `PNF ${pnfId}`;
        for (const lapso of lapsosUso) {
          const profes = profesDe(lapso, pnfId);
          if (profes.length === 0) continue;
          lista.push({
            nombreHoja: nombrarHoja(`${pnfCorto(pnfNombre)} ${lapso.tipo === 'SEMESTRAL' ? 'S' : 'T'}-${lapso.n}`),
            lapsoLabel: lapsoTitulo(lapso),
            pnfTexto: pnfCorto(pnfNombre).toUpperCase(),
            profes,
          });
        }
      }
    }
    return lista;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pnfSel, lapsoSel, reporteAnual, incluirOtrosPnf, incluirSinAsignar, incluirPlaceholders, lapsos, rows, profMap, pnfOptions]);

  // Hojas anuales pivotadas: una por régimen presente en los datos (T1-T3
  // trimestral / S1-S2 semestral), por cada PNF seleccionado o "General"
  const hojasAnuales = useMemo<HojaAnual[]>(() => {
    if (!reporteAnual) return [];
    const nombrarHoja = crearNombradorHojas();
    const lista: HojaAnual[] = [];
    for (const tipo of ['TRIMESTRAL', 'SEMESTRAL'] as const) {
      const lapsosHoja = [
        ...new Set(rows.filter((r) => r.tipo_proyeccion === tipo).map((r) => r.trimestre)),
      ].sort((a, b) => a - b);
      if (lapsosHoja.length === 0) continue;
      const tag = tipo === 'SEMESTRAL' ? 'Anual S' : 'Anual T';
      const armar = (pnfId: number | null, pnfNombre: string | null) => {
        const profes = profesAnualDe(tipo, pnfId);
        if (profes.length === 0) return;
        lista.push({
          nombreHoja: nombrarHoja(pnfNombre ? `${pnfCorto(pnfNombre)} ${tag}` : `General ${tag}`),
          tipo,
          lapsosHoja,
          lapsoLabel: 'ANUAL',
          pnfTexto: pnfNombre ? pnfCorto(pnfNombre).toUpperCase() : 'TODOS LOS PROGRAMAS',
          profes,
        });
      };
      if (pnfSel.length === 0) {
        armar(null, null);
      } else {
        for (const pnfId of pnfSel) {
          armar(pnfId, pnfOptions.find(([id]) => id === pnfId)?.[1] ?? `PNF ${pnfId}`);
        }
      }
    }
    return lista;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reporteAnual, pnfSel, incluirOtrosPnf, incluirSinAsignar, incluirPlaceholders, rows, profMap, pnfOptions]);

  const linea = (tpl: string, hoja: { lapsoLabel: string; pnfTexto: string }): string =>
    tpl
      .replace(/\{PNF\}/gi, hoja.pnfTexto)
      .replace(/\{LAPSO\}/gi, hoja.lapsoLabel)
      .replace(/\{PERIODO\}/gi, periodoNombre || periodo || '');

  // ------------------------- EXCEL -------------------------
  const generarExcel = async () => {
    setGenerando(true);
    try {
      const wb = new ExcelJS.Workbook();
      const thin: Partial<ExcelJS.Border> = { style: 'thin' };
      const borde: Partial<ExcelJS.Borders> = { top: thin, left: thin, bottom: thin, right: thin };
      const centrado: Partial<ExcelJS.Alignment> = { horizontal: 'center', vertical: 'middle' };
      const centradoWrap: Partial<ExcelJS.Alignment> = {
        horizontal: 'center',
        vertical: 'middle',
        wrapText: true,
      };
      const fuenteDatos: Partial<ExcelJS.Font> = { size: 9 };
      const logoImg = wb.addImage({ base64: await logoBase64(), extension: 'png' });

      // Datos. Para que un docente no quede partido entre páginas impresas
      // se estima la altura de su bloque (filas con texto envuelto) y se
      // inserta un salto de página manual antes del bloque que no quepa.
      const anchoCol = { A: 34, B: 46, C: 26, I: 16 };
      const lineasWrap = (texto: string | null | undefined, ancho: number) =>
        Math.max(1, Math.ceil((texto || '').length / (ancho * 1.15)));
      const altoItem = (item: ReporteRow) =>
        Math.max(
          15,
          Math.max(
            lineasWrap(item.materia_nombre, anchoCol.B),
            lineasWrap(item.pnf_nombre, anchoCol.C)
          ) * 12.5 + 4
        );
      // Carta apaisada: ~500pt útiles menos el encabezado repetido (filas 1-8 ≈ 140pt)
      const CAP_DATOS = 355;

      for (const hoja of hojas) {
        const ws = wb.addWorksheet(hoja.nombreHoja);
        // Numeración "página/total" en la esquina superior derecha de cada página impresa
        ws.headerFooter = { oddHeader: '&R&P/&N' };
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
        ws.columns = [
          { width: 34 }, // A Profesor
          { width: 46 }, // B Unidad Curricular
          { width: 26 }, // C PNF
          { width: 13 }, // D Trayecto
          { width: 10 }, // E Sección
          { width: 10 }, // F Turno
          { width: 8 },  // G Horas por U/C
          { width: 8 },  // H Total de Horas
          { width: 16 }, // I Dedicación
        ];

        // Encabezado institucional (5 líneas, cada una combinada A:I)
        header.forEach((tpl, i) => {
          const r = ws.getRow(i + 1);
          ws.mergeCells(i + 1, 1, i + 1, 9);
          const cell = r.getCell(1);
          cell.value = linea(tpl, hoja);
          cell.font = { bold: true, size: 11 };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        });

        // Encabezados de tabla (filas 7-8)
        const fijos: Array<[string, string]> = [
          ['A7:A8', 'Profesor'],
          ['B7:B8', 'Unidad Curricular'],
          ['C7:C8', 'PNF'],
          ['D7:D8', 'Trayecto'],
          ['E7:E8', 'Sección'],
          ['F7:F8', 'Turno'],
          ['I7:I8', 'Dedicación'],
        ];
        for (const [rango, texto] of fijos) {
          ws.mergeCells(rango);
          const cell = ws.getCell(rango.split(':')[0]);
          cell.value = texto;
          cell.font = { bold: true };
          cell.alignment = centrado;
        }
        ws.mergeCells('G7:H7');
        const cTitulo = ws.getCell('G7');
        cTitulo.value = hoja.lapsoLabel;
        cTitulo.font = { bold: true };
        cTitulo.alignment = centrado;
        const cHrs = ws.getCell('G8');
        cHrs.value = 'Horas por U/C';
        const cTot = ws.getCell('H8');
        cTot.value = 'Total de Horas';
        for (const c of [cHrs, cTot]) {
          c.font = { bold: true };
          c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
        }
        ws.getRow(7).height = 18;
        ws.getRow(8).height = 30;

        let resto = CAP_DATOS;

        let fila = 9;
        for (const prof of hoja.profes) {
          const inicio = fila;
          let altoBloque = 0;
          for (const item of prof.items) {
            const r = ws.getRow(fila);
            r.getCell(2).value = item.materia_nombre;
            r.getCell(3).value = item.pnf_nombre;
            r.getCell(4).value = item.trayecto_nombre;
            r.getCell(5).value = item.seccion_nombre;
            r.getCell(6).value = item.turno_nombre;
            r.getCell(7).value = item.horas_semanales;
            r.getCell(2).alignment = { vertical: 'middle', wrapText: true };
            for (const col of [3, 4, 5, 6, 7]) {
              r.getCell(col).alignment = col === 3 ? centradoWrap : centrado;
            }
            for (const col of [2, 3, 4, 5, 6, 7]) r.getCell(col).font = fuenteDatos;
            altoBloque += altoItem(item);
            fila++;
          }
          // El bloque también debe alojar el nombre y la dedicación combinados
          altoBloque = Math.max(
            altoBloque,
            lineasWrap(prof.nombre, anchoCol.A) * 12.5 + 4,
            lineasWrap(prof.dedicacion, anchoCol.I) * 12.5 + 4
          );
          if (altoBloque > resto && inicio > 9) {
            ws.getRow(inicio - 1).addPageBreak();
            resto = CAP_DATOS;
          }
          resto -= altoBloque;
          const fin = fila - 1;
          if (fin > inicio) {
            ws.mergeCells(inicio, 1, fin, 1);
            ws.mergeCells(inicio, 8, fin, 8);
            ws.mergeCells(inicio, 9, fin, 9);
          }
          const cNom = ws.getCell(inicio, 1);
          cNom.value = prof.nombre;
          cNom.font = { size: 9, bold: true };
          cNom.alignment = { vertical: 'middle', wrapText: true };
          const cTotal = ws.getCell(inicio, 8);
          cTotal.value = prof.total;
          cTotal.font = { bold: true, size: 10 };
          cTotal.alignment = centrado;
          const cDed = ws.getCell(inicio, 9);
          cDed.value = prof.dedicacion || null;
          cDed.font = fuenteDatos;
          cDed.alignment = centradoWrap;
        }
        const ultima = fila - 1;

        // Bordes en toda la tabla (encabezados + datos)
        for (let f = 7; f <= ultima; f++) {
          for (let c = 1; c <= 9; c++) {
            ws.getCell(f, c).border = borde;
          }
        }

        // Área de impresión + página configurada (carta, ajusta al ancho)
        ws.pageSetup = {
          paperSize: 5, // Carta
          orientation: 'landscape',
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 0,
          margins: { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
          printArea: `A1:I${ultima}`,
          printTitlesRow: '1:8',
        } as ExcelJS.PageSetup;
      }

      // Hojas anuales pivotadas: una fila por materia con un par de columnas
      // (Horas por U/C + Total) por cada lapso del régimen
      for (const hoja of hojasAnuales) {
        const ws = wb.addWorksheet(hoja.nombreHoja);
        ws.headerFooter = { oddHeader: '&R&P/&N' };
        ws.addImage(logoImg, {
          tl: {
            nativeCol: 0,
            nativeColOff: 200025,
            nativeRow: 0,
            nativeRowOff: 6858000,
          } as unknown as { col: number; row: number },
          ext: { width: 127, height: 60 },
        });

        const nLapsos = hoja.lapsosHoja.length;
        const colDed = 7 + nLapsos * 2; // última columna: Dedicación
        const ultimaLetra = String.fromCharCode(64 + colDed);
        ws.columns = [
          { width: 34 }, // A Profesor
          { width: 46 }, // B Unidad Curricular
          { width: 26 }, // C PNF
          { width: 13 }, // D Trayecto
          { width: 10 }, // E Sección
          { width: 10 }, // F Turno
          ...Array.from({ length: nLapsos * 2 }, () => ({ width: 8 })),
          { width: 16 }, // Dedicación
        ];

        // Encabezado institucional combinado hasta la última columna
        header.forEach((tpl, i) => {
          const r = ws.getRow(i + 1);
          ws.mergeCells(i + 1, 1, i + 1, colDed);
          const cell = r.getCell(1);
          cell.value = linea(tpl, hoja);
          cell.font = { bold: true, size: 11 };
          cell.alignment = { horizontal: 'center', vertical: 'middle' };
        });

        // Encabezados de tabla (filas 7-8): fijos + un grupo por lapso
        const fijosAnual: Array<[number, string]> = [
          [1, 'Profesor'],
          [2, 'Unidad Curricular'],
          [3, 'PNF'],
          [4, 'Trayecto'],
          [5, 'Sección'],
          [6, 'Turno'],
          [colDed, 'Dedicación'],
        ];
        for (const [c, texto] of fijosAnual) {
          ws.mergeCells(7, c, 8, c);
          const cell = ws.getCell(7, c);
          cell.value = texto;
          cell.font = { bold: true };
          cell.alignment = centrado;
        }
        hoja.lapsosHoja.forEach((n, i) => {
          const c1 = 7 + i * 2;
          ws.mergeCells(7, c1, 7, c1 + 1);
          const cTitulo = ws.getCell(7, c1);
          cTitulo.value = lapsoTitulo({ n, tipo: hoja.tipo });
          cTitulo.font = { bold: true };
          cTitulo.alignment = centrado;
          const cHrs = ws.getCell(8, c1);
          cHrs.value = 'Horas por U/C';
          const cTot = ws.getCell(8, c1 + 1);
          cTot.value = 'Total de Horas';
          for (const c of [cHrs, cTot]) {
            c.font = { bold: true };
            c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
          }
        });
        ws.getRow(7).height = 18;
        ws.getRow(8).height = 30;

        let resto = CAP_DATOS;
        let fila = 9;
        for (const prof of hoja.profes) {
          const inicio = fila;
          let altoBloque = 0;
          for (const item of prof.items) {
            const r = ws.getRow(fila);
            r.getCell(2).value = item.base.materia_nombre;
            r.getCell(3).value = item.base.pnf_nombre;
            r.getCell(4).value = item.base.trayecto_nombre;
            r.getCell(5).value = item.base.seccion_nombre;
            r.getCell(6).value = item.base.turno_nombre;
            hoja.lapsosHoja.forEach((n, i) => {
              const cell = r.getCell(7 + i * 2);
              cell.value = item.horasPorLapso.get(n) ?? '—';
              cell.alignment = centrado;
              cell.font = fuenteDatos;
            });
            r.getCell(2).alignment = { vertical: 'middle', wrapText: true };
            for (const col of [3, 4, 5, 6]) {
              r.getCell(col).alignment = col === 3 ? centradoWrap : centrado;
            }
            for (const col of [2, 3, 4, 5, 6]) r.getCell(col).font = fuenteDatos;
            altoBloque += altoItem(item.base);
            fila++;
          }
          altoBloque = Math.max(
            altoBloque,
            lineasWrap(prof.nombre, anchoCol.A) * 12.5 + 4,
            lineasWrap(prof.dedicacion, anchoCol.I) * 12.5 + 4
          );
          if (altoBloque > resto && inicio > 9) {
            ws.getRow(inicio - 1).addPageBreak();
            resto = CAP_DATOS;
          }
          resto -= altoBloque;
          const fin = fila - 1;
          if (fin > inicio) {
            ws.mergeCells(inicio, 1, fin, 1);
            hoja.lapsosHoja.forEach((_n, i) => ws.mergeCells(inicio, 8 + i * 2, fin, 8 + i * 2));
            ws.mergeCells(inicio, colDed, fin, colDed);
          }
          const cNom = ws.getCell(inicio, 1);
          cNom.value = prof.nombre;
          cNom.font = { size: 9, bold: true };
          cNom.alignment = { vertical: 'middle', wrapText: true };
          hoja.lapsosHoja.forEach((n, i) => {
            const cTotal = ws.getCell(inicio, 8 + i * 2);
            cTotal.value = prof.totalPorLapso.get(n) ?? 0;
            cTotal.font = { bold: true, size: 10 };
            cTotal.alignment = centrado;
          });
          const cDed = ws.getCell(inicio, colDed);
          cDed.value = prof.dedicacion || null;
          cDed.font = fuenteDatos;
          cDed.alignment = centradoWrap;
        }
        const ultima = fila - 1;

        // Bordes en toda la tabla (encabezados + datos)
        for (let f = 7; f <= ultima; f++) {
          for (let c = 1; c <= colDed; c++) {
            ws.getCell(f, c).border = borde;
          }
        }

        ws.pageSetup = {
          paperSize: 5, // Carta
          orientation: 'landscape',
          fitToPage: true,
          fitToWidth: 1,
          fitToHeight: 0,
          margins: { left: 0.5, right: 0.5, top: 0.6, bottom: 0.6, header: 0.3, footer: 0.3 },
          printArea: `A1:${ultimaLetra}${ultima}`,
          printTitlesRow: '1:8',
        } as ExcelJS.PageSetup;
      }

      if (hojas.length === 0 && hojasAnuales.length === 0) {
        setAviso('No hay docentes con carga para la selección realizada.');
        return;
      }

      const buffer = await wb.xlsx.writeBuffer();
      const blob = new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const tagPnf = pnfSel.length === 0 ? 'General' : pnfSel.length === 1 ? pnfCorto(pnfOptions.find(([id]) => id === pnfSel[0])?.[1] ?? 'PNF') : 'Varios-PNF';
      a.href = url;
      a.download = `Carga_Docente_${tagPnf}_${periodo || ''}.xlsx`.replace(/\s+/g, '_');
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setGenerando(false);
    }
  };

  // ------------------------- IMPRESIÓN DIRECTA -------------------------
  const imprimir = async () => {
    if (hojas.length === 0 && hojasAnuales.length === 0) {
      setAviso('No hay docentes con carga para la selección realizada.');
      return;
    }
    const logo = await logoDataUri();
    const secciones = hojas
      .map((hoja) => {
        const encabezado = header
          .map((tpl) => `<div class="hline">${escapeHtml(linea(tpl, hoja))}</div>`)
          .join('');
        // Cada docente va en su propio <tbody> para que el salto de página
        // no lo divida: el navegador mueve el grupo completo a la hoja siguiente
        const filas = hoja.profes
          .map((prof) =>
            `<tbody class="grp">${prof.items
              .map((item, i) => {
                const tdProf =
                  i === 0 ? `<td rowspan="${prof.items.length}" class="prof">${escapeHtml(prof.nombre)}</td>` : '';
                const tdTot =
                  i === 0 ? `<td rowspan="${prof.items.length}" class="num tot">${prof.total}</td>` : '';
                const tdDed =
                  i === 0 ? `<td rowspan="${prof.items.length}" class="ded">${escapeHtml(prof.dedicacion)}</td>` : '';
                return `<tr>${tdProf}<td>${escapeHtml(item.materia_nombre)}</td><td>${escapeHtml(item.pnf_nombre)}</td><td>${escapeHtml(item.trayecto_nombre)}</td><td>${escapeHtml(item.seccion_nombre)}</td><td>${escapeHtml(item.turno_nombre)}</td><td class="num">${item.horas_semanales}</td>${tdTot}${tdDed}</tr>`;
              })
              .join('')}</tbody>`
          )
          .join('');
        return `<section class="hoja"><img class="logo" src="${logo}" alt="">${encabezado}
<table>
<thead>
<tr><th rowspan="2">Profesor</th><th rowspan="2">Unidad Curricular</th><th rowspan="2">PNF</th><th rowspan="2">Trayecto</th><th rowspan="2">Sección</th><th rowspan="2">Turno</th><th colspan="2">${escapeHtml(hoja.lapsoLabel)}</th><th rowspan="2">Dedicación</th></tr>
<tr><th class="v">Horas por U/C</th><th class="v">Total de Horas</th></tr>
</thead>
${filas}
</table></section>`;
      })
      .join('\n');

    // Secciones anuales pivotadas: un grupo de 2 columnas por lapso del régimen
    const seccionesAnuales = hojasAnuales
      .map((hoja) => {
        const encabezado = header
          .map((tpl) => `<div class="hline">${escapeHtml(linea(tpl, hoja))}</div>`)
          .join('');
        const filas = hoja.profes
          .map((prof) =>
            `<tbody class="grp">${prof.items
              .map((item, i) => {
                const tdProf =
                  i === 0 ? `<td rowspan="${prof.items.length}" class="prof">${escapeHtml(prof.nombre)}</td>` : '';
                const tdDed =
                  i === 0 ? `<td rowspan="${prof.items.length}" class="ded">${escapeHtml(prof.dedicacion)}</td>` : '';
                const tdsLapsos = hoja.lapsosHoja
                  .map((n) => {
                    const tdTot =
                      i === 0
                        ? `<td rowspan="${prof.items.length}" class="num tot">${prof.totalPorLapso.get(n) ?? 0}</td>`
                        : '';
                    return `<td class="num">${item.horasPorLapso.get(n) ?? '—'}</td>${tdTot}`;
                  })
                  .join('');
                return `<tr>${tdProf}<td>${escapeHtml(item.base.materia_nombre)}</td><td>${escapeHtml(item.base.pnf_nombre)}</td><td>${escapeHtml(item.base.trayecto_nombre)}</td><td>${escapeHtml(item.base.seccion_nombre)}</td><td>${escapeHtml(item.base.turno_nombre)}</td>${tdsLapsos}${tdDed}</tr>`;
              })
              .join('')}</tbody>`
          )
          .join('');
        const thLapsos = hoja.lapsosHoja
          .map((n) => `<th colspan="2">${escapeHtml(lapsoTitulo({ n, tipo: hoja.tipo }))}</th>`)
          .join('');
        const thSub = hoja.lapsosHoja
          .map(() => '<th class="v">Horas por U/C</th><th class="v">Total de Horas</th>')
          .join('');
        return `<section class="hoja"><img class="logo" src="${logo}" alt="">${encabezado}
<table>
<thead>
<tr><th rowspan="2">Profesor</th><th rowspan="2">Unidad Curricular</th><th rowspan="2">PNF</th><th rowspan="2">Trayecto</th><th rowspan="2">Sección</th><th rowspan="2">Turno</th>${thLapsos}<th rowspan="2">Dedicación</th></tr>
<tr>${thSub}</tr>
</thead>
${filas}
</table></section>`;
      })
      .join('\n');

    const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Carga Docente</title>
<style>
@page { size: letter landscape; margin: 1.5cm 1.5cm 1.2cm;
  @top-right { content: counter(page) ' / ' counter(pages);
               font-family: Calibri, Arial, sans-serif; font-size: 8pt; font-weight: bold; }
}
body { font-family: Calibri, Arial, sans-serif; font-size: 10pt; color: #000; }
.hoja { page-break-after: always; position: relative; }
.hoja:last-child { page-break-after: auto; }
img.logo { position: absolute; left: 0; top: 0; height: 1.3cm; }
.hline { text-align: center; font-weight: bold; line-height: 1.35; }
table { width: 100%; border-collapse: collapse; margin-top: 10px; }
thead { display: table-header-group; }
tbody.grp { break-inside: avoid; page-break-inside: avoid; }
tr { break-inside: avoid; page-break-inside: avoid; }
th, td { border: 1px solid #000; padding: 3px 4px; font-size: 9pt; }
th { text-align: center; vertical-align: middle; font-weight: bold; }
th.v { font-size: 7.5pt; }
td.num { text-align: center; }
td.prof { vertical-align: middle; font-weight: bold; }
td.tot { font-weight: bold; font-size: 11pt; vertical-align: middle; }
td.ded { text-align: center; vertical-align: middle; }
</style></head><body>${secciones}
${seccionesAnuales}</body></html>`;

    imprimirHtml(html);
  };

  useModalUx({ enabled: isOpen, onEscape: generando ? undefined : onClose });

  if (!isOpen) return null;

  const togglePnf = (id: number) =>
    setPnfSel((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  const toggleLapso = (key: string) =>
    setLapsoSel((prev) => (prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key]));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl w-full max-w-2xl max-h-[88vh] flex flex-col shadow-2xl overflow-hidden">
        <div className="modal-head px-6 py-5 border-b border-slate-800 bg-slate-950 shrink-0">
          <div className="flex items-center justify-between">
            <h3 className="text-base font-bold text-white flex items-center gap-2">
              <FileSpreadsheet className="w-5 h-5 text-emerald-400" />
              Reporte de Carga Docente
            </h3>
            <button onClick={onClose} className="text-slate-400 hover:text-white">
              <X className="w-5 h-5" />
            </button>
          </div>
          <p className="text-[11px] text-slate-400 mt-1">
            Genera el Excel con la carga académica por PNF del docente. Sin selección = reporte general.
          </p>
          {/* Pestañas: separa la selección del editor de encabezado */}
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
                    ? 'bg-emerald-600 text-white shadow-md'
                    : 'text-slate-400 hover:text-white hover:bg-slate-800/60'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {vista === 'encabezado' ? (
            <div>
              <label className="text-[11px] font-bold uppercase tracking-wider text-slate-400 block mb-2">
                Encabezado del reporte
              </label>
              <div className="space-y-1.5">
                {header.map((lineaTpl, i) => (
                  <input
                    key={i}
                    type="text"
                    value={lineaTpl}
                    onChange={(e) =>
                      setHeader((prev) => prev.map((l, j) => (j === i ? e.target.value : l)))
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-white focus:outline-none focus:ring-2 focus:ring-emerald-500"
                    placeholder={HEADER_DEFAULT[i]}
                  />
                ))}
              </div>
              <div className="flex items-center justify-between mt-1.5">
                <p className="text-[10px] text-slate-500">
                  Placeholders: <code className="text-slate-400">{'{PNF}'}</code>{' '}
                  <code className="text-slate-400">{'{LAPSO}'}</code>{' '}
                  <code className="text-slate-400">{'{PERIODO}'}</code>
                </p>
                <button
                  onClick={() => setHeader([...HEADER_DEFAULT])}
                  className="text-[10px] text-slate-400 hover:text-emerald-300 font-semibold cursor-pointer"
                >
                  Restaurar encabezado
                </button>
              </div>
            </div>
          ) : (
          <>
          {/* Selector de PNF del docente */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                <Users className="w-3.5 h-3.5" /> PNF del docente
              </label>
              {pnfSel.length > 0 && (
                <button
                  onClick={() => setPnfSel([])}
                  className="text-[10px] text-slate-400 hover:text-emerald-300 font-semibold cursor-pointer"
                >
                  Limpiar (reporte general)
                </button>
              )}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-36 overflow-y-auto bg-slate-950 border border-slate-800 rounded-xl p-2">
              {pnfOptions.length === 0 && (
                <span className="text-xs text-slate-500 italic px-2 py-1">Sin PNF asociados a docentes</span>
              )}
              {pnfOptions.map(([id, nombre]) => (
                <label
                  key={id}
                  className={`flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer text-xs transition-colors ${
                    pnfSel.includes(id)
                      ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                      : 'text-slate-300 hover:bg-slate-800/60 border border-transparent'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={pnfSel.includes(id)}
                    onChange={() => togglePnf(id)}
                    className="accent-emerald-500"
                  />
                  <span className="truncate">{nombre}</span>
                </label>
              ))}
            </div>
            <p className="text-[10px] text-slate-500 mt-1.5">
              Se genera una hoja por PNF × lapso. Sin selección, una hoja por lapso con todos los docentes.
            </p>
            {pnfSel.length > 0 && (
              <label
                className="mt-2 flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer select-none"
                title="Incluye docentes cuyo PNF asociado es distinto, solo si tienen materias del PNF seleccionado; en el reporte solo aparecen esas materias"
              >
                <input
                  type="checkbox"
                  checked={incluirOtrosPnf}
                  onChange={(e) => setIncluirOtrosPnf(e.target.checked)}
                  className="w-3.5 h-3.5 mt-0.5 accent-emerald-500 cursor-pointer"
                />
                <span>
                  <span className="font-semibold text-slate-300">Incluir docentes de otros PNF</span>: si
                  tienen materias de los PNF seleccionados, se agregan al reporte mostrando solo esas
                  materias
                </span>
              </label>
            )}
            <label
              className="mt-2 flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer select-none"
              title="Agrega al final de cada hoja un bloque 'Sin Profesor' con las materias que no tienen docente asignado"
            >
              <input
                type="checkbox"
                checked={incluirSinAsignar}
                onChange={(e) => setIncluirSinAsignar(e.target.checked)}
                className="w-3.5 h-3.5 mt-0.5 accent-emerald-500 cursor-pointer"
              />
              <span>
                <span className="font-semibold text-slate-300">Incluir materias sin profesor</span>: se
                agregan al final de cada hoja en un bloque &quot;Sin Profesor&quot;
              </span>
            </label>
            <label
              className="mt-2 flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer select-none"
              title="Marcado: los docentes sustitutos aparecen en el reporte. Desmarcado: se excluyen junto con sus materias asignadas"
            >
              <input
                type="checkbox"
                checked={incluirPlaceholders}
                onChange={(e) => setIncluirPlaceholders(e.target.checked)}
                className="w-3.5 h-3.5 mt-0.5 accent-emerald-500 cursor-pointer"
              />
              <span>
                <span className="font-semibold text-slate-300">Incluir profesores sustitutos</span>: al
                desmarcar, los docentes placeholder quedan fuera del reporte
              </span>
            </label>
          </div>

          {/* Selector de lapsos a incluir */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-[11px] font-bold uppercase tracking-wider text-slate-400">
                Lapsos a incluir
              </label>
              {lapsoSel.length > 0 && (
                <button
                  onClick={() => setLapsoSel([])}
                  className="text-[10px] text-slate-400 hover:text-emerald-300 font-semibold cursor-pointer"
                >
                  Limpiar (todos los lapsos)
                </button>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {lapsos.map((l) => {
                const key = `${l.tipo}:${l.n}`;
                const activo = lapsoSel.includes(key);
                return (
                  <label
                    key={key}
                    className={`flex items-center gap-2 px-3 py-1.5 rounded-lg cursor-pointer text-xs font-semibold transition-colors border ${
                      activo
                        ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                        : 'bg-slate-950 text-slate-300 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={activo}
                      onChange={() => toggleLapso(key)}
                      className="accent-emerald-500"
                    />
                    <span>{labelLapso(l.n, l.tipo)}</span>
                  </label>
                );
              })}
            </div>
            <p className="text-[10px] text-slate-500 mt-1.5">
              Sin selección se incluyen todos. Cada lapso genera su propia hoja solo si existen datos en él.
            </p>
            <label
              className="mt-2 flex items-start gap-2 text-[11px] text-slate-400 cursor-pointer select-none"
              title="Genera una hoja por régimen con los lapsos pivotados: una fila por materia y columnas T1-T3 (trimestral) o S1-S2 (semestral), igual que la vista 'Todos los lapsos' de Carga Docente"
            >
              <input
                type="checkbox"
                checked={reporteAnual}
                onChange={(e) => setReporteAnual(e.target.checked)}
                className="w-3.5 h-3.5 mt-0.5 accent-emerald-500 cursor-pointer"
              />
              <span>
                <span className="font-semibold text-slate-300">Generar reporte anual</span>: una hoja
                por régimen con todos los trimestres o semestres pivotados por materia. Sin lapsos
                marcados solo salen las anuales; con lapsos marcados se agregan las hojas de esos
                lapsos
              </span>
            </label>
          </div>
          </>
          )}
        </div>

        <div className="px-6 py-4 border-t border-slate-800 bg-slate-950 shrink-0 flex items-center justify-end gap-2">
          {aviso && (
            <span className="mr-auto text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-1.5 inline-flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
              {aviso}
              <button onClick={() => setAviso(null)} className="hover:text-white cursor-pointer">
                <X className="w-3 h-3" />
              </button>
            </span>
          )}
          <button
            onClick={imprimir}
            className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 rounded-xl text-xs font-semibold flex items-center gap-2 transition-colors cursor-pointer"
          >
            <Printer className="w-4 h-4" />
            <span>Imprimir</span>
          </button>
          <button
            onClick={generarExcel}
            disabled={generando}
            className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-semibold flex items-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
          >
            <FileSpreadsheet className="w-4 h-4" />
            <span>{generando ? 'Generando...' : 'Generar Excel'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
