export const SQL = `
ALTER TABLE workflow_budget_reservations
  ADD COLUMN IF NOT EXISTS settled INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1));
`;
