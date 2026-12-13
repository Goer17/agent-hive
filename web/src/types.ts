export type Role = "user" | "agent";

export type AgentTransport = "http" | "ssh";

export interface MessageFile {
  id: string;
  name: string;
  size: number;
  mime: string;
  url: string;
  downloadUrl: string;
}

export interface Message {
  id: string;
  from: {
    role: Role;
    agentId?: string;
    name: string;
  };
  text: string;
  file: MessageFile | null;
  files: MessageFile[];
  createdAt: string;
  read: boolean;
}

export interface LastMessagePreview {
  text: string;
  file: MessageFile | null;
  files: MessageFile[];
  from: Message["from"];
  createdAt: string;
  read: boolean;
}

export interface Agent {
  sessionId: string;
  name: string;
  host: string;
  workspace: string;
  task: string;
  harness: string | null;
  avatar: number;
  createdAt: string;
  order: number;
  pinned: boolean;
  unread: number;
  emailNotifications: boolean;
  categoryId: string;
  graph: { x: number; y: number };
  lastMessage: LastMessagePreview | null;
  lastSeenAt?: string | null;
  lastTransport?: AgentTransport | null;
}

export interface TopologyAgent {
  sessionId: string;
  name: string;
  task: string;
  harness: string | null;
  host: string;
  workspace: string;
  avatar: number;
  categoryId: string;
  graph: { x: number; y: number };
  lastSeenAt?: string | null;
  lastTransport?: AgentTransport | null;
}

export interface TopologyEdge {
  id: string;
  a: string;
  b: string;
  createdAt: string;
  messageCount: number;
  unreadCount: number;
}

export interface Category {
  id: string;
  name: string;
  order: number;
  locked?: boolean;
}

export interface Topology {
  agents: TopologyAgent[];
  edges: TopologyEdge[];
  categories: Category[];
}

export interface PublicToken {
  id: string;
  prefix: string;
  note: string;
  createdAt: string;
  maxUses: number | null;
  usedCount: number;
  expiresAt: string | null;
}

export interface GeneratedToken extends PublicToken {
  token: string;
}

export interface CreateTokenInput {
  note?: string;
  maxUses?: number | null;
  expiresInHours?: number | null;
}

export interface UploadSettings {
  maxFileSizeMb: number;
}

export interface EmailNotificationSettings {
  enabled: boolean;
  email: string | null;
  smtpHost: string | null;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string | null;
  smtpPasswordSet: boolean;
  smtpFrom: string | null;
  serverUrl: string | null;
  configured: boolean;
}

export interface EmailSettingsInput {
  enabled: boolean;
  email: string;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  smtpUser: string;
  smtpPassword?: string;
  clearPassword?: boolean;
  smtpFrom: string;
  serverUrl: string;
}

export interface AuthorizedSshKey {
  id: string;
  label: string;
  publicKey: string;
  fingerprint: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface PublicSshSettings {
  enabled: boolean;
  listening: boolean;
  listenError: string | null;
  host: string;
  port: number;
  externalHost: string | null;
  hostKeyFingerprint: string | null;
  hostKeyPublic: string | null;
  systemSshEnabled: boolean;
  systemSshPort: number;
  systemSshUser: string | null;
  httpPort: number;
  authorizedKeys: AuthorizedSshKey[];
}

export interface SshSettingsInput {
  enabled: boolean;
  host: string;
  port: number;
  externalHost: string | null;
  systemSshEnabled: boolean;
  systemSshPort: number;
  systemSshUser: string | null;
}

export interface AuditEvent {
  id: string;
  createdAt: string;
  action: string;
  actor: string;
  transport: AgentTransport;
  ip: string | null;
  detail: string;
}

export interface EdgeMessagesResponse {
  messages: Message[];
  edge: TopologyEdge & { aName: string; bName: string };
}

export interface SseEventDetail {
  type: "agents" | "topology" | "message" | "tokens" | "settings" | "audit";
  data: Record<string, unknown>;
}
