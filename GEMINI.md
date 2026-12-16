# MINREPORT — Reglas Soberanas y Exclusivas del Workspace

> **Jerarquía y Precedencia:** Este archivo define las directivas **soberanas, de mayor jerarquía y cumplimiento estricto** para el proyecto **MINREPORT**.  
> **Cláusula de Anulación Expresa de CABISEG:** Todas las directivas correspondientes a CABISEG (incluidos colores `#FFCD00`, fuentes `Google Sans` o lineamientos de marca externa) quedan **TOTALMENTE ANULADAS Y ESTRICTAMENTE PROHIBIDAS** en este repositorio.

---

## 1. Identidad y Entorno de Proyecto

- **Proyecto y Marca Única Soberana:** **MINREPORT** (única marca visible del ecosistema; queda terminantemente prohibida cualquier referencia visible o documental a marcas externas, sub-marcas comerciales heredadas o denominaciones paralelas para el módulo de acopios, unificando todo bajo **MINREPORT · ACOPIOS**).
- **URL de Acceso Clientes:** `https://minreport-access.web.app`
- **Naturaleza:** Plataforma de reportería y analítica industrial de alta precisión y accesibilidad ergonómica para la minería.
- **Región Google Cloud Obligatoria:** `southamerica-west1` (Santiago, Chile) para TODOS los servicios.
- **PROHIBICIÓN ABSOLUTA:** Google App Engine y cualquier servicio dependiente de él.
- **Integridad de Datos:** Prohibido reiniciar o eliminar colecciones de bases de datos, datos de emuladores locales (`.firebase-emulator-data`) o el usuario super-admin durante el ciclo de desarrollo.
- **Servicios Permitidos:** Cloud Firestore, Cloud Storage, Cloud Functions Gen 2, Cloud Run, Firebase Hosting / Firebase App Hosting, Cloud Secret Manager.

### 1.1 Jerarquía Soberana de 5 Tipos de Cuenta
1. **1º DEV (`DEV_ROOT` / `dev@minreport.com`):** Gobierno de ingeniería, arquitectura núcleo, bóvedas maestras ISO, monitoreo de métricas de usuarios `TEST-PILOT` (`[Desarrollo pendiente]`) y uso exclusivo actual de la app móvil de pruebas `MINREPORT TEST` (`com.minreport.app.fieldtest`). Quedan prohibidas las funciones operativas `TEST-PILOT` dentro de `/dev` (cero creación/gestión operativa en UI o bandejas `pilot_feedback`).
2. **2º ADMIN (`SUPER_ADMIN` / `admin@minreport.com`):** Operación comercial y administrativa del negocio MINREPORT, clientes B2B, aprobaciones EDU, disponibilidad de módulos (`modules_status`) y auditoría del ledger.
3. **3º TEST-PILOT (`TEST_PILOT` / `PILOT_LEAD`):** Interfaz `/pilot` 100% independiente y hermética respecto de `DEV`, `ADMIN`, `B2B` y `EDU` (cero HUD transversal y cero acceso al catálogo maestro `CATALOG`). Opera como réplica funcional del entorno final `4º B2B` (integrando los módulos nativos `OPERMAQ` y `ACOPIOS` —`moduleId`: `stockpile`— en modo cliente sobre su propio sandbox `pilot-*`), con integración posterior planificada de módulos IA para corregir, mejorar y opinar (`[Desarrollo pendiente]`).
4. **4º CLIENTES B2B (`B2B`):** Empresas y faenas mineras con aislamiento multi-tenant estricto por `accountId` (`tenantId`).
5. **5º EDU (`EDUCATIONAL`):** Universidades y centros académicos en entorno sandbox controlado (`isEduSandbox: true`).

