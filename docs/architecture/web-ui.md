# Web Console Guide

The console in `apps/web` is a Next.js App Router application. It reads everything through the Platform API and never talks to the simulator, the AI engine or a data store directly.

## Pages

| Route | Purpose |
|---|---|
| `/` | Service health, traffic, incidents and investigation activity for a time range |
| `/incidents`, `/incidents/[id]` | Triage list; investigation, correlated traces and logs, chronology and review |
| `/evidence` | Log explorer, trace waterfall and service map |
| `/knowledge` | Sources, revisions, indexed passages and keyword search |
| `/evaluations` | Recorded evaluation results by dataset and model |
| `/simulator` | Guided fault scenario, from run to recovery (administrators) |
| `/settings` | Account, project, services, ingestion keys and audit log |

Filters and tabs live in the address, so a view can be reloaded or shared.

## Design tokens

Tokens are CSS variables in `src/app/globals.css`, mapped to utility names in `tailwind.config.ts`. The stock colour palette is removed, so components can only use tokens.

- **Surfaces:** `canvas`, `sunken`, `surface`, `raised`, with `line` and `line-strong` borders.
- **Text:** `ink`, `ink-2`, `ink-3`.
- **State:** `critical`, `serious`, `warning`, `ok`, `info`. Always pair one with a label or glyph.
- **Charts:** `--chart-1` to `--chart-4` in fixed order for series, and separate colours for state.

Light and dark values are chosen separately. The theme follows the system until a person picks one, and the choice is kept in the browser. IBM Plex Sans and Mono are bundled, so no font is fetched from another host.

## Components

| Location | Contents |
|---|---|
| `components/ui` | Buttons, fields, panels, tables, tabs, menus, dialogs, drawers, toasts, skeletons |
| `components/charts` | Time series and bar charts drawn as SVG |
| `components/telemetry` | Log table, trace waterfall, service graph |
| `components/incident` | Investigation run, findings, evidence, review and follow-up |
| `lib/use-resource.ts`, `lib/query.ts` | Loading, retry and polling; filters held in the address |

## Presentation rules

- Model output is shown inside a dashed border until a person reviews it. Recorded telemetry is not.
- A missing value reads as missing, never as zero.
- Costs are labelled as estimates. Fixture results are marked as making no model call.
- Development scenarios and unseen scenarios are never merged into one score.
- Trace events do not record a parent span. Nesting and service map edges are inferred from request timing, and the page says so.
- Dialogs and drawers trap focus, close on Escape and return focus to the control that opened them.

## Access

`admin` can manage knowledge sources, ingestion keys and the simulator. `admin` and `incident_lead` can review findings and change incident state. Every role, including `engineer`, can read, report incidents, start investigations, ask follow-up questions and view the audit log. The console hides controls a role cannot use, and the API enforces the same rules.
