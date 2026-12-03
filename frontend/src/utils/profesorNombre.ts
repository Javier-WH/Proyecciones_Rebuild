// Antepone la abreviatura del título académico a un nombre ya formateado.
// Se conserva el orden de nombres/apellidos propio de cada vista.
export const conTituloProfesor = (nombre: string, abreviatura?: string | null): string => {
  const base = nombre.trim();
  const titulo = (abreviatura ?? '').trim();
  if (!base) return titulo;
  return titulo ? `${titulo} ${base}` : base;
};