### 1.2 Arquitectura de Módulos Nativos Integrados sobre Base de Datos Única
- **Módulos Nativos Integrados (`OPERMAQ` y `ACOPIOS`):** Operan 100% integrados bajo la marca única **MINREPORT** —**`OPERMAQ`** (`FLOTA`, `moduleId`: `opermaq`, ruta `/opermaq`) y **`ACOPIOS`** (control volumétrico de acopios, `moduleId` técnico interno: `stockpile`, ruta cliente `/acopios` y móvil DEV `/mobile/dev-acopios`, manteniendo redirecciones legacy técnicas sin exponer marcas heredadas)—; dentro del espacio de trabajo `/dev` para `DEV` operan embebidos sin saltos de ruta, compartiendo siempre la **misma base de datos Cloud Firestore y Cloud Storage**, la misma autenticación/sesión, los mismos contratos Zod (`web/src/contracts/index.ts`), el mismo motor Offline-First (`SyncQueueEngine`) y el mismo diseño UI/UX. El desarrollo como aplicaciones independientes está pendiente para una fase posterior y no debe insertarse dentro de MINREPORT.
- **Prohibición de Plugins/SDK Legacy:** Queda estrictamente prohibido el uso de `@minreport/sdk`, `MockSecureContext`, `core-sdk-shield` o bases de datos aisladas por módulo.

### 1.3 Cumplimiento Ley Chilena de Protección de Datos (Ley N° 19.628 y Nueva Ley N° 21.719) y Motor Propio Símil NotebookLM
- **Marco Legal Obligatorio:** Todo dato procesado, generado o almacenado se rige por la **Ley N° 19.628** y la **Nueva Ley N° 21.719** de Protección de Datos Personales de Chile (*Privacidad desde el Diseño y por Defecto*, *Minimización*, *Responsabilidad Proactiva* y residencia exclusiva en `southamerica-west1`).
- **Exclusividad del Motor Propio Símil NotebookLM:** La ingesta, almacenamiento y consulta de fuentes de información privada se ejecuta **100% mediante código propio en `southamerica-west1`** (`CasStorageService.ts`, `SegmentedDocumentProcessorService.ts` y `vaultChatService.ts` en modo `SOVEREIGN_VAULT_FIRST` con `useGoogleSearch: false` por defecto). Queda **estrictamente prohibido** alojar o exponer documentos, manuales, planos o nubes de puntos de MINREPORT o sus clientes en servicios de consumo de terceros (`NotebookLM` externo, `Google Drive` personal o `Google Colab`).
- **Esclusa Zero-Trust Pre-Inferencia (`ConfidentialityAirlockService`):** Toda inferencia IA debe pasar por `resilient-ai-client.ts` bajo facturación Cloud corporativa CDPA (*Zero-Training*) y purgar determinísticamente PII chilena (`RUT`, `PPU`, teléfonos `+56`, correos, coordenadas GPS de faena y contratos/OC) antes de salir del servidor.

### 1.4 Digestión Multimedia, Extracción de PDF y Consolidación Ligera CAS Automática (`MINREPORT-MEDIA-DIGESTOR-CAS`)
- **Aplicación Automática de Oficio:** En **todo nuevo requerimiento** que involucre ingesta, extracción, recorte o almacenamiento de PDFs, imágenes, diagramas, simbología SVG o video, se aplica automáticamente la Skill `.agents/skills/MINREPORT-MEDIA-DIGESTOR-CAS/SKILL.md` sin necesidad de que el usuario vuelva a solicitarlo.
- **Persistencia Exclusiva de la Versión Liviana y Trazabilidad de Peso (`Original ➔ CAS Optimizado + % Optimización`):** Prohibido almacenar buffers crudos sin optimizar o `base64` pesados en Firestore/Storage. Todo medio debe pasar por `MediaDigestorClient.ts` (pre-vuelo SHA-256 conservando `clientOriginalBytes`), `MediaDigestorServer.ts`, `SegmentedDocumentProcessorService.ts` y `CasStorageService.ts`, guardando en base de datos **únicamente** la versión liviana optimizada y registrando/presentando siempre en UI el **peso original (`originalBytes`), el peso procesado y guardado (`optimizedBytes`) y el `% de optimización` (`savingsPct`)** para trazabilidad auditable.

---

## 2. Arquitectura Web 3.0 Híbrida (5 Capas MINREPORT)

1. **Capa 1 — Perímetro Cloudflare Edge:** WAF y proxy activado. Scripts analíticos y telemetría exclusivamente en el edge (Cloudflare Zaraz / Server-Side en Cloud Run). Cero scripts de terceros en el hilo principal del cliente.
2. **Capa 2 — Framework de Presentación y Rendimiento Espacial:**
   - Stack: Vite / React / Capacitor 6 PWA (o Next.js App Router en módulos SSR).
   - Rendimiento Core Web Vitals: LCP < 1.2s, INP < 100ms, CLS < 0.02.
   - Cero fetching bloqueante en el render path. Carga diferida obligatoria para 3D/Canvas con fallback HUD ligero y liberación WebGL (`dispose()`).
   - Priorizar CSS Scroll-Driven Animations nativas (`animation-timeline: scroll()`) para interacción con scroll con 0 KB de JS.
