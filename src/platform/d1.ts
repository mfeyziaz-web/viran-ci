export interface DatabaseHealth {
  ok: boolean;
}

export async function readDatabaseHealth(
  database: D1Database
): Promise<DatabaseHealth> {
  const result = await database
    .prepare("SELECT 1 AS ok")
    .first<{ ok: number }>();

  return { ok: result?.ok === 1 };
}
