"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { FolderKanban, Moon, Search, Siren, Sun, Waypoints } from "lucide-react";
import { apiClient } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { useTheme } from "@/lib/theme";
import type { Incident } from "@/types/api";
import { NAV_ITEMS } from "@/components/navigation";
import { useModal } from "@/components/ui/Overlay";
import { cx } from "@/components/ui/cx";

interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon: React.ComponentType<{ className?: string }>;
  run: () => void;
}

const TRACE_ID = /^[0-9a-f]{32}$/i;

export function CommandPalette({ onClose }: { onClose: () => void }) {
  const router = useRouter();
  const { projects, selectedProjectId, setSelectedProjectId } = useAuth();
  const [, setTheme] = useTheme();
  const ref = useModal(onClose);
  const listRef = useRef<HTMLUListElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const term = query.trim().toLowerCase();

  useEffect(() => {
    if (!selectedProjectId || term.length < 2 || TRACE_ID.test(term)) {
      setIncidents([]);
      return;
    }
    let stale = false;
    const timer = window.setTimeout(() => {
      apiClient
        .listProjectIncidents(selectedProjectId, { search: term, limit: 6 })
        .then((page) => !stale && setIncidents(page.items))
        .catch(() => !stale && setIncidents([]));
    }, 200);
    return () => {
      stale = true;
      window.clearTimeout(timer);
    };
  }, [term, selectedProjectId]);

  const commands = useMemo<Command[]>(() => {
    const go = (href: string) => () => router.push(href);
    const fixed: Command[] = [
      ...NAV_ITEMS.map((item) => ({ id: item.href, group: "Go to", label: item.label, hint: item.hint, icon: item.icon, run: go(item.href) })),
      { id: "traces", group: "Go to", label: "Trace search", hint: "Search recorded spans and waterfalls", icon: Waypoints, run: go("/evidence?view=traces") },
      { id: "infra-events", group: "Go to", label: "Infrastructure events", hint: "Filter collector and platform events", icon: Waypoints, run: go("/infrastructure?view=events") },
      { id: "notifications", group: "Go to", label: "Notification channels", hint: "Alert routing and delivery history", icon: Waypoints, run: go("/reliability?view=notifications") },
      ...projects
        .filter((project) => project.id !== selectedProjectId)
        .map((project) => ({ id: project.id, group: "Switch project", label: project.name, hint: project.environment, icon: FolderKanban, run: () => setSelectedProjectId(project.id) })),
      { id: "light", group: "Appearance", label: "Use light theme", icon: Sun, run: () => setTheme("light") },
      { id: "dark", group: "Appearance", label: "Use dark theme", icon: Moon, run: () => setTheme("dark") },
    ];
    const matches = fixed.filter((c) => `${c.label} ${c.hint ?? ""}`.toLowerCase().includes(term));
    // A name match outranks a match in the description.
    if (term) matches.sort((a, b) => Number(b.label.toLowerCase().includes(term)) - Number(a.label.toLowerCase().includes(term)));
    const found = incidents.map((incident) => ({
      id: incident.id,
      group: "Incidents",
      label: incident.title,
      hint: incident.severity,
      icon: Siren,
      run: go(`/incidents/${incident.id}`),
    }));
    const trace = TRACE_ID.test(term)
      ? [{ id: "trace", group: "Telemetry", label: "Open trace", hint: term, icon: Waypoints, run: go(`/evidence?trace=${term}`) }]
      : [];
    return [...trace, ...found, ...matches];
  }, [term, incidents, projects, selectedProjectId, router, setSelectedProjectId, setTheme]);

  const current = Math.min(index, commands.length - 1);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [current]);

  const execute = (command?: Command) => {
    if (!command) return;
    onClose();
    command.run();
  };

  return (
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 animate-fade-in bg-[rgb(0_0_0/0.45)]" onClick={onClose} aria-hidden="true" />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        className="absolute left-1/2 top-[12vh] flex max-h-[70vh] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 animate-fade-in flex-col overflow-hidden rounded-md border border-line bg-raised shadow-pop focus:outline-none"
      >
        <div className="flex items-center gap-2.5 border-b border-line px-3.5">
          <Search className="h-4 w-4 shrink-0 text-ink-3" aria-hidden="true" />
          <input
            data-autofocus
            role="combobox"
            aria-expanded="true"
            aria-controls="command-list"
            aria-activedescendant={commands[current] ? `command-${current}` : undefined}
            aria-label="Search pages, incidents or a trace ID"
            placeholder="Search pages, incidents or paste a trace ID"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setIndex(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const step = e.key === "ArrowDown" ? 1 : -1;
                setIndex((current + step + commands.length) % Math.max(1, commands.length));
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(commands[current]);
              }
            }}
            className="h-11 w-full bg-transparent text-base text-ink placeholder:text-ink-3 focus:outline-none"
          />
        </div>
        <ul ref={listRef} id="command-list" role="listbox" aria-label="Results" className="thin-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
          {commands.map((command, i) => {
            const Icon = command.icon;
            return (
              <React.Fragment key={command.id}>
                {command.group !== commands[i - 1]?.group && (
                  <li role="presentation" className="eyebrow px-2.5 pb-1 pt-2">
                    {command.group}
                  </li>
                )}
                <li
                  id={`command-${i}`}
                  role="option"
                  aria-selected={i === current}
                  onPointerMove={() => setIndex(i)}
                  onClick={() => execute(command)}
                  className={cx("flex cursor-pointer items-center gap-2.5 rounded px-2.5 py-1.5 text-sm", i === current ? "bg-accent-soft text-ink" : "text-ink-2")}
                >
                  <Icon className="h-4 w-4 shrink-0 text-ink-3" aria-hidden="true" />
                  <span className="truncate">{command.label}</span>
                  {command.hint && <span className="ml-auto truncate pl-3 text-xs text-ink-3">{command.hint}</span>}
                </li>
              </React.Fragment>
            );
          })}
          {commands.length === 0 && <li className="px-3 py-6 text-center text-sm text-ink-3">Nothing matches “{query.trim()}”.</li>}
        </ul>
      </div>
    </div>
  );
}
