import React, { createContext, useState, useContext, useEffect } from 'react';
import { supabase } from '@/lib/supabaseClient';
import { invoke } from "@tauri-apps/api/core";
import { getOfflineCredential } from "@/lib/offlineAuth";

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [isLoadingAuth, setIsLoadingAuth] = useState(true);
  const [authChecked, setAuthChecked] = useState(false);

  const loadProfile = async (authUser) => {
    if (!authUser) {
      setUser(null);
      setIsAuthenticated(false);
      return;
    }

    // A temporary profile-query/network failure must not leave the whole app
    // stuck on a blank page during a direct dashboard refresh.
    let role = authUser.user_metadata?.role || "customer";
    try {
      const { data: profile, error } = await supabase
        .from("profiles")
        .select("role")
        .eq("id", authUser.id)
        .maybeSingle();

      if (!error && profile?.role) role = profile.role;
      else if (error) console.error("[NEXUS AUTH] Profile lookup failed:", error);
    } catch (error) {
      console.error("[NEXUS AUTH] Profile lookup failed:", error);
    }

    setUser({ ...authUser, role });
    setIsAuthenticated(true);
  };

  useEffect(() => {
    let active = true;

    const finishInitialCheck = () => {
      if (!active) return;
      setIsLoadingAuth(false);
      setAuthChecked(true);
    };

    // Subscribe before reading the persisted session so auth changes during
    // startup are not missed. Both paths are guarded and always release the
    // protected-route loading state.
    const { data: listener } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!active) return;
      Promise.resolve(loadProfile(session?.user || null))
        .catch((error) => console.error("[NEXUS AUTH] Session restore failed:", error))
        .finally(finishInitialCheck);
    });

    supabase.auth.getSession()
      .then(async ({ data: { session }, error }) => {
        if (error) throw error;
        if (active) await loadProfile(session?.user || null);
      })
      .catch((error) => {
        console.error("[NEXUS AUTH] Could not restore session:", error);
        if (active) {
          setUser(null);
          setIsAuthenticated(false);
        }
      })
      .finally(finishInitialCheck);

    return () => {
      active = false;
      listener.subscription.unsubscribe();
    };
  }, []);

  const signUp = async (email, password) => {
    const { data, error } = await supabase.auth.signUp({ email, password });
    if (error) throw error;
    return data;
  };

  const signInOffline = async (email, password) => {
    const signed = await getOfflineCredential(email);

    if (!signed) {
      throw new Error("No offline account found for this email.");
    }

    const identity = await invoke("verify_offline_login", {
      signed,
      password,
    });

    const offlineUser = {
      id: identity.user_id,
      email: identity.email,
      role: identity.role,
      offline: true,
    };

    setUser(offlineUser);
    setIsAuthenticated(true);

    return offlineUser;
  };
  const switchToOffline = async (password) => {
    if (!user?.email) {
      throw new Error("No active account is available.");
    }

    const signed = await getOfflineCredential(user.email);

    if (!signed) {
      throw new Error("No offline account found for this email.");
    }

    const identity = await invoke("verify_offline_login", {
      signed,
      password,
    });

    const { data: { session }, error } = await supabase.auth.getSession();

    if (error) throw error;

    if (session && session.user.id !== identity.user_id) {
      throw new Error("The saved cloud session belongs to a different account. Sign in online with the matching account first.");
    }

    const offlineUser = {
      id: identity.user_id,
      email: identity.email,
      role: identity.role,
      offline: true,
    };

    setUser(offlineUser);
    setIsAuthenticated(true);

    return offlineUser;
  };

  const switchToOnline = async () => {
    const { data: { session }, error } = await supabase.auth.getSession();

    if (error) throw error;

    if (!session) {
      throw new Error("No active cloud session. Please sign in online again.");
    }

    if (user?.id && user.id !== session.user.id) {
      throw new Error("The cloud session belongs to a different account.");
    }

    await loadProfile(session.user);

    return session.user;
  };

  const signIn = async (email, password) => {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return data;
  };

  const signInWithGoogle = async () => {
    const { data, error } = await supabase.auth.signInWithOAuth({ provider: 'google' });
    if (error) throw error;
    return data;
  };

  const logout = async () => {
    setUser(null);
    setIsAuthenticated(false);
    await supabase.auth.signOut();
  };

  return (
    <AuthContext.Provider value={{
      user,
      isAuthenticated,
      isLoadingAuth,
      authChecked,
      signUp,
      signIn,
      signInOffline,
      switchToOffline,
      switchToOnline,
      signInWithGoogle,
      logout,
    }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
