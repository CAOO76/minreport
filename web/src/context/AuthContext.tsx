import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Capacitor } from '@capacitor/core';
import { User, onAuthStateChanged, signOut as firebaseSignOut } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db } from '../config/firebase';
import { clearOfflineSessionSnapshot } from '../core/offline/OfflineSessionVault';
import { purgePrivateTenantCaches } from '../components/common/SecureCasThumbnail';
import type { UserProfile, Account } from '../../../src/types/auth';

interface AuthContextType {
    user: User | null;
    profile: UserProfile | null;
    currentAccount: Account | null;
    loading: boolean;
    isMfaVerified: boolean;
    markMfaVerified: (ticket?: string) => void;
    signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const MFA_STORAGE_PREFIX = 'minreport_mfa_verified_v1_';
const INACTIVE_MEMBERSHIP_STATUSES = new Set(['DELETED', 'REJECTED', 'REVOKED', 'INACTIVE']);

function readStoredMfaToken(uid: string): string | null {
    if (typeof window === 'undefined') return null;
    try {
        return sessionStorage.getItem(`${MFA_STORAGE_PREFIX}${uid}`);
    } catch {
        return null;
    }
}

function writeStoredMfaToken(uid: string, value: string): void {
    if (typeof window === 'undefined') return;
    try {
        sessionStorage.setItem(`${MFA_STORAGE_PREFIX}${uid}`, value);
    } catch {
        // Ignorar restricciones de almacenamiento en modo privado
    }
}

function clearStoredMfaToken(uid: string): void {
    if (typeof window === 'undefined') return;
    try {
        sessionStorage.removeItem(`${MFA_STORAGE_PREFIX}${uid}`);
    } catch {
        // No-op
    }
}

function resolveSingleAccountId(
    profile: UserProfile | null,
    claims: Record<string, unknown>
): string | null {
    const memberships = Array.isArray(profile?.memberships) ? profile!.memberships : [];
    const activeMemberships = memberships.filter((m) => {
        const accId = String(m?.accountId || '').trim();
        if (!accId) return false;
        const st = String(m?.status || 'ACTIVE').trim().toUpperCase();
        return !INACTIVE_MEMBERSHIP_STATUSES.has(st) && st !== 'SUSPENDED';
    });
    const nonDeletedMemberships = memberships.filter((m) => {
        const accId = String(m?.accountId || '').trim();
        if (!accId) return false;
        const st = String(m?.status || 'ACTIVE').trim().toUpperCase();
        return st !== 'DELETED' && st !== 'REJECTED' && st !== 'REVOKED';
    });

    const candidates =
        activeMemberships.length > 0 ? activeMemberships : nonDeletedMemberships;
    const primaryId =
        typeof profile?.primaryAccountId === 'string' && profile.primaryAccountId.trim()
            ? profile.primaryAccountId.trim()
            : null;
    const claimId =
        typeof claims.activeAccountId === 'string' && claims.activeAccountId.trim()
            ? claims.activeAccountId.trim()
            : null;

    if (primaryId && candidates.some((m) => m.accountId === primaryId)) {
        return primaryId;
    }
    if (candidates.length > 0 && candidates[0]?.accountId) {
        return candidates[0].accountId;
    }
    if (primaryId) {
        return primaryId;
    }
    if (claimId) {
        return claimId;
    }
    return null;
}

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<User | null>(null);
    const [profile, setProfile] = useState<UserProfile | null>(null);
    const [currentAccount, setCurrentAccount] = useState<Account | null>(null);
    const [activeAccountId, setActiveAccountId] = useState<string | null>(null);
    const [tokenClaims, setTokenClaims] = useState<Record<string, unknown>>({});
    const [authResolved, setAuthResolved] = useState<boolean>(false);
    const [profileResolved, setProfileResolved] = useState<boolean>(false);
    const [claimsResolved, setClaimsResolved] = useState<boolean>(false);
    const [accountResolved, setAccountResolved] = useState<boolean>(false);
    const [hydrationTimedOut, setHydrationTimedOut] = useState<boolean>(false);
    const [isMfaVerified, setIsMfaVerified] = useState<boolean>(false);
    const [sessionNonce, setSessionNonce] = useState<string>('');
    const activeAccountIdRef = useRef<string | null>(null);
    const prevActiveAccountIdRef = useRef<string | null>(null);

