/**
 * Відкриті ключі перевірки сервера (/ops/check). Відкритий ключ не є секретом: ним лише перевіряють підпис. Закритий ключ
 * ніколи не потрапляє в репозиторій, журнали чи чат. Відкликати доступ — прибрати рядок або задати OPS_ACCESS_DISABLED=true.
 */
export interface OpsKey {
  id: string;
  /** Ed25519, 32 байти, base64url. */
  publicKey: string;
  /** Після цієї миті ключ не діє. */
  expiresAt: string;
}

export const OPS_KEYS: readonly OpsKey[] = [{ id: "dev-2026-12", publicKey: "vzptGJg0MNcoKt6PuiDCx1OeIR_J--NOfxZhYe_IBk8", expiresAt: "2027-01-31T00:00:00Z" }];
