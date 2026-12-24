"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ChevronRight, FileSpreadsheet, ShieldCheck, Users } from "lucide-react";
import { cn } from "@/lib/utils";

const ADMIN_SECTIONS = [
  {
    href: "/admin/users",
    label: "Керування користувачами",
    shortLabel: "Користувачі",
    icon: Users,
  },
  {
    href: "/admin/rules",
    label: "Норми й правила",
    shortLabel: "Норми й правила",
    icon: FileSpreadsheet,
  },
] as const;

export function AdminSectionHeader() {
  const pathname = usePathname() ?? "";
  const activeSection =
    ADMIN_SECTIONS.find(
      (section) =>
        pathname === section.href || pathname.startsWith(`${section.href}/`),
    ) ?? ADMIN_SECTIONS[0];

  return (
    <div className="space-y-4 border-b border-[var(--bim-color-border-default)] pb-4">
      <div className="space-y-2">
        <nav
          aria-label="Навігація адміністратора"
          className="flex items-center gap-1.5 text-xs text-[var(--bim-color-text-secondary)]"
        >
          <Link
            href="/"
            className="hover:text-[var(--bim-color-text-primary)] hover:underline"
          >
            Головна
          </Link>
          <ChevronRight className="size-3.5" aria-hidden="true" />
          <span className="font-medium text-[var(--bim-color-text-primary)]">
            Панель адміністратора
          </span>
          <ChevronRight className="size-3.5" aria-hidden="true" />
          <span className="text-[var(--bim-color-text-secondary)]">
            {activeSection.label}
          </span>
        </nav>

        <div className="flex items-center gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-[var(--bim-radius-md)] bg-[var(--bim-color-brand-primary-subtle)] text-[var(--bim-color-brand-primary)]">
            <ShieldCheck className="size-5" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-[var(--bim-color-text-primary)] sm:text-2xl">
              Панель адміністратора
            </h1>
            <p className="text-xs text-[var(--bim-color-text-secondary)] sm:text-sm">
              Керування користувачами, доступами та каталогом правил норм
            </p>
          </div>
        </div>
      </div>

      <nav
        aria-label="Розділи панелі адміністратора"
        className="flex flex-wrap gap-2"
      >
        {ADMIN_SECTIONS.map((section) => {
          const Icon = section.icon;
          const isActive = section.href === activeSection.href;
          return (
            <Link
              key={section.href}
              href={section.href}
              aria-current={isActive ? "page" : undefined}
              className={cn(
                "inline-flex min-h-9 items-center gap-2 rounded-[var(--bim-radius-md)] border px-3 py-1.5 text-xs font-medium transition-colors sm:text-sm",
                isActive
                  ? "border-[var(--bim-color-brand-primary)] bg-[var(--bim-color-brand-primary-subtle)] text-[var(--bim-color-brand-primary)]"
                  : "border-[var(--bim-color-border-default)] bg-[var(--bim-color-surface-default)] text-[var(--bim-color-text-secondary)] hover:bg-[var(--bim-color-surface-subtle)] hover:text-[var(--bim-color-text-primary)]",
              )}
            >
              <Icon className="size-4" aria-hidden="true" />
              <span>{section.shortLabel}</span>
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
