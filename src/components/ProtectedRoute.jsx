import { Outlet, Navigate } from "react-router-dom";
import { useAuth } from "@/lib/AuthContext";

const DefaultFallback = () => (
  <div className="flex min-h-screen items-center justify-center bg-[#08080a]" role="status" aria-label="Restoring session">
    <div className="h-8 w-8 animate-spin rounded-full border-4 border-white/20 border-t-white" />
  </div>
);

export default function ProtectedRoute({ fallback = <DefaultFallback />, unauthenticatedElement }) {
  const { isAuthenticated, isLoadingAuth, authChecked } = useAuth();

  if (isLoadingAuth || !authChecked) return fallback;
  if (!isAuthenticated) return unauthenticatedElement || <Navigate to="/login" replace />;

  return <Outlet />;
}
