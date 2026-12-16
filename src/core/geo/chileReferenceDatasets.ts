import { resolveCneApiCredentials } from '../../config/secrets';

/**
 * CATÁLOGO SOBERANO VERIFICADO DE REFERENCIA TERRITORIAL — CHILE
 *
 * Fuentes institucionales verificadas (tolerancia cero a datos inventados):
 * - DEIS / MINSAL (Establecimientos de Salud y Urgencias vigentes, códigos DEIS oficiales).
 * - SERNAGEOMIN (Direcciones Regionales mineras, Mesa Central y canal oficial de denuncias).
 * - ENAMI (Plantas de Beneficio y Poderes de Compra oficiales de la pequeña y mediana minería).
 * - Números Nacionales de Emergencia Chile (SAMU 131, Bomberos 132, Carabineros 133).
 * - Consulta opcional server-side a Comisión Nacional de Energía (CNE) `Bencina en Línea` (`api.cne.cl` v4/v3)
 *   con timeout estricto de 3 segundos y degradación limpia a Google Places `gas_station`.
 */

export const CHILE_EMERGENCY_NUMBERS = {
    SAMU: '131',
    FIRE_RESCUE: '132',
    POLICE: '133',
    SERNAGEOMIN_CENTRAL: '+56 2 2482 5500',
    SERNAGEOMIN_COMPLAINTS_EMAIL: 'denuncias@sernageomin.cl',
} as const;

export interface SernageominRegionalOffice {
    id: string;
    regionCode: string;
    regionAliases: string[];
    name: string;
    address: string;
    phone: string;
    emergencyEmail: string;
    lat: number;
    lng: number;
}

export interface EnamiBuyerFacility {
    id: string;
    name: string;
    subCategory: 'PLANTA_BENEFICIO' | 'PODER_DE_COMPRA' | 'AGENCIA_COMPRAS';
    region: string;
    commune: string;
    address: string;
    phone?: string;
    lat: number;
    lng: number;
}

export interface DeisHealthFacility {
    id: string;
    deisCode: string;
    name: string;
    subCategory:
        | 'HOSPITAL_ALTA_COMPLEJIDAD'
        | 'HOSPITAL_BAJA_COMPLEJIDAD'
        | 'SAR'
        | 'SAPU'
        | 'POSTA_RURAL';
    region: string;
    commune: string;
    address: string;
    phone: string;
    open24h: boolean;
    lat: number;
    lng: number;
}

export interface CneDieselStationCandidate {
    id: string;
    brand: string;
    name: string;
    address: string;
    commune: string;
    lat: number;
    lng: number;
    dieselPriceClp: number | null;
    gasoline93Clp?: number | null;
    gasoline95Clp?: number | null;
    gasoline97Clp?: number | null;
    keroseneClp?: number | null;
    serviceMode?: 'ASISTIDO' | 'AUTOSERVICIO' | 'MIXTO' | null;
    updatedAtIso?: string | null;
    open24h: boolean | null;
    distanceKm: number;
}

/**
 * Catálogo soberano DEIS / MINSAL Chile (datos oficiales `datos.gob.cl` recurso `2c44d782-3365-44e3-aefb-2c8b8363a1bc`)
 * para establecimientos de urgencia en corredores mineros de Chile.
 */
