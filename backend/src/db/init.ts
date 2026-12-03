import mysql from 'mysql2/promise';
import { env } from '../config/env.js';
import { hashPassword } from '../utils/security.js';

export async function initializeDatabase() {
  console.log('🔄 Verificando e inicializando base de datos MySQL/MariaDB...');
  
  // 1. Conexión sin especificar base de datos para asegurarnos de que la BD existe
  const tempConnection = await mysql.createConnection({
    host: env.DB_HOST,
    port: env.DB_PORT,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
  });

  await tempConnection.query(`CREATE DATABASE IF NOT EXISTS \`${env.DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`);
  await tempConnection.end();

  // 2. Conectar a la base de datos recién creada/existente
  const db = await mysql.createConnection({
    host: env.DB_HOST,
    port: env.DB_PORT,
    user: env.DB_USER,
    password: env.DB_PASSWORD,
    database: env.DB_NAME,
  });

  // 3. Crear tabla de Usuarios
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      username VARCHAR(100) NOT NULL UNIQUE,
      password VARCHAR(255) NOT NULL,
      nombre VARCHAR(150) NOT NULL,
      apellido VARCHAR(150) NOT NULL,
      email VARCHAR(150) NULL UNIQUE,
      role ENUM('SUPER_USUARIO', 'ADMINISTRADOR', 'REGULAR', 'PROFESOR') NOT NULL DEFAULT 'REGULAR',
      pnf_saga_id INT NULL,
      profesor_cedula VARCHAR(50) NULL,
      token_version INT NOT NULL DEFAULT 0,
      activo TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_username (username),
      INDEX idx_role (role)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 4. Crear tabla de PNFs
  await db.query(`
    CREATE TABLE IF NOT EXISTS pnf (
      id INT AUTO_INCREMENT PRIMARY KEY,
      saga_id INT UNIQUE NOT NULL,
      nombre VARCHAR(255) NOT NULL,
      codigo VARCHAR(50) NULL,
      color VARCHAR(7) NULL,
      tipo ENUM('TRIMESTRAL', 'SEMESTRAL') DEFAULT 'TRIMESTRAL',
      activo TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_saga_id (saga_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 5. Crear tabla de Trayectos
  await db.query(`
    CREATE TABLE IF NOT EXISTS trayectos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      saga_id INT UNIQUE NOT NULL,
      nombre VARCHAR(100) NOT NULL,
      orden INT DEFAULT 1,
      INDEX idx_saga_id (saga_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 6. Crear tabla de Turnos
  // saga_id NULL = turno local (respaldo cuando SAGA no está disponible).
  // dias_semana: CSV de días hábiles del turno, 1=Lunes … 7=Domingo.
  await db.query(`
    CREATE TABLE IF NOT EXISTS turnos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      saga_id INT UNIQUE NULL,
      nombre VARCHAR(50) NOT NULL,
      dias_semana VARCHAR(20) NOT NULL DEFAULT '1,2,3,4,5',
      activo TINYINT(1) DEFAULT 1,
      INDEX idx_saga_id (saga_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // En instalaciones viejas saga_id era NOT NULL: relajar para permitir turnos locales
  const [sagaIdCol] = await db.query<any[]>(
    `SELECT IS_NULLABLE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'turnos' AND COLUMN_NAME = 'saga_id'`,
    [env.DB_NAME]
  );
  if (sagaIdCol.length > 0 && sagaIdCol[0].IS_NULLABLE === 'NO') {
    await db.query('ALTER TABLE turnos MODIFY saga_id INT NULL');
    console.log("✅ Columna 'saga_id' de turnos ahora admite NULL (turnos locales)");
  }

  // horas_jornada: horas de clase semanales del turno. Default 30; los turnos
  // "diurnos" (jornada completa) arrancan en 60. Se usará para validar
  // proyecciones y bloques de turno.
  const [jornadaCol] = await db.query<any[]>(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'turnos' AND COLUMN_NAME = 'horas_jornada'`,
    [env.DB_NAME]
  );
  if (jornadaCol.length === 0) {
    await db.query("ALTER TABLE turnos ADD COLUMN horas_jornada INT NOT NULL DEFAULT 30 AFTER activo");
    await db.query("UPDATE turnos SET horas_jornada = 60 WHERE UPPER(nombre) LIKE '%DIURNO%'");
    console.log("✅ Columna 'horas_jornada' agregada a turnos (30h por defecto, 60h en diurnos)");
  }

  // 6b. Bloques horarios por turno (horas de clase y recesos).
  // es_receso=1 = bloque no asignable (se muestra en la grilla como RECESO).
  await db.query(`
    CREATE TABLE IF NOT EXISTS turno_bloques (
      id INT AUTO_INCREMENT PRIMARY KEY,
      turno_id INT NOT NULL,
      orden INT NOT NULL DEFAULT 1,
      hora_inicio TIME NOT NULL,
      hora_fin TIME NOT NULL,
      es_receso TINYINT(1) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_bloque (turno_id, orden),
      FOREIGN KEY (turno_id) REFERENCES turnos(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 6b. Tabla de Periodos Académicos
  await db.query(`
    CREATE TABLE IF NOT EXISTS periodos_academicos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      codigo VARCHAR(50) UNIQUE NOT NULL,
      nombre VARCHAR(150) NOT NULL,
      fecha_inicio DATE NULL,
      fecha_fin DATE NULL,
      estado ENUM('PLANIFICACION', 'ACTIVO', 'CERRADO') DEFAULT 'ACTIVO',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_estado (estado)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Insertar periodo inicial por defecto si la tabla está vacía
  const [existingPeriodos] = await db.query<any[]>('SELECT id FROM periodos_academicos LIMIT 1');
  if (existingPeriodos.length === 0) {
    await db.query(`
      INSERT INTO periodos_academicos (codigo, nombre, estado) 
      VALUES ('2026-1', 'Periodo Académico I - 2026', 'ACTIVO')
    `);
    console.log('✅ Periodo académico inicial por defecto creado: 2026-1');
  }

  // 7. Crear tabla de Proyecciones Académicas
  await db.query(`
    CREATE TABLE IF NOT EXISTS proyecciones (
      id INT AUTO_INCREMENT PRIMARY KEY,
      codigo VARCHAR(100) UNIQUE NOT NULL,
      nombre VARCHAR(255) NOT NULL,
      periodo_id INT NULL,
      pnf_saga_id INT NOT NULL,
      pnf_nombre VARCHAR(255) NOT NULL DEFAULT '',
      trayecto_saga_id INT NOT NULL,
      trayecto_nombre VARCHAR(100) NOT NULL DEFAULT '',
      maya_id INT NOT NULL,
      maya_descripcion VARCHAR(255) NOT NULL DEFAULT '',
      periodo_academico VARCHAR(50) NOT NULL,
      tipo_proyeccion ENUM('TRIMESTRAL', 'SEMESTRAL') DEFAULT 'TRIMESTRAL',
      activa TINYINT(1) DEFAULT 1,
      creado_por INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (creado_por) REFERENCES users(id) ON DELETE CASCADE,
      INDEX idx_pnf_activa (pnf_saga_id, activa)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 7b. Tabla de Materias asociadas a una Proyección
  // seccion_id NULL = materia general (aplica a todas las secciones);
  // con valor = materia exclusiva de esa sección (pensum/malla diferente)
  await db.query(`
    CREATE TABLE IF NOT EXISTS proyeccion_materias (
      id INT AUTO_INCREMENT PRIMARY KEY,
      proyeccion_id INT NOT NULL,
      seccion_id INT NULL,
      subject_saga_id INT NOT NULL,
      nombre VARCHAR(255) NOT NULL,
      horas_totales INT NOT NULL DEFAULT 0,
      horas_semanales INT NOT NULL DEFAULT 0,
      q1 TINYINT(1) DEFAULT 0,
      q2 TINYINT(1) DEFAULT 0,
      q3 TINYINT(1) DEFAULT 0,
      semestre1 TINYINT(1) DEFAULT 0,
      semestre2 TINYINT(1) DEFAULT 0,
      eliminada TINYINT(1) DEFAULT 0,
      FOREIGN KEY (proyeccion_id) REFERENCES proyecciones(id) ON DELETE CASCADE,
      INDEX idx_proyeccion (proyeccion_id),
      INDEX idx_seccion (seccion_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 7c. Tabla de Secciones asociadas a una Proyección
  // maya_id NULL = la sección usa el pensum general de la proyección
  await db.query(`
    CREATE TABLE IF NOT EXISTS proyeccion_secciones (
      id INT AUTO_INCREMENT PRIMARY KEY,
      proyeccion_id INT NOT NULL,
      nombre VARCHAR(100) NOT NULL,
      turno_saga_id INT NOT NULL DEFAULT 0,
      turno_nombre VARCHAR(50) NOT NULL,
      estudiantes_estimados INT DEFAULT 0,
      maya_id INT NULL,
      maya_descripcion VARCHAR(255) NULL,
      congelada TINYINT(1) DEFAULT 0,
      FOREIGN KEY (proyeccion_id) REFERENCES proyecciones(id) ON DELETE CASCADE,
      INDEX idx_proyeccion (proyeccion_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Migraciones idempotentes (se ejecutan DESPUÉS de crear las tablas base).
  // Nota: 'ADD COLUMN IF NOT EXISTS' solo existe en MariaDB; en MySQL se verifica
  // primero en information_schema para que la migración funcione en ambos motores.
  const columnasProyecciones: Array<{ nombre: string; definicion: string }> = [
    { nombre: 'periodo_id', definicion: "INT NULL AFTER nombre" },
    { nombre: 'pnf_nombre', definicion: "VARCHAR(255) NOT NULL DEFAULT '' AFTER pnf_saga_id" },
    { nombre: 'trayecto_nombre', definicion: "VARCHAR(100) NOT NULL DEFAULT '' AFTER trayecto_saga_id" },
    { nombre: 'maya_descripcion', definicion: "VARCHAR(255) NOT NULL DEFAULT '' AFTER maya_id" },
    { nombre: 'tipo_proyeccion', definicion: "ENUM('TRIMESTRAL','SEMESTRAL') DEFAULT 'TRIMESTRAL' AFTER periodo_academico" },
  ];
  for (const col of columnasProyecciones) {
    const [existe] = await db.query<any[]>(
      `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'proyecciones' AND COLUMN_NAME = ?`,
      [env.DB_NAME, col.nombre]
    );
    if (existe[0].total === 0) {
      await db.query(`ALTER TABLE proyecciones ADD COLUMN ${col.nombre} ${col.definicion}`);
      console.log(`✅ Columna '${col.nombre}' agregada a la tabla proyecciones`);
    }
  }

  // Migraciones de tablas relacionadas (misma técnica portable MySQL/MariaDB)
  const columnasExtra: Array<{ tabla: string; nombre: string; definicion: string }> = [
    { tabla: 'proyeccion_secciones', nombre: 'maya_id', definicion: 'INT NULL AFTER estudiantes_estimados' },
    { tabla: 'proyeccion_secciones', nombre: 'maya_descripcion', definicion: 'VARCHAR(255) NULL AFTER maya_id' },
    { tabla: 'proyeccion_materias', nombre: 'seccion_id', definicion: 'INT NULL AFTER proyeccion_id' },
    { tabla: 'proyeccion_materias', nombre: 'eliminada', definicion: 'TINYINT(1) DEFAULT 0 AFTER semestre2' },
    { tabla: 'turnos', nombre: 'dias_semana', definicion: "VARCHAR(20) NOT NULL DEFAULT '1,2,3,4,5' AFTER nombre" },
    { tabla: 'pnf', nombre: 'color', definicion: 'VARCHAR(7) NULL AFTER codigo' },
    { tabla: 'turnos', nombre: 'activo', definicion: 'TINYINT(1) DEFAULT 1 AFTER dias_semana' },
    { tabla: 'users', nombre: 'token_version', definicion: 'INT NOT NULL DEFAULT 0 AFTER profesor_cedula' },
  ];
  for (const col of columnasExtra) {
    const [existe] = await db.query<any[]>(
      `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [env.DB_NAME, col.tabla, col.nombre]
    );
    if (existe[0].total === 0) {
      await db.query(`ALTER TABLE ${col.tabla} ADD COLUMN ${col.nombre} ${col.definicion}`);
      console.log(`✅ Columna '${col.nombre}' agregada a la tabla ${col.tabla}`);
    }
  }

  // 8. Crear tabla de Aulas de Clase
  await db.query(`
    CREATE TABLE IF NOT EXISTS aulas (
      id INT AUTO_INCREMENT PRIMARY KEY,
      codigo VARCHAR(50) UNIQUE NOT NULL,
      nombre VARCHAR(150) NOT NULL,
      capacidad INT DEFAULT 30,
      ubicacion VARCHAR(150) NULL,
      tipo ENUM('AULA_REGULAR', 'LABORATORIO', 'TALLER', 'AUDITORIO', 'INSTALACION_DEPORTIVA', 'SALA_LECTURA') DEFAULT 'AULA_REGULAR',
      activa TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Migración: CREATE IF NOT EXISTS no actualiza el ENUM en tablas ya creadas;
  // el MODIFY es idempotente y agrega los tipos nuevos.
  await db.query(
    "ALTER TABLE aulas MODIFY COLUMN tipo ENUM('AULA_REGULAR','LABORATORIO','TALLER','AUDITORIO','INSTALACION_DEPORTIVA','SALA_LECTURA') DEFAULT 'AULA_REGULAR'"
  );

  // Columnas PNF del aula: migración DESPUÉS del CREATE — en una BD nueva la
  // tabla todavía no existe si el ALTER corre antes y el init muere a mitad
  // de camino dejando el esquema incompleto.
  const columnasAulas = [
    { nombre: 'pnf_saga_id', definicion: 'INT NULL AFTER tipo' },
    { nombre: 'pnf_nombre', definicion: 'VARCHAR(255) NULL AFTER pnf_saga_id' },
  ];
  for (const col of columnasAulas) {
    const [existe] = await db.query<any[]>(
      `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'aulas' AND COLUMN_NAME = ?`,
      [env.DB_NAME, col.nombre]
    );
    if (existe[0].total === 0) {
      await db.query(`ALTER TABLE aulas ADD COLUMN ${col.nombre} ${col.definicion}`);
      console.log(`✅ Columna '${col.nombre}' agregada a la tabla aulas`);
    }
  }

  // 8b. Materias preferidas por aula (ej. "QUÍMICA I" → Laboratorio de Química):
  // el generador las prioriza y la UI avisa cuando la clase queda fuera de su
  // aula preferida. Se guarda el nombre (normalizado), no el id: el mismo
  // nombre de materia puede aparecer en varias proyecciones.
  await db.query(`
    CREATE TABLE IF NOT EXISTS aula_materias (
      aula_id INT NOT NULL,
      materia_nombre VARCHAR(150) NOT NULL,
      PRIMARY KEY (aula_id, materia_nombre),
      FOREIGN KEY (aula_id) REFERENCES aulas(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9a. Tabla de Tipos de Contrato (dedicación docente)
  // saga_id corresponde a dedicacion_id de SAGA; NULL = tipo creado localmente.
  // horas_semanales: carga horaria semanal que el contrato le otorga al profesor.
  await db.query(`
    CREATE TABLE IF NOT EXISTS tipos_contrato (
      id INT AUTO_INCREMENT PRIMARY KEY,
      saga_id INT NULL UNIQUE,
      nombre VARCHAR(100) NOT NULL,
      descripcion VARCHAR(255) NULL,
      horas_semanales INT NOT NULL DEFAULT 40,
      activo TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_saga_id (saga_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Sembrar tipos de contrato base si la tabla está vacía (editables desde la app)
  const [existingTipos] = await db.query<any[]>('SELECT id FROM tipos_contrato LIMIT 1');
  if (existingTipos.length === 0) {
    await db.query(
      `INSERT INTO tipos_contrato (nombre, descripcion, horas_semanales) VALUES
       ('Tiempo Completo', 'Dedicación exclusiva de tiempo completo', 40),
       ('Medio Tiempo', 'Dedicación de medio tiempo', 20),
       ('Tiempo Convencional', 'Dedicación por horas convencionales', 16)`
    );
    console.log('✅ Tipos de contrato base creados (Tiempo Completo, Medio Tiempo, Tiempo Convencional)');
  }

  // 9a-bis. Títulos académicos del profesor. El nombre completo se usa para
  // gestionar el catálogo; la abreviatura acompaña al nombre en horarios/reportes.
  await db.query(`
    CREATE TABLE IF NOT EXISTS titulos_academicos (
      id INT AUTO_INCREMENT PRIMARY KEY,
      nombre VARCHAR(100) NOT NULL UNIQUE,
      abreviatura VARCHAR(20) NOT NULL,
      activo TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Sembrar títulos comunes solo si el catálogo está vacío (editables desde la app)
  const [existingTitulos] = await db.query<any[]>('SELECT id FROM titulos_academicos LIMIT 1');
  if (existingTitulos.length === 0) {
    await db.query(
      `INSERT INTO titulos_academicos (nombre, abreviatura) VALUES
       ('Ingeniero', 'Ing.'),
       ('Licenciado', 'Lic.'),
       ('Magíster', 'MSc.'),
       ('Doctor', 'Dr.'),
       ('Especialista', 'Esp.')`
    );
    console.log('✅ Títulos académicos base creados (Ingeniero, Licenciado, Magíster, Doctor, Especialista)');
  }

  // 9b. Tabla de Profesores (sincronizada con SAGA por cedula / saga_id)
  // origen = 'SAGA' proviene de la API externa; 'LOCAL' fue inscrito solo en la app.
  await db.query(`
    CREATE TABLE IF NOT EXISTS profesores (
      id INT AUTO_INCREMENT PRIMARY KEY,
      saga_id INT NULL,
      cedula VARCHAR(30) NOT NULL UNIQUE,
      nombres VARCHAR(150) NOT NULL,
      apellidos VARCHAR(150) NOT NULL,
      nacionalidad VARCHAR(5) NOT NULL DEFAULT 'V',
      sexo VARCHAR(20) NULL,
      email VARCHAR(150) NULL,
      telefono VARCHAR(50) NULL,
      pnf_saga_id INT NULL,
      pnf_nombre VARCHAR(255) NOT NULL DEFAULT '',
      tipo_contrato_id INT NULL,
      titulo_id INT NULL,
      foto_url VARCHAR(255) NULL,
      origen ENUM('SAGA', 'LOCAL') NOT NULL DEFAULT 'LOCAL',
      es_placeholder TINYINT(1) NOT NULL DEFAULT 0,
      ultima_sincronizacion TIMESTAMP NULL,
      activo TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      FOREIGN KEY (tipo_contrato_id) REFERENCES tipos_contrato(id) ON DELETE SET NULL,
      CONSTRAINT fk_profesores_titulo FOREIGN KEY (titulo_id) REFERENCES titulos_academicos(id) ON DELETE SET NULL,
      INDEX idx_cedula (cedula),
      INDEX idx_saga_id (saga_id),
      INDEX idx_pnf (pnf_saga_id),
      INDEX idx_titulo (titulo_id),
      INDEX idx_activo (activo)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // Migración idempotente y no destructiva: vínculo opcional del profesor con
  // su título académico. Las instalaciones viejas reciben la columna en NULL;
  // no se toca ninguna fila existente.
  const [existeTituloId] = await db.query<any[]>(
    `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'profesores' AND COLUMN_NAME = 'titulo_id'`,
    [env.DB_NAME]
  );
  if (existeTituloId[0].total === 0) {
    await db.query(
      'ALTER TABLE profesores ADD COLUMN titulo_id INT NULL AFTER tipo_contrato_id'
    );
    console.log("✅ Columna 'titulo_id' agregada a la tabla profesores");
  }

  const [existeIdxTitulo] = await db.query<any[]>(
    `SELECT COUNT(*) AS total FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'profesores' AND INDEX_NAME = 'idx_titulo'`,
    [env.DB_NAME]
  );
  if (existeIdxTitulo[0].total === 0) {
    await db.query('ALTER TABLE profesores ADD INDEX idx_titulo (titulo_id)');
    console.log("✅ Índice 'idx_titulo' agregado a la tabla profesores");
  }

  const [existeFkTitulo] = await db.query<any[]>(
    `SELECT COUNT(*) AS total FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'profesores' AND COLUMN_NAME = 'titulo_id'
       AND REFERENCED_TABLE_NAME = 'titulos_academicos' AND REFERENCED_COLUMN_NAME = 'id'`,
    [env.DB_NAME]
  );
  if (existeFkTitulo[0].total === 0) {
    await db.query(
      `ALTER TABLE profesores
       ADD CONSTRAINT fk_profesores_titulo
       FOREIGN KEY (titulo_id) REFERENCES titulos_academicos(id) ON DELETE SET NULL`
    );
    console.log("✅ Clave foránea 'fk_profesores_titulo' agregada a la tabla profesores");
  }

  // Migración idempotente: marca al profesor como sustituto/placeholder
  // (registro provisional que ocupa una asignación hasta contratar al real).
  // No se puede usar el bloque columnasExtra porque corre antes del CREATE
  // de esta tabla; el ALTER solo se ejecuta si la columna no existe — nunca
  // borra datos de una BD en producción.
  const [existePlaceholder] = await db.query<any[]>(
    `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'profesores' AND COLUMN_NAME = 'es_placeholder'`,
    [env.DB_NAME]
  );
  if (existePlaceholder[0].total === 0) {
    await db.query(
      "ALTER TABLE profesores ADD COLUMN es_placeholder TINYINT(1) NOT NULL DEFAULT 0 AFTER origen"
    );
    console.log("✅ Columna 'es_placeholder' agregada a la tabla profesores");
  }

  // 9c. Tabla de Asignaciones: qué profesor dicta cada materia en cada sección/lapso
  // La ausencia de fila = materia sin asignar. trimestre: 1..3 (trimestral) o 1..2 (semestral)
  await db.query(`
    CREATE TABLE IF NOT EXISTS proyeccion_asignaciones (
      id INT AUTO_INCREMENT PRIMARY KEY,
      proyeccion_id INT NOT NULL,
      materia_id INT NOT NULL,
      seccion_id INT NOT NULL,
      trimestre TINYINT NOT NULL DEFAULT 1,
      profesor_id INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_asignacion (materia_id, seccion_id, trimestre),
      FOREIGN KEY (proyeccion_id) REFERENCES proyecciones(id) ON DELETE CASCADE,
      FOREIGN KEY (materia_id) REFERENCES proyeccion_materias(id) ON DELETE CASCADE,
      FOREIGN KEY (seccion_id) REFERENCES proyeccion_secciones(id) ON DELETE CASCADE,
      FOREIGN KEY (profesor_id) REFERENCES profesores(id) ON DELETE CASCADE,
      INDEX idx_proyeccion (proyeccion_id),
      INDEX idx_profesor (profesor_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9c-bis. Perfiles docentes: etiquetas que agrupan materias afines (por
  // subject_saga_id, estable entre periodos). Un profesor puede tener varios
  // perfiles; solo sugieren afinidad, no restringen la asignación.
  await db.query(`
    CREATE TABLE IF NOT EXISTS perfiles (
      id INT AUTO_INCREMENT PRIMARY KEY,
      nombre VARCHAR(150) UNIQUE NOT NULL,
      descripcion VARCHAR(255) NULL,
      activo TINYINT(1) DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS perfil_materias (
      id INT AUTO_INCREMENT PRIMARY KEY,
      perfil_id INT NOT NULL,
      subject_saga_id INT NOT NULL,
      nombre VARCHAR(255) NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_perfil_materia (perfil_id, subject_saga_id),
      FOREIGN KEY (perfil_id) REFERENCES perfiles(id) ON DELETE CASCADE,
      INDEX idx_subject (subject_saga_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS profesor_perfiles (
      profesor_id INT NOT NULL,
      perfil_id INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (profesor_id, perfil_id),
      FOREIGN KEY (profesor_id) REFERENCES profesores(id) ON DELETE CASCADE,
      FOREIGN KEY (perfil_id) REFERENCES perfiles(id) ON DELETE CASCADE,
      INDEX idx_perfil (perfil_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9c-ter. Disponibilidad del profesor: solo se guardan los slots BLOQUEADOS
  // (ausencia de fila = disponible). El slot se identifica por día + rango
  // horario (no por bloque_id) porque la grilla fusiona turnos que pueden
  // compartir horas y porque sobrevive si se redefinen los bloques.
  await db.query(`
    CREATE TABLE IF NOT EXISTS profesor_disponibilidad (
      id INT AUTO_INCREMENT PRIMARY KEY,
      profesor_id INT NOT NULL,
      dia_semana TINYINT NOT NULL,
      hora_inicio TIME NOT NULL,
      hora_fin TIME NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_slot (profesor_id, dia_semana, hora_inicio, hora_fin),
      FOREIGN KEY (profesor_id) REFERENCES profesores(id) ON DELETE CASCADE,
      INDEX idx_profesor (profesor_id, dia_semana)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9c-quat. Disponibilidad SUGERIDA del profesor: lo que el docente marca en
  // su portal como horarios en que prefiere no dar clase. No la usa el
  // generador ni la auditoría — es solo consulta para el coordinador, que la
  // puede copiar a la tabla real con el endpoint de sincronización.
  await db.query(`
    CREATE TABLE IF NOT EXISTS profesor_disponibilidad_sugerida (
      id INT AUTO_INCREMENT PRIMARY KEY,
      profesor_id INT NOT NULL,
      dia_semana TINYINT NOT NULL,
      hora_inicio TIME NOT NULL,
      hora_fin TIME NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE KEY uq_slot (profesor_id, dia_semana, hora_inicio, hora_fin),
      FOREIGN KEY (profesor_id) REFERENCES profesores(id) ON DELETE CASCADE,
      INDEX idx_profesor (profesor_id, dia_semana)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9d. Tabla de Horarios: una fila = una clase en un bloque/día/aula.
  // La unidad agendada es (materia_id, seccion_id, trimestre) — la misma fila
  // "asignable" de la carga docente; profesor_id es un snapshot denormalizado
  // que se sincroniza al cambiar la asignación (NULL = materia sin profesor).
  // Las claves únicas evitan choque de aula y sección dentro del mismo
  // (periodo, régimen, lapso, día, bloque). El choque exacto de profesor se
  // valida en código (permitido con el modo "ignorar conflictos": se guarda y
  // la auditoría lo marca). El solape entre regímenes (SEMESTRAL S1 coexiste
  // con TRIMESTRAL T1/T2) también se valida en código.
  await db.query(`
    CREATE TABLE IF NOT EXISTS horario_entries (
      id INT AUTO_INCREMENT PRIMARY KEY,
      periodo_academico VARCHAR(50) NOT NULL,
      tipo_proyeccion ENUM('TRIMESTRAL', 'SEMESTRAL') NOT NULL DEFAULT 'TRIMESTRAL',
      trimestre TINYINT NOT NULL DEFAULT 1,
      materia_id INT NOT NULL,
      seccion_id INT NOT NULL,
      profesor_id INT NULL,
      dia_semana TINYINT NOT NULL,
      bloque_id INT NOT NULL,
      aula_id INT NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_seccion (periodo_academico, tipo_proyeccion, trimestre, dia_semana, bloque_id, seccion_id),
      FOREIGN KEY (materia_id) REFERENCES proyeccion_materias(id) ON DELETE CASCADE,
      FOREIGN KEY (seccion_id) REFERENCES proyeccion_secciones(id) ON DELETE CASCADE,
      FOREIGN KEY (profesor_id) REFERENCES profesores(id) ON DELETE SET NULL,
      FOREIGN KEY (bloque_id) REFERENCES turno_bloques(id) ON DELETE CASCADE,
      FOREIGN KEY (aula_id) REFERENCES aulas(id) ON DELETE CASCADE,
      INDEX idx_periodo (periodo_academico, tipo_proyeccion, trimestre),
      INDEX idx_profesor (profesor_id),
      INDEX idx_aula (aula_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9e. Configuración de reglas de generación automática de horarios (fila única id=1)
  await db.query(`
    CREATE TABLE IF NOT EXISTS horario_config (
      id TINYINT PRIMARY KEY,
      min_horas_bloque INT NOT NULL DEFAULT 2,
      max_horas_dia INT NOT NULL DEFAULT 3,
      formato_12h TINYINT(1) NOT NULL DEFAULT 0,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);
  await db.query('INSERT IGNORE INTO horario_config (id) VALUES (1)');
  // Migración idempotente: formato de hora de la UI (BD siempre guarda 24h)
  const [existeF12] = await db.query<any[]>(
    `SELECT COUNT(*) AS total FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'horario_config' AND COLUMN_NAME = 'formato_12h'`,
    [env.DB_NAME]
  );
  if (existeF12[0].total === 0) {
    await db.query(
      'ALTER TABLE horario_config ADD COLUMN formato_12h TINYINT(1) NOT NULL DEFAULT 0 AFTER max_horas_dia'
    );
    console.log("✅ Columna 'formato_12h' agregada a la tabla horario_config");
  }

  // Migración idempotente: las claves únicas de profesor y aula impedían
  // guardar movimientos forzados con solape exacto; ahora se validan en
  // código y la auditoría marca el conflicto (uq_seccion se conserva).
  for (const idx of ['uq_profesor', 'uq_aula']) {
    const [tiene] = await db.query<any[]>(
      `SELECT COUNT(*) AS total FROM information_schema.STATISTICS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'horario_entries' AND INDEX_NAME = ?`,
      [env.DB_NAME, idx]
    );
    if (Number(tiene[0].total) > 0) {
      await db.query(`ALTER TABLE horario_entries DROP INDEX ${idx}`);
      console.log(`✅ Índice único '${idx}' eliminado de horario_entries`);
    }
  }

  // 9f. Plantillas de encabezado de reportes (horarios, carga docente y
  // futuros paneles de impresión). Una fila por reporte; el encabezado se
  // guarda como array JSON de líneas.
  await db.query(`
    CREATE TABLE IF NOT EXISTS reportes_plantillas (
      reporte VARCHAR(50) PRIMARY KEY,
      encabezado JSON NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9g. Respuestas de seguridad para recuperación de contraseña: cada usuario
  // elige N preguntas del catálogo (guardado por índice) y se almacena el hash
  // bcrypt de la respuesta normalizada — nunca el texto plano.
  await db.query(`
    CREATE TABLE IF NOT EXISTS user_security_answers (
      user_id INT NOT NULL,
      pregunta_idx INT NOT NULL,
      respuesta_hash VARCHAR(255) NOT NULL,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, pregunta_idx),
      CONSTRAINT fk_security_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9c. Tokens JWT revocados (logout / invalidación). Cada token lleva un
  // jti único; al cerrar sesión se guarda aquí y authenticate lo rechaza.
  // Las filas se purgan cuando su expiración natural ya pasó.
  await db.query(`
    CREATE TABLE IF NOT EXISTS revoked_tokens (
      jti VARCHAR(64) PRIMARY KEY,
      expires_at DATETIME NOT NULL,
      revoked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_exp (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 9d. Bitácora de cambios: quién hizo qué y cuándo, sobre las entidades
  // clave del sistema. pnf_saga_id permite que el Coordinador solo vea
  // los movimientos de su PNF.
  await db.query(`
    CREATE TABLE IF NOT EXISTS audit_log (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      user_id INT NULL,
      username VARCHAR(100) NULL,
      role VARCHAR(30) NULL,
      accion VARCHAR(60) NOT NULL,
      entidad VARCHAR(40) NULL,
      entidad_id INT NULL,
      detalle JSON NULL,
      pnf_saga_id INT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_fecha (created_at),
      INDEX idx_entidad (entidad, entidad_id),
      INDEX idx_pnf (pnf_saga_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
  `);

  // 10. Garantizar que SIEMPRE exista al menos un Master activo. Si no hay
  // ninguno (ej. todos degradados/desactivados por SQL), se crea o restaura
  // 'admin' con admin123 y rol SUPER_USUARIO — 'admin' es un username
  // reservado del sistema (la app no permite crear/editar otro con ese nombre).
  const [masters] = await db.query<any[]>(
    "SELECT id FROM users WHERE role = 'SUPER_USUARIO' AND activo = 1 LIMIT 1"
  );
  if (masters.length === 0) {
    const hashedPassword = await hashPassword('admin123');
    const [adminRow] = await db.query<any[]>(
      'SELECT id FROM users WHERE username = ? LIMIT 1',
      ['admin']
    );
    if (adminRow.length === 0) {
      await db.query(
        `INSERT INTO users (username, password, nombre, apellido, email, role, activo)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        ['admin', hashedPassword, 'Administrador', 'Principal', 'admin@uptll.edu.ve', 'SUPER_USUARIO']
      );
      console.log('✅ Usuario por defecto creado: admin / admin123 (SUPER_USUARIO)');
    } else {
      await db.query(
        "UPDATE users SET password = ?, role = 'SUPER_USUARIO', activo = 1 WHERE id = ?",
        [hashedPassword, adminRow[0].id]
      );
      console.log('♻️ Usuario admin restaurado como Master activo (admin / admin123)');
    }
  } else {
    console.log('ℹ️ Ya existe al menos un usuario Master activo.');
  }

  await db.end();
  console.log('✅ Base de datos e índices inicializados correctamente.');
}

// Ejecutar init si es invocado directamente por CLI
if (process.argv[1] && process.argv[1].endsWith('init.ts')) {
  (async () => {
    try {
      await initializeDatabase();
    } catch (err: any) {
      console.error('⚠️  No se pudo conectar con la base de datos MariaDB/MySQL:');
      console.error(`    Detalle: ${err.message || err}`);
      console.error('👉  Asegúrate de configurar correctamente las variables DB_HOST, DB_PORT, DB_USER y DB_PASSWORD en backend/.env');
      process.exit(1);
    }
  })();
}
