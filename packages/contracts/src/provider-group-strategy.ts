import { ProviderGroupStrategy, type ProviderGroupConfig } from "./gen/joko/v1/provider_group_pb.js";

/** New readers use pick. Old peers keep receiving one of the four original v1 values. */
export function providerGroupStrategyFields(pick: ProviderGroupStrategy): Pick<ProviderGroupConfig, "strategy" | "pick"> {
  switch (pick) {
    case ProviderGroupStrategy.DRAIN:
      return { pick, strategy: ProviderGroupStrategy.ORDERED };
    case ProviderGroupStrategy.LOWEST_COST:
    case ProviderGroupStrategy.MOST_HEADROOM:
      return { pick, strategy: ProviderGroupStrategy.LEAST_BUSY };
    default:
      return { pick, strategy: pick };
  }
}