3. **Capa 3 — Lógica Transaccional, Identidad y Monetización M2M:**
   - Endpoints `/api/m2m/*` protegidos con `x402Gatekeeper.ts`. Sin token o pago válido responder obligatoriamente `HTTP 402 Payment Required` (estándar x402 Foundation).
   - Doble capa de identidad: Passkeys / WebAuthn biométrico FIDO2 para usuarios + autenticación criptográfica agéntica M2M.
   - Validación tipada exhaustiva de payloads con Zod. Mutaciones críticas en `audit-ledger.ts` (Firestore append-only).
4. **Capa 4 — Enjambre Gemini AI (Inferencia Resiliente):**
   - Cliente centralizado `resilient-ai-client.ts`. Enjambre jerárquico: Pro (análisis crítico), Flash (estabilidad operativa), Flash-Lite (alta disponibilidad, < 400ms).
   - Algoritmo de retroceso exponencial con jitter: $D(n) = \min(32s, 2.0s \times 2^n) + \text{jitter}(0, 1s)$.
   - HITL obligatorio en mutaciones de datos maestros y configuraciones operativas.
5. **Capa 5 — Persistencia y Cómputo (Google Cloud Santiago):** Cloud Firestore, Cloud Run y Cloud Secret Manager. Secretos gestionados exclusivamente en Secret Manager, nunca hardcodeados en `.env`.

---

## 3. Estándar Universal de UI/UX: Minimalismo Operativo Absoluto (HMI Aeroespacial & Industrial — MINREPORT)

Inspirado en la ingeniería aeronáutica, aeroespacial y topográfica de alta gama (*NASA OpenMCT*, *SpaceX Dragon HMI*, *Lockheed Martin F-35 PCD / ANSI/ISA-101*, *Mercedes-Benz MBUX Zero-Layer*, *Leica Captivate Field HMI* y *Bauhaus Funcional*).

### 3.0 Referentes HMI Aeroespaciales e Industriales Obligatorios por Defecto
- **NASA OpenMCT & NASA-STD-3001:** Economía cognitiva absoluta; fusión de telemetría en vivo + curva evolutiva + evidencia visual en un único lienzo operativo sin saltos innecesarios ni prosa explicativa.
- **SpaceX Dragon Touchscreen HMI:** *Dark Cockpit* (estado nominal silencioso), targets táctiles aptos para guantes y vibración en terreno (`>= 48px–64px`) y gates de confirmación HITL (`"ACTUALIZAR"`) únicamente en mutaciones críticas o irreversibles.
- **Lockheed Martin F-35 PCD & ANSI/ISA-101 High-Performance HMI:** *Color por Excepción* (`>= 85%` del lienzo monocromático neutro `#000000`/`#F3F4F6` oscuro y `#FFFFFF`/`#0F172A` claro *Sol Atacama*; Cobre `#C68346` reservado exclusivamente a dato protagonista, foco activo o excepción/alerta ej. talud `> 38°`, cola offline o escala pendiente; Cian `#00AEEF` reservado exclusivamente a estado verificado, nivel IMU óptimo, telemetría e interactividad técnica de forma silenciosa, sin texto `"IA"` visible en interfaz). Prohibidos badges de texto largos o decoración "árbol de Navidad".
- **Mercedes-Benz MBUX Zero-Layer:** Controles estrictamente contextuales; prohibido apilar cabeceras o barras globales redundantes.
- **Leica Captivate Field HMI:** Legibilidad extrema *Sol Atacama* / *Cabina Oscura* WCAG 2.2 AAA, `Atkinson Hyperlegible Next/Mono` con `tabular-nums` y retículas HUD directas.

