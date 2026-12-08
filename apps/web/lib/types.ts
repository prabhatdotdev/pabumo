export interface Quote {
  symbol: string;
  bid: string;
  offer: string;
  bidSize: string;
  offerSize: string;
  currency: string;
  quoteId: string;
}

export interface Config {
  host: string;
  port: number;
  senderCompId: string;
  targetCompId: string;
  onBehalfOfCompId: string;
  senderSubId: string;
  targetSubId: string;
  username: string;
  heartbeatInterval: number;
  tlsEnabled: boolean;
  tlsTrustStorePath: string;
  tlsKeyStorePath: string;
  hasPassword: boolean;
  hasTrustStorePassword: boolean;
  hasKeyStorePassword: boolean;
}

export interface ConfigUpdate extends Partial<Config> {
  password?: string;
  tlsTrustStorePassword?: string;
  tlsKeyStorePassword?: string;
}

export interface SessionStatus {
  running: boolean;
  loggedOn: boolean;
  state: "stopped" | "connecting" | "loggedOn" | "loggedOut" | "loggingOut" | "error";
  error: string | null;
  senderSequence: number;
  targetSequence: number;
  heartbeatInterval: number;
  lastInboundAt: string | null;
  lastOutboundAt: string | null;
  lastInboundHeartbeatAt: string | null;
  lastOutboundHeartbeatAt: string | null;
  probe: { id: string; sentAt: string; receivedAt: string | null } | null;
}

export interface InstrumentRequest {
  symbol: string;
  side: string;
  quantity: string;
  currency: string;
}

export interface MessageFields {
  fields: { tag: number; value: string; template?: true }[];
  groups: { tag: number; entries: MessageFields[] }[];
}

export interface ValidationIssue {
  message: string;
  scope?: { groupTag: number; entryIndex: number }[];
  tag?: number;
}
export type ValidationResult = { valid: true } | { valid: false; issue: ValidationIssue };

export interface SentMessage extends MessageFields {
  id: string;
  msgType: string;
  responseTracking: "quote" | "traffic";
  quoteReqId: string;
  createdAt: string;
  status: "accepted" | "sent" | "quoted" | "rejected" | "partial" | "closed" | "failed";
  instruments: InstrumentRequest[];
  quotes: Quote[];
  rejectionReason: string;
  text: string;
  error: string;
}

export interface TrafficEvent {
  id: number;
  timestamp: string;
  direction: "in" | "out" | "system";
  msgType: string;
  sequence: number | null;
  raw: string;
  fields: { tag: number; name: string; value: string }[];
  category: "session" | "application" | "system";
}

export interface Snapshot {
  activeProfile: ActiveProfile;
  config: Config;
  status: SessionStatus;
  requests: SentMessage[];
  events: TrafficEvent[];
}

export interface ActiveProfile { id: string; name: string; revision: number }
export interface ConfigProfile extends ActiveProfile { createdAt: string; updatedAt: string }
export interface ConfigProfileDetails extends ConfigProfile { config: Config }
export type Mutation = (path: string, body?: unknown, method?: "POST" | "PUT" | "DELETE") => Promise<Snapshot>;
export type Command = (path: string, body?: unknown, method?: "POST" | "PUT" | "DELETE") => Promise<boolean>;

export type DictionaryMember =
  | { kind: "field"; tag: number; required: boolean }
  | { kind: "component"; name: string; required: boolean }
  | { kind: "group"; tag: number; required: boolean; delimiterTag: number; members: DictionaryMember[] };

export interface DictionaryField {
  tag: number;
  name: string;
  type: string;
  values: { value: string; description: string }[];
  editable: boolean;
  sensitive: boolean;
}

export interface FixDictionary {
  version: string;
  messages: { msgType: string; name: string; members: DictionaryMember[] }[];
  fields: Record<string, DictionaryField>;
  components: Record<string, DictionaryMember[]>;
}

export interface SavedRequestSummary {
  id: string;
  collectionId: string;
  name: string;
  msgType: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface CollectionVariable { name: string; value: string }
export interface RequestCollection {
  id: string;
  name: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
  requests: SavedRequestSummary[];
  variables: CollectionVariable[];
}

export interface RequestLibrary { collections: RequestCollection[] }
export interface SavedRequest extends SavedRequestSummary {
  message: MessageFields & { msgType: string };
}
export interface LibraryMutation { library: RequestLibrary; savedRequest?: SavedRequest; collection?: RequestCollection; imported?: { collections: number; requests: number } }
