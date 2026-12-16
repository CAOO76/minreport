import React, { Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import { M3LinearProgress } from '../common/M3LinearProgress';
import type { SitePhotorealistic3DStageProps } from './SitePhotorealistic3DStage';

const LazySitePhotorealistic3DStage = React.lazy(
    () => import('./SitePhotorealistic3DStage')
);

export const SitePhotorealistic3DStageLazy: React.FC<SitePhotorealistic3DStageProps> = (
    props
) => {
    const { t } = useTranslation();
    const fallbackHeight = props.heightPx ?? 440;

    return (
        <Suspense
            fallback={
                <div
                    style={{ height: `${fallbackHeight}px` }}
                    className="w-full flex flex-col justify-start border border-[#E2E8F0] dark:border-[#12151C] bg-[#F8FAFC] dark:bg-[#07090D] rounded-none shadow-none"
                >
                    <M3LinearProgress
                        indeterminate
                        ariaLabel={t(
                            'b2b_location.loading_3d_aria',
                            'Cargando escena 3D territorial'
                        )}
                    />
                </div>
            }
        >
            <LazySitePhotorealistic3DStage {...props} />
        </Suspense>
    );
};

export default SitePhotorealistic3DStageLazy;
