export type AcpAgentId = "agy" | "opencode";

export interface AcpAgentInfo {
  id: AcpAgentId;
  name: string;
  description: string;
  command: string;
  available: boolean;
  binary: string | null;
  loginHint: string;
}

export interface AcpAgentsResponse {
  agents: AcpAgentInfo[];
  defaults: {
    repoRoot: string;
    dataDir: string;
  };
}

export interface AcpToolCallContent {
  type?: string;
  text?: string;
  path?: string;
  oldText?: string;
  newText?: string;
  content?: { type?: string; text?: string };
}

export interface AcpToolCall {
  id: string;
  title: string;
  kind?: string;
  status: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: AcpToolCallContent[];
  locations?: Array<{ path: string; line?: number }>;
}

export interface AcpPlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  requestId: number | string;
  sessionId?: string;
  title: string;
  toolCall?: AcpToolCall;
  options: AcpPermissionOption[];
  resolvedOptionId?: string;
}

export interface AcpConfigOptionValue {
  value: string;
  name?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  category?: string;
  currentValue?: string;
  options?: AcpConfigOptionValue[];
}

export interface AcpUsageInfo {
  used?: number;
  size?: number;
  cost?: { amount?: number; currency?: string };
}

export type AcpMessageRole = "user" | "assistant" | "system";

export interface AcpChatMessage {
  id: string;
  role: AcpMessageRole;
  text: string;
  thought?: string;
  toolCalls: AcpToolCall[];
  permissions: AcpPermissionRequest[];
  streaming?: boolean;
  error?: string;
  createdAt: number;
}
