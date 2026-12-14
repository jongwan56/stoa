import { text } from "./i18n/text";

export class AgentCommandRejected extends Error {}

/** What each of the Daemon's receipt codes tells a person. The codes themselves stay what the
 * page decides by; a refusal that is already a sentence, as the Host's own are, is shown as it is. */
const RECEIPT_TEXTS: Record<string, string> = {
  agent_recovering: text("connection.receipt.agentRecovering"),
  agent_host_update_required: text("connection.receipt.agentHostUpdateRequired"),
  agent_history_unavailable: text("connection.receipt.agentHistoryUnavailable"),
  unknown_agent_pane: text("connection.receipt.unknownAgentPane"),
  out_of_order_command: text("connection.receipt.outOfOrderCommand"),
  operation_outcome_unknown: text("connection.receipt.operationOutcomeUnknown"),
  operation_receipt_unavailable: text("connection.receipt.operationReceiptUnavailable"),
};

export function receiptText(code: string | undefined): string {
  return (code && RECEIPT_TEXTS[code]) || code || text("connection.receipt.rejected");
}
/** The channel closed before the Host answered, so the command's outcome is unknown. */
export class AgentOutcomeUnknown extends AgentCommandRejected {}
export class AgentChannelLost extends Error {}
export function rejectedCommand(code?: string) {
  const Failure =
    code === "operation_outcome_unknown" || code === "operation_receipt_unavailable"
      ? AgentOutcomeUnknown
      : AgentCommandRejected;
  return new Failure(receiptText(code));
}

/** Only the Host send is replayed, with its original durable operation and message IDs. Every way
 * its receipt can be lost is seen: the channel closes, or a new snapshot follows a Host relay
 * reconnect. So it is sent again only then, and after the recovery that refused it ends. */
export class AgentMessageReceipt {
  readonly result: Promise<void>;
  private resolve!: () => void;
  private reject!: (error: Error) => void;
  private settled = false;
  private waitingForRecovery = false;
  /** How many times the Pane's runtime had left recovery when this send last went. */
  private sentAfter = 0;

  /**
   * @param recoveries Counts the Pane's state reports that recovery ended, which may arrive before
   * a refusal sent earlier: the socket orders them only as the Host sent them.
   */
  constructor(
    readonly operationId: string,
    private readonly send: () => boolean,
    private readonly recoveries: () => number = () => 0,
  ) {
    this.result = new Promise<void>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
  }

  /** Called initially and only after the replacement channel's authoritative snapshot. Reusing
   * the same operation ID returns the Daemon's saved result without another model turn. */
  resume() {
    if (this.settled) return;
    this.waitingForRecovery = false;
    this.sentAfter = this.recoveries();
    try {
      this.send();
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(text("connection.receipt.sendFailed")));
    }
  }

  /** The Pane's runtime left recovery, usable or not: a send it refused for that goes again. */
  recovered() {
    if (this.waitingForRecovery) this.resume();
  }

  receive(accepted: boolean, code?: string) {
    if (this.settled) return;
    // Recovery refuses before anything runs, so the same operation can go once it ends, at once
    // if the report that it ended came first.
    if (!accepted && code === "agent_recovering") {
      if (this.recoveries() > this.sentAfter) this.resume();
      else this.waitingForRecovery = true;
      return;
    }
    if (!accepted) {
      this.fail(rejectedCommand(code));
      return;
    }
    this.settled = true;
    this.resolve();
  }

  cancel() {
    this.fail(new AgentChannelLost(text("connection.receipt.canceled")));
  }

  private fail(error: Error) {
    if (this.settled) return;
    this.settled = true;
    this.reject(error);
  }
}
