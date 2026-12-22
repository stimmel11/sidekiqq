import type { KV } from "../kv";
import { AlertsRepo } from "./alerts";
import { AuditRepo } from "./audit";
import { ChannelsRepo } from "./channels";
import { ClientsRepo } from "./clients";
import { CommandsRepo } from "./commands";
import { CommitmentsRepo } from "./commitments";
import { ConversationsRepo } from "./conversations";
import { DecisionsRepo } from "./decisions";
import { DevicesRepo } from "./devices";
import { DraftsRepo } from "./drafts";
import { FollowUpsRepo } from "./followups";
import { PairingRepo } from "./pairing";
import { StateRepo } from "./state";
import { TimelineRepo } from "./timeline";
import type { TenantPrefixLookup } from "../platform/push-targets";

export interface Repos {
  commitments: CommitmentsRepo;
  followups: FollowUpsRepo;
  clients: ClientsRepo;
  timeline: TimelineRepo;
  decisions: DecisionsRepo;
  drafts: DraftsRepo;
  devices: DevicesRepo;
  conversations: ConversationsRepo;
  pairing: PairingRepo;
  state: StateRepo;
  alerts: AlertsRepo;
  commands: CommandsRepo;
  audit: AuditRepo;
  channels: ChannelsRepo;
}

export interface RepoOptions {
  prefix: string;
  conversationTtlSeconds: number;
  conversationMaxMessages: number;
  /** Days of proactive alerts kept for polling devices. Default 7. */
  alertRetentionDays?: number;
  clock?: () => Date;
  /**
   * The tenant's IANA time zone for zone-less due dates and draft read-backs (accounts A3: the
   * tenant's profile, `ProfileStore.resolve()`). Required so no repo silently uses OWNER_TIMEZONE.
   */
  timeZone: () => Promise<string>;
  /** The tenant these repos belong to (accounts A2-i); devices then write the global token index. */
  tenantId?: string | null;
  /** Lets devices keep the global FCM index across tenants (accounts A2-iv). */
  tenantPrefixOf?: TenantPrefixLookup | null;
}

export function createRepos(kv: KV, o: RepoOptions): Repos {
  const clock = o.clock ?? (() => new Date());
  return {
    commitments: new CommitmentsRepo(kv, o.prefix, clock, o.timeZone),
    followups: new FollowUpsRepo(kv, o.prefix, clock),
    clients: new ClientsRepo(kv, o.prefix, clock),
    timeline: new TimelineRepo(kv, o.prefix, clock),
    decisions: new DecisionsRepo(kv, o.prefix, clock),
    drafts: new DraftsRepo(kv, o.prefix, clock, o.timeZone),
    devices: new DevicesRepo(kv, o.prefix, clock, o.tenantId ?? null, o.tenantPrefixOf ?? null),
    conversations: new ConversationsRepo(kv, o.prefix, o.conversationTtlSeconds, o.conversationMaxMessages),
    pairing: new PairingRepo(kv, o.prefix),
    state: new StateRepo(kv, o.prefix),
    alerts: new AlertsRepo(kv, o.prefix, clock, o.alertRetentionDays ?? 7),
    commands: new CommandsRepo(kv, o.prefix, clock),
    audit: new AuditRepo(kv, o.prefix, clock),
    channels: new ChannelsRepo(kv, o.prefix, clock),
  };
}

export { AlertsRepo, AuditRepo, ChannelsRepo, ClientsRepo, CommandsRepo, CommitmentsRepo, ConversationsRepo, DecisionsRepo, DevicesRepo, DraftsRepo, FollowUpsRepo, PairingRepo, StateRepo, TimelineRepo };