### 3.1 Cero Verborrea y Veracidad Técnica Absoluta
- **Lenguaje Quirúrgico (Cero Prosa):** Todo texto debe ser técnico, conciso, aséptico y funcional. Prohibida la prosa publicitaria ("la mejor plataforma", "innovación líder"), slogans, párrafos explicativos, textos tutoriales o textos decorativos; las vistas operativas se componen únicamente de botones funcionales, datos tabulares, indicadores precisos, gráficos vectoriales e imágenes/mallas 3D finales.
- **Tolerancia Cero a Datos Falsos e Indicadores Ficticios:** Prohibido inventar datos, métricas o descripciones no verificadas. Prohibidos badges decorativos ficticios ("V2.6 PRO", "SYSTEM SECURED", "100% OPERATIVO"), badges de texto largos o decoración "árbol de Navidad". Lo no comprobado figura vacío o como:
  `[Información técnica no declarada en ficha]` o `[Pendiente de registro]`.
- **Protagonismo del Dato:** Los valores operacionales y gráficos respiran en amplio espacio negativo con iluminación sutil (*hero glow*), sin confinamiento en cajas abarrotadas.
- **Prohibición Absoluta de Mencionar Procesos IA ni Narrar Estados Internos en UI (Regla General de Desarrollo MINREPORT):** Queda terminantemente prohibido mostrar al usuario en pantalla cualquier mención a procesos de Inteligencia Artificial, modelos, pipelines internos o siglas de infraestructura (`"IA"`, `"AI"`, `"Gemini"`, `"Extrayendo datos IA..."`, `"Digiriendo PDF en CAS..."`, `"Verificado por IA"`, `"Autocompletar IA HITL"`, `"CAS"` en flujos cliente). Toda carga o procesamiento asíncrono se comunica **exclusivamente** mediante indicadores silenciosos Material Design 3 (`<M3LinearProgress indeterminate />` / `<M3CircularProgress />`), prohibiéndose textos azules/cian de narración de estado y cualquier volcado técnico/JSON crudo (`ZodError`, stack traces) en mensajes de error.

### 3.2 Tipografía Exclusiva y Ergonomía ISO 9241-300 / WCAG 2.2 AAA
- **Tipografía de Interfaz y Lectura:** **`Atkinson Hyperlegible Next`** (alta diferenciación para visibilidad extrema *Sol Atacama* / *Cabina Oscura* en faena bajo estándar Leica Captivate Field HMI).
- **Tipografía de Datos Numéricos y Tablas:** **`Atkinson Hyperlegible Mono`** (alineación tabular obligatoria).
- **PROHIBICIÓN ABSOLUTA:** Google Sans, Roboto, Inter o cualquier otra fuente no autorizada.
- **Alineación Numérica Tabular:**
  Todas las tablas técnicas, inventarios, códigos SKU y métricas deben usar:
  `font-variant-numeric: tabular-nums; font-feature-settings: 'tnum' 1, 'cv05' 1;` y clase `tabular-nums font-mono`.
- **Escala de Tokens Ergonómicos:**
  - `text-hero-display`: `clamp(2.5rem, 6vw, 5rem)` — lineHeight: 0.95, letterSpacing: -0.03em, weight: 700.
  - `text-kpi-display`: `2.25rem` (36px) — lineHeight: 1.15, letterSpacing: -0.02em, weight: 700, tabular-nums.
  - `text-h1-header`: `1.375rem` (22px) — lineHeight: 1.25, letterSpacing: -0.01em, weight: 600.
  - `text-h2-section`: `1.0625rem` (17px) — lineHeight: 1.35, letterSpacing: 0em, weight: 600.
  - `text-body-main`: `0.9375rem` (15px) — lineHeight: 1.45, letterSpacing: 0em, weight: 400.
  - `text-data-dense`: `0.8125rem` (13px) — lineHeight: 1.35, letterSpacing: 0.01em, weight: 400, tabular-nums.
  - `text-microcopy`: `0.6875rem` (11px) — lineHeight: 1.20, letterSpacing: 0.05em, uppercase, weight: 700.
- **Jerarquía Neutra por Opacidad (Mitigación de Halación):**
  - `text-primary`: `#F3F4F6` (dark) / `#0F172A` (light) — Datos y títulos primarios.
  - `text-secondary`: `#8A93A6` (dark) / `#475569` (light) — Lectura y especificaciones.
  - `text-disabled`: `#5A6072` (dark) / `#94A3B8` (light) — Metadatos y datos no declarados.

