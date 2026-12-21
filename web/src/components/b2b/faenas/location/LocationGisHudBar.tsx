import React from 'react';
import { useTranslation } from 'react-i18next';
import type {
    SiteGisFeature,
    SiteWaypointCategory,
} from '../../../../contracts/mining-projects.contracts';
import type { SovereignGeoTool, SovereignGeoVertex } from '../../../geo/SovereignGeoMap';
import {
    computeElevationAndSlopeMetrics,
    type GeoElevationSample,
} from '../../../../core/geo/gisMeasurementKernel';
import { M3LinearProgress } from '../../../common/M3LinearProgress';
import { FLAT_ICON_BTN_CLASS, WAYPOINT_CATEGORIES } from './locationHelpers';

export interface LocationGisHudBarProps {
    activeTool: SovereignGeoTool;
    selectedGisFeature: SiteGisFeature | null;
    hudHasAlert: boolean;
    hudSummaryText: string;
    routeLoading: boolean;
    elevationLoading: boolean;
    savingGis: boolean;
    draftVertices: SovereignGeoVertex[];
    draftBlastRadiusM: 300 | 500;
    setDraftBlastRadiusM: (r: 300 | 500) => void;
    draftCollisionsCount: number;
    selectedFeatureCollisionsCount: number;
    draftWaypointCategory: SiteWaypointCategory;
    setDraftWaypointCategory: (cat: SiteWaypointCategory) => void;
    elevationSamples: GeoElevationSample[];
    showProfileChart: boolean;
    setShowProfileChart: React.Dispatch<React.SetStateAction<boolean>>;
    effectiveCanEditOperationalGis: boolean;
    canSaveDraft: boolean;
    showSaveDraftForm: boolean;
    setShowSaveDraftForm: React.Dispatch<React.SetStateAction<boolean>>;
    draftName: string;
    setDraftName: (val: string) => void;
    onUndoVertex: () => void;
    onCopyHudMetrics: () => void;
    onSubmitSaveDraft: () => Promise<void>;
    onRequestDeleteSelectedGis: () => void;
    onClearToolAndSelection: () => void;
}