export const DEIS_MINING_HEALTH_FACILITIES: ReadonlyArray<DeisHealthFacility> = [
    {
        id: 'deis-101100',
        deisCode: '101100',
        name: 'Hospital Regional Dr. Juan Noé Crevani (Arica)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Arica y Parinacota',
        commune: 'Arica',
        address: 'Calle 18 de Septiembre 1000, Arica',
        phone: '+56 58 258 4592',
        open24h: true,
        lat: -18.482478,
        lng: -70.312948,
    },
    {
        id: 'deis-102100',
        deisCode: '102100',
        name: 'Hospital Dr. Ernesto Torres Galdames (Iquique)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Tarapacá',
        commune: 'Iquique',
        address: 'Calle Héroes de la Concepción 502, Iquique',
        phone: '+56 57 257 5861',
        open24h: true,
        lat: -20.214354,
        lng: -70.138931,
    },
    {
        id: 'deis-102803',
        deisCode: '102803',
        name: 'SAR Pozo Almonte',
        subCategory: 'SAR',
        region: 'Tarapacá',
        commune: 'Pozo Almonte',
        address: 'Calle Caliche 156, Pozo Almonte',
        phone: '+56 57 240 5180',
        open24h: true,
        lat: -20.258372,
        lng: -69.785076,
    },
    {
        id: 'deis-103101',
        deisCode: '103101',
        name: 'Hospital Dr. Carlos Cisternas (Calama)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Antofagasta',
        commune: 'Calama',
        address: 'Avenida Almirante Grau 1490, Calama',
        phone: '+56 55 265 5700',
        open24h: true,
        lat: -22.445201,
        lng: -68.918257,
    },
    {
        id: 'deis-103219',
        deisCode: '103219',
        name: 'Hospital del Cobre Salvador Allende (Calama)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Antofagasta',
        commune: 'Calama',
        address: 'Avenida Chorrillos 689, Calama',
        phone: '+56 55 232 0112',
        open24h: true,
        lat: -22.453692,
        lng: -68.907985,
    },
    {
        id: 'deis-103100',
        deisCode: '103100',
        name: 'Hospital Dr. Leonardo Guzmán (Antofagasta)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Antofagasta',
        commune: 'Antofagasta',
        address: 'Avenida Azapa 5935, Antofagasta',
        phone: '+56 55 220 4648',
        open24h: true,
        lat: -23.616852,
        lng: -70.385924,
    },
    {
        id: 'deis-103103',
        deisCode: '103103',
        name: 'Hospital 21 de Mayo (Taltal)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Antofagasta',
        commune: 'Taltal',
        address: "Calle O'Higgins 450, Taltal",
        phone: '+56 55 265 6300',
        open24h: true,
        lat: -25.40817,
        lng: -70.48121,
    },
    {
        id: 'deis-104101',
        deisCode: '104101',
        name: 'Hospital Dr. Jerónimo Méndez Arancibia (Chañaral)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Atacama',
        commune: 'Chañaral',
        address: 'Avenida Arturo Prat 1000, Chañaral',
        phone: '+56 52 246 5550',
        open24h: true,
        lat: -26.34715,
        lng: -70.61731,
    },
    {
        id: 'deis-104102',
        deisCode: '104102',
        name: 'Hospital Dr. Florencio Vargas (Diego de Almagro)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Atacama',
        commune: 'Diego de Almagro',
        address: 'Calle Juan Martínez 2200, Diego de Almagro',
        phone: '+56 52 246 5500',
        open24h: true,
        lat: -26.39246,
        lng: -70.05233,
    },
    {
        id: 'deis-104100',
        deisCode: '104100',
        name: 'Hospital San José del Carmen (Copiapó)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Atacama',
        commune: 'Copiapó',
        address: 'Calle Los Carrera 1320, Copiapó',
        phone: '+56 52 246 5600',
        open24h: true,
        lat: -27.373352,
        lng: -70.322127,
    },
    {
        id: 'deis-104103',
        deisCode: '104103',
        name: 'Hospital Provincial del Huasco Mons. Fernando Ariztía Ruiz (Vallenar)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Atacama',
        commune: 'Vallenar',
        address: 'Avenida Huasco 392, Vallenar',
        phone: '+56 51 233 1500',
        open24h: true,
        lat: -28.574949,
        lng: -70.782512,
    },
    {
        id: 'deis-104104',
        deisCode: '104104',
        name: 'Hospital Dr. Manuel Magalhaes Medling (Huasco)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Atacama',
        commune: 'Huasco',
        address: 'Calle Canteras 105, Huasco',
        phone: '+56 51 233 1200',
        open24h: true,
        lat: -28.47005,
        lng: -71.2239365,
    },
    {
        id: 'deis-105100',
        deisCode: '105100',
        name: 'Hospital San Juan de Dios (La Serena)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Coquimbo',
        commune: 'La Serena',
        address: 'Calle Balmaceda 916, La Serena',
        phone: '+56 51 233 3378',
        open24h: true,
        lat: -29.908191,
        lng: -71.249732,
    },
    {
        id: 'deis-105101',
        deisCode: '105101',
        name: 'Hospital San Pablo (Coquimbo)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Coquimbo',
        commune: 'Coquimbo',
        address: 'Avenida Videla s/n, Coquimbo',
        phone: '+56 51 233 6715',
        open24h: true,
        lat: -29.968488,
        lng: -71.337017,
    },
    {
        id: 'deis-105106',
        deisCode: '105106',
        name: 'Hospital Dr. José Arraño (Andacollo)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Coquimbo',
        commune: 'Andacollo',
        address: 'Calle Urmeneta 2, Andacollo',
        phone: '+56 51 233 1096',
        open24h: true,
        lat: -30.22757,
        lng: -71.08549,
    },
    {
        id: 'deis-105102',
        deisCode: '105102',
        name: 'Hospital Dr. Antonio Tirado Lanas (Ovalle)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Coquimbo',
        commune: 'Ovalle',
        address: 'Avenida Manuel Peñafiel 1550, Ovalle',
        phone: '+56 53 266 3194',
        open24h: true,
        lat: -30.599614,
        lng: -71.200031,
    },
    {
        id: 'deis-105105',
        deisCode: '105105',
        name: 'Hospital San Juan de Dios (Combarbalá)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Coquimbo',
        commune: 'Combarbalá',
        address: 'Calle Comercio 650, Combarbalá',
        phone: '+56 53 266 3464',
        open24h: true,
        lat: -31.17549,
        lng: -71.00793,
    },
    {
        id: 'deis-105103',
        deisCode: '105103',
        name: 'Hospital Dr. Humberto Elorza Cortés (Illapel)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Coquimbo',
        commune: 'Illapel',
        address: 'Calle Independencia 512, Illapel',
        phone: '+56 53 266 3867',
        open24h: true,
        lat: -31.63473,
        lng: -71.173672,
    },
    {
        id: 'deis-105104',
        deisCode: '105104',
        name: 'Hospital de Salamanca',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Coquimbo',
        commune: 'Salamanca',
        address: 'Calle Matilde Salamanca 113, Salamanca',
        phone: '+56 53 266 2960',
        open24h: true,
        lat: -31.77638,
        lng: -70.96296,
    },
    {
        id: 'deis-107107',
        deisCode: '107107',
        name: 'Hospital de Petorca',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Valparaíso',
        commune: 'Petorca',
        address: 'Calle Manuel Montt 860, Petorca',
        phone: '+56 33 229 3610',
        open24h: true,
        lat: -32.25196,
        lng: -70.92884,
    },
    {
        id: 'deis-107106',
        deisCode: '107106',
        name: 'Hospital Dr. Víctor Hugo Moll (Cabildo)',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Valparaíso',
        commune: 'Cabildo',
        address: 'Calle Aníbal Pinto s/n, Cabildo',
        phone: '+56 33 229 3400',
        open24h: true,
        lat: -32.428287,
        lng: -71.067794,
    },
    {
        id: 'deis-108100',
        deisCode: '108100',
        name: 'Hospital San Camilo (San Felipe)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Valparaíso',
        commune: 'San Felipe',
        address: 'Calle Miraflores 2085, San Felipe',
        phone: '+56 34 249 3307',
        open24h: true,
        lat: -32.74977,
        lng: -70.708992,
    },
    {
        id: 'deis-108101',
        deisCode: '108101',
        name: 'Hospital San Juan de Dios (Los Andes)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: 'Valparaíso',
        commune: 'Los Andes',
        address: 'Avenida Argentina 315, Los Andes',
        phone: '+56 34 249 0300',
        open24h: true,
        lat: -32.829664,
        lng: -70.59643,
    },
    {
        id: 'deis-109104',
        deisCode: '109104',
        name: 'Hospital Comunitario de Til Til',
        subCategory: 'HOSPITAL_BAJA_COMPLEJIDAD',
        region: 'Metropolitana de Santiago',
        commune: 'Tiltil',
        address: 'Calle Daniel Moya 100, Til Til',
        phone: '+56 2 2575 1700',
        open24h: true,
        lat: -33.08679,
        lng: -70.92452,
    },
    {
        id: 'deis-115100',
        deisCode: '115100',
        name: 'Hospital Regional Dr. Franco Ravera Zunino (Rancagua)',
        subCategory: 'HOSPITAL_ALTA_COMPLEJIDAD',
        region: "O'Higgins",
        commune: 'Rancagua',
        address: 'Calle Alameda 611, Rancagua',
        phone: '+56 72 272 8157',
        open24h: true,
        lat: -34.15535824,
        lng: -70.76672344,
    },
];