### 3.3 Paleta Cromática y Acentos Oficiales MINREPORT (ANSI/ISA-101 Color por Excepción)
- **Regla F-35 PCD & ANSI/ISA-101 (`>= 85%` Monocromático Neutro):** Al menos el `85%` del lienzo permanece en escala monocromática neutra (`#000000` / `#F3F4F6` en Cabina Oscura; `#FFFFFF` / `#0F172A` en Sol Atacama). El estado nominal es visualmente silencioso (*Dark Cockpit*).
- **Acento Primario Oficial:** **`#C68346` (Cobre Industrial MINREPORT)**. Exclusivo de la identidad minera y reservado únicamente a dato protagonista, foco activo o excepción/alerta (ej. talud `> 38°`, cola offline o escala pendiente). Prohibido el amarillo `#FFCD00`.
- **Isotipo MINREPORT Monocromático Estricto:** El isotipo MINREPORT es estrictamente monocromático blanco (`#FFFFFF`) sobre fondo negro (`#000000`) o negro (`#000000`/`#1D1D1B`) sobre fondo blanco (`#FFFFFF`); queda terminantemente prohibido aplicar color cobre (`#C68346`) o azul pizarra al isotipo.
- **Acento Secundario Técnico:** **`#00AEEF` (Cian Tecnológico)** reservado exclusivamente a estado verificado, telemetría técnica silenciosa, nivel IMU óptimo, enlaces de ingeniería, interactividad técnica y sellos verificados, sin texto `"IA"` visible en interfaz.
- **Fondos Modo Oscuro:** Base `#000000` / Superficie y Paneles `#07090D` / Bordes `#12151C`.
- **Fondos Modo Claro (*Sol Atacama*):** Base `#FFFFFF` / Superficie y Paneles `#F8FAFC` / Bordes `#E2E8F0`.
- **Soporte Dual Obligatorio:** Todo componente DEBE incluir variantes completas para modo claro y modo oscuro (`dark:`). Prohibidas vistas exclusivas para un solo modo.

### 3.4 Geometría Industrial Pura
- **Bordes:** `borderRadius: 0px` (`rounded-none` estricto en tarjetas, inputs, botones, switches y modales).
- **Sombras:** `boxShadow: none` (`shadow-none` estricto). Prohibido el neomorfismo y las sombras difusas ornamentales.

### 3.5 Macro-Layout Paramétrico (Proporción Áurea) y Micro-Espaciado Fibonacci
- **Macro-Layout $\Phi$:**
  - Área Mayor ($\Phi \approx 61.8\%$): Hero monumental, gemelo 3D, gráfico analítico o informe técnico principal.
  - Área Menor ($1 - \Phi \approx 38.2\%$): Drawer lateral de ingeniería, controles de mando o sellos normativos.
  - Prohibida la división simétrica arbitraria (50/50) cuando existe un elemento protagonista.
- **Micro-Espaciado Estricto (Fibonacci):**
  - `fib-8` (`8px`): Micro-gap entre tags y chips.
  - `fib-13` (`13px`): Espaciado en tablas densas y formularios compactos.
  - `fib-21` (`21px`): Espaciado estándar entre tarjetas, filas y componentes.
  - `fib-34` (`34px`): Separación entre bloques y secciones medianas.
  - `fib-55` (`55px`): Márgenes mayores de bloque y paddings de contenedor.
  - `fib-89` (`89px`): Separación de pantalla monumental y transiciones.

### 3.6 Iconografía Exclusiva, Botones Planos e Icon-First Ad Hoc (`ICON-FIRST-MINIMALISM-AUDITOR`)
- **Fuente de Iconos Exclusiva:** **Material Symbols Outlined** (`material-symbols-outlined`). Prohibido `material-symbols-rounded` o librerías externas de iconos.
- **Anti-FOUT Estricto:** Todo `@font-face` de `Material Symbols Outlined` debe usar `font-display: block` y puerta `html:not(.ms-ready)` con caja `1em × 1em` dentro de `@layer components`, evitando destellos de texto literal (`LANDSCAPE`, `WIFI`) al iniciar o transicionar. Todo nombre de glifo literal debe existir en el binario WOFF local y verificarse mediante `npm run audit:hmi-icons`.
- **Acciones Operativas Icon-First Ad Hoc:** Toda acción o conmutador operativo usa únicamente su icono Material Symbols ad hoc con `aria-label` y `title` traducidos (`add_a_photo`, `picture_as_pdf`, `done_all`, `lock_open`, `measuring_tape`, `compass_calibration`, `photo_camera`, `deployed_code`, `view_column_2`, `satellite_alt`, `monitoring`, `history`), sustituyendo botones con texto descriptivo.
- **Prohibición Total de Emojis:** Sustituidos por códigos ISO alfanuméricos (`CL`, `US`, `EU`) o glifos de Material Symbols.
- **Botones de Iconos Planos y Transparentes:**
  `bg-transparent border-0 outline-none p-1 text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer`
