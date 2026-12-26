"use client";

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { apiClient, clearStoredTokens, getStoredTokens } from "@/lib/api-client";
import type { LoginRequest, Project, User } from "@/types/api";

export type AuthStatus = "loading" | "authenticated" | "unauthenticated";

const SELECTED_PROJECT_KEY = "incidentiq_selected_project";

export interface AuthContextValue {
  status: AuthStatus;
  user: User | null;
  projects: Project[];
  selectedProjectId: string | null;
  selectedProject: Project | null;
  setSelectedProjectId: (projectId: string) => void;
  /** Adds a project that was just created and switches to it. */
  addProject: (project: Project) => void;
  login: (credentials: LoginRequest) => Promise<void>;
  logout: () => Promise<void>;
  refreshSession: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<User | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [selectedProjectId, setSelectedProjectIdState] = useState<string | null>(null);

  const syncSelectedProject = useCallback((loadedProjects: Project[]) => {
    if (loadedProjects.length === 0) {
      setSelectedProjectIdState(null);
      return;
    }
    let storedId: string | null = null;
    if (typeof window !== "undefined") {
      try {
        storedId = window.sessionStorage.getItem(SELECTED_PROJECT_KEY);
      } catch {
        storedId = null;
      }
    }
    const match = loadedProjects.find((p) => p.id === storedId);
    const chosen = match ? match.id : loadedProjects[0]!.id;
    setSelectedProjectIdState(chosen);
  }, []);

  const setSelectedProjectId = useCallback((projectId: string) => {
    setSelectedProjectIdState(projectId);
    if (typeof window !== "undefined") {
      try {
        window.sessionStorage.setItem(SELECTED_PROJECT_KEY, projectId);
      } catch {
        // Ignore storage restrictions
      }
    }
  }, []);

  const addProject = useCallback(
    (project: Project) => {
      setProjects((current) => [...current.filter((p) => p.id !== project.id), project]);
      setSelectedProjectId(project.id);
    },
    [setSelectedProjectId]
  );

  const loadAuthenticatedContext = useCallback(async () => {
    const me = await apiClient.getMe();
    const loadedProjects =
      me.projects && me.projects.length > 0 ? me.projects : await apiClient.listProjects();
    setUser(me);
    setProjects(loadedProjects);
    syncSelectedProject(loadedProjects);
    setStatus("authenticated");
  }, [syncSelectedProject]);

  const refreshSession = useCallback(async () => {
    if (!getStoredTokens()) {
      setStatus("unauthenticated");
      return;
    }
    setStatus("loading");
    try {
      await loadAuthenticatedContext();
    } catch {
      clearStoredTokens();
      setUser(null);
      setProjects([]);
      setSelectedProjectIdState(null);
      setStatus("unauthenticated");
    }
  }, [loadAuthenticatedContext]);

  useEffect(() => {
    apiClient.setOnUnauthorized(() => {
      setUser(null);
      setProjects([]);
      setSelectedProjectIdState(null);
      setStatus("unauthenticated");
    });

    void refreshSession();

    return () => {
      apiClient.setOnUnauthorized(undefined);
    };
  }, [refreshSession]);

  const login = useCallback(
    async (credentials: LoginRequest) => {
      await apiClient.login(credentials);
      await loadAuthenticatedContext();
    },
    [loadAuthenticatedContext]
  );

  const logout = useCallback(async () => {
    try {
      await apiClient.logout();
    } finally {
      clearStoredTokens();
      setUser(null);
      setProjects([]);
      setSelectedProjectIdState(null);
      setStatus("unauthenticated");
    }
  }, []);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      user,
      projects,
      selectedProjectId,
      selectedProject,
      setSelectedProjectId,
      addProject,
      login,
      logout,
      refreshSession,
    }),
    [
      status,
      user,
      projects,
      selectedProjectId,
      selectedProject,
      setSelectedProjectId,
      addProject,
      login,
      logout,
      refreshSession,
    ]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return ctx;
}
