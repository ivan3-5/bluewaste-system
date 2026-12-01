"use client";

import Link from "next/link";
import Image from "next/image";
import { FormEvent, useState } from "react";
import { ArrowLeft, CheckCircle2, KeyRound, Mail } from "lucide-react";
import { authApi } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [requested, setRequested] = useState(false);
  const [complete, setComplete] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    setMessage("");
    if (!requested) {
      setLoading(true);
      try {
        const { data } = await authApi.post("/auth/forgot-password", { email: email.trim() });
        setMessage(data.message);
        setRequested(true);
      } catch (err: any) {
        setError(err.response?.data?.message || "We could not send a reset code. Please try again.");
      } finally {
        setLoading(false);
      }
      return;
    }
    if (newPassword.length < 8) return setError("Use a password with at least 8 characters.");
    if (newPassword !== confirmPassword) return setError("The passwords do not match.");
    setLoading(true);
    try {
      const { data } = await authApi.post("/auth/reset-password", { email: email.trim(), code, newPassword });
      setMessage(data.message);
      setComplete(true);
    } catch (err: any) {
      setError(err.response?.data?.message || "The code could not be verified. Request a new code and try again.");
    } finally {
      setLoading(false);
    }
  }

  async function resendCode() {
    setLoading(true);
    setError("");
    setMessage("");
    try {
      const { data } = await authApi.post("/auth/forgot-password", { email: email.trim() });
      setMessage(data.message);
    } catch (err: any) {
      setError(err.response?.data?.message || "We could not send a new code. Please try again shortly.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gradient-to-br from-sky-50 via-white to-blue-50 px-4 py-10">
      <section className="w-full max-w-md rounded-3xl border border-slate-200 bg-white p-7 shadow-xl shadow-sky-950/5 sm:p-9">
        <div className="mb-7 flex flex-col items-center text-center">
          <Image src="/logo-bluewaste.png" alt="BlueWaste logo" width={72} height={72} priority />
          <p className="mt-3 text-xs font-bold uppercase tracking-[0.2em] text-sky-800">BlueWaste System</p>
          <h1 className="mt-5 text-2xl font-bold text-slate-900">{complete ? "Password updated" : "Forgot your password?"}</h1>
          <p className="mt-2 text-sm leading-6 text-slate-600">
            {complete ? "Your account is ready to use with your new password." : requested ? "Enter the 6-digit code from your email and choose a new password." : "Enter your registered email and we’ll send a secure reset code."}
          </p>
        </div>

        {complete ? (
          <div className="space-y-5 text-center">
            <div className="flex items-center justify-center gap-2 rounded-xl bg-emerald-50 p-4 text-sm font-medium text-emerald-800"><CheckCircle2 className="h-5 w-5" />{message}</div>
            <Button asChild className="w-full"><Link href="/login">Return to sign in</Link></Button>
          </div>
        ) : (
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="email">Registered email</Label>
              <div className="relative"><Mail className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input id="email" type="email" autoComplete="email" required disabled={requested || loading} value={email} onChange={(event) => setEmail(event.target.value)} className="pl-10" placeholder="you@example.com" /></div>
            </div>
            {requested && <>
              <div className="space-y-2"><Label htmlFor="code">Email verification code</Label><Input id="code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="[0-9]{6}" required value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} placeholder="6-digit code" /></div>
              <div className="space-y-2"><Label htmlFor="newPassword">New password</Label><div className="relative"><KeyRound className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" /><Input id="newPassword" type="password" autoComplete="new-password" minLength={8} required value={newPassword} onChange={(event) => setNewPassword(event.target.value)} className="pl-10" placeholder="At least 8 characters" /></div></div>
              <div className="space-y-2"><Label htmlFor="confirmPassword">Confirm new password</Label><Input id="confirmPassword" type="password" autoComplete="new-password" required value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} placeholder="Enter the new password again" /></div>
            </>}
            {message && <p role="status" className="rounded-xl bg-sky-50 p-3 text-sm leading-5 text-sky-900">{message}</p>}
            {error && <p role="alert" className="rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}
            <Button type="submit" className="w-full" disabled={loading}>{loading ? "Please wait…" : requested ? "Reset password" : "Send reset code"}</Button>
            {requested && <div className="flex flex-col gap-2 text-center">
              <button type="button" disabled={loading} onClick={resendCode} className="w-full text-sm font-semibold text-sky-800 hover:underline">Send a new code</button>
              <button type="button" onClick={() => { setRequested(false); setCode(""); setMessage(""); setError(""); }} className="w-full text-sm font-semibold text-slate-600 hover:underline">Use a different email</button>
            </div>}
          </form>
        )}
        <Link href="/login" className="mt-7 flex items-center justify-center gap-2 text-sm font-semibold text-sky-800 hover:underline"><ArrowLeft className="h-4 w-4" />Back to sign in</Link>
      </section>
    </main>
  );
}