- **Prohibición Expresa:**
  - Prohibido encerrar iconos en cajas con fondos de color o bordes decorativos.
  - Prohibido adosar texto descriptivo redundante al lado del icono (ej. `[icono_lupa] Buscar`).

### 3.7 Componentes M3 Estándar: Switch e Indicadores de Progreso
- **Switch Obligatorio:** `M3Switch` (Material Design 3) o `SDKSwitch`. Prohibido usar `AdminSwitch` u otros switches con bordes redondeados cosméticos.
- **Indicadores de Progreso Obligatorios (`https://m3.material.io/components/progress-indicators/overview`):**
  - Se debe usar exclusivamente la especificación **Material Design 3 Progress Indicators** (`M3LinearProgress` y `M3CircularProgress`) adaptada a geometría `0px` (`rounded-none`):
    - **Linear Progress Indicator (`M3LinearProgress`):** Altura `4px`, compuesto por `Active Indicator` (`#C68346` en curso / `#00AEEF` al 100%), separación M3 de `4px` (`gap-[4px]`), `Track` (`#E2E8F0` light / `#12151C` dark) y `Stop Indicator` de `4px × 4px` al extremo derecho.
    - **Circular Progress Indicator (`M3CircularProgress`):** Trazo SVG vectorial (`strokeLinecap="butt"`, `strokeWidth: 3px–4px`) con pista e indicador activo.
  - **PROHIBIDO:** Usar barras de progreso improvisadas sin `track gap` ni `stop indicator`, colocar números en cajas o flechas `chevron_right` entre pestañas de pilares, usar iconos `progress_activity` con `animate-spin`, o narrar con textos visibles procesos internos o IA junto a `M3LinearProgress` / `M3CircularProgress`.

### 3.8 Gobernanza de Datos: Modo Informe vs Edición Quirúrgica (HITL)
- **Modo Informe Técnico por Defecto:** Las pantallas de fichas técnicas, normativas y administración se presentan estructuradas como informe oficial (solo lectura), nunca como formularios editables permanentes.
- **Edición Quirúrgica por Lápiz (`edit`):** Activación puntual por bloque mediante icono de lápiz plano transparente.
- **Confirmación Obligatoria por Palabra Clave (SpaceX Dragon HITL Gate):** Toda mutación crítica o irreversible en registros oficiales exige escribir obligatoriamente `"ACTUALIZAR"` para habilitar el guardado.
- **Aprobación Granular 1 a 1 de IA (HITL):** Sugerencias de IA en vista comparativa (`[Actual] ➔ [Sugerido]`), autorizadas campo por campo antes de guardar.
- **Seguridad en Formularios:** `autocomplete="off"` (`autoComplete="off"`) y `spellCheck={false}` obligatorios en todos los `<form>` e `<input>`.

### 3.9 Blindaje de Activos y Seguridad de Interfaz
- **Blindaje de Medios:** Imágenes y SVGs con `draggable={false}`, CSS `-webkit-user-drag: none;` y clases `select-none pointer-events-none`.
- **Gobierno de Selección de Texto:** `select-none` en layouts y tarjetas estáticas. `select-text` habilitado exclusivamente en códigos operativos (SKUs, normativas) acompañado de botón de copia.

