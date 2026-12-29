import { currentSubscriptionQuotas, type TaskModelGroupQuota } from "@joko/contracts";
import { useEffect, useState } from "react";

/** Drop the projection at expiry even if the picker stays open and the catalog does not change. */
export function useSubscriptionQuotas(quotas: readonly TaskModelGroupQuota[] | undefined, locale: string) {
  const [, refresh] = useState(0);
  const { values, expires } = currentSubscriptionQuotas(quotas ?? [], locale, Date.now());
  useEffect(() => {
    if (!Number.isFinite(expires)) return;
    const turn = window.setTimeout(() => refresh(key => key + 1), Math.max(0, expires - Date.now()));
    return () => window.clearTimeout(turn);
  }, [expires]);
  return values;
}