export const LocationGisHudBar: React.FC<LocationGisHudBarProps> = ({
    activeTool,
    selectedGisFeature,
    hudHasAlert,
    hudSummaryText,
    routeLoading,
    elevationLoading,
    savingGis,
    draftVertices,
    draftBlastRadiusM,
    setDraftBlastRadiusM,
    draftCollisionsCount,
    selectedFeatureCollisionsCount,
    draftWaypointCategory,
    setDraftWaypointCategory,
    elevationSamples,
    showProfileChart,
    setShowProfileChart,
    effectiveCanEditOperationalGis,
    canSaveDraft,
    showSaveDraftForm,
    setShowSaveDraftForm,
    draftName,
    setDraftName,
    onUndoVertex,
    onCopyHudMetrics,
    onSubmitSaveDraft,
    onRequestDeleteSelectedGis,
    onClearToolAndSelection,
}) => {
    const { t } = useTranslation();
    if (activeTool === 'NONE' && !selectedGisFeature) return null;

    const renderElevationProfileSvg = () => {
        if (!showProfileChart || elevationSamples.length < 2) return null;
        const elevMetrics = computeElevationAndSlopeMetrics(elevationSamples);
        const minAlt = elevMetrics.minAltM ?? 0;
        const maxAlt = elevMetrics.maxAltM ?? minAlt + 1;
        const spanAlt = Math.max(1, maxAlt - minAlt);
        const maxDist = Math.max(1, elevationSamples[elevationSamples.length - 1].distM);
        const w = 600;
        const h = 44;
        const padY = 4;

        return (
            <div className="px-fib-13 py-1 border-t border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] flex items-center gap-fib-13">
                <div className="flex flex-col text-data-dense font-mono tabular-nums text-[#475569] dark:text-[#8A93A6] shrink-0 leading-tight">
                    <span>{Math.round(maxAlt)} m</span>
                    <span>{Math.round(minAlt)} m</span>
                </div>
                <svg
                    viewBox={`0 0 ${w} ${h}`}
                    preserveAspectRatio="none"
                    className="w-full h-[56px] select-none pointer-events-none"
                    aria-hidden="true"
                >
                    {elevationSamples.slice(1).map((curr, idx) => {
                        const prev = elevationSamples[idx];
                        const seg = elevMetrics.segmentGrades[idx];
                        const isAlert = Boolean(seg?.rampAlert || seg?.slopeAlert);
                        const x1 = (prev.distM / maxDist) * w;
                        const x2 = (curr.distM / maxDist) * w;
                        const y1 = padY + (1 - (prev.elevationM - minAlt) / spanAlt) * (h - padY * 2);
                        const y2 = padY + (1 - (curr.elevationM - minAlt) / spanAlt) * (h - padY * 2);
                        return (
                            <line
                                key={`${idx}-${curr.distM}`}
                                x1={x1}
                                y1={y1}
                                x2={x2}
                                y2={y2}
                                stroke={isAlert ? '#C68346' : '#00AEEF'}
                                strokeWidth={isAlert ? 3 : 2}
                            />
                        );
                    })}
                </svg>
            </div>
        );
    };

    return (
        <div
            className={`border-t border-[#E2E8F0] dark:border-[#12151C] border-l-[3px] ${
                hudHasAlert ? 'border-l-[#C68346]' : 'border-l-[#00AEEF]'
            } bg-[#FFFFFF] dark:bg-[#000000] rounded-none shadow-none`}
        >
            {(routeLoading || elevationLoading || savingGis) && (
                <M3LinearProgress
                    indeterminate
                    ariaLabel={t('b2b_location.loading_intelligence', 'ACTUALIZANDO')}
                />
            )}
            <div className="min-h-[48px] px-fib-13 flex items-center justify-between gap-fib-8 flex-wrap">
                <div className="flex items-center gap-fib-13 flex-wrap min-w-0 font-mono tabular-nums text-body-main font-bold text-[#0F172A] dark:text-[#F3F4F6]">
                    {hudHasAlert && (
                        <span className="material-symbols-outlined text-[20px] text-[#C68346] shrink-0">
                            warning
                        </span>
                    )}
                    {selectedGisFeature && (
                        <span className="text-data-dense uppercase text-[#475569] dark:text-[#8A93A6] truncate max-w-[180px]">
                            {selectedGisFeature.name}
                        </span>
                    )}
                    <span className="select-text">{hudSummaryText}</span>

                    {activeTool === 'BLAST_RADIUS' && (
                        <div className="inline-flex items-center border border-[#E2E8F0] dark:border-[#12151C] divide-x divide-[#E2E8F0] dark:divide-[#12151C]">
                            {([300, 500] as const).map((r) => (
                                <button
                                    key={r}
                                    type="button"
                                    onClick={() => setDraftBlastRadiusM(r)}
                                    className={`min-w-[48px] min-h-[48px] px-fib-13 font-mono text-data-dense font-bold cursor-pointer rounded-none shadow-none border-0 ${
                                        draftBlastRadiusM === r
                                            ? 'bg-[#0F172A] dark:bg-[#F3F4F6] text-[#FFFFFF] dark:text-[#000000]'
                                            : 'bg-transparent text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                                    }`}
                                >
                                    {r} m
                                </button>
                            ))}
                        </div>
                    )}

                    {((activeTool === 'BLAST_RADIUS' && draftCollisionsCount > 0) ||
                        selectedFeatureCollisionsCount > 0) && (
                        <span className="text-data-dense uppercase text-[#C68346]">
                            {t('b2b_location.tool_blast_collision_alert', 'COLISIÓN DS 132')}
                        </span>
                    )}

                    {activeTool === 'WAYPOINT' && (
                        <select
                            value={draftWaypointCategory}
                            onChange={(e) =>
                                setDraftWaypointCategory(e.target.value as SiteWaypointCategory)
                            }
                            autoComplete="off"
                            aria-label={t('b2b_location.tool_waypoint_aria', 'Categoría')}
                            className="min-h-[48px] px-fib-8 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] font-mono text-data-dense font-bold uppercase text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none"
                        >
                            {WAYPOINT_CATEGORIES.map((cat) => (
                                <option key={cat} value={cat}>
                                    {t(`b2b_location.wp_cat_${cat}`, cat)}
                                </option>
                            ))}
                        </select>
                    )}

                    {selectedGisFeature?.kind === 'WAYPOINT' && selectedGisFeature.category && (
                        <span className="text-data-dense uppercase text-[#475569] dark:text-[#8A93A6]">
                            {t(
                                `b2b_location.wp_cat_${selectedGisFeature.category}`,
                                selectedGisFeature.category
                            )}
                        </span>
                    )}
                </div>

                <div className="flex items-center shrink-0">
                    {activeTool !== 'NONE' && draftVertices.length > 0 && (
                        <button
                            type="button"
                            onClick={onUndoVertex}
                            title={t('b2b_location.tool_undo_aria', 'Deshacer')}
                            aria-label={t('b2b_location.tool_undo_aria', 'Deshacer')}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">undo</span>
                        </button>
                    )}

                    <button
                        type="button"
                        onClick={onCopyHudMetrics}
                        title={t('b2b_location.tool_copy_aria', 'Copiar métricas')}
                        aria-label={t('b2b_location.tool_copy_aria', 'Copiar métricas')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">content_copy</span>
                    </button>

                    {elevationSamples.length >= 2 && (
                        <button
                            type="button"
                            onClick={() => setShowProfileChart((v) => !v)}
                            title={t(
                                'b2b_location.tool_profile_toggle_aria',
                                'Ver perfil altimétrico'
                            )}
                            aria-label={t(
                                'b2b_location.tool_profile_toggle_aria',
                                'Ver perfil altimétrico'
                            )}
                            aria-pressed={showProfileChart}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px]">height</span>
                        </button>
                    )}

                    {effectiveCanEditOperationalGis && canSaveDraft && (
                        <button
                            type="button"
                            onClick={() => setShowSaveDraftForm((v) => !v)}
                            disabled={savingGis}
                            title={t('b2b_location.tool_save_aria', 'Guardar capa')}
                            aria-label={t('b2b_location.tool_save_aria', 'Guardar capa')}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px] text-[#0F172A] dark:text-[#F3F4F6]">
                                save
                            </span>
                        </button>
                    )}

                    {effectiveCanEditOperationalGis && selectedGisFeature && (
                        <button
                            type="button"
                            onClick={onRequestDeleteSelectedGis}
                            disabled={savingGis}
                            title={t('b2b_location.tool_delete_aria', 'Eliminar capa')}
                            aria-label={t('b2b_location.tool_delete_aria', 'Eliminar capa')}
                            className={FLAT_ICON_BTN_CLASS}
                        >
                            <span className="material-symbols-outlined text-[22px] text-[#C68346]">
                                delete
                            </span>
                        </button>
                    )}

                    <button
                        type="button"
                        onClick={onClearToolAndSelection}
                        title={t('b2b_location.tool_clear_aria', 'Cerrar')}
                        aria-label={t('b2b_location.tool_clear_aria', 'Cerrar')}
                        className={FLAT_ICON_BTN_CLASS}
                    >
                        <span className="material-symbols-outlined text-[22px]">close</span>
                    </button>
                </div>
            </div>

            {showSaveDraftForm && canSaveDraft && (
                <form
                    onSubmit={(e) => {
                        e.preventDefault();
                        void onSubmitSaveDraft();
                    }}
                    autoComplete="off"
                    spellCheck={false}
                    className="px-fib-13 py-fib-8 border-t border-[#E2E8F0] dark:border-[#12151C] flex items-center gap-fib-8"
                >
                    <input
                        type="text"
                        value={draftName}
                        onChange={(e) => setDraftName(e.target.value)}
                        placeholder={t(
                            'b2b_location.tool_feature_name_placeholder',
                            'Nombre de capa'
                        )}
                        autoComplete="off"
                        spellCheck={false}
                        className="flex-1 min-w-0 min-h-[48px] px-fib-13 bg-[#FFFFFF] dark:bg-[#000000] border border-[#E2E8F0] dark:border-[#12151C] font-mono text-body-main text-[#0F172A] dark:text-[#F3F4F6] rounded-none shadow-none outline-none focus:border-[#00AEEF] select-text"
                    />
                    <button
                        type="submit"
                        disabled={savingGis || !draftName.trim()}
                        aria-label={t('b2b_location.tool_save_aria', 'Guardar capa')}
                        className="min-w-[48px] min-h-[48px] px-fib-13 bg-[#0F172A] dark:bg-[#F3F4F6] text-[#FFFFFF] dark:text-[#000000] border-0 font-mono text-data-dense font-bold uppercase cursor-pointer rounded-none shadow-none disabled:opacity-40 inline-flex items-center justify-center"
                    >
                        <span className="material-symbols-outlined text-[20px]">save</span>
                    </button>
                </form>
            )}

            {renderElevationProfileSvg()}
        </div>
    );
};