### 3.10 Estándar Estricto para App Móvil (Terreno Minero Zero-Layer) vs Escritorio Solo Lectura
- **Cero Prosa Operativa:** Prohibida toda prosa, slogans, párrafos explicativos y textos tutoriales. Solo iconos funcionales ad hoc, datos tabulares, indicadores precisos, gráficos vectoriales e imágenes/mallas 3D finales.
- **Lienzo Plano (Prohibidas Tarjetas con Bordes y Relleno):** Prohibido envolver listas o formularios móviles en tarjetas/cajas con borde y relleno. Usar lienzo plano (`#000000` / `#FFFFFF`) con divisores `hairline 1px` (`#12151C` / `#E2E8F0`) y **barra lateral `3px` ISA-101 por excepción** (`#C68346` en alertas/pendientes/cola, `#00AEEF` en estado verificado o telemetría técnica silenciosa sin texto `"IA"` visible en interfaz, transparente en estado nominal).
- **Cabecera Superior Única Contextual (`56px` — MBUX Zero-Layer):** Máximo una cabecera de `56px` en móvil. Prohibido apilar `TopBar` + subheaders + banners offline redundantes.
- **Menú Inicial `MINREPORT` y Hub `ACOPIOS`:** Menú inicial con único icono plano centrado (`#C68346`, sin texto ni caja, target `>= 48px–64px` / `88×88px`); al abrir `ACOPIOS`, hub de terreno con iconos puros `measuring_tape` y `compass_calibration` sin palabras superpuestas.
- **Barra Inferior (`64px`) en Detalle de Acopio:** Fija únicamente en `StockpileDossierView` con 3 botones de iconos puros transparentes: `picture_as_pdf` (izquierda), `add_a_photo` (centro `#C68346`) y `done_all` / `lock_open` (derecha).
- **Detalle de Medición Senior (70+) vs Escritorio 100% Solo Lectura:** La vista móvil de medición prioriza legibilidad de alto contraste con foto única y datos esenciales reales sin ruido técnico (`CAS`, `ARCORE`, `EPSG`, `THM/TMS`); el escritorio Web exhibe el detalle técnico completo de cada captura en modo **100% solo lectura** (cero edición, cierre, reapertura ni borrado desde escritorio). Todo cierre (`SHIPPED` despacho o `FIELD_REMOVED` eliminación con `closure_cause` obligatoria) o reapertura es exclusivo de terreno móvil (`closure_origin: 'MOBILE_FIELD'`) bajo confirmación `"ACTUALIZAR"`.
- **Targets Táctiles de Faena:** Controles primarios con área táctil `>= 48px–64px` (estándar SpaceX Dragon HMI para operación con guantes y vibración).

### 3.11 Estándar Visual Dual Foto Real / Malla 3D Digital en `ACOPIOS` (`stockpile`)
- **Componente Unificado Obligatorio (Foto Única Vigente):** Todo registro de acopio exhibe por defecto **exclusivamente la última captura vigente** (sin carrusel ni etiquetas `"ÚLTIMA / INICIAL"`; las capturas históricas se visualizan únicamente al abrir cada medición desde el listado). El conmutador de modo se opera por iconos (`photo_camera` | `deployed_code` | `view_column_2` | `satellite_alt`) integrando **`StockpileVisualStage`** + **`StockpileTwin3DLazy`**.
- **Carga Diferida, Compact Mode e Higiene WebGL:** Obligatoria carga diferida con `M3LinearProgress`, modo `compact` para móvil/comparativas y liberación estricta WebGL (`geometry.dispose()`, `material.dispose()`, `texture.dispose()`, `controls.dispose()`, `renderer.dispose()`, `renderer.forceContextLoss()`, `URL.revokeObjectURL`) al desmontar o conmutar de modo (`3D`/`DUAL` ➔ `PHOTO`).

---

## 4. Checklist de Pre-Generación Obligatorio (Guardrail Inviolable)

Antes de generar o modificar cualquier componente, interfaz o estilo en MINREPORT, el modelo DEBE validar internamente los siguientes 16 puntos de corte. **Si falla uno solo, el código debe corregirse antes de emitirlo**:

