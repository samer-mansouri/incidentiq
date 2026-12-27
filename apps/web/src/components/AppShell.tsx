"use client";

import React, { useEffect, useState } from "react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ChevronRight, LogOut, Menu as MenuIcon, PanelLeftClose, PanelLeftOpen, Search, UserRound, X } from "lucide-react";
import { assignedRole, isRecorded } from "@/lib/access";
import { useAuth } from "@/lib/auth-context";
import { humanize } from "@/lib/format";
import { type ThemePreference, usePreference, useTheme } from "@/lib/theme";
import { BrandMark } from "@/components/BrandMark";
import { LoadingState } from "@/components/LoadingState";
import { NAV_GROUPS, NAV_ITEMS, isNavActive } from "@/components/navigation";
import { UnauthorizedState } from "@/components/UnauthorizedState";
import { IconButton } from "@/components/ui/Button";
import { Menu, menuItemClass } from "@/components/ui/Menu";
import { useModal } from "@/components/ui/Overlay";
import { Segmented } from "@/components/ui/Tabs";
import { Notice } from "@/components/ui/Panel";
import { cx } from "@/components/ui/cx";

const CommandPalette = dynamic(() => import("@/components/CommandPalette").then((m) => m.CommandPalette), { ssr: false });

const SIDEBAR_KEY = "incidentiq_sidebar";

const THEME_OPTIONS: Array<{ value: ThemePreference; label: string }> = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

