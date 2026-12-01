"use client";

import { FormEvent, useEffect, useState } from "react";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { useAuth } from "@/providers/AuthProvider";
import { accountHome } from "@/lib/account-home";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export default function ChangePasswordPage() {
  const { user, isLoading, changePassword, logout } = useAuth();
  const router = useRouter();
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (isLoading) return;
    if (!user) router.replace("/login");
    else if (!user.mustChangePassword) router.replace(accountHome(user.role));
  }, [isLoading, router, user]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    if (newPassword.length < 8) {
      setError("Choose a password with at least 8 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("The new passwords do not match.");
      return;
    }
    setSaving(true);
    try {
      await changePassword(currentPassword, newPassword);
      router.replace(accountHome(user!.role));
    } catch (requestError: any) {
      const responseError = requestError?.response?.data?.error;
      setError(typeof responseError === "string" ? responseError : "Password change failed. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 px-4 py-10 dark:bg-slate-950">
      <section className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-7 shadow-xl dark:border-slate-800 dark:bg-slate-900 sm:p-9">
        <div className="mb-7 flex flex-col items-center text-center">
          <Image src="/logo-bluewaste.png" alt="BlueWaste System" width={76} height={76} priority />
          <p className="mt-3 text-xs font-bold uppercase tracking-[0.2em] text-sky-700">BlueWaste System</p>
          <h1 className="mt-4 text-2xl font-black tracking-tight text-slate-900 dark:text-white">Choose your password</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600 dark:text-slate-300">Your administrator provided a temporary password. Set a private password to activate full account access.</p>
        </div>
        <form onSubmit={submit} className="space-y-5">
          <div className="space-y-2"><Label htmlFor="current-password">Temporary password</Label><Input id="current-password" type="password" autoComplete="current-password" required value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} /></div>
          <div className="space-y-2"><Label htmlFor="new-password">New password</Label><Input id="new-password" type="password" autoComplete="new-password" minLength={8} required value={newPassword} onChange={(e) => setNewPassword(e.target.value)} /><p className="text-xs text-slate-500">Use at least 8 characters.</p></div>
          <div className="space-y-2"><Label htmlFor="confirm-password">Confirm new password</Label><Input id="confirm-password" type="password" autoComplete="new-password" minLength={8} required value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} /></div>
          {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
          <Button type="submit" disabled={saving} className="h-11 w-full">{saving ? "Updating password…" : "Change password and continue"}</Button>
        </form>
        <button type="button" onClick={logout} className="mt-5 w-full text-center text-sm font-medium text-slate-500 hover:text-slate-900 dark:hover:text-white">Sign out</button>
      </section>
    </main>
  );
}
