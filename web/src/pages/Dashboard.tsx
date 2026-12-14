import { Navigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useMinReportSession, resolveSessionHomePath } from '../context/MinReportSessionContext';
import { OperationalDashboard } from './OperationalDashboard';
import { useMemo } from 'react';

// Componente Principal: Dispatcher
export const Dashboard = () => {
    const { currentAccount, profile, user } = useAuth();
    const { session } = useMinReportSession();

    // Calcular el rol actual
    const currentRole = useMemo(() => {
        if (!currentAccount) return null;
        const membership = profile?.memberships?.find((m) => m.accountId === currentAccount.id);
        if (membership?.role) return membership.role;
        if (user && currentAccount.ownerId === user.uid) return 'OWNER';
        return null;
    }, [currentAccount, profile, user]);

    if (!currentAccount || !currentRole) {
        return null;
    }

    // Tier 4 CLIENTES B2B despacha directo a su interfaz soberana (/b2b/faenas u /operacion/faenas)
    if (session && session.accountTier === 4 && !session.isEduSandbox) {
        if (currentRole === 'SUBSCRIPTION_ADMIN' || currentRole === 'BILLING_ONLY') {
            return <Navigate to="/b2b/empresa" replace />;
        }
        return <Navigate to={resolveSessionHomePath(session)} replace />;
    }

    // Legacy billing-only roles redirigen a ficha de empresa
    const isB2BAdmin = currentRole === 'SUBSCRIPTION_ADMIN' || currentRole === 'BILLING_ONLY';
    if (isB2BAdmin) return <Navigate to="/b2b/empresa" replace />;

    // Entorno 5º EDU (PROFESSOR, STUDENT)
    return <OperationalDashboard />;
};
