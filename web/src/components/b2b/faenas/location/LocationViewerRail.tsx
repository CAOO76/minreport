import React from 'react';
import { useTranslation } from 'react-i18next';
import type { SovereignGeoTool } from '../../../geo/SovereignGeoMap';
import type { MapBasemapOption, RailSubmenu } from './locationHelpers';

export interface LocationViewerRailProps {
    activeTool: SovereignGeoTool;
    openRailMenu: RailSubmenu;
    setOpenRailMenu: React.Dispatch<React.SetStateAction<RailSubmenu>>;
    effectiveCanEditOperationalGis: boolean;
    basemapId: MapBasemapOption;
    setBasemapId: React.Dispatch<React.SetStateAction<MapBasemapOption>>;
    showUtmGrid: boolean;
    setShowUtmGrid: React.Dispatch<React.SetStateAction<boolean>>;
    isFullscreen: boolean;
    onActivateTool: (tool: SovereignGeoTool) => void;
    onToggleFullscreen: () => void;
}

export const LocationViewerRail: React.FC<LocationViewerRailProps> = ({
    activeTool,
    openRailMenu,
    setOpenRailMenu,
    effectiveCanEditOperationalGis,
    basemapId,
    setBasemapId,
    showUtmGrid,
    setShowUtmGrid,
    isFullscreen,
    onActivateTool,
    onToggleFullscreen,
}) => {
    const { t } = useTranslation();

    return (
        <div
            role="toolbar"
            aria-orientation="vertical"
            aria-label={t('b2b_location.layers_aria', 'Herramientas y capas')}
            className="absolute top-2 left-2 z-20 w-12 bg-[#FFFFFF]/85 dark:bg-[#000000]/85 rounded-none shadow-none border-0 flex flex-col"
        >
            <button
                type="button"
                onClick={() => onActivateTool('MEASURE')}
                title={t('b2b_location.tool_measure_aria', 'Medir distancia y pendiente')}
                aria-label={t('b2b_location.tool_measure_aria', 'Medir distancia y pendiente')}
                aria-pressed={activeTool === 'MEASURE'}
                className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                    activeTool === 'MEASURE'
                        ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                        : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                }`}
            >
                <span className="material-symbols-outlined text-[22px]">straighten</span>
            </button>

            <button
                type="button"
                onClick={() => onActivateTool('AREA')}
                title={t('b2b_location.tool_area_aria', 'Medir área y perímetro')}
                aria-label={t('b2b_location.tool_area_aria', 'Medir área y perímetro')}
                aria-pressed={activeTool === 'AREA'}
                className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                    activeTool === 'AREA'
                        ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                        : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                }`}
            >
                <span className="material-symbols-outlined text-[22px]">square_foot</span>
            </button>

            <button
                type="button"
                onClick={() => onActivateTool('BLAST_RADIUS')}
                title={t('b2b_location.tool_blast_radius_aria', 'Radio de seguridad DS 132')}
                aria-label={t('b2b_location.tool_blast_radius_aria', 'Radio de seguridad DS 132')}
                aria-pressed={activeTool === 'BLAST_RADIUS'}
                className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                    activeTool === 'BLAST_RADIUS'
                        ? 'border-l-[3px] border-l-[#C68346] text-[#C68346]'
                        : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                }`}
            >
                <span className="material-symbols-outlined text-[22px]">radio_button_checked</span>
            </button>

            <div className="relative">
                <button
                    type="button"
                    onClick={() => setOpenRailMenu((m) => (m === 'ROUTE' ? 'NONE' : 'ROUTE'))}
                    title={t('b2b_location.tool_route_menu_aria', 'Trazar ruta o huella')}
                    aria-label={t('b2b_location.tool_route_menu_aria', 'Trazar ruta o huella')}
                    aria-expanded={openRailMenu === 'ROUTE'}
                    className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                        activeTool === 'FREE_TRACK' || activeTool === 'ROAD_ROUTE'
                            ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                            : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                    }`}
                >
                    <span className="material-symbols-outlined text-[22px]">alt_route</span>
                </button>
                {openRailMenu === 'ROUTE' && (
                    <div className="absolute left-12 top-0 flex flex-row bg-[#FFFFFF]/90 dark:bg-[#000000]/90 border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                        <button
                            type="button"
                            onClick={() => onActivateTool('FREE_TRACK')}
                            title={t('b2b_location.tool_free_track_aria', 'Huella libre')}
                            aria-label={t('b2b_location.tool_free_track_aria', 'Huella libre')}
                            className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                activeTool === 'FREE_TRACK'
                                    ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                    : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            }`}
                        >
                            <span className="material-symbols-outlined text-[22px]">polyline</span>
                        </button>
                        <button
                            type="button"
                            onClick={() => onActivateTool('ROAD_ROUTE')}
                            title={t('b2b_location.tool_road_route_aria', 'Ruta vial real')}
                            aria-label={t('b2b_location.tool_road_route_aria', 'Ruta vial real')}
                            className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                activeTool === 'ROAD_ROUTE'
                                    ? 'text-[#0F172A] dark:text-[#F3F4F6]'
                                    : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                            }`}
                        >
                            <span className="material-symbols-outlined text-[22px]">route</span>
                        </button>
                    </div>
                )}
            </div>

            {effectiveCanEditOperationalGis && (
                <button
                    type="button"
                    onClick={() => onActivateTool('WAYPOINT')}
                    title={t('b2b_location.tool_waypoint_aria', 'Marcar punto operacional')}
                    aria-label={t('b2b_location.tool_waypoint_aria', 'Marcar punto operacional')}
                    aria-pressed={activeTool === 'WAYPOINT'}
                    className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                        activeTool === 'WAYPOINT'
                            ? 'border-l-[3px] border-l-[#0F172A] dark:border-l-[#F3F4F6] text-[#0F172A] dark:text-[#F3F4F6]'
                            : 'text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6]'
                    }`}
                >
                    <span className="material-symbols-outlined text-[22px]">add_location_alt</span>
                </button>
            )}

            <div className="h-px w-full bg-[#E2E8F0] dark:bg-[#12151C]" />

            <div className="relative">
                <button
                    type="button"
                    onClick={() => setOpenRailMenu((m) => (m === 'LAYERS' ? 'NONE' : 'LAYERS'))}
                    title={t('b2b_location.layers_aria', 'Capas del mapa')}
                    aria-label={t('b2b_location.layers_aria', 'Capas del mapa')}
                    aria-expanded={openRailMenu === 'LAYERS'}
                    className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none transition-colors ${
                        openRailMenu === 'LAYERS' || showUtmGrid
                            ? 'border-l-[3px] border-l-[#00AEEF] text-[#00AEEF]'
                            : 'text-[#0F172A] dark:text-[#F3F4F6] hover:text-[#00AEEF]'
                    }`}
                >
                    <span className="material-symbols-outlined text-[22px]">layers</span>
                </button>
                {openRailMenu === 'LAYERS' && (
                    <div className="absolute left-12 top-0 flex flex-row bg-[#FFFFFF]/90 dark:bg-[#000000]/90 border border-[#E2E8F0] dark:border-[#12151C] rounded-none shadow-none">
                        <button
                            type="button"
                            onClick={() =>
                                setBasemapId((b) =>
                                    b === 'google-hybrid' ? 'google-satellite' : 'google-hybrid'
                                )
                            }
                            title={
                                basemapId === 'google-hybrid'
                                    ? t('b2b_location.basemap_satellite_aria', 'Satélite puro')
                                    : t('b2b_location.basemap_hybrid_aria', 'Satélite híbrido')
                            }
                            aria-label={
                                basemapId === 'google-hybrid'
                                    ? t('b2b_location.basemap_satellite_aria', 'Satélite puro')
                                    : t('b2b_location.basemap_hybrid_aria', 'Satélite híbrido')
                            }
                            className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                basemapId === 'google-hybrid'
                                    ? 'text-[#00AEEF]'
                                    : 'text-[#0F172A] dark:text-[#F3F4F6]'
                            }`}
                        >
                            <span className="material-symbols-outlined text-[22px]">
                                satellite_alt
                            </span>
                        </button>
                        <button
                            type="button"
                            onClick={() => setShowUtmGrid((g) => !g)}
                            title={t('b2b_location.utm_grid_toggle_aria', 'Alternar grilla UTM')}
                            aria-label={t(
                                'b2b_location.utm_grid_toggle_aria',
                                'Alternar grilla UTM'
                            )}
                            aria-pressed={showUtmGrid}
                            className={`min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none ${
                                showUtmGrid
                                    ? 'text-[#00AEEF]'
                                    : 'text-[#0F172A] dark:text-[#F3F4F6]'
                            }`}
                        >
                            {showUtmGrid ? (
                                <span className="material-symbols-outlined text-[22px]">
                                    grid_off
                                </span>
                            ) : (
                                <span className="material-symbols-outlined text-[22px]">
                                    grid_on
                                </span>
                            )}
                        </button>
                    </div>
                )}
            </div>

            <button
                type="button"
                onClick={onToggleFullscreen}
                title={
                    isFullscreen
                        ? t('b2b_location.fullscreen_exit_aria', 'Salir de pantalla completa')
                        : t('b2b_location.fullscreen_enter_aria', 'Pantalla completa')
                }
                aria-label={
                    isFullscreen
                        ? t('b2b_location.fullscreen_exit_aria', 'Salir de pantalla completa')
                        : t('b2b_location.fullscreen_enter_aria', 'Pantalla completa')
                }
                className="min-w-[48px] min-h-[48px] bg-transparent border-0 outline-none inline-flex items-center justify-center cursor-pointer rounded-none shadow-none text-[#475569] dark:text-[#8A93A6] hover:text-[#0F172A] dark:hover:text-[#F3F4F6] transition-colors"
            >
                {isFullscreen ? (
                    <span className="material-symbols-outlined text-[22px]">close_fullscreen</span>
                ) : (
                    <span className="material-symbols-outlined text-[22px]">open_in_full</span>
                )}
            </button>
        </div>
    );
};