1. [ ] **Tipografía:** ¿Usa únicamente `Atkinson Hyperlegible Next` y `Atkinson Hyperlegible Mono`? (Cero Google Sans, Roboto o Inter).
2. [ ] **Color & ISA-101:** ¿Al menos `>= 85%` del lienzo es monocromático neutro (`#000000`/`#F3F4F6` oscuro y `#FFFFFF`/`#0F172A` claro *Sol Atacama*), reservando `#C68346` a dato protagonista/foco/excepción y `#00AEEF` a estado verificado/telemetría silenciosa/IMU óptimo/interactividad sin texto `"IA"`? (Cero amarillo `#FFCD00`). ¿El isotipo MINREPORT se mantiene estrictamente monocromático blanco/negro (cero cobre `#C68346` o azul pizarra en el isotipo)?
3. [ ] **Soporte Dual:** ¿Cada clase de fondo, texto y borde tiene su contraparte `dark:` completa con contraste WCAG 2.2 AAA?
4. [ ] **Geometría:** ¿Todos los contenedores, botones e inputs son `rounded-none` / `0px`? (Cero `rounded-lg`, `rounded-md`, `rounded-full`).
5. [ ] **Sombras:** ¿Está libre de sombras decorativas difusas o neomorfismo (`shadow-none`)?
6. [ ] **Cero Prosa & Minimalismo Operativo:** ¿Está 100% libre de prosa, slogans, párrafos explicativos, textos tutoriales, badges largos o decoración "árbol de Navidad"?
7. [ ] **Veracidad & Marca Única:** ¿Usa exclusivamente la marca **MINREPORT** y los módulos **`OPERMAQ`** / **`ACOPIOS`** (`moduleId`: `stockpile`), con cero sub-marcas heredadas, cero badges inventados ("PRO", "ONLINE", "SECURED") y `[Información técnica no declarada en ficha]` en datos ausentes?
8. [ ] **Iconos Icon-First Ad Hoc, Anti-FOUT & M3:** ¿Usa exclusivamente `material-symbols-outlined` verificados en WOFF con puerta `ms-ready` y `font-display: block`, sin texto redundante en botones de acción/tabs, junto con `M3Switch`, `M3LinearProgress` (`4px`, `gap 4px`, `stop indicator 4×4px`) y `M3CircularProgress`?
9. [ ] **Formularios:** ¿Incluye `autoComplete="off"` / `autocomplete="off"` y `spellCheck={false}`?
10. [ ] **Métricas:** ¿Los números y tablas usan `tabular-nums font-mono` y espaciado de Fibonacci (`fib-8` a `fib-89`)?
11. [ ] **Protección de Datos (Ley N° 19.628 / Ley N° 21.719):** ¿Cumple residencia en `southamerica-west1`, cero exposición a servicios de consumo externos (`Drive`/`NotebookLM`/`Colab`), modo `SOVEREIGN_VAULT_FIRST` y sanitización previa por `ConfidentialityAirlockService`?
12. [ ] **Digestor Multimedia y CAS Ligero (`MINREPORT-MEDIA-DIGESTOR-CAS`):** ¿Todo PDF, imagen, recorte `box_2d`, símbolo SVG o video pasa por `MediaDigestorClient` / `MediaDigestorServer` / `SegmentedDocumentProcessorService` y `CasStorageService` (SHA-256 + `dHash` 64-bit), guardando en las bases de datos únicamente la versión liviana optimizada?
13. [ ] **Referentes HMI Aeroespaciales & Targets Táctiles:** ¿Cumple NASA OpenMCT (lienzo único telemetría + curva + evidencia), SpaceX Dragon HMI (Dark Cockpit, targets `>= 48px–64px` en faena, HITL `"ACTUALIZAR"` solo en mutaciones críticas) y MBUX Zero-Layer (controles contextuales sin cabeceras apiladas)?
14. [ ] **Estándar Móvil Plano & Escritorio Solo Lectura:** ¿Elimina tarjetas con borde y relleno usando lienzo plano con divisores `hairline 1px`, barra inferior `64px` de 3 iconos ad hoc en detalle de acopio (`picture_as_pdf`, `add_a_photo`, `done_all`/`lock_open`), detalle de medición legible Senior (70+), cierre dual exclusivo móvil (`MOBILE_FIELD`) y escritorio `ACOPIOS` 100% solo lectura?
15. [ ] **Estándar Visual Foto Única / Dual 3D (`ACOPIOS`):** ¿Exhibe únicamente la foto vigente por defecto (sin carrusel ni `"ÚLTIMA/INICIAL"`), integra `StockpileVisualStage` + `StockpileTwin3DLazy` con conmutación por iconos, `compact` mode e higiene GPU `dispose()`?
16. [ ] **Cero Menciones a Procesos IA y Cero Ruido Visual:** ¿Está 100% libre de menciones visibles a IA/AI/CAS/HITL, textos azules de narración de procesos asíncronos y volcados técnicos/JSON en errores, delegando toda espera exclusivamente a `M3LinearProgress` / `M3CircularProgress` silenciosos?