function Navigation({ collapsed, pathname, onNavigate }: { collapsed?: boolean; pathname: string | null; onNavigate?: () => void }) {
  return (
    <div className="space-y-5">
      {NAV_GROUPS.map((group) => (
        <div key={group.label}>
          <p className={cx("eyebrow mb-1 px-2.5", collapsed && "sr-only")}>{group.label}</p>
          <ul className="space-y-0.5">
            {group.items.map((item) => {
              const Icon = item.icon;
              const active = isNavActive(pathname, item.href);
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    aria-label={collapsed ? item.label : undefined}
                    title={collapsed ? item.label : undefined}
                    className={cx(
                      "flex h-8 items-center gap-2.5 rounded px-2.5 text-sm font-medium transition-colors",
                      collapsed && "justify-center px-0",
                      active ? "bg-accent-soft text-accent" : "text-ink-2 hover:bg-sunken hover:text-ink"
                    )}
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    {!collapsed && item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </div>
  );
}

function MobileNavigation({ pathname, onClose }: { pathname: string | null; onClose: () => void }) {
  const ref = useModal(onClose);
  return (
    <div className="fixed inset-0 z-50 lg:hidden">
      <div className="absolute inset-0 animate-fade-in bg-[rgb(0_0_0/0.45)]" onClick={onClose} aria-hidden="true" />
      <div ref={ref} role="dialog" aria-modal="true" aria-label="Navigation" tabIndex={-1} className="absolute inset-y-0 left-0 w-72 max-w-[85vw] overflow-y-auto border-r border-line bg-surface p-3 focus:outline-none">
        <div className="mb-4 flex items-center justify-between pl-2">
          <span className="flex items-center gap-2 font-semibold">
            <BrandMark className="h-5 w-5" />
            IncidentIQ
          </span>
          <IconButton label="Close navigation menu" onClick={onClose}>
            <X className="h-4 w-4" aria-hidden="true" />
          </IconButton>
        </div>
        <nav aria-label="Mobile navigation">
          <Navigation pathname={pathname} onNavigate={onClose} />
        </nav>
      </div>
    </div>
  );
}

export interface AppShellProps {
  title: string;
  subtitle?: React.ReactNode;
  /** Page-level controls, aligned with the title. */
  actions?: React.ReactNode;
  children: React.ReactNode;
}

export function AppShell({ title, subtitle, actions, children }: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const { status, user, projects, selectedProjectId, selectedProject, setSelectedProjectId, logout } = useAuth();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [sidebar, setSidebar] = usePreference(SIDEBAR_KEY);
  const [theme, setTheme] = useTheme();
  const collapsed = sidebar === "collapsed";
  const section = NAV_ITEMS.find((item) => isNavActive(pathname, item.href));
  const nested = section !== undefined && pathname !== section.href;

  useEffect(() => {
    if (status === "unauthenticated") {
      const query = typeof window === "undefined" ? "" : window.location.search;
      router.replace(pathname && pathname !== "/login" ? `/login?next=${encodeURIComponent(pathname + query)}` : "/login");
    }
  }, [status, pathname, router]);

  useEffect(() => {
    if (status === "authenticated") document.title = `${title} · IncidentIQ`;
  }, [title, status]);

  useEffect(() => {
    if (status !== "authenticated") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [status]);

  const signOut = async () => {
    setSigningOut(true);
    try {
      await logout();
    } finally {
      setSigningOut(false);
      router.replace("/login");
    }
  };

  if (status !== "authenticated") {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        {status === "loading" ? (
          <LoadingState label="Verifying session" description="Checking authentication and project access." />
        ) : (
          <UnauthorizedState />
        )}
      </div>
    );
  }

  const role = assignedRole(selectedProject, user);

  return (
    <div className="flex min-h-screen">
      <a href="#main" className="sr-only z-[70] rounded bg-accent px-3 py-2 text-sm font-medium text-accent-fg focus:not-sr-only focus:fixed focus:left-3 focus:top-3">
        Skip to content
      </a>

      <aside className={cx("sticky top-0 hidden h-screen shrink-0 flex-col border-r border-line bg-surface lg:flex", collapsed ? "w-14" : "w-52")}>
        <Link href="/" aria-label="IncidentIQ home" className={cx("flex h-12 items-center gap-2 border-b border-line font-semibold tracking-tight", collapsed ? "justify-center" : "px-4")}>
          <BrandMark className="h-6 w-6" />
          {!collapsed && <span className="text-md">IncidentIQ</span>}
        </Link>
        <nav aria-label="Primary navigation" className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 py-4">
          <Navigation collapsed={collapsed} pathname={pathname} />
        </nav>
        <div className="border-t border-line p-2">
          <button
            type="button"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            onClick={() => setSidebar(collapsed ? "expanded" : "collapsed")}
            className={cx("flex h-8 w-full items-center gap-2.5 rounded px-2.5 text-sm text-ink-3 hover:bg-sunken hover:text-ink", collapsed && "justify-center px-0")}
          >
            {collapsed ? <PanelLeftOpen className="h-4 w-4" aria-hidden="true" /> : <PanelLeftClose className="h-4 w-4" aria-hidden="true" />}
            {!collapsed && "Collapse"}
          </button>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-30 flex h-12 items-center gap-2 border-b border-line bg-surface px-3 sm:px-5">
          <IconButton label="Open navigation menu" className="lg:hidden" onClick={() => setMobileOpen(true)}>
            <MenuIcon className="h-5 w-5" aria-hidden="true" />
          </IconButton>

          <label htmlFor="project-selector" className="sr-only">
            Active project
          </label>
          <select
            id="project-selector"
            value={selectedProjectId ?? ""}
            onChange={(e) => setSelectedProjectId(e.target.value)}
            disabled={projects.length === 0}
            className="h-8 min-w-0 max-w-[11rem] truncate rounded border border-line-strong bg-surface px-2 text-sm font-medium text-ink sm:max-w-[15rem]"
          >
            {projects.length === 0 ? (
              <option value="">No projects</option>
            ) : (
              projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))
            )}
          </select>
          {selectedProject?.environment && (
            <span className="hidden rounded-sm border border-line px-1.5 py-0.5 font-mono text-2xs text-ink-3 md:inline">{selectedProject.environment}</span>
          )}

          <div className="ml-auto flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              aria-label="Open command palette"
              className="flex h-8 items-center gap-2 rounded border border-line px-2 text-sm text-ink-3 hover:border-line-strong hover:text-ink sm:w-52"
            >
              <Search className="h-4 w-4" aria-hidden="true" />
              <span className="hidden sm:inline">Search</span>
              <kbd className="ml-auto hidden rounded-sm border border-line px-1 font-mono text-2xs sm:inline">Ctrl K</kbd>
            </button>

            <Menu
              label="Account menu"
              triggerClassName="flex h-8 w-8 items-center justify-center rounded bg-sunken text-ink-2 hover:text-ink"
              trigger={<UserRound className="h-4 w-4" aria-hidden="true" />}
            >
              {(close) => (
                <>
                  <div className="border-b border-line px-2.5 pb-2 pt-1">
                    <p className="truncate text-sm font-medium text-ink" title={user?.email}>
                      {user?.email ?? "Signed in"}
                    </p>
                    {role && <p className="text-xs text-ink-3">{humanize(role)}</p>}
                  </div>
                  <div className="border-b border-line px-2.5 py-2.5">
                    <p className="eyebrow mb-1.5">Theme</p>
                    <Segmented label="Theme" options={THEME_OPTIONS} value={theme} onChange={setTheme} />
                  </div>
                  <div className="pt-1.5">
                    <Link href="/settings" onClick={close} className={menuItemClass}>
                      <UserRound className="h-4 w-4" aria-hidden="true" />
                      Account and settings
                    </Link>
                    <button type="button" onClick={() => void signOut()} disabled={signingOut} className={menuItemClass}>
                      <LogOut className="h-4 w-4" aria-hidden="true" />
                      {signingOut ? "Signing out…" : "Sign out"}
                    </button>
                  </div>
                </>
              )}
            </Menu>
          </div>
        </header>

        <main id="main" tabIndex={-1} className="mx-auto w-full max-w-[1680px] flex-1 px-3 py-4 focus:outline-none sm:px-5">
          {isRecorded(selectedProject) && (
            <div className="mb-4">
              <Notice title="Recorded demonstrations, read only">
                Real results from earlier runs, kept as they were stored. No system sends data here now. Traces and logs are limited to those that an investigation cited, so counts are lower than during the run.
              </Notice>
            </div>
          )}
          <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0">
              {nested && (
                <nav aria-label="Breadcrumb" className="mb-1 flex items-center gap-1 text-xs text-ink-3">
                  <Link href={section.href} className="rounded hover:text-ink hover:underline">
                    {section.label}
                  </Link>
                  <ChevronRight className="h-3 w-3" aria-hidden="true" />
                  <span aria-current="page">Detail</span>
                </nav>
              )}
              <h1 className="break-words text-xl font-semibold tracking-tight text-ink">{title}</h1>
              {subtitle && <div className="mt-0.5 text-sm text-ink-3">{subtitle}</div>}
            </div>
            {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
          </div>
          {children}
        </main>
      </div>

      {mobileOpen && <MobileNavigation pathname={pathname} onClose={() => setMobileOpen(false)} />}
      {paletteOpen && <CommandPalette onClose={() => setPaletteOpen(false)} />}
    </div>
  );
}
