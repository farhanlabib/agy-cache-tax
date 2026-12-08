export type QuotaGroup = 'gemini' | '3p';

export type PriceTier = {
  maxContext: number | null;
  read: number;
  write: number;
  input: number;
  output: number;
};

export type ResolvedPrice = {
  family: string;
  quotaGroup: QuotaGroup;
  ttlMs: number;
  read: number;
  write: number;
  input: number;
  output: number;
};

export type LimitsConfig = {
  reservePercent: number;
  ceilingUsd: number;
};

export type GuardMode = 'refuse' | 'warn' | 'limits';

export type GuardConfig = {
  mode: GuardMode;
  floorUsd: number;
  limits: LimitsConfig;
};

export type GlobalConfig = {
  guard: GuardConfig;
  autoWarm: boolean;
  autoStatusLine: boolean;
  always: boolean;
  alwaysMs: number;
  pingFloor: number;
  bigTokens: number;
  ttlMs: number;
  ttlOverride?: boolean;
  defaultEveryMs: number;
};

export type PingReceipt = {
  at: number;
  read: number;
  write: number;
  input: number;
  output: number;
  usd: number | null;
  warm: boolean;
  model: string | null;
};

export type ColdMiss = {
  at: number;
  stepIndex: number;
  tokens: number;
  usd: number | null;
  model: string | null;
};

export type SessionState = {
  sid: string;
  transcriptPath: string;
  cwd: string;
  deadline: number;
  everyMs: number;
  daemonPid: number | null;
  stopped: string | null;
  ackedLastRequestAt: number;
  testOnce: boolean;
  coldWritePending: boolean;
  lastScoredStepIdx: number;
  lastScoredTs?: number;
  lastPing: PingReceipt | null;
  warmReceipts: PingReceipt[];
  idleSpentUsd: number | null;
  idlePingsCount?: number;
  pingSkipped: boolean;
  pingsCount: number;
  pingsUsd: number;
  pingsUnpriced: number;
  cachedTxSize?: number;
  cachedTxMtimeMs?: number;
  cachedColdWrites?: number;
  cachedColdWriteUsd?: number | null;
  lastLiveUsageAt?: number;
  lastLiveTotalTok?: number;
  lastLiveCtx?: number;
  updatedAt: number;
};

export type QuotaWindow = {
  id: string;
  group: QuotaGroup;
  kind: 'weekly' | 'five_hour';
  percentUsed: number;
  remainingFraction: number;
  resetsAt: number;
  readAt: number;
};

export type QuotaSnapshot = {
  updatedAt: number;
  windows: QuotaWindow[];
};

export type UsagePoint = {
  ts: number;
  stepIndex: number;
  model: string | null;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  ctx: number;
};

export type CompactionBoundary = {
  ts: number;
  stepIndex: number;
};

export type TranscriptSummary = {
  requests: number;
  totalInput: number;
  totalRead: number;
  totalWrite: number;
  totalOutput: number;
  readUsd: number | null;
  writeUsd: number | null;
  unpricedRequests: number;
  coldWrites: ColdMiss[];
  lastUsage: UsagePoint | null;
  compactedAfterLastTurn: boolean;
  lastCompaction: CompactionBoundary | null;
};

// AGY Hook Contract Types
export type HookEventName =
  | 'SessionStart'
  | 'PreInvocation'
  | 'PostInvocation'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'Stop';

export type HookInput = {
  hookEventName: HookEventName;
  conversationId?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  artifactDirectoryPath?: string;
  modelName?: string;
  lastUserInput?: string;
  cwd?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  executionNum?: number;
  terminationReason?: string;
  error?: string;
  fullyIdle?: boolean;
  continuationActive?: boolean;
};

export type InjectStep =
  | { systemMessage: { systemMessage: string; metadata?: Record<string, unknown> } }
  | { userMessage: string }
  | { errorMessage: { userMessage: string } };

export type HookOutput = {
  injectSteps?: InjectStep[];
  terminationBehavior?: '' | 'terminate' | 'force_continue';
  decision?: string;
  reason?: string;
};

// AGY CLI StatusLine Payload
export type StatusLinePayload = {
  cwd?: string;
  session_id?: string;
  conversation_id?: string;
  conversation_title?: string;
  transcript_path?: string;
  model?: {
    id?: string;
    display_name?: string;
    effort?: string;
  } | null;
  context_window?: {
    total_input_tokens?: number;
    total_output_tokens?: number;
    context_window_size?: number;
    used_percentage?: number;
    remaining_percentage?: number;
    current_usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    } | null;
  };
  quota?: Record<
    string,
    {
      remaining_fraction?: number;
      remaining_amount?: number;
      reset_time?: string;
      reset_in_seconds?: number;
      disabled?: boolean;
    }
  >;
  agent_state?: string;
  terminal_width?: number;
  cost?: {
    total_usd?: number;
    subagent_usd?: number;
    estimated?: boolean;
  };
};