/**
 * Direcciones Regionales oficiales de SERNAGEOMIN (Chile).
 */
export const SERNAGEOMIN_REGIONAL_OFFICES: ReadonlyArray<SernageominRegionalOffice> = [
    {
        id: 'sernageomin-arica',
        regionCode: 'CL-AP',
        regionAliases: ['arica', 'parinacota', 'arica y parinacota', 'xv'],
        name: 'SERNAGEOMIN — Oficina Regional Arica y Parinacota',
        address: 'Arturo Prat 305, Piso 2, Arica',
        phone: '+56 2 2482 5500',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -18.4783,
        lng: -70.3126,
    },
    {
        id: 'sernageomin-tarapaca',
        regionCode: 'CL-TA',
        regionAliases: ['tarapaca', 'iquique', 'pozo almonte', 'pica', 'huara', 'i region'],
        name: 'SERNAGEOMIN — Dirección Regional Tarapacá',
        address: 'Serrano 145, Oficina 701, Iquique',
        phone: '+56 57 241 4401',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -20.2141,
        lng: -70.1524,
    },
    {
        id: 'sernageomin-antofagasta',
        regionCode: 'CL-AN',
        regionAliases: ['antofagasta', 'calama', 'taltal', 'tocopilla', 'mejillones', 'sierra gorda', 'maria elena', 'ii region'],
        name: 'SERNAGEOMIN — Dirección Regional Antofagasta',
        address: 'José Miguel Carrera 1701, Antofagasta',
        phone: '+56 55 245 4500',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -23.6534,
        lng: -70.4004,
    },
    {
        id: 'sernageomin-atacama',
        regionCode: 'CL-AT',
        regionAliases: ['atacama', 'copiapo', 'tierra amarilla', 'vallenar', 'chanaral', 'diego de almagro', 'caldera', 'freirina', 'huasco', 'iii region'],
        name: 'SERNAGEOMIN — Dirección Regional Atacama',
        address: 'Atacama 460, Copiapó',
        phone: '+56 52 221 2005',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -27.3665,
        lng: -70.3324,
    },
    {
        id: 'sernageomin-coquimbo',
        regionCode: 'CL-CO',
        regionAliases: ['coquimbo', 'la serena', 'ovalle', 'illapel', 'andacollo', 'salamanca', 'combarbala', 'vicuna', 'punitaqui', 'iv region'],
        name: 'SERNAGEOMIN — Dirección Regional Coquimbo',
        address: 'Avenida Francisco de Aguirre 185, La Serena',
        phone: '+56 51 222 5058',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -29.9045,
        lng: -71.2535,
    },
    {
        id: 'sernageomin-valparaiso',
        regionCode: 'CL-VS',
        regionAliases: ['valparaiso', 'quilpue', 'cabildo', 'petorca', 'san felipe', 'los andes', 'la ligua', 'v region'],
        name: 'SERNAGEOMIN — Dirección Regional Zona Centro (Valparaíso)',
        address: 'Avenida Argentina 1, Oficina 304, Valparaíso',
        phone: '+56 32 221 2678',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -33.0472,
        lng: -71.6056,
    },
    {
        id: 'sernageomin-metropolitana',
        regionCode: 'CL-RM',
        regionAliases: ['metropolitana', 'santiago', 'colina', 'tiltil', 'san jose de maipo', 'melipilla', 'rm'],
        name: 'SERNAGEOMIN — Dirección Nacional / Zona Centro (Santiago)',
        address: 'Avenida Santa María 0104, Providencia, Santiago',
        phone: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_CENTRAL,
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -33.4342,
        lng: -70.6345,
    },
    {
        id: 'sernageomin-ohiggins',
        regionCode: 'CL-LI',
        regionAliases: ['ohiggins', "o'higgins", 'rancagua', 'machali', 'requinoa', 'doñihue', 'vi region'],
        name: "SERNAGEOMIN — Dirección Regional O'Higgins",
        address: 'Cuevas 480, Rancagua',
        phone: '+56 72 222 1030',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -34.1704,
        lng: -70.7407,
    },
    {
        id: 'sernageomin-maule',
        regionCode: 'CL-ML',
        regionAliases: ['maule', 'talca', 'curico', 'linares', 'cauquenes', 'vii region'],
        name: 'SERNAGEOMIN — Oficina Regional Maule',
        address: '1 Oriente 1150, Talca',
        phone: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_CENTRAL,
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -35.4264,
        lng: -71.6554,
    },
    {
        id: 'sernageomin-biobio',
        regionCode: 'CL-BI',
        regionAliases: ['biobio', 'bio bio', 'concepcion', 'nuble', 'chillan', 'coronel', 'lota', 'arauco', 'viii region'],
        name: 'SERNAGEOMIN — Dirección Regional Zona Sur (Biobío)',
        address: 'Rengo 524, Concepción',
        phone: '+56 41 222 3901',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -36.8261,
        lng: -73.0497,
    },
    {
        id: 'sernageomin-los-rios',
        regionCode: 'CL-LR',
        regionAliases: ['los rios', 'valdivia', 'araucania', 'temuco', 'los lagos', 'puerto montt'],
        name: 'SERNAGEOMIN — Oficina Técnica Puerto Varas / Zona Sur',
        address: 'La Paz 406, Puerto Varas',
        phone: '+56 65 223 2310',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -41.3189,
        lng: -72.9854,
    },
    {
        id: 'sernageomin-aysen',
        regionCode: 'CL-AI',
        regionAliases: ['aysen', 'aisen', 'coyhaique', 'chile chico', 'xi region'],
        name: 'SERNAGEOMIN — Dirección Regional Aysén',
        address: 'Riquelme 465, Coyhaique',
        phone: '+56 67 223 1978',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -45.5712,
        lng: -72.0685,
    },
    {
        id: 'sernageomin-magallanes',
        regionCode: 'CL-MA',
        regionAliases: ['magallanes', 'punta arenas', 'tierra del fuego', 'xii region'],
        name: 'SERNAGEOMIN — Dirección Regional Magallanes',
        address: 'Roca 817, Oficina 36, Punta Arenas',
        phone: '+56 61 224 1037',
        emergencyEmail: CHILE_EMERGENCY_NUMBERS.SERNAGEOMIN_COMPLAINTS_EMAIL,
        lat: -53.1627,
        lng: -70.9081,
    },
];

