# Frontend design system — "Professional Creator Studio"

The UI is deliberately **not** an "AI product" aesthetic: no glowing gradients, neon, glassmorphism,
robotic imagery or decorative animation. It reads like a production tool — light dashboards, dark
charcoal type, one restrained blue accent, dense but calm tables and forms.

## Structure

```
frontend/src
├── styles/                  tokens + global layers (the only "global" CSS)
│   ├── variables.css        colour, spacing, radius, type, motion, editor tokens
│   ├── reset.css            box model, focus-visible, font smoothing
│   ├── typography.css       page/card titles, labels, hints, mono, clamps
│   ├── layout.css           app shell, sidebar, topbar, content, breakpoints
│   └── utilities.css        stack/row/grid/gap/margin helpers
├── components/
│   ├── layout/       AppShell, Card            (+ co-located .css)
│   ├── navigation/   Tabs
│   ├── forms/        Button, Field             (Field.css styles .input/.select/.textarea)
│   ├── tables/       DataTable
│   ├── modals/       Modal
│   ├── feedback/     StatusBadge (Badge, Tone), States (Empty/Error/InlineNote/Skeleton/Loading)
│   └── video/        ClipThumbnail (+ formatTime)
├── pages/<Feature>/<Feature>.tsx + <Feature>.css
└── services/         api.ts, auth.ts, integrations.ts
```

Rules:

- **One stylesheet per feature**, imported by its own component. No page reaches into another
  page's CSS; anything shared moves into `styles/` or a component directory.
- Components never use inline `style={{}}` except for genuinely dynamic values (progress width,
  timeline offsets, computed grid).
- Every page ships four states: loading, empty, error, populated — plus inline field errors.
- Copy is operator language ("waiting for approval", "needs reconnecting"), not marketing.

## Tokens (`styles/variables.css`)

| Group | Values |
| --- | --- |
| Surfaces | `--bg #f6f7f9`, `--surface #fff`, `--bg-subtle #eef0f4`, `--surface-sunken` |
| Lines | `--border #e4e7ec`, `--border-strong #d0d5dd` |
| Text | `--text #1a2230`, `--text-secondary #4a5567`, `--text-muted #7c8698` |
| Accent | `--primary #2563eb`, `--primary-hover #1d4ed8`, `--primary-soft #eff4ff` |
| Status | `--success #107b57`, `--warning #a15c07`, `--danger #b42318` (+ soft tints) |
| Radii | 6 / 8 / 12 / 16 / pill |
| Spacing | 4px scale `--s-1 … --s-16` |
| Type | 12 → 36px scale, system sans, mono for keys/timings |
| Motion | `--t-fast 120ms`, `--t-base 180ms` only — no entrance animations |
| Shell | `--sidebar-w 248px`, `--topbar-h 60px`, `--content-max 1320px` |
| Editor | `--editor-bg #16191f`, `--editor-surface #1e232b`, `--editor-border #2f3742`, `--editor-accent #4c8dff` |

The editor palette is the **only** dark surface in the product: judging video, captions and safe
areas against `#16191f` is materially easier than against white. Every other page is light.

## Responsive behaviour

| Query | Change |
| --- | --- |
| ≤1024px | sidebar narrows to 212px |
| ≤860px | sidebar becomes an off-canvas drawer with scrim, toggled from the topbar |
| ≤640px | card grids collapse to one column, toolbars stack, calendar cells compress |

## Page inventory

| Route | Page | Intent |
| --- | --- | --- |
| `/` | Landing | product/positioning, rights statement |
| `/login`, `/signup` | Auth | split brand + form, validation, no demo confusion |
| `/overview` | Overview | workspace health: stats, activity, integrations, cost |
| `/dashboard` | Projects | searchable project list, cards/table toggle |
| `/new` | Create automation | 3-step structured workflow, rights attestation |
| `/projects/:id` | Project detail | live pipeline stages, clips, transcript, run history |
| `/clips` | AI clips | all clips, filters, grid/table, review actions |
| `/editor/:clipId` | Video editor | dark workspace: trim, framing, caption style, re-render |
| `/publishing` | Publishing | approval queue, bulk approve, schedule, retry |
| `/calendar` | Calendar | month grid + day detail + upcoming |
| `/social-accounts` | Social accounts | per-platform connection panels and health |
| `/integrations` | API integrations | provider keys, masked, verify/rotate/delete |
| `/owner` | Owner panel | OAuth apps, publishing policy, BYOK notes |
| `/settings` | Account settings | profile, usage meters, security, data policy |

Access: routes other than `/`, `/login`, `/signup` require a session; the owner panel additionally
refuses to render privileged data unless the API reports `role=owner|admin` (roles are enforced
server-side — hiding UI is never the control).

## States and feedback

- `EmptyState` — icon, one-line reason, one primary action.
- `ErrorState` — message from the API plus a "Try again" action that re-runs the fetch.
- `InlineError` / `InlineNote` — form and page-level messages (`warning` variant for rights and
  reconnect notices).
- `LoadingBlock` / `Skeleton` — used instead of spinners on whole-page loads.
- `StatusBadge` — one vocabulary for pipeline and publishing statuses (`STATUS_TONE` map), so
  "rendering", "pending_approval", "needs_reconnect" look consistent everywhere.

## Preview mode

With no Supabase configuration the app runs in demo mode (`DEMO`): clip creation, the pipeline
simulation and the editor are fully clickable from `localStorage`; analytics, publishing,
calendar, social accounts, integrations and the owner panel show a "needs the live backend"
notice instead of failing. This keeps the design reviewable without secrets.

## Screenshots

Captured with Playwright against the Vite dev server (1440×1000 desktop, 390×844 mobile).

| Desktop | |
| --- | --- |
| Landing | `docs/screens/landing.png` |
| Auth | `docs/screens/login.png` |
| Overview | `docs/screens/overview.png` |
| Projects | `docs/screens/projects.png` |
| Create automation — source | `docs/screens/flow-0-preview.png` |
| Create automation — settings | `docs/screens/flow-2-settings.png` |
| Create automation — review | `docs/screens/flow-3-review.png` |
| Project detail — clips | `docs/screens/flow-5-clips.png` |
| Clips — table view | `docs/screens/flow-8-clips-table.png` |
| Video editor (dark workspace) | `docs/screens/flow-6-editor.png` |
| Publishing queue | `docs/screens/publishing.png` |
| Content calendar | `docs/screens/calendar.png` |
| Social accounts | `docs/screens/social.png` |
| Automations | `docs/screens/automations.png` |
| Analytics | `docs/screens/analytics.png` |
| API integrations | `docs/screens/integrations.png` |
| AI settings | `docs/screens/ai-settings.png` |
| Usage &amp; billing | `docs/screens/usage.png` |
| Owner control center | `docs/screens/owner.png` |
| Account settings | `docs/screens/settings.png` |

| Mobile | |
| --- | --- |
| Overview | `docs/screens/m-overview.png` |
| Clips | `docs/screens/m-clips.png` |
| Drawer navigation | `docs/screens/m-menu.png` |
