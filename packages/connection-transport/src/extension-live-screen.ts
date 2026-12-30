import { Code, ConnectError } from "@connectrpc/connect";
import { ExtensionLiveScreenGeometryChangedSchema } from "@joko/contracts";

/** Only this batch's pre-dispatch refusal leaves the lease and sequence usable. */
export function rejectedScreenInputGeometry(
  error: unknown, leaseId: string, sequence: bigint, sentGeometry: number
): number | undefined {
  if (!(error instanceof ConnectError) || error.code !== Code.FailedPrecondition || !sentGeometry) return;
  const details = error.findDetails(ExtensionLiveScreenGeometryChangedSchema);
  const [detail] = details;
  if (details.length !== 1 || !detail || detail.leaseId !== leaseId || detail.sequence !== sequence
    || detail.geometryRevision <= sentGeometry) return;
  return detail.geometryRevision;
}
