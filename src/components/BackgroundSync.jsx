import { useEffect } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { useAuth } from "@/lib/AuthContext";
import { supabase } from "@/lib/supabaseClient";
import { pushToCloud, pullFromCloud } from "@/lib/localSync";

export default function BackgroundSync() {
  const { isAuthenticated, user } = useAuth();

  useEffect(() => {
    if (!isTauri() || !isAuthenticated || user?.offline) return;

    let active = true;
    let syncing = false;

    async function syncNow() {
      if (!active || syncing || !navigator.onLine) return;

      syncing = true;

      try {
        const { data, error } = await supabase.auth.getSession();

        if (!active || error || !data.session) return;

        await pushToCloud();
        if (!active) return;

        await pullFromCloud();
        console.info("[NEXUS SYNC] Background sync completed.");
      } catch (error) {
        console.error("[NEXUS SYNC] Background sync failed:", error);
      } finally {
        syncing = false;
      }
    }

    const handleOnline = () => syncNow();

    syncNow();
    const interval = window.setInterval(syncNow, 60000);
    window.addEventListener("online", handleOnline);

    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener("online", handleOnline);
    };
  }, [isAuthenticated, user?.offline]);

  return null;
}