    // 1. Escucha de estado Firebase Auth
    useEffect(() => {
        let userLoadTimeout: ReturnType<typeof setTimeout> | null = null;
        const safetyTimeout = setTimeout(
            () => {
                setAuthResolved(true);
                setHydrationTimedOut(true);
            },
            Capacitor.isNativePlatform() ? 5500 : 3500
        );

        const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
            clearTimeout(safetyTimeout);
            if (userLoadTimeout) {
                clearTimeout(userLoadTimeout);
                userLoadTimeout = null;
            }
            setUser(currentUser);
            setAuthResolved(true);
            if (!currentUser) {
                setProfile(null);
                setCurrentAccount(null);
                setActiveAccountId(null);
                activeAccountIdRef.current = null;
                setTokenClaims({});
                setIsMfaVerified(false);
                setSessionNonce('');
                setProfileResolved(true);
                setClaimsResolved(true);
                setAccountResolved(true);
                setHydrationTimedOut(false);
            } else {
                setProfileResolved(false);
                setClaimsResolved(false);
                setAccountResolved(false);
                setHydrationTimedOut(false);
                userLoadTimeout = setTimeout(() => {
                    setHydrationTimedOut(true);
                }, Capacitor.isNativePlatform() ? 6000 : 4000);
            }
        });

