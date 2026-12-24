"use client";

import Link from "next/link";
import { useCurrentUserQuery } from "@/hooks/useCurrentUser";

/**
 * Renders admin-only navigation links inside the main account menu.
 * Returns null while loading, on error, or for non-admin roles (e.g. engineer).
 */
export function AdminNavLinks() {
  const { data: user, isLoading, isError } = useCurrentUserQuery();

  if (isLoading || isError || !user || user.role !== "admin") {
    return null;
  }

  return (
    <>
      <hr className="border-[var(--bim-color-border-default)]" />
      <span className="text-[11px] font-semibold uppercase tracking-wide text-[var(--bim-color-text-secondary)]">
        Адміністрування
      </span>
      <Link href="/admin/users">Користувачі</Link>
      <Link href="/admin/rules">Норми й правила</Link>
    </>
  );
}
