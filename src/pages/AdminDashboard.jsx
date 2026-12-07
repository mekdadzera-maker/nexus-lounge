import SessionAlarmNotifier from "@/components/lounge/SessionAlarmNotifier";
import React, { useState } from "react";
import { Link } from "react-router-dom";
import { LayoutDashboard, CalendarRange, Clock, Tag, Bell, MessageSquare, Monitor, ArrowLeft, ShieldAlert } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { provisionCurrentAccountForOffline } from "@/lib/offlineAuth";
import { KeyRound } from "lucide-react";
import { useLang } from "@/lib/i18n";
import LanguageSwitcher from "@/components/LanguageSwitcher";
import OperatingHoursPanel from "@/components/admin/OperatingHoursPanel";
import PricingPanel from "@/components/admin/PricingPanel";
import AlarmPanel from "@/components/admin/AlarmPanel";
import SchedulerPanel from "@/components/admin/SchedulerPanel";
import SupportHub from "@/components/admin/SupportHub";
import BookingsPanel from "@/components/admin/BookingsPanel";
import StationsPanel from "@/components/admin/StationsPanel";

const STAFF_ROLES = ["Admin", "admin", "Staff", "staff"];

export default function AdminDashboard() {
  const { user, switchToOffline, switchToOnline } = useAuth();
  const { t } = useLang();
  const [tab, setTab] = useState("bookings");
  const [offlinePassword, setOfflinePassword] = useState("");
  const [offlineLoading, setOfflineLoading] = useState(false);
  const [offlineMessage, setOfflineMessage] = useState("");
  const allowed = user?.role && STAFF_ROLES.includes(user.role);
  const handleSwitchToOffline = async () => {
    setOfflineMessage("");
    setOfflineLoading(true);

    try {
      await switchToOffline(offlinePassword);
      setOfflineMessage("Switched to Offline Mode. Your cloud session is preserved.");
      setOfflinePassword("");
    } catch (error) {
      setOfflineMessage(error.message || "Could not switch to Offline Mode.");
    } finally {
      setOfflineLoading(false);
    }
  };

  const handleSwitchToOnline = async () => {
    setOfflineMessage("");
    setOfflineLoading(true);

    try {
      await switchToOnline();
      setOfflineMessage("Switched to Online Mode. Cloud sync is available.");
    } catch (error) {
      setOfflineMessage(error.message || "Could not switch to Online Mode.");
    } finally {
      setOfflineLoading(false);
    }
  };

  const handleEnableOffline = async (e) => {
  e.preventDefault();
  setOfflineMessage("");

  if (offlinePassword.length < 8) {
    setOfflineMessage("Password must be at least 8 characters.");
    return;
  }

  setOfflineLoading(true);

  try {
    await provisionCurrentAccountForOffline(offlinePassword);
    setOfflineMessage("Offline access enabled successfully!");
    setOfflinePassword("");
  } catch (error) {
    setOfflineMessage(error.message || "Could not enable offline access.");
  } finally {
    setOfflineLoading(false);
  }
};
  if (!allowed) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#08080a] px-6">
        <div className="text-center">
          <ShieldAlert className="mx-auto h-12 w-12 text-red-400" />
          <h1 className="mt-4 font-heading text-2xl font-bold text-white">{t("admin.denied")}</h1>
          <p className="mt-2 text-white/50">{t("admin.deniedSub")}</p>
          <Link to="/" className="mt-6 inline-flex items-center gap-2 rounded-xl bg-white px-5 py-2.5 text-sm font-semibold text-[#08080a]">
            <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t("admin.back")}
          </Link>
        </div>
      </div>
    );
  }
  const tabs = [
    { key: "bookings", label: t("admin.tab.bookings"), icon: CalendarRange },
    { key: "stations", label: t("admin.tab.stations"), icon: Monitor },
    { key: "scheduler", label: t("admin.tab.scheduler"), icon: CalendarRange },
    { key: "hours", label: t("admin.tab.hours"), icon: Clock },
    { key: "pricing", label: t("admin.tab.pricing"), icon: Tag },
    { key: "alarm", label: t("admin.tab.alarm"), icon: Bell },
    { key: "chat", label: t("admin.tab.chat"), icon: MessageSquare },
    { key: "offline", label: "Offline Access", icon: KeyRound },
  ];

  return (
    <div className="min-h-screen bg-[#08080a]">
      <div className="sticky top-0 z-30 border-b border-white/10 bg-[#08080a]/90 backdrop-blur">
        <div className="mx-auto flex max-w-7xl items-center justify-between px-6 py-4">
          <div className="flex items-center gap-2">
            <LayoutDashboard className="h-6 w-6 text-blue-400" />
            <h1 className="font-heading text-xl font-bold text-white">{t("admin.title")}</h1>
          </div>
          <div className="flex items-center gap-2">
            <LanguageSwitcher />
            <Link to="/" className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-3 py-2 text-sm text-white/70 hover:bg-white/10">
              <ArrowLeft className="h-4 w-4 rtl:rotate-180" /> {t("admin.back")}
            </Link>
          </div>
        </div>
        <div className="mx-auto max-w-7xl px-6">
          <div className="flex gap-1 overflow-x-auto pb-2">
            {tabs.map((tb) => (
              <button
                key={tb.key}
                onClick={() => setTab(tb.key)}
                className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-4 py-2 text-sm font-medium transition ${
                  tab === tb.key ? "bg-white text-[#08080a]" : "text-white/60 hover:bg-white/10"
                }`}
              >
                <tb.icon className="h-4 w-4" /> {tb.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="mx-auto max-w-7xl px-6 py-8">
        {tab === "bookings" && <BookingsPanel />}
        {tab === "stations" && <StationsPanel />}
        {tab === "scheduler" && <SchedulerPanel />}
        {tab === "hours" && <OperatingHoursPanel />}
        {tab === "pricing" && <PricingPanel />}
        {tab === "alarm" && <AlarmPanel />}
        {tab === "chat" && <SupportHub />}
        {tab === "offline" && (
  <div className="mx-auto max-w-xl rounded-2xl border border-white/10 bg-white/5 p-6">
    <div className="mb-5 flex items-center gap-3">
      <KeyRound className="h-7 w-7 text-blue-400" />
      <div>
        <h2 className="text-xl font-bold text-white">Offline Access</h2>
        <p className="text-sm text-white/50">
          Enable offline login for your Admin or Staff account.
        </p>
      </div>
    </div>

    <form onSubmit={handleEnableOffline} className="space-y-4">
      <div>
        <label className="mb-2 block text-sm text-white/70">
          Offline password
        </label>
        <input
          type="password"
          value={offlinePassword}
          onChange={(e) => setOfflinePassword(e.target.value)}
          placeholder="At least 8 characters"
          minLength={8}
          maxLength={128}
          required
          className="w-full rounded-xl border border-white/10 bg-black/30 px-4 py-3 text-white outline-none focus:border-blue-400"
        />
      </div>

      <button
        type="submit"
        disabled={offlineLoading}
        className="w-full rounded-xl bg-blue-500 px-5 py-3 font-semibold text-white hover:bg-blue-600 disabled:opacity-50"
      >
        {offlineLoading ? "Enabling..." : "Enable Offline Access"}
      </button>
    </form>

    <button
      type="button"
      onClick={handleSwitchToOffline}
      disabled={offlineLoading || offlinePassword.length < 8 || user?.offline}
      className="mt-3 w-full rounded-xl border border-blue-400/40 bg-blue-500/10 px-5 py-3 font-semibold text-blue-300 hover:bg-blue-500/20 disabled:opacity-50"
    >
      {user?.offline ? "Already in Offline Mode" : "Switch to Offline Mode"}
    </button>

    <button
      type="button"
      onClick={handleSwitchToOnline}
      disabled={offlineLoading || !user?.offline}
      className="mt-3 w-full rounded-xl border border-emerald-400/40 bg-emerald-500/10 px-5 py-3 font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
    >
      {user?.offline ? "Switch to Online Mode" : "Already in Online Mode"}
    </button>

    {offlineMessage && (
      <p className="mt-4 text-sm text-white/80" role="status">
        {offlineMessage}
      </p>
    )}
  </div>
)}
</div>
     <SessionAlarmNotifier />
    </div>
  );
}
