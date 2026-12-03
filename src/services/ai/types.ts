/**
 * Types for the Anthropic AI agent
 */
import type { TableMessageInput } from '../render/table-message';

/** Internal numeric authority emitted from executor fields, independently of display labels. */
export interface FinancialSourceFact {
  value: string;
  currency: string;
  role:
    | 'record'
    | 'spent'
    | 'limit'
    | 'remaining'
    | 'total'
    | 'percentage'
    | 'burn'
    | 'projected'
    | 'runway'
    | 'copy';
  categories: readonly string[];
  periods: readonly string[];
  /** Exact generated source row; table cells cannot borrow facts from another row. */
  row?: string;
  recordId?: number;
  recordDate?: string;
}

export interface ToolResult {
  success: boolean;
  output?: string;
  error?: string;
  /** Structured payload for tools that return machine-readable data (bank tools). */
  data?: unknown;
  /** Human-readable summary appended alongside data. */
  summary?: string;
  /** Present, including an empty array, when source text contains opaque user labels/comments. */
  financialFacts?: readonly FinancialSourceFact[];
  /** Pre-read sync outcome; omitted means its effects are unknown. */
  dataChanged?: boolean;
  /** Confirmed validation/pre-write rejection; independent of any preceding sync changes. */
  operationNotRun?: boolean;
  /** Exact stored budget selected by a completed deletion, independent of its fuzzy input. */
  deletedBudget?: { category: string; month: string };
  /** Actual per-item outcomes, retained independently of a bounded batch display. */
  items?: Array<{ input: unknown; result: ToolResult }>;
}

export interface ToolCallResult {
  id: string;
  result: ToolResult;
}

/**
 * Minimal writer interface used by the agent loop.
 * TelegramStreamWriter (real-time streaming) and BufferStreamWriter (batch mode) both implement this.
 */
export interface AgentStreamWriter {
  appendText(delta: string): void;
  setToolLabel(name: string, input?: Record<string, unknown>): void;
  flush(force?: boolean): Promise<void>;
  markToolResult(success: boolean): void;
  commitIntermediate(): void;
  finalize(): Promise<void>;
  getText(): string;
  reset(): void;
  deleteSentMessage(): Promise<void>;
  sendRemainingChunks(): Promise<void>;
}

export interface AgentContext {
  groupId: number;
  userId: number;
  /** Telegram id of the asking user — the key of the AI_ROUTING_USER_IDS canary. */
  telegramUserId: number;
  chatId: number;
  userName: string;
  userFullName: string;
  customPrompt: string | null;
  telegramGroupId: number;
  /** Send a markdown table to the chat (native rich-message table). Used by render_table tool. */
  sendTable?: (table: TableMessageInput, isCurrent: () => boolean) => Promise<boolean>;
  /** Captured source identities; render_table refuses an absent delivery guard. */
  tablePublicationGuard?: () => boolean;
  /** True when the message was sent via explicit @mention — never skip in this case. */
  isMention?: boolean;
  /** True when the group is a forum and /topic has not been configured yet. */
  isForumWithoutTopic?: boolean;
}
