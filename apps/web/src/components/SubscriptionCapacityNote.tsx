import { subscriptionCapacityText, type SubscriptionCapacityView } from "@joko/contracts";

export function SubscriptionCapacityNote({ capacity, locale, resetAt, task }: {
  readonly capacity?: SubscriptionCapacityView;
  readonly locale: string;
  readonly resetAt?: number;
  readonly task?: boolean;
}) {
  if (!capacity || task && capacity.status !== "ready" || resetAt !== undefined && resetAt <= Date.now()) return null;
  const { value, sub, detail } = subscriptionCapacityText(capacity, locale);
  const title = locale.startsWith("zh") ? "容量估算" : "Est. capacity";
  const line = [title, value, sub].filter(Boolean).join(" · ");
  if (task) return <small>{line}</small>;
  return <details>
    <summary>{line}</summary>
    <small>{detail} · {new Date(capacity.updatedAt).toLocaleString(locale)}</small>
  </details>;
}
