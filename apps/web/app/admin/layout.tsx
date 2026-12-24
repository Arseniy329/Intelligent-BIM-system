import type { ReactNode } from "react";
import { AdminSectionHeader } from "@/components/admin/admin-section-header";
import { AdminGuard } from "@/components/auth/admin-guard";
import { AppShell } from "@/components/layout/app-shell";

export default function AdminLayout({ children }: { children: ReactNode }) {
  return (
    <AppShell>
      <AdminGuard>
        <div className="space-y-6">
          {/* Admin Header, Breadcrumbs & Section Tabs */}
          <AdminSectionHeader />

          {/* Admin Page Content */}
          <section>{children}</section>
        </div>
      </AdminGuard>
    </AppShell>
  );
}

