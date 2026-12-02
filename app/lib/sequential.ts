/**
 * Виконує асинхронні кроки ПО ЧЕРЗІ й повертає кортеж результатів (як Promise.all, але без паралелізму).
 *
 * Навіщо: функції, що приймають `DbOrTx` або викликаються всередині транзакції (закриття місяця, знімок звіту,
 * синхронізація фінансів замовлення), працюють на ОДНОМУ з'єднанні pg. Паралельні запити на одному клієнті
 * pg@8 ставить у чергу з попередженням про застарілу поведінку, pg@9 їх відхилятиме (S3, запит WP12b-1).
 * Кроки передаються функціями: запит Drizzle чи async-виклик стартує лише тоді, коли до нього дійшла черга.
 */
export async function sequential<T extends readonly unknown[]>(
  steps: readonly [...{ [K in keyof T]: () => T[K] }],
): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  const out: unknown[] = [];
  for (const step of steps as ReadonlyArray<() => unknown>) out.push(await step());
  return out as { -readonly [K in keyof T]: Awaited<T[K]> };
}
