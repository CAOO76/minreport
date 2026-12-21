import { Router } from 'express';
import { requireAuth } from '../middleware/auth';
import { registerAccountKycRoutes } from './b2b-projects/account-kyc.routes';
import { registerComplianceEnamiRoutes } from './b2b-projects/compliance-enami.routes';
import { registerExtractPreviewRoute } from './b2b-projects/documents-extract-preview.handler';
import {
    registerCommitHitlRoute,
    registerReconcileAndDocumentRoutes,
} from './b2b-projects/documents-hitl.routes';
import { registerLocationEnvironmentalRoutes } from './b2b-projects/location-environmental.routes';
import { registerLocationGisRoutes } from './b2b-projects/location-gis.routes';
import {
    registerPdfIngestionWorkerRoute,
    registerPdfJobRoutes,
} from './b2b-projects/pdf-jobs.routes';
import { resolveB2BRequestContext } from './b2b-projects/project-context';
import {
    registerProjectsListRoute,
    registerProjectsStaticAndCrudRoutes,
} from './b2b-projects/projects-crud.routes';
import { registerProjectsTenuresRoutes } from './b2b-projects/projects-tenures.routes';

export { AUDIT_GLOBAL_GAP_RULE_CODES } from './b2b-projects/project-context';
export {
    resolveTenureOwnershipMatch,
    selectEligibleCoverMediaUrl,
} from './b2b-projects/project-helpers';

/**
 * CONTROLADOR SOBERANO B2B CHILE & PROYECTOS MINEROS (`/api/b2b/*`)
 *
 * Barrel router modular que preserva el 100% de las URLs, métodos HTTP,
 * middlewares y orden exacto de montaje tras la partición en `./b2b-projects/*`.
 */
const b2bProjectsRouter = Router();

// Ruta interna Cloud Tasks / Worker OIDC (DEBE montarse antes de requireAuth)
registerPdfIngestionWorkerRoute(b2bProjectsRouter);

// Autenticación Firebase + contexto multi-tenant B2B
b2bProjectsRouter.use(requireAuth, resolveB2BRequestContext);

// 1-2. Step-Up OTP, Perfil Corporativo B2B, KYC Nivel 1 y Topología
registerAccountKycRoutes(b2bProjectsRouter);

// 3-4. Faenas Mineras, Pre-extracción, CRUD, Pertenencias, Documentos, PDF Jobs y Commit HITL
registerProjectsListRoute(b2bProjectsRouter);
registerExtractPreviewRoute(b2bProjectsRouter);
registerProjectsStaticAndCrudRoutes(b2bProjectsRouter);
registerProjectsTenuresRoutes(b2bProjectsRouter);
registerReconcileAndDocumentRoutes(b2bProjectsRouter);
registerPdfJobRoutes(b2bProjectsRouter);
registerCommitHitlRoute(b2bProjectsRouter);

// 5-6. Asignación de Gerencia Operativa, Expediente Cruzado ENAMI y Alertas
registerComplianceEnamiRoutes(b2bProjectsRouter);

// 7. Ubicación, Inteligencia Territorial, KMZ, Capas GIS y Telemetría Ambiental/Combustibles
registerLocationGisRoutes(b2bProjectsRouter);
registerLocationEnvironmentalRoutes(b2bProjectsRouter);

export default b2bProjectsRouter;
