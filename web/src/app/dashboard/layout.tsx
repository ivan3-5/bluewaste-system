import type { ReactNode } from "react";
import { requireAdmin } from "@/lib/server-session";
import DashboardClient from "./DashboardClient";

export default async function DashboardLayout({ children }: { children: ReactNode }) {
  await requireAdmin();
  return <DashboardClient>{children}</DashboardClient>;
}
