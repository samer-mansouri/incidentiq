"use client";

import React, { Suspense, useState } from "react";
import { Plus } from "lucide-react";
import { assignedRole, isAdmin, roleOf } from "@/lib/access";
import { apiClient, getApiBaseUrl } from "@/lib/api-client";
import { useAuth } from "@/lib/auth-context";
import { humanize, shortId } from "@/lib/format";
import { useQueryState } from "@/lib/query";
import { type ThemePreference, useTheme } from "@/lib/theme";
import { type ResourceError, toResourceError, useResource } from "@/lib/use-resource";
import type { AuditEvent, IngestionKey } from "@/types/api";
import { AppShell } from "@/components/AppShell";
import { EmptyState } from "@/components/EmptyState";
import { ErrorState } from "@/components/ErrorState";
import { Button } from "@/components/ui/Button";
import { CopyButton } from "@/components/ui/CopyButton";
import { SelectField, TextField } from "@/components/ui/Field";
import { Dialog } from "@/components/ui/Overlay";
import { Facts, Notice, Panel } from "@/components/ui/Panel";
import { SkeletonRows } from "@/components/ui/Skeleton";
import { Table, Td, Th } from "@/components/ui/Table";
import { Segmented, TabPanel, Tabs } from "@/components/ui/Tabs";
import { Time } from "@/components/ui/Time";
import { notify } from "@/components/ui/Toast";

type View = "account" | "project" | "services" | "keys" | "audit";
const TABS: Array<{ id: View; label: string }> = [
  { id: "account", label: "Account" },
  { id: "project", label: "Project" },
  { id: "services", label: "Services" },
  { id: "keys", label: "Ingestion keys" },
  { id: "audit", label: "Audit log" },
];

const PERMISSIONS: Array<{ action: string; roles: string }> = [
  { action: "View telemetry, incidents, knowledge and evaluations", roles: "Every member" },
  { action: "Report incidents, start investigations, ask follow-up questions", roles: "Every member" },
  { action: "Review findings and change incident state", roles: "Admin, incident lead" },
  { action: "Create projects, manage services, keys and knowledge sources", roles: "Admin" },
  { action: "Run the simulator", roles: "Admin" },
];

function Account() {
  const { user, projects } = useAuth();
  const [theme, setTheme] = useTheme();
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Panel title="Signed in as">
        <Facts
          className="grid-cols-1 sm:grid-cols-2"
          items={[
            { label: "Email", value: user?.email ?? "—" },
            { label: "User ID", value: user?.id ?? "—", mono: true },
            { label: "Projects", value: projects.length > 0 ? projects.map((p) => `${p.name}${p.role ? ` (${humanize(p.role).toLowerCase()})` : ""}`).join(", ") : "None" },
          ]}
        />
      </Panel>
      <Panel title="Appearance" description="Saved in this browser">
        <Segmented<ThemePreference>
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: "system", label: "Match system" },
            { value: "light", label: "Light" },
            { value: "dark", label: "Dark" },
          ]}
        />
      </Panel>
    </div>
  );
}

const ENVIRONMENTS = ["development", "staging", "test", "simulation"].map((value) => ({ value, label: humanize(value) }));