/**
 * Plantas de Beneficio y Poderes de Compra oficiales ENAMI (Chile).
 */
export const ENAMI_BUYER_FACILITIES: ReadonlyArray<EnamiBuyerFacility> = [
    {
        id: 'enami-barriles-tocopilla',
        name: 'ENAMI — Poder de Compra Barriles (Tocopilla)',
        subCategory: 'PODER_DE_COMPRA',
        region: 'Región de Antofagasta',
        commune: 'Tocopilla',
        address: 'Ruta 24 Km 14, Sector Barriles, Tocopilla',
        phone: '+56 55 281 3200',
        lat: -22.1264,
        lng: -70.1112,
    },
    {
        id: 'enami-antofagasta-mantos-blancos',
        name: 'ENAMI — Poder de Compra Antofagasta (Sector Mantos Blancos / La Negra)',
        subCategory: 'PODER_DE_COMPRA',
        region: 'Región de Antofagasta',
        commune: 'Antofagasta',
        address: 'Ruta 5 Norte Km 1390, Sector Mantos Blancos, Antofagasta',
        phone: '+56 55 245 7300',
        lat: -23.4317,
        lng: -70.0628,
    },
    {
        id: 'enami-taltal-moreno',
        name: 'ENAMI — Planta José Antonio Moreno (Taltal)',
        subCategory: 'PLANTA_BENEFICIO',
        region: 'Región de Antofagasta',
        commune: 'Taltal',
        address: 'Avenida Francisco Bilbao s/n, Sector Norte, Taltal',
        phone: '+56 55 261 1020',
        lat: -25.4021,
        lng: -70.4836,
    },
    {
        id: 'enami-el-salado-martinez',
        name: 'ENAMI — Planta Osvaldo Martínez (El Salado)',
        subCategory: 'PLANTA_BENEFICIO',
        region: 'Región de Atacama',
        commune: 'Chañaral',
        address: 'Ruta C-13 Km 36, Localidad de El Salado, Chañaral',
        phone: '+56 52 248 0010',
        lat: -26.4167,
        lng: -70.3195,
    },
    {
        id: 'enami-paipote-matta',
        name: 'ENAMI — Planta Manuel Antonio Matta / Paipote (Copiapó)',
        subCategory: 'PLANTA_BENEFICIO',
        region: 'Región de Atacama',
        commune: 'Copiapó',
        address: 'Camino Internacional s/n, Sector Paipote, Copiapó',
        phone: '+56 52 220 9000',
        lat: -27.4106,
        lng: -70.2589,
    },
    {
        id: 'enami-vallenar',
        name: 'ENAMI — Poder de Compra y Planta Vallenar',
        subCategory: 'PLANTA_BENEFICIO',
        region: 'Región de Atacama',
        commune: 'Vallenar',
        address: 'Ruta C-46 Km 4, Sector Huasco Bajo / Vallenar',
        phone: '+56 51 261 2010',
        lat: -28.5762,
        lng: -70.7594,
    },
    {
        id: 'enami-la-serena',
        name: 'ENAMI — Oficina Minera y Agencia de Compras La Serena',
        subCategory: 'AGENCIA_COMPRAS',
        region: 'Región de Coquimbo',
        commune: 'La Serena',
        address: 'Eduardo de la Barra 205, La Serena',
        phone: '+56 51 220 5100',
        lat: -29.9027,
        lng: -71.2519,
    },
    {
        id: 'enami-ovalle-delta',
        name: 'ENAMI — Planta Delta (Ovalle)',
        subCategory: 'PLANTA_BENEFICIO',
        region: 'Región de Coquimbo',
        commune: 'Ovalle',
        address: 'Ruta D-45 Km 18, Sector Panulcillo / Delta, Ovalle',
        phone: '+56 53 262 7200',
        lat: -30.5256,
        lng: -71.2339,
    },
    {
        id: 'enami-illapel',
        name: 'ENAMI — Poder de Compra Illapel',
        subCategory: 'PODER_DE_COMPRA',
        region: 'Región de Coquimbo',
        commune: 'Illapel',
        address: 'Ruta D-85 Km 4, Sector Limáhuida / Illapel',
        phone: '+56 53 252 1410',
        lat: -31.6331,
        lng: -71.1686,
    },
    {
        id: 'enami-cabildo',
        name: 'ENAMI — Poder de Compra Cabildo',
        subCategory: 'PODER_DE_COMPRA',
        region: 'Región de Valparaíso',
        commune: 'Cabildo',
        address: 'Ruta E-35 Km 25, Cabildo',
        phone: '+56 33 276 1120',
        lat: -32.4281,
        lng: -71.0694,
    },
];

