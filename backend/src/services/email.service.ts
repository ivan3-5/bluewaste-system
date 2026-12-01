import { env } from "../config/env";

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[character]!);
}

function publicWebOrigin() {
  const webOrigin = new URL(env.WEB_URL);
  const hostname = webOrigin.hostname.toLowerCase();
  if (hostname === "localhost" || hostname === "127.0.0.1") {
    return "https://bluewaste-management-system.vercel.app";
  }
  return env.WEB_URL.replace(/\/$/, "");
}

function emailLayout(content: string, preheader: string) {
  const logoUrl = `${publicWebOrigin()}/logo-bluewaste.png`;
  return `<!doctype html><html><body style="margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a"><span style="display:none!important;visibility:hidden;opacity:0;height:0;width:0">${escapeHtml(preheader)}</span><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:32px 12px"><tr><td align="center"><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:560px;background:#fff;border:1px solid #dbeafe;border-radius:20px;overflow:hidden"><tr><td align="center" style="padding:28px 28px 20px;background:#eff6ff"><img src="${escapeHtml(logoUrl)}" width="76" height="76" alt="BlueWaste" style="display:block;object-fit:contain"><p style="margin:12px 0 0;color:#075985;font-size:13px;font-weight:700;letter-spacing:2px;text-transform:uppercase">BlueWaste System</p></td></tr><tr><td style="padding:32px 32px 36px">${content}</td></tr><tr><td style="padding:18px 28px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center;color:#64748b;font-size:12px;line-height:1.6">BlueWaste System · Cleaner communities, together.<br>If you did not request this email, you can safely ignore it.</td></tr></table></td></tr></table></body></html>`;
}

export class EmailService {
  static async send(to: string, recipientName: string, subject: string, preheader: string, content: string) {
    if (!env.BREVO_API_KEY || !env.BREVO_SENDER_EMAIL) {
      throw new Error("Email delivery is not configured. Contact the system administrator.");
    }

    let response: Response;
    try {
      response = await fetch("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: {
          accept: "application/json",
          "api-key": env.BREVO_API_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          sender: { email: env.BREVO_SENDER_EMAIL, name: env.BREVO_SENDER_NAME },
          to: [{ email: to, name: recipientName }],
          subject,
          textContent: `${preheader}\n\n${content.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()}`,
          htmlContent: emailLayout(content, preheader),
        }),
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new Error("Email delivery is temporarily unavailable. Please try again shortly.");
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      console.error("Brevo email delivery failed", response.status, detail.slice(0, 500));
      throw new Error("Email delivery failed. Please try again shortly.");
    }
  }

  static sendVerificationCode(email: string, firstName: string, code: string) {
    const safeName = escapeHtml(firstName);
    return this.send(
      email,
      firstName,
      "Verify your BlueWaste email",
      `Your BlueWaste verification code is ${code}. It expires in 10 minutes.`,
      `<h1 style="margin:0 0 14px;font-size:24px;color:#0f172a">Verify your email</h1><p style="font-size:15px;line-height:1.7;color:#334155">Hello ${safeName}, enter this code in BlueWaste to verify your email address:</p><div style="margin:24px 0;padding:18px;text-align:center;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;color:#075985;font-size:32px;font-weight:700;letter-spacing:8px">${code}</div><p style="font-size:13px;line-height:1.6;color:#64748b">This code expires in 10 minutes. If you did not create this account, you can ignore this email.</p>`,
    );
  }

  static sendPasswordResetCode(email: string, firstName: string, code: string) {
    const safeName = escapeHtml(firstName);
    const signInUrl = escapeHtml(`${publicWebOrigin()}/forgot-password`);
    return this.send(
      email,
      firstName,
      "Reset your BlueWaste password",
      `Your BlueWaste password reset code is ${code}. It expires in 10 minutes.`,
      `<h1 style="margin:0 0 14px;font-size:24px;color:#0f172a">Reset your password</h1><p style="font-size:15px;line-height:1.7;color:#334155">Hello ${safeName}, enter this one-time code on the BlueWaste password recovery page to choose a new password:</p><div style="margin:24px 0;padding:18px;text-align:center;background:#eff6ff;border:1px solid #bfdbfe;border-radius:14px;color:#075985;font-size:32px;font-weight:700;letter-spacing:8px">${code}</div><p style="font-size:13px;line-height:1.6;color:#64748b">This code expires in 10 minutes and can only be used once. For your security, never share it. If you did not request a password reset, ignore this email; your current password will remain unchanged.</p><p style="margin:22px 0"><a href="${signInUrl}" style="display:inline-block;padding:13px 22px;border-radius:10px;background:#0369a1;color:#fff;text-decoration:none;font-weight:700">Open password recovery</a></p>`,
    );
  }

  static sendAccountCredentials(email: string, firstName: string, role: string, password: string) {
    const safeName = escapeHtml(firstName);
    const safeRole = escapeHtml(role.replace(/_/g, " ").toLowerCase());
    const safePassword = escapeHtml(password);
    const signInUrl = escapeHtml(`${publicWebOrigin()}/login`);
    return this.send(
      email,
      firstName,
      "Your BlueWaste account is ready",
      "An administrator created your BlueWaste account. Sign in and choose a new password.",
      `<h1 style="margin:0 0 14px;font-size:24px;color:#0f172a">Welcome to BlueWaste</h1><p style="font-size:15px;line-height:1.7;color:#334155">Hello ${safeName}, an administrator created a ${safeRole} account for you.</p><p style="font-size:14px;color:#475569">Use these temporary sign-in details:</p><table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;margin:18px 0;background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px"><tr><td style="padding:12px 16px;color:#64748b;font-size:12px">Email</td><td style="padding:12px 16px;color:#0f172a;font-weight:700">${escapeHtml(email)}</td></tr><tr><td style="padding:12px 16px;color:#64748b;font-size:12px">Temporary password</td><td style="padding:12px 16px;color:#0f172a;font-family:monospace;font-size:16px;font-weight:700;word-break:break-all">${safePassword}</td></tr></table><p style="padding:14px 16px;background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;color:#9a3412;font-size:13px;line-height:1.6"><strong>Required:</strong> You must choose a new password after your first sign-in. The temporary password stops working once you change it.</p><p style="margin:22px 0"><a href="${signInUrl}" style="display:inline-block;padding:13px 22px;border-radius:10px;background:#0369a1;color:#fff;text-decoration:none;font-weight:700">Open BlueWaste sign in</a></p><p style="font-size:13px;line-height:1.6;color:#64748b">If you did not expect this account, contact your BlueWaste administrator.</p>`,
    );
  }
}
