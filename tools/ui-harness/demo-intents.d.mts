// Types for demo-intents.mjs, which main's dev-only demo mode imports
// (src/main/demoData.ts). The data itself stays plain JS so the harness and
// main share ONE dataset.
export function loadIntentsDemo(): {
  now: string;
  accounts: Array<{ id: string; email: string; name: string; picture: string | null }>;
  calendars: unknown[];
  events: unknown[];
  ui: { accountsActive: Record<string, boolean>; calVisible: Record<string, boolean>; calRoles: Record<string, string> } & Record<string, unknown>;
  rhythm: unknown;
  weather: unknown[];
  notes: unknown[];
  noteBodies: Record<string, unknown>;
  intentsDemo: unknown;
};