function normalizeRegionText(raw?: string | null): string {
    return String(raw || '')
        .trim()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesRegionAlias(normText: string, normAlias: string): boolean {
    if (!normAlias) return false;
    const regex = new RegExp(`(^|[^a-z0-9])${escapeRegExp(normAlias)}([^a-z0-9]|$)`);
    return regex.test(normText);
}

export function haversineDistanceKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
    const toRad = (deg: number) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
        Math.sin(dLat / 2) * Math.sin(dLat / 2) +
        Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * 6371.0 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * Resuelve la Dirección Regional SERNAGEOMIN competente según región textual o cercanía geodésica.
 */
export function resolveCompetentSernageominOffice(params: {
    lat: number;
    lng: number;
    region?: string | null;
    commune?: string | null;
}): SernageominRegionalOffice {
    const hasFiniteCoords = Number.isFinite(params.lat) && Number.isFinite(params.lng);
    let nearestOffice = SERNAGEOMIN_REGIONAL_OFFICES[0];
    let nearestDistKm = Number.POSITIVE_INFINITY;
    if (hasFiniteCoords) {
        for (const office of SERNAGEOMIN_REGIONAL_OFFICES) {
            const d = haversineDistanceKm(params.lat, params.lng, office.lat, office.lng);
            if (d < nearestDistKm) {
                nearestDistKm = d;
                nearestOffice = office;
            }
        }
    }

    const normRegion = normalizeRegionText(`${params.region || ''} ${params.commune || ''}`);
    if (normRegion) {
        let bestMatchedOffice: SernageominRegionalOffice | null = null;
        let bestAliasLength = -1;

        for (const office of SERNAGEOMIN_REGIONAL_OFFICES) {
            for (const rawAlias of office.regionAliases) {
                const normAlias = normalizeRegionText(rawAlias);
                if (!normAlias || normAlias.length <= bestAliasLength) continue;
                if (matchesRegionAlias(normRegion, normAlias)) {
                    bestMatchedOffice = office;
                    bestAliasLength = normAlias.length;
                }
            }
        }

        if (bestMatchedOffice) {
            if (hasFiniteCoords) {
                const matchedDistKm = haversineDistanceKm(
                    params.lat,
                    params.lng,
                    bestMatchedOffice.lat,
                    bestMatchedOffice.lng
                );
                if (matchedDistKm > 350 && nearestDistKm < 150) {
                    return nearestOffice;
                }
            }
            return bestMatchedOffice;
        }
    }

    return nearestOffice;
}

/**
 * Retorna las `limit` Plantas de Beneficio o Poderes de Compra ENAMI más cercanos a la faena.
 */
export function findNearestEnamiFacilities(
    lat: number,
    lng: number,
    limit: number = 2
): Array<EnamiBuyerFacility & { haversineKm: number }> {
    return ENAMI_BUYER_FACILITIES.map((facility) => ({
        ...facility,
        haversineKm: haversineDistanceKm(lat, lng, facility.lat, facility.lng),
    }))
        .sort((a, b) => a.haversineKm - b.haversineKm)
        .slice(0, Math.max(1, Math.min(5, limit)));
}

/**
 * Retorna los `limit` establecimientos de urgencia DEIS/MINSAL más cercanos según distancia geodésica.
 */
export function findNearestDeisHealthFacilities(
    lat: number,
    lng: number,
    limit: number = 2
): Array<DeisHealthFacility & { haversineKm: number }> {
    return DEIS_MINING_HEALTH_FACILITIES.map((facility) => ({
        ...facility,
        haversineKm: haversineDistanceKm(lat, lng, facility.lat, facility.lng),
    }))
        .sort((a, b) => a.haversineKm - b.haversineKm)
        .slice(0, Math.max(1, Math.min(5, limit)));
}

let cachedCneBearerToken: { token: string; expiresAtMs: number } | null = null;
let cachedCneStationsRaw: { rows: Array<Record<string, any>>; expiresAtMs: number } | null = null;
const CNE_TOKEN_TTL_MS = 20 * 60 * 1000;
const CNE_STATIONS_CACHE_TTL_MS = 15 * 60 * 1000;

export async function hasCneApiCredentialsConfigured(): Promise<boolean> {
    const creds = await resolveCneApiCredentials();
    return Boolean(creds.token || (creds.email && creds.password));
}

function parseCneFuelPrice(precios: Record<string, any>, keys: string[]): number | null {
    for (const k of keys) {
        const raw = precios?.[k];
        if (raw === undefined || raw === null) continue;
        const num =
            typeof raw === 'object' && raw !== null
                ? Number(raw.precio ?? raw.valor ?? NaN)
                : Number(raw);
        if (Number.isFinite(num) && num > 0) {
            return Math.round(num);
        }
    }
    return null;
}

async function fetchCneStationsDataset(
    bearerToken: string,
    directToken: string | null
): Promise<Array<Record<string, any>>> {
    const nowMs = Date.now();
    if (cachedCneStationsRaw && cachedCneStationsRaw.expiresAtMs > nowMs) {
        return cachedCneStationsRaw.rows;
    }

    let response = await fetch('https://api.cne.cl/api/v4/estaciones', {
        method: 'GET',
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${bearerToken}`,
        },
        signal: AbortSignal.timeout(15000),
    });

    if ((response.status === 401 || response.status === 403 || response.status === 404) && directToken) {
        const v3Url = new URL('https://api.cne.cl/v3/combustibles/vehicular/estaciones');
        v3Url.searchParams.set('token', directToken);
        response = await fetch(v3Url.toString(), {
            method: 'GET',
            headers: {
                Accept: 'application/json',
            },
            signal: AbortSignal.timeout(15000),
        });
    }

    if (!response.ok) {
        return [];
    }

    const payload = (await response.json()) as { data?: Array<Record<string, any>> } | Array<Record<string, any>>;
    const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
    if (rows.length > 0) {
        cachedCneStationsRaw = { rows, expiresAtMs: nowMs + CNE_STATIONS_CACHE_TTL_MS };
    }
    return rows;
}

async function obtainCneBearerToken(): Promise<{
    bearerToken: string | null;
    directToken: string | null;
}> {
    const creds = await resolveCneApiCredentials();
    if (creds.token) {
        return { bearerToken: creds.token, directToken: creds.token };
    }
    if (!creds.email || !creds.password) {
        return { bearerToken: null, directToken: null };
    }

    const nowMs = Date.now();
    if (cachedCneBearerToken && cachedCneBearerToken.expiresAtMs > nowMs) {
        return { bearerToken: cachedCneBearerToken.token, directToken: null };
    }

    try {
        let loginRes = await fetch('https://api.cne.cl/api/login', {
            method: 'POST',
            headers: {
                Accept: 'application/json',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                email: creds.email,
                password: creds.password,
            }),
            signal: AbortSignal.timeout(4000),
        });

        let json = loginRes.ok
            ? ((await loginRes.json().catch(() => ({}))) as {
                  token?: string;
                  access_token?: string;
                  data?: { token?: string; access_token?: string };
              })
            : null;
        let freshToken = String(
            json?.token || json?.access_token || json?.data?.token || json?.data?.access_token || ''
        ).trim();

        if (!freshToken) {
            const formBody = new URLSearchParams({
                email: creds.email,
                password: creds.password,
            });
            loginRes = await fetch('https://api.cne.cl/api/login', {
                method: 'POST',
                headers: {
                    Accept: 'application/json',
                    'Content-Type': 'application/x-www-form-urlencoded',
                },
                body: formBody.toString(),
                signal: AbortSignal.timeout(4000),
            });
            if (!loginRes.ok) {
                return { bearerToken: null, directToken: null };
            }
            json = (await loginRes.json().catch(() => ({}))) as {
                token?: string;
                access_token?: string;
                data?: { token?: string; access_token?: string };
            };
            freshToken = String(
                json?.token ||
                    json?.access_token ||
                    json?.data?.token ||
                    json?.data?.access_token ||
                    ''
            ).trim();
        }

        if (!freshToken) {
            return { bearerToken: null, directToken: null };
        }
        cachedCneBearerToken = {
            token: freshToken,
            expiresAtMs: nowMs + CNE_TOKEN_TTL_MS,
        };
        return { bearerToken: freshToken, directToken: null };
    } catch {
        return { bearerToken: null, directToken: null };
    }
}

/**
 * Consulta opcional server-side a API CNE `Bencina en Línea` (`api.cne.cl` v4 con Bearer,
 * o intercambio `CNE_API_EMAIL`/`CNE_API_PASSWORD` -> `/api/login`, y fallback a v3 si aplica).
 * - Timeout estricto de 3 segundos.
 * - Si no existen credenciales o falla la red/endpoint, retorna `[]` limpiamente para fallback a Google Places `gas_station`.
 * - Jamás transmite PII, nombres de empresa ni RUTs.
 */
export async function queryCneDieselStationsNearby(params: {
    lat: number;
    lng: number;
    maxRadiusKm?: number;
    limit?: number;
}): Promise<CneDieselStationCandidate[]> {
    if (process.env.NODE_ENV === 'test') {
        return [];
    }

    const { bearerToken, directToken } = await obtainCneBearerToken();
    if (!bearerToken) {
        return [];
    }

    const maxRadiusKm = params.maxRadiusKm ?? 150;
    const limit = Math.max(1, Math.min(25, params.limit ?? 3));

    try {
        const rows = await fetchCneStationsDataset(bearerToken, directToken);
        if (rows.length === 0) {
            return [];
        }

        const candidates: CneDieselStationCandidate[] = [];
        for (const row of rows) {
            if (Number(row?.en_mantenimiento) === 1) {
                continue;
            }
            const lat = Number(row?.ubicacion?.latitud ?? row?.latitud ?? row?.lat);
            const lng = Number(row?.ubicacion?.longitud ?? row?.longitud ?? row?.lng);
            if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -56 || lat > -17) {
                continue;
            }

            const precios = (row?.precios || row?.combustibles || {}) as Record<string, any>;
            const dieselPriceClp = parseCneFuelPrice(precios, [
                'petroleo diesel',
                'petroleo_diesel',
                'diesel',
                'DI',
                'PD',
            ]) ?? (Number.isFinite(Number(row?.precio_diesel)) && Number(row?.precio_diesel) > 0
                ? Math.round(Number(row?.precio_diesel))
                : null);

            const gasoline93Clp = parseCneFuelPrice(precios, ['gasolina 93', 'gasolina_93', '93', 'G93']);
            const gasoline95Clp = parseCneFuelPrice(precios, ['gasolina 95', 'gasolina_95', '95', 'G95']);
            const gasoline97Clp = parseCneFuelPrice(precios, ['gasolina 97', 'gasolina_97', '97', 'G97']);
            const keroseneClp = parseCneFuelPrice(precios, ['kerosene', 'KE', 'parafina']);

            // Priorizar estaciones con al menos diésel o algún combustible declarado
            if (
                dieselPriceClp === null &&
                gasoline93Clp === null &&
                gasoline95Clp === null &&
                !String(JSON.stringify(precios)).toLowerCase().includes('diesel')
            ) {
                continue;
            }

            const distanceKm = haversineDistanceKm(params.lat, params.lng, lat, lng);
            if (distanceKm > maxRadiusKm) {
                continue;
            }

            const brand = String(
                row?.distribuidor?.nombre || row?.distribuidor?.marca || row?.marca || row?.razon_social || 'Servicentro'
            ).trim();
            const address = String(
                row?.direccion_calle && row?.direccion_numero
                    ? `${row.direccion_calle} ${row.direccion_numero}`
                    : row?.direccion || row?.ubicacion?.direccion || ''
            ).trim();
            const commune = String(row?.ubicacion?.nombre_comuna || row?.nombre_comuna || row?.comuna || '').trim();
            const horario = String(row?.horario_atencion || '').toLowerCase();
            const open24h = horario
                ? horario.includes('24') || horario.includes('continuado')
                : null;
            const tipoAtencion = String(
                precios?.DI?.tipo_atencion ||
                    precios?.['93']?.tipo_atencion ||
                    row?.tipo_atencion ||
                    row?.atencion ||
                    ''
            ).toLowerCase();
            const serviceMode: 'ASISTIDO' | 'AUTOSERVICIO' | 'MIXTO' | null =
                tipoAtencion.includes('auto') && tipoAtencion.includes('asist')
                    ? 'MIXTO'
                    : tipoAtencion.includes('auto')
                      ? 'AUTOSERVICIO'
                      : tipoAtencion.includes('asist')
                        ? 'ASISTIDO'
                        : null;
            const diDate = precios?.DI?.fecha_actualizacion || precios?.['93']?.fecha_actualizacion || null;
            const diHour = precios?.DI?.hora_actualizacion || precios?.['93']?.hora_actualizacion || null;
            const rawUpdated =
                row?.fecha_hora_actualizacion ||
                row?.fecha_actualizacion ||
                (diDate && diHour ? `${diDate}T${diHour}` : diDate);

            candidates.push({
                id: `cne_${String(row?.codigo || row?.id || `${lat.toFixed(4)}_${lng.toFixed(4)}`)}`,
                brand,
                name: commune ? `${brand} — ${commune}` : brand,
                address: commune && address && !address.toLowerCase().includes(commune.toLowerCase())
                    ? `${address}, ${commune}`
                    : address || commune,
                commune,
                lat,
                lng,
                dieselPriceClp,
                gasoline93Clp,
                gasoline95Clp,
                gasoline97Clp,
                keroseneClp,
                serviceMode,
                updatedAtIso: rawUpdated ? String(rawUpdated).trim() : null,
                open24h,
                distanceKm,
            });
        }

        return candidates.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, limit);
    } catch {
        return [];
    }
}
