import { equals } from "@bufbuild/protobuf";
import { SetupProviderSchema, type SetupProvider } from "./gen/joko/v1/settings_pb.js";

/** Provider storage can reorder distinct Backend runtimes when it reloads. */
export function equalSetupProviderReview(left: SetupProvider, right: SetupProvider): boolean {
  const normalize = (review: SetupProvider): SetupProvider => {
    const configuration = review.configuration;
    if (!configuration) return review;
    const runtimes = [...configuration.runtimes].sort((a, b) => a.backendId.localeCompare(b.backendId, "en"));
    return { ...review, configuration: { ...configuration, runtimes } };
  };
  return equals(SetupProviderSchema, normalize(left), normalize(right));
}