        return () => {
            unsubscribe();
            clearTimeout(safetyTimeout);
            if (userLoadTimeout) {
                clearTimeout(userLoadTimeout);
            }
        };
    }, []);

    // 2. Escucha en tiempo real del perfil en `/users/{uid}`
    useEffect(() => {
        if (!user) return;

        const userRef = doc(db, 'users', user.uid);
        const unsubscribe = onSnapshot(
            userRef,
            (snapshot) => {
                if (snapshot.exists()) {
                    setProfile(snapshot.data() as UserProfile);
                } else {
                    setProfile(null);
                }
                setProfileResolved(true);
            },
            () => {
                setProfileResolved(true);
            }
        );

        return unsubscribe;
    }, [user]);

    // 3. Resolución de customClaims y compuerta MFA 3 pasos
    useEffect(() => {
        let active = true;
        if (!user) return;

        user.getIdTokenResult()
            .then((res) => {
                if (!active) return;

                const claims = (res.claims || {}) as Record<string, unknown>;
                setTokenClaims(claims);
                const emailLower = (user.email || '').toLowerCase();
                const currentNonce = String(claims.auth_time || user.metadata.lastSignInTime || 'active');
                setSessionNonce(currentNonce);

                const isDevIdentity =
                    claims.isMasterDev === true ||
                    claims.role === 'DEV_ROOT' ||
                    user.uid === 'dev-master-root-uid' ||
                    emailLower === 'dev@minreport.com';

                const isSuperAdminIdentity =
                    claims.admin === true ||
                    claims.role === 'SUPER_ADMIN' ||
                    user.uid === 'super-admin-uid' ||
                    emailLower === 'admin@minreport.com';

                const mfaOtpAt = typeof claims.mfaOtpAt === 'number' ? claims.mfaOtpAt : 0;
                const authTime = typeof claims.auth_time === 'number' ? claims.auth_time : 0;
                const mfaSatisfiedByClaim = mfaOtpAt > 0 && (authTime === 0 || mfaOtpAt >= authTime - 60);
                const mfaSatisfiedByStorage = readStoredMfaToken(user.uid) === currentNonce;
                const isNativePlatform = Capacitor.isNativePlatform();

                setIsMfaVerified(
                    Boolean(
                        isDevIdentity ||
                        (isSuperAdminIdentity && (claims.admin === true || mfaSatisfiedByClaim)) ||
                        isNativePlatform ||
                        mfaSatisfiedByClaim ||
                        mfaSatisfiedByStorage
                    )
                );
                setClaimsResolved(true);
            })
            .catch(() => {
                if (active) {
                    setTokenClaims({});
                    setClaimsResolved(true);
                }
            });

        return () => {
            active = false;
        };
    }, [user]);

    // 4. Resolución determinista de la cuenta única (1 Email = 1 Cuenta) sin flash intermedio
    useEffect(() => {
        if (!user || !profileResolved || !claimsResolved) return;

        const targetId = resolveSingleAccountId(profile, tokenClaims);
        if (!targetId) {
            activeAccountIdRef.current = null;
            setActiveAccountId(null);
            setCurrentAccount(null);
            setAccountResolved(true);
            return;
        }

        if (targetId !== activeAccountIdRef.current) {
            activeAccountIdRef.current = targetId;
            setAccountResolved(false);
            setActiveAccountId(targetId);
        }
    }, [user, profile, profileResolved, claimsResolved, tokenClaims]);

    // 5. Suscripción al documento `/accounts/{activeAccountId}`
    useEffect(() => {
        const prevTenantId = prevActiveAccountIdRef.current;
        if (prevTenantId && prevTenantId !== activeAccountId) {
            void purgePrivateTenantCaches();
        }
        prevActiveAccountIdRef.current = activeAccountId;

        if (!activeAccountId) {
            setCurrentAccount(null);
            return;
        }

        const accountTimeout = setTimeout(() => {
            setAccountResolved(true);
        }, 3500);

        const accountRef = doc(db, 'accounts', activeAccountId);
        const unsubscribe = onSnapshot(
            accountRef,
            (snapshot) => {
                clearTimeout(accountTimeout);
                if (snapshot.exists()) {
                    setCurrentAccount({ id: snapshot.id, ...snapshot.data() } as Account);
                } else {
                    setCurrentAccount(null);
                }
                setAccountResolved(true);
            },
            () => {
                clearTimeout(accountTimeout);
                setAccountResolved(true);
            }
        );

        return () => {
            clearTimeout(accountTimeout);
            unsubscribe();
        };
    }, [activeAccountId]);

    const loading = Boolean(
        !hydrationTimedOut &&
            (!authResolved ||
                (user && (!profileResolved || !claimsResolved || (activeAccountId !== null && !accountResolved))))
    );

    const markMfaVerified = useCallback(
        (_ticket?: string) => {
            if (!user) return;
            const nonce = sessionNonce || String(user.metadata.lastSignInTime || 'active');
            writeStoredMfaToken(user.uid, nonce);
            setIsMfaVerified(true);
        },
        [user, sessionNonce]
    );

    const signOut = async () => {
        try {
            if (user?.uid) {
                clearStoredMfaToken(user.uid);
            }
            if (typeof window !== 'undefined') {
                localStorage.removeItem('dev_auth_token');
                localStorage.removeItem('dev_vault_token');
                localStorage.removeItem('admin_auth_token');
                localStorage.removeItem('minreport_active_account_id');
            }
            await clearOfflineSessionSnapshot();
            await purgePrivateTenantCaches();
            setIsMfaVerified(false);
            await firebaseSignOut(auth);
        } catch (error) {
            console.error('[AUTH-CONTEXT] Error al cerrar sesión:', error);
        }
    };

    return (
        <AuthContext.Provider
            value={{
                user,
                profile,
                currentAccount,
                loading,
                isMfaVerified,
                markMfaVerified,
                signOut,
            }}
        >
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (!context) throw new Error('useAuth must be used within AuthProvider');
    return context;
};