function NewProject({ workspaceId, onClose }: { workspaceId: string | undefined; onClose: () => void }) {
  const { addProject } = useAuth();
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [environment, setEnvironment] = useState("development");
  const [invalid, setInvalid] = useState<{ name?: string; slug?: string }>({});
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const problems = {
      name: name.trim() ? undefined : "Enter a name.",
      slug: /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug.trim()) ? undefined : "Use lowercase letters, numbers and hyphens.",
    };
    setInvalid(problems);
    if (problems.name || problems.slug) return;
    setBusy(true);
    setError(null);
    try {
      const project = await apiClient.createProject({ name: name.trim(), slug: slug.trim(), environment, workspace_id: workspaceId });
      onClose();
      addProject(project);
      notify("Project created.");
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title="New project" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
        {error && <ErrorState title="Project not created" {...error} />}
        <TextField label="Name" data-autofocus value={name} onChange={setName} error={invalid.name} placeholder="Shop" />
        <TextField label="Slug" mono value={slug} onChange={setSlug} error={invalid.slug} placeholder="shop" />
        <SelectField label="Environment" value={environment} onChange={setEnvironment} options={ENVIRONMENTS} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            Create project
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Project() {
  const { user, selectedProject } = useAuth();
  const [creating, setCreating] = useState(false);
  const role = assignedRole(selectedProject, user);
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      {creating && <NewProject workspaceId={selectedProject?.workspace_id} onClose={() => setCreating(false)} />}
      <Panel
        title="Project"
        actions={
          isAdmin(role) ? (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              New project
            </Button>
          ) : undefined
        }
      >
        <Facts
          className="grid-cols-1 sm:grid-cols-2"
          items={[
            { label: "Name", value: selectedProject?.name ?? "—" },
            { label: "Environment", value: selectedProject?.environment ?? "—" },
            { label: "Slug", value: selectedProject?.slug ?? "—", mono: true },
            { label: "Created", value: <Time value={selectedProject?.created_at} /> },
            { label: "Project ID", value: selectedProject?.id ?? "—", mono: true },
            { label: "Workspace ID", value: selectedProject?.workspace_id ?? "—", mono: true },
            { label: "API address", value: getApiBaseUrl(), mono: true },
          ]}
        />
      </Panel>
      <Panel title="Access" description={role ? `Your role here is ${humanize(role).toLowerCase()}` : undefined} flush>
        <Table label="Permissions by role">
          <thead>
            <tr>
              <Th>Action</Th>
              <Th>Allowed for</Th>
            </tr>
          </thead>
          <tbody>
            {PERMISSIONS.map((row) => (
              <tr key={row.action}>
                <Td>{row.action}</Td>
                <Td className="whitespace-nowrap text-ink">{row.roles}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
        <p className="px-3 py-2 text-xs text-ink-3">Members and roles are assigned by whoever operates this installation. They cannot be changed here.</p>
      </Panel>
    </div>
  );
}

function AddService({ projectId, environment, onClose, onDone }: { projectId: string; environment: string; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [env, setEnv] = useState(environment);
  const [invalid, setInvalid] = useState<{ name?: string; slug?: string; env?: string }>({});
  const [error, setError] = useState<ResourceError | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const problems = {
      name: name.trim() ? undefined : "Enter a name.",
      slug: /^[a-z0-9][a-z0-9-]*$/.test(slug.trim()) ? undefined : "Use lowercase letters, numbers and hyphens.",
      env: env.trim() ? undefined : "Enter an environment.",
    };
    setInvalid(problems);
    if (problems.name || problems.slug || problems.env) return;
    setBusy(true);
    setError(null);
    try {
      await apiClient.createProjectService(projectId, { slug: slug.trim(), display_name: name.trim(), environment: env.trim() });
      notify("Service registered.");
      onDone();
      onClose();
    } catch (err) {
      setError(toResourceError(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title="Register service" onClose={onClose}>
      <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
        {error && <ErrorState title="Service not registered" {...error} />}
        <TextField label="Name" data-autofocus value={name} onChange={setName} error={invalid.name} placeholder="Payment" />
        <TextField label="Slug" mono value={slug} onChange={setSlug} error={invalid.slug} hint="Must match the service name in its telemetry." placeholder="payment" />
        <TextField label="Environment" value={env} onChange={setEnv} error={invalid.env} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy}>
            Register service
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function Services({ projectId, environment, admin }: { projectId: string; environment: string; admin: boolean }) {
  const [adding, setAdding] = useState(false);
  const services = useResource(projectId, () => apiClient.listProjectServices(projectId));
  return (
    <Panel
      title="Registered services"
      flush
      actions={
        admin ? (
          <Button size="sm" onClick={() => setAdding(true)}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Register service
          </Button>
        ) : undefined
      }
    >
      {services.error ? (
        <div className="p-3">
          <ErrorState title="Services unavailable" {...services.error} onRetry={() => void services.reload()} />
        </div>
      ) : !services.data ? (
        <SkeletonRows label="Loading services" />
      ) : services.data.length === 0 ? (
        <EmptyState title="No services registered" description="Register the services whose telemetry this project receives." />
      ) : (
        <Table label="Registered services">
          <thead>
            <tr>
              <Th>Service</Th>
              <Th>Slug</Th>
              <Th>Environment</Th>
              <Th className="hidden sm:table-cell">Repository</Th>
              <Th align="right" className="hidden sm:table-cell">
                Registered
              </Th>
            </tr>
          </thead>
          <tbody>
            {services.data.map((service) => (
              <tr key={service.id}>
                <Td className="font-medium text-ink">{service.display_name ?? service.slug}</Td>
                <Td className="font-mono text-xs">{service.slug}</Td>
                <Td>{service.environment ?? "—"}</Td>
                <Td className="hidden font-mono text-xs sm:table-cell">{service.repository_mapping ?? "Not linked"}</Td>
                <Td align="right" className="hidden sm:table-cell">
                  <Time value={service.created_at} />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {adding && <AddService projectId={projectId} environment={environment} onClose={() => setAdding(false)} onDone={() => void services.reload()} />}
    </Panel>
  );
}

function CreateKey({ projectId, onClose, onDone }: { projectId: string; onClose: () => void; onDone: () => void }) {
  const [name, setName] = useState("");
  const [invalid, setInvalid] = useState<string>();
  const [error, setError] = useState<ResourceError | null>(null);
  const [created, setCreated] = useState<IngestionKey | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      setInvalid("Name the system that will use this key.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setCreated(await apiClient.createIngestionKey(projectId, name.trim()));
      onDone();
    } catch (err) {
      setError(toResourceError(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={created ? "Copy your key now" : "Create ingestion key"} onClose={onClose}>
      {created?.key ? (
        <div className="space-y-4">
          <p className="text-sm text-ink-2">This is the only time the full key is shown. Store it in your secret manager before closing.</p>
          <p className="flex items-center gap-1 rounded border border-line bg-sunken py-1.5 pl-3 pr-1.5 font-mono text-xs text-ink">
            <span className="min-w-0 flex-1 break-all">{created.key}</span>
            <CopyButton value={created.key} label="Copy ingestion key" />
          </p>
          <div className="flex justify-end">
            <Button variant="primary" onClick={onClose}>
              I have stored it
            </Button>
          </div>
        </div>
      ) : (
        <form onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
          {error && <ErrorState title="Key not created" {...error} />}
          <TextField
            label="Name"
            data-autofocus
            value={name}
            onChange={(value) => {
              setName(value);
              setInvalid(undefined);
            }}
            error={invalid}
            placeholder="Staging collector"
          />
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={busy}>
              Create key
            </Button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

function keyState(key: IngestionKey): string {
  if (key.revoked_at) return "Revoked";
  if (key.expires_at && new Date(key.expires_at).getTime() < Date.now()) return "Expired";
  return "Usable";
}

function Keys({ projectId, admin }: { projectId: string; admin: boolean }) {
  const [creating, setCreating] = useState(false);
  const [revoking, setRevoking] = useState<IngestionKey | null>(null);
  const [busy, setBusy] = useState(false);
  const keys = useResource(projectId, () => apiClient.listIngestionKeys(projectId));
  const revoke = async () => {
    if (!revoking) return;
    setBusy(true);
    try {
      await apiClient.revokeIngestionKey(projectId, revoking.id);
      notify(`${revoking.name} revoked.`);
      setRevoking(null);
      await keys.reload();
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel
      title="Ingestion keys"
      description="Let collectors send telemetry to this project"
      flush
      actions={
        admin ? (
          <Button size="sm" onClick={() => setCreating(true)}>
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />
            Create key
          </Button>
        ) : undefined
      }
    >
      {keys.error ? (
        <div className="p-3">
          <ErrorState title="Keys unavailable" {...keys.error} onRetry={() => void keys.reload()} />
        </div>
      ) : !keys.data ? (
        <SkeletonRows label="Loading keys" />
      ) : keys.data.length === 0 ? (
        <EmptyState title="No ingestion keys" description="Create a key, then configure it in your collector." />
      ) : (
        <Table label="Ingestion keys">
          <thead>
            <tr>
              <Th>Name</Th>
              <Th>Starts with</Th>
              <Th>Condition</Th>
              <Th className="hidden sm:table-cell" align="right">
                Created
              </Th>
              {admin && (
                <Th align="right">
                  <span className="sr-only">Actions</span>
                </Th>
              )}
            </tr>
          </thead>
          <tbody>
            {keys.data.map((key) => (
              <tr key={key.id}>
                <Td className="font-medium text-ink">{key.name}</Td>
                <Td className="font-mono text-xs">{key.key_prefix}…</Td>
                <Td>{keyState(key)}</Td>
                <Td className="hidden sm:table-cell" align="right">
                  <Time value={key.created_at} />
                </Td>
                {admin && (
                  <Td align="right">
                    {!key.revoked_at && (
                      <Button size="sm" variant="danger" onClick={() => setRevoking(key)}>
                        Revoke
                      </Button>
                    )}
                  </Td>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {creating && <CreateKey projectId={projectId} onClose={() => setCreating(false)} onDone={() => void keys.reload()} />}
      {revoking && (
        <Dialog
          title={`Revoke ${revoking.name}?`}
          onClose={() => setRevoking(null)}
          footer={
            <>
              <Button onClick={() => setRevoking(null)}>Keep key</Button>
              <Button variant="danger" disabled={busy} onClick={() => void revoke()}>
                Revoke key
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-2">Collectors using this key stop delivering telemetry immediately. A revoked key cannot be restored.</p>
        </Dialog>
      )}
    </Panel>
  );
}

function Audit({ projectId }: { projectId: string }) {
  const [older, setOlder] = useState<{ items: AuditEvent[]; cursor: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const audit = useResource(projectId, () => apiClient.listAuditEvents(projectId));
  const cursor = older ? older.cursor : (audit.data?.next_cursor ?? null);
  const items = [...(audit.data?.items ?? []), ...(older?.items ?? [])];
  const more = async () => {
    if (!cursor) return;
    setBusy(true);
    try {
      const page = await apiClient.listAuditEvents(projectId, cursor);
      setOlder({ items: [...(older?.items ?? []), ...page.items], cursor: page.next_cursor });
    } catch (err) {
      notify(toResourceError(err).message, "critical");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel title="Audit log" description="Actions taken in this project, newest first" flush>
      {audit.error ? (
        <div className="p-3">
          <ErrorState title="Audit log unavailable" {...audit.error} onRetry={() => void audit.reload()} />
        </div>
      ) : !audit.data ? (
        <SkeletonRows label="Loading audit log" />
      ) : items.length === 0 ? (
        <EmptyState title="Nothing recorded yet" description="Reviews, state changes and configuration changes appear here." />
      ) : (
        <>
          <Table label="Audit log">
            <thead>
              <tr>
                <Th>Action</Th>
                <Th>Resource</Th>
                <Th className="hidden sm:table-cell">Actor</Th>
                <Th align="right">Time</Th>
              </tr>
            </thead>
            <tbody>
              {items.map((event) => (
                <tr key={event.id}>
                  <Td className="text-ink">{humanize(event.action.replace(/\./g, " "))}</Td>
                  <Td>
                    {humanize(event.resource_type)} <span className="font-mono text-xs text-ink-3">{shortId(event.resource_id)}</span>
                  </Td>
                  <Td className="hidden sm:table-cell">
                    {event.actor_type === "user" ? "User" : humanize(event.actor_type)} {event.actor_id && <span className="font-mono text-xs text-ink-3">{shortId(event.actor_id)}</span>}
                  </Td>
                  <Td align="right">
                    <Time value={event.created_at} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {cursor && (
            <div className="px-3 py-2 text-right">
              <Button size="sm" disabled={busy} onClick={() => void more()}>
                {busy ? "Loading…" : "Load older entries"}
              </Button>
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

function Settings() {
  const { user, selectedProject, selectedProjectId } = useAuth();
  const [params, setParams] = useQueryState();
  const view = TABS.find((tab) => tab.id === params.get("view"))?.id ?? "account";
  const admin = isAdmin(roleOf(selectedProject, user));
  return (
    <AppShell title="Settings" subtitle="Your account and the selected project">
      <Tabs label="Settings sections" idBase="settings" items={TABS} value={view} onChange={(next) => setParams({ view: next === "account" ? null : next })} />
      <TabPanel idBase="settings" id={view} key={`${view}:${selectedProjectId}`}>
        {view === "account" ? (
          <Account />
        ) : !selectedProjectId ? (
          <Notice title="No project selected">Select a project to see its settings.</Notice>
        ) : view === "project" ? (
          <Project />
        ) : view === "services" ? (
          <Services projectId={selectedProjectId} environment={selectedProject?.environment ?? ""} admin={admin} />
        ) : view === "keys" ? (
          <Keys projectId={selectedProjectId} admin={admin} />
        ) : (
          <Audit projectId={selectedProjectId} />
        )}
      </TabPanel>
    </AppShell>
  );
}

export default function SettingsPage() {
  return (
    <Suspense>
      <Settings />
    </Suspense>
  );
}
